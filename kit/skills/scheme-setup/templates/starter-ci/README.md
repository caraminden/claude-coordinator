# Starter CI

What a scheme whose repo has no CI starts from (#1782): the repo's own check after each ship, and a nightly boot
check, both on the scheme's own Linux runner. An app with a Windows desktop part adds the `windows-ci/` kit beside it.

| File | Goes to | What it is |
|---|---|---|
| `ci.yml` | `.github/workflows/ci.yml` | Install, typecheck, build and tests, on main and by hand |
| `boot.yml` | `.github/workflows/boot.yml` | Nightly: the boot check on the default branch |
| `boot-check.ts` | `tools/boot-check.ts` | Builds the app, starts it the way Citadel does, gets its health page; copy unchanged |

## Adopt it

1. Copy the three files, and `ci-numbers.sh` from the `citadel:ci-store` skill to `tools/ci-numbers.sh` (executable).
2. In both workflows swap `<scheme-slug>`; in `boot.yml` give the cron a `<minute>` of the scheme's own; in `ci.yml` name the
   repo's default branch. Set `node-version` to what `package.json` asks for, and add the repo's other toolchains.
3. Make `ci.yml`'s steps the repo's check commands (Project facts). Keep each step's failure loud: no `--if-present`,
   no `|| true`.
4. Run `node tools/boot-check.ts` (with the app's folder, if `citadel-app.json` isn't at the root) and fix what it finds.
5. Nobody adds a runner: once `ci.yml` asks for `<scheme-slug>-ci-linux`, a computer lending the scheme CI gets a one-job runner for each job
   within a few minutes (Citadel, #2064, #2426). If none lends it, the scheme's members get one card naming computers they could ask.
   The runner is a small Ubuntu with Node and git, and any lent computer may run it: what a test needs beyond that (a toolchain,
   a browser, a `-dev` library) is a setup step in the workflow (`setup-node` and the like), never a by-hand install.
6. Ship. Then dispatch both workflows once by hand and read the runs: a nightly nobody has seen green proves nothing.
   *Done when* both are green on the default branch.
7. Rows for `tools/boot-check.ts` and `tools/ci-numbers.sh` go in the README Layout table when a layout test asks for them.

## What the boot check does

It reads `citadel-app.json` (`build`, `build_timeout` (default 20 min, the build's one clock), `start`, `workdir`, `env`, `health`) and needs no settings. The app gets five of the
variables Citadel sets (`PORT`, `DATA_DIR`, `CITADEL_KEYS`, `CITADEL_URL`, `BASE_PATH`), not `CITADEL_HEAVY`, and its manifest's `env`, with an empty data folder, a
HOME of its own, a throwaway identity key and a Citadel that doesn't answer. Two 2xx answers within 60 s pass, redirects followed, as at a deploy;
with no `health`, an open port counts. An app that can't start on a fresh database, or while Citadel is away, fails:
CI has no real data to start on, and Citadel does restart, so fix the app. A repo with no `citadel-app.json` leaves out `boot.yml` and `boot-check.ts` (steps 4 and 6's boot half with them).

## The nightly, as a trigger

- **Starts it:** the cron, once a night, or a person's dispatch.
- **Reads and writes:** the checkout and a temp folder it deletes. No real data, no Citadel.
- **Starts next:** nothing itself. A red run reaches the scheme's Taskmaster through Citadel's CI health (#588),
  once per red streak (the next red nights say nothing until it's green again), and the Taskmaster starts a bug minion unless one is open on it.
- **A person comes back in** through that minion's chat.
- **Two at once:** the `boot` concurrency group.

No `route` input, unlike `references/push-guard.md`'s `runs-on`: a nightly can wait for a computer lending the scheme CI
(or, for a private repo, the pool's fallback runner).

## The full suite before the ship go (public repos)

While a minion waits for a person's go to ship (an open ship card, or a "Ship it" reply), Citadel pushes its branch,
squashed onto main, to `pre/<branch>` (and main as `pre-base/<branch>`), and tells the minion how that push's runs ended:
a red wakes it (#2210, Citadel's `src/pre-ship.ts`). It does so only for a public repo whose scheme doesn't set GitHub's
runners to never, and only once a workflow on main names `pre/**`. To take it, add `'pre/**'` to a workflow's
`push: branches:` and give that push GitHub's own runners, which cost nothing on a public repo, so it never takes a
lent PC from ships: `runs-on: ${{ (inputs.route == 'github' || startsWith(github.ref, 'refs/heads/pre/')) && 'ubuntu-latest' || fromJSON(format('["self-hosted", "<scheme-slug>-ci-linux", "job-{0}-check"]', github.run_id)) }}`.
A new commit pushes over the last, so put `cancel-in-progress: ${{ startsWith(github.ref, 'refs/heads/pre/') }}` in its
`concurrency`. A private repo gets none: GitHub's runners spend Actions minutes there.
