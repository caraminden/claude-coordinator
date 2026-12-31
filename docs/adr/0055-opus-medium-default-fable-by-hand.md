# 0055: Opus 5.6 medium by default, high for risky work, Fable only by hand

Status: accepted, 2026-12-21. Minion #2812, from the Taskmaster's card the same day. Replaces these parts of
[ADR 0052](0052-sonnet-5-6-opus-first-effort-trials.md): the ladder's Fable step, the high-risk reviews' Fable row, the
half-of-features medium trial and "Taskmasters stay high". The two low-effort trials of 0052 keep running to 2027-01-04.

Art no longer stays high: [ADR 0081](0081-art-starts-on-medium.md) starts it on Opus 5.6 medium (2026-12-30).

## Their words

- Cara, 2026-12-21: "Looking at these benchmarks is there even a reason to run Fable right now? Also I thought we were
  defaulting to opus medium, but you still seem to be on high, what is up with that?"
- Picked "Retire it from the defaults": "Opus 5.6 at high takes the risk reviews, and extra-high is the last step for stuck
  work. You can still pick Fable by hand on any minion."
- Picked "Medium, except risky work": "High stays for shipping and turn-running code, logins, data migrations, art and the
  hardest bugs. Stalled work steps up to high. Ends the half-and-half feature trial early, so we lose that side-by-side
  comparison."
- Picked "Medium for all": "Every scheme's Taskmaster moves to medium now." This also replaces her "Keep high" of
  2026-11-10 for Taskmasters.

## Decision

- **The ladder** is Sonnet 5.6 (low, then medium) → Opus 5.6 medium → high → xhigh, the last step; never max.
- **Opus 5.6 medium** is the tier for features, design, ideation, new screens or data models, multi-file refactors and
  research. **Opus 5.6 high** is for the ship pipeline, runner, tripwire, auth, data migrations, art, a high-risk change's
  security and risk reviews, and the hardest work (`public/model-table.js`).
- **Fable** stays in every hand picker and tool enum. A session starts one only when a person asks. When xhigh didn't
  settle a job, the Taskmaster says so on a card, where a second opinion from Fable may be one option. The weekly Fable
  cap and meter stay: they count hand-picked Fable.
- **Taskmasters** run at medium unless their own row says otherwise (`turnSettings`, `src/turn-launch.ts`).
- Minions already started, schedule rows and saved scheme defaults are left alone; no migration. (Schedules made from a kit
  template now follow it: [ADR 0056](0056-standard-audits-follow-their-templates-model.md).)

## Switching back

In `public/model-table.js`, put the two Opus rows' and `BY_TYPE`'s efforts back to high, and to get Fable back as a step
add its tier and have `nextStep` return it after xhigh. In `src/turn-launch.ts` `turnSettings`, `'medium'` back to
`'high'`, with the prompt's "Every Taskmaster runs on" line (`src/prompts.ts`) and the three kit schedules' `effort`.
`git revert` of #2812's commits does all of it.
