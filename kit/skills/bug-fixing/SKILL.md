---
name: bug-fixing
description: 'Open this before touching code for any bug report, even when the reporter hands over the fix or a deadline: it holds the order (proof before fix) that stops a quick change from hiding the bug. Use for wrong output, a button that does nothing, a crash, data that comes back wrong, or behaviour that contradicts a rule, a spec or a doc comment. Not for complaints about pace or feel.'
---

# Bug fixing

A bug report is a request for the fix, not for a diagnosis. Reproduce, fix, prove,
report; in that order. Several symptoms in one message are separate bugs: fix the ones
you can reproduce (one PR if they share a cause, else one each), and for one you cannot
reproduce, state the most likely reading and the change you made for it as a default the
reporter can veto.

The repo's CLAUDE.md, "Project facts", names its check commands, its decisions log and any
bug classes of its own; read them before step 1.

## Procedure

1. **Classify in one line.** Almost every bug is one of:
   - *Logic bug*: a rule, formula, state transition or handler does the wrong thing. Most
     bugs, including ones that look like UI ("the cost shows 12 but I was charged 13").
   - *Presentation bug*: the logic is right and the screen shows or wires it wrong (a
     missing refresh, a handler bound to the wrong element, a stale label, formatting or
     rounding that makes two correct numbers disagree on screen).
   - *Tooling bug*: build, hook, CI, deploy or editor.
   Read the code behind the symptom before deciding; a wrong label usually points at a
   value that is wrong or missing underneath. A complaint about pace or feel that
   contradicts no rule, spec or doc comment is not a bug: treat it as a design request.
2. **Reproduce as a failing test**, in the test file for the module involved, named for
   the behaviour that should hold (`checkout_charges_the_displayed_cost`), not for the
   bug. Write the assertion for the *correct* behaviour and watch it go red. If you cannot
   make it fail, check the wiring next; if the logic test passes and the wiring is right,
   it is a presentation or expectation problem: say so with the passing test as evidence.
   For a presentation bug, trace the view against the data it reads; a bug in a page is
   reproduced with the page driver Project facts' check commands name, when there is one,
   not a scratch browser script. For a tooling bug,
   reproduce the command. If none of these reproduces it, switch to the
   citadel:diagnosing-bugs skill. Reproduce and fix within one turn.
3. **Find the cause.** Walk from the symptom back to the line that is wrong and say why
   it is wrong in one sentence. "Changed X and it works now" is not a cause.
4. **Fix the minimum.** The fix touches the cause and nothing else. No refactoring, no
   renames, no second bug in the same change; note those for a separate PR (where small bugs start without a
   card, `citadel:briefing`, "Writing a handoff", says which related ones are fixed here instead). Grep every
   caller of what you touch first, and fix the root once in the shared code.
5. **Hunt for siblings.** The step 3 sentence says *why* the line was wrong, and the same
   mistake is usually made elsewhere. Write a `git grep -nE` pattern that matches the
   wrong line and nothing else, and check it against the unfixed code (`git grep … main`,
   or the commit before your fix) to prove it hits. Then loosen one part at a time (a
   name to a wildcard, one call to its family, one folder to the whole repo), reading
   every hit after each step, and stop once more than half the hits are noise. A sibling
   with the same cause is the same bug: give it a test case that goes red, then fix it
   here. A sibling with a different cause, or one you're unsure of, goes in the report (step 4's exception
   covers one in code you're already changing).
   Hunts miss when they search only the module that was fixed, keep the pattern so tight
   it finds only the original, or loosen several parts at once so real hits drown.
6. **Prove it.** The new tests pass, the whole suite passes (CI's run at the ship, where
   ships run CI), the build is clean (a build of minutes, or a suite no CI runs, goes through
   `citadel-cloud run -- <command>` when your turn note names it). A
   presentation-only fix is proven by a before and after screenshot or captured output.
   If the fix doesn't hold (still red, or the bug comes back), switch to
   citadel:diagnosing-bugs: its three-strikes rule counts this as the first failed fix.
7. **Report** in the PR: cause in one sentence, the fix, the test name, the siblings
   (fixed, listed, or "none" with the widest pattern searched), and anything related you
   saw and left alone. The reply is five lines at most: cause, fix, proof, what was left
   alone, any default they can veto, and the PR link.

## Where bugs hide

Check these, and the repo's own classes from Project facts, before anything exotic:

- **Time:** zero or negative durations, one long step versus many short ones (they must
  agree), clocks read in logic that should take time as input, time zones.
- **Rounding:** a value computed twice (display and charge) with different intermediate
  steps; comparisons at exact equality on floats.
- **Order:** an effect applied before or after the state it depends on is updated; two
  handlers racing on the same event.
- **Growth:** integer overflow, floats losing precision at large magnitudes.
- **Persistence:** a field added to the model but not to the save or the schema, a
  default that differs between a fresh object and a loaded one, a missing migration.
- **Presentation:** a refresh not called after an input, a disabled state that trails the
  data, formatting hiding a fractional bug or being the bug.

## Test smells

What makes any test prove nothing (an expectation copied from the code, mocks of your own
logic, tautologies) is in citadel:test-quality. Two that belong to a bug fix:

- A test that still passes when the behaviour it names is broken: see it red before the fix
  goes in. With the fix already in, copy the fixed file aside, put the old one back with
  `git show <commit before the fix>:<path> > <path>`, run the test, and copy the fix back. The
  tripwire refuses `git stash`; `git checkout -- <path>` passes once it saves the path's diff under $TMPDIR. Self-review's
  base check (`citadel:self-review`, step 2) runs the same test against the base and flags it
  if it passes there.
- Tolerances wider than the rule needs.

## Rules

- Never fix a bug by loosening a test or widening a tolerance.
- Never change a default or a config value to make a bug disappear; a number that hides a
  bug is a second bug.
- If the reproduction shows the rule itself is wrong rather than the code, the fix is a
  rule change: say so, change the rule on purpose (and log it in the decisions log Project
  facts names, if any), and rewrite the test to the new rule in the same turn. Never end a
  turn on a red test.
- For a broad hunt ("something is off with checkout"), hand the sweep of the classes above to
  a Grunt that writes the edge-case tests and reports which fail; you put them in the
  suite and fix the code.
