// Claude Coordinator: a shared web UI over headless Claude Code sessions.
import { RepoToolsReader } from './src/ci-tools-repo.ts';
import { fillFor, retroWake } from './src/cabal-start.ts';
import { cores as hostCores } from './src/host-signals.ts'; // first: a test server's fixed zone (TZ) is set before any module reads the clock (#1485)
import { flagUnbacked, FLAG_KEY } from './src/backup-flag.ts';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, mkdir, mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { thrown } from './src/thrown.ts';
import { checkHolds, fireArmed, fireLive, fireProof, wakeCutOff } from './src/armed-handoff.ts';
import { createConnection, Server as NetServer, type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { basename, extname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { isArtifact } from './src/artifacts.ts';
import { cancelRequestsOf } from './src/app-requests.ts';
import { APP_NAME } from './src/appname.ts';
import { versionIcons } from './src/icons.ts';
import { shellWorker } from './src/shell.ts';
import { lendsRole, machinesFor, mayReceive, ownerAsked, messagePerson, messageScope, turnPlace, turnRefusal } from './src/access.ts';
import { ClaudeLink } from './src/claude-link.ts';
import { ensureGradleInit, GRADLE_CACHE_CAP, gradleCacheDir, trimCache } from './src/build-cache.ts';
import { diskUsage, low, size } from './src/build-output.ts';
import { CodexLink } from './src/codex-link.ts';
import { GeminiLink } from './src/gemini-link.ts';
import { LandHandoffs, Landings, landResult, unquoted } from './src/land.ts';
import { lastHandoff, requeueShip, shipInLine, shippedAnyway } from './src/ship-handoff.ts';
import { shipPrepKey } from './src/waits-on.ts';
import { everyLine, ShipTrail } from './src/ship-trail.ts';
import { watchLoopLag } from './src/loop-lag.ts';
import { AnswerProbe } from './src/answer-time.ts';
import { StatusPage, recordBoot, recordLive } from './src/status-page.ts';
import { citadelSliceDir, MemoryStorms, stormDetail, stormPeople } from './src/memory-storms.ts';
import { startContainerRelief, victimText } from './src/container-relief.ts';
import { readGrowth } from './src/growth-alarm.ts';
import type { Delivery } from './src/db/deliveries.ts';
import type { MachineJob, Ticket } from './src/db-rows.ts';
import { type Ask, fitsIn, SCHED } from './src/scheduler.ts';
import { Reaper, shownCommand, type ReaperStore } from './src/reaper.ts';
import { StandingChecks } from './src/standing-checks.ts';
import { updateClaude } from './src/claude-update.ts';
import { startRealtime } from './src/realtime.ts';
import { markStop, readBootId, restartDetail, startWatchdog, takeMark, readStop } from './src/sd-watchdog.ts';
import { ClientErrors, DeployWatch, countsAsServerFault, gitCommits, gitFiles } from './src/deploy-watch.ts';
import { judge, judged, noteWould } from './src/judges.ts';
import { UltraReviews } from './src/ultrareview.ts';
import { SideAsks } from './src/side-ask.ts';
import { installing as hostToolInstalls } from './src/host-tools.ts';
import { asData } from './src/quote.ts';
import { AGENT_NAME, Auth, type Nonces, type Session } from './src/auth.ts';
import { GITHUB_NAME, GithubWatcher, githubRepo, originRepo } from './src/github.ts';
import { githubSend } from './src/line-place.ts';
import { ciFinished, postCard, registerCiArmed, tellTaskmaster } from './src/ci-armed.ts';
import { fillGruntTokens } from './src/grunt-fill.ts';
import { claudeConfigDir, lastEffortLater, storedDrops } from './src/sessions.ts';
import { buildOwnerKey, SCHEMA_VERSION, Store, type Artifact, type CiNumberStep, type Project, type User } from './src/db.ts';
import { moveEventsOffThread } from './src/events-db.ts';
import { folderCheck } from './src/folder-asks.ts';
import { isVm, MachineRelay } from './src/machines.ts';
import { SERVER_TOOLS, ServerToolSessions, serverToolsFor } from './src/server-tools.ts';
import { SchedGate } from './src/sched-gate.ts';
import { GithubTally, outsideOn } from './src/sched-outside.ts';
import { helpersOn } from './src/cloud-flakes.ts';
import { SchedWatch, WATCH, type WatchPlace } from './src/sched-watch.ts';
import { PoolWatch } from './src/pool-watch.ts';
import { YouTubeReads } from './src/youtube-reads.ts';
import { MachinePools } from './src/machine-pools.ts';
import { MachineNeeds, needKind, newer, ownNeeds, PerigeeNeeds, RepoNeedsCache, type Has } from './src/machine-needs.ts';
import { MachineCopies, wireCopies } from './src/machine-away.ts';
import { awayTick, machineAsks, machineLink, workerInfo } from './src/machine-turn.ts';
import { machineStarts } from './src/machine-start.ts';
import { imageFile, WorkerJoin } from './src/worker-join.ts';
import { RoleSetups, shippedImages } from './src/role-setup.ts';
import { shipsOn, ShipWatch } from './src/ci-ships.ts';
import { actionsStatus, PoolBackup } from './src/pool-backup.ts';
import { agentManifest } from './src/machine-join.ts';
import { ACTIVE, DEFAULT_SETTINGS, MachineJobs, buildThreads, storedSettings } from './src/machine-jobs.ts';
import { LongJobs } from './src/long-jobs.ts';
import { gruntAtWork } from './src/live-state.ts';
import { MinionJobs } from './src/minion-jobs.ts';
import { CutOffs, jobCutOff } from './src/cut-offs.ts';
import { CACHE_TTL_MS } from './src/keepalive.ts';
import { tmpDirFor } from './src/turn-tmp.ts';
import { LoginNotices } from './src/login-notices.ts';
import { Pusher, loadVapidKeys, type PushTrigger } from './src/push.ts';
import { Runner, slimEvent } from './src/runner.ts';
import { describesIn } from './src/review-describe.ts';
import { hostTurnEnv, pinTurnFiles, turnEnv } from './src/turn-launch.ts';
import { probeThp } from './src/unit-thp.ts';
import { fillPinSpares } from './src/pin-spares.ts';
import { exitAfterLook, exitWithParent, killNaming } from './src/exit-with-parent.ts';
import { buildPreviewPath, Previews, previewPath } from './src/previews.ts';
import { AppProxy } from './src/apps.ts';
import { ChunkedUploads, DISK_FLOOR } from './src/chunked-uploads.ts';
import { Fcm, fcmKeyPath } from './src/fcm.ts';
import { isBackupPath, serveBackup } from './src/backup.ts';
import { type Chain, chainedStep, fixShipped, githubPrs, touchedSince, LiveWaiters, missingCommits, pacificTime, ownSchemeFinder, relayDests, startChained, TimedWakes } from './src/wake.ts';
import { boxNews } from './src/box-jobs.ts';
import { deliveriesOf, Outbox } from './src/outbox.ts';
import { waitsFor } from './src/waits-readout.ts';
import { followOrigins } from './src/scheme-repo.ts';
import type { GithubEnv } from './src/scheme-repo.ts';
import { makeMinion, type NewMinionSpec } from './src/new-minion.ts';
import { createTicketDir, mainSync, projectDir, projectSharedDir, syncMain } from './src/workspace.ts';
import { depsNote, installDeps, installsRunning, NPM_CACHE_CAP, npmCacheDir } from './src/worktree-deps.ts';
import { ScheduledRuns } from './src/schedules.ts';
import { endPauses, kitSyncSchemes, schemePause } from './src/scheme-pause.ts';
import { EffortRetros, TroubleRetros } from './src/effort-retros.ts';
import { HeldStarts } from './src/held-starts.ts';
import { curatorTarget } from './src/memory-curator.ts';
import { addAppTurnsChecks, addAreaReviews, addArchitectureChecks, addGlossaryDrifts, addMemoryCurators, addShipLessons, addShipLessonsPasses, backfillStandardAudits } from './src/standard-audits.ts';
import { queueLesson } from './src/ship-lessons.ts';
import { prMerged, settlePrs } from './src/ship-words.ts';
import { GoneLiveWatch } from './src/gone-live-watch.ts';
import { faultsIn } from './src/ship-unfixed.ts';
import { backfillRuns, importAllRubrics } from './src/review-set.ts';
import { serverWorkWatch } from './src/server-work.ts';
import { every, stopAll, type Job } from './src/every.ts';
import { BooksIngest } from './src/books-ingest.ts';
import { HeavyBook, PERIGEE, perigeeBuildThreads, PERIGEE_SWITCH, PerigeeMeter, SWITCH_FILE } from './src/heavy-book.ts';
import { HEAVY, HeavyPlacer } from './src/heavy-place.ts';
import { type DiskSaid, diskBudget, diskUse, lowDisk, needsOf, RunnerPool } from './src/runner-pool.ts';
import { MachineNotices } from './src/machine-notices.ts';
import { MachineProblems, type Problem } from './src/machine-problems.ts';
import { POOL as RUNNER_POOL } from './src/runner-pool.ts';
import { poolSight } from './src/pool-sight.ts';
import { PcMeter, type ReplayResult } from './src/pc-meter.ts';
import { BUSY, mannersOf, OwnerBusy } from './src/owner-busy.ts';
import { machineOff } from './src/machine-fit.ts';
import { boxInUse, TestBoxes } from './src/test-box.ts';
import { actionsMinutes, FALLBACK, Fallbacks, type Gh, PERIGEE_HEAVY, perigeeRunner, restartOnGithub } from './src/runner-fallback.ts';
import { readPressure } from './src/host-load.ts';
import { ghSend } from './src/gh-api.ts';
import { BuildPlacer, buildHeld, buildsReady } from './src/heavy-builds.ts';
import { bookedNow } from './src/booked-now.ts';
import { heavyNow } from './src/heavy-now.ts';
import { appOwners } from './src/host-load.ts';
import { handOver, standby } from './src/handover.ts';
import { guardPipes, keepServing, safely } from './src/safely.ts';
import { acceptsGzip, connection, framedWithApps, front, HttpError, isSecure, json, landedWithin, ownPath, ownWrites, readJson, requestUrl, router, untilSaved, SECURITY_HEADERS, send, writes, type App } from './src/http.ts';
import { publishLive } from './src/reader-live.ts';
import { KIT_FILE, listenThroughFront, readyFile, staticAnswer, stampServerTime, upgrades, type Statics } from './src/front.ts';
import { shellOff } from './src/shell.ts';
import { lending } from './src/routes/machine-lend.ts';
import { agentRoutes, dropRemoved, endTimedPauses, withMeter } from './src/routes/machines.ts';
import { CiNumbers } from './src/ci-numbers.ts';
import { readRetro } from './src/land-reds.ts';
import { CodeCounts, countApart } from './src/code-counts.ts';
import { readApart, WorkFlow } from './src/work-flow.ts';
import { ciPublisher, DesktopFeeds } from './src/desktop-feed.ts';
import { Launchers } from './src/desktop-launcher.ts';
import { CiStore } from './src/ci-store.ts';
import { CiMirror, ghDownload } from './src/ci-mirror.ts';
import { DEPLOY_DIR } from './src/routes/units.ts';
import { checkUnits, problemKeys, summary as unitSummary } from './src/unit-drift.ts';
import { Credentials, sealKey } from './src/credentials.ts';
import { Secrets } from './src/secrets.ts';
import { OpenRouter } from './src/openrouter.ts';
import { OutsideSpend } from './src/outside-spend.ts';
import { config, DEFAULT_DATA_DIR } from './src/config.ts';
import { Contraptions, DEFAULT_CONTRAPTIONS_DIR } from './src/contraptions.ts';
import { AlertWakes, type AlertPart } from './src/alert-wakes.ts';
import { AppServices, serviceOptions } from './src/app-services.ts';
import { startDeploy } from './src/routes/contraptions.ts';
import { AUDIT_DAYS, ContraptionTurns } from './src/contraption-turns.ts';
import { sweepMedia } from './src/contraption-media.ts';
import { sweepOrphanTmp } from './src/tmp-sweep.ts';
import { sweepKept } from './src/replay-keep.ts';
import { sweepAppCopies } from './src/app-copy.ts';
import { loadDecisions, memoryLogins } from './src/decisions-load.ts';
import { gitOut } from './src/git.ts';
import { GithubLink, schemeGithub } from './src/github-link.ts';
import { RepoAccess } from './src/repo-access.ts';
import { lendsCi, RunnerJobs, RunnerTokens, runnerLabel, runnerManifests } from './src/ci-runner.ts';
import { RunnerSlots } from './src/runner-slots.ts';
import { POOL } from './src/turn-line.ts';
import { pressure } from './src/pressure.ts';
import { MemoryEase } from './src/memory-ease.ts';
import { publishRooms, ROOM_EVERY_MS } from './src/container-room.ts';
import { GrowthStop } from './src/growth-stop.ts';
import { ArtifactSweep } from './src/artifact-sweep.ts';
import { registerFileWake } from './src/file-wake.ts';
import { CiHealth, redTold, taskmastersFor, type Run } from './src/ci-health.ts';
import { addRunnerWaiter, registerRunnersBack, runnerWaiters } from './src/runners-back.ts';
import { poolMachineName } from './src/ci-view.ts';
import type { PoolWhy } from './src/ship-jobs.ts';
import { repoSlug } from './src/prlinks.ts';
import { git as preGit, PreShip, TICK_MS as PRE_TICK_MS, yieldingIn } from './src/pre-ship.ts';
import { Incidents, readCiRuns, readDeploys, readJournal, writeReport } from './src/incidents.ts';
import { GhQuotaWatch, ghGet, ghHelpers, ghPost, ghRate, ghTally } from './src/gh-api.ts';
import { ciEvidence } from './src/flake-evidence.ts';
import { CiLoad, msvcWords, toolsWords } from './src/ci-load.ts';
import { schemeTools } from './src/ci-tools.ts';
import { toInstall } from './src/tool-install.ts';
import { callMandate } from './src/mandate-items.ts';
import { adminAlert, adminClear, fallbacks } from './src/fallbacks.ts';
import { DownAlerts } from './src/down-alerts.ts';
import { watchState } from './src/watchdog-state.ts';
import { TimerAlerts } from './src/timer-alerts.ts';
import { FrozenShips } from './src/frozen-ships.ts';
import { AppShots, killRun, runAlive, startRun } from './src/app-shots.ts';
import { ErrorDigest, RESTART_WINDOW_MS } from './src/contraption-errors.ts';
import { ensureCoordinatorFor } from './src/routes/projects.ts';
import { homeBuckets, warmHome } from './src/inbox.ts';
import { PAGE_READ_SETTING } from './src/db-keys.ts';
import { warmUp } from './src/warm-up.ts';
import { rebuildPlans } from './src/turn-progress.ts';
import { KitSync, type KitSyncState, standingGo } from './src/kit-sync.ts';
import { ghCi, ghCiLog, ghKitUi } from './src/kit-sync-ci.ts';
import { KitUiCheck, registerKitUi } from './src/kit-ui-check.ts';
import { llamaEmbed, MemoryIndexer } from './src/memory.ts';
import { MinionIndexer } from './src/minion-index.ts';
import { setLabels } from './src/routes/tickets.ts';
import { CLEAN_MS, ShipHolds } from './src/ship-hold.ts';
import { mainRedOwnedLine, redFixes, redOwners, UrgentFixes } from './src/urgent-fixes.ts';
import { usageName } from './src/usage-ledger.ts';
import { ArtifactScanner } from './src/artifact-scan.ts';
import { ShipStatus } from './src/ship-status.ts';
import { MainRollbacks, ROLLBACK_EVERY_MS } from './src/main-rollback.ts';
import { type BuildSummary, Builds } from './src/builds.ts';
import { type CabalCard, CabalCards } from './src/cabal-cards.ts';
import { HeavySnapshot, Waits, labelTicket, readHeavyA, readQueueA } from './src/waits.ts';
import { lineFor } from './src/ship-stop.ts';
import { CITADEL_TARGET, CitadelServer, git, previewCopies, Releases } from './src/releases.ts';
import { attachFailures, recordFailure } from './src/ship-failures.ts';
import { earlyCi, earlyDroppedWhy, landNews, readTailA, tailNow } from './src/land-news.ts';
import { AUTO_BY, AutoDeploy } from './src/auto-deploy.ts';
import { gitContains, LastGreen } from './src/last-green.ts';
import { Rollback } from './src/rollback.ts';
import { rollbackStarters } from './src/rollback-starters.ts';
import { HostJobs, jobLost } from './src/host-job.ts';
import { FastMode, type FastState, fastStateKey } from './src/fast-mode.ts';
import { type QuickInfo, readQuick } from './src/quick-view.ts';
import { parseFlakes } from './src/flakes.ts';
import { FlakeFixes, unseenFlakes, type FlakeFixDeps } from './src/flake-fixes.ts';
import { shipFirst } from './src/ship-line.ts';
import { shipDeploys } from './src/ship-deploys.ts';
import { SHIP_LANE, ShipLane } from './src/ship-lane.ts';
import { apkDeployer, publisher } from './src/apk-deploy.ts';
import { ghApi, PROOF_REPO, proveMachine } from './src/machine-proof.ts';
import { ApkBuilds } from './src/apk-build.ts';
import { ApkMachine } from './src/apk-machine.ts';
import { ApkReader, CiPackageReader, ContraptionReader, FileReader, LandsInFlight, landQueue, MainReader, TestCopyReader } from './src/release-readers.ts';
import { PrsInFlight } from './src/release-prs.ts';
import type { PrSnapshot } from './src/github.ts';
import { TargetFinder } from './src/release-targets.ts';
import { CiRuns } from './src/ci-wait.ts';
import { pageCall } from './src/collect.ts';
import { apiRoutes } from './src/routes/all.ts';
import { KIT_DIR, listSkills, warmUsage } from './src/skills.ts';
import { themeCss } from './src/theme.ts';
import { checkpointOffThread } from './src/checkpoint.ts';
import { warmDatabase } from './src/db-warmer.ts';
import { writeOffThread } from './src/db-writer.ts';
import { busySource, settled } from './src/settled.ts';
import { soon } from './src/soon.ts';
import { readScope } from './src/read-scope.ts';
import { missingDatabase } from './src/db-home.ts';
import { moveToNoCow, ON_ANOTHER_DRIVE } from './src/db-nocow.ts';
import { Presence } from './src/presence.ts';
import { COMMAND_MS } from './src/exec.ts';
import { execFile, startProgramThread } from './src/program-thread.ts';

const HOST = config.host;
const PORT = config.port;
// The port actually bound: PORT=0 (tests, boot checks) lets the kernel pick one, reported on stdout.
let boundPort = PORT;
// Where machines' agents connect, if not the app's own address: a URL on a private network (the
// tailnet), served by a second listener that takes nothing but agents. The main listener then
// refuses agents, so a leaked token is no use from the public internet.
/** Contraptions each on their own host, <name>.<APPS_DOMAIN> (src/apps.ts); unset serves them at /apps/<name>/ here. */
const APPS_DOMAIN = config.appsDomain;
// Before the front end's files load: their headers are built once, with the policy as it is then (#1628).
if (APPS_DOMAIN) framedWithApps(APPS_DOMAIN);
const MACHINES_URL = config.machinesUrl;
const DATA_DIR = config.dataDir;
const PUBLIC_DIR = join(import.meta.dirname, 'public');
// Headless turns can't ask for approval, so anything short of full access refuses most shell commands;
// every thread gets full access.
const LOCAL_HOST = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;

// A deploy's warm handover (#1170, src/handover.ts): a copy the running server started has loaded its code by here,
// warms its slowest caches read-only (src/warm-up.ts, #2119) and waits for the old one to let go before it does anything
// else. Null in a server started any other way, which warms nothing here.
let warmed = null as Awaited<ReturnType<typeof warmUp>>;
// Before anything opens a database, a handover's warm-up included: never an empty one in place of one on a missing drive (#3186).
const missing = missingDatabase(DATA_DIR);
if (missing) {
  console.error(missing);
  process.exit(1);
}
const handover = await standby(SCHEMA_VERSION, process.env, 4, async () => (warmed = await warmUp(join(DATA_DIR, 'coordinator.db'))));
// The environment as this server got it, for the next one's handover: secrets and systemd's variables leave process.env below.
const bootEnv = { ...process.env };
await mkdir(DATA_DIR, { recursive: true });
// The copies of the server files turns run (src/turn-launch.ts): taken first, before a later deploy can move the
// checkout under a server that is still starting, and before any turn starts or is picked up again.
pinTurnFiles(DATA_DIR);
// The commit those pins came from: a SIGHUP deploy that changed kit/ or tools/ since re-pins (#1416).
let pinnedAt: string | null = checkoutHead();
// Spare turn copies of them, made off the loop so a turn's start doesn't copy ~370 files there (#1414).
void fillPinSpares();
// The front end as it was when this server started, or last reloaded on SIGHUP. Serving this copy,
// not the files on disk, keeps pages in step with the running server: a deploy that changes the
// server swaps both at the restart, so a tab never gets a new front end that calls API routes the old
// server doesn't have yet. A deploy that changes only public/ (no file in SERVER_HELD) or light paths sends SIGHUP instead (tools/deploy.sh).
let ASSETS = new Map<string, Buffer>();
// Fingerprint of the front end, so open tabs can tell they are stale after a deploy.
let ASSET_VERSION = '';
// Each file's content hash as served (X-Front-Hash): the service worker re-fetches only the files whose hash changed (#1331).
let ASSET_HASHES = new Map<string, string>();
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.mjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8', // public/ui/*.d.ts, the types apps read
};
// Asked of browsers for the manifest's dark variant (darkManifest, below).
const COLOR_SCHEME_HINT = 'Sec-CH-Prefers-Color-Scheme';
// The files as sent, headers and gzipped bodies made once (#1628): the front thread serves them, and serveStatic here.
let STATICS: Statics | null = null;
// The CI runner agent's installer and scripts (#328), which its install downloads and the agent updates itself to (#2310):
// read from tools/ci-runner/ with the front end (loadAssets), so they are the live commit's. Nothing in them is secret.
const RUNNER_FILES = new Set([
  'install-runner-agent.ps1',
  'list-runners.ps1',
  'sample-load.ps1',
  // The Linux agent in WSL (#510).
  'install-runner-agent.sh',
  'list-runners.sh',
  'keep-wsl-up.ps1',
  // One-job runners in slot folders (runner pool P2, #2269).
  'runner-slot.ps1',
  'launch-slot.ps1',
  // The CI tools Citadel asks an agent to install (#2529, #2576): their installers, and the agent's module that runs them
  // (public/tool-install.mjs, served from the front end's files as runner-agent.mjs is).
  'install-msvc.ps1',
  'install-tools.ps1',
  'tool-install.mjs',
  'runner-slot.sh',
  'launch-slot.sh',
]);
// The CI runner agent's scripts as served (#2310), read with the front end so they change with it: each runner agent is
// sent their hashes (with runner-agent.mjs's) and updates itself to them, so what it fetches must be what was hashed.
let RUNNER_BODIES = new Map<string, Buffer>();
let RUNNER_MANIFESTS: ReturnType<typeof runnerManifests> = { windows: null, linux: null };
// machine-agent.mjs's hash as served (#2337): each self-updating machine agent is sent it and updates itself to it.
let AGENT_MANIFEST: ReturnType<typeof agentManifest> | null = null;
let runnerFilesChanged: (() => void) | null = null;
// Set once the front thread owns the port (below); declared here because loadAssets posts to it.
let throughFront: ReturnType<typeof listenThroughFront> | null = null;
async function loadAssets() {
  const assets = new Map<string, Buffer>();
  // public/ and its ui/ folder (Citadel UI, the modules apps import from /apps/_citadel/ui/).
  const files = async (sub: string) => (await readdir(join(PUBLIC_DIR, sub), { withFileTypes: true })).filter((e) => e.isFile()).map((e) => sub + e.name);
  for (const f of [...(await files('')), ...(await files('ui/'))].sort()) {
    const body = await readFile(join(PUBLIC_DIR, f));
    assets.set(f, /\.(html|js|webmanifest)$/.test(f) ? Buffer.from(body.toString('utf8').replaceAll('%APP_NAME%', SHOWN_NAME)) : body);
  }
  versionIcons(assets);
  // Contraptions' copy of Citadel's colours, built from style.css (src/theme.ts).
  assets.set('theme.css', Buffer.from(themeCss(assets.get('style.css')!.toString('utf8'))));
  // Built before anything is swapped, so a bad manifest leaves the old front end whole.
  const dark = darkManifest(assets);
  const version = createHash('sha256')
    .update([...assets.values()].join('\0'))
    .digest('hex')
    .slice(0, 12);
  // The page knows its own version (#1144): one the service worker kept from before a ship reloads into the new one.
  assets.set('index.html', Buffer.from(assets.get('index.html')!.toString('utf8').replace('%ASSET_VERSION%', version)));
  const hashes = new Map([...assets].map(([name, body]) => [name, createHash('sha256').update(body).digest('hex').slice(0, 16)]));
  const statics = await staticTable(assets, version, hashes, dark);
  const runnerBodies = new Map<string, Buffer>();
  // A copy without tools/ci-runner (a test's or a preview's) boots: an OS missing a file gets no list (runnerManifests).
  for (const name of RUNNER_FILES) {
    const body = await readFile(join(import.meta.dirname, 'tools', 'ci-runner', name)).catch(() => null);
    const own = body ?? (name.endsWith('.mjs') ? assets.get(name) : undefined);
    if (own) runnerBodies.set(name, own);
  }
  // Swapped together after the last await: SIGHUP's caller sets liveCommit in the same tick, so /api/health never pairs the new version with the old commit (#1628).
  ASSETS = assets;
  ASSET_VERSION = version;
  ASSET_HASHES = hashes;
  STATICS = statics;
  RUNNER_BODIES = runnerBodies;
  RUNNER_MANIFESTS = runnerManifests((name) => (name === 'runner-agent.mjs' ? assets.get(name) : runnerBodies.get(name)));
  const agentBody = assets.get('machine-agent.mjs');
  AGENT_MANIFEST = agentBody ? agentManifest(agentBody) : null;
  throughFront?.statics(STATICS);
  runnerFilesChanged?.();
}
// The commit this server's code came from, so a deploy can tell whether the change it ships is
// front end only. null outside a git checkout.
function checkoutHead(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}
const BOOT_COMMIT = checkoutHead();
// Set by tools/deploy.sh when it boots new code on a copy of the database: serve and answer, but
// don't resume interrupted turns or watch GitHub, which would act on the copy's minions for real.
// A preview (src/previews.ts): a minion's branch served on a copy of the database for people to try.
// Everything BOOT_CHECK skips, and more: no turns at all, no new minions or schemes (git in the real
// repos), no pushes, no machines, no startup sweeps.
const PREVIEW = config.preview;
const BOOT_CHECK = config.bootCheck;
// The tab title tells a preview from the live app.
const SHOWN_NAME = PREVIEW ? `${APP_NAME} preview` : APP_NAME;
// A preview goes with the server that started it, however that one goes (it is reparented then).
const PARENT = process.ppid;
if (PREVIEW) every('preview parent check', 2000, () => process.ppid !== PARENT && process.exit(0));
// A server a test started goes with the test too, and takes its turns and supervisors along (#1546); never the live data folder's.
const leaveWithTest = DATA_DIR !== DEFAULT_DATA_DIR ? exitWithParent(DATA_DIR, every, PARENT) : undefined;
// A dead stdout/stderr (#1965): a test server goes the same way it goes when its parent does; the live server, dev copies, previews and containers keep serving, silently.
guardPipes(() => {
  if (DATA_DIR !== DEFAULT_DATA_DIR && config.exitsWithTest) void killNaming(DATA_DIR).finally(exitAfterLook);
});
// Stalls of the event loop are named in the journal (#526), the start's own synchronous work included, with the code that ran (#609).
// A long one names who else has the databases open: a lock they hold, or a copy loading the disk (#622).
// The post-deploy watch (#724), made once the store and waiters are: stalls before then are the boot's own.
let deployWatch: DeployWatch | null = null;
// Once, at the first start with it, before anything opens the database: the live file into a no-COW file (#761).
// Not a dev copy's, a preview's or a boot check's: each would keep a second 1 GB file. NOCOW_DB=1 runs it anywhere, to try it.
if (config.noCowDb || (!BOOT_CHECK && DATA_DIR === DEFAULT_DATA_DIR)) {
  // events.db too (#1169): before the move below fills it, it is the empty file the last release made.
  for (const file of ['coordinator.db', 'events.db']) {
    const { moved, note } = moveToNoCow(join(DATA_DIR, file));
    if (note !== 'already no-COW' && note !== 'no database yet' && note !== ON_ANOTHER_DRIVE) (moved ? console.log : console.warn)(`${file}: ${note}`);
  }
}
const BOOT_AT = Date.now();
let writerQueued: () => number = () => 0;
if (!BOOT_CHECK) watchLoopLag((line) => (console.warn(line), deployWatch?.record('loop-lag', line.slice(0, 700))), 100, 500, { profile: true, backlog: () => writerQueued(), files: ['coordinator.db', 'state.db', 'events.db'].map((f) => join(DATA_DIR, f)) });
// Programs (git, gh, podman) start on a thread of their own: a start the box holds up must not hold this one (#3241).
startProgramThread();
// systemd restarts a hung server once these pings stop (#1135, deploy/claude-coordinator.service.d/watchdog.conf).
const watchdog = startWatchdog();
// Before any unit starts: whether systemd-run takes MemoryTHP= (src/unit-thp.ts).
await Promise.all([loadAssets(), probeThp()]);
// The chat log's move into events.db (#1169), off the event loop so the watchdog's pings go on; the Store finds it done.
const eventsMove = await moveEventsOffThread(join(DATA_DIR, 'coordinator.db'));
if (eventsMove) console.log(eventsMove);
const store = new Store(join(DATA_DIR, 'coordinator.db'));
// Home's ship notes, read before "ready", move to this Store, and warmHome below is left out.
const homeWarm = !!warmed;
if (warmed) {
  homeBuckets.adopt(warmed.reader, store);
  warmed.reader.db.close();
}
// Task lists a changed public/progress.js outdated (#2806): the handover's, or replayed now, beside the rest of the boot.
const plansRebuilt =
  BOOT_CHECK && !PREVIEW
    ? Promise.resolve([])
    : Promise.resolve(warmed?.plans ?? rebuildPlans(store)).catch((err) => {
        console.error('Rebuilding the task lists failed, so each is rebuilt when first shown:', err);
        return [];
      });
// Waited for before any timer below starts: one that fires during a later await finds consts not made yet. A slow disk holds the boot 10 s at most.
const plansInTime = await Promise.race([plansRebuilt, sleep(10_000, null, { ref: false })]);
// First in line for a core (#1561): on live by default, off in dev copies and tests unless the realtime_priority setting is true.
if (!BOOT_CHECK) startRealtime({ enabled: () => store.getSetting<boolean>('realtime_priority') ?? DATA_DIR === DEFAULT_DATA_DIR });
// Writes on a worker of their own: the first after a checkpoint fsyncs the WAL's header, held up to 14.3 s (#795).
// Before the checkpoint worker, so its autoCheckpoint(false) reaches both connections.
// CITADEL_DB_WRITE_DELAY_MS is for tests (#1239): every write waits that long on the worker, as on a starved box, so a test
// that reads the database itself right after a response, without waiting for the row, goes red every run. At most 1 s.
const writer = writeOffThread(store, { delayMs: config.dbWriteDelayMs });
// Off the event loop: a checkpoint fsyncs, and a stalled disk made one hold every request for seconds (#680).
if (writer) writerQueued = writer.queued;
checkpointOffThread(store);
// Reads the database into memory every 5 s on a worker, so the box can't evict it (#1560); the `db-warmer` setting turns it off.
const dbWarmer = warmDatabase(store);
// A thread's turn-token nonces live in settings, so turns that run through a restart keep theirs; a closed one's are dead.
const auth = new Auth(
  config.password,
  config.sessionSecret,
  {
    get: (id) => {
      const ticket = store.getTicket(id);
      return ticket ? { ...(store.getSetting<Nonces>(`agent-nonce:${id}`) ?? { current: null, previous: null }), closed: ticket.status === 'closed' } : null;
    },
    set: (id, nonces) => store.setSetting(`agent-nonce:${id}`, nonces),
  },
  store,
);
// The first start with per-person logins (or any with no admin) makes the admin, whom COORDINATOR_PASSWORD
// signs in until they set a password, and every scheme from before owners becomes theirs.
if (!store.listUsers().some((u) => u.admin)) {
  const name = config.adminName;
  store.createUser({ name, login: name.toLowerCase().replace(/[^a-z0-9._-]/g, ''), admin: true, server_login: true });
}
store.adoptOwnerless(store.listUsers().find((u) => u.admin)!.id);
// Before anything reads repo_url: a scheme whose repo moved on GitHub follows its checkout's origin (#456).
await safely('follow repo moves', () => followOrigins(store));
const credentials = new Credentials(store, config.sessionSecret);
// Seals machine tokens for their owner's Show (#1355): read here, before SESSION_SECRET leaves the environment below.
const machineTokenKey = sealKey(config.sessionSecret, 'citadel machine tokens v1');
// People's own OpenRouter keys (#717). OPENROUTER_BASE_URL points a dev copy or test at a fake.
const openrouter = new OpenRouter(store, credentials);
// Outside-API spend and its optional per-scheme cap (#839): crossing the cap tells the scheme's Taskmaster chat and pushes; nothing stops.
const outsideSpend = new OutsideSpend(store);
// Passwords and keys people save from a secret card or Settings (#838).
const secrets = new Secrets(store, config.sessionSecret);
// Only the live data dir writes the real key folders: a dev copy registering "mandate" mustn't overwrite the live one's files.
const contraptions = new Contraptions(store, config.sessionSecret, config.contraptionsDir ?? (DATA_DIR === DEFAULT_DATA_DIR ? DEFAULT_CONTRAPTIONS_DIR : join(DATA_DIR, 'contraptions')));
// Contraptions' systemd user services (#266): only the live server touches systemd, never a boot check or preview.
const services = new AppServices(
  serviceOptions(process.env, DATA_DIR === DEFAULT_DATA_DIR, BOOT_CHECK, {
    keysDir: (name) => contraptions.folder(name),
    citadelUrl: () => `http://${LOCAL_HOST.includes(':') ? `[${LOCAL_HOST}]` : LOCAL_HOST}:${boundPort}`,
    logDir: join(DATA_DIR, 'contraption-deploys'),
  }),
);
const githubLink = new GithubLink(store, credentials, config.githubClientId, config.githubClientSecret, undefined, {
  clientId: config.githubApp.clientId,
  clientSecret: config.githubApp.clientSecret,
  slug: config.githubApp.slug,
});
// A boot check or preview runs on a copy of the data: it leaves GitHub alone.
const repoAccess = new RepoAccess(store, githubLink, !BOOT_CHECK);
const runnerTokens = new RunnerTokens(store, githubLink, !BOOT_CHECK);
// People's own Claude plans (#213). A dev copy tags its containers so it never shares the live server's.
const claudeLink = new ClaudeLink(store, credentials, DATA_DIR, config.claudeBin, undefined, DATA_DIR === DEFAULT_DATA_DIR ? 'citadel-claude-' : `citadel-claude-${createHash('sha256').update(DATA_DIR).digest('hex').slice(0, 6)}-`);
// Keep secrets out of the environment that claude and its tools inherit; the reader threads get the sign-in keys in their start data.
const signInKeys = { password: config.password, secret: config.sessionSecret };
delete process.env.COORDINATOR_PASSWORD;
delete process.env.SESSION_SECRET;
delete process.env.GITHUB_CLIENT_SECRET;
delete process.env.GITHUB_APP_CLIENT_SECRET;

/** The PC meter once it is built (below the broadcast's first calls). */
let meterReady: PcMeter | undefined;
const MAX_CLIENT_BACKLOG = 4 * 1024 * 1024;
const clients = new Map<ServerResponse, Session>();
function broadcast(msg: object) {
  const data = `data: ${JSON.stringify(msg)}\n\n`;
  const scope = messageScope(store, msg);
  // The machines list goes to everyone, each person's cut to the machines they manage (#306).
  const machineList = (msg as { type?: string }).type === 'machines' ? withMeter((msg as { machines: ReturnType<MachineRelay['list']> }).machines, meterReady?.views()) : null;
  const problems = new Map<number, Problem[]>();
  const problemsFor = (uid: number) => problems.get(uid) ?? (problems.set(uid, machines.notices?.problems?.of(uid, (msg as { machines: ReturnType<MachineRelay['list']> }).machines) ?? []), problems.get(uid)!);
  for (const [res, who] of clients) {
    // Drop clients that stopped reading rather than buffering for them forever.
    if (res.writableLength > MAX_CLIENT_BACKLOG) {
      clients.delete(res);
      res.destroy();
    } else if (mayReceive(store, who, scope) && (!('payer' in msg) || runner.payerOf(who.uid) === (msg as { payer: number | null }).payer) && (!('to' in msg) || who.uid === (msg as { to: number }).to)) {
      res.write(machineList ? `data: ${JSON.stringify({ ...msg, machines: machinesFor(who, machineList), problems: who.uid === undefined ? [] : problemsFor(who.uid) })}\n\n` : data);
    }
  }
}

const runner = new Runner(
  store,
  broadcast,
  (ticket, token, side) => ({
    COORDINATOR_API: `http://${LOCAL_HOST.includes(':') ? `[${LOCAL_HOST}]` : LOCAL_HOST}:${boundPort}`,
    COORDINATOR_TOKEN: token ?? (side ? auth.sideToken(ticket.id) : auth.turnToken(ticket.id)),
    COORDINATOR_PROJECT: String(ticket.project_id),
  }),
  config.claudeBin,
);
// Turns run in units of their own when this is the systemd service (systemd sets INVOCATION_ID), so a
// restart doesn't stop them; TURN_UNITS=0 or 1 overrides that.
runner.units = config.turnUnits;
// Turns share their place's tool server (#1259) in the service too, not in tests or dev copies; TURN_POOL=0 or 1 overrides that
// (0: every turn runs its own helpers again).
runner.pool = config.turnPool;
// Host turns start in the shared turn supervisor (#1343) wherever they get units; TURN_SUPERVISOR=0 or 1 overrides that
// (0: each turn gets its own wrapper unit again).
runner.supervisor = config.turnSupervisor;
runner.noTurns = PREVIEW;
runner.contraptionKeys = contraptions.dir;
// The line of kill resumes (#1364) holds while the box is starved; nothing else in the runner waits on it.
runner.killStarved = () => pressure.read();
/** Whether the box is short of CPU or memory: a wait (#1890) or an approval card (#1916) then gives back what it holds at once. */
const boxShort = (r: { starved: boolean }) => r.starved || memoryEase.get().level !== 'ok';
// The worker pool sizes itself to the box (#1868), unless a person set a number.
setInterval(
  () =>
    void pressure
      .read()
      .then((r) => {
        const free = memoryEase.free();
        const { level } = memoryEase.get();
        runner.startNow.sweep();
        runner.turnLine.tick(r, stormPeople(memoryStorms.current()), Date.now(), { freeGb: free === null ? null : free / 1024 ** 3, level });
        runner.endCardWaits(boxShort(r));
      })
      .catch((e) => console.error('worker pool:', e)),
  POOL.everyMs,
).unref();
const cutOffs = new CutOffs((id, cut) => store.addWaitRecord(id, 'cut', cut));
runner.onRawEvent = (id, ev) => {
  try {
    cutOffs.observe(id, ev);
  } catch (err) {
    console.error(`[cut-offs] minion ${id}: ${thrown(err).message}`);
  }
};
// Minions' branches served for people to try (src/previews.ts); a preview serves none of its own.
const previews = PREVIEW ? null : new Previews(store, DATA_DIR);
if (previews) {
  previews.onChange = (ticketId) => runner.broadcastTicket(ticketId);
  runner.onClose = (ticketId) => previews.stop(ticketId, true);
  // Builds' previews are of this server's own code, so only its own scheme has them.
  previews.buildScheme = ownScheme;
}
if (BOOT_CHECK) {
  runner.turnLine.clear();
  runner.startNow.clear();
}
// Before anything shows a task list; ones that took longer than the wait above are still taken.
if (plansInTime) runner.turnProgress.adopt(plansInTime);
else void plansRebuilt.then((plans) => runner.turnProgress.adopt(plans)).catch((err) => console.error('Taking the rebuilt task lists failed:', err));
if (!BOOT_CHECK) {
  // Before any recover() below, so a job lost across the restart is recorded too (#1325).
  jobLost.hear = (_dir, detail) => store.addHealthEvent('job-killed', Date.now(), null, detail);
  void runner.warmCards();
  if (!homeWarm) void warmHome(store).catch((err) => console.error("Reading Home's ship notes failed:", err));
  runner.recover();
  runner.releasePaused(); // a crash in the middle of a Resume (#2803)
}
if (runner.units && !BOOT_CHECK) {
  execFile('systemctl', ['--user', 'show', '-p', 'MemoryMax', '--value', 'citadel.slice'], { timeout: COMMAND_MS }, (err, out) => {
    if (err || out.trim() === 'infinity') console.warn('citadel.slice has no MemoryMax, so turns run uncapped: install deploy/citadel.slice (see README).');
  });
}
// Units in deploy/ not installed here, or different (#1216): checked at boot and every 6 h; Citadel's members get one push when a
// unit newly goes missing or different, and one again if it is fixed and then breaks again. Read-only: it installs nothing.
async function checkUnitDrift() {
  const rows = await checkUnits(DEPLOY_DIR);
  const now = problemKeys(rows);
  const seen = new Set(store.getSetting<string[]>('unit_drift_seen') ?? []);
  const fresh = now.filter((k) => !seen.has(k));
  if (fresh.length) {
    const home = ownScheme();
    const bad = rows.filter((r) => fresh.includes(`${r.name}:${r.state}`));
    if (home) await pusher.broadcast(home.id, { title: 'Units not installed on perigee', body: `${bad.map((r) => `${r.name} (${r.state})`).join(', ')}. Install commands: Settings > Units.`.slice(0, 280), tag: 'unit-drift', url: '/c/#/p/' + home.id + '/units' });
    else return; // no scheme to tell yet: ask again next time
  }
  store.setSetting('unit_drift_seen', now);
  if (now.length) console.warn(`${unitSummary(rows)}; Settings > Units has the install commands.`);
}
if (!BOOT_CHECK && !PREVIEW && runner.units) {
  every('unit drift', 6 * 3600_000, checkUnitDrift, 90_000);
}
// The one outbox (src/outbox.ts, ADR 0021): saved "send this later" rows. wake_at (#722) and wake_when_live are its kinds; boot moves the
// old timed-wakes key in, resends what a killed server left mid-send, and sends what came due while it was down.
const outbox = new Outbox(store, runner, { author: APP_NAME, log: (msg) => console.error(msg) });
const timedWakes = new TimedWakes(store, outbox);
registerRunnersBack(store, outbox);
registerKitUi(outbox, (project, text) => {
  const tm = store.getOverlord(project);
  if (tm) runner.send(tm.id, APP_NAME, text, [], runner.isOverlord(tm) ? { everyone: true } : {});
  return !!tm;
}); // a scheme's tests broke on a change to the live UI kit
registerFileWake(store, outbox, DATA_DIR); // wake_when_file: a file lands in the scheme's shared folder
registerCiArmed(() => app, store, outbox); // armed for CI (#715, ADR 0021 step 5)
const jobNews = boxNews(store, outbox); // news of a minion's test-box job (#1425, machines.watchBoxes below): its start, its end with the exit code and last lines
// How a minion's request to a contraption ended (#2459, src/app-requests.ts): one wake per request.
outbox.register({ kind: 'app_request', describe: (r) => `request news: ${String(r.payload.text).slice(0, 120)}`, deliver: (rows, ctx) => rows.map((r) => ctx.send(r, String(r.payload.text))) });
// Jobs that outlive a minion's turn (#1890): citadel-job starts them here, and their end wakes the minion.
const minionJobs = new MinionJobs({
  store,
  cutOff: (job) => store.addWaitRecord(job.ticket, 'cut', jobCutOff(job)),
  tmp: (id) => {
    const t = store.getTicket(id);
    return t && t.status !== 'closed' ? tmpDirFor(runner.tmpRoot(t.project_id), id) : null;
  },
  turn: (id) => runner.jobTurn(id),
  live: (id) => runner.turnStartedAt(id) !== null,
  hold: async (id) => {
    const turn = runner.jobTurn(id);
    if (!('refuse' in turn) && turn.person !== null && runner.turnLine.stalledFor(turn.person)) return 0;
    return runner.turnLine.starved || boxShort(await pressure.read()) ? 0 : runner.turnLine.limits().waitHold * 1000;
  },
  grunts: (id) => gruntAtWork(store.listEvents(id, store.eventIdAt(runner.turnStartedAt(id) ?? Date.now()) - 1)),
  units: () => runner.units,
  wake: (id, text) => void runner.send(id, APP_NAME, text),
  changed: (id) => runner.broadcastTicket(id),
  lastTurnEnd: (id) => store.lastTurnEnd(id),
  cacheMs: CACHE_TTL_MS,
});
runner.jobs = minionJobs;
if (!BOOT_CHECK && !PREVIEW) every('minion jobs', 3_000, () => minionJobs.pump());
// Minions that called wake_when_live hear from "Citadel" once the deploy they wait on is live. Sent
// with runner.send, not relay, so the loop guard neither counts nor holds them.
const waiters = new LiveWaiters(store, import.meta.dirname, BOOT_COMMIT, (ticketId, text, light) => runner.send(ticketId, APP_NAME, text, [], light ? { light } : {}), outbox);
if (!BOOT_CHECK && DATA_DIR === DEFAULT_DATA_DIR) waiters.proven = null; // until liveOn knows whether this boot can still be rolled back
// A reopened minion's held waits go back to waiting (the outbox), and one whose deploy came live meanwhile is found now.
runner.onStop = (ticketId, eventIds) => outbox.stoppedMessages(ticketId, eventIds);
runner.onTurnStart = (ticketId, eventIds) => {
  const held = store.listDeliveries({ to: ticketId, states: ['held'] }).some((r) => r.kind === 'wake_when_live' || r.kind === 'chain');
  outbox.turnStarted(ticketId, eventIds);
  minionJobs.turnStarted(ticketId);
  if (held)
    void outbox
      .poke({ type: 'reopened', ticket: ticketId })
      .then(() => waiters.check())
      .catch((err) => console.error('Checking waiters after a reopen failed:', err));
};
if (!BOOT_CHECK) void outbox.boot();
// The scheme whose code this server runs; looked up before anything asks, and again once a deploy moves the live commit.
const owned = ownSchemeFinder(store, () => waiters.head);
await owned.find();
function ownScheme(): Project | null {
  return owned.get();
}
// The server reads a scheme's GitHub (PRs, merges, fetches) as its owner (#321): a private repo may let no one else in.
const githubOf = (repoDir: string) => schemeGithub(store, githubLink, repoDir, DATA_DIR);
// GitHub reads go through a helper per login that stays up, not a `gh` per read (#1542). A test server keeps `gh`.
if (config.ghHelper) ghHelpers.dir = join(DATA_DIR, 'run', 'gh');
waiters.prs = githubPrs(githubOf, missingCommits(store));
mainSync.as = githubOf;
// A contraption's deploy clones and fetches its repo the same way, as its home scheme's owner (#915).
services.githubAs = (c) => {
  const p = c.home_scheme != null ? store.getProject(c.home_scheme) : undefined;
  return p?.repo_dir ? githubOf(p.repo_dir) : undefined;
};
runner.liveHead = () => waiters.head;
/** Where a log-only judge (#1503, src/judges.ts) notes what it would have done: the retro log of the scheme its act was for, else the home scheme's. */
const judgeNote =
  <A extends unknown[]>(schemeOf: (...a: A) => number | null | undefined) =>
  (line: string, ...a: A) => {
    const id = schemeOf(...a) ?? ownScheme()?.id;
    noteWould(id != null ? projectSharedDir(DATA_DIR, id) : null, line);
  };
// After each deploy, compare health before and after it and wake the minions that shipped a regression (#724). No model.
deployWatch = new DeployWatch({
  store,
  dbPath: join(DATA_DIR, 'coordinator.db'),
  bootAt: BOOT_AT,
  head: () => waiters.head,
  scheme: ownScheme,
  confirmed: (at, names, tickets) => {
    const home = ownScheme();
    if (home) shipHolds.gotWorse(home.id, { at, names, tickets });
  },
  commits: gitCommits(import.meta.dirname),
  wake: judged<[number, string], unknown>(
    'deploy-watch',
    'wake',
    (id, text) => runner.send(id, APP_NAME, text),
    () => {},
    judgeNote((id) => store.getTicket(id)?.project_id),
  ),
  mail: judged<[number, string], unknown>(
    'deploy-watch',
    'mail',
    (id, text) => runner.leaveMail(id, APP_NAME, text),
    () => {},
    judgeNote((id) => store.getTicket(id)?.project_id),
  ),
  note: (id, text) => runner.emit(id, 'note', { text }),
  files: gitFiles(import.meta.dirname),
});
// The kit check (#2830): ticked, and told of each deploy, below.
const kitUi = new KitUiCheck({
  store,
  outbox,
  dir: import.meta.dirname,
  schemes: () => store.listProjects().filter((p) => p.id !== ownScheme()?.id),
  paused: (p) => !!schemePause(store, p.id),
  env: (p) => githubOf(p.repo_dir!),
  ci: ghKitUi,
  log: ghCiLog,
  who: (d) => deployWatch!.suspects({ ...d, due: [], len: 0 }),
  alerted: (id, path, since) => redTold(store, id, path, since),
});
// The last run was stopped by systemd's watchdog: a health event, with the last stall it recorded before (#1135).
const watchdogAt = takeMark(DATA_DIR);
if (watchdogAt) {
  const text = restartDetail(watchdogAt, store.lastHealthEvent('loop-lag', watchdogAt));
  console.warn(text);
  deployWatch.record('watchdog', text);
}
const clientErrors = new ClientErrors();
// Semantic memory (#331): llama-server on this box embeds the chats (deploy/citadel-embed.service).
const EMBED_MODEL = config.embedModel;
const EMBED_URL = config.embedUrl;
const embed = llamaEmbed(EMBED_URL);
const MEMORY_SCHEMES = config.memorySchemes;
// Every scheme is indexed (#488); CITADEL_MEMORY_SCHEMES narrows it to some, for tests or a box that can't keep up.
const memoryScheme = (id: number) => !MEMORY_SCHEMES || MEMORY_SCHEMES.includes(id);
runner.memoryScheme = memoryScheme;
/** Fetch a scheme's origin and fast-forward its main if it can (#208), then look at the waiters again: a merge on GitHub can be what they wait on (#229). */
function catchUp(repoDir: string) {
  void syncMain(repoDir)
    .catch((err) => console.error(`Catching up main in ${repoDir} failed:`, err))
    .then(() => {
      waiters.prs.forget?.();
      return waiters.check();
    })
    .catch((err) => console.error('Checking waiters after a merge failed:', err));
}
/** Pass on each claim whose holder's change is live (#1985). */
const passLiveClaims = () => runner.holdersLive((id, commit) => waiters.isLive(id, commit)).catch((err) => console.error('Passing on the claims of live ships failed:', err));
/** The server now runs `head`: wake its waiters, and dismiss pending-deploy minions it ships. */
function liveOn(head: string | null, booted = false) {
  // Not waited for (#526): its git and gh calls take seconds, and the server answers meanwhile.
  deployWatch?.live(head);
  void (async () => {
    // A restart that settles badly is rolled back: nothing is closed or told "live" before deploy.sh stands by it.
    if (booted && !(await waiters.prove())) return;
    waiters.proven = head;
    await waiters.check(head);
    await longJobs.refresh(); // deployLive asks them, and a server just started has read none
    for (const id of await waiters.pendingLive()) runner.deployLive(id);
    await passLiveClaims();
    // Last, so nothing above waits on it; after waiters.check, which moves the head that says whose code is live.
    if (!BOOT_CHECK && !runner.noTurns) await kitUi.live(head);
    await citadelServer.live(head);
    await releases.pollA();
  })().catch((err) => console.error('Checking waiters after a deploy failed:', err));
}
// A minion waiting on a scheme's folder hears once it is there (#2599, src/folder-asks.ts); set once the app is.
let folderWatch: (() => void) | null = null;
/** What each machine's runner agent said of its CI tools, for the readers' CI page (src/reader-live.ts). */
const machineTools = () => Object.fromEntries(store.listMachines().map(({ id }) => [id, { found: ciLoad.tools.get(id), msvc: machines.runnerMsvc.get(id), install: machines.toolInstalls.view(id) }]));
/** Every change to a machine, told once per 100 ms however many agents dial in at once (src/soon.ts). */
const machinesChanged = soon('the machines list to pages', 100, () => {
  broadcast({ type: 'machines', machines: machines.list() });
  try {
    folderWatch?.();
  } catch (err) {
    console.error('[folder-asks] checking waiting folders failed:', err);
  }
});
const machines = new MachineRelay(store, () => {
  // The readers at once: whoever clicked Install may ask one of them for the CI page next.
  throughFront?.publish({ tools: machineTools() });
  machinesChanged();
});
// Each Windows runner agent's last MSVC word from its stored samples (#2390): the pool's first looks after a restart read the
// stored load too, so without this a Rust build could go to a PC without MSVC before its next sample. Oldest first, the newest wins.
for (const [id, msvc] of msvcWords(store.runnerLoadSince(Date.now() - 15 * 60_000))) machines.runnerMsvc.set(id, msvc);
// Never in a preview or a test server (CITADEL_SERVER_TOOLS=0): a call would start the real Godot editor.
const serverTools = config.serverTools && !PREVIEW ? new ServerToolSessions() : undefined;
machines.tokenKey = machineTokenKey;
const runnerJobs = new RunnerJobs(store, machines);
const runnerSlots = new RunnerSlots(store, runnerTokens, machines);
runnerSlots.log = (line) => console.log(`[runner slots] ${line}`);
/** Take a card out of people's way with a line saying why (a machine job's go, a superseded kit sync); an answered or settled one stays. */
function settleCard(card: { ticket: number; question: string }, by: string, line: string) {
  const e = store.eventsOfKinds(card.ticket, ['question']).find((q) => JSON.parse(q.data).id === card.question);
  const q = e && JSON.parse(e.data);
  if (!e || q.settled) return;
  // A job's go card says on itself what settled it: job hours opening, not only an answer (#3190).
  const settled = { at: Date.now(), by, ...(q.job ? { why: line } : {}) };
  store.setEventData(e.id, { ...q, settled });
  runner.emit(card.ticket, 'question_result', { id: q.id, settled });
  runner.emit(card.ticket, 'note', { text: line });
  runner.broadcastTicket(card.ticket);
}
// Jobs on a person's own machine (#857): the queue of record, its go cards in the asking minion's chat (a
// contraption's in its home scheme's Taskmaster chat), and results in the scheme's shared folder or the app's DATA_DIR.
// Whether a scheme uses each machine for CI: its runner agent fetches and updates the runner copy only then.
const sendPool = () =>
  machines.sendPool((id) => {
    const m = store.getMachine(id);
    // In one read scope: its roles are read once, not once per scheme.
    return !!m && readScope(store.db, () => store.listProjects().some((p) => lendsCi(store, m, p)));
  });
if (!BOOT_CHECK) {
  sendPool();
  every('runner pool flag', 30_000, sendPool);
}
machines.agentUrl = MACHINES_URL?.origin ?? null;
machines.runnerFiles = (os) => RUNNER_MANIFESTS[os];
machines.agentFiles = () => AGENT_MANIFEST;
runnerFilesChanged = () => (machines.pushRunnerFiles(), machines.pushAgentFiles());
// Where citadel-heavy sends a job whose files come back, or in a scheme with no CI (H2, src/heavy-builds.ts): a machine's Builds role, else perigee's line.
const buildsRole = (id: number) => store.machineRoles(id).find((r) => r.role === 'builds');
const ciRole = (id: number) => store.machineRoles(id).some((r) => r.role === 'ci' && r.on);
const buildPlacer = new BuildPlacer({
  machines: () =>
    store
      .listMachines()
      .filter((m) => m.owner_id !== null && !machineOff({ removing: machineCopies.removing(m.id), links: { agent: machines.isOnline(m.id) } }, 'build'))
      .map((m) => ({ id: m.id, name: m.name, priority: m.priority ?? null })),
  builds: (id, projectId) => {
    const m = store.getMachine(id);
    const p = store.getProject(projectId);
    const role = buildsRole(id);
    return !!(m && p && role?.on && lendsRole(store, m, 'builds', p) && buildsReady(role.setup, shippedImages()));
  },
  // Less the builds already queued there, so a second one doesn't line up behind a waiting one while perigee or another PC could take it.
  free: (id) => {
    const room = schedGate.free(id, 'build');
    const queued = store.machineJobs({ machine: id, states: ['queued'] }, 200).filter((j) => j.go === 'builds');
    return room && { ...room, free: Math.max(0, room.free - queued.reduce((n, j) => n + buildThreads(j), 0)) };
  },
  warm: (projectId, kind) => store.machineJobs({ project: projectId, kindName: kind, states: ['done'] }, 1)[0]?.machine_id ?? null,
});
// The one job scheduler, placing (Plot 13 S3): every machine books its CI jobs, builds, GPU jobs and screen sessions here first.
const schedGate = new SchedGate({
  places: () => schedPlaces(),
  // Open jobs asked in the last 3 days: a GPU job runs up to 48 h, and a turn's screen session never a day.
  open: () => store.schedJobs({ since: Date.now() - 3 * 86_400_000, open: true }, 5000),
  screen: (row) => schedScreen(row),
  book: (rows) => store.bookJobs(rows),
  // citadel-heavy's slots held by file lock (its fallback, priority jobs, callers with no minion's token) are builds on perigee too (Plot 13 S5).
  // A PC's Windows test runs take its room, but not its builds' limit or its one GPU job's place (`beside`).
  extra: (place) =>
    place === 'perigee'
      ? heavySnapshot
          .get()
          .holders.filter((h) => (h.slot ?? 0) <= PERIGEE.slotBase)
          .map(() => ({ kind: 'build' as const, size: PERIGEE.buildThreads }))
      : heavyPlacer.on(Number(place.slice(1))).flatMap((r) => (r.startedAt === null ? [] : [{ kind: 'gpu' as const, size: HEAVY.windows, beside: true, seen: Date.now() - r.startedAt >= SCHED.unseenMs }])),
  now: Date.now,
});
// Perigee joins the scheduler (Plot 13 S5, src/heavy-book.ts): its room measured live, the server's share set aside, and
// citadel-heavy's jobs booked there while the sched-perigee switch is on.
const perigeeMeter = new PerigeeMeter();
if (!BOOT_CHECK && !PREVIEW) every('perigee meter', PERIGEE.sampleMs, () => perigeeMeter.tick(), 0);
const perigeeOn = () => store.getSetting<boolean>(PERIGEE_SWITCH) === true;
const heavyBook = new HeavyBook({
  on: perigeeOn,
  gate: schedGate,
  book: (rows) => store.bookJobs(rows),
  open: () => store.schedJobs({ since: Date.now() - 3 * 86_400_000, kind: 'build', open: true }, 5000),
  size: () => perigeeBuildThreads(hostCores(), perigeeMeter.room().reserve),
  hold: () => {
    // Right after a start, perigee's held slots (jobs that ran on file locks while it was down) aren't read yet.
    if (!heavySnapshot.read) return "Citadel is reading perigee's heavy slots after a restart";
    const { level, why } = memoryEase.get();
    return level === 'ok' ? null : `Citadel is easing off memory (${level}${why ? `: ${why}` : ''})`;
  },
  now: Date.now,
});
// The switch file tells citadel-heavy to ask here; while the switch is off, or the server is down, it goes stale and citadel-heavy keeps its file locks.
if (!BOOT_CHECK && !PREVIEW)
  every(
    'perigee switch',
    PERIGEE.markMs,
    async () => {
      heavyBook.sweep();
      const dir = join(DATA_DIR, 'projects', '.heavy');
      await (perigeeOn() ? mkdir(dir, { recursive: true }).then(() => writeFile(join(dir, SWITCH_FILE), 'on\n')) : rm(join(dir, SWITCH_FILE), { force: true })).catch(() => {});
    },
    5_000,
  );
// Turns on a machine (Plot 13 S4; Cara 2026-11-29: "there shouldnt be two systems") start there only once they fit beside its CI, builds and the rest.
runner.turnLine.sched = {
  room: (machine, t) => {
    const ticket = store.getTicket(t.ticket);
    return schedGate.ask([{ kind: 'turn', key: t.key, machine, scheme: ticket?.project_id ?? null, person: t.person, size: SCHED.sizes.turn, since: t.since, needs: ticket ? turnNeeds(ticket, t.person) : {} }]).get(t.key) ?? null;
  },
  release: (key) => schedGate.release('turn', key),
};
/** A minion's machine needs as the scheduler asks them: commands, paths, and whether its Windows tools are served now. */
function turnNeeds(t: Ticket, person: number | null): NonNullable<Ask['needs']> {
  const all = machineNeeds.of(t) ?? [];
  return {
    cmds: all.filter((n) => needKind(n) === 'cmd'),
    paths: all.filter((n) => needKind(n) === 'path'),
    ...(all.includes('windows') ? { windowsTools: windowsTools(t.project_id, person) || null } : {}),
  };
}
/** Whether a CI job's books row draws on its machine's screen: a desktop or perf job, from its labels. */
function schedScreen(row: { key: string; project_id: number | null }): boolean {
  const p = row.project_id === null ? null : store.getProject(row.project_id);
  const labels = p && store.poolLabels(row.key);
  return !!(p && labels && needsOf(JSON.parse(labels) as string[], p.name).session);
}
const jobs = new MachineJobs({
  store,
  broadcast,
  // A build's own holds first (its owner's pause or busy spell, no fresh reading), then the scheduler's booking.
  room: (id, job) => !(job.key.startsWith('build:') && buildHeld(buildPc(id, job.size))) && schedGate.machineJob(id, job, store.getMachineJob(Number(job.key.slice(job.key.indexOf(':') + 1)))),
  buildDone: (id, machine) => {
    // A booked build that never started (stopped while starting): its lease frees now (a GPU job's frees as its row ends).
    schedGate.release('build', String(id));
    // After the step that ended it, never inside it: a pump may end a build itself.
    setImmediate(() => {
      jobs.pump(machine);
      runner.turnLine.pump();
    });
  },
  buildsMay: (job) => buildPlacer.buildsMay(job.machine_id, job.project_id),
  // Its owner's lending hours, battery and metered connection (F4) hold new GPU jobs; their own "Run now" passes the hours.
  held: (id, runNow) => ownerBusy.held(id, runNow),
  send: (id, msg) => machines.sendJob(id, msg),
  online: (id) => machines.isOnline(id),
  removing: (id) => machineCopies.removing(id),
  postCard: (job, card) => {
    const ticket = job.ticket_id !== null ? store.getTicket(job.ticket_id) : store.getCoordinator(job.project_id);
    return ticket ? { ticket: ticket.id, question: postCard(app, ticket, { ...card, job: job.id }).id } : null;
  },
  settleCard: (card, by, line) => settleCard(card, by, line),
  wake: (id, text, light) => runner.send(id, APP_NAME, text, [], light ? { light } : {}),
  note: (id, text) => {
    runner.emit(id, 'note', { text });
    runner.broadcastTicket(id);
  },
  // The view rides along so the card draws at once, sized as it will stay; machine_job events keep it live after.
  placed: (job, stage, view) => {
    runner.emit(job.ticket_id!, 'job', { job: job.id, stage, view });
    runner.broadcastTicket(job.ticket_id!);
  },
  resultsDir: (job) => jobResultsDir(job),
});
/** A job's results: the scheme's shared folder's jobs/<id>/ for a minion's, the app's DATA_DIR/jobs/<id>/ for a contraption's. */
function jobResultsDir(job: MachineJob): string | null {
  if (job.contraption_id === null) return join(projectSharedDir(DATA_DIR, job.project_id), 'jobs', String(job.id));
  const c = store.listContraptions().find((r) => r.id === job.contraption_id);
  return c ? join(services.dataDir(c), 'jobs', String(job.id)) : null;
}
machines.jobHooks = { info: (m, known, since, builds) => jobs.reconcile(m, known, since, builds), offline: (id) => jobs.offline(id) };
// A minion whose test-box job waits for the screen can end its turn: Citadel follows the job and messages its chat through the outbox (#1425).
if (!BOOT_CHECK) machines.watchBoxes(jobNews);
if (!BOOT_CHECK && !PREVIEW) jobs.start();
const ciStore = new CiStore(store, DATA_DIR);
const ciNumbers = new CiNumbers(store);
const workFlow = new WorkFlow(store, { dir: join(DATA_DIR, 'work-flow'), read: readApart, db: store.path });
const codeCounts = new CodeCounts(store, { dir: join(DATA_DIR, 'code-counts'), count: countApart });
// One scheme's git a tick, each once a day, after the boot's rush (#1988).
if (!BOOT_CHECK && !PREVIEW) every('code counts', 5 * 60_000, () => codeCounts.tick(), 10 * 60_000);
if (serverTools) runner.serverTools = (projectId, kind) => serverToolsFor(projectId, kind);
// A machine whose Windows screen role is lent comes too, for the pooled mcp__windows__ tools (Build 7 M5), but only with its Tools role lent as well:
// the pooled tools run its folders and tasks, and list_machines reads the same Tools lend (#2427).
// A machine named like a tool the server runs (src/server-tools.ts) is left out: perigee-godot's old row (#2179).
// One with no folder yet whose agent can add one counts for the screen too: its first ask sends its owner the clone card (#2599).
runner.machines = (project, askers) => {
  const adds = machines.addsFolders();
  return [...machines.online(), ...adds.filter((m) => !m.servers.length)].flatMap((m) => {
    if (SERVER_TOOLS.some((t) => t.name === m.name) || !ownerBusy.lendsNow(m, askers)) return [];
    const tools = lendsRole(store, m, 'tools', project, askers);
    const screen = tools && (m.servers.includes('ws') || adds.some((a) => a.id === m.id)) && lendsRole(store, m, 'screen', project, askers);
    return tools && (m.servers.length || screen) ? [{ ...m, servers: m.servers, ...(screen ? { screen: true as const } : {}) }] : [];
  });
};
// Turns on connected machines (Build 7, src/machine-turn.ts) and the machines as places for them (src/machine-pools.ts).
const serverClaude = () => new Promise<string | null>((done) => execFile(config.claudeBin, ['--version'], { timeout: 30_000 }, (err, out) => done(err ? null : out.trim().split('\n')[0])));
// What each minion needs of the place its turn runs (specs/machine-needs.md, N1): its scheme's (found in its repo, as
// mise for a mise.toml since #2456, plus its set list) and its own. Each scheme is read at boot, off the thread, so its
// first placement needn't wait for it.
const repoNeeds = new RepoNeedsCache((id) => store.getProject(id)?.repo_dir ?? null, { changed: () => runner.turnLine.pump() });
for (const p of store.listProjects()) repoNeeds.get(p.id);
const machineNeeds = new MachineNeeds({ store, repo: repoNeeds, now: Date.now });
// Perigee answers the same list, in a host turn's env and in each person's Claude container.
const perigeeNeeds = new PerigeeNeeds({ env: () => hostTurnEnv(), changed: () => runner.turnLine.pump() });
if (!BOOT_CHECK) every('perigee needs', 60_000, () => perigeeNeeds.refresh(machineNeeds.askedOf(() => true)), 5000);
// A start check's miss on a machine, kept until its agent answers again (the newer answer wins).
const machineMissed = new Map<number, Has>();
const machineHas = (id: number) => newer(workerInfo(id)?.has, machineMissed.get(id));
// Its scheme's Windows tools (src/machine-pick.ts) can serve this person's minion now: a screen lent with tools.
const windowsTools = (projectId: number, person: number | null) => {
  const p = store.getProject(projectId);
  return !!p && runner.machines(p, person === null ? [] : [person]).some((m) => m.screen);
};
// Each machine is asked the needs of the schemes it lends turns to.
machineAsks.needs = (id) => {
  const m = store.getMachine(id);
  return m
    ? machineNeeds.askedOf((pid) => {
        const p = store.getProject(pid);
        return !!p && lendsRole(store, m, 'turns', p, [m.owner_id ?? -1]);
      })
    : [];
};
runner.needs = {
  of: (t) => machineNeeds.of(t),
  atPerigee: (t) => machineNeeds.atPerigee(t),
  own: (id) => ownNeeds(store, id),
  home: (person) => {
    const box = claudeLink.box(person);
    return { box, has: perigeeNeeds.has(box) };
  },
  has: machineHas,
  windows: windowsTools,
  missed: (at, missing) => {
    if ('box' in at) return perigeeNeeds.missed(at.box, missing);
    const now = Date.now();
    machineMissed.set(at.machine, { ...machineMissed.get(at.machine), ...Object.fromEntries(missing.map((n) => [n, { ok: false, at: now }])) });
    runner.turnLine.pump();
  },
  changed: () => {
    machineNeeds.changed();
    runner.turnLine.pump();
  },
};
const workers = new WorkerJoin({
  store,
  hereMs: config.workerHereMs,
  // Its row names the schemes whose turns skip it for want of mise (#2456).
  noMise: (m) => store.listProjects().flatMap((p) => (repoNeeds.get(p.id)?.mise && lendsRole(store, m, 'turns', p, [m.owner_id ?? -1]) ? [p.name] : [])),
  lends: (m) => machines.lendsWorker(m),
  info: workerInfo,
  ships: (id) => machines.shipsAtWorker(id),
  claude: serverClaude,
  changed: machinesChanged,
  accountsThere: (person, slots) => claudeLink.accountsThere(person, slots),
  expiredAt: (id) => runner.pools?.expiredAt(id) ?? [],
  now: Date.now,
});
machineStarts.failed = (id, step) => workers.startFailed(id, step);
machineStarts.moved = (dir) => runner.broadcastTicket(Number.parseInt(basename(dir), 10)); // turns/<minion>-<time>
machines.workers = workers;
if (!BOOT_CHECK)
  every('worker rows', 1000, () => {
    runner.pools?.sweepExpired();
    runner.pools?.markDead();
    workers.tick();
  });
/** The scheme whose repo and GitHub login the proof job runs with. */
const proofProject = () => store.listProjects().find((p) => repoSlug(p.repo_url)?.toLowerCase() === PROOF_REPO && p.repo_dir);
// A role's Set up and self-test (Build 7 M4).
machines.roleSetups = new RoleSetups({
  store,
  online: (id) => machines.isOnline(id),
  send: (id, msg) => machines.sendSetup(id, msg),
  check: (id) => machines.check(id),
  workers,
  lendsWorker: (m) => machines.lendsWorker(m),
  ships: (id) => machines.shipsAtWorker(id),
  updating: (id) => lending(id),
  // CI runners (#2064): the runner agents on the row, a list job through one, and GitHub's runners of each lent scheme.
  ci: {
    agents: (id) =>
      (['windows', 'linux'] as const).flatMap((os) => {
        const host = machines.runnerHost(id, os);
        return host ? [{ os, host }] : [];
      }),
    list: (id, os) => machines.runnerJob(id, { op: 'list' }, os),
    lent: (m) => store.listProjects().filter((p) => repoSlug(p.repo_url) && lendsCi(store, m, p)),
    listed: (project) => runnerTokens.listed(project),
    noCi: async (p) => !!p.repo_dir && (await gitOut(['ls-tree', '--name-only', 'HEAD', '.github/workflows/'], p.repo_dir)) === '',
    // F9: the proof job runs from Citadel's own repo, so the login is that scheme's.
    proofScheme: () => proofProject()?.id,
    proof: (id, os) => {
      const own = proofProject();
      if (!own) return Promise.resolve({ ok: false, seconds: 0, why: `No scheme has ${PROOF_REPO} as its repo here` });
      return proveMachine({ gh: ghApi(githubOf(own.repo_dir!)), now: Date.now, sleep: (ms) => sleep(ms).then(() => {}) }, id, os);
    },
  },
  shotDir: join(DATA_DIR, 'role-shots'),
  changed: machinesChanged,
  now: Date.now,
});
if (!BOOT_CHECK) every('role setups', 5000, () => machines.roleSetups?.tick());
// A worker's link is its own sync: that computer's agent, if it has one, is another program.
machineLink.online = (id) => workers.here(id);
machineLink.poke = (id) => machines.pokeWorker(id);
runner.pools = new MachinePools({
  store,
  needs: (t) => machineNeeds.of(t),
  sealed: (id, ticket, person) => runner.sealedAt(id, ticket, person),
  has: machineHas,
  windows: windowsTools,
  online: (id) => workers.here(id),
  lends: (m) => machines.lendsWorker(m),
  info: workerInfo,
  ships: (id) => machines.shipsAtWorker(id),
  hold: (id) => workers.hold(id),
  renews: (id) => workers.renews(id),
  github: (id) => workers.github(id),
  accountsThere: (person, slots) => claudeLink.accountsThere(person, slots),
  worksHere: (person) => claudeLink.worksHere(person),
  barred: (person) => claudeLink.barred(person),
  takes: (m, id, person) => (runner.machineHost.mark(id) === 0 ? { why: 'it is set to run at perigee' } : runner.machineHost.takes(m, id, 'switch', person)),
  died: (m, n, works) => m.owner_id !== null && void claudeLink.expireOn(m.owner_id, n, m, { elsewhere: works }),
  unexpired: (m, n) => m.owner_id !== null && claudeLink.notices?.clear({ uid: m.owner_id, n, machine: m }),
  claude: serverClaude,
  changed: () => runner.turnLine.pump(),
  now: Date.now,
});
// An expired sign-in here holds no message that a computer of its person's can take (#3073).
runner.refuseTurn = (ticket, author, from, asker) => turnRefusal(store, ticket, author, (uid) => (runner.pools?.notHere(ticket.id, uid) ? 'linked' : claudeLink.linked(uid)), from, asker);
runner.placeFor = (person, warm, taskmaster, only, launch) => turnPlace(store, claudeLink, person, warm, taskmaster, only, launch);
runner.accountFor = (person, warm) => claudeLink.accountFor(person, warm);
runner.planUsage.claudeCeiling = (person, warm) => claudeLink.ceilingWait(person, warm);
runner.onAuthFailure = (person, account = 1, { since, ticket, machine }) => {
  const project = store.getTicket(ticket)?.project_id;
  const { pools } = runner;
  const elsewhere = () => !!pools?.notHere(ticket, person, true);
  if (!machine) return claudeLink.expire(person, account, { since, project, elsewhere });
  const tell = pools?.expire(machine.id, account, since);
  return claudeLink.expireOn(person, account, machine, { project, tell, elsewhere: elsewhere() });
};
claudeLink.onUnlinked = (uid, n) => runner.pools?.unlinked(uid, n);
// Several Claude accounts per person (#779): which one turns run on, and moving on from one at its limit.
runner.claudeAccounts = (person) => claudeLink.accountList(person);
runner.onLimit = (person, account, until) => claudeLink.limitedView(person, account, until);
claudeLink.apiRunning = (uid) => runner.onApiKey(uid);
runner.api = { keyOf: (person) => claudeLink.apiKey(person), spent: (person) => claudeLink.apiSpendMark(person) };
claudeLink.turnOn = (configDir) => runner.turnIn(configDir);
runner.onCleared = (person, account) => claudeLink.cleared(person, account);
runner.onRan = (person, key, account) => claudeLink.ran(person, key, account);
// What machines hold of each minion, and turns whose machine has been away too long (Build 7 T6, src/machine-away.ts).
const machineCopies = new MachineCopies({ store, note: (id, text) => runner.emit(id, 'note', { text }), tight: (id) => workers.tight(id), now: Date.now });
wireCopies(machineCopies, runner.runsOn);
if (!BOOT_CHECK && !PREVIEW) every('machine away', 5_000, () => awayTick());
const codexLink = new CodexLink(claudeLink);
// Who is signed in to Codex, looked at off the thread as the server starts, so a first turn's codexWhy has its answer.
for (const u of store.listUsers()) void codexLink.refresh(u.id);
// Codex turns (#337) run only in a person's own container, once they've signed in to Codex there (the server login's: #341).
const codexReady = (uid: number) => {
  const state = codexLink.status(uid).state;
  return state === 'linked' ? null : state === 'no container' ? 'Codex runs in your own Claude container, so link your Claude in Settings first' : 'you are not signed in to Codex (Settings → Your account)';
};
runner.codexReady = codexReady;
// The server login's owner signs in to Codex in a container of its own, and its Codex turns run there (#341).
runner.codexPlaceFor = (uid) => claudeLink.codexPlace(uid);
// Its host turns' Codex reviews run in that container too (#398), so a host turn starts it if it isn't running.
runner.wakeCodex = (uid) => void claudeLink.wakeCodex(uid).catch((err) => console.error(`Starting the Codex container for a review failed: ${err.message}`));
// Gemini turns (#2583, ADR 0049): as Codex's, in the person's own container once they've signed in to Antigravity there.
const geminiLink = new GeminiLink(claudeLink, { get: (k) => store.getSetting(k), set: (k, v) => (v === null ? store.deleteSetting(k) : store.setSetting(k, v)) });
for (const u of store.listUsers()) void geminiLink.refresh(u.id); // only people signed in: a server with none never runs podman
runner.geminiReady = (uid) => {
  const state = geminiLink.status(uid).state;
  return state === 'linked' ? null : state === 'no container' ? 'Gemini runs in your own Claude container, so link your Claude in Settings first' : 'you are not signed in to Gemini (Settings → Your account)';
};
runner.geminiSignedOut = (uid) => geminiLink.signedOut(uid);
runner.planUsage.readGemini = (uid) => geminiLink.readUsage(uid);
// Contraptions' turns (the turn API): on the same Claude a person's minion turns use, never anyone else's.
const contraptionTurns = new ContraptionTurns(store, contraptions, claudeLink, { dataDir: DATA_DIR, claudeBin: config.claudeBin });
contraptionTurns.noTurns = PREVIEW;
contraptionTurns.codexWhy = (uid) => runner.planUsage.altStartWhy('codex', uid);
contraptionTurns.onCodexUsage = (uid, limits) => runner.updateCodexUsage(limits, uid);
contraptionTurns.geminiWhy = (uid) => runner.planUsage.altStartWhy('gemini', uid);
contraptionTurns.onGeminiUsage = (uid, usage) => runner.planUsage.updateGeminiUsage(null, uid, usage);
contraptionTurns.onUsage = (info, payer, person, account) => runner.recordUsage(info, payer, person, account);
services.drain = (row) => contraptionTurns.drain(row.id);
// A contraption turn gets its person's own machines that are online (#306), never a shared one.
contraptionTurns.machines = (person) => machines.online().filter((m) => m.owner_id !== null && m.servers.includes('mcp') && ownerAsked(store, m.owner_id, [person], null));
contraptionTurns.apiUrl = () => `http://${LOCAL_HOST.includes(':') ? `[${LOCAL_HOST}]` : LOCAL_HOST}:${boundPort}`;
const ultrareviews = new UltraReviews({
  claudeBin: config.claudeBin,
  place: (uid) => claudeLink.place(uid),
  scratch: (uid) => claudeLink.turnsDir(uid),
  emit: (ticketId, kind, data) => runner.emit(ticketId, kind, data),
  getSetting: <T>(k: string) => store.getSetting<T>(k) as T | undefined,
  setSetting: (k, v) => store.setSetting(k, v),
  hostEnv: turnEnv(process.env),
  jobsDir: join(DATA_DIR, 'run', 'ultrareviews'),
  units: () => runner.units,
  // Draft PRs for ultra reviews (#1399) go out only as the person who asked, never the box's login or anyone else's.
  github: (uid) => {
    const person = store.getUser(uid);
    const t = person ? githubLink.token(person) : null;
    return t ? { token: t.secret, login: t.login } : null;
  },
});
// A boot check's or preview's copy names the live reviews' folders: only the live server may clear them.
if (!BOOT_CHECK) ultrareviews.recover();
// Side questions (#932): forks of minions' sessions on the asker's login; a restart ends them and deletes the forks.
const sideAsks = new SideAsks(store, runner, broadcast as (msg: unknown) => void);
if (!BOOT_CHECK) sideAsks.recover();
// Who is in which chat (#695): in memory, swept for late heartbeats and old writes.
const presence = new Presence({ projectOf: (id) => store.getTicket(id)?.project_id, broadcast });
every('presence sweep', 15_000, () => presence.sweep());
// The usage ledger (#1306) writes its counts once a minute, and prunes once a day; a stop writes what is left.
if (!BOOT_CHECK && !PREVIEW) {
  every('usage ledger flush', 60_000, () => store.usage.flush());
  every('usage ledger prune', 24 * 3600_000, () => store.usage.prune());
}
claudeLink.busy = (container) => runner.inContainer(container) + contraptionTurns.inContainer(container) + minionJobs.inContainer(container) + ultrareviews.inContainer(container) + sideAsks.inContainer(container) + describesIn(container);
// Landings run in units of their own when turns do (src/land.ts); only ones that fell back to the server's child count here.
const landings = new Landings(DATA_DIR, () => runner.units);
runner.onMessage = (id) => landings.talked(id);
// Long heavy jobs (#1363): `citadel-heavy --long` queues them in the heavy folder; this starts each on its scheme's CI in
// the night: from 2am until the job hours (of the PC whose runners serve that repo, from their load samples) end.
const longJobPc = new Map<string, number>();
const longJobs = new LongJobs({
  dir: join(DATA_DIR, 'projects', '.heavy'),
  scheme: (id) => {
    const t = store.getTicket(id);
    const p = t && store.getProject(t.project_id);
    return p ? { projectId: p.id, slug: repoSlug(p.repo_url), closed: t.status === 'closed' } : null;
  },
  hours: (slug) => {
    const lower = slug.toLowerCase();
    const sample = store
      .runnerLoadSince(Date.now() - 10 * 60_000)
      .reverse()
      .find((r) => {
        try {
          return (JSON.parse(r.data).runners ?? []).some((x: { repo?: string }) => x.repo?.toLowerCase() === lower);
        } catch {
          return false;
        }
      });
    // Remembered, so a PC that went quiet or off overnight keeps its own hours rather than the defaults.
    if (sample) longJobPc.set(lower, sample.machine_id);
    const m = longJobPc.has(lower) ? store.getMachine(longJobPc.get(lower)!) : null;
    return m ? storedSettings(m) : DEFAULT_SETTINGS;
  },
  gh: (projectId, args) => {
    ghTally.add(args.find((a) => !a.startsWith('-')) ?? '', 0); // its polls are plain reads: each one counts (#1722)
    const p = store.getProject(projectId);
    const env = { ...process.env, ...(p?.repo_dir ? githubOf(p.repo_dir) : {}) };
    return new Promise((done, fail) =>
      execFile('gh', ['api', ...args], { env, timeout: 120_000, maxBuffer: 256 << 20 }, (err, out, errOut) =>
        err
          ? fail(
              new Error(
                String(errOut || err.message)
                  .trim()
                  .split('\n')
                  .pop(),
              ),
            )
          : done(String(out)),
      ),
    );
  },
  moving: async (projectId, slug, run) => {
    const p = store.getProject(projectId);
    return !!p && ciHealth.lost.moving(p, slug, run);
  },
  wake: (id, text, light) => runner.send(id, APP_NAME, text, [], light ? { light } : {}),
  note: (id, text) => {
    runner.emit(id, 'note', { text });
    runner.broadcastTicket(id);
  },
});
// The pump's and CI's lookups read this, not the folder (#1980).
runner.followed = () => ({ longs: longJobs.list(), watches: machines.boxWatches() });
if (!BOOT_CHECK) every('long jobs folder', 3_000, () => longJobs.refresh());
if (!BOOT_CHECK && !PREVIEW) every('long heavy jobs', 60_000, () => longJobs.pump(), 30_000);
// Contraption turns and app deploys run as the server's children: a restart waits for them. Ultra reviews
// run in units of their own as landings do; only ones that fell back to a child count.
// Kit files sync themselves (#1100): a change to the scheme-setup templates schemes copy is merged into each scheme
// that is behind, checked there, and shipped on the standing go (#2833), pushed as whoever gave it.
const kitSyncJobs = new HostJobs(() => runner.units);
const kitSync = new KitSync({
  kitDir: import.meta.dirname,
  projectsDir: join(DATA_DIR, 'projects'),
  runDir: join(DATA_DIR, 'run', 'kit-sync'),
  jobs: kitSyncJobs,
  load: () => store.getSetting<KitSyncState>('kit-sync') ?? undefined,
  save: (state) => store.setSetting('kit-sync', state),
  projects: () => kitSyncSchemes(store),
  home: () => ownScheme()?.id ?? null,
  chat: async (id) => {
    const project = store.getProject(id);
    return project ? (store.getCoordinator(id) ?? (await ensureCoordinatorFor(app, project, null))).id : null;
  },
  go: () => standingGo(store.listUsers(), githubLink),
  // Pushes and gh calls go out as the person who said go, with their own GitHub link (as a minion's land does, #911).
  env: (person) => ({
    ...turnEnv(process.env),
    CITADEL_HEAVY_DIR: join(DATA_DIR, 'projects', '.heavy'),
    CITADEL_HEAVY_WHO: 'kit sync',
    ...(person === null ? {} : runner.githubFor?.(person, join(DATA_DIR, 'people', String(person)))?.env),
  }),
  canPush: async (repoDir, env) => {
    const origin = await new Promise<string>((done) => execFile('git', ['remote', 'get-url', 'origin'], { cwd: repoDir, timeout: 15_000 }, (_e, out) => done(String(out ?? '').trim())));
    const slug = githubRepo(origin);
    // An origin that isn't GitHub's can't be asked: land.sh's push decides.
    if (!slug) return !!origin;
    // GitHub down or slow isn't a no (#2538): only its own answer, a 401, 403 or 404, says this login can't push; land.sh's push decides the rest.
    return new Promise((done) => execFile('gh', ['api', `repos/${slug}`, '--jq', '.permissions.push'], { env: { ...process.env, ...env }, timeout: 30_000 }, (err, out, errOut) => done(err ? !/HTTP 40[134]\b/.test(String(errOut)) || /rate limit/i.test(String(errOut)) : String(out).trim() === 'true')));
  },
  postCard: (ticket, card) => postCard(app, store.getTicket(ticket)!, card).id,
  settle: (card, line) => settleCard(card, APP_NAME, line),
  note: (ticket, text) => {
    runner.emit(ticket, 'note', { text });
    runner.broadcastTicket(ticket);
  },
  mail: (ticket, text) => runner.leaveMail(ticket, APP_NAME, text),
  ask: (ticket, text) => {
    const tm = store.getTicket(ticket);
    if (tm) runner.send(tm.id, APP_NAME, text, [], runner.isOverlord(tm) ? { everyone: true } : {});
  },
  ci: ghCi,
  held: (repo, run) => app.pool?.holds(repo, run) ?? false,
  ciLog: ghCiLog,
});
if (!BOOT_CHECK && !PREVIEW) {
  // The templates are looked at every 10 minutes (a kit-only deploy may not restart the server), and a running round every 20 s.
  let lastLook = 0;
  every('kit sync', 20_000, async () => {
    if (!kitSync.active() && Date.now() - lastLook < 10 * 60_000) return;
    // A running round goes on; only the idle template look waits while the box is starved (#1301).
    if (!kitSync.active() && !(await pressure.gate('kit-sync template look'))) return;
    lastLook = Date.now();
    await kitSync.poll();
  });
}
// A deploy that changed the live UI kit (public/ui/) runs the CI of each scheme whose tests load it (#2830).
if (!BOOT_CHECK && !runner.noTurns) every('kit check', 30_000, () => kitUi.tick());
runner.hostJobs = () => landings.running() + contraptionTurns.running() + services.jobs() + ultrareviews.running() + sideAsks.running() + kitSyncJobs.running() + hostToolInstalls();
// Whose turn a message starts: a person by name, or for a relay the person of the turn that sent it.
runner.personOf = messagePerson(store);
runner.mediaFor = (person) => openrouter.connected(person);
runner.githubFor = (person, dir, later) => githubLink.forTurn(person ? (store.getUser(person) ?? null) : null, dir, later);
runner.secretsFor = (project, person) => secrets.forTurn(project, person);

// ---------- push notifications ----------

const pusher = new Pusher(store, loadVapidKeys(DATA_DIR));
// Push services may contact the sender at this address; set from the first subscribe if not given.
pusher.subject = config.pushSubject ?? store.getSetting<string>('push_subject') ?? pusher.subject;
// A desktop app's ping (#1186) goes to its person's open pages; the page whose device it names shows it.
pusher.local = (sub, msg) => {
  const data = `data: ${JSON.stringify({ type: 'notify', endpoint: sub.endpoint, msg })}\n\n`;
  for (const [res, who] of clients) if (who.name === sub.name && res.writableLength <= MAX_CLIENT_BACKLOG) res.write(data);
};

/** Ping everyone subscribed to the ticket's project (but `except`) if the trigger warrants it. */
function notify(ticketId: number, trigger: PushTrigger, except: string | null = null) {
  // A boot check's turns and a preview's copy are nobody's news.
  if (BOOT_CHECK) return;
  const ticket = store.getTicket(ticketId);
  if (ticket) pusher.notify(ticket, trigger, except).catch((err) => console.error(`Push for ticket ${ticketId} failed:`, err));
}

outsideSpend.onCap = (projectId, total, cap) => {
  const coordinator = store.getOverlord(projectId);
  if (!coordinator) return;
  const text = `Spend on outside APIs is $${total.toFixed(2)} this month, past the scheme's $${cap.toFixed(2)} cap. Nothing has stopped; raise the cap or cut back.`;
  runner.emit(coordinator.id, 'note', { everyone: true, text });
  runner.broadcastTicket(coordinator.id);
  notify(coordinator.id, { kind: 'state', state: 'blocked', note: text });
};
runner.onTurnError = (ticketId, text, eventId, refused) => notify(ticketId, { kind: 'error', text, eventId, refused });
// A failed turn's one retry failed too (#2258): its owner's Taskmaster is woken. A Taskmaster's own failure has only its people's push.
runner.onRetryFailed = (ticketId, text) => {
  const ticket = store.getTicket(ticketId);
  if (ticket && ticket.kind !== 'coordinator') tellTaskmaster(app, ticket, text, false, true, 'ask', true).catch((e) => console.error(`[fail-retry] minion ${ticketId}:`, e));
};
runner.onSpendAlert = (ticketId, text, eventId, person) => notify(ticketId, { kind: 'spend', text, eventId, also: person ? store.getUser(person)?.name : undefined });
// An app chat's or review's turn took a person's API key past 80% or 100% of its cap (#2489): they have no minion's chat to say it
// in, so their own Taskmaster's chat in that scheme says it, with the same push a minion's turn gives.
claudeLink.onApiMark = (uid, projectId, text) => {
  // An app with no home scheme (or one since deleted) tells the person's own Taskmaster wherever it is: the mark is told only once.
  const taskmaster = (projectId === null ? undefined : store.coordinatorFor(projectId, uid)) ?? store.ownTaskmaster(uid);
  if (taskmaster) runner.onSpendAlert(taskmaster.id, text, runner.emit(taskmaster.id, 'note', { text }).id, uid);
};

// Chained minions (create_ticket's start_after): one starts with its held brief once its leader's work is in (src/wake.ts startChained).
const startChain = (c: Chain, why: string) => startChained(c, why, { store, runner, waiters });
waiters.start = (c, why) => void startChain(c, why).catch((err) => console.error(`Starting chained #${c.ticket} failed:`, err));
// A chain row's start (ADR 0021 step 3): the outbox runs it on the minion's lane and settles the row by the brief's event.
waiters.sendBrief = (c, why, repeat) => chainedStep(c, why, { store, runner }, repeat);
// relay_when_live: a note goes out as held mail once its commit is live; the sender's Taskmaster gets a one-line "went out".
waiters.deliver = (r) => {
  const from = store.getTicket(r.ticket);
  if (!from) return;
  const who = `#${from.number} ${from.title}`;
  if (r.repeat) r = { ...r, text: `${r.text}\n\n(The server restarted while sending this, so it may repeat.)` };
  if ('scheme' in r.to) {
    const own = store.getProject(from.project_id)!;
    const author = `${own.name} #${from.number} (relayed once live)`;
    runner.leaveMail(r.to.taskmaster, author, asData(author, r.text));
  } else runner.leaveMail(r.to.minion, `${who} (relayed once live)`, r.text);
};
waiters.sent = (rs) => {
  const from = store.getTicket(rs[0].ticket);
  const taskmaster = from && store.ownerCoordinator(from);
  if (from && taskmaster) runner.leaveMail(taskmaster.id, `#${from.number} ${from.title}`, `(for your tracking; nothing to do) #${from.number}'s relay to ${relayDests(rs)} went out`);
};
runner.heldFor = (id) => waiters.heldFor(id);
runner.heldBrief = (id) => waiters.heldBrief(id);
runner.chains = () => waiters.chains();
runner.wakesOn = (id) => {
  const timed = timedWakes.next(id);
  return waiters.wakesOn(id) ?? heldStarts.wakesOn(id) ?? runnerWaiters(store).find((w) => w.ticket === id)?.reason ?? deliveriesOf(store, 'runners_back', { to: id, states: ['waiting'] })[0]?.payload.reason ?? (timed ? `wake ${pacificTime(timed.at)}: ${timed.note}` : null);
};
// The list chip's waits (src/waits-readout.ts): the outbox's rows, plus what the old keys still hold until their steps move.
// A row added or changed re-sends its minion's view, so the chip never shows a wait that already went (a Taskmaster's waits have no chip).
for (const fn of ['addDelivery', 'updateDelivery'] as const) {
  const orig = (store[fn] as (...a: unknown[]) => unknown).bind(store);
  Object.assign(store, {
    [fn]: (...a: unknown[]) => {
      const r = orig(...a);
      const row = (fn === 'addDelivery' ? r : store.getDelivery(a[0] as number)) as Delivery | undefined;
      if (row?.to_kind === 'minion') queueMicrotask(() => runner.broadcastTicket(row.to_id));
      return r;
    },
  });
}
runner.outboxWaits = (t) =>
  waitsFor(store, t, (id) => [
    ...waiters
      .chains()
      .filter((c) => c.ticket === id && c.id == null && !c.held)
      .map((c) => {
        const lead = store.getTicket(c.after),
          n = `#${lead?.number ?? c.after}`;
        return { kind: 'chain', chip: `⇢ ${n}`, headline: `Starts when ${n} ${c.when === 'merged' ? 'ships' : 'is live'}`, link: lead ? { project: lead.project_id, number: lead.number! } : null, what: waiters.heldFor(id) ?? 'its leader', set_by: c.from, since: c.since ? c.since * 1000 : null };
      }),
    ...waiters
      .legacy()
      .filter((w) => w.ticket === id)
      .map((w) => ({ kind: 'wake_when_live', chip: '⇢ live', headline: w.commit ? `Wakes when ${w.commit.slice(0, 7)} is live` : 'Wakes after the next deploy', what: w.reason, set_by: `minion:${id}`, since: null })),
    ...runnerWaiters(store)
      .filter((w) => w.ticket === id)
      .map((w) => ({ kind: 'runners_back', chip: '⇢ CI', what: w.reason, set_by: `minion:${id}`, since: null })),
  ]);
waiters.shipping = (id) => landings.hasHandoff(id);
waiters.lastShip = (id) => lastHandoff(landings, DATA_DIR, id);
waiters.undeployed = (id, commit) => shipApps.undeployed(id, commit);
// Its leader was dismissed without shipping: it stays parked, and people and the Taskmaster hear once.
waiters.hold = (c, why) => {
  const t = store.getTicket(c.ticket);
  if (!t) return;
  const leader = store.getTicket(c.after);
  store.updateTicket(c.ticket, { state: 'blocked', note: `#${leader?.number ?? c.after} didn't ship: Start now, or dismiss` });
  runner.emit(c.ticket, 'note', { text: `${why}, so this minion hasn't started. Start now starts it with its brief; or dismiss it.` });
  runner.broadcastTicket(c.ticket);
  notify(c.ticket, { kind: 'state', state: 'blocked', note: `${why}, so this one is held` });
  const coordinator = store.ownerCoordinator(t);
  if (coordinator) runner.send(coordinator.id, APP_NAME, `${why}, so #${t.number} ${t.title}, chained on it, is held and hasn't started. Ask people whether to start it (message_ticket with start_now starts it with its brief) or dismiss it.`);
};
// A closed minion's processes (#1365): its close and an hourly sweep stop them; the host-load page lists them by minion.
const reaper = new Reaper({ store: store as ReaperStore, dataDir: DATA_DIR, commit: BOOT_COMMIT ?? null });
if (!BOOT_CHECK) {
  // A dismissal can be what a chained minion waits for.
  const stopPreview = runner.onClose;
  runner.onClose = (ticketId) => {
    const stopped = stopPreview(ticketId);
    minionJobs.stop(ticketId);
    void cancelRequestsOf(app, ticketId).catch((err) => console.error("Ending a dismissed minion's app requests failed:", err)); // no expiry: a dismissed minion's open requests end, each app told (#2459)
    void outbox.poke({ type: 'closed', ticket: ticketId });
    // Asked afresh (#321): a minion that merged its PR and dismissed itself may have read "not merged" a moment ago.
    waiters.prs.forget?.();
    void waiters.check().catch((err) => console.error('Checking waiters after a dismissal failed:', err));
    void settlePrs(app, ticketId).catch((err) => console.error('Finishing the words of a dismissed minion failed:', err));
    // A cabal member's dismissal frees a place in its cabal's width: its next-up rows start (#2091).
    fillFor(app, ticketId);
    retroWake(app, ticketId); // a goal cabal's last member: its lead writes the retro (#2096)
    // Its PR may have merged on GitHub with the watcher never seeing it (it watches open minions only).
    const repoDir = store.getProject(store.getTicket(ticketId)?.project_id ?? -1)?.repo_dir;
    if (repoDir) catchUp(repoDir);
    // What it left running stops too (#1365), once its preview has: by folder and pid, never by name (src/reaper.ts).
    return Promise.resolve(stopped)
      .then(() => reaper.reap(ticketId))
      .then(
        () => {},
        (err) => console.error(`Ticket ${ticketId}: reaping its processes failed:`, err),
      );
  };
  every('temp folders of dismissed minions', 3600_000, () => runner.sweepTmp());
  // Anything a close missed (a restart mid-close, a container turn's job re-parented to the container's init), hourly;
  // and test servers' turn supervisors left in their units once their folder or their ship is gone (#1758).
  every('reap closed minions', 3600_000, () => reaper.reap().finally(() => reaper.reapSupervisors()), 10 * 60_000);
  every('pull requests merged after their minion closed', 3600_000, () => settlePrs(app));
  liveOn(BOOT_COMMIT, true);
}
// Citadel's recovery promises, checked at boot and hourly (#1415, src/standing-checks.ts): reads in a worker; one repair.
const standingChecks = new StandingChecks({
  store,
  dataDir: DATA_DIR,
  commit: BOOT_COMMIT ?? null,
  queued: (ids) => runner.queuedIds(ids),
  appTurns: () => contraptionTurns.liveIds(),
  procs: async () => (await reaper.owned()).map((x) => ({ pid: x.proc.pid, ticketId: x.ticketId, projectId: x.projectId, command: shownCommand(x.proc.argv) })),
  // Its one repair (#2312): a minion stuck in pending-deploy past a live deploy of its commit gets the deploy-live step.
  liveNow: () => waiters.pendingLive(),
  deployLive: (id) => runner.deployLive(id),
});
if (!BOOT_CHECK && !PREVIEW) every('standing checks', 3600_000, () => standingChecks.run(), 3 * 60_000);
// Claude Code stays current (#2772, src/claude-update.ts). Only the real server: a dev copy would update the shared install.
if (!BOOT_CHECK && !PREVIEW && DATA_DIR === DEFAULT_DATA_DIR)
  every(
    'Claude Code update',
    6 * 3600_000,
    () =>
      updateClaude({
        store,
        claudeBin: config.claudeBin,
        tell: async (text) => {
          const scheme = ownScheme();
          if (!scheme || !store.getOverlord(scheme.id)) throw new Error("this server's scheme has no Taskmaster yet");
          tellHome(scheme.id, text);
        },
      }),
    5 * 60_000,
  );
// Main went back (#2077): each open minion cut from the commits a reset took off its scheme's main is told the rebase that takes them out.
const mainRollbacks = new MainRollbacks({
  store,
  tell: judged(
    'main-rollbacks',
    'tell',
    (id: number, text: string) => void runner.send(id, APP_NAME, text, [], { hold: true }, runner.isRunning(id)),
    () => {},
    judgeNote((id) => store.getTicket(id)?.project_id),
  ),
});
if (!BOOT_CHECK && !PREVIEW) every('main roll-backs', ROLLBACK_EVERY_MS, () => mainRollbacks.sweep(), 60_000);

/**
 * A new minion with its properties and its own worktree in the scheme's repo, not started yet: the
 * caller sends its first message. Properties must be checked already. Throws HttpError 500, leaving
 * nothing behind, when the worktree can't be made.
 */
async function newMinion(project: Project, m: NewMinionSpec, by: string) {
  const made = await makeMinion(store, project, m, by, (id, number) => createTicketDir(DATA_DIR, project.id, project.repo_dir, id, number, m.title, m.build ?? null), ownWrites); // a request's reply shows its folder and branch (#1244)
  // Its npm dependencies from the lockfile (#1649), on its lane: the brief sent next waits behind it, and the creation doesn't.
  if (project.repo_dir && !PREVIEW) {
    void runner.onLane(made.id, 'dependency install', async () => {
      const note = depsNote(await installDeps(made.cwd, npmCacheDir(DATA_DIR)));
      if (note) runner.leaveMail(made.id, APP_NAME, note);
    });
  }
  return made;
}

// Scheduled minions (src/schedules.ts): each due schedule starts a fresh minion with its brief. Checked
// every half minute; a schedule that came due while the server was down runs once when it is back.
const heldStarts = new HeldStarts({ store, runner, read: () => pressure.read(), broadcast, broadcastTicket: (id) => runner.broadcastTicket(id) });
const scheduledRuns = new ScheduledRuns({
  held: heldStarts,
  store,
  newMinion,
  runner,
  broadcast,
  by: APP_NAME,
  dataDir: DATA_DIR,
  memoryTarget: async (id) => {
    const t = await curatorTarget(store.getProject(id)?.repo_dir ?? null, memoryLogins({ store, claude: claudeLink }));
    return t && { dir: t.folder.dir, notes: t.notes };
  },
});
// Once per database (#799): the hand-made audits follow kit/schedules/, and each scheme gets the ones its repo fits.
try {
  for (const line of backfillStandardAudits(store, DATA_DIR)) console.log(`Standard audits (#799): ${line}`);
  for (const line of addAppTurnsChecks(store, DATA_DIR)) console.log(`App turns check (#844): ${line}`);
  for (const line of addMemoryCurators(store, DATA_DIR)) console.log(`Memory curator (#1111): ${line}`);
  for (const line of addShipLessonsPasses(store, DATA_DIR)) console.log(`Ship lessons (#3180): ${line}`);
  for (const line of addGlossaryDrifts(store, DATA_DIR)) console.log(`Glossary drift check (#1774): ${line}`);
  for (const line of addAreaReviews(store, DATA_DIR)) console.log(`Area review (#1784): ${line}`);
  for (const line of addArchitectureChecks(store, DATA_DIR)) console.log(`Architecture check (#1797): ${line}`);
} catch (err) {
  console.error('Standard audits (#799) backfill failed; it tries again at the next start:', err);
}
// Once per database (#1051): every scheme's repo rubric files move into its review set (Cara, 2026-11-19, "Citadel stores them").
try {
  for (const line of importAllRubrics(store)) console.log(`Review set import (#1051): ${line}`);
} catch (err) {
  console.error('Review set import (#1051) failed; it tries again at the next start:', err);
}
// Once per database (#1095): the run record's history, read from every scheme's critic.md logs into src/review-backfill.json.
try {
  const logs = JSON.parse(readFileSync(join(import.meta.dirname, 'src', 'review-backfill.json'), 'utf8'));
  for (const line of backfillRuns(store, logs)) console.log(`Review run backfill (#1095): ${line}`);
} catch (err) {
  console.error('Review run backfill (#1095) failed; it tries again at the next start:', err);
}
if (!BOOT_CHECK) every('schedules', 30_000, () => scheduledRuns.runDue());
if (!BOOT_CHECK) every('held starts', 30_000, () => heldStarts.tick());
// A finished multi-minion effort starts its retro, in every scheme (#1751, src/effort-retros.ts).
const effortRetros = new EffortRetros({ store, newMinion, runner, by: APP_NAME, note: (line, p) => judgeNote(() => p.id)(line) });
if (!BOOT_CHECK && !PREVIEW) every('effort retros', 10 * 60_000, () => effortRetros.tick());
// A closed minion that went past twice its budget or had its model stepped up gets one post-mortem, in every scheme (#1796).
const troubleRetros = new TroubleRetros({ store, newMinion, runner, by: APP_NAME, note: (line, p) => judgeNote(() => p.id)(line) });
if (!BOOT_CHECK && !PREVIEW) every('trouble post-mortems', 10 * 60_000, () => troubleRetros.tick());
// Memory easing (#1748): as the box's free memory runs low, held starts, background passes, heavy jobs and nested
// Claude sessions wait, and while it's tight the fastest-growing big turn is held at its size, or lower when Citadel's slice is full. Nothing is killed. Only the
// real server reads it: a preview or dev copy would otherwise hold the live turns too.
const growthStop = new GrowthStop();
// The heavy folder is read off the thread every few seconds; memory easing and the release readers take its last answer.
const heavySnapshot = new HeavySnapshot(join(DATA_DIR, 'projects', '.heavy'));
if (!BOOT_CHECK) every('heavy folder', 3_000, () => heavySnapshot.refresh(), 0);
// The books (Plot 13 S0): perigee's heavy jobs and the cloud steps, from the lines they write as they end.
const booksIngest = new BooksIngest(store, join(DATA_DIR, 'projects', '.heavy'));
if (!BOOT_CHECK) every('books', 60_000, () => booksIngest.run(), 30_000);
const memoryEase = new MemoryEase({
  heavyDir: join(DATA_DIR, 'projects', '.heavy'),
  record: (at, episode) => store.addHealthEvent('memory-easing', at, BOOT_COMMIT ?? null, JSON.stringify(episode)),
  waiting: () => {
    const { waiters } = heavySnapshot.get();
    return { starts: heldStarts.list().length, heavy: waiters.filter((w) => w.reason === 'memory').length, nested: waiters.filter((w) => w.reason === 'ease').length };
  },
  slowed: () => growthStop.slowed(),
  after: (level, slice) => growthStop.tick(level, slice),
});
pressure.useEase(() => memoryEase.get());
pressure.start();
if (!BOOT_CHECK) memoryEase.start();
// Idle Taskmasters and cabal leads with a long context start fresh sessions while their prompt cache is still warm (#406).
if (!BOOT_CHECK && !PREVIEW) warmUsage(store);
if (!BOOT_CHECK && !PREVIEW) every('fresh sessions', 60_000, () => runner.freshSweep());
// Waiting minions' prompt caches stay warm in working hours (#862, src/keepalive.ts).
if (!BOOT_CHECK && !PREVIEW) every('keepalives', 60_000, () => runner.keepaliveSweep());
if (!BOOT_CHECK && !PREVIEW) every('cold mail', 60_000, () => runner.coldSweep());
// Pauses with an end date (#2803; Cara, 2026-12-21, picked "Optional end date").
if (!BOOT_CHECK && !PREVIEW)
  every('pause ends', 60_000, () => {
    for (const projectId of endPauses(store, runner)) {
      broadcast({ type: 'scheme_pause', projectId });
      broadcast({ type: 'schedules', projectId });
    }
  });
// Dismissed minions' build output (#336) and worktrees (#660): those dismissed before clearing on dismissal, or whose clearing
// failed. Off the boot's hot path, then daily. A preview's rows point at the live worktrees, so never there.
if (!BOOT_CHECK && !PREVIEW) {
  // The init script that points host turns' Gradle builds at the shared build cache (#1153); containers get theirs at start.
  ensureGradleInit(homedir()).catch((err) => console.error('Could not write the Gradle build cache init script (#1153):', err));
  // Then dismissed minions' whole worktrees past their grace, and leftover Grunt worktrees (#660).
  const sweepBuild: Job = every(
    'build output sweep',
    24 * 60 * 60_000,
    async () => {
      // Daily, so a skipped pass tries again in a minute; the gate lets it through after 10 minutes of skips.
      if (!(await pressure.gate('worktree sweep'))) {
        setTimeout(() => void sweepBuild.run(), 60_000).unref();
        return;
      }
      await runner.sweepBuildOutput();
      await runner.sweepWorktrees();
      // Scratch a killed ship, lint or heavy command left in perigee's RAM-backed /tmp (#1339).
      const orphans = await sweepOrphanTmp(['/tmp', join(config.cacheDir, 'citadel-heavy-tmp')]);
      if (orphans.length) console.log(`Removed ${orphans.length} orphaned scratch folder${orphans.length === 1 ? '' : 's'} (${orphans.map((d) => basename(d)).join(', ')}).`);
      // The shared Gradle build cache (#1153) under its cap.
      const t = await trimCache(gradleCacheDir(DATA_DIR), GRADLE_CACHE_CAP);
      if (t.removed) console.log(`Gradle build cache: removed ${t.removed} least recently used entries (${size(t.freed)}), ${size(t.left)} left.`);
      // The shared npm cache (#1649): emptied once over its cap, when no install is reading it; the next install fills it again.
      // shortcut: all or nothing, as npm's content store has no oldest-first trim; trim it by its index if refills start to cost.
      const npmCache = npmCacheDir(DATA_DIR);
      const npmSize = await diskUsage([npmCache]); // 0 before the first install made it
      if (npmSize > NPM_CACHE_CAP && !installsRunning()) {
        await low(['rm', '-rf', '--one-file-system', '--', npmCache]);
        console.log(`npm cache: emptied it at ${size(npmSize)}, over its ${size(NPM_CACHE_CAP)} cap.`);
      }
    },
    10 * 60_000,
  );
  // Contraption turns' media files past 30 days (#732); first soon after boot, as deploys restart the server more often than daily.
  every('contraption media sweep', 24 * 60 * 60_000, async () => void (await sweepMedia(join(DATA_DIR, 'contraption-media'))), 10 * 60_000);
  // Half-made copies of an app's data a crash left (#1884): at once, since they hold its people's rows.
  void sweepAppCopies(DATA_DIR).catch((err) => console.error(`Sweeping app copies failed: ${err?.message ?? err}`));
  // Kept chats for replay past 30 days (#836), apps that stopped keeping included.
  every('kept chats sweep', 24 * 60 * 60_000, async () => sweepKept(DATA_DIR), 10 * 60_000);
}
// Contraption turns' audit rows past AUDIT_DAYS (#844), soon after boot and then daily. Previews and dev copies (BOOT_CHECK) don't sweep: they live hours and are deleted when stopped.
if (!BOOT_CHECK) {
  every('turn audit sweep', 24 * 60 * 60_000, () => store.sweepTurnAudit(Date.now() - AUDIT_DAYS * 24 * 60 * 60_000), 5 * 60_000);
}

// The ideas ledger (#1150): each scheme's pages, handoffs and starts re-read hourly, and the weekly held note to its
// Taskmaster of Later ideas waiting over two weeks (never a wake). Not in previews or dev copies: their Taskmasters aren't real.
if (!BOOT_CHECK && !PREVIEW) {
  every(
    'ideas ledger',
    60 * 60_000,
    async () => {
      if (!(await pressure.gate('ideas pass'))) return;
      for (const p of store.listProjects()) {
        if (!(await landedWithin(30_000))) return; // it saves on this thread; the next hour's pass reads the rest (#3080)
        await store.ideas.now(p.id, projectSharedDir(DATA_DIR, p.id));
        const tm = store.getOverlord(p.id);
        const note = tm && store.ideas.laterNote(p.id);
        if (note) runner.leaveMail(tm.id, 'Ideas', note);
      }
    },
    15 * 60_000,
  );
}

// Past Grunts' tokens (#3254), once, from the transcripts still there, on a worker thread.
if (!BOOT_CHECK) setTimeout(() => void safely("past Grunts' tokens", () => fillGruntTokens(store, [claudeConfigDir(process.env), ...store.listUsers().flatMap((u) => claudeLink.configDirs(u.id))])), 90_000).unref();

// Steps' times from before step_times (#571), once, a minute after boot.
if (!BOOT_CHECK) setTimeout(() => void safely('step times backfill', () => runner.backfillStepTimes()), 60_000).unref();

// Embed what was said since the last pass, a little at a time, never in a request (src/memory.ts).
const memoryIndexer = new MemoryIndexer(store, embed, EMBED_MODEL, memoryScheme);
if (!BOOT_CHECK)
  every('memory', config.memoryEveryMs, async () => {
    if (await pressure.gate('memory index')) await memoryIndexer.run();
  });
// Closed minions and handoffs into the full-text index search_minions reads (src/minion-index.ts, #1156).
const minionIndexer = new MinionIndexer(store, DATA_DIR);
if (!BOOT_CHECK)
  every('minion index', config.memoryEveryMs, async () => {
    if (await pressure.gate('minion index')) await minionIndexer.run();
  });

// ---------- artifacts, branch and ship status (src/artifact-scan.ts, src/ship-status.ts) ----------

const artifacts = new ArtifactScanner(store, DATA_DIR, broadcast);
const sharedDir = artifacts.sharedDir;
const ships = new ShipStatus({ store, runner, broadcast, liveHead: () => waiters.head, checkoutDir: import.meta.dirname });
const ticketBranch = ships.branch;
// A changed build or cabal list goes to the readers before the stream (#2181): a page load a reader answered before its
// sweep caught up came back with the older list, and the page kept it until the list next changed.
const listChanged = (msg: { type: 'builds'; projectId: number; builds: BuildSummary[] } | { type: 'cabals'; projectId: number; cabals: CabalCard[] }) => {
  throughFront?.publish(msg.type === 'builds' ? { builds: { [msg.projectId]: msg.builds } } : { cabals: { [msg.projectId]: msg.cabals } });
  broadcast(msg);
};
// Each build branch's header in the minions list (src/builds.ts): feeders folded in and open, commits behind main.
const builds = new Builds({ store, broadcast: listChanged });
// Each open cabal's card in the minions list (src/cabal-cards.ts), polled with the build headers.
const cabals = new CabalCards({ store, broadcast: listChanged, parked: (t) => runner.parked(t), shipping: (id) => landings.hasHandoff(id) });
runner.ship = ships.ship;

// What each minion waits on (#544): the land line in this checkout's git dir (tools/deploy-queue.sh), the heavy slots.
const deployState = (() => {
  try {
    return join(execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(), 'cc-deploy');
  } catch {
    return null;
  }
})();
// CI runs in flight (#546): a minion's PR (the PR watcher below names its runs) and a landing's CI gate, every 20 s.
// Build 11 P5: a ship's run whose job no machine could take reads "waiting for a machine" (set once the pool's fallback is made).
let poolWaiting: (slug: string, run: number) => boolean = () => false;
let poolJobWaiting: (slug: string, id: number) => boolean = () => false;
let poolShipWaiting: (slug: string) => boolean = () => false;
// A queued job on the Releases card, a ship's (#2600) or main's own run's (#2603): why the runner pool keeps it waiting, from its line.
const jobPoolWhy: PoolWhy = (repo, job) => {
  const l = runnerPool.view()?.line.find((x) => x.id === job.id && x.repo.toLowerCase() === repo.toLowerCase());
  const none = poolJobWaiting(repo, job.id);
  return l || none ? { why: l?.why ?? null, machine: l?.machine ?? null, starting: !!l?.starting, none } : null;
};
const jobMachineOf = (runner: string) => poolMachineName(runner, (id) => store.getMachine(id)?.name);
const ciRuns = new CiRuns({ changed: (id) => waits.check(id), machineWait: (slug, run) => poolWaiting(slug, run), poolWhy: jobPoolWhy, machineOf: jobMachineOf });
let liveSlug: string | null = null;
void originRepo(import.meta.dirname).then((slug) => (liveSlug = slug));
const waits = new Waits({
  store,
  deployState,
  heavyDir: join(DATA_DIR, 'projects', '.heavy'),
  ship: ships.ship,
  interruptible: () => runner.interruptible(),
  changed: (id) => runner.broadcastTicket(id),
  ci: ciRuns,
  ciSlug: () => liveSlug,
  // The land gate's alarm (#561), under the scheme whose repo the live checkout is.
  // Not before the live repo is known: a guess of no scheme would clear the alarm, and a restart would ring it again.
  early: (id) => earlyCi(tailNow(landings.log(id))),
  earlyWhy: async (id, next) => earlyDroppedWhy(await readTailA(landings.log(id)), next),
  landLine: (seen, now) => {
    const live = liveSlug && store.listProjects().find((p) => repoSlug(p.repo_url) === liveSlug);
    if (live) ciHealth.land(live.id, seen, now).catch((err) => console.error(`Land alarm: ${err?.message ?? err}`));
  },
});
runner.wait = waits.wait;
// The release monitor's data (#625, src/releases.ts): Citadel's own server as a target, every scheme's test copies.
const citadelServer = new CitadelServer({
  store,
  scheme: ownScheme,
  head: () => waiters.head,
  line: () => waits.line,
  ticketFor: (label) => waits.ticketFor(label),
  wait: waits.wait,
  ship: ships.ship,
  usual: waits.usual,
  interruptible: () => runner.interruptible(),
  ciQueued: (id) => ciRuns.view(id)?.stage === 'queued',
  shipCi: (id) => ciRuns.shipCi(id),
  news: (id, name) => landNews(tailNow(landings.log(id)), name),
});
// Every other scheme's targets, found from what it has (#627, src/release-targets.ts), and a reader per kind.
const targetFinder = new TargetFinder({ store, own: ownScheme, apkFeed: (name) => join(services.opts.home, '.local/share', name, 'android', 'latest.json') });
const contraptionReader = new ContraptionReader({ store, finder: targetFinder, folder: (row) => services.folder(row), running: (name) => services.running(name), heavy: () => heavySnapshot.get() });
// A Capacitor app's APK, built and published once a deploy carrying a change to it is live (#837, src/apk-build.ts).
const apkBuilds = new ApkBuilds({
  home: services.opts.home,
  folder: (row) => services.folder(row),
  dataDir: (row) => services.dataDir(row),
  cacheDir: join(services.opts.home, '.cache/citadel-apk'),
  keyDir: join(services.opts.home, '.config/citadel-android'),
  heavy: join(import.meta.dirname, 'tools/citadel-heavy'),
  // Its Gradle step goes to a machine's Builds role first (H3); perigee signs and publishes either way.
  elsewhere: new ApkMachine({
    store,
    jobs,
    placer: buildPlacer,
    online: (id) => machines.isOnline(id),
    resultsDir: (id) => {
      const job = store.getMachineJob(id);
      return job ? jobResultsDir(job) : null;
    },
    image: () => shippedImages().android,
  }),
  ciRelease: (row) => targetFinder.ciRelease(row),
  published: (row, code, _commit, by) => {
    if (row.home_scheme != null) store.recordApkPublish({ projectId: row.home_scheme, contraption: row.name, versionCode: code, runId: 0, by, uid: null });
    void releases.refresh();
  },
  tell: (row, text) => row.home_scheme != null && tellHome(row.home_scheme, text),
});
// Each scheme's reds on main with the minion fixing each: tagged Urgent (#1888), and named in a refusal that may hit one (#2704).
const mainRedFixes = () =>
  redFixes(
    store,
    (p, mark) => ciHealth.fixTicket(p, mark),
    (id) => fastMode.view(id).reds,
    (id) => fastMode.quick(id),
  );
// A red main's fix and a failed deploy's minion go Urgent by themselves (#1888).
const urgentFixes = new UrgentFixes({
  store,
  urgent: runner.urgent,
  from: APP_NAME,
  chains: () => waiters.chains(),
  reds: () => mainRedFixes(),
});
// High-risk ships that go by themselves wait while ships or main are in trouble (#2848).
const shipHolds = new ShipHolds({
  store,
  // A ledger left from fast mode holds nothing once the mode is off (as redFixes reads it).
  fastReds: (id) => (store.getProject(id)?.land_mode === 'fast' || fastMode.quick(id) ? fastMode.view(id).reds : []),
  redFixes: mainRedFixes,
  server: (id) =>
    ownScheme()?.id === id && deployWatch
      ? {
          newest: Math.max(BOOT_AT, ...deployWatch.state().deploys.map((o) => o.at)),
          worse: (at, names) =>
            deployWatch!
              .readings(at, CLEAN_MS, Date.now() - CLEAN_MS)
              .filter((r) => r.worse && names.includes(r.name))
              .map((r) => r.name),
        }
      : null,
  bootAt: BOOT_AT,
  changed: (projectId) => broadcast({ type: 'claims', projectId }),
  tell: (projectId, text) => {
    const tm = store.getOverlord(projectId);
    if (tm) runner.leaveMail(tm.id, APP_NAME, text);
  },
});
services.onDeploy = (view) => {
  if (view.finished_at === null) return showReleases();
  // Its frames open in Citadel catch up to the new version (#1690, public/frames.js appDeployed).
  if (view.state === 'deployed') broadcast({ type: 'app-deployed', name: view.name });
  const live = view.state === 'deployed' && !services.opts.off ? store.getContraption(view.name) : undefined;
  if (live) void apkBuilds.schedule(live, view.by);
  contraptionReader
    .record(view)
    .catch((err) => console.error(`Recording ${view.name}'s deploy failed:`, err))
    .finally(() => void releases.refresh())
    // Once recorded: a redeploy can be what a minion waits for, after the ship's own deploy failed (#2991).
    .then(() => waiters.check())
    .catch((err) => console.error(`Checking waiters after ${view.name}'s deploy failed:`, err));
  const home = store.getContraption(view.name)?.home_scheme;
  const deployer = /^#(\d+)$/.exec(view.by);
  const minion = home != null && deployer ? store.getTicketByNumber(home, Number(deployer[1])) : undefined;
  urgentFixes.deployEnded(view.name, minion?.id ?? null, view.state === 'deployed', `Its deploy of ${view.name} ${view.state === 'rolled back' ? 'was rolled back' : 'failed'}`);
  if (home != null) shipHolds.deployEnded(home, view.name, view.state === 'deployed', minion?.id ?? null);
  if (view.state === 'deployed') void passLiveClaims();
  if (home != null) rollback.deployEnded(home, `app:${view.name}`, view.state === 'deployed', view.to, view.said.at(-1) ?? view.state);
  // Nobody watches an auto-deploy (#629), so one that didn't go live is told to the app's home Taskmaster.
  const row = view.by === AUTO_BY && view.state !== 'deployed' ? store.getContraption(view.name) : undefined;
  if (row?.home_scheme != null)
    tellHome(
      row.home_scheme,
      `Auto-deploy of ${row.title} (${row.name}) to ${view.to?.slice(0, 9) ?? 'its main'}: ${view.state}. ${view.said.at(-1) ?? ''}\n\nIt won't try that commit again by itself: the next landing on main, or Deploy on its card on the Releases page, deploys again. deploy_contraption's status has the whole log.`,
    );
  // The debounce watches the scheme's clone, the deploy fetches GitHub: a main not pushed yet ships the older commit, and auto-deploy won't try again at that head.
  const shipped = view.by === AUTO_BY && view.state === 'deployed' ? store.getContraption(view.name) : undefined;
  const meant = shipped?.home_scheme != null ? autoDeploy.triedAt(shipped.home_scheme, `app:${shipped.name}`) : null;
  if (shipped?.home_scheme != null && meant && view.to && meant !== view.to)
    tellHome(shipped.home_scheme, `Auto-deploy of ${shipped.title} (${shipped.name}) went live at ${view.to.slice(0, 9)}, but your clone's ${view.branch} is at ${meant.slice(0, 9)}: GitHub didn't have it yet. Push ${view.branch}, then press Deploy on its card on the Releases page (or call deploy_contraption).`);
};
/** A message from Citadel to a scheme's Taskmaster, if it has one. */
// Scheme-wide news (auto-deploys, alerts) is nobody's in particular: the Overlord's (#921), the only Taskmaster before a split.
const tellHome = (projectId: number, text: string) => {
  const tm = store.getOverlord(projectId);
  if (tm) runner.send(tm.id, APP_NAME, text, [], runner.isOverlord(tm) ? { everyone: true } : {});
};
// The workflow readers go through CI health's etag-cached reads (defined below; first called after startup's scan).
const actions = { workflowRuns: (p: Project, w: string, b: string) => ciHealth.workflowRuns(p, w, b), runJobs: (p: Project, r: Run) => ciHealth.runJobs(p, r), runArtifacts: (p: Project, r: Run) => ciHealth.runArtifacts(p, r) };
// A shipped run's GitHub artifact, copied into the CI store so its release links a file on perigee (#673).
// Big uploads (#832); UPLOAD_FLOOR_GB moves the free-disk floor (tests, a dev copy on a small disk).
const chunked = new ChunkedUploads(DATA_DIR, config.uploadFloor ?? DISK_FLOOR);
// Push to contraptions' Android apps (#1138); CITADEL_FCM_API points a test at a stub Firebase.
const fcm = new Fcm(fcmKeyPath(), { api: config.fcmApi });
const ciMirror = new CiMirror(
  ciStore,
  ghDownload((p) => (p.repo_dir ? githubOf(p.repo_dir) : undefined)),
);
// Last green and the pins come from lastGreen below, read only once refreshes run.
// Desktop apps' feeds (#1148): the launcher is built from the kit's source by perigee's .NET SDK, kept by its hash.
const desktop = {
  feeds: new DesktopFeeds(DATA_DIR),
  launchers: new Launchers({ src: join(import.meta.dirname, 'kit/desktop-launcher'), cache: join(homedir(), '.cache/citadel-desktop'), dotnet: join(homedir(), '.dotnet/dotnet'), log: (m) => console.error(m) }),
};
// Only the live server publishes what CI ships, like the APK reader: a dev copy's feed is its own to fill by hand.
const desktopFromCi =
  services.opts.off || DATA_DIR !== DEFAULT_DATA_DIR
    ? undefined
    : ciPublisher({
        feeds: desktop.feeds,
        tell: tellHome,
        log: (m) => console.error(m),
        file: async (projectId, run) => {
          const f = store.ciFiles(projectId).find((x) => x.run_id === run && x.kind === 'release' && /\.(zip|tgz|tar\.gz|exe)$/i.test(x.name));
          return f ? ciStore.plain(f).catch(() => null) : null;
        },
      });
const ciPackageReader = new CiPackageReader({ store, finder: targetFinder, actions, mirror: ciMirror, contains: gitContains, lastGreen: { get: (id) => lastGreen.get(id), pinned: (id, t) => lastGreen.pinned(id, t) }, desktop: desktopFromCi, feeds: desktop.feeds, poolWhy: jobPoolWhy, machineOf: jobMachineOf });
ciStore.keep = () => ciPackageReader.keeps();
const apkReader = new ApkReader({
  store,
  finder: targetFinder,
  actions,
  mirror: ciMirror,
  feed: async (name) => {
    const file = join(services.opts.home, '.local/share', name, 'android', 'latest.json');
    try {
      const [text, st] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
      const f = JSON.parse(text);
      return Number.isInteger(f?.versionCode) ? { versionCode: f.versionCode, apk: f.apk, versionName: f.versionName, at: st.mtimeMs } : null;
    } catch {
      return null;
    }
  },
  // A CI-signed APK's roll back (ADR 0012): its release run on citadel/rollback signs last green, published once signed.
  pinned: (id, t) => lastGreen.pinned(id, t),
  rolledBack: (t, run, current, code) => {
    // A copy (a preview, a dev copy) reads the live scheme's runs and shares the live feed's folder: only the live server publishes.
    if (services.opts.off || DATA_DIR !== DEFAULT_DATA_DIR) return;
    const pin = lastGreen.pinned(t.projectId, t.id);
    void publishRun(t, run, current, { code, name: null }, pin?.by ?? 'a roll back', null).then(
      () => void releases.refresh(),
      (err) => pin && rollback.failed(t.projectId, t.id, pin.sha, `publishing its signed run ${run.id} failed: ${err?.message ?? err}`),
    );
  },
  rollbackFailed: (t, why) => {
    const pin = lastGreen.pinned(t.projectId, t.id);
    if (pin) rollback.failed(t.projectId, t.id, pin.sha, why);
  },
});
const publishRun = publisher({ store, ciStore, home: services.opts.home, githubOf, tellHome });
// Each minion's PR as the PR watcher last saw it, for Main's next release (#627).
const prs = new Map<number, PrSnapshot>();
const prDeps = {
  store,
  pr: (id: number) => prs.get(id) ?? null,
  shipping: (id: number) => landings.handoffs().includes(id),
  ci: (id: number) => {
    const v = ciRuns.view(id);
    return v && !v.ended ? { since: v.since, usual: v.usual, text: v.text } : null;
  },
};
const mainReader = new MainReader({ ...prDeps, finder: targetFinder });
// Every other scheme's open PRs, on its first target (#655).
const prsInFlight = new PrsInFlight(prDeps);
const landsInFlight = new LandsInFlight({ store, finder: targetFinder, landings, machineWait: (slug) => poolShipWaiting(slug), ci: ciRuns, as: githubOf });
// The other test copies (#627): minions' downloads, preview sites and debug APKs, read with the targets on the slow poll.
const testCopyReader = new TestCopyReader({
  store,
  finder: targetFinder,
  actions,
  mirror: ciMirror,
  sharedDir,
  listening: (port) =>
    new Promise((done) => {
      const s = createConnection({ host: '127.0.0.1', port, timeout: 500 }, () => (s.destroy(), done(true)));
      s.on('error', () => done(false)).on('timeout', () => (s.destroy(), done(false)));
    }),
});
// Roll back to last green (#1016, src/rollback.ts): each scheme's last green from CI health's reads, and the button on
// a Releases card that can deploy a given commit: an app's two-slot deploy, or Citadel's own tools/deploy.sh --to.
const lastGreen = new LastGreen(store);
const ROLLBACK_DIR = join(DATA_DIR, 'run', 'rollback');
const rollback = new Rollback({
  lastGreen,
  repoDir: (id) => store.getProject(id)?.repo_dir ?? null,
  tell: tellHome,
  changed: () => showReleases(),
  get: (k) => store.getSetting(k) ?? undefined,
  set: (k, v) => store.setSetting(k, v),
  ...rollbackStarters({
    store,
    lastGreen,
    finder: targetFinder,
    ciPackages: ciPackageReader,
    apk: apkReader,
    services,
    jobs: new HostJobs(() => runner.units),
    dir: ROLLBACK_DIR,
    clear: () => rmSync(ROLLBACK_DIR, { recursive: true, force: true }),
    copy: !!services.opts.off || DATA_DIR !== DEFAULT_DATA_DIR,
    deployLive: config.deployLive,
    env: process.env,
    ownScheme,
    githubOf,
    startDeploy: (row, by, uid, to) => startDeploy(app, row, by, null, uid, false, to),
    refresh: () => void releases.refresh(),
    failed: (projectId, target, sha, why) => rollback.failed(projectId, target, sha, why),
  }),
});
/** Citadel's quick trains as the last ship-line read found them (#2245), for its server card. */
let quickNow: { scheme: number; info: QuickInfo } | null = null;
/** The ship lines' inputs the readers answer from (src/reader-live.ts). */
const shipInputs = () => ({ queue: waits.queue, releases: releases.view(() => true) });
const goneLive = new GoneLiveWatch({ store, finder: targetFinder, broadcast });
const releases = new Releases({
  store,
  seen: (views) => void goneLive.read(views),
  readers: [citadelServer, contraptionReader, ciPackageReader, apkReader, new FileReader({ finder: targetFinder }), mainReader],
  // To the readers first, as listChanged does: the page asks for the scheme list's green counts again on it (#3081).
  broadcast: (msg) => {
    throughFront?.publish({ ships: shipInputs() });
    broadcast(msg);
  },
  deploy: (tv) => autoDeploy.info(tv),
  rollback: (tv, views) => rollback.info(tv, views),
  // Quick trains on Citadel's own server card (#2245): off until a person turns them on after the recount (ADR 0035).
  quick: (tv) => (quickNow && tv.target.id === CITADEL_TARGET && tv.target.projectId === quickNow.scheme ? quickNow.info : null),
  // A keyless Capacitor app's card offers Make release key (#837): the app's own card, as it has no Android one until its first APK.
  releaseKey: (tv) => {
    const name = tv.target.kind === 'contraption' ? /^app:(.+)$/.exec(tv.target.id)?.[1] : null;
    return name && apkBuilds.keyless(name) ? name : null;
  },
  lines: async () => {
    await landsInFlight.refresh();
    const own = deployState ? ownScheme()?.id : undefined;
    const repo = own != null ? store.getProject(own)?.repo_dir : undefined;
    const onMain = (top: string) => new Promise<boolean>((done) => (repo ? execFile('git', ['-C', repo, 'merge-base', '--is-ancestor', top, 'refs/heads/main'], { timeout: 10_000 }, (err) => done(!err)) : done(true)));
    quickNow = deployState && own != null ? { scheme: own, info: await readQuick(deployState, store.getSetting<FastState>(fastStateKey(own)) ?? undefined, onMain) } : null;
  },
  inFlight: (views, fresh) => {
    landsInFlight.attach(views, fresh);
    prsInFlight.attach(views);
    attachFailures(views, { store, landing: (id) => landings.hasHandoff(id), running: (id) => runner.isRunning(id) });
  },
  scan: async () => {
    await targetFinder.scan();
    await testCopyReader.scan();
  },
  testCopies: () => {
    const all = previewCopies(store, { own: ownScheme, running: (key) => previews?.runningAt(key) ?? null, builds: (id) => builds.get(id).map((b) => b.build) });
    for (const [id, copies] of testCopyReader.list()) all.set(id, [...(all.get(id) ?? []), ...copies]);
    return all;
  },
});
/** Show a change on the release cards from an event with nobody waiting on it. */
function showReleases() {
  releases.pollA().catch((err) => console.error(`Reading the releases failed: ${thrown(err).message ?? err}`));
}
// Auto-deploy and the release cards' Deploy button (#629, src/auto-deploy.ts): each kind's release step.
const autoDeploy = new AutoDeploy({
  store,
  targets: () => targetFinder.list(),
  view: () => releases.view(() => true),
  held: lastGreen,
  failed: (t, why) => tellHome(t.projectId, `Auto-deploy of ${t.name} couldn't start: ${why}`),
  enabled: () => !services.opts.off,
  // More is coming (#1736): a ship in the scheme's line, or a hand-off not reported yet (its land running, or its own deploy about to start).
  shipping: async (id) => {
    if (landings.handoffs().some((t) => store.getTicket(t)?.project_id === id)) return true;
    const at = lineFor(app, id);
    return !!at && (await readQueueA(at.q, at.orderAt)).length > 0;
  },
  deployers: {
    contraption: {
      // The reader's next release waits at its deploy call while main is ahead and no deploy runs.
      waits: (_t, tv) => tv.next?.stage === 'call',
      head: async (t) => {
        const row = store.getContraption(t.contraption!);
        const p = store.getProject(t.projectId);
        return (row && p?.repo_dir && (await git(['rev-parse', '--verify', '--quiet', `${row.branch ?? t.branch}^{commit}`], p.repo_dir))?.trim()) || null;
      },
      start: (t, by, uid) => {
        const row = store.getContraption(t.contraption!);
        if (!row) throw new HttpError(404, `No contraption ${t.contraption}`);
        startDeploy(app, row, by, null, uid);
      },
    },
    apk: apkDeployer({ store, apkReader, githubOf, publishRun, refresh: () => void releases.refresh() }),
  },
});

runner.onFilesMayChange = (ticketId, soon) => {
  artifacts.schedule(ticketId, soon);
  ships.scheduleCheck(ticketId, soon);
};
runner.filesDir = sharedDir;
runner.sharedDir = (project) => projectSharedDir(DATA_DIR, project.id);
runner.ticketsDir = (project) => join(projectDir(DATA_DIR, project.id), 'tickets');
// Threads stored before events were slimmed carry megabytes of thinking and usage data nobody
// reads; slim them once so opening a long thread downloads only what the chat shows.
if (!store.getSetting('events_slimmed')) {
  const { changed, deleted } = store.rewriteClaudeEvents((data) => slimEvent(data, true));
  store.db.exec('VACUUM');
  store.setSetting('events_slimmed', 1);
  console.log(`Slimmed stored events: ${changed} rewritten, ${deleted} dropped.`);
}

// Turns from before each turn's cost was kept: work it out from their stored result events, once.
{
  const added = store.backfillTurns();
  if (added) console.log(`Backfilled the cost of ${added} past turns.`);
}

// Pick up anything made while the server was down (or before artifacts existed), one ticket at a time.
// Rows for file types that no longer count as artifacts go first, pinned or not.
store.pruneArtifacts(isArtifact);
// A preview's copy already holds what these sweeps would find, and they read the live folders.
// The vocabulary docs follow the registry; the first run replaces the hand-written ones (kept aside).
if (!PREVIEW) writeVocabularies().catch((err) => console.error('Could not write the property vocabularies:', err));
// A build a restart cut off, or a deploy from before #837: each Capacitor app's APK catches up with its live commit.
if (!PREVIEW && !BOOT_CHECK && !services.opts.off)
  setTimeout(() => {
    for (const c of store.listContraptions()) if (c.repo) void apkBuilds.schedule(c, AUTO_BY);
  }, 60_000).unref();
if (!PREVIEW)
  void safely('startup sweep', async () => {
    for (const p of store.listProjects()) {
      for (const t of store.listTickets(p.id)) {
        await artifacts.scan(t.id).catch((err) => console.error(`Artifact scan of ticket ${t.id} failed:`, err));
      }
    }
    // Copy every open thread's Claude session into the database (only what changed since last time), so
    // threads from before this existed are covered too; dismissed ones are skipped (#1486). Nothing is pruned here: this config dir may be
    // a fresh one that hasn't had the sessions restored into it yet.
    const configDir = claudeConfigDir(process.env);
    const ids = store.listProjects().flatMap((p) =>
      store
        .listTickets(p.id)
        .filter((t) => t.session_id && t.status !== 'closed')
        .map((t) => t.id),
    );
    await runner.sweepIdleSessions(configDir, ids, async (id) => {
      const t = store.getTicket(id);
      // Threads from before the model picker: fill in what they last ran with.
      if (t && (!t.last_effort || !t.last_model)) {
        const init = store.lastInit(t.id);
        const model = t.last_model ?? (init ? (JSON.parse(init).model ?? null) : null);
        store.updateTicketQuietly(t.id, { last_model: model, last_effort: t.last_effort ?? (await lastEffortLater(t, configDir)) });
      }
    });
  });

// Deploys happen in other minions' turns, so merged work that isn't live yet is looked at again every
// SHIP_POLL_MS, and at startup every open minion's branch is, so the list has its badges.
const SHIP_POLL_MS = 15_000;
// Only git reads, so a preview shows the badges too.
if (!BOOT_CHECK || PREVIEW) {
  void safely('branch sweep', () => ships.sweep());
  every('ship poll', SHIP_POLL_MS, () => ships.poll());
  every('builds', 2 * SHIP_POLL_MS, () => builds.poll(), 0);
  every('cabals', 2 * SHIP_POLL_MS, () => cabals.poll(), 0);
  // A few small files, so every 2 s: a landing's phases last tens of seconds.
  every('waits', 2_000, async () => {
    await waits.poll();
    await releases.pollA();
  });
  // Release targets' git reads every 15 s, and finding every scheme's targets again every 5 minutes (#627).
  every('release reads', SHIP_POLL_MS, async () => {
    await releases.refresh();
    await autoDeploy.tick();
    await releases.pollA(); // a due time it just noted shows on the cards
  });
  every('release targets', 20 * SHIP_POLL_MS, () => releases.refresh(true), 0);
  ciRuns.start();
}

// Tickets hear about their PR's CI, reviews, comments, merge and close as messages from "GitHub".
// An fyi is only news of success (CI passed, the PR merged), so it also runs at low effort (#951).
const github = new GithubWatcher(store, (ticketId, text, fyi, quiet, refused) => (quiet ? runner.leaveMail(ticketId, GITHUB_NAME, text) : runner.send(ticketId, GITHUB_NAME, text, [], githubSend(fyi, refused))));
github.as = githubOf;
github.moving = async (t, run, job) => {
  const p = store.getProject(t.project_id);
  const slug = p && repoSlug(p.repo_url);
  return !!slug && ciHealth.lost.moving(p, slug, run, job);
};
github.onPr = (id, repo, as, pr) => {
  if (pr) prs.set(id, pr);
  else prs.delete(id);
  ciRuns.pr(id, repo, as, pr);
};
runner.openPr = (id) => prs.get(id)?.state === 'OPEN';
if (!BOOT_CHECK) github.start();
// Alarm items wake the Taskmaster they're about (#869, src/alert-wakes.ts): its scheme's, or for Citadel-wide senders
// (id 0: CI health, timers with no home scheme) the live checkout's scheme's. Its item links that chat, where it explains.
const alertScheme = (from: number) => from || store.listProjects().find((p) => liveSlug && repoSlug(p.repo_url) === liveSlug)?.id || 0;
// Each scheme's batch is an `alert` row in the outbox (ADR 0021 step 6, #1392), sent by its timer.
const alertWakes = new AlertWakes(store, outbox, {
  wake: (from, text) => {
    const scheme = alertScheme(from);
    if (!scheme || !store.getOverlord(scheme)) return false;
    tellHome(scheme, text);
    return true;
  },
});
/** Put (with `title`) or clear (null) a Mandate item for `person`, from `project`, an alert unless `quiet`; true once Mandate has it settled. `what` names the sender in the log; `parts`, an alert's problems for its Taskmaster's wake. */
async function mandateAlert(what: string, project: Pick<Project, 'id' | 'name'>, person: User, key: string, title: string | null, link = `/c/#/p/${project.id}`, quiet = false, parts?: AlertPart[]): Promise<boolean> {
  const c = store.getContraption('mandate');
  const identity = c && contraptions.signIdentity(c.name, person, { name: `scheme-${project.id}`, title: project.name });
  if (!c || !identity) return false;
  // CI health wakes each problem's own Taskmaster itself, once, as it opens (#983), so its bundled item doesn't wake Citadel's too; timer alerts too (#1662), an hour before they ring; down alerts have a sender of their own, no scheme (#3098).
  const wakes = title !== null && !quiet && what !== 'CI health' && what !== 'Timer alerts' && what !== 'Down alerts';
  const scheme = wakes ? alertScheme(project.id) : 0;
  // A wake's item opens the Taskmaster's chat, but CI's keep their CI page (#968: what, why and the fix are there).
  if (scheme && store.getOverlord(scheme) && !link.endsWith('/ci')) link = `/c/#/p/${scheme}`;
  try {
    const { status, answer } = await callMandate(c, identity, key, title === null ? undefined : { title, alert: !quiet, link });
    if (status === 200 && wakes) alertWakes.raise({ from: project, key, title, link, person: person.name, parts });
    else if (status === 200 && title === null) alertWakes.clear(project, key);
    // 403: she switched the scheme off in Mandate, which keeps it off; asking again won't change that.
    if (status === 200 || status === 403) return true;
    console.error(`${what}: Mandate answered ${status} for ${person.name}'s ${key}:`, JSON.stringify(answer).slice(0, 300));
  } catch (err) {
    console.error(`${what}: ${thrown(err).message ?? err}`);
  }
  return false;
}
// CI health (#368): runners offline, jobs that never started, or no verdict on main for hours, in every scheme, make
// one Mandate alert for every admin (#540), cleared when it's all over (green that skipped jobs, a quiet item from
// its scheme); no turn runs.
/** A finished run a minion dispatched (#678): a hand-off armed on its flake proof takes it first (#2089, set once `app` is); else it wakes the minion. */
let armedProof: ((ticketId: number, run: Run, text: string) => boolean) | null = null;
const dispatchedRun = (ticketId: number, text: string, fyi?: boolean, run?: Run) => {
  if (!run || !armedProof?.(ticketId, run, text)) runner.send(ticketId, APP_NAME, text, [], fyi ? { fyi, light: true } : {});
};
const ciHealth = new CiHealth(store, {
  outbox,
  longs: () => longJobs.list(),
  retro: (p, since, now) => readRetro(projectSharedDir(DATA_DIR, p.id), since, now),
  shipTimes: (p, times) => ciNumbers.own(p, times),
  shipKept: (p, runIds) => ciNumbers.kept(p, runIds),
  // A scheme is fine while a machine can take its jobs (Build 11, the runner pool); read once requests come in, after runnerPool is set up below.
  pool: (p) => runnerPool.able(p.id),
  poolRefusals: (p) => runnerPool.refusals(p.id),
  poolStranded: (p) => runnerPool.stranded(p.id),
  poolStuck: (p, slug) => runnerPool.stuck(p.id, slug),
  poolUntaken: (slug) => runnerPool.untaken(slug),
  poolOversize: (p) => runnerPool.oversize(p.id),
  get: ghGet,
  as: (p) => (p.repo_dir ? githubOf(p.repo_dir) : undefined),
  // shortcut: compares against the clone's local branch, so a scheme whose clone lags GitHub's main gets its last green late; read origin's ref too if one does.
  green: (p, runs, branch) => {
    if (p.repo_dir) void gitOut(['rev-parse', `refs/heads/${branch}`], p.repo_dir).then((tip) => shipHolds.sawRuns(p.id, tip, runs));
    if (p.repo_dir)
      lastGreen.note(p.id, p.repo_dir, `refs/heads/${branch}`, runs).then(
        () => showReleases(),
        (err) => console.error(`Last green of ${p.name} failed:`, err),
      );
  },
  mandate: (from, person, key, title, quiet, link, parts) => mandateAlert('CI health', from, person, key, title, link, quiet, parts),
  wake: (ticketId, text, fyi, run) => dispatchedRun(ticketId, text, fyi, run),
  home: () => store.getProject(alertScheme(0)),
  kitHeard: (p, file, run) => kitUi.heard(p, file, run),
  // Wakes (a red on main, any trigger, #774/#968; a problem that rings, #983) or held mail (back to green) for the scheme's Taskmaster.
  // The CI-red judge's one act (#1503): log-only turns every Taskmaster wake and mail from CI health into a retro-log line.
  tell: judged<[Project, string, boolean | undefined, number[] | undefined], boolean | number>(
    'ci-red',
    'tell',
    (project, text, wake, people) => {
      const to = taskmastersFor(store, project.id, people);
      if (!to.length) return false;
      // One wake per problem (a cold context each, and each would start its own fix minion): the first person's Taskmaster; the others get held mail.
      let sent = false;
      to.forEach((coordinator, i) => {
        try {
          if (!wake || i > 0) runner.leaveMail(coordinator.id, APP_NAME, i > 0 ? `${text}\n(${store.getTicket(to[0].id)?.title ?? 'Another Taskmaster'} was woken for this; check list_tickets for a fix minion before starting one.)` : text);
          else runner.send(coordinator.id, APP_NAME, text, [], runner.isOverlord(coordinator) ? { everyone: true } : {});
          if (i === 0) sent = true; // the wake itself; the others only get mail
        } catch (err) {
          console.error(`CI health: telling Taskmaster #${coordinator.id} failed:`, err);
        }
      });
      if (!sent) return false;
      if (!wake) return true;
      // The chat entry the wake became (the CI page links to it, #992); true if it can't be found.
      return store.lastEventOf(to[0].id, 'user_message')?.id ?? true;
    },
    () => true,
    judgeNote((project) => project.id),
  ),
  // A red's fix minion (#1074): its branch tip once its own commits (since it started) are in `sha`, GitHub's main.
  // shortcut: reads the scheme's clone, so a PR-merging scheme whose clone lacks GitHub's tip starts no re-run until it fetches; add a fetch if one does.
  shipped: (p, t, sha) => (p.repo_dir && t.branch ? fixShipped(p.repo_dir, t.branch, Math.floor(t.created_at / 1000), sha) : Promise.resolve(null)),
  // #1491: a red's fixer by its shipped commit; the same clone, so a PR-merging scheme is seen once its clone has fetched.
  touched: (p, branch, files, since) => (p.repo_dir ? touchedSince(p.repo_dir, branch, files, since) : Promise.resolve([])),
  held: (id, note) => {
    const t = store.getTicket(id);
    if (!t || t.status === 'closed') return;
    if (note) store.updateTicket(id, { state: 'outside', note: note.slice(0, 60) });
    else if (t.state === 'outside') store.updateTicket(id, { state: null, note: null });
    runner.broadcastTicket(id);
  },
  dismiss: (id, text) => runner.ciGreen(id, text),
});
runner.ciHold = (id) => {
  const held = ciHealth.hold(id);
  const t = held ? store.getTicket(id) : null;
  // Only as its deploy goes live, not at every close_self or turn end: two extra looks per scheme cost API calls.
  if (t?.state === 'pending-deploy') ciHealth.soon(t.project_id);
  return held;
};
if (!BOOT_CHECK) ciHealth.start();
// Handed-off lands (#706): the server reports each once its land.sh ends, with no turn on a clean land (src/land.ts).
// Fast mode's testing behind (#1017, src/fast-mode.ts): the full suite on main after fast lands, in each fast scheme.
const recordFlakes = (projectId: number, ticketId: number | null, commit: string | null, output: string) => {
  const found = unseenFlakes(store, projectId, ticketId, Date.now(), parseFlakes(output));
  if (found.length) store.addFlakeEvents(projectId, ticketId, commit, Date.now(), found);
};
const fastMode = new FastMode({
  flakes: (id, sha, output) => recordFlakes(id, null, sha, output),
  // And Citadel's own scheme, whose quick trains (tools/land/quick.sh) owe the full suite a run behind them (#2244): its land state is this checkout's.
  schemes: () => {
    const own = deployState ? ownScheme()?.id : undefined;
    return store
      .listProjects()
      .filter((p) => (p.land_mode === 'fast' || p.id === own) && p.repo_dir)
      .map((p) => ({ id: p.id, repo: p.repo_dir!, ...(p.land_mode !== 'fast' && deployState ? { quick: deployState } : {}) }));
  },
  get: (k) => store.getSetting<FastState>(k) ?? undefined,
  set: (k, v) => store.setSetting(k, v),
  jobs: new HostJobs(() => runner.units),
  dir: (id) => join(DATA_DIR, 'run', 'fast-mode', String(id)),
  // As the lander's land ran (its person's GitHub login), with no Citadel token of its own: it calls no tools, and a fresh one would log a live turn out (#225).
  env: (id, ticketId) => {
    const t = (ticketId != null ? store.getTicket(ticketId) : null) ?? store.getOverlord(id);
    return t ? runner.hostEnv(t, '') : turnEnv(process.env);
  },
  ticketOf: (id, n) => store.getTicketByNumber(id, n)?.id ?? null,
  numberOf: (id) => store.getTicket(id)?.number ?? null,
  tell: (id, text) => runner.send(id, APP_NAME, text),
  taskmaster: tellHome,
  green: (id, sha) => {
    const p = store.getProject(id);
    if (p?.repo_dir)
      lastGreen.note(id, p.repo_dir, 'refs/heads/main', [{ head_sha: sha, workflow_id: 0, status: 'completed', conclusion: 'success', created_at: new Date().toISOString(), file: 'land.sh --verify' }]).then(
        () => showReleases(),
        (err) => console.error(`Last green of ${p.name} failed:`, err),
      );
  },
});
if (!BOOT_CHECK && !PREVIEW) every('fast mode', 30_000, () => fastMode.tick());
if (!BOOT_CHECK && !PREVIEW) every('urgent fixes', 60_000, () => urgentFixes.tick());
// A flake fix has to prove it held (#1120, src/flake-fixes.ts): the retro log's flake lines counted, the third sighting in 7 days
// starting one minion, and a fix held after 50 clean runs on the desktop. The minion runs for the scheme's owner, like a schedule's.
const flakeFixes = new FlakeFixes({
  store,
  sharedDir: (id) => projectSharedDir(DATA_DIR, id),
  start: judged<Parameters<FlakeFixDeps['start']>, ReturnType<FlakeFixDeps['start']>>(
    'flake-counter',
    'start',
    async (project, brief) => {
      const { id } = await newMinion(project, { title: brief.title, props: { type: 'bug' }, model: brief.model, effort: brief.effort }, APP_NAME);
      store.updateTicket(id, { person_id: project.owner_id ?? null });
      runner.emit(id, 'note', { text: 'Started by the flaky-test rule (a third sighting in 7 days, or a held fix that flaked again): the Test health tab shows its owner, age and clean runs.' });
      await heldStarts.start({ ticket: id, from: APP_NAME, message: brief.message, opts: { brief: true } }, () => runner.send(id, APP_NAME, brief.message, [], { brief: true }));
      return { id };
    },
    async () => ({ id: -1 }),
    judgeNote((project) => project.id),
  ),
  wake: judged<[Project, string], boolean>(
    'flake-counter',
    'wake',
    (p, text) => {
      tellHome(p.id, text);
      return !!store.getOverlord(p.id);
    },
    () => true,
    judgeNote((p) => p.id),
  ),
  runs: (p, branch) => ciHealth.workflowRuns(p, 'flake-proof.yml', branch),
  jobs: (p, run) => ciHealth.runJobs(p, run),
  front: (p, ticketId, reason) => shipFirst({ store, releases, waits }, p.id, ticketId, { name: 'The broken-test rule', taskmaster: true }, reason),
  evidence: async (p, branch, file, at) => {
    const slug = repoSlug(p.repo_url);
    return slug && p.repo_dir ? ciEvidence(slug, githubOf(p.repo_dir), branch, file, at) : null;
  },
  shipOutput: async (p, branch) => {
    const t = store.ticketByBranch(branch, p.id);
    return t ? { ticketId: t.id, output: await readFile(landings.log(t.id), 'utf8') } : null; // no log: ingest keeps the row without an error
  },
});
if (!BOOT_CHECK && !PREVIEW) every('flake fixes', 5 * 60_000, () => flakeFixes.tick(store.listProjects().filter((p) => p.repo_dir)));
const shipApps = shipDeploys({ store, landings, services, autoDeploy, startDeploy: (row, by, uid) => startDeploy(app, row, by, null, uid) });
const shipLane = new ShipLane({
  store,
  busy: (id) => runner.busy(id),
  heldFor: (id) => runner.heldFor(id),
  shipping: (id) => landings.hasHandoff(id),
  claimPassed: (projectId, passed, why, author) => runner.claimPassed(projectId, passed, why, author),
  wake: (id, text) => {
    if (store.getTicket(id)?.state === 'parked') store.updateTicket(id, { state: null });
    runner.send(id, APP_NAME, text, [], {}, runner.isRunning(id));
  },
  leaveMail: (id, author, text) => runner.leaveMail(id, author, text),
  broadcast,
  // The first sweep runs a minute after boot, once app is set.
  armed: (id, fallback, started) => fireArmed(app, id, SHIP_LANE, fallback, started),
});
// Not in a preview or a dev copy: they name the live worktrees, and wake nobody.
if (!runner.noTurns) setInterval(() => void shipLane.sweep().catch((err) => console.error('The ship-script lane:', err)), 60_000).unref();
const landHandoffs = new LandHandoffs({
  landings,
  store,
  runner,
  hereNow: (id) => !runner.busy(id) && !schemePause(store, store.getTicket(id)?.project_id ?? 0) && runner.turnLine.hereNow(id),
  from: APP_NAME,
  requeue: (id, h, output) => requeueShip(app, id, h, output), // app is set by the time a land ends
  shippedAnyway: (id, h) => shippedAnyway(app, id, h, (commit) => waiters.shipState(id, commit)),
  flakes: (id, output) => {
    const t = store.getTicket(id);
    if (t) recordFlakes(t.project_id, id, /main is now at ([0-9a-f]{7,40})/.exec(unquoted(output))?.[1] ?? null, output);
  },
  redOwner: (id, output) => mainRedOwnedLine(output, redOwners(store, mainRedFixes(), id)),
  failed: (id) => {
    runner.places.refused(id, true);
    const run = landings.lastLook(id);
    if (run) recordFailure(store, id, run.output, run.code);
  },
  landed: (id, commit) => {
    runner.urgent.done(id);
    runner.startNow.end(id);
    runner.holderShipped(id, commit);
    // A front-end ship can be live by now. Another scheme's is once it is on its main, or its apps' deploy is live (the deploy's end passes it on).
    // shortcut: one whose deploy failed passes on at Citadel's next go-live; make the claim ask the deploy when another scheme keeps claims.
    void waiters
      .elsewhere(id)
      .then(async (other) => (other && (await shipApps.apps(id)).length ? null : passLiveClaims()))
      .catch((err) => console.error('Passing on the claims of a ship failed:', err));
    const t = store.getTicket(id);
    if (t && (store.getProject(t.project_id)?.land_mode === 'fast' || fastMode.quick(t.project_id))) void fastMode.landed(t.project_id, id, commit);
  },
  learned: (id, h) => {
    const t = store.getTicket(id);
    const run = landings.lastLook(id);
    // First: nothing below may cost a ship its row. One whose push to origin failed is handed off again, and finishes then.
    if (t && !(run?.code != null && landResult(run.output, run.code).kind === 'unpushed')) void untilSaved(() => store.shipWords.landed(t));
    if (t && h.learned !== undefined) void untilSaved(() => queueLesson(store, DATA_DIR, t, h.learned!, h.touched ?? [], 'land', (text) => void tellTaskmaster(app, t, text, false, true, 'fyi', true).catch((e) => console.error(`Ship lessons repeat alert failed: ${e?.message ?? e}`))));
    if (t && faultsIn(h.reason)) void untilSaved(() => addShipLessons(store, DATA_DIR, t.project_id)); // its weekly run reads the faults ships left too (#2926)
  },
  runnersBack: (id, reason, starved) => {
    const project = store.getProject(store.getTicket(id)?.project_id ?? 0);
    if (!project || !repoSlug(project.repo_url ?? null) || !runnerLabel(project.name)) return false;
    addRunnerWaiter(store, id, reason, outbox, starved ? Date.now() : undefined);
    const run = landings.lastLook(id); // CI gave no verdict: parked till runners are back, still a failed try (#1375)
    if (run) recordFailure(store, id, run.output, run.code);
    runner.places.refused(id, true);
    return true;
  },
  liveAlready: async (id) => (await waiters.pendingLive()).includes(id),
  // A stay_open land with waiting_on wakes its minion once live (#942), through wake_when_live's waiter.
  wakeWhenLive: async (id, commit, text) => {
    const full = commit && (await waiters.resolve(commit, store.getProject(store.getTicket(id)?.project_id ?? 0)?.repo_dir ?? null));
    return waiters.add(id, full || null, text, true);
  },
  askTaskmaster: (id, text) => {
    const t = store.getTicket(id);
    if (t) void tellTaskmaster(app, t, text, false, true, 'ask', true).catch((e) => console.error(`Ship room ask failed: ${e?.message ?? e}`));
  },
  buildOwner: (id, n) => store.getSetting<number>(buildOwnerKey(store.getTicket(id)?.project_id ?? 0, n)) ?? null,
  ...shipApps,
});
// The minions the server is landing for (#727): working, in the views. Synced again after the poll, since settling a
// land sends its row before the hand-off is marked settled.
const serverWork = serverWorkWatch(
  () => landings.handoffs(),
  (id) => {
    runner.broadcastTicket(id);
    // Its ship ended, whether or not its minion stays open (#2991): what is armed or chained on it starts, or is held (#2912).
    if (landings.hasHandoff(id)) return;
    waiters.prs.forget?.();
    void waiters.check().catch((err) => console.error('Checking waiters after a ship failed:', err));
  },
);
// A turn's start asks fresh: one stat on that minion's own folder, not the list.
runner.serverWork = (id, fresh) => (fresh ? (landings.hasHandoff(id) ? { kind: 'land' as const } : null) : (serverWork.of(id) ?? minionJobs.work(id)));
runner.shipInLine = (id) => shipInLine(landings, id);
// Every ship line, for the time log's record of each ship (#1992): Citadel's as last polled, every other scheme's read now.
const shipTrail = new ShipTrail({
  store,
  landings,
  lines: () => everyLine({ store, own: ownScheme()?.id ?? null, line: waits.line, ticketFor: (label) => waits.ticketFor(label) }),
});
// Two seconds at most: a slow disk under one scheme's line must not hold up every scheme's ship reports.
const trailPoll = () => Promise.race([shipTrail.poll().catch((err) => console.error(`[ship trail] ${thrown(err).message}`)), sleep(2000, undefined, { ref: false })]);
if (!BOOT_CHECK && !PREVIEW) every('land hand-offs', 5_000, async () => (await landings.pending(), serverWork.sync(), await trailPoll(), serverWork.sync(), await landHandoffs.poll(), serverWork.sync()), undefined, { overlap: true });
// Was a blocking scan at each start, before the listen (#1463).
if (!BOOT_CHECK && !PREVIEW) every('pool jobs prune', 24 * 3600_000, () => store.poolPrune(Date.now() - RUNNER_POOL.keepMs, RUNNER_POOL.measure.runs), 15 * 60_000);
if (!BOOT_CHECK && !PREVIEW) every('landings prune', 24 * 3600_000, () => landings.prune(), 10 * 60_000);
if (!BOOT_CHECK) {
  every('deploy watch', 60_000, () => deployWatch!.tick(), 0);
}
// Incident timelines (#1145): the server down, the ship line still 15 min, a burst of red CI runs make one read-only
// timeline per incident in Citadel's shared reports/, and an ask to the Taskmaster to start a research minion on it.
const ownGithub = (p: Project) => (p.repo_dir ? githubOf(p.repo_dir) : undefined);
const incidents = new Incidents({
  store,
  bootAt: BOOT_AT,
  line: () => waits.line,
  jobs: () => {
    const p = ownScheme();
    return p ? (ciHealth.recent.get(p.id) ?? []) : [];
  },
  sources: {
    dbPath: join(DATA_DIR, 'coordinator.db'),
    deploys: (from, to) => readDeploys(import.meta.dirname, from, to),
    journal: (from, to) => readJournal(from, to),
    ci: async (from, to) => {
      const p = ownScheme();
      const slug = p && repoSlug(p.repo_url);
      if (!p || !slug) throw new Error('no scheme runs this server');
      return readCiRuns(ghGet, slug, ownGithub(p), from, to);
    },
  },
  write: async (name, text) => {
    const p = ownScheme();
    return p ? writeReport(join(projectSharedDir(DATA_DIR, p.id), 'reports'), name, text) : null;
  },
  tell: (text) => {
    const p = ownScheme();
    const tm = p && store.getOverlord(p.id);
    if (!tm) return false;
    runner.send(tm.id, APP_NAME, text, [], runner.isOverlord(tm) ? { everyone: true } : {});
    return true;
  },
});
if (!BOOT_CHECK && !PREVIEW) {
  incidents.boot();
  every('incidents', 60_000, () => incidents.tick(), undefined, { overlap: true });
}
// GitHub artifact sweep (#657): weekly, every scheme's repo keeps its newest few artifacts of each kind (src/artifact-sweep.ts).
const artifactSweep = new ArtifactSweep(store, { as: (p) => (p.repo_dir ? githubOf(p.repo_dir) : undefined), log: (line) => console.log(line) });
// The server's GitHub polls each 10 min (#1722: ghGet, ghPost and the long heavy jobs; not one-off calls such as the
// artifact sweep's deletes): the login's hour is shared with land.sh and every turn, so the journal says what the
// server spent when "API rate limit exceeded" comes back. Restarts are often, so not hourly, and SIGTERM logs the rest.
const logGhTally = (when: string) => {
  const r = ghTally.report();
  if (r) console.log(`github: ${when} ${r}`);
};
if (!BOOT_CHECK) every('github tally', 10 * 60_000, () => logGhTally('last 10 min'));
// Under LOW_QUOTA calls left in the server login's hour, Citadel's Taskmaster hears once that hour (#2511); rate_limit is free.
const quotaWatch = new GhQuotaWatch();
if (!BOOT_CHECK && !PREVIEW)
  every('github quota', 2 * 60_000, async () => {
    // Only once someone can hear it: a warning with no Taskmaster to take it would spend the hour's one telling.
    const home = ownScheme();
    if (!home || !store.getOverlord(home.id)) return;
    const text = quotaWatch.check(await ghRate(undefined));
    if (text) tellHome(home.id, text);
  });
if (!BOOT_CHECK)
  every('artifact sweep', 60 * 60_000, async () => {
    if (await pressure.gate('artifact sweep')) await artifactSweep.tick();
  });
// The CI desktop's load (#534): the runner agents' samples and CI health's jobs become a verdict per PC; one that
// holds is a quiet Mandate item for every admin, cleared when it ends.
const repoTools = new RepoToolsReader(store);
const ciLoad = new CiLoad(store, {
  jobs: () => store.listProjects().map((project) => ({ project, jobs: ciHealth.recent.get(project.id) ?? [] })),
  hosts: () => machines.runnerHosts(),
  mandate: (project, person, key, title) => mandateAlert('CI load', project, person, key, title, undefined, true),
});
// Each Windows runner agent's last word on its CI tools from its stored samples (#2576), as MSVC's above: a scheme's job
// mustn't reach a bare box in the pool's first looks after a restart.
for (const [id, found] of toolsWords(store.runnerLoadSince(Date.now() - 15 * 60_000))) ciLoad.tools.set(id, found);
if (!BOOT_CHECK) ciLoad.start();
// Every 15 s, ShipWatch reads every repo's CI jobs for the runner pool, and the runners on a ship run's job, so a PC
// running one makes room for it in its minion workers (src/ci-ships.ts, machines.shipsThere).
// The agents' samples name their runners' repos; a scheme whose self-hosted jobs ran today counts too, for an agent that sends none.
const runnerRepos = () =>
  [
    ...ciLoad.runnerRepos(),
    // Before any job of its ran on one (the runner pool, Build 11): a scheme a machine lends CI, so its queued jobs are read.
    ...store
      .listProjects()
      .filter((p) => store.listMachines().some((m) => lendsCi(store, m, p)))
      .map((p) => repoSlug(p.repo_url) ?? ''),
    ...store
      .listProjects()
      .filter((p) => ciHealth.recent.get(p.id)?.some((j) => j.labels?.includes('self-hosted')))
      .map((p) => repoSlug(p.repo_url) ?? ''),
  ].filter(Boolean);
const schemeOf = (repo: string) => store.listProjects().find((x) => x.repo_dir && repoSlug(x.repo_url)?.toLowerCase() === repo.toLowerCase());
const asScheme = (repo: string) => {
  const p = schemeOf(repo);
  return p ? githubOf(p.repo_dir!) : null;
};
// Windows test runs' room on a PC, and whether a quiet PC lending a repo CI has a suite's room (src/heavy-place.ts, #2120).
const heavyPlacer = new HeavyPlacer({
  owner: (id, job) => machines.runTicket(id, job),
  fits: (id, size, ticket) => {
    // Its whole count: no limit of a kind's applies to one asked as a GPU job.
    const room = schedGate.free(id, 'gpu', ticket);
    return room && fitsIn(room, size);
  },
  quiet: (repo) => {
    const p = schemeOf(repo);
    if (!p) return [];
    const ids = new Set([...machines.runnerMachines('windows'), ...machines.runnerMachines('linux')].map((m) => m.id));
    // The schemes with a CI job waiting: it goes to a PC that serves its scheme before a helper's suite does.
    const waiting = store
      .schedJobs({ since: Date.now() - 86_400_000, kind: 'ci', open: true }, 5000)
      .filter((r) => r.started_at === null)
      .flatMap((r) => store.getProject(r.project_id ?? -1) ?? []);
    return store
      .listMachines()
      .filter((m) => ids.has(m.id) && lendsCi(store, m, p) && !machines.shipsAtWorker(m.id) && !waiting.some((w) => lendsCi(store, m, w)))
      .map((m) => m.id);
  },
  now: Date.now,
  log: (line) => console.log(line),
});
if (!BOOT_CHECK) every('heavy job leases', 15_000, () => heavyPlacer.expire());
// Each CI machine's pause and its owner's busy spells (Build 11 P4, src/owner-busy.ts): the pool starts nothing new on one
// that is paused or whose owner is in a game or working it hard, and says why in the job's reason.
const noticesStarted = Date.now();
/** Whether any CI job, build, GPU job or minion turn of Citadel's runs or starts on a machine. */
const machineRuns = (id: number) => runnerPool.bookedOn(id, 'windows', ciLoad.runnerThreads(id)) + runnerPool.bookedOn(id, 'linux', ciLoad.runnerThreads(id)) > 0 || store.machineJobs({ machine: id, states: ['starting', 'running'] }, 1).length > 0 || runner.turnLine.used(id) > 0;
// The test boxes Citadel makes on lent PCs: held while their PC is, and shut down only once idle (#3162).
const testBoxes = new TestBoxes({
  store,
  now: Date.now,
  startedAt: () => noticesStarted,
  use: (id) => ownerBusy.use(id),
  // Its screen too: a turn with its Windows tools open or waiting there, one booked and not there yet, and a Set up or Test.
  inUse: (id) => boxInUse({ runs: machineRuns(id), atScreen: machines.screenBusy(id, 0), screenHeld: schedGate.screensHeld().has(id), roles: store.machineRoles(id) }),
});
const ownerBusy = new OwnerBusy({
  store,
  now: Date.now,
  // The Windows sample first: that is where the person is; a Linux one stands in on a plain Linux PC.
  sample: (id) => ciLoad.newest(id, 'windows') ?? ciLoad.newest(id, 'linux'),
  owner: (id) => store.getUser(store.getMachine(id)?.owner_id ?? -1)?.name ?? 'its owner',
  vm: (id) => {
    const m = store.getMachine(id);
    return !!m && isVm(m);
  },
  // CI's books there aren't its owner's own programs: Windows reads its runners at about 0 (#2382).
  ci: (id, os) => runnerPool.bookedOn(id, os, ciLoad.runnerThreads(id)),
  // F4: its agent keeps the PC awake while a CI job, a build, a GPU job or a minion turn of Citadel's runs there.
  running: machineRuns,
  boxHold: (id) => testBoxes.boxHold(id),
});
// What each PC can take now, for the pool, the scheduler and the builds lane (src/pool-sight.ts holds the rules).
const pcSight = poolSight({
  store,
  machines,
  removing: (id) => machineCopies.removing(id),
  load: ciLoad,
  owner: ownerBusy,
  disk: (id) => diskSaid(id),
  // Read when asked: the pool takes poolPcs, and is made further down.
  pool: { line: () => runnerPool.view().line, quietSince: (id) => runnerPool.quietSince(id) },
  turnSize: (id) => runner.turnLine.size(id),
  has: machineHas,
  now: Date.now,
});
const { poolPcs, buildPc } = pcSight;
// A build or GPU job waiting for room is asked again this often, and so is the turn line: room opens as CI, turns and the owner's own use end.
const ROOM_AGAIN_MS = 10_000;
if (!BOOT_CHECK)
  every('waiting machine jobs', ROOM_AGAIN_MS, () => {
    const queued = store.machineJobs({ states: ['queued'] }, 1000);
    // The pool's pass feeds the owner-busy watch only where CI is on: a PC lending only builds is read here, or a spell would never end.
    for (const m of store.listMachines()) {
      if (m.owner_id === null || !buildsRole(m.id)?.on || ciRole(m.id)) continue;
      const sizes = queued.filter((j) => j.go === 'builds' && j.machine_id === m.id).map(buildThreads);
      ownerBusy.look(m.id, Math.max(RUNNER_POOL.sizes.ci, ...sizes) * BUSY.memPerThreadGb);
    }
    for (const id of new Set(queued.map((j) => j.machine_id))) jobs.pump(id);
    runner.turnLine.pump();
  });
machines.held = (id) => ownerBusy.held(id);
const youtube = new YouTubeReads({
  dir: join(DATA_DIR, 'youtube'),
  store,
  online: (id) => machines.isOnline(id),
  held: (id) => ownerBusy.held(id),
  send: (id, msg) => machines.sendSetup(id, msg),
});
machines.selfCheck = (id) => poolWatch.check(id);
// Through the scheduler, a minion's Windows tools hold a VM's screen from their first call (Plot 13 S3); a call
// while a CI desktop job is on it hears which job and for how long so far.
machines.screens = {
  take: ({ machineId, key, projectId, ticketId }) => {
    // Beside its own Windows run going there it takes no more room: the run's threads hold it (#3062).
    const ownRun = ticketId !== null && heavyPlacer.on(machineId).some((r) => r.startedAt !== null && r.ticket === ticketId);
    const why = schedGate.ask([{ kind: 'screen', key, machine: machineId, scheme: projectId, size: ownRun ? 0 : 1, since: Date.now() }]).get(key) ?? null;
    if (!why) return null;
    // Who holds the screen: a CI desktop job, or another minion's tools (held until its turn ends), with how long so far.
    const on = store.schedJobs({ since: Date.now() - 3 * 86_400_000, open: true }, 5000).find((r) => r.machine_id === machineId && r.started_at !== null && r.key !== key && (r.kind === 'screen' || (r.kind === 'ci' && schedScreen(r))));
    const min = on ? Math.max(1, Math.round((Date.now() - on.started_at!) / 60_000)) : 0;
    const busy = !on ? `${why}.` : on.kind === 'ci' ? `a CI desktop job (${on.key}) has been on it for ${min} min, and holds it until it ends.` : `another minion's Windows tools have held it for ${min} min, until that minion's turn ends.`;
    return `The screen on ${store.getMachine(machineId)?.name ?? 'that machine'} is busy: ${busy} Nothing was run. Try this call again in a few minutes, or ask for another Windows machine.`;
  },
};
// Build 11 P5 (src/runner-fallback.ts): a pool job no machine could take for 10 minutes moves on: a public repo's to
// GitHub's runners, a private repo's Windows job too while under 80% of the included minutes, a private repo's Linux job
// to perigee; the scheme's Taskmaster hears once. A preview or boot check never restarts a run.
const poolGh =
  (as: GithubEnv): Gh =>
  async (method, path, body) => {
    if (method === 'GET') return ghGet(path, null, as, true); // decides on a run's state now: restart, cancel
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(body ?? {}))
      if (v && typeof v === 'object') for (const [k2, v2] of Object.entries(v)) fields[`${k}[${k2}]`] = String(v2);
      else fields[k] = String(v);
    return { ...(await ghPost(path, as, fields)), body: null };
  };
// Each ended dispatched run's minutes, counted once (src/runner-fallback.ts actionsMinutes).
const poolCounted = new Map<string, number>();
// Whether a repo is public, read with its scheme's login; null when GitHub couldn't say.
const repoPublic = async (repo: string): Promise<boolean | null> => {
  const as = asScheme(repo);
  const r = as === null ? null : await ghGet(`repos/${repo}`, null, as).catch(() => null);
  const pr = r?.status === 200 ? (r.body as { private?: unknown } | null)?.private : undefined;
  return typeof pr === 'boolean' ? !pr : null;
};
const publicRead = new Map<string, { at: number; pub: boolean | null }>();
const poolFallback = new Fallbacks({
  now: Date.now,
  isPublic: repoPublic,
  // The owner's minutes over every repo of theirs a scheme has, each read with its own scheme's login.
  minutes: (repo) => {
    const owner = repo.split('/')[0].toLowerCase();
    const repos = [...new Set(store.listProjects().map((p) => repoSlug(p.repo_url)?.toLowerCase() ?? ''))].filter((r) => r.split('/')[0] === owner);
    const since = `${new Date().toISOString().slice(0, 7)}-01`;
    return actionsMinutes(
      (r) => {
        const as = asScheme(r);
        return as === null ? null : poolGh(as);
      },
      repos,
      since,
      poolCounted,
    );
  },
  // Private repos' Linux jobs: a one-job runner in a rootless podman container in citadel-heavy's slot, with the scheme
  // owner's login minting its config; the config goes only into the container's environment.
  perigee: perigeeRunner({
    pressure: () => readPressure(),
    jit: async (repo, name, labels) => {
      const as = asScheme(repo);
      if (as === null) throw new Error('no scheme reads its repo');
      const r = await ghSend('POST', `repos/${repo}/actions/runners/generate-jitconfig`, as, { name, runner_group_id: 1, labels, work_folder: '_work' });
      const b = r.body as { encoded_jit_config?: unknown; runner?: { id?: unknown } } | null;
      const id = Number(b?.runner?.id);
      if (r.status !== 201 || typeof b?.encoded_jit_config !== 'string' || !Number.isSafeInteger(id)) throw new Error(`GitHub answered ${r.status} for a runner config`);
      return { id, config: b.encoded_jit_config };
    },
    run: (name, config) => {
      const P = FALLBACK.perigee;
      const args = ['podman', 'run', '--rm', '--name', name, '--cpus', String(P.cpus), '--memory', P.memory, '--pull', 'missing', '-e', 'ACTIONS_RUNNER_INPUT_JITCONFIG', P.image, '/home/runner/run.sh'];
      const env = { ...turnEnv(process.env), CITADEL_HEAVY_DIR: join(DATA_DIR, 'projects', '.heavy'), CITADEL_HEAVY_WHO: 'CI fallback', ...PERIGEE_HEAVY, ACTIONS_RUNNER_INPUT_JITCONFIG: config };
      const done = new Promise((end) => execFile(join(import.meta.dirname, 'tools', 'citadel-heavy'), args, { env, maxBuffer: 1 << 24 }, (e) => end(e ? 1 : 0)));
      return { done, stop: () => execFile('podman', ['stop', '-t', '10', name], { timeout: 60_000 }, () => {}) };
    },
    runner: async (repo, id) => {
      const as = asScheme(repo);
      if (as === null) return null;
      const r = await ghGet(`repos/${repo}/actions/runners/${id}`, null, as);
      if (r.status === 404) return null;
      if (r.status !== 200) throw new Error(`GitHub answered ${r.status}`);
      const b = r.body as { busy?: unknown; status?: unknown } | null;
      return { busy: b?.busy === true, online: b?.status === 'online' };
    },
    remove: async (repo, id) => {
      const as = asScheme(repo);
      if (as !== null) await ghSend('DELETE', `repos/${repo}/actions/runners/${id}`, as);
    },
    log: (line) => console.log(line),
  }),
  github: async (repo, run) => {
    const as = asScheme(repo);
    return as === null ? { ok: false, why: 'no scheme reads its repo' } : restartOnGithub(poolGh(as), repo, run);
  },
  tell: (repo, text) => tellHeld(repo, text),
  log: (line) => console.log(line),
  // Plot 13 S6: switched on, a job isn't sent to GitHub while a ship's tests wait for a slot there or the account is full.
  githubBusy: (repo, ship) => (outsideOn(store) ? githubTally.busy(repo, ship) : null),
  told: { load: () => store.poolFallbackTold(), save: (all) => store.poolFallbackSaveTold(all) },
});
poolWaiting = (slug, run) => poolFallback.waiting(slug, run);
poolJobWaiting = (slug, id) => poolFallback.jobWaiting(slug, id);
poolShipWaiting = (slug) => poolFallback.shipWaiting(slug);
// The runner pool, watching only (Build 11 P1, src/runner-pool.ts): each look's self-hosted jobs go in its books
// (pool_jobs) and its line, and it logs where it would start each. Nothing on any PC changes until P3 turns it on.
// Whether a scheme builds Rust, which on Windows links with MSVC (#2390): a Cargo.toml at its repo's root, looked at off the
// server's thread at most every 10 minutes. Not known yet (its first look): taken as Rust, so no build is sent where it can't link.
// shortcut: Rust only; a C++ scheme (CMake, MSBuild) needs MSVC too, so add its marker here when one is on the pool.
const rustSeen = new Map<number, { rust: boolean; at: number }>();
const rustLooking = new Set<number>();
const buildsRust = (p: Project): boolean => {
  if (!p.repo_dir) return false;
  const seen = rustSeen.get(p.id);
  if ((!seen || Date.now() - seen.at > 10 * 60_000) && !rustLooking.has(p.id)) {
    rustLooking.add(p.id);
    void stat(join(p.repo_dir!, 'Cargo.toml'))
      .then(
        () => true,
        () => false,
      )
      .then((rust) => {
        rustSeen.set(p.id, { rust, at: Date.now() });
        rustLooking.delete(p.id);
      });
  }
  return seen?.rust ?? true;
};
// Each runner agent's disk budget (friends' PCs F3): the CI role's disk_gb cap (or DISK's default, sized from what its pools and worker need, #2528) and what the rest of Citadel's holds there. Defined here, after ciLoad and workers.
const diskSaid = (id: number): DiskSaid => ({
  windows: ciLoad.fresh(id, 'windows'),
  linux: ciLoad.fresh(id, 'linux'),
  worker_gb: workers.diskGb(id),
  worker_cap_gb: workers.diskCapGb(id),
  peaks: ciLoad.peaksRead && { windows: ciLoad.poolPeak(id, 'windows'), linux: ciLoad.poolPeak(id, 'linux') },
});
const sendDisk = () =>
  machines.sendDisk((id, os) => {
    const ci = store.machineRoles(id).find((r) => r.role === 'ci');
    return ci?.on ? diskBudget(diskSaid(id), ci.caps.disk_gb, os) : null;
  });
if (!BOOT_CHECK) {
  // Agents that connect before the peaks are read are told no default cap yet, then the real one here.
  const readPeaks = () =>
    ciLoad
      .readPeaks()
      .then(sendDisk)
      .catch((err) => console.error("Reading the pool folders' peaks and sending the disk caps failed; tried again in 5 minutes:", err));
  sendDisk();
  void readPeaks();
  every('runner disk budget', 5 * 60_000, () => (ciLoad.peaksRead ? sendDisk() : readPeaks()));
}
// Friends' PCs F2 (src/machine-notices.ts): each machine's owner hears by push and a Home line when their PC needs them,
// and each switched-on role's self-test runs once a day at an idle moment. Never through a scheme or its Taskmaster.
machines.notices = new MachineNotices({
  store,
  startedAt: noticesStarted,
  here: (id) => machines.isOnline(id) || !!machines.runnerHost(id, 'windows') || !!machines.runnerHost(id, 'linux') || workers.here(id),
  held: (id) => ownerBusy.held(id),
  // A test box is shut down while its PC is held (src/test-box.ts TestBoxes): no away push for that.
  hostHold: (id) => testBoxes.hold(id),
  hostHeldAt: (id) => testBoxes.heldAt(id),
  signedOut: (id) => machines.signedOut(id),
  desktopOut: (id) => runnerPool.signedOut(id),
  // As the machine's status reads it (machines.ts statusFacts): a worker alone never moves last_seen_at.
  lastSeen: (m) => ((seen) => (seen ? Math.max(seen, m.last_seen_at ?? 0) : (m.last_seen_at ?? null)))(workers.view(m).seen),
  diskLow: (id) => (store.machineRoles(id).some((r) => r.role === 'ci' && r.on) ? lowDisk(diskUse(diskSaid(id), undefined).free) : null),
  workerFull: (id) => workers.atCap(id),
  workerHere: (id) => workers.here(id),
  reconnects: (id, since) => machines.reconnects(id, since),
  drops: (id, since) => machines.drops(id, since),
  copy: (id) => machines.strayCopy(id),
  // As F4's awake hold reads it (ownerBusy's running), and its owner neither busy nor holding it.
  idle: (id) => !machineRuns(id) && !ownerBusy.use(id).busy && !ownerBusy.held(id),
  test: (m, role, person) => machines.roleSetups?.start(m, role, 'test', person),
  push: (name, msg) => pusher.tell(name, msg),
  now: Date.now,
});
machines.notices.problems = new MachineProblems({
  store,
  views: () => machines.list(),
  facts: (id, now, was) => ((m) => (m ? machines.notices!.facts(m, now, was) : null))(store.getMachine(id)),
  ci: () => new Map(runnerPool.view().machines.map((m) => [m.id, m])),
  rust: (id) => ((p) => !!p && buildsRust(p))(store.getProject(id)),
  now: Date.now,
});
const noticesSweep = async () => {
  await machines.notices?.sweep();
  // A problem past its grace, or a start read since: no change to a machine tells the pages of those.
  if (machines.notices?.problems?.moved()) machinesChanged();
};
if (!BOOT_CHECK && !PREVIEW) every('machine notices', 60_000, noticesSweep, 120_000);
// The runner pool's backup for when GitHub's run lists lie (#2638): idle while they're right. A queue down is one note in
// each waiting ship's chat (no turn) and a wake for each of their schemes' Taskmasters at its start and its end.
const poolBackup =
  PREVIEW || BOOT_CHECK
    ? undefined
    : new PoolBackup({
        known: () => ciRuns.known(),
        status: actionsStatus,
        told: (what, refs, line) => {
          if (what === 'down') for (const r of refs) if (r.minion) runner.emit(r.minion, 'note', { text: line });
          for (const repo of new Set(refs.map((r) => r.repo))) tellHeld(repo, `Runner pool: ${line}`);
        },
        log: (line) => console.log(line),
      });
const runnerPool = new RunnerPool({
  scheme: (repo) => {
    const p = schemeOf(repo);
    if (p) void repoTools.look(p);
    return p ? { id: p.id, name: p.name, rust: buildsRust(p), tools: schemeTools(store, p.id) } : null;
  },
  first: () => liveSlug,
  machines: poolPcs,
  store,
  samples: (since) => ciLoad.runnerSamples(since),
  log: (line) => console.log(line),
  now: Date.now,
  // A preview runs on a copy of the data: it watches, and never starts a runner on a person's PC.
  ...(PREVIEW || BOOT_CHECK
    ? {}
    : {
        start: async (ask: { scheme: number; machine: number; os: 'windows' | 'linux'; slot: number; labels: string[]; job: number; again: number; standby?: string }) => {
          const project = store.getProject(ask.scheme);
          const machine = store.getMachine(ask.machine);
          if (!project || !machine) throw new Error('its scheme or machine is gone');
          return runnerSlots.start(project, machine, { os: ask.os, slot: ask.slot, labels: ask.labels, ...(ask.standby ? { standby: ask.standby } : { job: ask.job, again: ask.again }) });
        },
        // A standby giving way or the backup off (#2639): off GitHub while idle, which ends its runner.
        stop: (r: { scheme: number; name: string }) => {
          const project = store.getProject(r.scheme);
          if (project) void runnerSlots.cleanUp(project, r.name);
        },
        // The first look the backup is on after a restart: the standbys the last run left.
        sweep: (r: { scheme: number; before: number }) => {
          const project = store.getProject(r.scheme);
          if (project) void runnerSlots.dropStandbys(project, r.before);
        },
      }),
  ...(PREVIEW || BOOT_CHECK ? {} : { fallback: poolFallback }),
  gate: schedGate,
  // The profile model's facts: it sizes CI jobs and places them on every PC (#2543, #2672).
  model: () => poolWatch.model(),
  ...(poolBackup ? { backup: poolBackup } : {}),
});
// A PC whose desktop CI starts are refused for nobody signed in reads "Needs you to sign in" on its card (#2594).
machines.desktopOut = (id) => runnerPool.signedOut(id);
// The scheduler, watching only (Plot 13 S1): every place as it is now, for place() to say where it would have put each job.
function schedPlaces(): WatchPlace[] {
  const outside = outsideOn(store) ? { people: store.listUsers().map((u) => ({ id: u.id, name: u.name, login: claudeLink.linked(u.id) === 'linked' })), switches: { helpers: helpersOn(store), sessions: runner.cloud.on() } } : null;
  return pcSight.schedPlaces({ has: perigeeNeeds.has('host'), threads: hostCores(), room: perigeeMeter.room() }, outside);
}
const schedWatch = new SchedWatch({
  store,
  places: schedPlaces,
  first: () => store.listProjects().find((p) => liveSlug && repoSlug(p.repo_url)?.toLowerCase() === liveSlug.toLowerCase())?.id ?? null,
  // A CI job's needs are in its labels, which the pool's books keep.
  needs: (row) => {
    const p = row.kind === 'ci' && row.project_id !== null ? store.getProject(row.project_id) : null;
    const labels = p && store.poolLabels(row.key);
    if (!p || !labels) return null;
    const n = needsOf(JSON.parse(labels) as string[], p.name, buildsRust(p), schemeTools(store, p.id));
    return { os: n.os, screen: n.session, msvc: !!n.msvc, ...(n.tools ? { tools: n.tools } : {}) };
  },
  now: Date.now,
  log: (line) => console.log(line),
});
if (!BOOT_CHECK && !PREVIEW) every('sched watch', WATCH.everyMs, () => void schedWatch.tick(), 45_000);
// A Windows PC lending CI to a scheme installs the tools it picked (and MSVC for a Rust scheme) once its agent says they're
// missing (#2576; Cara, 2026-12-01: "Yes, every machine, by itself"): the agent runs the installers as SYSTEM (src/tool-install.ts).
if (!BOOT_CHECK && !PREVIEW)
  every(
    'ci tool installs',
    60_000,
    () => {
      for (const pc of poolPcs()) {
        const schemes = pc.schemes.flatMap((id) => {
          const p = store.getProject(id);
          return p ? [{ rust: buildsRust(p), tools: schemeTools(store, id) }] : [];
        });
        machines.toolInstalls.auto(pc.id, toInstall(pc.tools ?? null, schemes));
      }
    },
    90_000,
  );
// The profile model, watching the pool (#2542): beside each of its looks, where the model would have started each job.
const poolWatch = new PoolWatch({
  store,
  // Every PC lending CI is placed by the model since #2672; a test-box VM never is.
  on: (id) => {
    const m = store.getMachine(id);
    return !!m && !isVm(m);
  },
  scheme: (id) => {
    const p = store.getProject(id);
    return p ? { name: p.name, rust: buildsRust(p), tools: schemeTools(store, p.id) } : null;
  },
  now: Date.now,
  log: (line) => console.log(line),
});
// What each lent PC adds (friends' PCs F6): the nightly day books and the replay, on perigee's heavy slot.
const pcMeter = new PcMeter({
  store,
  schemes: () => store.listProjects().map((p) => ({ id: p.id, name: p.name, rust: buildsRust(p), tools: schemeTools(store, p.id), repo: repoSlug(p.repo_url)?.toLowerCase() ?? null })),
  machines: () => poolPcs().map((m) => ({ id: m.id, name: m.name, priority: m.priority, vm: !!(m.vm ?? m.session), schemes: [...m.schemes], cap: m.cap ?? m.limit, msvc: m.msvc ?? null, tools: m.tools ?? null, host: m.host, keep: m.keep, risk: poolWatch.model().risk(m.id) })),
  first: () => liveSlug,
  isPublic: repoPublic,
  db: join(DATA_DIR, 'coordinator.db'),
  run: async (ask) => {
    const dir = await mkdtemp(join(tmpdir(), 'pc-meter-'));
    try {
      const file = join(dir, 'ask.json');
      await writeFile(file, JSON.stringify(ask));
      const env = { ...turnEnv(process.env), CITADEL_HEAVY_DIR: join(DATA_DIR, 'projects', '.heavy'), CITADEL_HEAVY_WHO: 'Citadel', CITADEL_HEAVY_WHAT: `PC meter: replay ${ask.day}`, CITADEL_HEAVY_HERE: '1', CITADEL_HEAVY_JUDGE: '0' };
      const out = await new Promise<string>((ok, fail) =>
        execFile(join(import.meta.dirname, 'tools', 'citadel-heavy'), [process.execPath, join(import.meta.dirname, 'tools', 'pool-replay.ts'), file], { env, maxBuffer: 1 << 26 }, (e, stdout, stderr) => (e ? fail(new Error(`pool-replay: ${String(stderr).trim().slice(-500) || e.message}`)) : ok(String(stdout)))),
      );
      return JSON.parse(out) as ReplayResult;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  now: Date.now,
  log: (line) => console.log(line),
});
meterReady = pcMeter;
if (!BOOT_CHECK && !PREVIEW) every('pc meter', 3600_000, () => pcMeter.tick(), 20 * 60_000);
runnerSlots.onReport = (r) => runnerPool.onSlot(r);
// Citadel's jobs on GitHub's runners, per account, booked as they're seen (Plot 13 S6): the Jobs page's "n of 20 jobs".
const githubTally = new GithubTally({
  scheme: (repo) => schemeOf(repo)?.id ?? null,
  open: () => store.schedJobs({ since: Date.now() - 3 * 86_400_000, open: true }, 5000).filter((r) => r.kind === 'ci' && r.place === 'github'),
  book: (rows) => store.bookJobs(rows),
  now: Date.now,
});
const shipWatch = new ShipWatch({
  repos: runnerRepos,
  as: asScheme,
  onShips: (ships) => machines.setShips((host) => shipsOn(host, ships, ciLoad.runnersByPc())),
  first: () => liveSlug,
  openRuns: (repo) => runnerPool.openRuns(repo),
  ...(poolBackup ? { backup: poolBackup } : {}),
  pool: (sight) => {
    try {
      // Off, nothing is booked: the jobs it had open end, so the books and the Jobs page are as before S6.
      if (outsideOn(store)) githubTally.pass(sight.hosted ?? [], sight.repos);
      else githubTally.drop();
    } catch (err) {
      console.error(`GitHub tally: ${thrown(err).message ?? err}`);
    }
    try {
      runnerPool.pass(sight);
    } catch (err) {
      console.error(`Runner pool: ${thrown(err).message ?? err}`);
    }
    if (!BOOT_CHECK && !PREVIEW) poolWatch.tick(runnerPool.view(), poolPcs());
  },
});
if (!BOOT_CHECK) shipWatch.start();
// A runner pool notice for a repo's scheme: each of its Taskmasters.
const tellHeld = (repo: string, text: string) => {
  const p = schemeOf(repo);
  for (const t of p ? taskmastersFor(store, p.id) : []) runner.send(t.id, APP_NAME, text, [], runner.isOverlord(t) ? { everyone: true } : {});
};
// The full suite on GitHub while a minion waits for its go to ship (#2210, src/pre-ship.ts): every scheme with a public repo.
const preShip = new PreShip({
  store,
  as: (p) => (p.repo_dir ? githubOf(p.repo_dir) : undefined),
  get: ghGet,
  post: ghPost,
  git: preGit,
  moving: async (scheme, slug, run) => {
    const p = store.getProject(scheme.id);
    return !!p && ciHealth.lost.moving(p, slug, run);
  },
  send: (id, text, fyi) => runner.send(id, APP_NAME, text, [], fyi ? { fyi, light: true } : {}),
  yielding: () => (deployState ? yieldingIn(deployState) : Promise.resolve(false)),
});
if (!BOOT_CHECK && !PREVIEW) {
  every('pre-ship runs', PRE_TICK_MS, () => preShip.tick(), 2 * 60_000);
  // A landing's mark, the moment it pushes a ship's run: the pre-ship runs give it GitHub's slots now, not at the next tick.
  // No land line here yet (a fresh checkout): the tick finds a ship's mark instead, within TICK_MS.
  if (deployState)
    void stat(deployState).then(
      () => {
        try {
          watch(deployState, (_e, name) => void (String(name ?? '').startsWith('pre-yield.') && preShip.tick().catch((e) => console.error('Pre-ship:', e)))).unref();
        } catch (err) {
          console.error(`Pre-ship: can't watch ${deployState}:`, err);
        }
      },
      () => {},
    );
}
// A job that ran in the server because systemd-run failed (#519): the first of each cause each day is a Mandate
// alert for every admin, from the job's scheme, linking its minion, cleared once a job gets its own unit again (#532).
fallbacks.observe = (job, error) => deployWatch?.record('fallback', `${job}: ${error}`.replace(/\d+/g, '#'));
fallbacks.alert = adminAlert(store, (project, person, key, title, link) => mandateAlert('In-server fallback', project, person, key, title, link));
fallbacks.clear = adminClear(store, (project, person, key) => mandateAlert('In-server fallback', project, person, key, null));
// Contraptions' timer jobs (#555): a failed run wakes its home scheme's Taskmaster, and still failing an hour later is
// one Mandate alert for every admin and the app's home-scheme owner (#1662), cleared once a run of that job succeeds. Only a server that manages app services reads them.
const timerAlerts = new TimerAlerts(store, {
  runs: (rows) => services.timerRuns(rows),
  journal: (unit) => services.journalTail(unit),
  mandate: (from, person, key, title, link) => mandateAlert('Timer alerts', from, person, key, title, link),
  wake: (from, text) => {
    const scheme = alertScheme(from.id);
    if (!scheme || !store.getOverlord(scheme)) return false;
    tellHome(scheme, text);
    return true;
  },
});
if (!BOOT_CHECK && !services.opts.off) timerAlerts.start();
// What the down-alert watchdog (tools/watchdog.ts) calls down is one Mandate alert, cleared once all is back (#3098).
const downAlerts = new DownAlerts(store, {
  state: () => watchState(),
  mandate: (from, person, key, title, quiet) => mandateAlert('Down alerts', from, person, key, title, '/c/', quiet),
});
if (!BOOT_CHECK && !services.opts.off) downAlerts.start();
// Ships and checks in the line whose cgroup somebody froze (#1881): each freeze and thaw is a health event, and one frozen over 5 minutes is
// one Mandate alert for its scheme's owner, cleared when it thaws. Reads only what the line's readers noted; it thaws nothing.
const frozenShips = new FrozenShips(store, {
  mandate: (from, person, key, title, link) => mandateAlert('Frozen ships', from, person, key, title, link),
  schemeOf: (label) => {
    const t = labelTicket(store, label);
    const p = t && store.getProject(t.project_id);
    return p ? { id: p.id, name: p.name } : null;
  },
  fallback: () => ownScheme(),
  scan: async () => {
    const dirs = [waits.queue && { q: waits.queue, at: 4 }, ...store.listProjects().map((p) => p.repo_dir && { q: landQueue(p.repo_dir), at: 7 })];
    await Promise.all([...dirs.map((d) => d && readQueueA(d.q, d.at)), readHeavyA(join(DATA_DIR, 'projects', '.heavy'))]);
  },
});
if (!BOOT_CHECK) frozenShips.start();
// Each app's DATA_DIR size for Settings and the app's own read (#847): du in the background, never on a request.
if (!BOOT_CHECK) services.watchDisk(() => store.listContraptions());
// Apps with a database but no backup timer or disk_warn_gb are flagged to their scheme's Taskmaster, once each (#1383).
if (!BOOT_CHECK) {
  const flagRound = (oncePerDay: boolean) =>
    void flagUnbacked(
      {
        apps: () => store.listContraptions(),
        dataDir: (a) => services.dataDir(a),
        manifest: (a) => services.manifest(a),
        taskmaster: (scheme) => store.getCoordinator(scheme)?.id ?? null,
        mail: (id, text) => runner.leaveMail(id, APP_NAME, text),
        getState: () => store.getSetting<Record<string, string>>(FLAG_KEY) ?? {},
        setState: (s) => store.setSetting(FLAG_KEY, s),
      },
      { oncePerDay },
    ).catch((err) => console.warn(`Checking the apps for backups failed: ${err.message}`));
  setTimeout(() => flagRound(true), 5 * 60_000).unref();
  setInterval(() => flagRound(false), 24 * 3_600_000).unref();
}
// Every contraption's errors in a daily file in its home scheme's shared folder (#835): failed agent tool calls, 5xx
// answers through the proxy (set on the proxy below) and its journals' error lines; list_tickets shows yesterday's count.
const errorDigest = new ErrorDigest(store, {
  sharedDir: (id) => projectSharedDir(DATA_DIR, id),
  journal: services.opts.off ? undefined : (row, cursor) => services.journalSince(row, cursor),
  // 502-504s while an app restarts (a deploy's or a person's) or just after are deploy windows, not errors (#1728).
  restarting: (name) => apps.restarts.restarting(name, RESTART_WINDOW_MS),
});
contraptionTurns.onToolError = (c, tool, error) => void safely('error digest', () => errorDigest.toolError(c, tool, error));
if (!BOOT_CHECK && !PREVIEW) errorDigest.start();
// Every contraption's main pages, shot nightly from a sealed copy and compared with the night before (#1783).
const appShotsMail = (scheme: number, text: string) => {
  const tm = store.getOverlord(scheme);
  if (tm) runner.leaveMail(tm.id, APP_NAME, text);
  return !!tm;
};
const appShots = new AppShots(store, {
  dir: join(DATA_DIR, 'app-shots'),
  home: homedir(),
  sharedDir: (id) => projectSharedDir(DATA_DIR, id),
  citadel: () => alertScheme(0),
  wake: judged(
    'app-shots',
    'wake',
    (scheme: number, text: string) => {
      if (!store.getOverlord(scheme)) return false;
      tellHome(scheme, text);
      return true;
    },
    () => true,
    judgeNote((scheme) => scheme),
  ),
  mail: judged(
    'app-shots',
    'mail',
    appShotsMail,
    () => true,
    judgeNote((scheme) => scheme),
  ),
  report: appShotsMail,
  watching: judge('app-shots')?.mode === 'log-only',
  start: startRun,
  alive: runAlive,
  kill: killRun,
});
if (!BOOT_CHECK && !PREVIEW && !services.opts.off) appShots.start();
// Members already in schemes get their invites, and leavers' are withdrawn (#310); it settles, so later boots only retry what failed.
if (!BOOT_CHECK) void safely('repo access sweep', () => repoAccess.sweep());
runner.onTurnEnd = (ticketId) => {
  // A Ship It's "preparing the ship" (#2339) ends with a turn that didn't hand off, unless something wakes it again: the go
  // itself queued mid-turn, or the job or wait it ended its turn on (citadel-wait's exit 75).
  if (store.getSetting(shipPrepKey(ticketId)) && !runner.busy(ticketId) && !minionJobs.running(ticketId).length && !waits.wait(ticketId)) {
    store.deleteSetting(shipPrepKey(ticketId));
    runner.broadcastTicket(ticketId);
  }
  github.poke(ticketId);
  fillFor(app, ticketId); // a member's turn may have sealed it or shipped it (#2091)
};
// A merged PR catches its scheme's main up, and chains and commit waiters look again.
github.onMerged = (repoDir, ticket, base, pr) => {
  void untilSaved(() => prMerged(store, ticket, base, pr));
  store.deleteSetting(shipPrepKey(ticket.id)); // its go's "preparing the ship" is over (#2339)
  // Into a build branch isn't shipped yet.
  if (!base?.startsWith('build/')) {
    runner.urgent.done(ticket.id);
    runner.startNow.end(ticket.id);
  }
  runner.places.refused(ticket.id, false);
  catchUp(repoDir);
};

// The CI store (#658): a refusal for room is told in the scheme Taskmaster's chat; the rules also run daily (and soon
// after a start), for schemes that have stopped uploading and for what a restart cut off mid-upload.
ciStore.onFull = (project, text) => {
  const coordinator = store.getOverlord(project.id);
  if (coordinator) runner.emit(coordinator.id, 'note', { everyone: true, text });
};
// A step up in a scheme's CI numbers that held (#1369) wakes its Taskmaster, as a CI alert does (#983); never a gate.
ciNumbers.onStep = judged(
  'ci-numbers',
  'wake',
  (project: Project, _step: CiNumberStep, text: string) => {
    const coordinator = store.getOverlord(project.id);
    if (coordinator) runner.send(coordinator.id, APP_NAME, text, [], runner.isOverlord(coordinator) ? { everyone: true } : {});
  },
  () => {},
  judgeNote((project) => project.id),
);
if (!BOOT_CHECK && !PREVIEW) {
  every('ci store sweep', 24 * 60 * 60_000, () => (ciNumbers.sweep(), ciStore.sweep(true)), 15 * 60_000);
}
// A scheme's main that can't follow origin's (#208) is told in its Taskmaster's chat, once per reason.
mainSync.stuck = (repoDir, why) => {
  if (!why) return;
  console.warn(`Not fast-forwarding main in ${repoDir}: ${why}`);
  const project = store.listProjects().find((p) => p.repo_dir === repoDir);
  const coordinator = project && store.getOverlord(project.id);
  if (coordinator) runner.emit(coordinator.id, 'note', { everyone: true, text: `This scheme's main checkout (${repoDir}) isn't level with GitHub's main, and ${APP_NAME} didn't fast-forward it: ${why}. A person needs to look.` });
};

/** Rewrite each scheme's property-vocabulary.md from the registry; a hand-written one is kept aside once. */
async function writeVocabularies(projectIds = store.listProjects().map((p) => p.id)) {
  for (const id of projectIds) {
    const project = store.getProject(id);
    if (!project) continue;
    const dir = projectSharedDir(DATA_DIR, id);
    const path = join(dir, 'property-vocabulary.md');
    const text = store.props.doc(id, project.name);
    const old = await readFile(path, 'utf8').catch(() => null);
    if (old === text) continue;
    await mkdir(dir, { recursive: true });
    if (old && !/^generated: true$/m.test(old)) await writeFile(join(dir, 'property-vocabulary.before-registry.md'), old, { flag: 'wx' }).catch(() => {});
    await writeFile(path, text);
  }
}

/** After a registry change: regenerate the docs it touches (every scheme's for a global key). */
function registryChanged(projectId: number, global: boolean) {
  writeVocabularies(global ? undefined : [projectId]).catch((err) => console.error('Could not write the property vocabulary:', err));
  broadcast({ type: 'properties', projectId: global ? null : projectId });
}

// Android colours an installed app's status and navigation bars from the manifest, which can't vary
// by light or dark mode yet (color_scheme_dark is still a proposal). Ask the browser for its colour
// scheme (COLOR_SCHEME_HINT) and hand dark-mode devices a manifest with the dark colours, so the app doesn't get a white bar.
function darkManifest(assets: Map<string, Buffer>) {
  const manifest = JSON.parse(assets.get('manifest.webmanifest')!.toString());
  return Buffer.from(JSON.stringify({ ...manifest, ...manifest.color_scheme_dark }, null, 2));
}
// The same for the Android emulator's distro on that desktop (#533): deploy/desktop/android/setup.sh and what it downloads.
const ANDROID_FILES: Record<string, string> = { 'setup.sh': 'deploy/desktop/android/setup.sh', 'citadel-android': 'tools/citadel-android', 'install-sdk.sh': 'tools/android/install-sdk.sh' };
// And a minion worker's on a person's own PC (Build 7 T5): its installers, and the build files of its image.
const WORKER_FILES = new Set(['install-worker.ps1', 'install-worker.sh', 'citadel-worker']);
const SETUP_PATH = /^\/(ci-runner|android-desktop|worker-setup|worker-image)\//;
async function serveRunnerFile(res: ServerResponse, path: string) {
  const name = path.replace(SETUP_PATH, '');
  const file = path.startsWith('/ci-runner/')
    ? RUNNER_FILES.has(name) && join('tools', 'ci-runner', name)
    : path.startsWith('/worker-setup/')
      ? WORKER_FILES.has(name) && join('tools', 'worker', name)
      : path.startsWith('/worker-image/')
        ? await imageFile(name)
        : Object.hasOwn(ANDROID_FILES, name) && ANDROID_FILES[name];
  if (!file) throw new HttpError(404, 'Not found');
  const body = (path.startsWith('/ci-runner/') && RUNNER_BODIES.get(name)) || (await readFile(join(import.meta.dirname, file)));
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length });
  res.end(body);
}
/** Each front-end file as it is sent: the headers a request doesn't change, its body and gzipped body, and the variants a request picks. */
async function staticTable(assets: Map<string, Buffer>, version: string, hashes: Map<string, string>, dark: Buffer): Promise<Statics> {
  const file = (name: string, body: Buffer, was = STATICS?.files[name]) => {
    const headers: Record<string, string> = { ...SECURITY_HEADERS, 'Content-Type': MIME[extname(name)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' };
    // The service worker keeps only files of the version it was made for (public/sw.js); its own copy names that version
    // and the files, or is the off switch's worker (src/shell.ts).
    headers['X-Front-Version'] = version;
    headers['X-Front-Hash'] = hashes.get(name) ?? '';
    if (name === 'index.html') headers['Accept-CH'] = COLOR_SCHEME_HINT;
    // Lets the slow-load recorder ask Chrome which functions held a frozen tab (#3108); the second name is the newer spec's.
    if (name === 'index.html') headers['Document-Policy'] = 'js-profiling, js-profiling-mode=lazy';
    if (name === 'manifest.webmanifest') headers.Vary = `Accept-Encoding, ${COLOR_SCHEME_HINT}`;
    return readyFile(headers, body, was);
  };
  const sw = (off: boolean) => Buffer.from(shellWorker(assets.get('sw.js')!.toString('utf8'), version, hashes, off));
  const files = Object.fromEntries(await Promise.all([...assets].map(async ([name, body]) => [name, await file(name, name === 'sw.js' ? sw(false) : body)] as const)));
  return { files, darkManifest: await file('manifest.webmanifest', dark, STATICS?.darkManifest), swOff: await file('sw.js', sw(true), STATICS?.swOff), dataDir: DATA_DIR };
}
async function serveStatic(req: IncomingMessage, res: ServerResponse, path: string) {
  const name = path === '/' ? 'index.html' : path.replace(/^\//, '');
  const a = STATICS && staticAnswer(STATICS, name, req.headers, name === 'sw.js' && (await shellOff(STATICS.dataDir)));
  if (!a) throw new HttpError(404, 'Not found');
  res.writeHead(a.status, a.headers).end(a.body);
}

/** A person's container stuck at its memory limit loses its biggest process (#1876), from a worker thread; started with the storms below. */
let containerRelief: { stop: () => void } | null = null;
let stoppingWork = false;
// Memory-limit storms (#1280): a Citadel slice or container stalling at its MemoryHigh, read every 15 s, recorded for the Status page.
const memoryStorms = new MemoryStorms({ record: (at, storm) => store.addHealthEvent('memory-high', at, BOOT_COMMIT ?? null, stormDetail(storm)) });
// The Status page (#1123): perigee's memory and disk every 5 minutes, and this start recorded with why it happened.
/** One real GET /api/health a second from a worker thread (#1559); starts once the server is bound. */
const answerProbe = new AnswerProbe();
const status = new StatusPage({
  warm: () => dbWarmer?.stats() ?? null,
  storms: () => memoryStorms.current(),
  easing: () => memoryEase.current(),
  store,
  dataDir: DATA_DIR,
  bootAt: BOOT_AT,
  commit: BOOT_COMMIT ?? '',
  ownScheme: () => ownScheme()?.id ?? null,
  ciSnapshot: (canSee) => ciHealth.snapshot(canSee),
  desktops: () => ciLoad.views(),
  diskUse: (row) => services.diskUse(row),
  unitStates: PREVIEW ? undefined : (units) => services.unitStates(units),
  tell: (projectId, text) => tellHome(projectId, text),
  answer: !BOOT_CHECK && !PREVIEW ? { probe: answerProbe, turns: () => runner.runningCount() } : undefined,
  // The growth alarm (#1762): open fds, supervisor units, /tmp and app servers' memory, and a wake when one keeps growing.
  growth: !BOOT_CHECK && !PREVIEW ? { read: async () => readGrowth({ slice: await citadelSliceDir(), apps: store.listContraptions().map((c) => c.name) }), turns: () => runner.runningCount() } : undefined,
});
if (!BOOT_CHECK && !PREVIEW) {
  recordBoot(store, BOOT_COMMIT ?? '', BOOT_AT, readStop(DATA_DIR), readBootId());
  status.start();
  memoryStorms.start();
  // Each container's memory room, for tools/mem-room inside it (#1982). A slow reading isn't run twice over.
  let readingRooms = false;
  every(
    'container memory room',
    ROOM_EVERY_MS,
    async () => {
      if (readingRooms) return;
      readingRooms = true;
      await publishRooms(await citadelSliceDir(), join(DATA_DIR, 'projects', '.heavy')).finally(() => (readingRooms = false));
    },
    0,
  );
  void citadelSliceDir().then((dir) => {
    if (!dir || stoppingWork) return;
    containerRelief = startContainerRelief({
      dir,
      prefix: claudeLink.prefix,
      report: (v) => {
        console.log(`[container-relief] ${v.group}: ${victimText(v)}`);
        store.addHealthEvent('memory-kill', Date.now(), BOOT_COMMIT ?? null, JSON.stringify(v));
        if (v.ticket !== null && store.getTicket(v.ticket)) runner.emit(v.ticket, 'note', { text: victimText(v) });
      },
    });
  });
}
/** What the route table (src/routes/) reaches of this server. */
const app: App = {
  usageKnown: async () => [
    ...routes.groups().map((name) => ({ kind: 'route' as const, name })),
    ...store.schedules.allNames().map((n) => ({ kind: 'schedule' as const, name: usageName(n) })),
    ...(await listSkills(KIT_DIR, null)).map((i) => ({ kind: i.kind === 'agent' ? ('grunt' as const) : ('skill' as const), name: i.name })),
  ],
  pageCall: (session, method, path, body) => pageCall(app, routes, session, method, path, body),
  store,
  runner,
  auth,
  waiters,
  timedWakes,
  outbox,
  previews,
  releases,
  autoDeploy,
  rollback,
  fastMode,
  shipHolds,
  urgentFixes,
  waits,
  apkBuilds,
  desktop,
  machines,
  serverTools,
  machineCopies,
  jobs,
  pusher,
  clients,
  github: githubLink,
  repoAccess,
  runnerTokens,
  runnerJobs,
  runnerSlots,
  ciLoad,
  repoTools,
  heavyDir: join(DATA_DIR, 'projects', '.heavy'),
  ciHealth,
  ciStore,
  ciNumbers,
  codeCounts,
  workFlow,
  ciTests: (repo, run, c) => ciRuns.testCounts(repo, run, c),
  heavy: heavyPlacer,
  outside: {
    busy: (repo) => githubTally.busy(repo),
    counts: () => githubTally.counts(),
    // A repo's visibility, taken as read for an hour, as the fallback's.
    isPublic: async (repo) => {
      const had = publicRead.get(repo);
      if (had && Date.now() - had.at < 3_600_000) return had.pub;
      const pub = await repoPublic(repo);
      publicRead.set(repo, { at: Date.now(), pub });
      return pub;
    },
    look: (ask) => schedGate.look(ask),
  },
  pool: runnerPool,
  ...(poolBackup ? { poolBackup } : {}),
  meter: pcMeter,
  ownerBusy,
  testBoxes,
  youtube,
  buildPlacer,
  heavyBook,
  heavyNow: (canSee, owns) =>
    heavyNow({
      perigee: heavySnapshot.get(),
      owners: appOwners(store.listContraptions(), canSee, (id) => store.getProject(id)?.name),
      canSee,
      owns,
      machines: store.listMachines(),
      jobs: store.machineJobs({ states: ['queued', ...ACTIVE] }, 200).reverse(),
      windows: (id) => heavyPlacer.on(id),
      waits: (job) => jobs.waits(job),
      scheme: (id) => store.getProject(id)?.name ?? '',
    }),
  bookedNow: (canSee) => bookedNow({ rows: store.schedJobs({ since: Date.now() - 3 * 86_400_000, open: true }, 5000), leased: schedGate.leased(), places: schedPlaces(), canSee, scheme: (id) => store.getProject(id)?.name ?? '' }),
  chunked,
  claude: claudeLink,
  codex: codexLink,
  gemini: geminiLink,
  openrouter,
  outsideSpend,
  secrets,
  contraptions,
  fcm,
  contraptionTurns,
  errorDigest,
  landings,
  minionJobs,
  status,
  readerVerdicts: async (cookie) => {
    // Through the front thread, which hands it to a reader and answers within 4 x READER_ANSWER_MS when none is free.
    const res = await fetch(`${app.turnApi()}/api/status/verdicts`, { headers: cookie ? { Cookie: cookie } : {}, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`Status verdicts: ${res.status}`);
    return (await res.json()) as Awaited<ReturnType<NonNullable<App['readerVerdicts']>>>;
  },
  kitSync,
  services,
  ultrareviews,
  sideAsks,
  presence,
  reaper,
  memory: { embed, model: EMBED_MODEL, indexed: memoryScheme },
  dataDir: DATA_DIR,
  preview: PREVIEW,
  machinesUrl: MACHINES_URL,
  turnApi: () => `http://${LOCAL_HOST.includes(':') ? `[${LOCAL_HOST}]` : LOCAL_HOST}:${boundPort}`,
  liveCommit: BOOT_COMMIT,
  health: { watch: deployWatch, clientErrors },
  get assetVersion() {
    return ASSET_VERSION;
  },
  broadcast,
  notify,
  newMinion,
  runSchedule: (id, hand) => scheduledRuns.runNow(id, hand),
  held: heldStarts,
  startChained: startChain,
  ticketBranch,
  builds,
  cabals,
  sharedFiles: artifacts.sharedFiles,
  sharedPage: artifacts.sharedPage,
  pinnedFiles: artifacts.pinnedFiles,
  sharedDir,
  registryChanged,
};
// A Claude sign-in that expired or runs out soon (#3020): one card to its person, taken back once they have signed in.
claudeLink.notices = new LoginNotices({
  store,
  post: (chat, to, notice, url) => postCard(app, chat, { questions: [], to, notice, url }).id,
  settle: (chat, card) => (runner.settleCard(chat, card, APP_NAME), runner.broadcastTicket(chat)),
  push: (name, title, body, url = '/c/') => void pusher.tell(name, { title, body, tag: 'claude-sign-in', url }),
});
if (!BOOT_CHECK && !PREVIEW) every('claude sign-ins', 60_000, () => claudeLink.watchSignIns(), 30_000);
folderWatch = () => folderCheck(app);
// A machine being removed goes once its agent has deleted what it held of each minion (Build 7 T6).
if (!BOOT_CHECK && !PREVIEW) every('machine removals', 10_000, () => dropRemoved(app));
// A claim that passes to a minion with an armed hand-off ships it with no turn (#2046).
runner.armed = (id, claim, fallback) => fireArmed(app, id, claim, fallback);
// And one armed on its flake proof, or on something going live (#2089).
armedProof = (id, run, text) => fireProof(app, id, run, text);
waiters.armed = () => fireLive(app);
if (!BOOT_CHECK && !PREVIEW) {
  wakeCutOff(app);
  // A hold starts, ends and lets its ships go here (#2848).
  every('ship holds', config.shipHoldsEveryMs, () => checkHolds(app));
  // Behind the triggers (a ship's end, a deploy, a merge, a dismissal), for one that was missed (#2991). With nothing waiting it runs no git.
  every('waits on live work', config.waitsEveryMs, () => waiters.check());
  every('timed pauses of a computer', 20_000, () => endTimedPauses(app));
}
// Decisions (#1064): a reversal made in a repo commit reaches its Taskmaster without anyone opening the page. Off the boot's hot path, then daily.
if (!BOOT_CHECK && !PREVIEW) {
  every(
    'decisions sweep',
    24 * 60 * 60_000,
    async () => {
      for (const p of store.listProjects()) await loadDecisions(app, p).catch(() => {});
    },
    15 * 60_000,
  );
}
// A reply's status trailer (#711) goes through set_thread_status's checks; one they refuse is noted, and the state stays cleared.
runner.onStatusTrailer = (id, fields) => {
  const ticket = store.getTicket(id);
  if (!ticket) return;
  // A handed-off land's state and note are the server's until it is reported (#962): the closing "set no state" line can't clear them.
  if (landings.hasHandoff(id)) fields = { replies: fields.replies };
  try {
    setLabels(app, ticket, fields, AGENT_NAME, id);
  } catch (err) {
    console.log(`[status] minion ${id}: refused a status trailer, ${thrown(err).message}`);
    runner.emit(id, 'note', { text: `The reply's status line was refused: ${thrown(err).message}` });
  }
};
// What a minion armed for CI goes out when CI passes, with no turn (#715).
github.onCi = (ticket, pr, result) => {
  if (result === 'passed' && store.getProject(ticket.project_id)?.ship_path !== 'citadel') runner.places.refused(ticket.id, false);
  return ciFinished(app, ticket, pr, result);
};
github.onCiFailed = (t) => runner.places.ciFailed(t);
// A minion past four times its budget (#1114): its Taskmaster hears, waking unless cold (no one's around to act on it then).
runner.onBudgetWake = (ticketId, text) => {
  const ticket = store.getTicket(ticketId);
  if (ticket) tellTaskmaster(app, ticket, text, false, true, 'ask', true).catch((e) => console.error(`[budget] minion ${ticketId}:`, e));
};
// Past ten times (#1672): a carry on / split / stop card to its owner (`assigned`, else who asked); everyone's with neither.
runner.onBudgetCard = (ticketId, question) => {
  const ticket = store.getTicket(ticketId);
  const owner = ticket && store.minionOwner(ticket);
  const to = owner != null ? store.getUser(owner)?.name : undefined;
  if (ticket) postCard(app, ticket, { questions: [question], budget: true, ...(to ? { to } : {}) });
};
// A turn that can't start on the one computer its minion is marked for (Build 7 T4): its owner picks.
runner.onRunsOnCard = (ticketId, question) => {
  const ticket = store.getTicket(ticketId);
  const owner = ticket && store.minionOwner(ticket);
  const to = owner != null ? store.getUser(owner)?.name : undefined;
  return ticket ? postCard(app, ticket, { questions: [question], runsOn: true, ...(to ? { to } : {}) }).id : null;
};
// When no place has what a minion needs (machine needs N3): its owner's card, in Runs on's family, and its Taskmaster woken to decide.
runner.onNeedsCard = (ticketId, question) => runner.onRunsOnCard(ticketId, question);
runner.onNeedsTell = (ticketId, text) => {
  const ticket = store.getTicket(ticketId);
  if (ticket) tellTaskmaster(app, ticket, text, false, true, 'decision').catch((e) => console.error(`[needs] minion ${ticketId}:`, e));
};
const routes = router(apiRoutes);

// The scheme the backup chat at /backup talks to: Citadel's own.
const BACKUP_SCHEME = 2;

// Contraptions' own services under /apps/<name>/, on their own hosts with APPS_DOMAIN (src/apps.ts).
contraptions.appsDomain = APPS_DOMAIN;
contraptions.appsHome = services.opts.home;
const apps = new AppProxy(store, contraptions, auth, APPS_DOMAIN, { chunked, home: services.opts.home });
// A drain comes before every restart of an app's service: its requests wait for it until the release, and a little after (#1118).
// A stop's don't, and it ends a restart's grace, so a stopped app fails fast.
const drainTurns = services.drain;
services.drain = async (row, stop) => {
  if (stop) {
    apps.restarts.stopped(row.name);
    return drainTurns(row);
  }
  const restarted = apps.restarts.hold(row.name);
  try {
    const quiet = await drainTurns(row);
    return { said: quiet.said, release: () => (quiet.release(), restarted()) };
  } catch (err) {
    restarted();
    throw err;
  }
};
// A person's Start takes no drain: it ends a stop's mark here, so GETs during the app's boot get the proxy's retry (#1173).
const act = services.act.bind(services);
services.act = (row, action) => (action === 'start' && apps.restarts.running(row.name), act(row, action));
apps.onServerError = (row, status, method, path, note) => void safely('error digest', () => errorDigest.httpError(row, status, method, path, note));
// Installers fetch manifests and icons with no login (#987): read each older app's file paths once its service is up,
// then again every so often for one that was down or had nobody enabled at the first read (rows already read are skipped).
const readStatics = () => void safely('static paths', () => apps.backfillStatics()).finally(() => setTimeout(readStatics, config.staticBackfillEveryMs).unref());
setTimeout(readStatics, config.staticBackfillMs).unref();
// Citadel UI's files for contraptions' pages (public/, src/theme.ts); no contraption can be called _citadel.

// Requests not yet answering, for settled() (src/settled.ts). Busy only until its headers go out: send() holds those until
// the request's own writes land, and a stream (an agent's connect, a page's events) stays open by design once it answers.
const inFlight = new Map<ServerResponse, string>();
// writeHead(status, headers) leaves getHeader() blind, so read the head as sent.
const isEventStream = (res: ServerResponse) => res.headersSent && !res.writableEnded && /^content-type:\s*text\/event-stream/im.test(String((res as ServerResponse & { _header?: unknown })._header ?? ''));
busySource(() => [...inFlight].filter(([res]) => !res.headersSent).map(([, what]) => `request ${what}`));
// A test server's "is everything you were doing finished?" (#1437, test/helpers.ts settled()): only with CITADEL_TEST_SETTLED=1.
const SETTLED_ROUTE = config.testSettled;

// Once a handover has let go of this server's work, requests still coming in on connections it already had (Caddy keeps
// them alive) go on to the new server through the socket, which holds them until it listens: this one starts no turn,
// timer or write the new one doesn't know about.
// Declared before the server: the front thread hands it requests during the boot's awaits below (#2260).
let passingOn = false;
// Only /apps/ requests and a contraption's own host are upgraded (contraptions' websockets), the same check as the front thread's; anything else asking is served as usual.
const server = createServer({ shouldUpgradeCallback: (req) => upgrades(req, APPS_DOMAIN) }, (req, res) =>
  writes.request.run({ seq: 0 }, async () => {
    stampServerTime(res, 'main');
    if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) acceptsGzip.add(res);
    inFlight.set(res, `${req.method} ${(req.url ?? '').split('?')[0]}`);
    res.once('close', () => inFlight.delete(res));
    if (passingOn) return passOn(req, res);
    try {
      if (SETTLED_ROUTE && req.url?.startsWith('/api/test/settled')) {
        inFlight.delete(res);
        const busy = await settled(Math.min(Number(requestUrl(req).searchParams.get('ms')) || 30_000, 120_000));
        return json(res, 200, { busy });
      }
      // test/front.test.ts: the main thread held busy, as a long timer holds it, to show reader routes still answer.
      if (SETTLED_ROUTE && req.url?.startsWith('/api/test/block')) {
        const q = requestUrl(req).searchParams;
        const until = Date.now() + Math.min(Number(q.get('ms')) || 0, 5000);
        // `coming`: with a change for the readers made but not yet on its way: this scheme is Citadel's own, with previews.
        if (q.has('coming')) throughFront?.coming();
        while (Date.now() < until);
        if (q.has('coming')) throughFront?.publish({ previews: true, ownScheme: Number(q.get('coming')) }, true);
        return json(res, 200, {});
      }
      // test/reader-stall.test.ts: a page read that holds this thread, as one on a swamped disk does.
      const held = SETTLED_ROUTE && /[?&]citadel-test-main-read=(\d+)/.exec(req.url ?? '');
      // Said on stderr, which a test server writes to its log file at once: the test counts these, not the clock (#2165).
      if (held) console.error('Main test hook: holding a page read');
      if (held) for (const until = Date.now() + Number(held[1]); Date.now() < until; );
      // test/front.test.ts: one step of the main thread that writes, pauses, then writes again; no reader may see the half.
      if (SETTLED_ROUTE && req.url?.startsWith('/api/test/half-step')) {
        const q = requestUrl(req).searchParams,
          id = Number(q.get('ticket'));
        store.updateTicket(id, { title: 'half' });
        const until = Date.now() + Math.min(Number(q.get('ms')) || 0, 5000);
        while (Date.now() < until);
        store.updateTicket(id, { title: 'whole' });
        return json(res, 200, {});
      }
      // test/front.test.ts: the client addresses this thread sees, which a client must not be able to set.
      if (SETTLED_ROUTE && req.url?.startsWith('/api/test/peer')) return json(res, 200, connection(req));
      // test/armed-handoff.test.ts: a finished run a minion dispatched, as CI health hands it on.
      if (SETTLED_ROUTE && req.url?.startsWith('/api/test/dispatched-run')) {
        const b = await readJson(req);
        // GitHub's run as the test hands it: only an object is taken, as GitHub's own answers are.
        dispatchedRun(Number(b.ticket), String(b.text), !!b.fyi, b.run && typeof b.run === 'object' ? (b.run as Run) : undefined);
        return json(res, 200, {});
      }
      // A contraption's own host is the proxy's alone, besides Citadel UI's files: none of Citadel's pages or API.
      if (apps.onAppHost(req)) {
        const path = (req.url ?? '/').split('?')[0];
        if (KIT_FILE.test(path) && (req.method === 'GET' || req.method === 'HEAD')) await serveStatic(req, res, path.slice('/apps/_citadel'.length));
        else apps.serve(req, res);
        return;
      }
      const own = ownPath(req.url ?? '/');
      if (own && 'redirect' in own) {
        if (req.method === 'GET' || req.method === 'HEAD') return void res.writeHead(302, { Location: own.redirect }).end();
      } else if (own) req.url = own.url;
      const url = requestUrl(req);
      // /preview/<ticket id>/ or a build's /preview/build/<n>/: the id is digits only, so "build" never reads as one.
      const preview = previews && /^\/preview\/(build\/)?(\d+)(\/.*)?$/.exec(url.pathname);
      // The frozen backup chat with the Citadel scheme's (2) Taskmaster, ahead of everything else (src/backup.ts).
      if (isBackupPath(url.pathname)) {
        await serveBackup(app, BACKUP_SCHEME, req, res, url);
      } else if (url.pathname.startsWith('/api/')) {
        const session = auth.session(req);
        // A route's own Set-Cookie (logout's clearing one) goes in writeHead, which wins over this.
        const renewed = auth.renewal(session, isSecure(req));
        if (renewed) res.setHeader('Set-Cookie', renewed);
        await routes(app, req, res, url, session);
      } else if (KIT_FILE.test(url.pathname)) {
        // The app rail, phone drawers (and their types), the Alt+` switcher, drag to reorder and link handling (extlinks.js) the rail loads, colours and Citadel UI (public/ui/).
        await serveStatic(req, res, url.pathname.slice('/apps/_citadel'.length));
      } else if (url.pathname.startsWith('/apps/')) {
        apps.serve(req, res);
      } else if (preview) {
        const session = auth.session(req);
        // An HTML page's files under its file token come from a frame that sends no cookies; the preview checks the token.
        const [, build, id, rest] = preview;
        const tokened = /^\/(c\/)?api\/files\//.test(rest ?? '') && (req.method === 'GET' || req.method === 'HEAD');
        // People only, signed in to the live app; a page load without a login goes to the login.
        if (!tokened && (!session || session.agent !== undefined)) {
          if (req.method === 'GET' && /text\/html/.test(String(req.headers.accept ?? ''))) return void res.writeHead(302, { Location: '/' }).end();
          throw new HttpError(401, 'Not logged in');
        }
        // Only for people in the minion's scheme, or for a build, the scheme whose code this server runs.
        const shownIn = build ? previews.buildScheme()?.id : store.getTicket(Number(id))?.project_id;
        if (session && session.agent === undefined && (shownIn === undefined || !store.canSee(session, shownIn))) throw new HttpError(404, build ? 'There is no preview for this build' : 'There is no preview for this minion');
        // The front end's URLs are relative, so the page itself needs the trailing slash.
        if (!rest) return void res.writeHead(302, { Location: `/${build ? buildPreviewPath(Number(id)) : previewPath(Number(id))}${url.search}` }).end();
        const who = session?.agent === undefined ? session : null;
        if (build) await previews.proxyBuild(req, res, Number(id), rest + url.search, who);
        else await previews.proxy(req, res, Number(id), rest + url.search, who);
      } else if (SETUP_PATH.test(url.pathname)) {
        await serveRunnerFile(res, url.pathname);
      } else {
        await serveStatic(req, res, url.pathname);
      }
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      // Ids in the path would split one failing route into many readings.
      if (countsAsServerFault(status, err)) deployWatch?.record('server-5xx', `${req.method} ${(req.url ?? '').split('?')[0].replace(/\d+/g, '#')}: ${String(thrown(err).message ?? err).slice(0, 200)}`);
      // An HttpError's words were written for the caller, a 500 too; only an unexpected throw stays vague.
      if (!res.headersSent) json(res, status, err instanceof HttpError ? { error: err.message, ...err.extra } : { error: 'Internal error' });
      else res.end();
    }
  }),
);

// Contraptions' websockets, which a restart ends (their pages reconnect): open ones never let server.close finish.
const upgraded = new Set<Duplex>();
// A dev copy (tools/dev-copy.ts sets IDLE_EXIT_MS) stops itself once nothing has asked it anything for that long, as an unused preview is stopped (#1365).
const IDLE_EXIT_MS = config.idleExitMs;
if (IDLE_EXIT_MS > 0) {
  let asked = Date.now();
  const touch = () => {
    asked = Date.now();
  };
  server.on('request', touch);
  server.on('upgrade', touch);
  every('dev copy idle exit', Math.min(60_000, Math.max(1000, IDLE_EXIT_MS / 4)), () => {
    if (Date.now() - asked < IDLE_EXIT_MS) return;
    console.log(`Nothing asked this copy anything for ${Math.round(IDLE_EXIT_MS / 60_000)} min, so it stops.`);
    process.exit(0);
  });
}
server.on('upgrade', (req, socket, head) => {
  upgraded.add(socket);
  socket.once('close', () => upgraded.delete(socket));
  try {
    apps.upgrade(req, socket, head);
  } catch (err) {
    console.error(err);
    socket.destroy();
  }
});

// Node's default 5 minutes to receive a whole request is too short for a 200 MB attachment on a slow
// uplink; headers still have to arrive within headersTimeout.
server.requestTimeout = 30 * 60_000;
// Once up, a stray error is logged rather than fatal. Not before: a failed start (a port in use, a
// database that won't open) must still exit non-zero so systemd restarts it.
server.on('listening', keepServing);

// A kit/- or tools/-only deploy reaches turns that start from now on; running turns keep the pin they started with (#1416).
// One at a time, so two quick SIGHUPs don't both re-pin; a failure rejects, so the SIGHUP leaves liveCommit alone and deploy.sh restarts.
let repinning: Promise<void> = Promise.resolve();
function repinIfChanged(head: string | null): Promise<void> {
  const next = repinning
    .catch(() => {})
    .then(async () => {
      if (!head || head === pinnedAt) return;
      const changed = await new Promise<boolean>((done) => (!pinnedAt ? done(true) : execFile('git', ['diff', '--name-only', pinnedAt, head, '--', 'kit/', 'tools/'], { cwd: import.meta.dirname, timeout: COMMAND_MS }, (err, out) => done(!!err || out.trim() !== ''))));
      if (changed) {
        pinTurnFiles(DATA_DIR); // about 20 ms (measured 2026-11-22): the copies are small, the 7 s stalls were per-turn copies under load
        void fillPinSpares();
        console.log(`Re-pinned turn files on SIGHUP at ${head.slice(0, 9)}`);
      }
      pinnedAt = head;
    });
  return (repinning = next);
}

// A front-end-only deploy: re-read public/ and tell open tabs, which reload once nobody is typing.
// Registered before anything listens: the boot still awaits below while health answers, and an unhandled SIGHUP kills (#2780).
process.on('SIGHUP', () => {
  const before = ASSET_VERSION;
  // Re-pin first (#1416): deploy.sh calls a SIGHUP live once health shows the new commit or front end.
  repinIfChanged(checkoutHead())
    .then(loadAssets)
    .then(
      () => {
        console.log(`Reloaded public/ on SIGHUP: front end ${before} → ${ASSET_VERSION}`);
        if (ASSET_VERSION !== before) broadcast({ type: 'hello', version: ASSET_VERSION });
        // tools/deploy.sh sends SIGHUP only for a change to public/, light paths, test/ or (re-pinned) kit/ and tools/, so the checkout's
        // HEAD is now live; deploy.sh waits for /api/health to report it.
        app.liveCommit = checkoutHead();
        if (!BOOT_CHECK) liveOn(app.liveCommit);
        if (!BOOT_CHECK && !PREVIEW && app.liveCommit) recordLive(store, app.liveCommit, Date.now());
      },
      (err) => console.error('Reloading on SIGHUP failed (re-pinning turn files or public/); still serving the old commit, so deploy.sh restarts:', err),
    );
});

// Under socket activation (deploy/claude-coordinator.socket) systemd holds the listening socket, fd 3,
// across restarts: requests made while the server restarts wait for the next one instead of failing.
// A warm handover's new server got the socket from the old one (src/handover.ts), and becomes systemd's main process once it listens.
const onSocket = handover !== null || config.heldSocket;
const listened = (port: number) => {
  writer?.serving(); // from now on a write that can't be made fails in 2 s: someone is waiting behind it (#3080)
  boundPort = port;
  // It asks the port people use, so through the front thread too: /api/health stays on the main thread (#1563).
  // Behind the front thread, a reader's answer too: a route of theirs asked signed out, a 401 from a reader (#1628).
  if (!BOOT_CHECK) answerProbe.start(boundPort, LOCAL_HOST, throughFront ? '/api/status' : undefined);
  console.log(onSocket ? `${APP_NAME} listening on the socket systemd holds (${HOST}:${PORT})` : `${APP_NAME} listening on http://${HOST}:${boundPort}`);
  handover?.live();
  // Only a change of this server's own code moves what it asks for, so once per start (#2004).
  if (!BOOT_CHECK) void claudeLink.raiseLimits();
};
// What the readers' snapshot is now, for the next server's handover (reader-live.ts `dump`); null with no reader threads.
let readersLive: ReturnType<typeof publishLive> | null = null;
// People's read-only page requests answer on reader threads, behind a front thread that owns the port (#1563).
// CITADEL_FRONT=0 is the off switch: the main thread listens itself, as before.
if (config.front) {
  front.on = true;
  throughFront = listenThroughFront(
    server,
    {
      ...(onSocket ? { fd: 3 } : { host: HOST, port: PORT }),
      readers: 2,
      appsDomain: APPS_DOMAIN,
      ...(SETTLED_ROUTE ? { answerMs: config.readerAnswerMs, stuckMs: config.readerStuckMs } : {}),
      reader: { testHooks: SETTLED_ROUTE, bootWait: SETTLED_ROUTE ? config.readerBootWait : undefined, dbPath: store.path, ...signInKeys, shared: writer?.shared ?? null, embedUrl: EMBED_URL, embedModel: EMBED_MODEL, memorySchemes: MEMORY_SCHEMES ?? null, dataDir: DATA_DIR },
    },
    {
      listening: listened,
      usage: (args) => (store.usage.used as (...a: unknown[]) => void)(...args),
      setting: (key, value) => {
        if (PAGE_READ_SETTING.test(key)) store.setSetting(key, value);
      },
      seen: (name, projectId, keys) => store.setSeenItems(name, projectId, keys, true),
      look: (id) => void repoTools.look({ id, repo_dir: store.getProject(id)?.repo_dir ?? null }),
      health: (kind, text) => {
        try {
          void store.addHealthEvent(kind, Date.now(), null, text);
        } catch {
          /* the health log is best effort */
        }
      },
    },
  );
  if (STATICS) throughFront.statics(STATICS);
  // What the minions list, a minion's page and Status show from this thread's memory, for the readers (#1590).
  // test/boot-window.test.ts: this await holds the boot while the front thread already hands this thread requests (#2260).
  if (SETTLED_ROUTE && config.warmWait) {
    console.log('Main test hook: warming slowly');
    for (const until = Date.now() + 60_000; !(await stat(config.warmWait).catch(() => null)) && Date.now() < until; ) await sleep(50);
    console.log('Main test hook: warmed');
  }
  if (!BOOT_CHECK || PREVIEW) await cabals.warm(3000); // the readers' first snapshot carries the open cabals, not none (#2203)
  readersLive = publishLive({
    handed: handover?.handed,
    publish: throughFront.publish,
    coming: throughFront.coming,
    store,
    runner,
    builds: (id) => builds.get(id),
    cabals: (id) => cabals.get(id),
    ownScheme: () => ownScheme()?.id ?? null,
    previews: !!previews,
    status,
    ships: shipInputs,
    tools: machineTools,
    statusInputs: {
      bootAt: BOOT_AT,
      commit: BOOT_COMMIT ?? '',
      probing: !BOOT_CHECK && !PREVIEW,
      lastMs: () => answerProbe.lastMs,
      readerMs: () => answerProbe.readerMs,
      storms: () => memoryStorms.current(),
      easing: () => memoryEase.current(),
      desktops: () => ciLoad.views(),
      diskUse: (row) => services.diskUse(row),
    },
    ...(SETTLED_ROUTE && config.readerSweepMs ? { sweepMs: config.readerSweepMs } : {}),
  });
} else if (onSocket) {
  server.listen({ fd: 3 }, () => listened(PORT));
} else {
  server.listen(PORT, HOST, () => listened((server.address() as AddressInfo).port));
}
// Contraption deploys a restart or crash cut short start again (#847), once: cut short twice, they're left for a person.
server.on(
  'listening',
  () =>
    void services.interrupted().then(
      (cut) => {
        for (const d of cut) {
          const row = store.getContraption(d.name);
          if (!row) continue;
          if (d.resumed) {
            console.log(`${d.name}'s deploy was cut short by a restart twice: not starting it again.`);
            // It may have died with the app stopped: start the units back up (a no-op when it runs).
            void services.startAfterCut(row).then(
              (started) => started && console.log(`${d.name}: started its service after the deploy was cut short twice.`),
              (err) => console.error(`Couldn't start ${d.name} after its deploy was cut short twice:`, err.message),
            );
            continue;
          }
          try {
            startDeploy(app, row, d.by, null, d.uid, true, d.to);
            console.log(`${d.name}'s deploy, cut short by the restart, starts again.`);
          } catch (err) {
            console.error(`Couldn't start ${d.name}'s deploy again:`, thrown(err).message);
          }
        }
      },
      (err) => console.error('Reading deploys cut short failed:', err),
    ),
);

// A restart: running turns carry on in their units, and the next server re-attaches. Stop taking
// requests, end the ones that never finish (event streams, approval long-polls, websockets; their
// callers come back), and exit once the rest are answered, a few seconds at most. Requests made
// meanwhile wait in systemd's socket for the next server, so every second spent here is a stall (#493).
const SHUTDOWN_GRACE_MS = 5000;
// Let go of the work a next server picks up: turns, app turns, the usage ledger, a storm going on.
let holdsLifted: Promise<void> = Promise.resolve();
function stopWork() {
  writer?.serving(false); // nobody is left to try again: what is still to be written waits its turn
  stoppingWork = true;
  containerRelief?.stop();
  services.stopping = true;
  contraptionTurns.stopping = true; // an app turn systemd's SIGTERM cuts off now says Citadel restarted (#1382)
  claudeLink.close(); // before detachAll: a turn's start still in flight must not see its container idle and replace it
  runner.detachAll();
  store.usage.flush();
  memoryStorms.stop(); // records a storm still going, which the next server would otherwise only see from its middle
  memoryEase.stop(); // records a stretch of easing still going
  holdsLifted = growthStop.stop(); // no turn stays held once the server watching it is gone; the exit waits for it
}
// Stop taking requests, end the ones that never finish, and exit once the rest are answered.
function closeDown(why: string) {
  process.once('exit', () => ciLoad.stop()); // at the exit itself, after the last request: writes the runner-load samples it still holds
  // A handover's new server is already listening: pages come back after 0.2 s, not EventSource's 3 s, and hold the chip.
  const last = why === 'Handover' ? `retry: 200\ndata: ${JSON.stringify({ type: 'handover' })}\n\n` : undefined;
  for (const c of clients.keys()) c.end(last);
  machines.restarting(); // before their streams are cut below: agents dial the next server at once (#2416)
  agentListener?.close();
  for (const s of upgraded) s.destroy();
  contraptionTurns.restarting(); // before their streams are cut too, or each reads as its app hanging up (#3164)
  // Every other event stream too (an app's through /apps/, a machine session, a contraption route): none ends by itself, so
  // each held the whole grace (#1578). The exit cuts them anyway; their callers reconnect to the next server.
  for (const [res] of inFlight) if (isEventStream(res)) res.destroy();
  runner.approvals.wakeAll();
  // Nothing exits while a reader thread is still starting: killing one then takes the process down on a signal
  // instead of exiting 0 (src/front.ts, #1625). Capped, so a reader that never starts only slows the restart down:
  // the grace timer below can add one more grace on top of its own, which is the headroom this fix needs and still
  // well inside systemd's default 90 s stop timeout (deploy/claude-coordinator.service sets none).
  const exit = async () => {
    await Promise.race([Promise.all([throughFront?.quiet, holdsLifted, storedDrops(store)]), sleep(SHUTDOWN_GRACE_MS, undefined, { ref: false })]);
    await leaveWithTest?.();
    exitAfterLook();
  };
  // Through the front thread (#1563) this thread keeps listening until the front has let go of the port and answered
  // what it took, readers' answers and requests piped here alike.
  void (throughFront?.stop() ?? Promise.resolve()).then(() => {
    server.close(() => void exit());
    // A kept-alive connection (Caddy's, or the front thread's) stays open after answering a request that was running
    // at close(), until its keep-alive timeout: close each one as soon as it goes idle.
    server.closeIdleConnections();
    every('close idle connections', 50, () => server.closeIdleConnections());
  });
  setTimeout(() => {
    server.getConnections((_err, n) => {
      const open = [...inFlight]
        .map(([res, what]) => `${what}${res.headersSent ? ' (answering)' : ''}`)
        .slice(0, 10)
        .join(', ');
      console.log(`${why}: exiting with ${n} connection(s) still open after ${SHUTDOWN_GRACE_MS / 1000} s${open ? `: ${open}` : ''}`);
      void exit();
    });
  }, SHUTDOWN_GRACE_MS).unref();
}
process.on('SIGTERM', () => {
  console.log('SIGTERM: finishing requests, then exiting; running turns carry on.');
  logGhTally('since the last tally');
  stopWork();
  closeDown('SIGTERM');
});
// The machines-only listener, once it is made below: a warm handover lets go of its port for the new server.
let agentListener: Server | null = null;
function passOn(req: IncomingMessage, res: ServerResponse) {
  const up = httpRequest({ host: LOCAL_HOST, port: boundPort, method: req.method, path: req.url, headers: req.headers, agent: false }, (answer) => {
    res.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(res);
  });
  up.on('error', (err) => (res.headersSent ? res.destroy() : json(res, 502, { error: `Citadel is handing over to its new server: ${err.message}` })));
  res.once('close', () => up.destroy());
  req.pipe(up);
}
// A deploy's warm handover (#1170, src/handover.ts): the new code boots beside this server, which lets go once it is
// ready. Its streams stay open until the new one listens, so pages reconnect straight to it, with no "Reconnecting…".
process.on('SIGUSR2', () =>
  handOver(
    {
      handOff: () => readersLive?.dump() ?? null,
      quiesce() {
        // Stop accepting; the socket's queue holds what comes in until the new server listens. net's close, not http's: that
        // one also closes "idle" connections, which takes in one just accepted whose request isn't read yet (ECONNRESET).
        if (throughFront)
          throughFront.release(); // the front thread owns the socket; the main thread's own stays open for it
        else NetServer.prototype.close.call(server);
        try {
          markStop({ SERVICE_RESULT: 'handover' }, DATA_DIR);
        } catch (err) {
          console.error('Handover: stop mark failed:', err);
        } // the new server's boot reads it as this server's stop
        passingOn = true;
        agentListener?.close();
        stopAll();
        watchdog?.stop();
        stopWork();
        writer?.drain(5000, 'handover'); // the new server reads what this one last wrote
      },
      finish: () => closeDown('Handover'),
    },
    { schema: SCHEMA_VERSION, onSocket, env: bootEnv },
  ),
);

// The machines-only listener: every agent route (connect, send, info, upload) and the agents' scripts, nothing else.
if (MACHINES_URL) {
  const agentApi = router(agentRoutes);
  const agents = createServer((req, res) =>
    writes.request.run({ seq: 0 }, async () => {
      try {
        const url = requestUrl(req);
        if (agentApi.knows(url.pathname)) await agentApi(app, req, res, url, null);
        // The test box's module (friends' PCs F10), taken by machine-agent.mjs as role-setup-agent.mjs is.
        else if (url.pathname === '/machine-testbox-agent.mjs' && req.method === 'GET') await serveStatic(req, res, url.pathname);
        else if (
          (url.pathname === '/machine-agent.mjs' || url.pathname === '/machine-worker.mjs' || url.pathname === '/worker-agent.mjs' || url.pathname === '/runner-agent.mjs' || url.pathname === '/role-setup-agent.mjs' || url.pathname === '/machine-folders-agent.mjs' || url.pathname === '/machine-boot-task.mjs') &&
          req.method === 'GET'
        )
          await serveStatic(req, res, url.pathname);
        else if (SETUP_PATH.test(url.pathname) && req.method === 'GET') await serveRunnerFile(res, url.pathname);
        else throw new HttpError(404, 'Not found');
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        if (status === 500) console.error(err);
        // An HttpError's words were written for the caller, a 500 too; only an unexpected throw stays vague.
        if (!res.headersSent) json(res, status, err instanceof HttpError ? { error: err.message, ...err.extra } : { error: 'Internal error' });
        else res.end();
      }
    }),
  );
  const port = Number(MACHINES_URL.port || 80);
  // The tailnet address may not be up yet at boot; keep trying rather than keep the app from starting.
  agentListener = agents;
  const listen = () => agents.listen(port, MACHINES_URL.hostname);
  agents.on('listening', () => console.log(`Machines connect at ${MACHINES_URL.origin}`));
  agents.on('error', (err) => {
    console.error(`Machines listener on ${MACHINES_URL.host}: ${err.message}; retrying in 30s`);
    setTimeout(listen, 30_000).unref();
  });
  listen();
}
