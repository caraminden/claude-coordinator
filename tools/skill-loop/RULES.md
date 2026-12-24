# Rules, fixed before any trimmed copy is made

Written 2026-12-23 for the pilot (#2928). A round may set stricter ones; none may loosen these after its first
candidate exists. `decide` in `stats.ts` applies them, so a report's verdict is the code's, not a reader's.

## Which cases

- **Training cases** (`"held": false`): the only ones whose transcripts may be read to find waste. `run.ts waste`
  refuses the rest.
- **Held-out cases** (`"held": true`): never opened before the verdict. Only they decide it. Training numbers are
  reported beside them: a copy that wins in training and not here was fitted to its cases.

## Noise

The unchanged skill runs as two sets, `orig-a` and `orig-b`, same kit folder, same cases, same run count. The gap
between them is what "no change" looks like. Waste is read from `orig-a`; `orig-b` runs side by side with the
candidate, interleaved, so the box's load and the hour fall on both alike.

## A pass

Every hidden guarding test passes on the run's tree, and no test that passed before the bug fix, and still passes with
the real fix, fails. A run that hits its budget or time cap is scored on the tree it left. A run lost to a usage limit,
a login or a crash of the harness is no result: it is run again.

## Worse (any one loses, whatever it saves), on the held-out cases

1. Fewer passes than the lower of the two original sets.
2. More runs that broke an existing test than the higher of the two original sets.
3. The blind judge's mean is below the lower original set by more than the gap between the two sets, or by more than
   0.5 of 10 when that gap is smaller.

## Better, on the held-out cases

Not worse, and its mean cost is below both original sets, and a permutation test (runs shuffled between versions
inside each case, against both original sets together) gives p of 0.05 or less. Cost decides: it counts every call and
every token, and the box's load can't move it. Calls and minutes are reported, never decide.

## Otherwise

"No difference seen", with the smallest saving this many runs could have shown. A judge that prefers a version is not
enough by itself.
