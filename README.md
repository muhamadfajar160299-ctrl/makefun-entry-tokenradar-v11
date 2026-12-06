# Token Radar v11 — Farlight Radar

[![rank](https://make.fun/badge/token-radar-01/muhamadfajar160299-ctrl/makefun-entry-tokenradar-v11/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/muhamadfajar160299-ctrl/makefun-entry-tokenradar-v11/reward.svg)](https://make.fun/bounty/token-radar-01)

A token launch radar for the [Token Radar bounty](https://make.fun/bounty/token-radar-01): it ranks the protocols that record no token by an implied launch value, and shows a reader how to farm each one.

## What it does

`main.ts` (Node 22, standard library only) reads the sealed snapshot at `/input/snapshot.json` and writes to `/output`:

- `board.json` — 198 ranked rows (watchlist 40/40), each with a farm plan.
- `dashboard/` — the page (`index.html`, `app.css`, `app.js`, generated `data.js`).
- `screenshots/` — board, detail view, filtered view (1280×800).
- `dossier.json` — built with `buildDossier` from `vendor/makefun-board.ts`.

## The model

Launch value is fitted at run time from the snapshot itself — OLS of log market cap on log TVL, age and chain count over the 128 traded comparables:

`launch = exp(7.665304 + 0.490623·ln(TVL) − 0.085544·age + 0.012778·chains) × (1 + 0.25·growth)`

Validation (median error factor): leave-one-out ×3.55, walk-forward ×3.38 (fit on the 66 earliest-listed, tested on the 29 latest-listed). The 7-day growth enters as a stated, bounded tilt: the fitted growth coefficient on these comparables is −4.1, so a fitted term would be an artefact, not a signal. Implied value = launch × odds, with odds from a stated logit. Range P25–P75 is the residual factor ×4.05.

Ranked universe: the 198 protocols that record no token and pass the house watchlist rule (CEX / bridge / liquid-staking categories, exchange-named protocols, version-marked names and wrapped/staked names are excluded — those are products of tokens that already trade). The 416 protocols with a token record are never launch targets.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
```

Deterministic: two runs write byte-identical outputs.

## License

MIT — see [LICENSE](LICENSE).
