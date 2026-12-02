# Handoff: app (contraption) turns run on Gemini, like Codex's

Checked on main dabb4f18b (2026-12-01), with #2583's branch (Gemini minion turns) not yet shipped.

## Goal
A person with the Gemini switch on, or an app turn given a Gemini model, gets that app turn on Gemini (agy in their own container), the way app turns already follow the Codex switch.

## Their words
- Cara, 2026-12-01: "I thought you told me we couldnt support gemini? https://antigravity.google/docs/cli/headless/", then "Build it now" on the Taskmaster's card.
- Cara, 2026-12-01, on #2583's first card, "Where": "Everywhere Codex runs".
- Cara, 2026-12-01, on #2583's second card: "Split after the core". This is the app-turns piece of that split.

## Done when
- An app turn for a person whose Gemini switch is on runs on agy in their container, through the same shim and tripwire hook as #2583's minion turns. A test with a fake agy shows it.
- An app turn given a Gemini model id (`gemini-4-neon` and the other two in `src/gemini.ts` GEMINI_MODELS) runs on Gemini. Today it falls back to the app's Claude default: `src/contraption-turns.ts`, the `shortcut:` comment #2583 left.
- A person with no Gemini login falls back to Claude with a note, as Codex's app turns do.
- A blind app turn stays on Claude, as it does for Codex (`src/contraption-turns.ts:217`).
- The Settings card's line "Apps stay on Claude for now" (`public/gemini.js`) is removed.

## Already shipped on this
- #2583 (Gemini minion and Taskmaster turns) is where the shim, hook, model map and sign-in live: `src/gemini-turn.ts`, `src/gemini.ts`, `src/gemini-link.ts`, `deploy/claude-container/gemini/citadel-hook.mjs`. Start this only once it is live.
- Codex's app turns: `src/contraption-turns.ts`, from `wantCodex` (line ~497 on main dabb4f18b), `CODEX_FILES`, `codexKey`, `codexLogFile`.
- Main dabb4f18b has nothing else for Gemini app turns.

## Leave alone
- Codex's app-turn path and Claude's: same behaviour.
- `src/contraption-turns.ts` is 1085 lines and the limit is 1500. Put the Gemini branch in a new module if it needs more than about 150 lines.
- Run `who-touches src/contraption-turns.ts` first.

## Ruled out or tried
- "One at a time" (Cara, 2026-12-01): the Gemini and Codex switches can't both be on. `src/plan-usage.ts` enforces it, so app turns only need to read the one that's on.
- Plan login only, no API keys (Cara, 2026-12-01).
- Live agy facts (stream-json in and out, text only, no image blocks): `reports/agy-probe-findings.md`.

## Read first
- `src/contraption-turns.ts`: Codex's app-turn branch, the one to mirror.
- `src/gemini-turn.ts` and `src/turn-launch.ts` (`turnChoice`, the Gemini launch): how a minion's Gemini turn is launched.
- `docs/adr/0049-gemini-runner.md`: the decisions.
- `reports/agy-probe-findings.md` in the shared folder: what agy does headless.

## Model
Opus 5.5 high. It touches turn routing and whose login a turn runs on.
Expected cost: ~$20
Ships to main. It needs #2583 live first.
