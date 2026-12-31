# 0068: Opus 5.6 medium on half of the hardest work, for three weeks

Status: accepted, 2026-12-28. Minion #3030. Narrows the "hardest bugs" part of
[ADR 0055](0055-opus-medium-default-fable-by-hand.md)'s "Medium, except risky work"; the rest of 0055 stands.

Art no longer stays high: [ADR 0081](0081-art-starts-on-medium.md) starts it on Opus 5.6 medium (2026-12-30).

## Their words

- The card, 2026-12-28: "Opus on high effort is about half of what we've spent on minions since the 5.6 switch, and nothing
  we've found shows it beats medium on 5.6. Should we test medium on some of the hard work that gets high today?"
- Cara picked "Try medium on half", and added: "Don't worry about limit, I'll get more usage if needed, we want to optimize
  for quality, not tokens (within reason)".

## Decision

- Until 2027-01-18, half of the hardest work (intermittent bugs, a bug whose first repro failed, fixes that failed to hold,
  big multi-part features) starts on Opus 5.6 medium, then high on a stall, then xhigh.
- **Which half:** the Pacific date the minion is created. Even day of the month: medium. Odd day: high. The date decides,
  so nobody saves medium for the easier ones.
- **Stays high every day:** sign-in, saved data and migrations, the ship pipeline and runner, the tripwire and other safety
  checks, a high-risk change's security and risk reviews, and art.
- The server's own flake-fix starts are not in the trial and stay high: it can't tell from a test file's name whether the
  fix is safety or saved-data work.
- A minion started from a card takes the model and effort written on the card, so its date is the day the card was written.

## How it is judged

Quality first: reopened work, failed ships, fixes that didn't hold, and step-ups to high. No column counts "didn't hold":
read the reopened minions' chats and any later minion on the same bug. Cost second. Medium wins only if
its quality is no worse; a cheaper arm that comes back more often loses.

## Finding the two groups

Both arms carry "hard-work trial" in the brief's model line. The arm is the effort
the minion started on, its first `ticket_picks` row, so a step-up stays in its arm:

```sql
SELECT k.number, p.effort FROM tickets k
JOIN ticket_picks p ON p.id = (SELECT min(id) FROM ticket_picks WHERE ticket_id = k.id)
WHERE EXISTS (SELECT 1 FROM events e WHERE e.ticket_id = k.id AND e.kind = 'user_message' AND e.data LIKE '%hard-work trial%')
  AND k.number <> 3030 ORDER BY p.effort, k.number;
```

Run it with `citadel-db`, leave out any minion that only talks about the trial, and read the per-minion columns of
`node tools/tier-scorecard.ts` (its `COLUMNS` queries) for those numbers. A Taskmaster that left the line out leaves that
minion uncounted.

## Ending it

On 2027-01-18, compare the arms, then take the trial row out of `TIERS` (`public/model-table.js`) or make medium the rule
for the hardest work. Either way remove the trial sentences in `src/mcp-call.ts`, `kit/skills/briefing/SKILL.md`
and `kit/skills/subagents/SKILL.md`, and the row's test in `test/model-table.test.ts`.
