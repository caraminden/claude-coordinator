# CLAUDE.md

Citadel: a shared web UI that runs headless Claude Code sessions as minions.
What it does, its layout and how to run it: `README.md`. Where does X live: the "## Layout" table there (read on
demand; `test/layout-map.test.ts` fails when a module under `src/`, `src/routes/`, `src/db/`, `public/` or `tools/` has no row). Node 24+ runs the TypeScript
directly: no build step, and only dev dependencies (`package.json`).

## Working rules

- Work on your minion branch; when and how it lands in the local `main` and deploys follows the scheme
  instructions ("Shipping fixes"). `tools/deploy.sh` pushes main to GitHub after each deploy; `tools/guard.sh`
  and `.githooks/pre-push` enforce the push rules. Force-push (`--force-with-lease`) only your own branch.
- PR descriptions follow `.github/pull_request_template.md`.
- A land that refuses or fails is not a jammed lock. Read land.sh's `queue:` lines (they name the holder) and
  `git log main` first: if lands are landing, yours failed for its own reason, so fix that and run it again. Only
  `queue: nothing has moved for 15 min` means the holder is stuck; then message the Taskmaster and don't retry.
- A feature, rule, setting or page about running or managing a scheme is built for every scheme, not Citadel's alone: open `.claude/skills/every-scheme/SKILL.md` first, and a review asks whether it ran in another scheme.
- Never put `effort` on a skill (Grunts: the `citadel:subagents` skill).
- `src/backup.html` and `src/backup.ts` (the /backup chat with the Taskmaster, for when the front end breaks) are
  frozen on purpose: leave them out of restyles and refactors; `test/backup.test.ts` pins the page's hash.

## Plugins

- An empty or short LSP result in a turn's first ~30 s means the server is still indexing: retry, it doesn't mean "no usages".
- UI minions can pick DevTools (`tools/plugins/devtools`) from the composer's Tools menu to open a page and read its console.

## Compact instructions

When this conversation is compacted, keep each person's asks and decisions in their own words
with their times, every open question and who owes the next step, the branch, PR, head and what
is committed or pushed, the files written, and the checklist. Drop test and build logs, diffs,
file contents and finished subagent reports, keeping one line for what each concluded.

## Project facts

The kit's skills and agents read this repo's paths and commands from here. "None" means that
skill step is skipped or uses its default. The detail behind these lines is in `.claude/rules/checks.md`
(it loads once a session opens code; a Grunt reads it by path).

- **Check commands:** `npm test` is the whole suite, and its home is CI: `tools/land.sh` waits for
  `.github/workflows/tests.yml`. Before a hand-off run `citadel-test --affected` (or `citadel-test test/<name>.test.ts ...`),
  never the full suite on perigee, and `node tools/typecheck.ts` when you touched `.ts` or `public/` `.js`. A red CI
  run: `tools/ci-failures`. A change that adds a table or column runs two more tests: `.claude/rules/checks.md`. No
  build step. A UI change is also checked in a dev copy (`tools/citadel-dev-copy`) with `node tools/ui-shot.ts`:
  `.claude/rules/ui-checks.md`.
- **Reviews per change:** two (`citadel:self-review`, section 1; `docs/adr/0064-two-sonnet-reviews-per-change.md`).
- **Verifier's copy:** `node tools/review-escapes/verifier-copy.ts <scratch folder>`.
- **Front end:** `public/`, plain JS with no build step.
- **High risk by file (self-review):** auth (`src/auth.ts`); deploy and restart code
  (`tools/deploy.sh`, `tools/land.sh` and its parts in `tools/land/`, `tools/boot-check.ts`, `deploy/`); the tripwire
  (`src/tripwire.ts`, `src/tripwire-git.ts`, `src/tripwire-base.ts`, `src/tripwire-judge.ts`, `tools/guard.sh`, `.githooks/`); who sees what and
  whose turns run (`src/access.ts`, and `turnPerson` in `src/runner.ts`: whose Claude login a turn runs on); the kit's scheme-setup templates
  (`kit/skills/scheme-setup/templates/`). `src/db.ts` and `src/db/<area>.ts`, and a change `node tools/types-only.ts`
  calls `same`, are judged by what they do (the rules file above, "Risk by file").
- **Medium risk at least (self-review):** a change to `test/ui-contract.json` (additive only).
- **How a change ships:** the scheme instructions, "Shipping fixes" (`tools/land.sh`).
- **UI rules:** the scheme instructions, "UI checks"; tokens, parts and design rules in the living
  design-system home, `docs/design-system/index.html` (a token or part change updates it in the same
  commit). Citadel UI (`public/ui/`) follows the `citadel:contraption-ui` kit skill.
- **Agent instructions:** the prompt text in `src/prompts.ts` and the MCP tool descriptions in
  `src/mcp.ts` and its `src/mcp-*.ts` families, besides the kit, `CLAUDE.md` and `.claude/`. A big prompt change
  runs `tools/prompt-eval run --base main` before it ships, and a reviewer change reruns its benchmark:
  `.claude/rules/checks.md`.
- **Rule homes:** `src/rule-homes.ts` (`test/rule-homes.test.ts`).
- **Glossary:** `kit/skills/citadel-words/SKILL.md` (`citadel:citadel-words`).
- **Decisions log (ADRs):** `docs/adr/`.
- **Retros:** `docs/retros/`.
- **Bug classes of its own:** none beyond the bug-fixing skill's.
- **Numbered things:** `SCHEMA_HISTORY` in `src/db.ts` and the ADR numbers in `docs/adr/`, renumbered at
  ship time by `tools/ship-numbers.ts`.

## Skills, subagents (Grunts) and rules

The shared skills and agents are the Citadel kit (`kit/`, see its `README.md`), loaded in every turn of every
scheme as `citadel:<name>`; third-party copies are listed in `kit/skills/THIRD_PARTY.md`. A fix to one lands here
and reaches every scheme. This repo's one own skill is `.claude/skills/every-scheme` (Citadel's minions only); it has no agents of its own.
`.claude/rules/ponytail.md` loads whenever a session reads a code file (plugins can't carry rules).

Rules for one area of the repo are path-scoped in `.claude/rules/` and load only when a session reads
a matching file; editing this file or a rule: `.claude/rules/agent-docs.md`. `tools/doc-map.sh <doc>` prints
a long doc's sections with their line ranges, for reading only the part you need.
