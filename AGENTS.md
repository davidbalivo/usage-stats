# usage-stats

## Version

`MAJOR.MINOR.PATCH` ([Semantic Versioning](https://semver.org)), same value in both files:

- `.claude-plugin/marketplace.json`
- `plugins/usage-stats/.claude-plugin/plugin.json`

Bumps:

- One bump per published change: without it, no update for installed copies.
- Default: PATCH only (`0.1.0` → `0.1.1`).
- MINOR or MAJOR: never an own decision. If the changes seem to need one, ask first, with the reason. No clear yes: PATCH.

## Ledger

- `ledger.json` in `CLAUDE_PLUGIN_DATA`, shape checked by `ledgerOf` in `hooks/ledger.ts`.
- A change to its shape bumps `LEDGER_VERSION`. An older ledger is then discarded and rebuilt from the transcripts.
- A change to what `View` holds changes its shape name in `hooks/register.tsx` (`view-2`), so a stored view from an older version is dropped.

## Prices

- `hooks/prices.ts` is a copy of mission-control's price code. A fix there applies here too.
