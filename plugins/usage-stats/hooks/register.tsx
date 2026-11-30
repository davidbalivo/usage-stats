import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Breakdown, ChipProps, RangeId, RangeView, Row, Totals, View } from '../types'
import { daysOf, emptyView, scanLedger } from './ledger'
import { loadPrices } from './prices'

const PANE = 'usage-stats'
const COMMAND = 'usage-stats'

// A new tag declines what an earlier version stored, which outlives a reload.
const view = atom({ plugin: 'usage-stats', key: 'view' } as const, emptyView(), { shape: 'view-2' })
const range = atom({ plugin: 'usage-stats', key: 'range' } as const, '30d')
const breakdown = atom({ plugin: 'usage-stats', key: 'breakdown' } as const, 'model')

const S = {
  pane: 'Usage Stats',
  refreshIcon: '↻',
  estimate: 'est.',
  reading: 'Reading transcripts',
  noData: 'No usage in this range.',
  chart: 'Daily processed tokens',
  chartCard: 'Daily tokens',
  totals: 'Totals',
  tokens: 'Tokens',
  breakdown: 'Breakdown',
  spend: 'Spend',
  estimated: 'estimated',
  today: 'Today',
  dailyAverage: 'Daily average',
  sessionAverage: 'Session average',
  opened: 'Usage pane opened.',
  closed: 'Usage pane closed.',
}

const RANGES: { id: RangeId; label: (today: string) => string }[] = [
  { id: 'today', label: () => 'Today' },
  { id: '7d', label: () => '7d' },
  { id: '30d', label: () => '30d' },
  { id: 'month', label: today => monthName(today) },
  { id: '90d', label: () => '90d' },
]

/** The spend card's title after "Spend · ", by range. */
const RANGE_TITLES: Record<RangeId, (today: string) => string> = {
  today: () => 'today',
  '7d': () => 'last 7 days',
  '30d': () => 'last 30 days',
  month: today => monthName(today),
  '90d': () => 'last 90 days',
}

const BREAKDOWNS: { id: Breakdown; label: string; column: string }[] = [
  { id: 'model', label: 'Model', column: 'Model' },
  { id: 'day', label: 'Day', column: 'Day' },
  { id: 'project', label: 'Project', column: 'Project' },
]

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const monthName = (day: string): string => MONTHS[Number(day.slice(5, 7)) - 1] ?? 'Month'
const shortDay = (day: string): string => `${monthName(day)} ${Number(day.slice(8, 10))}`

// ---------------------------------------------------------------------------
// Figures.

const fmtCost = (usd: number): string => {
  const [int = '0', dec = '00'] = usd.toFixed(2).split('.')
  return `$${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${dec}`
}

// Three significant figures: 7.96B, 236M, 48M, 106K.
const fmtTokens = (n: number): string => {
  const units: [number, string][] = [
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ]
  for (const [size, unit] of units) if (n >= size) return `${Number((n / size).toPrecision(3))}${unit}`
  return String(Math.round(n))
}

const fmtCount = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

const fmtShare = (part: number, whole: number): string => {
  if (whole <= 0) return '0%'
  const pct = (part / whole) * 100
  return pct > 0 && pct < 0.1 ? '<0.1%' : `${pct.toFixed(1)}%`
}

const processed = (t: Totals): number => t.input + t.cacheRead + t.cacheWrite + t.output

/** Rows of the breakdown the pane shows. Share is of tokens, as in T3 Code. */
const rowsFor = (rv: RangeView, b: Breakdown): Row[] =>
  b === 'model' ? rv.models : b === 'project' ? rv.projects : rv.days.map(d => ({ ...d, name: shortDay(d.name) }))

// ---------------------------------------------------------------------------
// Scans: one at a time, at session start, after turns and every few minutes.

let running: Promise<void> | undefined
let lastScanAt = 0
const RESCAN_EVERY_MS = 5 * 60_000
const RESCAN_AFTER_TURN_MS = 30_000
const PRICE_WAIT_MS = 5_000

function refresh($: EngineInterface): Promise<void> {
  if (running) return running
  running = (async () => {
    try {
      const v = await scanLedger($, (done, total) => {
        void update($, view, prev => ({ ...prev, progress: { done, total } }))
      })
      await update($, view, () => v)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      await update($, view, prev => ({ ...prev, isReady: true, progress: undefined, error }))
    }
    lastScanAt = await $.clock.now()
  })().finally(() => {
    running = undefined
  })
  return running
}

async function togglePane($: EngineInterface): Promise<boolean> {
  if ((await $.ui.panes()).some(p => p.id === PANE)) {
    await $.ui.close({ id: PANE })
    return false
  }
  await $.ui.open({ id: PANE, title: S.pane })
  return true
}

const CHIP = 'chip'
/** What the chip posts when clicked, as hooks/chip.tsx sends it. */
const OPEN = 'open'

/**
 * The icon's region, in cells, counted from the prompt's right edge (where
 * floats count from) and the foot of the row under the prompt (negative below
 * it). hooks/chip.tsx centres the bars and the hover square in it.
 *
 * - `left`, `bottom`: beside the message box, in the row of Claude Code's
 *   context ring, its left edge just past where the desktop cuts a float under
 *   the box: about 0.3 columns left of the prompt's right edge, some 8 px right
 *   of the box's visible edge. At -1.62 the square's left 5 px were cut off.
 *   At -0.26 rows the bars' middle matched the ring's, but looked low: 2 px up.
 * - `reach`: columns of the gutter the visible icon needs, from the prompt's
 *   right edge; with less (a narrow window) it is left out, never moved above
 *   the box.
 *
 * Desktop values measured on the desktop app (a column is 8 px, a row 15.25).
 * The terminal draws text and rounds to whole cells.
 */
type ChipPlace = { columns: number; rows: number; left: number; bottom: number; reach: number }
const TERMINAL_PLACE: ChipPlace = { columns: 5, rows: 3, left: -2.2, bottom: -0.6, reach: 2.8 }

/**
 * The desktop places the icon by its hover square: the square starts a pixel
 * past the cut under the box (`SQUARE_START` columns from the prompt's right
 * edge) and is 20 px wide, or narrower where the gutter is short (a narrow
 * window), down to 14 px around the 10 px of bars. Shorter still, the icon is
 * left out. The region, 4 columns by 2 rows, is centred on the square.
 */
const DESKTOP_COLUMNS = 4
const DESKTOP_ROWS = 2
const DESKTOP_BOTTOM = -0.13
const SQUARE_START = -0.15
const COL_PX = 8
const SQUARE_PX = 20
const MIN_SQUARE_PX = 14

/** Where the desktop draws the icon in a gutter of `maxColumns`, or undefined where it does not fit. */
export const desktopPlace = (maxColumns: number): (ChipPlace & { squarePx: number }) | undefined => {
  const squarePx = Math.min(SQUARE_PX, Math.floor((maxColumns - SQUARE_START) * COL_PX))
  if (squarePx < MIN_SQUARE_PX) return undefined
  const left = SQUARE_START + squarePx / COL_PX / 2 - DESKTOP_COLUMNS / 2
  return { columns: DESKTOP_COLUMNS, rows: DESKTOP_ROWS, left, bottom: DESKTOP_BOTTOM, reach: 0, squarePx }
}

// ---------------------------------------------------------------------------
// Drawing for desktop: SVG cards in the app's light or dark colors.

/**
 * CSS pixels per pane column, a little above the desktop's code-font advance,
 * so the SVGs come out at least as wide as the pane and are only ever shrunk.
 */
const PX_PER_COLUMN = 9.5
/** Rows between the pane's cards. */
const SECTION_GAP = 1
/**
 * Columns of room on each side, growing with the pane: 4 % of its width, plus
 * a fifth of every column past 80, so a wide pane keeps its content narrower.
 * From 2 columns in a narrow pane to 40 in a very wide one.
 */
export const sidePadding = (cols: number): number =>
  Math.max(2, Math.min(40, Math.round(cols * 0.04 + Math.max(0, cols - 80) * 0.2)))
/** Rows between the pane's title and the range tabs. */
const TOP_PADDING = 2

const FONT = `-apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, sans-serif`
// Mission Control's palette: grey text in three steps, one green for what
// matters, soft cards, every color with a dark variant. `.t` figures, `.s` row
// labels, `.m` secondary text and card titles, `.mk` units and column labels,
// `.k` a bar's track, `.ml` its fill, `.ln` rules, `.card` a card's fill (in
// dark mode partly see-through, so it reads darker over the pane), `.g`
// the spend, the chart and its peak, `.hl` a halo in the card's fill (in dark
// mode, the card over the pane's #1F1F1E) that keeps a label readable over the
// chart.
const STYLE = `<style>
text{font-family:${FONT};font-variant-numeric:tabular-nums}
.t{fill:#1F1F1E}.s{fill:#55544F}.m{fill:#73726D}.mk{fill:#A3A29C}.k{fill:#E6E5E1}.ml{fill:#8F8C84}.ln{stroke:#E6E5E1}.card{fill:#F5F4F1}.hl{paint-order:stroke;stroke:#F5F4F1;stroke-width:3px}
.g{fill:#2E7D52}.gs{stroke:#2E7D52}.gf{fill:#2E7D52;fill-opacity:.14}
@media (prefers-color-scheme: dark){.t{fill:#ECEBE8}.s{fill:#BDBCB6}.m{fill:#97968F}.mk{fill:#6C6B66}.k{fill:#3A3A37}.ml{fill:#8F8D86}.ln{stroke:#3A3A37}.card{fill:#2A2A28;fill-opacity:.6}.hl{stroke:#262624}
.g{fill:#5DBE8A}.gs{stroke:#5DBE8A}.gf{fill:#5DBE8A;fill-opacity:.16}}
</style>`

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const svg = (W: number, H: number, body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${STYLE}${body}</svg>`
/** A text from markup: tspans and already escaped text. */
const rich = (x: number, y: number, size: number, cls: string, body: string, extra = ''): string =>
  `<text class="${cls}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${size}"${extra}>${body}</text>`
const text = (x: number, y: number, size: number, cls: string, s: string, extra = ''): string => rich(x, y, size, cls, xml(s), extra)
const END = ' text-anchor="end"'
const SEMI = ' font-weight="600"'

// A text cut to fit `width` at `size` px, by a rough average glyph width.
const fit = (s: string, width: number, size: number): string => {
  const max = Math.max(1, Math.floor(width / (size * 0.56)))
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`
}

/**
 * Rough advance widths of the app's sans (SF Pro), in ems. Kept on the
 * generous side: too wide only moves a column, too narrow overlaps two.
 */
const advanceOf = (c: string, isBold: boolean): number => {
  const w = /[0-9$]/.test(c)
    ? 0.62
    : /[MW]/.test(c)
      ? 0.9
      : /[A-Z]/.test(c)
        ? 0.7
        : /[.,: ·]/.test(c)
          ? 0.3
          : /[il]/.test(c)
            ? 0.26
            : 0.56
  return isBold ? w * 1.05 : w
}

/** About how wide a text is drawn, in pixels, plus a pixel or two to spare. */
const textWidth = (s: string, size: number, isBold = false): number =>
  [...s].reduce((sum, c) => sum + advanceOf(c, isBold), 0) * size + 2

// Every section is a card of its own, as in Mission Control: a soft fill with
// round corners across the whole drawing, PAD inside on each side, a 10 px
// title in tracked capitals on the left and, at times, a grey note on its right.
const PAD = 16
const CARD_R = 10
const TITLE_Y = 26
const card = (W: number, H: number): string => `<rect class="card" x="0" y="0" width="${W}" height="${H}" rx="${CARD_R}"/>`
const cardTitle = (s: string): string => text(PAD, TITLE_Y, 10, 'm', s.toUpperCase(), `${SEMI} letter-spacing=".8"`)
const cardNote = (W: number, s: string): string => text(W - PAD, TITLE_Y, 12, 'mk', s, END)
// A bar sits centred on its text: half the cap height (~0.7 em) above the baseline.
const barTop = (baseline: number, size: number, h: number): number => baseline - size * 0.35 - h / 2
// The rule above a list's row `y`, rows `row` apart, its text 13 px: halfway
// between the middles of that row and the one before it.
const ruleAbove = (W: number, y: number, row: number): string => {
  const ly = (y - 4.5 - row / 2).toFixed(1)
  return `<line class="ln" x1="${PAD}" y1="${ly}" x2="${W - PAD}" y2="${ly}"/>`
}

/** What the spend card says: the range's name and totals, today's cost and the range's days. */
export type Spend = { label: string; totals: Totals; today: number; days: number; isToday: boolean }

// The spend card: the cost large and green; under it the tokens, sessions and
// requests on one line (requests, then sessions, left out where narrow); then
// today, the daily average and the session average, label left and figure right.
// The range of today has only the session average. A rule between rows.
const SPEND_ROW = 32
export const spendSvg = (W: number, s: Spend): string => {
  const t = s.totals
  const right = W - PAD
  const yCost = TITLE_Y + 46
  const yMeta = yCost + 26
  const yRow = yMeta + 38
  const tokens = fmtTokens(processed(t))
  const extras = [`${fmtCount(t.sessions)} sessions`, `${fmtCount(t.requests)} requests`]
  let shown = extras.length
  const metaWidth = (n: number): number => textWidth(`${tokens} tokens${extras.slice(0, n).map(x => ` · ${x}`).join('')}`, 13)
  while (shown > 0 && metaWidth(shown) > right - PAD) shown--
  const meta =
    `<tspan class="t"${SEMI}>${xml(tokens)}</tspan>` +
    xml(` tokens${extras.slice(0, shown).map(x => ` · ${x}`).join('')}`)
  const rows: [string, string][] = [
    ...(s.isToday
      ? []
      : ([
          [S.today, fmtCost(s.today)],
          [S.dailyAverage, fmtCost(t.cost / Math.max(1, s.days))],
        ] as [string, string][])),
    [S.sessionAverage, t.sessions > 0 ? fmtCost(t.cost / t.sessions) : '—'],
  ]
  const H = yRow + SPEND_ROW * (rows.length - 1) + 22
  // 38 px, smaller where a large cost would not fit the card.
  const cost = fmtCost(t.cost)
  let costSize = 38
  while (costSize > 22 && textWidth(cost, costSize, true) > right - PAD) costSize -= 2
  return svg(
    W,
    H,
    card(W, H) +
      cardTitle(`${S.spend} · ${s.label}`) +
      cardNote(W, S.estimated) +
      text(PAD, yCost, costSize, 'g', cost, SEMI) +
      rich(PAD, yMeta, 13, 'm', meta) +
      rows
        .map(([label, value], i) => {
          const y = yRow + i * SPEND_ROW
          return (i > 0 ? ruleAbove(W, y, SPEND_ROW) : '') + text(PAD, y, 13, 's', label) + text(right, y, 13, 't', value, END + SEMI)
        })
        .join(''),
  )
}

// Monotone cubic curve through the points (Fritsch–Carlson): no overshoot below zero.
const curve = (pts: [number, number][]): string => {
  const n = pts.length
  const p0 = pts[0]
  if (!p0) return ''
  if (n === 1) return `M${p0[0]},${p0[1]}`
  const x = pts.map(p => p[0])
  const y = pts.map(p => p[1])
  const m: number[] = []
  for (let i = 0; i < n - 1; i++) m.push(((y[i + 1] ?? 0) - (y[i] ?? 0)) / ((x[i + 1] ?? 0) - (x[i] ?? 0) || 1))
  const t: number[] = [m[0] ?? 0]
  for (let i = 1; i < n - 1; i++) {
    const a = m[i - 1] ?? 0
    const b = m[i] ?? 0
    t.push(a * b <= 0 ? 0 : (a + b) / 2)
  }
  t.push(m[n - 2] ?? 0)
  for (let i = 0; i < n - 1; i++) {
    const mi = m[i] ?? 0
    if (mi === 0) {
      t[i] = 0
      t[i + 1] = 0
      continue
    }
    const a = (t[i] ?? 0) / mi
    const b = (t[i + 1] ?? 0) / mi
    const s = a * a + b * b
    if (s > 9) {
      const k = 3 / Math.sqrt(s)
      t[i] = k * a * mi
      t[i + 1] = k * b * mi
    }
  }
  let d = `M${p0[0].toFixed(1)},${p0[1].toFixed(1)}`
  for (let i = 0; i < n - 1; i++) {
    const dx = ((x[i + 1] ?? 0) - (x[i] ?? 0)) / 3
    const c1 = [(x[i] ?? 0) + dx, (y[i] ?? 0) + (t[i] ?? 0) * dx]
    const c2 = [(x[i + 1] ?? 0) - dx, (y[i + 1] ?? 0) - (t[i + 1] ?? 0) * dx]
    d += `C${c1.map(v => (v ?? 0).toFixed(1)).join(',')} ${c2.map(v => (v ?? 0).toFixed(1)).join(',')} ${(x[i + 1] ?? 0).toFixed(1)},${(y[i + 1] ?? 0).toFixed(1)}`
  }
  return d
}

// A round step for the axis: 1, 2, 2.5 or 5 times a power of ten.
const niceStep = (max: number, ticks: number): number => {
  const rough = Math.max(max, 1) / ticks
  const mag = 10 ** Math.floor(Math.log10(rough))
  const f = rough / mag
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag
}

// The daily tokens card: the area across the card's inner width, dashed lines
// at round steps with their value on the right, a solid base line, a dot on the
// peak (named in the title's note), the first and last day under the base, and
// the middle one where the card is wide.
const CHART_H = 196
export const chartSvg = (W: number, days: { day: string; tokens: number }[]): string => {
  const top = TITLE_Y + 28
  const bottom = CHART_H - 30
  const x0 = PAD
  const x1 = W - PAD
  const max = Math.max(...days.map(d => d.tokens), 0)
  // Whole tokens: a tiny peak gets no 0.5 or 2.5 step.
  const step = Math.ceil(niceStep(max, 2))
  const ceil = Math.max(step, Math.ceil(max / step) * step)
  const yOf = (v: number): number => bottom - ((bottom - top) * v) / ceil
  const xOf = (i: number): number => (days.length <= 1 ? (x0 + x1) / 2 : x0 + ((x1 - x0) * i) / (days.length - 1))
  const steps = max > 0 ? Array.from({ length: Math.round(ceil / step) }, (_, i) => (i + 1) * step) : []
  const grid = steps.map(v => `<line class="ln" x1="${x0}" y1="${yOf(v).toFixed(1)}" x2="${x1}" y2="${yOf(v).toFixed(1)}" stroke-dasharray="2 3"/>`).join('')
  // Drawn after the area, so their halo covers the line where it passes under them.
  const gridLabels = steps.map(v => text(x1, yOf(v) - 4, 10.5, 'mk hl', fmtTokens(v), END)).join('')
  const pts = days.map((d, i): [number, number] => [xOf(i), yOf(d.tokens)])
  const line = curve(pts)
  const first = pts[0]
  const last = pts[pts.length - 1]
  const area = first && last ? `${line}L${last[0].toFixed(1)},${bottom}L${first[0].toFixed(1)},${bottom}Z` : ''
  const peakAt = days.findIndex(d => d.tokens === max)
  const peak = pts[peakAt]
  const label = (i: number, anchor: string): string => {
    const day = days[i]?.day
    return day ? text(xOf(i), CHART_H - 12, 10.5, 'mk', shortDay(day), ` text-anchor="${anchor}"`) : ''
  }
  return svg(
    W,
    CHART_H,
    card(W, CHART_H) +
      cardTitle(S.chartCard) +
      (max > 0 ? cardNote(W, `peak ${fmtTokens(max)}`) : '') +
      grid +
      `<line class="ln" x1="${x0}" y1="${bottom}" x2="${x1}" y2="${bottom}"/>` +
      (area ? `<path class="gf" d="${area}"/><path class="gs" d="${line}" fill="none" stroke-width="2" stroke-linejoin="round"/>` : '') +
      (max > 0 && peak ? `<circle class="g" cx="${peak[0].toFixed(1)}" cy="${peak[1].toFixed(1)}" r="3"/>` : '') +
      gridLabels +
      label(0, 'start') +
      (days.length > 2 && W >= 520 ? label(Math.floor((days.length - 1) / 2), 'middle') : '') +
      (days.length > 1 ? label(days.length - 1, 'end') : ''),
  )
}

// The tokens card: one row per kind, its label left, a bar of its share of the
// processed tokens, and its figure right, as Mission Control's limit rows. The
// bars start on one edge, right of the widest label, and end on another, left
// of the widest figure. The processed total is the title's note.
const TOKEN_ROW = 28
const TOKEN_BAR_H = 5
export const tokensSvg = (W: number, t: Totals): string => {
  const total = processed(t)
  const cells: [string, number][] = [
    ['Cached input', t.cacheRead],
    ['Cache write', t.cacheWrite],
    ['Output', t.output],
    ['Uncached input', t.input],
  ]
  const right = W - PAD
  const barX = PAD + Math.max(...cells.map(([label]) => textWidth(label, 13))) + 14
  const valueW = Math.max(...cells.map(([, v]) => textWidth(fmtTokens(v), 13, true))) + 14
  const barW = Math.max(20, right - valueW - barX)
  const yRow = TITLE_Y + 32
  const H = yRow + TOKEN_ROW * (cells.length - 1) + 24
  const body = cells
    .map(([label, v], i) => {
      const y = yRow + i * TOKEN_ROW
      const by = barTop(y, 13, TOKEN_BAR_H).toFixed(1)
      const fill = total > 0 && v > 0 ? Math.max(TOKEN_BAR_H, (barW * v) / total) : 0
      return (
        text(PAD, y, 13, 's', label) +
        `<rect class="k" x="${barX.toFixed(1)}" y="${by}" width="${barW.toFixed(1)}" height="${TOKEN_BAR_H}" rx="${TOKEN_BAR_H / 2}"/>` +
        (fill ? `<rect class="ml" x="${barX.toFixed(1)}" y="${by}" width="${fill.toFixed(1)}" height="${TOKEN_BAR_H}" rx="${TOKEN_BAR_H / 2}"/>` : '') +
        text(right, y, 13, 't', fmtTokens(v), END + SEMI)
      )
    })
    .join('')
  return svg(W, H, card(W, H) + cardTitle(S.tokens) + cardNote(W, `${fmtTokens(total)} processed`) + body)
}

// The breakdown card, as Mission Control's usage table: the column labels on a
// line of their own, then one row per model, day or project, its name in the
// row grey and its tokens, share and cost on the right, a rule between rows.
// No total row: the spend card above has it. Below SHARE_MIN_W the share column
// is left out, so the names keep some room.
const TABLE_ROW = 32
const SHARE_MIN_W = 330
export const tableSvg = (W: number, rows: Row[], column: string, total: number): string => {
  const hasShare = W >= SHARE_MIN_W
  const usdX = W - PAD
  const shareX = usdX - 78
  const tokensX = hasShare ? shareX - 60 : usdX - 78
  const nameW = tokensX - 56 - PAD
  const yLabels = TITLE_Y + 26
  const yRow = yLabels + 26
  const H = yRow + TABLE_ROW * Math.max(0, rows.length - 1) + 22
  const head =
    text(tokensX, yLabels, 11, 'mk', 'Tokens', END) +
    (hasShare ? text(shareX, yLabels, 11, 'mk', 'Share', END) : '') +
    text(usdX, yLabels, 11, 'mk', 'USD', END)
  const body = rows
    .map((r, i) => {
      const y = yRow + i * TABLE_ROW
      return (
        (i > 0 ? ruleAbove(W, y, TABLE_ROW) : '') +
        text(PAD, y, 13, 's', fit(r.name, nameW, 13)) +
        text(tokensX, y, 13, 't', fmtTokens(r.tokens), END) +
        (hasShare ? text(shareX, y, 13, 'm', fmtShare(r.tokens, total), END) : '') +
        text(usdX, y, 13, 't', fmtCost(r.cost), END)
      )
    })
    .join('')
  return svg(W, H, card(W, H) + cardTitle(`${S.breakdown} by ${column.toLowerCase()}`) + head + body)
}

// Rows of blocks for the terminal's daily chart.
const BLOCK_W = 20
const blockBar = (v: number, max: number): string => {
  const n = max > 0 ? Math.round((v / max) * BLOCK_W) : 0
  return '█'.repeat(n) + '·'.repeat(BLOCK_W - n)
}

// The days the chart draws: the range's, or the last week for today.
const chartDays = (v: View, r: RangeId): View['daily'] => {
  const days = new Set(r === 'today' ? daysOf('7d', v.today) : daysOf(r, v.today))
  return v.daily.filter(d => days.has(d.day))
}

// ---------------------------------------------------------------------------

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // A pane left open keeps the title it was opened with, also across
    // updates: opening its id again retitles it. A failure keeps the old title
    // and never costs the command or the refresh below.
    try {
      const open = (await $.ui.panes()).find(p => p.id === PANE)
      if (open && open.title !== S.pane) await $.ui.open({ id: PANE, title: S.pane })
    } catch {
      // The title stays as it was.
    }
    await $.command.register({
      name: COMMAND,
      description: 'Show or hide the Usage pane: estimated cost and tokens by day, model and project',
    })
    // Prices first where they come quickly; the built-in table counts until then.
    void (async () => {
      await Promise.race([loadPrices($).catch(() => undefined), $.clock.sleep(PRICE_WAIT_MS)])
      await refresh($)
    })()
    $.clock.every(RESCAN_EVERY_MS, () => void refresh($))
    return started
  })

  on('command.run', { command: COMMAND }, async $ => {
    const isOpen = await togglePane($)
    const v = await read($, view)
    const summary = v.isReady
      ? ` Today ${fmtCost(v.ranges.today.totals.cost)}, ${monthName(v.today)} ${fmtCost(v.ranges.month.totals.cost)} (${S.estimate}).`
      : ''
    return { text: (isOpen ? S.opened : S.closed) + summary }
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if ((await $.clock.now()) - lastScanAt > RESCAN_AFTER_TURN_MS) void refresh($)
    return done
  })

  // The icon beside the message box, in the row under it: a press opens or closes the pane.
  // A cell of width 0 takes no room; its float counts from the prompt's right edge.
  // Where the gutter or the float's reach is too short, the icon is left out.
  on('ui.render', { component: 'BesidePrompt' }, async ($, e, next) => {
    if (e.surface !== 'terminal' && e.surface !== 'desktop') return next(e)
    // The gutter's columns, counted from the prompt's right edge.
    const desktop = e.surface === 'desktop' ? desktopPlace(e.props.maxColumns) : undefined
    const place = e.surface === 'desktop' ? desktop : TERMINAL_PLACE
    if (!place || e.props.maxColumns < place.reach) return next(e)
    // Columns from the pane's right edge to the region's left.
    if (e.props.floatColumns < e.props.maxColumns - place.left) return next(e)
    const { Box, Client } = $.ui.resolve(e)
    const props: ChipProps = desktop ? { isText: false, squarePx: desktop.squarePx } : { isText: true }
    return (
      <Box width={0}>
        <Box position="absolute" left={place.left} bottom={place.bottom} width={place.columns} height={place.rows}>
          <Client key={CHIP} module="./chip.tsx" props={props} width="100%" height="100%" />
        </Box>
      </Box>
    )
  })

  on('ui.message', async ($, e, next) => {
    if (e.element === CHIP && e.data === OPEN) await togglePane($)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Text, Button, Progress } = ui
    const v: View = await read($, view)
    const r: RangeId = await read($, range)
    const b: Breakdown = await read($, breakdown)
    const cols = Math.max(24, e.props.bodyColumns || 40)

    if (!v.isReady) {
      const p = v.progress
      return (
        <Box flexDirection="column" gap={1}>
          <Text dimColor>
            {S.reading}
            {p ? ` · ${fmtCount(p.done)} / ${fmtCount(p.total)} files` : '…'}
          </Text>
          {p ? <Progress label={S.reading} value={p.done} max={Math.max(1, p.total)} /> : null}
        </Box>
      )
    }

    const rv = v.ranges[r]
    const t = rv.totals
    const days = chartDays(v, r)
    const rows = rowsFor(rv, b)
    const column = BREAKDOWNS.find(x => x.id === b)?.column ?? 'Model'

    const tabs = (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap={1}>
          <Box flexDirection="row" flexWrap="wrap" gap={1}>
            {RANGES.map(x => (
              <Button
                key={`range-${x.id}`}
                label={x.label(v.today)}
                variant={x.id === r ? 'primary' : 'secondary'}
                onPress={() => void update($, range, () => x.id)}
              />
            ))}
          </Box>
          <Button key="refresh" variant="secondary" onPress={() => void refresh($)}>
            <Text size="title">{S.refreshIcon}</Text>
          </Button>
        </Box>
        {v.error ? <Text color="error">{v.error}</Text> : null}
      </Box>
    )

    const breakdownButtons = (
      <Box flexDirection="row" gap={1}>
        {BREAKDOWNS.map(x => (
          <Button
            key={`by-${x.id}`}
            label={x.label}
            variant={x.id === b ? 'primary' : 'secondary'}
            onPress={() => void update($, breakdown, () => x.id)}
          />
        ))}
      </Box>
    )
    const switcher = (
      <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap={1} flexWrap="wrap">
        <Text bold>{S.breakdown}</Text>
        {breakdownButtons}
      </Box>
    )

    if (e.surface === 'desktop' && 'Svg' in ui) {
      const { Svg } = ui
      // Drawn a little wider than the pane, then fitted to it: with no width
      // given, the app shrinks the markup to the slot, so every section ends at
      // the same right edge as the buttons above it.
      const pad = sidePadding(cols)
      const W = Math.max(240, Math.min(1400, Math.round((cols - 2 * pad) * PX_PER_COLUMN)))
      const pic = (key: string, source: string, alt: string) => <Svg key={key} source={source} alt={alt} />
      const spend: Spend = {
        label: RANGE_TITLES[r](v.today),
        totals: t,
        today: v.ranges.today.totals.cost,
        days: daysOf(r, v.today).length,
        isToday: r === 'today',
      }
      // The breakdown's buttons are the app's own, so they sit on a row of
      // their own right above its card, on the card's right edge.
      return (
        <Box flexDirection="column" gap={SECTION_GAP} paddingX={pad} paddingTop={TOP_PADDING}>
          {tabs}
          {pic('spend', spendSvg(W, spend), `${fmtCost(t.cost)} estimated, ${fmtTokens(processed(t))} tokens, ${t.sessions} sessions`)}
          {pic('chart', chartSvg(W, days), `${S.chartCard}, ${days.length} days`)}
          {pic('tokens', tokensSvg(W, t), S.tokens)}
          <Box flexDirection="column" gap={SECTION_GAP}>
            <Box flexDirection="row" justifyContent="flex-end">
              {breakdownButtons}
            </Box>
            {rows.length ? pic('table', tableSvg(W, rows, column, processed(t)), `${S.breakdown} by ${column.toLowerCase()}`) : <Text dimColor>{S.noData}</Text>}
          </Box>
        </Box>
      )
    }

    // Terminal, VS Code and mobile: the same sections as text.
    const maxDay = Math.max(...days.map(d => d.tokens), 0)
    return (
      <Box flexDirection="column" gap={1}>
        {tabs}
        <Box flexDirection="column">
          <Text size="title" weight="semibold" tabular>
            {fmtCost(t.cost)}
          </Text>
          <Text dimColor>{`${fmtCount(t.sessions)} sessions · ${fmtCount(t.requests)} requests`}</Text>
          <Text color="#2E7D52">{`${fmtTokens(processed(t))} tokens`}</Text>
        </Box>
        <Box flexDirection="column">
          <Text bold>{S.chart}</Text>
          <Box flexDirection="column" overflowX="scroll">
            {days.slice(-31).map(d => (
              <Text mono dimColor={d.tokens === 0}>
                {`${shortDay(d.day).padStart(6)} ${blockBar(d.tokens, maxDay)} ${fmtTokens(d.tokens)}`}
              </Text>
            ))}
          </Box>
        </Box>
        <Box flexDirection="column">
          <Text bold>{S.totals}</Text>
          <Text>{`Cached input ${fmtTokens(t.cacheRead)} · Uncached input ${fmtTokens(t.input)}`}</Text>
          <Text>{`Cache write ${fmtTokens(t.cacheWrite)} · Output ${fmtTokens(t.output)}`}</Text>
        </Box>
        {switcher}
        <Box flexDirection="column">
          {rows.length === 0 ? <Text dimColor>{S.noData}</Text> : null}
          {rows.map(row => (
            <Box key={`row-${row.name}`} flexDirection="row" justifyContent="space-between" gap={1}>
              <Text wrap="truncate">{row.name}</Text>
              <Text tabular>
                {fmtCost(row.cost)}
                <Text dimColor>{` ${fmtShare(row.tokens, processed(t))} ${fmtTokens(row.tokens)}`}</Text>
              </Text>
            </Box>
          ))}
        </Box>
      </Box>
    )
  })
}
