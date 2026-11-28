export type RangeId = 'today' | '7d' | '30d' | 'month' | '90d'

/** Money in USD and token counts of a range. */
export type Totals = {
  cost: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  requests: number
  /** Sessions that sent at least one counted response. */
  sessions: number
  /** What cache reads saved against sending those tokens uncached, in USD. */
  savings: number
}

/** One model, project or day in a range. */
export type Row = { name: string; cost: number; tokens: number }

/** Models and projects most expensive first; days with use, newest first. */
export type RangeView = { totals: Totals; models: Row[]; projects: Row[]; days: Row[] }

export type Breakdown = 'model' | 'day' | 'project'

/** What the band and the pane draw, rebuilt after each scan. */
export type View = {
  /** False until the first scan of this session has finished. */
  isReady: boolean
  /** Files read so far and in all, while a scan runs; absent otherwise. */
  progress?: { done: number; total: number }
  /** When the last scan finished, ms since the epoch; 0 before any. */
  updatedAt: number
  /** `updatedAt` as `HH:MM` in `zone`. */
  updatedTime: string
  /** Transcript files the last scan saw. */
  files: number
  /** Today as `YYYY-MM-DD` in the machine's time zone. */
  today: string
  /** The time zone days are cut in. */
  zone: string
  /** The last 90 days, oldest first, a day with no use at 0. */
  daily: { day: string; cost: number; tokens: number }[]
  ranges: Record<RangeId, RangeView>
  /** Why the last scan failed, if it did. */
  error?: string
}

/**
 * What the hooks module hands the icon beside the prompt: whether to draw it as
 * text, where cells are whole, and the hover square's width in pixels (20 if
 * absent), narrower in a short gutter.
 */
export type ChipProps = { isText: boolean; squarePx?: number }

declare module 'claude-code' {
  interface PluginState {
    'usage-stats': {
      view: Shaped<View>
      range: RangeId
      breakdown: Breakdown
    }
  }
}
