---
paths:
  - "server.ts"
  - "src/**"
  - "test/**"
  - "public/**"
  - "tools/**"
  - "kit/**"
  - "deploy/**"
  - "CLAUDE.md"
---

# Checks, risk and pre-ship runs (the detail behind CLAUDE.md's Project facts)

Moved here from CLAUDE.md's Project facts by #2650, word for word, so every turn doesn't carry it. A Grunt that
reads Project facts reads this file by path.

## Check commands

`npm test` (`node --test test/` through `tools/citadel-node`, so it escapes ananicy's idle `node` rule: `deploy/priority.md`;
failing if it leaves processes running, and each file failing on the processes, units, ports and temp entries it leaves:
`test/leak-guard.ts`, `test/leak-file.ts`; it also lints the `.ps1` files with pwsh, `test/ps1-lint.test.ts`, and
type-checks, `test/typecheck.test.ts`, the front end too with JSDoc types (`tsconfig.public.json`): red means a file
gained a tsc error, an explicit `any`, an `as unknown as` or a `@ts-ignore`; `node tools/typecheck.ts <file>` lists them,
fix with real types (`unknown` and a narrowing), and after lowering counts run `node tools/typecheck.ts --update`, or
`--update --moved` after moving code between files; `node tools/typecheck.ts` is the few-second pre-ship check, run before
every hand-off that touches `.ts` or `public/` `.js`, and `citadel-test --affected` runs the tests you changed and the
same-named ones for any `.ts` or `.mjs` change; the rest is CI's).

The full suite's home is CI, not perigee: `tools/land.sh` waits for `.github/workflows/tests.yml` on the commit it lands (a
ship's run: 19 shards and a burn-in job on GitHub's runners, Cara's desktop when they can't, ADR 0043), and runs the suite
on perigee only as a loud fallback (`CI FALLBACK`; `LAND_CI=0` forces it when CI itself is broken).

A change that adds a table or column also runs `test/host-check.test.ts` (every hash or secret column is listed in
`src/db-view.ts`), `test/db-setup.test.ts` (a new database's setup is at most 15 commits: create new tables in one
transaction) and `test/schema-compat.test.ts` (take the next free `SCHEMA_HISTORY` number from main's tip), and one that
adds a test reading a fake's log runs `test/raw-log-read.test.ts`: a feeder's land skips them, and they refuse the build's
full land (Build 1 retro).

The ship scripts sit at their total byte cap (ship lessons, Dec 21: #2697, #2570): a twin port into `tools/land/` (the "fixes go to both" rule) or any land change needs a raise of the cap and a person's go quoted first; the room is `total` in `shipSizes` of `test/size-budget.test.ts` against `cat tools/land.sh tools/land/*.sh | wc -c` (`size-room --room` counts lines only).

`citadel-test --affected` can skip guard tests that CI's full suite runs and a ship goes red on (ship lessons, Dec 7; each is picked only by its own globs in `tools/affected-map.txt`): `test/harness-copies.test.ts` (a new fake executable string in a test file: build on a stand-in the file already has), `test/db-areas.test.ts` and `test/db-writer-lists.test.ts` (a `src/db/` file exports only Store methods; a new Store write joins WRITES or VALUE_WRITES; a Store write added from a file outside `src/db/` misses db-areas), stale-docs refs (README paths in a person's HOME need `~/`; none point into the shared folder: `tools/stale-docs refs`), `test/typecheck.test.ts` (a new `public/*.mjs` an agent imports joins its agents list; `--wide` runs it), and `test/prompt-budget.test.ts` (a `src/prompts.ts` or `src/mcp*.ts` description edit misses it). When a change touches one of these areas, run that test by name. Also by name: a model-id swap greps `test/` for the old id and runs every hit (#2763: three tests read the table's pick through templates), a change to a default effort greps for the id of the model it goes with and runs every hit (#2812: two tests pinned the old effort), and a new route runs `test/access-matrix.test.ts` after `UPDATE_ACCESS_MATRIX=1` refreshes its snapshot block (#2694). Before briefing or planning a change to a big file, `node tools/size-room.ts --room <files>` prints main's room (several files sit within a few lines of their cap).

A red CI run: `tools/ci-failures` (on every turn's PATH, `--help`) prints its failing tests.

Before landing, a minion runs only the test files its change touches, with `citadel-test --affected` (only the tests you
changed since main, the ones named after a source file you changed, and the repo-wide list; the tests that merely use a
changed file are CI's, and one line says how many; `--wide` is the whole pick, `tools/affected-map.txt`'s rules and
importers too, format: the shared folder's `specs/affected-tests-map.md`) or `citadel-test test/<name>.test.ts ...` (leak
guard, a time limit sized by the file count: 300 s up to 10 files, then 30 s a file, at most 1500 s, and a run stopped
there reruns only its unfinished files once (`--timeout` sets a limit with no rerun); only the failures shown, the full
output in `$TMPDIR/citadel-test.log`), never the full suite on perigee. When your turn note names `citadel-cloud`, a
burn-in goes through `citadel-cloud run -- <command>` (GitHub's free runners take it: the repo is public). Don't send it the
whole `npm test`: one runner is too slow (stopped at 20 minutes for #2844, cancelled at 34 for #2848), and the hand-off
or a ship card runs it split up. Asked for it sooner: push your branch and `gh workflow run tests.yml --ref <branch>`.

A UI change is also checked in a dev copy (`tools/citadel-dev-copy`, never `server.ts` by hand: `.claude/rules/dev-copy.md`)
or preview (scheme instructions, "UI checks"), with `node tools/ui-shot.ts`: `.claude/rules/ui-checks.md` (loads when a
session reads a file in `public/` or `docs/design-system/`, or `tools/ui-shot.ts` or `tools/dev-copy.ts`).

## Verifier's copy

`node tools/review-escapes/verifier-copy.ts <scratch folder>` prints how to boot the copy and make states (scripted turns,
restart, a second person, the clock).

## Risk by file (self-review)

- High: the kit's scheme-setup templates, because other schemes copy them.
- `src/db.ts` (setup, migrations, settings) and its area files `src/db/<area>.ts` hold every query, a new one in its
  area's file (`test/db-areas.test.ts`): judge an edit there by what it does.
- A change that `node tools/types-only.ts` calls `same` (the file's code unchanged once types and comments are stripped)
  is judged by what it does too: by-file high risk doesn't apply to it, though the pipeline lane still orders a pipeline
  file (#2143).
- Medium at least: a change to `test/ui-contract.json`, Citadel UI's contract with every app: it means an app-visible
  change to `public/ui/` or theme.css. Additive only.

## UI rules

Citadel UI (`public/ui/`, served to apps at `/apps/_citadel/ui/`) follows the `citadel:contraption-ui` kit skill.

## Agent instructions: pre-ship runs

A big change to a minion or Taskmaster prompt runs `tools/prompt-eval run --base main` (in the background, not through
citadel-heavy) once before it ships; 2 or more cases fell makes it high risk (Josh, 2026-11-19, "Drop needs a go";
`tools/prompt-evals/README.md`). A change to the pre-ship reviewer (`kit/agents/reviewer.md`, self-review's section 2, the
lenses) makes `test/reviewer-benchmark.test.ts` red until the benchmark is rerun and recorded; planted bugs named falling
by 2 or more makes it high risk (`tools/review-escapes/README.md`, "When the reviewer changes"; `bench.ts status` also
counts new lessons).

## Rule homes and glossary

`src/rule-homes.ts` names each registered rule's one home and the pointer used everywhere else; `test/rule-homes.test.ts`
fails on a copy in the repo, and the Settings text is checked when it is saved. The glossary,
`kit/skills/citadel-words/SKILL.md` (`citadel:citadel-words`, every scheme's too), lists each word people read and the name
code keeps for it, and the retired words; `test/citadel-words.test.ts` ties `public/help-words.js` and `src/wording.ts` to it.

## Numbered things

`SCHEMA_HISTORY` in `src/db.ts` and the ADR numbers in `docs/adr/` are renumbered at ship time by `tools/ship-numbers.ts`
(#1221): its merge driver for `SCHEMA_HISTORY`, its `adr` step after the rebase for the ADRs, both run by `tools/land.sh`.
`MIGRATIONS` is keyed by table and column, and the version in `package.json` never moves.
