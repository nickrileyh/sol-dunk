# Sol Dunk tests

One command for the fast suite, run it after every change:

```
npm test
```

| Command | What it checks | Time |
|---|---|---|
| `npm test` | Unit tests (`tests/unit/`): physics determinism, level generation, replay, swish vs rim, streak tiers, the max-win cap, the paytable against the house-edge rules, fair seeds (the browser's HMAC against the server's), the daily pot, duels, special levels, missions, rakeback, trophy SOL, and that the committed builds match `src/` | ~2 s |
| `npm run test:stats` | The house edge with the bots (`tests/stats/`): return at checkpoints 1 to 3 for average and good players in each mode against the design doc's table and the CLAUDE.md caps, and how far each bot gets in a duel. `SOL_DUNK_RUNS=8000` for tighter numbers | ~25 s |
| `npm run test:browser` | Playwright smoke tests (`tests/browser/`): the built demo loads with no errors, a novice busts and loses the bet, perfect play cashes out at checkpoint 2 for bet × total, every tab opens. Needs `npm ci` and `npx playwright install chromium` once; `HEADED=1` to watch | ~1 min |
| `npm run test:server` | The server's own tests (game flow, money flow, security) on a throwaway Postgres. Needs `cd server && npm ci` once | ~40 s |
| `npm run test:all` | All of the above | |

GitHub Actions (`.github/workflows/tests.yml`) runs all four on every push and pull request, plus `node sim/same.cjs`, which must print digest `a38a47c6b066bfd3` while the paytable stands.

## When a test fails

- **"regular levels play tap for tap the same"** (`tests/unit/engine.test.cjs`): the engine or the bot now plays differently. That's the CLAUDE.md rule "Physics changes need new payouts": bump `VERSION`, re-run `node sim/run.cjs` and `npm run calibrate`, then update the digest in the test (and in the workflow).
- **"the committed builds match src/"**: run `npm run build` and commit `dist/` and `index.html` with `src/`.
- **Paytable or house-edge tests**: never edit `src/paytable.cjs` by hand; re-run the calibration.
- The tests describe what the design doc and CLAUDE.md say the game does. If a test and the code disagree and you're sure the code is right, change the doc and the test together, and say so in the commit.

## Adding tests

Plain `node:test` with `node:assert`, no other dependencies (Playwright only for `tests/browser/`). Name files `*.test.cjs`. `tests/helpers.cjs` has `playBot(level, skill, salt)`, which flies any course with the game's autopilot and returns its taps, final state and events.
