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
  totals: 'Totals',
  breakdown: 'Breakdown',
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
// Drawing for desktop: SVG sections in the app's light or dark colors.

/**
 * CSS pixels per pane column, a little above the desktop's code-font advance,
 * so the SVGs come out at least as wide as the pane and are only ever shrunk.
 */
const PX_PER_COLUMN = 9.5
/** Rows between the pane's sections. */
const SECTION_GAP = 4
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
const STYLE = `<style>
text{font-family:${FONT};font-variant-numeric:tabular-nums}
.t{fill:#1F1E1D}.m{fill:#73726D}.a{fill:#2E7D52}.as{stroke:#2E7D52}.af{fill:#2E7D52;fill-opacity:.14}
.ln{stroke:#E8E6DF}.k0{fill:#B9B6AD}.k1{fill:#8F8C84}.k2{fill:#D6D3CA}.k3{fill:#1F1E1D}.tr{fill:#EFEDE6}
@media (prefers-color-scheme: dark){.t{fill:#ECEBE8}.m{fill:#97968F}.a{fill:#5DBE8A}.as{stroke:#5DBE8A}.af{fill:#5DBE8A;fill-opacity:.16}
.ln{stroke:#34332F}.k0{fill:#6E6C66}.k1{fill:#4F4E4A}.k2{fill:#8F8D86}.k3{fill:#ECEBE8}.tr{fill:#2A2A28}}
</style>`

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const svg = (W: number, H: number, body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${STYLE}${body}</svg>`
const text = (x: number, y: number, size: number, cls: string, s: string, extra = ''): string =>
  `<text class="${cls}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${size}"${extra}>${xml(s)}</text>`
const END = ' text-anchor="end"'
const SEMI = ' font-weight="600"'

// A text cut to fit `width` at `size` px, by a rough average glyph width.
const fit = (s: string, width: number, size: number): string => {
  const max = Math.max(1, Math.floor(width / (size * 0.56)))
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`
}

const HERO_H = 92
export const heroSvg = (W: number, t: Totals): string =>
  svg(
    W,
    HERO_H,
    text(0, 46, 44, 't', fmtCost(t.cost), SEMI) +
      text(0, 70, 13, 'm', `${fmtCount(t.sessions)} sessions · ${fmtCount(t.requests)} requests`) +
      text(0, 88, 13, 'a', `${fmtTokens(processed(t))} tokens`, SEMI),
  )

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

const CHART_H = 210
export const chartSvg = (W: number, days: { day: string; tokens: number }[]): string => {
  const titleH = 26
  const top = titleH + 12
  const bottom = CHART_H - 24
  const max = Math.max(...days.map(d => d.tokens), 0)
  const step = niceStep(max, 3)
  const ceil = Math.max(step, Math.ceil(max / step) * step)
  const labels = Array.from({ length: Math.round(ceil / step) + 1 }, (_, i) => i * step)
  const axisW = Math.max(...labels.map(v => fmtTokens(v).length)) * 7 + 10
  const x0 = axisW
  const x1 = W - 4
  const yOf = (v: number): number => bottom - ((bottom - top) * v) / ceil
  const grid = labels
    .map(v => `<line class="ln" x1="${x0}" y1="${yOf(v).toFixed(1)}" x2="${x1}" y2="${yOf(v).toFixed(1)}"/>` + text(axisW - 8, yOf(v) + 4, 11, 'm', fmtTokens(v), END))
    .join('')
  const xOf = (i: number): number => (days.length <= 1 ? (x0 + x1) / 2 : x0 + ((x1 - x0) * i) / (days.length - 1))
  const pts = days.map((d, i): [number, number] => [xOf(i), yOf(d.tokens)])
  const line = curve(pts)
  const first = pts[0]
  const last = pts[pts.length - 1]
  const area = first && last ? `${line}L${last[0].toFixed(1)},${bottom}L${first[0].toFixed(1)},${bottom}Z` : ''
  const mid = days[Math.floor((days.length - 1) / 2)]
  const xl = (i: number, day: string | undefined, anchor: string): string =>
    day ? text(xOf(i), CHART_H - 4, 11, 'm', shortDay(day).toUpperCase(), ` text-anchor="${anchor}" letter-spacing=".04em"`) : ''
  return svg(
    W,
    CHART_H,
    text(0, 16, 15, 't', S.chart, SEMI) +
      grid +
      (area ? `<path class="af" d="${area}"/><path class="as" d="${line}" fill="none" stroke-width="2" stroke-linejoin="round"/>` : '') +
      xl(0, days[0]?.day, 'start') +
      (days.length > 2 ? xl(Math.floor((days.length - 1) / 2), mid?.day, 'middle') : '') +
      (days.length > 1 ? xl(days.length - 1, days[days.length - 1]?.day, 'end') : ''),
  )
}

/**
 * Rough advance widths of the app's sans (SF Pro), in ems, for the characters
 * the totals draw. Kept on the generous side: too wide only moves a column,
 * too narrow cuts the last one at the drawing's right edge.
 */
const advanceOf = (c: string, isBold: boolean): number => {
  const w = /[0-9$]/.test(c)
    ? 0.62
    : /[MW]/.test(c)
      ? 0.9
      : /[A-Z]/.test(c)
        ? 0.7
        : /[.,: ]/.test(c)
          ? 0.3
          : /[il]/.test(c)
            ? 0.26
            : 0.56
  return isBold ? w * 1.05 : w
}

/** About how wide a text is drawn, in pixels, plus a pixel or two to spare. */
const textWidth = (s: string, size: number, isBold = false): number =>
  [...s].reduce((sum, c) => sum + advanceOf(c, isBold), 0) * size + 2

/**
 * The totals in one row (or 3 or 2 to a row where narrow), spread over the
 * whole width as a grid: each column as wide as its widest cell, every row
 * sharing the columns' left edges, the first column at the left edge, the last
 * ending at the right, with equal room between them.
 */
export const totalsSvg = (W: number, t: Totals): string => {
  const cells: [string, string][] = [
    ['Processed tokens', fmtTokens(processed(t))],
    ['Cached input', fmtTokens(t.cacheRead)],
    ['Uncached input', fmtTokens(t.input)],
    ['Cache write', fmtTokens(t.cacheWrite)],
    ['Output', fmtTokens(t.output)],
  ]
  const cols = W >= 640 ? 5 : W >= 330 ? 3 : 2
  const rowH = 58
  const top = 34
  const rows: [string, string][][] = []
  for (let i = 0; i < cells.length; i += cols) rows.push(cells.slice(i, i + cols))
  const widths = Array.from({ length: cols }, (_, j) =>
    Math.max(0, ...rows.map(row => row[j]).map(c => (c ? Math.max(textWidth(c[0], 12), textWidth(c[1], 21, true)) : 0))),
  )
  const room = Math.max(0, W - widths.reduce((a, b) => a + b, 0))
  const gap = cols > 1 ? room / (cols - 1) : 0
  const lefts = widths.map((_, j) => widths.slice(0, j).reduce((a, b) => a + b, 0) + j * gap)
  const body = rows
    .map((row, r) => {
      const y = top + r * rowH
      return row
        .map(([label, value], j) => {
          const x = lefts[j] ?? 0
          return text(x, y + 14, 12, 'm', label) + text(x, y + 40, 21, 't', value, SEMI)
        })
        .join('')
    })
    .join('')
  return svg(W, top + rows.length * rowH, text(0, 16, 15, 't', S.totals, SEMI) + body)
}

const TABLE_ROW_H = 46
export const tableSvg = (W: number, rows: Row[], column: string, total: number): string => {
  const headH = 30
  const tokensX = W - 2
  const shareX = tokensX - 70
  const costX = shareX - 72
  const nameX = 26
  const nameW = costX - 92 - nameX
  const maxCost = Math.max(...rows.map(r => r.cost), 0.0001)
  const head =
    text(4, 18, 12, 'm', '#') +
    text(nameX, 18, 12, 'm', column) +
    text(costX, 18, 12, 'm', 'Cost', END) +
    text(shareX, 18, 12, 'm', 'Share', END) +
    text(tokensX, 18, 12, 'm', 'Tokens', END) +
    `<line class="ln" x1="0" y1="${headH - 0.5}" x2="${W}" y2="${headH - 0.5}"/>`
  const body = rows
    .map((r, i) => {
      const y = headH + i * TABLE_ROW_H
      const mid = y + 22
      const barW = Math.max(3, ((costX - 92 - nameX) * r.cost) / maxCost)
      return (
        text(4, mid + 4, 13, 'm', String(i + 1)) +
        text(nameX, mid, 14, 't', fit(r.name, nameW, 14)) +
        `<rect class="a" x="${nameX}" y="${mid + 9}" width="${barW.toFixed(1)}" height="2.5" rx="1.25"/>` +
        text(costX, mid + 4, 14, 't', fmtCost(r.cost), END) +
        text(shareX, mid + 4, 14, 'm', fmtShare(r.tokens, total), END) +
        text(tokensX, mid + 4, 14, 'm', fmtTokens(r.tokens), END) +
        `<line class="ln" x1="0" y1="${y + TABLE_ROW_H - 0.5}" x2="${W}" y2="${y + TABLE_ROW_H - 0.5}"/>`
      )
    })
    .join('')
  return svg(W, headH + rows.length * TABLE_ROW_H, head + body)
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

    const switcher = (
      <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap={1} flexWrap="wrap">
        <Text bold>{S.breakdown}</Text>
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
      return (
        <Box flexDirection="column" gap={SECTION_GAP} paddingX={pad} paddingTop={TOP_PADDING}>
          {tabs}
          {pic('hero', heroSvg(W, t), `${fmtTokens(processed(t))} tokens, ${t.sessions} sessions, ${fmtCost(t.cost)} estimated`)}
          {pic('chart', chartSvg(W, days), `${S.chart}, ${days.length} days`)}
          {pic('totals', totalsSvg(W, t), S.totals)}
          {switcher}
          {rows.length ? pic('table', tableSvg(W, rows, column, processed(t)), `${S.breakdown} by ${column.toLowerCase()}`) : <Text dimColor>{S.noData}</Text>}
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
