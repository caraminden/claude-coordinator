# Handoff: Gemini as a second-opinion code reviewer, beside Codex's

Checked on main dabb4f18b (2026-12-01), with #2583's branch (Gemini minion turns) not yet shipped.

## Goal
Self-review's second opinion also runs on Gemini when the person is signed in to Gemini: `citadel-gemini-review`, mirroring `citadel-codex-review`.

## Their words
- Cara, 2026-12-01, on #2583's first card: "A switch, like Codex", adding "We should also use if for automatic code review like codex".
- Cara, 2026-12-01, on #2583's second card, asked which reviews run when someone has both Codex and Gemini: "Both". Then "Split after the core": this is the review piece of that split.

## Done when
- (new: built here, as `tools/citadel-gemini-review` beside `tools/citadel-codex-review`) `citadel-gemini-review --check` prints `ready` when the turn's person is signed in to Gemini in their container. Otherwise it prints why not, the same way Codex's does.
- `citadel-gemini-review` reviews a diff read-only on the person's own Gemini (agy in their container) and prints findings in the reviewer's format. It skips with exit 4 when their Gemini quota is near its limit, as Codex's does at 80%.
- self-review's "Codex second opinion" section (`rg -n 'Codex second opinion' kit/skills/self-review/references/review-extras.md`) (`kit/skills/self-review/references/review-extras.md`) runs both reviews when both are ready, and each one's findings join the reviewer's.
- Tests cover `--check` and the skip, with a fake agy.

## Already shipped on this
- Codex's review: `src/codex-review.ts` (528 lines) and the `citadel-codex-review` wrapper in `tools/`, installed in the image by `deploy/claude-container/Containerfile`.
- #2583 adds agy to the same image and `src/gemini-link.ts` (sign-in state and `/usage`). Start this only once #2583 is live.
- Nothing else found on main dabb4f18b.

## Leave alone
- Codex's review and its usage gate.
- The reviewer's rules (`kit/agents/reviewer.md`). Changing them sets off the reviewer benchmark.

## Ruled out or tried
- Plan login only (Cara, 2026-12-01).
- The run must be read-only. agy runs its own tools, so give it the tripwire hook from #2583 (`deploy/claude-container/gemini/citadel-hook.mjs`), deny every write, or both.
- The `/usage` format is unseen (it needs a real plan login). #2583's `parseUsage` is a guess until Cara signs in. Check what #2583 learned once it's live.

## Read first
- `src/codex-review.ts`: the driver to mirror.
- `kit/skills/self-review/references/review-extras.md` ("Codex second opinion"): where it plugs in.
- `src/gemini-link.ts` and `src/gemini-turn.ts`: how agy runs in a person's container.
- `reports/agy-probe-findings.md` in the shared folder.

## Model
Opus 5.5 medium. The shape is known (mirror Codex's review), but agy's headless behaviour is new.
Expected cost: ~$15
Ships to main. It needs #2583 live first. The kit change reaches every scheme.
