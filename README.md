# usage-stats

A Claude Code mod that shows what your Claude Code use would cost at API list prices, read from this machine's transcripts.

## What it shows

- **Icon beside the message box:** three thin bars, level with the middle of the box, that light up on hover. A click opens or closes the Usage pane. It shows in the desktop app's Code tab and, as `▂▄▆`, in the terminal's fullscreen layout.
- **Usage pane**, with tabs for today, 7 days, 30 days, this month and 90 days:
  - Estimated cost, then sessions, requests and processed tokens.
  - A chart of processed tokens per day.
  - Totals: processed, cached input, uncached input, output and cache savings.
  - A breakdown by model, day or project, with cost, token share and tokens.
  - A refresh button (↻) at the right of the range tabs, to scan again now.
- **`/usage-stats`:** opens or closes the pane and prints today's and this month's figures.

The desktop app draws the charts. The terminal shows the same figures as text.

## Install

```text
/plugin marketplace add davidbalivo/usage-stats
/plugin install usage-stats@usage-stats
```

Then run `/reload-plugins`.

## Where the figures come from

- Claude Code's own transcripts in `~/.claude/projects/**/*.jsonl` (or `$CLAUDE_CONFIG_DIR/projects`), subagents and workflows included.
- Each scan reads only what was added since the last one. The first scan reads everything and can take a few minutes.
- Claude Code writes a response once per content block and copies earlier messages into resumed or forked sessions. Each response counts once, by its message id and request id, at the highest token counts its lines report.
- The totals are kept in `ledger.json` in the plugin's data folder, so history survives Claude Code's cleanup of old transcripts.
- Prices: the same three sources as mission-control. First the official pricing page, then the last good copy of it, then a built-in table. 1-hour cache writes cost twice the input price.
- Cache savings: cache-read tokens × (input price − cache-read price).
- Days are cut in the machine's time zone.
- Scans run at session start, after a turn (at most every 30 s) and every 5 minutes.

## Limits

- **It is an estimate, not your bill.** On a subscription, use inside the plan is not billed per token.
- Only this machine's transcripts count: not other computers, not cloud sessions.
- Fast mode surcharges are not priced.
- A line longer than 4 MiB is skipped.
