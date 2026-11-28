import type { EngineInterface } from 'claude-code'

import type { RangeId, RangeView, Row, Totals, View } from '../types'
import { costOf, modelKey, savingsOf, type Usage } from './prices'

// The ledger: what every transcript under ~/.claude/projects has cost, kept in
// a file of the plugin's data folder so that history outlives Claude Code's own
// cleanup of old transcripts. Each scan reads only what was added since the
// last one. Transcripts are Claude Code's files, not part of the mod API, so
// every field is checked and a line that does not fit is skipped.

// ---------------------------------------------------------------------------
// Shapes kept in the file.

/** Input, output, cache reads, cache writes (all), of which 1-hour writes. */
export type Tokens = [number, number, number, number, number]

/** Tokens, cost in USD, requests, and what cache reads saved against uncached input, in USD. */
export type Bucket = [number, number, number, number, number, number, number, number]
const BUCKET_LENGTH = 8

/** What a scan knows of one transcript file. */
export type Mark = {
  /** Size and mtime when last read. */
  s: number
  m: number
  /** Bytes read: every whole line before this offset is counted. */
  o: number
  /** Hash of the bytes just before `o`: a file rewritten in place is read again. */
  g: string
  /**
   * The last message counted from this file: its key's hash, the tokens
   * counted for it, and the day and bucket they went to. A message's lines can
   * span two scans, the later ones with more output tokens, so a later read
   * adds only what grew.
   */
  k?: string
  t?: Tokens
  d?: string
  b?: string
}

// A ledger of another version is read as empty, and the next scan rebuilds it.
const LEDGER_VERSION = 2

export type Ledger = {
  v: typeof LEDGER_VERSION
  files: Record<string, Mark>
  /** Hashes of the messages counted, by the day they were sent, space-separated. */
  seen: Record<string, string>
  /** Hashes of the sessions that sent a counted message, by day, space-separated. */
  sess: Record<string, string>
  /** Day → `model\tproject` → bucket. */
  days: Record<string, Record<string, Bucket>>
}

export const emptyLedger = (): Ledger => ({ v: LEDGER_VERSION, files: {}, seen: {}, sess: {}, days: {} })

// ---------------------------------------------------------------------------
// One line of a transcript.

/** One model response: its dedupe key, when, which model, project and session, tokens. */
export type Rec = { key: string; at: number; model: string; project: string; session: string; u: Usage }

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

// Claude Code names a local placeholder that never reached the API this way.
const SYNTHETIC = '<synthetic>'

// `/Users/me/Workspace/app/.claude/worktrees/x` → `app`.
export const projectOf = (cwd: unknown): string => {
  const path = str(cwd)
    .replace(/\/\.claude\/worktrees\/.*$/, '')
    .replace(/\/+$/, '')
  return path.slice(path.lastIndexOf('/') + 1) || '(unknown)'
}

const usageOf = (u: Obj): Usage => {
  const split = isObj(u.cache_creation) ? u.cache_creation : {}
  const hour = num(split.ephemeral_1h_input_tokens)
  return {
    input_tokens: num(u.input_tokens),
    output_tokens: num(u.output_tokens),
    cache_read_input_tokens: num(u.cache_read_input_tokens),
    cache_creation_input_tokens: num(u.cache_creation_input_tokens),
    ...(hour ? { ephemeral_1h_input_tokens: hour } : {}),
  }
}

/**
 * The responses one transcript line records: none for most lines; the
 * response itself, plus one per advisor call, which runs on another model at
 * its own price and shows only in `usage.iterations`.
 */
export const parseLine = (line: string): Rec[] => {
  if (!line.includes('"type":"assistant"') || !line.includes('"usage"')) return []
  let row: unknown
  try {
    row = JSON.parse(line)
  } catch {
    return []
  }
  if (!isObj(row) || row.type !== 'assistant' || !isObj(row.message)) return []
  const msg = row.message
  if (!isObj(msg.usage)) return []
  const model = str(msg.model)
  const at = Date.parse(str(row.timestamp))
  if (!model || model === SYNTHETIC || !Number.isFinite(at)) return []
  const id = str(msg.id)
  const req = str(row.requestId)
  // Claude Code writes a response once per content block, so the key is what
  // the blocks share. A line with neither id cannot be matched: it counts once.
  const key = id || req ? `${id}:${req}` : `line:${at}:${model}:${line.length}`
  const project = projectOf(row.cwd)
  const session = str(row.sessionId)
  const out: Rec[] = [{ key, at, model, project, session, u: usageOf(msg.usage) }]
  const iterations = Array.isArray(msg.usage.iterations) ? msg.usage.iterations : []
  iterations.forEach((it, i) => {
    if (!isObj(it) || it.type !== 'advisor_message') return
    const m = str(it.model)
    if (m && m !== SYNTHETIC) out.push({ key: `${key}:advisor:${i}`, at, model: m, project, session, u: usageOf(it) })
  })
  return out
}

const tokensOf = (u: Usage): Tokens => [
  u.input_tokens,
  u.output_tokens,
  u.cache_read_input_tokens,
  u.cache_creation_input_tokens,
  u.ephemeral_1h_input_tokens ?? 0,
]
const usageOfTokens = (t: Tokens): Usage => ({
  input_tokens: t[0],
  output_tokens: t[1],
  cache_read_input_tokens: t[2],
  cache_creation_input_tokens: t[3],
  ...(t[4] ? { ephemeral_1h_input_tokens: t[4] } : {}),
})
const maxTokens = (a: Tokens, b: Tokens): Tokens => [
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
  Math.max(a[2], b[2]),
  Math.max(a[3], b[3]),
  Math.max(a[4], b[4]),
]

/** Two lines of one response: each channel at its highest (a block written mid-stream has fewer output tokens). */
export const mergeRec = (a: Rec, b: Rec): Rec => ({ ...a, u: usageOfTokens(maxTokens(tokensOf(a.u), tokensOf(b.u))) })

// ---------------------------------------------------------------------------
// Hashes: 53 bits from two 32-bit FNV-1a passes, in base 36.

const fnv = (s: string, seed: number): number => {
  let h = seed
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}
export const hashOf = (s: string): string => ((fnv(s, 0x811c9dc5) & 0x1fffff) * 2 ** 32 + fnv(s, 0x050c5d1f)).toString(36)

// ---------------------------------------------------------------------------
// Folding a file's responses into the ledger.

/**
 * Dedupe keys of every counted message (the whole set, and by day for the
 * file), and the sessions seen each day.
 */
export type Seen = { all: Set<string>; byDay: Map<string, string[]>; sessions: Map<string, Set<string>> }

const listOf = (text: string): string[] => (text ? text.split(' ') : [])

export const seenOf = (l: Ledger): Seen => {
  const all = new Set<string>()
  const byDay = new Map<string, string[]>()
  for (const [day, text] of Object.entries(l.seen)) {
    const list = listOf(text)
    byDay.set(day, list)
    for (const h of list) all.add(h)
  }
  const sessions = new Map<string, Set<string>>()
  for (const [day, text] of Object.entries(l.sess)) sessions.set(day, new Set(listOf(text)))
  return { all, byDay, sessions }
}

/** Writes the in-memory sets back into the ledger's own fields. */
export const keepSeen = (l: Ledger, s: Seen): void => {
  l.seen = {}
  for (const [day, list] of s.byDay) if (list.length) l.seen[day] = list.join(' ')
  l.sess = {}
  for (const [day, set] of s.sessions) if (set.size) l.sess[day] = [...set].join(' ')
}

const addTo = (l: Ledger, day: string, bucket: string, t: Tokens, model: string, requests: number): void => {
  const u = usageOfTokens(t)
  const row = (l.days[day] ??= {})
  const b = (row[bucket] ??= [0, 0, 0, 0, 0, 0, 0, 0])
  for (let i = 0; i < 5; i++) b[i] = (b[i] ?? 0) + (t[i] ?? 0)
  b[5] = (b[5] ?? 0) + costOf(model, u)
  b[6] = (b[6] ?? 0) + requests
  b[7] = (b[7] ?? 0) + savingsOf(model, u)
}

// A session id in 32 bits, enough to tell a day's sessions apart.
const sessionHash = (id: string): string => fnv(id, 0x811c9dc5).toString(36)

/**
 * Counts a file's responses, in the order first seen, into `l`. A response
 * counted before from another file (a resumed or forked session copies its
 * history) is skipped; the file's own last response, counted by an earlier
 * read, adds what grew. Responses older than `since` are left out. Returns the
 * file's new last-response fields for its mark.
 */
export const foldRecords = (
  l: Ledger,
  seen: Seen,
  recs: Map<string, Rec>,
  prev: Mark | undefined,
  dayOf: (ms: number) => string,
  since: number,
): Pick<Mark, 'k' | 't' | 'd' | 'b'> => {
  let last: Pick<Mark, 'k' | 't' | 'd' | 'b'> = { k: prev?.k, t: prev?.t, d: prev?.d, b: prev?.b }
  for (const rec of recs.values()) {
    const h = hashOf(rec.key)
    const t = tokensOf(rec.u)
    if (prev?.k === h && prev.t && prev.d && prev.b) {
      const grown = maxTokens(prev.t, t)
      const add: Tokens = [grown[0] - prev.t[0], grown[1] - prev.t[1], grown[2] - prev.t[2], grown[3] - prev.t[3], grown[4] - prev.t[4]]
      if (add.some(n => n > 0)) addTo(l, prev.d, prev.b, add, modelOf(prev.b), 0)
      last = { k: h, t: grown, d: prev.d, b: prev.b }
      continue
    }
    if (seen.all.has(h) || rec.at < since) {
      last = {}
      continue
    }
    const day = dayOf(rec.at)
    const bucket = `${rec.model}\t${rec.project}`
    addTo(l, day, bucket, t, rec.model, 1)
    seen.all.add(h)
    const list = seen.byDay.get(day)
    if (list) list.push(h)
    else seen.byDay.set(day, [h])
    if (rec.session) {
      const set = seen.sessions.get(day)
      if (set) set.add(sessionHash(rec.session))
      else seen.sessions.set(day, new Set([sessionHash(rec.session)]))
    }
    last = { k: h, t, d: day, b: bucket }
  }
  return last
}

const modelOf = (bucket: string): string => bucket.slice(0, bucket.indexOf('\t'))

// ---------------------------------------------------------------------------
// Days in the machine's time zone.

export type Clock = { zone: string; dayOf: (ms: number) => string; timeOf: (ms: number) => string }

const pad = (n: number): string => String(n).padStart(2, '0')

/** Days cut in `zone` when the environment knows it; else in its own local time. */
export const clockFor = (zone: string | undefined): Clock => {
  try {
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    const parts = (ms: number): Record<string, string> => Object.fromEntries(f.formatToParts(ms).map(p => [p.type, p.value]))
    const p0 = parts(0)
    if (!p0.year || !p0.month || !p0.day) throw new Error('no parts')
    // A day per hour of the epoch: the formatter runs once an hour of data.
    const memo = new Map<number, string>()
    return {
      zone: f.resolvedOptions().timeZone,
      dayOf: ms => {
        const hour = Math.floor(ms / 3_600_000)
        let d = memo.get(hour)
        if (d === undefined) {
          const p = parts(ms)
          d = `${p.year}-${p.month}-${p.day}`
          memo.set(hour, d)
        }
        return d
      },
      timeOf: ms => {
        const p = parts(ms)
        return `${p.hour}:${p.minute}`
      },
    }
  } catch {
    return {
      zone: 'local',
      dayOf: ms => {
        const d = new Date(ms)
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
      },
      timeOf: ms => {
        const d = new Date(ms)
        return `${pad(d.getHours())}:${pad(d.getMinutes())}`
      },
    }
  }
}

/** `day` minus `n` calendar days, as `YYYY-MM-DD`. */
export const dayMinus = (day: string, n: number): string => {
  const [y, m, d] = day.split('-').map(Number)
  const t = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, 12) - n * 86_400_000)
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`
}

// ---------------------------------------------------------------------------
// The view the band and the pane draw.

const RANGE_DAYS: Record<Exclude<RangeId, 'month'>, number> = { today: 1, '7d': 7, '30d': 30, '90d': 90 }
const DAILY_DAYS = 90
const TOP_ROWS = 8

const zeroTotals = (): Totals => ({ cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, sessions: 0, savings: 0 })

/** Days a range covers, oldest first. */
export const daysOf = (range: RangeId, today: string): string[] => {
  if (range === 'month') {
    const first = Number(today.slice(8, 10))
    return Array.from({ length: first }, (_, i) => dayMinus(today, first - 1 - i))
  }
  const n = RANGE_DAYS[range]
  return Array.from({ length: n }, (_, i) => dayMinus(today, n - 1 - i))
}

const rowsOf = (m: Map<string, Row>): Row[] => [...m.values()].sort((a, b) => b.cost - a.cost).slice(0, TOP_ROWS)

const rangeOf = (l: Ledger, days: string[]): RangeView => {
  const totals = zeroTotals()
  const models = new Map<string, Row>()
  const projects = new Map<string, Row>()
  const byDay: Row[] = []
  const sessions = new Set<string>()
  for (const day of days) {
    for (const h of listOf(l.sess[day] ?? '')) sessions.add(h)
    const dayRow: Row = { name: day, cost: 0, tokens: 0 }
    for (const [bucket, b] of Object.entries(l.days[day] ?? {})) {
      const [i, o, r, w, , cost, req, saved] = b
      const tokens = i + o + r + w
      dayRow.cost += cost
      dayRow.tokens += tokens
      totals.cost += cost
      totals.input += i
      totals.output += o
      totals.cacheRead += r
      totals.cacheWrite += w
      totals.requests += req
      totals.savings += saved
      const tab = bucket.indexOf('\t')
      const model = modelKey(bucket.slice(0, tab)) ?? bucket.slice(0, tab)
      const project = bucket.slice(tab + 1)
      for (const [map, name] of [
        [models, model],
        [projects, project],
      ] as const) {
        const row = map.get(name) ?? { name, cost: 0, tokens: 0 }
        row.cost += cost
        row.tokens += tokens
        map.set(name, row)
      }
    }
    if (dayRow.tokens > 0) byDay.push(dayRow)
  }
  totals.sessions = sessions.size
  return { totals, models: rowsOf(models), projects: rowsOf(projects), days: byDay.reverse() }
}

const dayTotal = (l: Ledger, day: string): { cost: number; tokens: number } => {
  let cost = 0
  let tokens = 0
  for (const b of Object.values(l.days[day] ?? {})) {
    cost += b[5]
    tokens += b[0] + b[1] + b[2] + b[3]
  }
  return { cost, tokens }
}

export const viewOf = (l: Ledger, clock: Clock, at: number, files: number): View => {
  const today = clock.dayOf(at)
  return {
    isReady: true,
    updatedAt: at,
    updatedTime: clock.timeOf(at),
    zone: clock.zone,
    files,
    today,
    daily: daysOf('90d', today)
      .slice(-DAILY_DAYS)
      .map(day => ({ day, ...dayTotal(l, day) })),
    ranges: {
      today: rangeOf(l, daysOf('today', today)),
      '7d': rangeOf(l, daysOf('7d', today)),
      '30d': rangeOf(l, daysOf('30d', today)),
      month: rangeOf(l, daysOf('month', today)),
      '90d': rangeOf(l, daysOf('90d', today)),
    },
  }
}

export const emptyView = (): View => {
  const empty: RangeView = { totals: zeroTotals(), models: [], projects: [], days: [] }
  return {
    isReady: false,
    updatedAt: 0,
    updatedTime: '',
    files: 0,
    today: '',
    zone: '',
    daily: [],
    ranges: { today: empty, '7d': empty, '30d': empty, month: empty, '90d': empty },
  }
}

// ---------------------------------------------------------------------------
// The ledger file.

const LEDGER_FILE = 'ledger.json'

/** The file's text as a ledger; an empty one when it is not one. */
export const ledgerOf = (text: string): Ledger => {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return emptyLedger()
  }
  if (!isObj(v) || v.v !== LEDGER_VERSION || !isObj(v.files) || !isObj(v.seen) || !isObj(v.sess) || !isObj(v.days)) {
    return emptyLedger()
  }
  const l = emptyLedger()
  for (const [path, m] of Object.entries(v.files)) {
    if (isObj(m) && typeof m.s === 'number' && typeof m.m === 'number' && typeof m.o === 'number' && typeof m.g === 'string') {
      l.files[path] = m as Mark
    }
  }
  for (const [day, s] of Object.entries(v.seen)) if (typeof s === 'string') l.seen[day] = s
  for (const [day, s] of Object.entries(v.sess)) if (typeof s === 'string') l.sess[day] = s
  for (const [day, row] of Object.entries(v.days)) {
    if (!isObj(row)) continue
    const out: Record<string, Bucket> = {}
    for (const [k, b] of Object.entries(row)) {
      if (Array.isArray(b) && b.length === BUCKET_LENGTH && b.every(n => typeof n === 'number' && Number.isFinite(n))) out[k] = b as Bucket
    }
    l.days[day] = out
  }
  return l
}

// ---------------------------------------------------------------------------
// Reading transcript files.

// `$.fs.read` answers at most 4 MiB at a time.
const CHUNK = 4 * 1024 * 1024
const GUARD = 64
// The first scan of a machine reads every transcript; later ones a few files.
const SCAN_MAX_MS = 10 * 60_000
// Dedupe keys are kept this long; older responses are not counted again.
const KEEP_SEEN_DAYS = 120
const enc = new TextEncoder()

type FileInfo = { path: string; size: number; mtimeMs: number }

// Folders below projects/ a scan opens: a workflow's agents sit five down.
const MAX_DEPTH = 5

async function listTranscripts($: EngineInterface, dir: string, depth: number, out: FileInfo[]): Promise<void> {
  let entries
  try {
    entries = await $.fs.list(dir)
  } catch {
    return
  }
  for (const e of entries) {
    if (e.isLink) continue
    const path = `${dir}/${e.name}`
    // projects/<project>/<session>/subagents/workflows/<run>/agent-*.jsonl is the deepest.
    if (e.kind === 'dir' && depth < MAX_DEPTH && e.name !== 'tool-results') await listTranscripts($, path, depth + 1, out)
    else if (e.kind === 'file' && e.name.endsWith('.jsonl')) out.push({ path, size: e.size, mtimeMs: e.mtimeMs })
  }
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** The index of the first newline byte in base64 data, or -1. */
export const newlineIn = (b64: string): number => {
  let bits = 0
  let n = 0
  let at = 0
  for (let i = 0; i < b64.length; i++) {
    const c = B64.indexOf(b64[i] ?? '=')
    if (c < 0) continue
    bits = (bits << 6) | c
    n += 6
    if (n >= 8) {
      n -= 8
      if (((bits >> n) & 0xff) === 0x0a) return at
      at++
      bits &= (1 << n) - 1
    }
  }
  return -1
}

/** The offset just past the line that starts before `from`; undefined when it never ends. */
async function pastLongLine($: EngineInterface, path: string, from: number, size: number): Promise<number | undefined> {
  for (let at = from; at < size; at += CHUNK) {
    const r = await $.fs.read(path, { as: 'bytes', offset: at, length: Math.min(CHUNK, size - at) })
    const i = newlineIn(r.base64)
    if (i >= 0) return at + i + 1
  }
  return undefined
}

/**
 * Reads `path` from `from` up to `size`, handing each whole line to `onLine`.
 * Returns the offset past the last whole line: a last line with no newline
 * yet is read again next time. A line longer than a chunk is skipped.
 */
async function readLines($: EngineInterface, path: string, from: number, size: number, onLine: (line: string) => void): Promise<number> {
  let offset = from
  while (offset < size) {
    const length = Math.min(CHUNK, size - offset)
    const text = await $.fs.read(path, { offset, length })
    const end = text.lastIndexOf('\n')
    if (end < 0) {
      if (offset + length >= size) break
      const past = await pastLongLine($, path, offset + length, size)
      if (past === undefined) break
      offset = past
      continue
    }
    let start = 0
    while (start <= end) {
      const nl = text.indexOf('\n', start)
      if (nl > start) onLine(text.slice(start, nl))
      start = nl + 1
    }
    // Every byte up to and including the last newline was whole text.
    offset += enc.encode(text.slice(0, end + 1)).length
  }
  return offset
}

async function guardAt($: EngineInterface, path: string, offset: number): Promise<string> {
  if (offset === 0) return ''
  const from = Math.max(0, offset - GUARD)
  return hashOf(await $.fs.read(path, { offset: from, length: offset - from }))
}

// ---------------------------------------------------------------------------
// The scanner.

// The ledger as this module last read or wrote it. A reload starts over and reads the file.
let ledger: Ledger | undefined
let seen: Seen | undefined
// The ledger file's mtime when last read or written: another session's write shows as a change.
let fileMtime = -1
let clock: Clock | undefined

async function pathsOf($: EngineInterface): Promise<{ root: string; file: string; dir: string }> {
  const home = ((await $.env.get('HOME')) ?? '').replace(/\/+$/, '')
  const config = ((await $.env.get('CLAUDE_CONFIG_DIR')) ?? '').replace(/\/+$/, '') || `${home}/.claude`
  let dir = ''
  try {
    dir = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA ?? ''
  } catch {
    dir = ''
  }
  dir ||= `${config}/usage-stats`
  return { root: `${config}/projects`, dir, file: `${dir}/${LEDGER_FILE}` }
}

async function zoneOf($: EngineInterface): Promise<string | undefined> {
  const tz = await $.env.get('TZ')
  if (tz) return tz
  try {
    const st = await $.fs.stat('/etc/localtime', { resolve: true })
    return /zoneinfo\/(.+)$/.exec(st.realPath ?? '')?.[1]
  } catch {
    return undefined
  }
}

async function load($: EngineInterface, file: string): Promise<void> {
  const exists = await $.fs.exists(file)
  const mtime = exists ? (await $.fs.stat(file)).mtimeMs : 0
  if (ledger && mtime === fileMtime) return
  ledger = exists ? ledgerOf(await $.fs.read(file)) : emptyLedger()
  seen = seenOf(ledger)
  fileMtime = mtime
}

async function save($: EngineInterface, file: string, dir: string): Promise<void> {
  if (!ledger || !seen) return
  keepSeen(ledger, seen)
  if (!(await $.fs.exists(dir))) await $.process.run(['mkdir', '-p', dir])
  await $.fs.write(file, JSON.stringify(ledger))
  fileMtime = (await $.fs.stat(file)).mtimeMs
}

/** Reads what is new in the transcripts, saves the ledger, and answers the view. */
export async function scanLedger($: EngineInterface, onProgress: (done: number, total: number) => void): Promise<View> {
  const { root, file, dir } = await pathsOf($)
  clock ??= clockFor(await zoneOf($))
  await load($, file)
  const l = ledger ?? emptyLedger()
  const s = seen ?? seenOf(l)
  const now = await $.clock.now()
  const until = now + SCAN_MAX_MS
  const since = now - KEEP_SEEN_DAYS * 86_400_000
  const sinceDay = clock.dayOf(since)

  const files: FileInfo[] = []
  await listTranscripts($, root, 0, files)
  const changed = files.filter(f => {
    const m = l.files[f.path]
    return !m || m.s !== f.size || m.m !== f.mtimeMs
  })
  let isDirty = false
  let done = 0
  for (const f of changed) {
    if ((await $.clock.now()) > until) break
    const prev = l.files[f.path]
    let from = 0
    if (prev && f.size >= prev.o && (await guardAt($, f.path, prev.o)) === prev.g) from = prev.o
    // A file read again from the start keeps its counted messages: they are skipped as seen.
    const base = from === 0 ? undefined : prev
    const recs = new Map<string, Rec>()
    const end = await readLines($, f.path, from, f.size, line => {
      for (const rec of parseLine(line)) {
        const had = recs.get(rec.key)
        recs.set(rec.key, had ? mergeRec(had, rec) : rec)
      }
    })
    const last = foldRecords(l, s, recs, base, clock.dayOf, since)
    l.files[f.path] = { s: f.size, m: f.mtimeMs, o: end, g: await guardAt($, f.path, end), ...last }
    isDirty = true
    done++
    if (done % 50 === 0) onProgress(done, changed.length)
  }
  // Marks of files that are gone, and dedupe keys past their time.
  const present = new Set(files.map(f => f.path))
  for (const path of Object.keys(l.files)) {
    if (!present.has(path)) {
      delete l.files[path]
      isDirty = true
    }
  }
  for (const day of [...s.byDay.keys()]) {
    if (day < sinceDay) {
      for (const h of s.byDay.get(day) ?? []) s.all.delete(h)
      s.byDay.delete(day)
      isDirty = true
    }
  }
  keepSeen(l, s)
  if (isDirty) await save($, file, dir)
  const at = await $.clock.now()
  return viewOf(l, clock, at, files.length)
}
