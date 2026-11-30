import { expect, test } from 'claude-code/testing'

import { clockFor, daysOf, emptyLedger, foldRecords, keepSeen, ledgerOf, mergeRec, newlineIn, parseLine, projectOf, seenOf, viewOf } from '../hooks/ledger'
import type { Rec } from '../hooks/ledger'
import { chartSvg, desktopPlace, sidePadding, spendSvg, tableSvg, tokensSvg } from '../hooks/register'
import type { Spend } from '../hooks/register'

const line = (o: { id?: string; req?: string; out?: number; model?: string; ts?: string; cwd?: string; session?: string }): string =>
  JSON.stringify({
    type: 'assistant',
    sessionId: o.session ?? 'session-a',
    timestamp: o.ts ?? '2026-11-27T10:00:00.000Z',
    requestId: o.req ?? 'req_1',
    cwd: o.cwd ?? '/Users/me/Workspace/notes',
    message: {
      id: o.id ?? 'msg_1',
      model: o.model ?? 'claude-opus-5-5',
      content: [{ type: 'text', text: 'the "input_tokens":999 in text is not usage' }],
      usage: {
        input_tokens: 10,
        output_tokens: o.out ?? 100,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 200,
        cache_creation: { ephemeral_1h_input_tokens: 50, ephemeral_5m_input_tokens: 150 },
      },
    },
  })

const recsOf = (lines: string[]): Map<string, Rec> => {
  const m = new Map<string, Rec>()
  for (const l of lines)
    for (const r of parseLine(l)) {
      const had = m.get(r.key)
      m.set(r.key, had ? mergeRec(had, r) : r)
    }
  return m
}

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
const SINCE = 0

test('a response reads its model, project, key and tokens', () => {
  const [r] = parseLine(line({}))
  expect(r?.key).toBe('msg_1:req_1')
  expect(r?.model).toBe('claude-opus-5-5')
  expect(r?.project).toBe('notes')
  expect(r?.u.output_tokens).toBe(100)
  expect(r?.u.ephemeral_1h_input_tokens).toBe(50)
  expect(parseLine('{"type":"user","message":{"content":"x"}}').length).toBe(0)
  expect(parseLine(line({ model: '<synthetic>' })).length).toBe(0)
  expect(parseLine('not json "type":"assistant" "usage"').length).toBe(0)
})

test('a worktree counts under its project', () => {
  expect(projectOf('/Users/me/Workspace/app/.claude/worktrees/fix-1')).toBe('app')
  expect(projectOf(undefined)).toBe('(unknown)')
})

test('the blocks of one response count once, at their highest output', () => {
  const l = emptyLedger()
  const seen = seenOf(l)
  foldRecords(l, seen, recsOf([line({ out: 7 }), line({ out: 6067 }), line({ out: 6067 })]), undefined, utcDay, SINCE)
  const b = l.days['2026-11-27']?.['claude-opus-5-5\tnotes']
  expect(b?.[1]).toBe(6067)
  expect(b?.[6]).toBe(1)
})

test('a response another file already counted is skipped', () => {
  const l = emptyLedger()
  const seen = seenOf(l)
  foldRecords(l, seen, recsOf([line({})]), undefined, utcDay, SINCE)
  foldRecords(l, seen, recsOf([line({}), line({ id: 'msg_2', req: 'req_2' })]), undefined, utcDay, SINCE)
  const b = l.days['2026-11-27']?.['claude-opus-5-5\tnotes']
  expect(b?.[6]).toBe(2)
  expect(b?.[1]).toBe(200)
})

test("a file's last response, read again with more output, adds only what grew", () => {
  const l = emptyLedger()
  const seen = seenOf(l)
  const last = foldRecords(l, seen, recsOf([line({ out: 7 })]), undefined, utcDay, SINCE)
  const before = l.days['2026-11-27']?.['claude-opus-5-5\tnotes']?.[5] ?? 0
  const mark = { s: 1, m: 1, o: 1, g: '', ...last }
  foldRecords(l, seen, recsOf([line({ out: 1007 })]), mark, utcDay, SINCE)
  const b = l.days['2026-11-27']?.['claude-opus-5-5\tnotes']
  expect(b?.[1]).toBe(1007)
  expect(b?.[6]).toBe(1)
  // 1,000 more output tokens of Opus 5.5 at $20 per million.
  expect(Math.round(((b?.[5] ?? 0) - before) * 1000) / 1000).toBe(0.02)
})

test('the ledger survives its own file', () => {
  const l = emptyLedger()
  const seen = seenOf(l)
  foldRecords(l, seen, recsOf([line({})]), undefined, utcDay, SINCE)
  keepSeen(l, seen)
  const back = ledgerOf(JSON.stringify(l))
  expect(seenOf(back).all.size).toBe(1)
  expect(back.days['2026-11-27']?.['claude-opus-5-5\tnotes']?.[6]).toBe(1)
  expect(Object.keys(ledgerOf('{oops').days).length).toBe(0)
})

test('ranges cover the right days', () => {
  expect(daysOf('7d', '2026-11-27')).toEqual(['2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'])
  expect(daysOf('month', '2026-03-02')).toEqual(['2026-03-01', '2026-03-02'])
  expect(daysOf('30d', '2026-03-01')[0]).toBe('2026-01-31')
})

test('the view adds up a range by model and project', () => {
  const l = emptyLedger()
  const seen = seenOf(l)
  foldRecords(l, seen, recsOf([line({}), line({ id: 'msg_2', req: 'req_2', model: 'claude-sonnet-5-5', cwd: '/x/other', session: 'session-b' })]), undefined, utcDay, SINCE)
  keepSeen(l, seen)
  const clock = clockFor('UTC')
  const v = viewOf(l, clock, Date.parse('2026-11-27T18:00:00Z'), 2)
  expect(v.today).toBe('2026-11-27')
  expect(v.ranges.today.totals.requests).toBe(2)
  expect(v.ranges.today.models.map(m => m.name)).toEqual(['opus-5-5', 'sonnet-5-5'])
  expect(v.ranges.month.projects.length).toBe(2)
  expect(v.ranges.today.days.map(d => d.name)).toEqual(['2026-11-27'])
  expect(v.ranges.today.totals.sessions).toBe(2)
  // 1,000 cache reads of Opus 5.5 save .00 − /bin/zsh.20 per million each; Sonnet 5.5 .00 − /bin/zsh.10.
  expect(Math.round(v.ranges.today.totals.savings * 10000) / 10000).toBe(0.0057)
  expect(v.daily.length).toBe(90)
})

test('a newline is found in base64 bytes', () => {
  // "ab\ncd" and "abcd"
  expect(newlineIn('YWIKY2Q=')).toBe(2)
  expect(newlineIn('YWJjZA==')).toBe(-1)
})

const CHIP = {
  plugin: 'usage-stats',
  component: 'BesidePrompt',
  requestId: 'beside',
  props: { maxColumns: 10, floatRows: 8, floatColumns: 40, isWorking: false, view: {} },
} as const

test('the icon lights on hover, and a press toggles the pane', async ($, on) => {
  let opened = 0
  let closed = 0
  let open = false
  on('ui.panes', () => ({ value: open ? [{ id: 'usage-stats', title: 'Usage', isShown: true, isFocused: false, isPlaced: true }] : [] }))
  on('ui.open', () => {
    opened++
    open = true
    return { value: { isPlaced: true } }
  })
  on('ui.close', () => {
    closed++
    open = false
    return { value: undefined }
  })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...CHIP, surface })
    await ui.resize({ columns: 5, rows: 3 })
    if (surface === 'terminal') expect(await ui.find({ type: 'Text', text: '▂▄▆', in: 'chip' })).toBeDefined()
    const boxes = async () => (await ui.findAll({ type: 'Box', in: 'chip' })).length
    const before = await boxes()
    // The first move lights it, as an enter does; a leave puts it out.
    await ui.pointer({ type: 'move', x: 1, y: 1 })
    if (surface === 'desktop') expect(await boxes()).toBeGreaterThan(before)
    await ui.pointer({ type: 'leave', x: 1, y: 1 })
    expect(await boxes()).toBe(before)
    if (surface === 'desktop') {
      // Where the desktop reports the pointer within a cell, only the square counts.
      await ui.pointer({ type: 'move', x: 0, y: 0, fine: { x: 0.1, y: 0.1 } })
      expect(await boxes()).toBe(before)
      await ui.pointer({ type: 'down', x: 0, y: 0, button: 'left', fine: { x: 0.1, y: 0.1 } })
      await ui.pointer({ type: 'move', x: 2, y: 1, fine: { x: 2.5, y: 1.5 } })
      expect(await boxes()).toBeGreaterThan(before)
      await ui.pointer({ type: 'leave', x: 2, y: 1 })
    }
    await ui.pointer({ type: 'enter', x: 1, y: 1 })
    if (surface === 'desktop') expect(await boxes()).toBeGreaterThan(before)
    await ui.pointer({ type: 'down', x: 1, y: 1, button: 'right' })
    await ui.pointer({ type: 'down', x: 1, y: 1, button: 'left' })
    await ui.unmount()
  }
  expect(opened).toBe(1)
  expect(closed).toBe(1)
})

test('in a narrow window the desktop icon narrows its square, and is left out only below 14 px', async $ => {
  expect(desktopPlace(10)?.squarePx).toBe(20)
  expect(Math.abs((desktopPlace(10)?.left ?? 0) + 0.9) < 1e-9).toBe(true)
  expect(desktopPlace(2)?.squarePx).toBe(17)
  expect(desktopPlace(1.5)).toBeUndefined()
  // The square keeps starting just past the cut under the message box.
  for (const cols of [10, 2]) {
    const p = desktopPlace(cols)
    if (p) expect(Math.abs(p.left + p.columns / 2 - p.squarePx / 16 + 0.15) < 1e-9).toBe(true)
  }
  const ui = await $.ui.mount({ ...CHIP, props: { ...CHIP.props, maxColumns: 2 }, surface: 'desktop' })
  expect(await ui.find({ type: 'Client' })).toBeDefined()
  await ui.unmount()
  for (const [surface, maxColumns] of [['desktop', 1.5], ['terminal', 2]] as const) {
    const narrow = await $.ui.mount({ ...CHIP, props: { ...CHIP.props, maxColumns }, surface })
    expect(await narrow.find({ type: 'Client' })).toBeUndefined()
    await narrow.unmount()
  }
})

test('the icon is left out where there is no room to float', async $ => {
  const ui = await $.ui.mount({ ...CHIP, props: { ...CHIP.props, floatColumns: 8 }, surface: 'desktop' })
  expect(await ui.find({ type: 'Client' })).toBeUndefined()
  await ui.unmount()
})

const PANE = {
  plugin: 'usage-stats',
  component: 'Pane',
  requestId: 'usage-stats',
  props: { title: 'Usage', isFocused: false, bodyColumns: 48, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

test('the pane draws a range with its chart and tables, and refresh beside the ranges', async ($, on) => {
  const l = emptyLedger()
  const seen = seenOf(l)
  foldRecords(l, seen, recsOf([line({}), line({ id: 'msg_2', req: 'req_2', model: 'claude-sonnet-5-5', cwd: '/x/other' })]), undefined, utcDay, SINCE)
  const v = viewOf(l, clockFor('UTC'), Date.parse('2026-11-27T18:00:00Z'), 2)
  on('clock.now', () => ({ value: Date.parse('2026-11-27T18:00:00Z') }))
  on('state.get', (_, e) => {
    if (e.key === 'view') return { value: { value: { shape: 'view-2', value: v }, version: 1 } }
    if (e.key === 'breakdown') return { value: { value: 'model', version: 1 } }
    return { value: { value: '7d', version: 1 } }
  })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ key: 'range-7d' })).toBeDefined()
    expect(await ui.find({ key: 'by-day' })).toBeDefined()
    if (surface === 'terminal') expect((await ui.find({ type: 'Text', text: /Breakdown/ }))?.text).toBe('Breakdown')
    // On desktop each section is a card of its own SVG, the breakdown's title inside its card.
    else expect((await ui.findAll({ type: 'Svg' })).map(s => String(s.props.alt).split(', ')[0])).toEqual([
      '$0.01 estimated',
      'Daily tokens',
      'Tokens',
      'Breakdown by model',
    ])
    expect((await ui.find({ key: 'refresh' }))?.text).toBe('↻')
    expect(await ui.find({ type: 'Text', text: /Plan limits|Not your bill/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('the side padding grows with the pane, within its bounds', () => {
  expect(sidePadding(30)).toBe(2)
  expect(sidePadding(80)).toBe(3)
  expect(sidePadding(120)).toBe(13)
  expect(sidePadding(160)).toBe(22)
  expect(sidePadding(400)).toBe(40)
})

const wide = { cost: 412.5, input: 108_000, output: 49_000_000, cacheRead: 7_840_000_000, cacheWrite: 243_000_000, requests: 9_812, sessions: 214, savings: 0 }

test('the token bars start on one edge and end before the widest figure', () => {
  for (const W of [300, 700]) {
    const tracks = [...tokensSvg(W, wide).matchAll(/<rect class="k" x="([\d.]+)" y="[\d.]+" width="([\d.]+)"/g)].map(m => [Number(m[1]), Number(m[2])] as const)
    expect(tracks.length).toBe(4)
    expect(new Set(tracks.map(([x]) => x)).size).toBe(1)
    // "7.84B" at 13 px semibold is about 38 px wide; the figures end 16 px in.
    for (const [x, w] of tracks) expect(x + w + 38).toBeLessThanOrEqual(W - 16)
  }
})

test('the spend card leaves out the averages for today, and the requests then the sessions where narrow', () => {
  const base: Spend = { label: 'last 30 days', totals: wide, today: 14.8, days: 30, isToday: false }
  const month = spendSvg(500, base)
  expect(month).toContain('>$14.80<')
  expect(month).toContain('>$13.75<')
  expect(month).toContain('>$1.93<')
  expect(month).toContain('9,812 requests')
  const today = spendSvg(500, { ...base, label: 'today', isToday: true })
  expect(today).not.toContain('Daily average')
  expect(today).toContain('Session average')
  const narrow = spendSvg(240, base)
  expect(narrow).toContain('214 sessions')
  expect(narrow).not.toContain('requests')
})

test('a large cost is drawn smaller so it fits the card', () => {
  const big = spendSvg(240, { label: 'last 90 days', totals: { ...wide, cost: 123_456.78 }, today: 0, days: 90, isToday: false })
  const size = Number(/class="g" x="[\d.]+" y="[\d.]+" font-size="(\d+)"/.exec(big)?.[1])
  expect(size).toBeLessThan(38)
})

test('the cards draw empty data without NaN, Infinity or negative sizes', () => {
  const zero = { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, sessions: 0, savings: 0 }
  const out = [
    spendSvg(240, { label: 'today', totals: zero, today: 0, days: 1, isToday: true }),
    chartSvg(240, []),
    chartSvg(240, [{ day: '2026-11-30', tokens: 0 }]),
    tokensSvg(240, zero),
    tableSvg(240, [], 'Model', 0),
  ].join('')
  expect(out).not.toMatch(/NaN|Infinity|width="-/)
  // No data, no axis labels.
  expect(chartSvg(240, [{ day: '2026-11-30', tokens: 0 }])).not.toContain('class="mk hl"')
})

test('the table leaves out the share where narrow and escapes names', () => {
  const rows = [{ name: 'a <b> & "c"', cost: 1, tokens: 10 }]
  const wideTable = tableSvg(400, rows, 'Project', 10)
  expect(wideTable).toContain('Share')
  expect(wideTable).toContain('a &lt;b&gt; &amp; &quot;c&quot;')
  expect(tableSvg(240, rows, 'Project', 10)).not.toContain('Share')
})
