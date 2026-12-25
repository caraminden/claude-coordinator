# 0051: Opus 5.6 everywhere, Sonnet 5.6 on a two-week trial, Gemini Helium as a pick

Date: 2026-12-21. Minion #2763, from the Taskmaster's card the same day.

The Sonnet half of this (the one-in-three trial) is replaced by [ADR 0052](0052-sonnet-5-6-opus-first-effort-trials.md).

## Their words

- Cara, 2026-12-21: "Should we update everywhere we currently use 5.5?"
- Cara, 2026-12-21, picked "Opus now, Sonnet on trial" on the Taskmaster's card: "Opus 5.6 replaces 5.5 everywhere,
  Taskmasters included. Sonnet 5.6 becomes a pick next to 5.5 for about two weeks, and the tier scorecard compares redo
  rate and cost before we swap it." Not picked: "Both now", and waiting a week.
- Cara, 2026-12-21, picked "Add them to #2763" on the Taskmaster's card: "The minion switching us to Opus 5.6 also adds
  GPT-6.3 Astra, Gemini Helium and Argon to the picker. It first checks that this box's Codex and Gemini tools accept
  them. They stay picks only, with no change to what's used by default."

## Decision

- **Opus 5.6 is the Opus pick**: the model table's Opus tiers, the type defaults and fallback, the step-up ladder, the
  Fable-off rule, the kit's Opus schedule templates and the Taskmaster's pin (`TASKMASTER_MODEL`, by full id). Every
  Claude turn also gets `ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-5-6`, because Claude Code 2.1.347 still reads the bare
  `opus` alias as Opus 5.5: Grunts asked for `opus` and the advisor's `--advisor opus` move with it.
- **Sonnet 5.6 is on trial until 2027-01-04**: a model-table row sends about one in three of the minions the Sonnet
  5.5 medium row would take, and `tools/tier-scorecard.ts` already gives each model id its own rows, so the weekly
  scorecard shows each one's reopens and cost per minion. Sonnet-tier defaults stay on Sonnet 5.5.
- **The 5.5 ids stay valid**: minions, schedules and rows already on them keep launching on them (standard
  audits now follow their template: [ADR 0056](0056-standard-audits-follow-their-templates-model.md)). Open minions keep
  their model (a change mid-run would break their prompt cache). Haiku stays 5.5.
- **Gemini Helium (`gemini-helium`) is a pick**: `agy models` on Cara's login lists it, low to xhigh. Argon isn't
  listed there, so it isn't offered.
- **GPT-6.2 and 6.3 weren't offered at first**: the container image pinned Codex 0.166.0, whose catalogue had neither, and no
  tool can run one line on a chosen Codex model before they're in the enum. Moving Codex up is an image change of its own.
  #2764 made it: the image pins Codex 0.179.0, whose catalogue lists `gpt-6.3-astra`, `gpt-6.2-astra` and `gpt-6.2-sol`,
  and all three are picks; each answered a test minion on Cara's login (#2782, #2783, #2784).
- **Codex code reviews run on GPT-6.3 Astra** (Cara, 2026-12-21, picked "GPT-6.3 Astra" on #2764's card): the review tool
  names its model, so a Codex update can't change it. Image runs and Codex turns with no pick stay on GPT-6.1 Sol.
  A plan without Astra gets one retry on the best model its own list offers, and the review says which (#2982,
  2026-12-25: a free plan offered only the Luna models).
