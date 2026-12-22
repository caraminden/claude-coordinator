// The environment tools/land.sh, tools/deploy.sh, tools/deploy-queue.sh, tools/run-tests.sh and tools/citadel-heavy
// hand to their children. A real land runs this suite under that environment, so a test that starts one of these
// scripts must start it without them (test/script-env.test.ts checks that every such test does).
//   DEPLOY_LOCKED, DEPLOY_TESTED  land.sh -> deploy.sh: "I hold the lock on fd 9" and "this commit passed the tests".
//   DEPLOY_QUEUE_TICKET           deploy-queue.sh's exported place in line; a script in a test would remove it on exit.
//   CITADEL_HEAVY_HELD            citadel-heavy -> its command: land.sh refuses to run with it set.
//   CITADEL_HEAVY_FALLBACK_FILE   citadel-heavy -> heavy-ci.ts (#1160): the file it writes when nothing ran on CI.
//   LAND_REBASED                  land.sh -> its rebased copy (unset again before any child, cleared in case).
//   DEPLOY_TIMES                  land.sh -> deploy.sh: the file deploy.sh notes its "queued" and "live" times in (#565).
//   DEPLOY_RIDERS                 land.sh -> deploy.sh: the file its train's riders wrote who to report to in (#1865).
//   LAND_REDO                     land.sh -> the copy that starts over after main went back (unset again before any child, like LAND_REBASED).
//   LAND_QUICK_KEPT               land.sh -> the copy that goes on or starts over: a quick train's front still is one (#2796; unset again before any child).
//   LAND_RETRIED, LAND_RETRY_NOW, LAND_FLAKE_KEPT, LAND_ASIDE  land.sh -> the copy that goes again after a refusal by the pipeline (#1360; LAND_ASIDE: a pulled front stepping aside, #1918; unset again before any child).
//   LAND_FIX                      a person -> land.sh: "this branch fixes the commit whose deploy was rolled back"; the suite a landing runs inherits it.
//   LAND_URGENT                   a person -> land.sh -> deploy.sh: "this fixes shipping or an outage now": its restart skips the starved-box hold (#1417).
//   LAND_RISK                     the server's hand-off -> land.sh: the ship's risk label, for the quick train line (#1912).
//   LAND_TRAIN                    a person -> land.sh: 0 for no ship train; land.sh exports 0 itself for a ship pulled on a guess that ships alone (#2098), so its re-exec keeps it.
//   CITADEL_TEST_PROGRESS(_TO)    citadel-heavy and run-tests.sh -> citadel-node -> its reporter: where a run's counts go.
//   CITADEL_TEST_FILES            land.sh's smoke check -> citadel-test: 0, the shared limit on test files (#1928) doesn't hold a ship's own check.
//   CITADEL_TEST_ALWAYS           land.sh's smoke check -> citadel-test: rerun a failed file without the always-tests (#1012).
//   FMT_WHOLE_BUILD               land.sh --build -> its tests -> tools/fmt: every file the build adds is this ship's (#1885).
//   CITADEL_HEAVY_WHAT            land.sh's CI fallback -> citadel-heavy: how its slot and history name the suite (#1254).
//   CITADEL_TEST_CONCURRENCY      land.sh's CI fallback -> run-tests.sh: half the usual files at once, on a quiet perigee (#1254).
//   LAND_BUILD_BASE               land.sh and the kit core, in --into build/<n> --full -> the checks it runs: the main the build took in (test/schema-compat.test.ts, #2067).
//   LAND_MERGE_DIFF3              the kit core (tools/land-core.sh) -> land_merge -> ship-numbers.ts: git's diff3 merge first (#1323).
//   LAND_TOP                      both ship scripts' trial() -> their merge driver: the repo's top, from merge-tree's scratch folder (#2071).
//   LAND_KNOWN_RED, LAND_PARK_RETRIED  the kit core -> its --verify run and land_fallback (#1323).
//   CITADEL_HEAVY_SHIP, CITADEL_HEAVY_CI_QUEUE, CITADEL_HEAVY_WHO  the light check (tools/light-check.sh) -> heavy-ci.ts (#1620).
//   CITADEL_HEAVY_JUDGE           burn-in.sh off CI -> citadel-heavy: a local burn-in always takes a slot and the load gate (#1725).
//   CITADEL_HEAVY_NO_ELSEWHERE    citadel-heavy -> itself (H2, #2107): back into perigee's line, without asking the Builds role again.
//   CITADEL_HEAVY_WINDOWS         citadel-heavy --windows -> heavy-ci.ts: a Windows-only citadel-heavy workflow may take the job (#2643).
export const SCRIPT_ENV = [
  'DEPLOY_LOCKED',
  'DEPLOY_TESTED',
  'DEPLOY_TIMES',
  'DEPLOY_RIDERS',
  'DEPLOY_QUEUE_TICKET',
  'CITADEL_HEAVY_HELD',
  'CITADEL_HEAVY_FALLBACK_FILE',
  'CITADEL_HEAVY_NO_ELSEWHERE',
  'CITADEL_HEAVY_WINDOWS',
  'LAND_REBASED',
  'LAND_REDO',
  'LAND_QUICK_KEPT',
  'LAND_RETRIED',
  'LAND_RETRY_NOW',
  'LAND_FLAKE_KEPT',
  'LAND_ASIDE',
  'LAND_FIX',
  'LAND_URGENT',
  'LAND_RISK',
  'LAND_TRAIN',
  'CITADEL_TEST_PROGRESS',
  'CITADEL_TEST_PROGRESS_TO',
  'CITADEL_TEST_ALWAYS',
  'CITADEL_TEST_FILES',
  'FMT_WHOLE_BUILD',
  'CITADEL_HEAVY_WHAT',
  'CITADEL_TEST_CONCURRENCY',
  'LAND_BUILD_BASE',
  'LAND_MERGE_DIFF3',
  'LAND_TOP',
  'LAND_KNOWN_RED',
  'LAND_PARK_RETRIED',
  'CITADEL_HEAVY_SHIP',
  'CITADEL_HEAVY_CI_QUEUE',
  'CITADEL_HEAVY_WHO',
  'CITADEL_HEAVY_JUDGE',
] as const;

/**
 * `process.env` without the variables the scripts export and without a person's own DEPLOY_*, LAND_* and
 * CITADEL_HEAVY_* knobs (an exported DEPLOY_BACKUPS would fail a land's suite run), plus `extra`, which a test
 * uses to set one on purpose (an undefined value removes a name).
 */
export function scriptEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of SCRIPT_ENV) delete env[name];
  for (const name of Object.keys(env)) if (/^(DEPLOY|LAND|CITADEL_HEAVY)_/.test(name)) delete env[name];
  return { ...env, ...extra };
}

/**
 * scriptEnv with no way to reach a Citadel server or a login: every COORDINATOR_* (the turn's server address, token and
 * minion), CITADEL_POOL_PORT and any *_TOKEN are gone, plus `extra`. A test that starts citadel-heavy without
 * CITADEL_HEAVY_HERE builds its env with this: with the turn's COORDINATOR_API a job CI gives back goes to
 * tools/heavy-builds.ts, which places it on a real machine (#2426: heavy-ci.test.ts sent 66 jobs to a desktop that way).
 */
export function offlineEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env = scriptEnv();
  for (const name of Object.keys(env)) if (/^COORDINATOR_|^CITADEL_POOL_PORT$|TOKEN$/.test(name)) delete env[name];
  return { ...env, ...extra };
}
