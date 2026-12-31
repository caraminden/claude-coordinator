# 0052: Sonnet 5.6 everywhere, Opus before Fable, and two weeks of medium and low effort

Date: 2026-12-21. Minion #2766, from the Taskmaster's cards the same day. Replaces the Sonnet half of
[ADR 0051](0051-opus-5-6-sonnet-5-6-trial.md) ("Opus now, Sonnet on trial").

Partly replaced by [ADR 0055](0055-opus-medium-default-fable-by-hand.md): the Fable step and Fable review row, the
half-of-features medium trial and "Taskmasters stay high". The Sonnet pick and the two low-effort trials stand.

Art no longer stays high: [ADR 0081](0081-art-starts-on-medium.md) starts it on Opus 5.6 medium (2026-12-30).

## Their words

- Cara, 2026-12-21: "should we reconsider our Fable 5.2 vs Opus 5.6 process?", "what about effort level, do our rules
  still make sense with 5.6?" and "Some of the data I am seeing seems to imply that lower effort on 5.6 could be really
  powerful?"
- Picked "Opus first, Fable last": "Start on Opus 5.6 high, step up to extra-high, and only then try Fable as a fresh pair
  of eyes."
- Picked "Try it on half": "Every other Opus feature starts at medium until Jan 4, then we compare cost, failed ships and
  fixes that didn't hold. Shipping, logins, data migrations, art and Taskmasters stay high."
- Picked "Try Opus 5.6 low too": "Also gives some small known fixes to Opus 5.6 at low", on top of "Some small chores
  (docs, settings, renames) run on Sonnet 5.6 at low until Jan 4, with the usual tests and review. A stall steps up to
  medium."
- Picked "Switch now" (Sonnet): "On the chart it scores about 47% against 15% at the medium effort we use, for roughly 60%
  more per task. Our last month on Sonnet 5.5 is the comparison, and we can switch back."
  Measured since on our own reviewer benchmark (#2779, 2026-12-21, two passes): Sonnet 5.6 cost $67 against 5.5's $71.

## Evidence

Anthropic's [Opus 5.6 announcement](https://www.anthropic.com/news/claude-opus-5-6), FrontierCode 2.0 by effort. Read off
the chart, so approximate, and one vendor's benchmark (hence the trials): Opus 5.6 about 56% at low, medium and high
(about $1.30, $1.35 and $1.80 a rollout) and 57.6% at xhigh (about $3); Fable 5.2 about 39% at medium and 50.2% at xhigh.
Anthropic's model-choice page advises Fable only if Opus still falls short at xhigh or max.

## Decision

- **The ladder** is Sonnet 5.6 (low, then medium) → Opus 5.6 medium → high → xhigh → Fable 5.2 medium, the last step.
  With Fable off the scheme stops at Opus xhigh. The old Fable medium → xhigh step is gone. xhigh is allowed as that step or
  when a person asks; max never. The security and risk reviews of a high-risk change stay on the Fable row, and so do the
  finding-checker and a build's final review: another minion tests Opus 5.6 against Fable there first.
  **Update, same day (#2767):** the finding-checker moved to Opus 5.6 medium on that test's result, and a build's final
  review to Opus 5.6 high on Cara's pick, "Switch it to Opus now", knowing no diff that size was tested. To switch the
  final review back, revert #2767's commit "a build's final review runs on Opus 5.6 high, not Fable".
- **Sonnet 5.6 is the Sonnet pick**: the known-shape and read-only rows, the chore and bug type defaults, the ladder, the
  kit's schedule templates, the server's own starts, and Grunts asked for `sonnet` (Claude Code 2.1.347 answers that alias
  as 5.5, so every turn gets `ANTHROPIC_DEFAULT_SONNET_MODEL`). Counting Grunts in "Switch now" is our reading of her pick.
  The 5.5 ids stay valid; open minions and existing schedule rows keep their model
  (standard audits no longer do: [ADR 0056](0056-standard-audits-follow-their-templates-model.md)).
- **Trials until 2027-01-04**, each on its own kind of work so no minion is claimed twice:
  - every other Opus feature starts at medium;
  - one in two small chores (docs, settings, renames) start on Sonnet 5.6 low;
  - two in three small known fixes start on Opus 5.6 low.
  The last two weeks had about 90 chores and 28 bugs on Sonnet 5.5 medium, so each low arm can reach about 15; features
  are fewer (about 18 on Opus high), so expect about 9 at medium. Low arms are compared with Sonnet 5.6 medium.
- **The scorecard groups by the tier a minion started on** (its first `ticket_picks` row). Grouping by the current tier
  would move every stalled minion out of its arm and flatter the cheaper one. Type keeps a low chore apart from a
  read-only check only if the check isn't typed `chore`.
- **The advisor trial (#817) is over** and its row is out. Final numbers since 2026-11-16: Sonnet with the Opus advisor,
  183 minions, 426 turns, $1.48 a turn, 1.18 consults a turn, 20 turns over 3 consults, $632.17; Sonnet medium without it,
  1512 minions, 3373 turns, $0.45 a turn, $1526.55. Three times the price a turn, so it isn't kept. Minions still set to
  it keep launching (`advisedModel` reads the id).

## Switching back, and ending the trials

- Sonnet: put `claude-sonnet-5-5` back in `public/model-table.js` (the rows, `BY_TYPE`, `nextStep`), `SONNET_MODEL` in
  `src/turn-launch.ts`, the kit schedules and the server's own starts (`rg claude-sonnet-5-6`).
- On 2027-01-04, run `node tools/tier-scorecard.ts`, then take the three trial rows out of `TIERS` or make one the rule.
