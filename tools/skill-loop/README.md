# skill-loop

Runs two or more versions of one kit skill on the same past work, and says whether a rewrite is better than the
original or only luckier (#2928). Quality first: a rewrite that does better wins even if it costs more. A case is a past
bug, scored by hidden tests, or a past ask, scored by an answer key ("A skill that doesn't fix bugs", below).

```bash
S="--set tools/skill-loop/cases/bug-fixing.json --out $TMPDIR/skill-loop"
node tools/skill-loop/run.ts check $S                                     # are the cases sound? (no model)
node tools/skill-loop/run.ts run $S --version orig-a=<kit> --runs 3       # the unchanged skill, first
node tools/skill-loop/run.ts rescore $S --case <regex>                    # a hidden check or a key was fixed: score those runs again
node tools/skill-loop/run.ts waste $S --version orig-a                    # what its training runs missed
node tools/skill-loop/run.ts run $S --version orig-b=<kit> --version looped=<kit copy> --runs 3
node tools/skill-loop/run.ts report $S --orig orig-a,orig-b --candidate looped
```

`run` takes hours, so start it with `citadel-job`. Stopped or out of usage, run the same command again: what is done
in `--out` is kept. The runs use the asker's own Claude login; what they cost is booked to the scheme,
except from a `citadel-job`, which prints `Not booked`: book that yourself with `report_spend`.

## A loop on another skill

0. **Is the wording the problem?** Take 20 or more real failures of the skill and sort each by cause: unclear wording, no
   rule, a clear rule missed anyway, a fact nobody had. Loop only when wording or a missing rule leads. Two loops skipped
   this (bug-fixing, the change reviewer), cost about $290 with the pilot's tool, and neither rewrite was adopted. The sort came after,
   for $6: none of 40 failures was unclear wording. Start later loops only once this and "Room" (3) say yes, not when
   the first loop's tool ships.
1. **Cases**: `cases/<skill>.json`, and `cases/<skill>/<id>.test.txt` for each case's hidden checks. `skill`, `model`
   and `effort` are what real minions get. A case has the commit its bug was fixed from (`base`), the fix (`fix`), the
   test file the fix changed (`test`), the report the run is given, and `held`: true keeps it out of the rewriting.
   The report is the words the bug was reported in, with nothing about the cause.
2. **Hidden checks** are appended to the fix's own test file, so its helpers are there. A name starts `fix: ` (red
   before the fix, green with it) or `keep: ` (green on both). Check what a person would see, not how the fix did it:
   several right fixes exist. `check` proves the colours, and `run` does so again before it spends anything. The
   pilot's first checks failed right fixes three times, so when a run's checks and its judge disagree on a training
   case, suspect the check. Read the held-out checks for the same fault before any rewrite runs on them. An old test that
   feeds the code something the app never makes, or pins how a thing is done that people see only the result of, goes in
   the case's `unfair` list. A red counts only when it is red twice, as a busy box makes boots time out. After a change, `rescore` every version.
3. **Room**: run the unchanged skill once per case (`--version screen=<kit> --runs 1`). A skill that passes everything
   has nothing to gain here, so swap in harder bugs until a good part fail, and keep a few easy ones to catch a
   rewrite that breaks what worked.
   Then run `orig-a` and `orig-b` alone and read the last line of `report --orig orig-a,orig-b`: the smallest gain the set
   can show, beside all there is to win. When the first is most of the second, add cases with room before paying for a
   rewrite's runs. The pilot didn't: only 5 of its 12 held-out cases had room, so it could show a gain of 6.5 points where
   7.2 were left, and ended in "can't tell". By its spread, 12 cases with room at 3 runs show about 13 points of about 18,
   and 20 cases about 9. Few cases can only tell a big gain.
4. **Rules**: `RULES.md` holds the versions, the verdict and its limits. Commit any change to it before a rewrite
   exists.
5. **Rewrite** a copy of the kit folder (`cp -r kit "$TMPDIR/kit-looped"`), from `waste` and the training runs only.
   `waste` refuses held-out cases. Keep examples in the text unlike any case: the pilot's second draft had one that
   gave a training case's answer away. The kit itself changes only when a person ships the winner.
6. **Report**: `report` prints the tables, the verdict, and the smallest gain this many cases and runs could have
   shown. Read that line before calling a "can't tell" a no.
   Two sets of the unchanged skill would call a third one "better" under 1 time in 100, and "worse" about 1 in 5: "worse" asks no
   p, so read it as "not shown to be as good". Either way the original stays.

## A skill that doesn't fix bugs

Research, a review, a post-mortem, a page: give the case no `fix` and no `test`, and an answer key instead.

- `cases/<skill>/<id>.key.md`: each line that starts `- ` is one statement true of a good result ("Names the restart at
  14:02 as the cause", "Claims no price the vendor's page doesn't show", "Raises nothing about the untouched file"). One
  thing a line, checkable from the work alone. Write the key from what is known now, and keep it away from the runs.
- A judge (Opus, blind to the version) marks each line against the run's reply and the files it wrote. Quality is the
  share met; its 0 to 10 for the whole counts as the judge's score does for bugs. `judge` in the set says what 0 to 10
  means there. `rescore` asks the judge again, so it costs a few cents a run.
- `cases/<skill>/<id>.given/`: records the run may read (logs, a transcript, an export), at `../given` from the repo.
- `base` is the commit the run sees as `main`. `head` is a branch's commit to work on, such as one as it was before its
  review; without it, `fix` starts at `base`.
- `allow` in the set gives runs back tools that are off: `Agent`, `WebSearch`, `WebFetch`. With the web on, a run may find
  this public repo's own answer, so ask what isn't in it. An allowed `Agent` costs what its Grunts cost.
- A person's taste isn't scored here. When the last word is a person's, use the verdict to pick what they look at.

## Files

- `run.ts`: the commands, a run's workspace, its scoring and the judge. `work.ts`: the sandbox and what runs in it.
  `stats.ts`: the verdict's arithmetic. `guard.ts` is `../review-escapes/verifier-guard.ts`, copied into each box.
- `--out`: `runs/<version>/<case>-<n>/` has `stream.jsonl` (the transcript), `reply.md`, `change.diff`, `meta.json` (cost, calls,
  minutes), `score.json` and `judge.json`. Delete a run's folder to run it again.

## What a run can reach

A run works on a clone that holds only the commits up to `base`, in a bubblewrap box: its own folders to write, the kit
version read-only, no home folder, no live Citadel, no GitHub. It reaches the network only for Claude itself, and the
scoring has none. The box sees the login it runs on, as any turn does.
