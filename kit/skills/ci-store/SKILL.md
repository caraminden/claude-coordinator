---
name: ci-store
description: Citadel's CI store (in place of GitHub's artifacts) and how big a CI job may be. Use when adding or changing a workflow job, when CI health says a job is over its line, when a workflow keeps a file (upload-artifact, builds, test reports, releases), when a turn needs a file a CI run made (not `gh run download`), when an upload hits GitHub's artifact quota, or for bench numbers per run.
---

# The CI store

A scheme's CI jobs run on its self-hosted runners and upload what they keep to Citadel, over the
tailnet. Keep nothing in GitHub's artifact storage: its quota is shared by every repo of an
account, and when it fills, every scheme's uploads fail and their ship gates go red (2026-11-13).
The exception is a scheme whose GitHub-runners setting allows GitHub's hosted runners: those can't
reach the store, so a short-lived hand-off between their jobs may use `upload-artifact` with
`retention-days: 1`.

CI runs on one-job runners Citadel's runner pool starts on computers members lend it; GitHub-hosted runners when the pool restarts a run no machine could take with `route=github`, and for a scheme whose GitHub-runners setting allows them (2026-11-29, #2426). Nobody adds a scheme's runners.

## Size each job to fit beside another

The rule, for every scheme (Cara, 2026-11-30: "Coordinate with citadel to make sure all schemes follow this pattern so
we can more effectively balance the job load", then "Are we sure we shouldnt be slicing the jobs up into smaller chunks
so they can fit alongside each other and on smaller machines etc?"): **a CI job books no more than half the CI room of
the smallest PC lending that kind of job**, so two run side by side on it and more on bigger ones. A PC's CI room is 80%
of its threads (or of its CI cap), rounded down, less what its owner keeps for themselves. On 2026-11-30 that line is **6 threads for a Windows job** (caras-laptop, 16 threads)
and **12 for a Linux job** (only cara-desktop, 32 threads, runs Linux jobs). A bigger job waits for an emptier machine
while the others sit idle: that night Peek Auras' 17-thread `build` (clippy plus every test in one job) waited 10
minutes with the laptop free, and beside a 9-thread job it didn't fit the desktop's 25.6. The desktop placing by
measured use (profile placing) packs jobs closer to their real use, but a job's busiest stretch still needs its room
in one place, so split anyway.

- **How the pool sizes a job.** A job kind is its repo and job name. It books its labels' size until its runs are
  measured: 4 threads for a plain job, or the size of a `citadel-heavy-<kind>` label (`suite` 6, `apk` 8, `desktop` 8; an unknown kind books 8). Then, from
  its first traced run, it books its steady level (the mean threads over its last 10 traced runs; a job too short to trace,
  once it has 10 runs, its highest sample). A desktop or perf job, and a test-box VM, go by the 90th percentile of the last 10 measured runs (a
  Windows job never under its label's size). Renaming a job
  makes a new kind, which starts at the label's size again. A new heavy job takes the nearest
  `citadel-heavy-<kind>` label so its first runs book about what they use; its first traced run sets its real size.
- **How you find out.** CI health lists a job over its line ("books 20 threads, over its line of 6") and wakes the
  scheme's Taskmaster once; nobody's phone rings. The CI page's pool view shows each waiting job's size. The listing
  stays until the old job name has not run for 7 days. A job a person decided to keep that size stays marked: they press
  Accept on the problem (CI page) or the Taskmaster calls `ci_accept_oversize` quoting them; it raises no problem or tell
  until it books more than 1.5 times the size accepted, and Undo on the CI page takes the mark off.
- **Split it, compiling once.** Build in one job (its compile capped at the line, below), store the build (kind `build`, see "Uploading from a workflow"),
  and have the jobs that test it download it (`needs:` the build job, "Downloading in a later job"). Each test job
  then only runs, so it books what running uses.
  - Rust: `cargo nextest archive --workspace --archive-file tests.tar.zst` in the build job; each test job runs
    `cargo nextest run --archive-file tests.tar.zst --workspace-remap . --partition count:<i>/<n>`. clippy is a
    `cargo check` build of its own, so it can be its own job without compiling the tests twice.
  - Other stacks: shard the suite (`node --test --test-shard=<i>/<n>`, pytest-xdist or a file list per job), each
    shard on the build the first job stored. Splitting by crate or package works when they build apart; when they
    share most of their dependencies, share one build instead.
  - Split first: the pieces run at once on several PCs, where a capped job runs longer even on an idle one. Cap only
    a compile that can't be split (one crate, one link), and a job of a few minutes, where each extra job's setup would
    cost more than the cap: `CARGO_BUILD_JOBS=<line>`, `-j<line>`. It runs longer alone but starts at once beside others. Cap test runners the same way (`--test-threads`,
    `--test-concurrency`), so no job uses more than it books: one that does oversubscribes the PC it lands on.
  - With sccache, rustc's codegen threads come from the sccache server's jobserver, so `CARGO_BUILD_JOBS` alone
    doesn't cap them (Peek, 2026-12-01: 16.2 threads at 2 jobs). Cap them with `CARGO_PROFILE_DEV_CODEGEN_UNITS`
    (3 brought it to 4.4 threads) and expect a slower compile (2.3 min to 5.1): split first where you can.
  - Each extra job costs its setup (about 15 to 20 s for checkout and runner start) and a download of the stored
    build; that is the price of the split, far less than a compile repeated per job.
- **Not by booking less.** Never pin a small label on a big job to get it placed: it lands on a PC it then overloads.
- A job left over the line on purpose says why in a comment on its `runs-on`.

## What a workflow may keep

- **Reports** (test reports, logs, screenshots, crash dumps): only from a run that failed
  (`if: failure()`), as kind `report`. They go after 7 days.
- **Builds**: only one that someone or something uses: a person tries it, a contraption serves it,
  a later job needs it. No debug build from every green run "in case". Kind `build`; the newest 5
  runs per workflow and target stay.
- **Release builds**: always through the store, as kind `release`. The newest 10 runs per workflow
  and target stay, and any under 180 days.
- Never deleted: each target's newest build and release, and the release last published to a
  contraption's feed.
- Limits: 2 GiB a file, 20 GiB a scheme. An upload the scheme has no room for is refused, and its
  Taskmaster is told.

No `actions/upload-artifact` step in a new workflow; replace one when you touch its workflow.

## Uploading from a workflow

Copy `ci-upload.sh` from this skill's folder to the repo's `tools/ci-upload.sh` (keep it
executable and unchanged). The job needs the run-token permission, and then one step per file or
folder:

```yaml
    permissions:
      contents: read
      id-token: write
    steps:
      # …build…
      - name: Keep the signed APK
        run: tools/ci-upload.sh --kind release "$APK"
      - name: Keep the test reports
        if: failure()
        run: tools/ci-upload.sh --kind report --name test-reports.tar.gz app/build/reports/tests
```

- A folder is sent as one `.tar.gz`. `--name` sets the stored name (letters, digits and `. _ + -`).
- `--target windows` when one workflow builds several things, so each keeps its own newest runs.
- There is no secret to set. The script asks GitHub for the job's own run token; the store reads
  the scheme, workflow, run and commit from it, so a job can only write to its own scheme.
- A `permissions:` block replaces the defaults, so list what the job already needs beside
  `id-token: write`.
- A report that can't be uploaded warns and passes. A build or release that can't fails the step.
  A job on a GitHub-hosted runner (`route=github`) can't reach the store: the script skips.

## Downloading in a later job

A job can download what another job of the same commit stored, from any workflow, in place of
`actions/download-artifact` or building it again. For example, a desktop e2e job can take the build
`windows.yml` made. Copy `ci-download.sh` from this skill's folder to the repo's
`tools/ci-download.sh` (keep it executable and unchanged). The job needs the same `id-token: write`
permission as an upload:

```yaml
    permissions:
      contents: read
      id-token: write
    steps:
      - name: Take windows.yml's build of this commit
        run: tools/ci-download.sh --workflow windows.yml --kind build --target windows --out build/app.zip
```

- Filters: `--workflow`, `--kind`, `--target`, `--name`, `--run`. With no `--name` the script takes
  the newest match. `--out` sets where the file goes (default: its stored name, in the current folder).
  `--list` prints the matches instead, newest first.
- The run token names the scheme and commit. A job reads only its own scheme's files of its own
  commit; `--commit` with another SHA is refused (403). The commit is the job's `GITHUB_SHA`.
- The file has to be stored already: the download runs after the job that uploads it. Within one
  workflow, `needs:`. Across workflows, both have to run for the same commit and the uploader has to
  finish first. A workflow started by `workflow_run` runs for the default branch's newest commit,
  not the commit of the run that started it, so it only finds that run's files when they are the same.
- A download that can't happen, or finds no match, fails the step (`--list` prints nothing for no
  match). A 503 (the store couldn't yet read GitHub's signing keys) is retried, as uploads are, and so is a store that gives no answer at all (Citadel restarting): 6 tries 30 s apart.
- The routes it calls, on the store's address: `GET /api/ci-store?commit=&workflow=&kind=&target=&name=&run=`
  lists the matches as JSON, and each file's `url` (`/api/ci-store/<id>/<name>`) is the bytes, both with
  `Authorization: Bearer <run token>`.

## Keeping numbers per run

A few numbers a run measures (a bench timing, a binary's size, a test count) are kept per commit for
400 days, charted on the CI page's Numbers tab (one row per series, each point linking its commit),
and watched for a step up. Copy `ci-numbers.sh` from this skill's folder to the repo's
`tools/ci-numbers.sh` (keep it executable and unchanged); the job needs the same `id-token: write`
permission as an upload:

```yaml
    permissions:
      contents: read
      id-token: write
    steps:
      # …bench…
      - name: Keep the bench numbers
        run: tools/ci-numbers.sh startup=412ms frame-p95=16.4ms apk-size=12.5MB
```

- Worth sending from any scheme: the test suite's wall time (`suite-time=187s`), timed around the test step on a green run.
  Citadel's `tests.yml` does (`suite-time`, `front-end-size`).
- Each number is `name=value[unit]`: the name is letters, digits and `. _ + -` (one series per
  name, per scheme), the unit the letters (or `%`, `/`) after the value. `--file bench.txt` reads
  one a line as `name value [unit]`, `#` for a comment, for a bench that writes its own file.
- The commit, run, workflow and branch come from the run token, as for an upload. Each branch is its
  own line (a ship's `land/…` run counts as main's, unless it ships from a build); the chart shows, and the flag watches, the
  branch most runs are on (the default branch, in practice).
- A `suite-time` or `suite-time-pipeline` in `s` is not kept when the Windows side of the PC running the repo's runners
  averaged over 80% CPU while it ran: load, not the code.
- A re-run attempt of the same run replaces its numbers. A number that can't be sent warns and never
  fails the job; a GitHub-hosted runner skips.
- Limits: at most 50 numbers a run, 100 series a scheme (a new series past that is refused, an old
  one keeps taking numbers), 16 KiB a request. Numbers, not reports.
- **The step-up flag.** When 3 runs in a row on that branch are each over 5% above the median of the 10
  runs before, and past those runs' usual wobble (3 × their median distance from that median), the
  series is flagged once, at the step's first run, and the scheme's Taskmaster is woken with the
  numbers and the commit. One noisy run never flags. It is a flag, not a gate: nothing waits on it.
  `suite-time-pipeline` (Citadel's daily full run, on a shared desktop) is charted only, never flagged.
  A step down is never flagged, so send numbers where higher is worse (a time, a size), not a score.
- The read route, for a page or a script: `GET /api/projects/<scheme id>/ci-numbers` (a person's
  session or a contraption key, as for `ci-files`) gives each series' points and steps. The send
  route the script calls is `POST /api/ci-numbers` on the store's address, with
  `Authorization: Bearer <run token>` and `{ "numbers": [{ "name", "value", "unit" }] }`.

## Reading a run's files

- In a turn: the `ci_files` tool lists the scheme's files, newest first, or with `latest: true`
  the newest match (by workflow, kind, target, name, run or commit). Each comes with its path on
  the server; read or copy it from there. That replaces `gh run download`.
- For people and pages: `/api/projects/<scheme id>/ci-files` lists them,
  `/api/projects/<scheme id>/ci-files/latest?workflow=<file>&kind=release` redirects to the newest,
  and each file's own URL stays the same until the rules delete it.
- For a contraption's server: the same three routes, with its contraption key
  (`Authorization: Bearer <contraption.key>`), for its home scheme only (another scheme's id is
  403). The newest Windows build of `windows.yml`, as its details:
  `GET $CITADEL_URL/api/projects/<home scheme id>/ci-files/latest?workflow=windows.yml&kind=build&target=windows&json=1`,
  then the bytes from its `url`. Leave out `json=1` and the redirect leads straight to the bytes.
  The contraption-ui skill's `references/api.md` ("Your home scheme's CI files") has the code.
- A rolled-back CI package (ADR 0012): `/api/projects/<scheme id>/ci-files/pins` lists the builds
  each pinned target is held at, with their files. An app's updater hands out a pinned build in
  place of the newest, even though its number is older, until the pin is gone from the list. The
  store keeps those builds and each target's last green one past the rules' sweep.
- An Android release run's signed APK (kind `release`, named `<app>-<versionCode>.apk`) is what
  the Releases page's publish step copies into the contraption's `android/` folder.
