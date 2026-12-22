# 0056: A standard audit runs on its template's model and effort

Status: accepted, 2026-12-22. Minion #2821, from the effort retro #2820 (`docs/retros/effort-chain-from-2763-2026-12-22.md`,
fix 1). Replaces, for schedules made from a kit template, the line in [ADR 0051](0051-opus-5-6-sonnet-5-6-trial.md),
[0052](0052-sonnet-5-6-opus-first-effort-trials.md) and [0055](0055-opus-medium-default-fable-by-hand.md) that existing
schedule rows keep their model.

## Their words

- Cara, 2026-12-21: "Opus 5.6 replaces 5.5 everywhere, Taskmasters included." On Sonnet 5.6 she picked "Switch now".

Rows copied their template's model once, when made, so those switches missed 69 of 108 active standard audits, all in
schemes other than Citadel. That rows keep their model was the minions' reading, not a pick of hers.

## Decision

- A row made from `kit/schedules/<slug>.md` names no model or effort. Each run takes the template's when it starts, as it
  does the brief (`runsOn`, `src/schedules.ts`), so a kit edit reaches every scheme's next run.
- A row's own model or effort is an override. People set it on the schedule's page and Taskmasters with `update_schedule`;
  the template option there, or null, clears it.
- Schema 146 cleared the rows whose model and effort were a pair their template had named in git. Any other pair stayed.
- Custom schedules (no template) still name both. A standard audit turned into a custom copy keeps what it ran on.

## Putting the old values back

The move kept them in the setting `schedule_models_before_2821`. This gives them back to the rows that still name neither
(revert the code first, or a cleared row only gets a fixed copy again):

```sql
UPDATE schedules SET model = old.model, effort = old.effort
FROM (SELECT value ->> '$.id' AS id, value ->> '$.model' AS model, value ->> '$.effort' AS effort
      FROM json_each((SELECT value FROM settings WHERE key = 'schedule_models_before_2821'))) AS old
WHERE schedules.id = old.id AND schedules.model IS NULL AND schedules.effort IS NULL;
```
