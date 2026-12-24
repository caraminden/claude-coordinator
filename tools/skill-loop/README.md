# skill-loop

Runs two or more versions of one kit skill on the same past bugs, and says whether a rewrite is better than the
original or only luckier (#2928). Quality first: a rewrite that fixes more wins even if it costs more.

```bash
S="--set tools/skill-loop/cases/bug-fixing.json --out $TMPDIR/skill-loop"
node tools/skill-loop/run.ts check $S                                     # are the cases sound? (no model)
node tools/skill-loop/run.ts run $S --version orig-a=<kit> --runs 3       # the unchanged skill, first
node tools/skill-loop/run.ts rescore $S --case <regex>                    # a hidden check was fixed: score those runs again (no model)
node tools/skill-loop/run.ts waste $S --version orig-a                    # what its training runs missed
node tools/skill-loop/run.ts run $S --version orig-b=<kit> --version looped=<kit copy> --runs 3
node tools/skill-loop/run.ts report $S --orig orig-a,orig-b --candidate looped
```

`run` takes hours, so start it with `citadel-job`. Stopped or out of usage, run the same command again: what is done
in `--out` is kept. The runs use the asker's own Claude login; what they cost is booked to the scheme,
except from a `citadel-job`, which prints `Not booked`: book that yourself with `report_spend`.

## A loop on another skill

1. **Cases**: `cases/<skill>.json`, and `cases/<skill>/<id>.test.txt` for each case's hidden checks. `skill`, `model`
   and `effort` are what real minions get. A case has the commit its bug was fixed from (`base`), the fix (`fix`), the
   test file the fix changed (`test`), the report the run is given, and `held`: true keeps it out of the rewriting.
   The report is the words the bug was reported in, with nothing about the cause.
2. **Hidden checks** are appended to the fix's own test file, so its helpers are there. A name starts `fix: ` (red
   before the fix, green with it) or `keep: ` (green on both). Check what a person would see, not how the fix did it:
   several right fixes exist. `check` proves the colours, and `run` does so again before it spends anything. The
   pilot's first checks failed right fixes three times, so when a run's checks and its judge disagree on a training
   case, suspect the check. Read the held-out checks for the same fault before any rewrite runs on them. An old test that
   feeds the code something the app never makes goes in the case's `unfair` list. After a change, `rescore` every version.
3. **Room**: run the unchanged skill once per case (`--version screen=<kit> --runs 1`). A skill that passes everything
   has nothing to gain here, so swap in harder bugs until a good part fail, and keep a few easy ones to catch a
   rewrite that breaks what worked.
4. **Rules**: `RULES.md` holds the versions, the verdict and its limits. Commit any change to it before a rewrite
   exists.
5. **Rewrite** a copy of the kit folder (`cp -r kit "$TMPDIR/kit-looped"`), from `waste` and the training runs only.
   `waste` refuses held-out cases. Keep examples in the text unlike any case: the pilot's second draft had one that
   gave a training case's answer away. The kit itself changes only when a person ships the winner.
6. **Report**: `report` prints the tables, the verdict, and the smallest gain this many cases and runs could have
   shown. Read that line before calling a "can't tell" a no.

## Files

- `run.ts`: the commands, a run's workspace, its scoring and the judge. `work.ts`: the sandbox and what runs in it.
  `stats.ts`: the verdict's arithmetic. `guard.ts` is `../review-escapes/verifier-guard.ts`, copied into each box.
- `--out`: `runs/<version>/<case>-<n>/` has `stream.jsonl` (the transcript), `change.diff`, `meta.json` (cost, calls,
  minutes), `score.json` and `judge.json`. Delete a run's folder to run it again.

## What a run can reach

A run works on a clone that holds only the commits up to `base`, in a bubblewrap box: its own folders to write, the kit
version read-only, no home folder, no live Citadel, no GitHub. It reaches the network only for Claude itself, and the
scoring has none. The box sees the login it runs on, as any turn does.
