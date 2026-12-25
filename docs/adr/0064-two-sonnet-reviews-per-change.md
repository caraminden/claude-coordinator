# 0064: Ordinary changes in Citadel get two Sonnet reviews

Status: accepted, 2026-12-24. Minion #2970.

Asked "How should ordinary changes in Citadel be reviewed before they ship?", Cara picked, 2026-12-24: "Two Sonnet
reviews". The card said ordinary changes in Citadel only, and "Riskier changes that already get an Opus review stay as
they are." She passed over "Keep one Sonnet review" and "One Opus review".

## Decision

- A change that isn't high risk gets two separate `citadel:reviewer` runs (Sonnet, medium), side by side, their findings
  merged (`citadel:self-review`, section 1). A review that goes to Opus at high (a high-risk change, a build's
  final review) stays one.
- Only this repo: a `Reviews per change: two` line in CLAUDE.md's Project facts. The kit's default stays one.
- The rule sits in section 1 and leaves section 2 alone, since the reviewer's recorded benchmark pins section 2 and
  neither reviewer's instructions changed.
- The hand-off still asks for one finished review (`src/review-gate.ts`), and nothing checks that two ran.

## Numbers

On 30 bugs that had already got past review (#2962, #2969): one Sonnet review named 9, two named 12, one Opus 5.6 review
at medium named 9. Cost per change: $0.58, $1.17 and $1.29. Time: 101 s for one, 110 s for two side by side. It is a
small test, so the gap could partly be luck. About $49 a week more for Citadel. Reports: the scheme's shared folder,
`reports/two-reviews-2026-12.md` and `reports/one-opus-review-2026-12.md`.

## What would reverse it

A person's pick. Reasons to ask for one: the ships that say `Reviews: 2` need later fixes about as often as the ones
reviewed once; a larger test finds the second review's gain near nothing; or one other review, or one Sonnet plus one
Opus (13 or 14 of 30 in #2969, with no rule set beforehand), proves the better buy.
