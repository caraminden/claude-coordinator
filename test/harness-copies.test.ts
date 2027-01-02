// No new copy of a shared test harness (Nov 28 test audit, #2309). A test file that writes its own fake executable or
// stubs the browser's EventSource/fetch by hand goes red, naming the helper. The detectors are the reviewer's (plus fetch,
// which it does not flag) (kit/skills/test-quality/scripts/test-habits.ts). `KEPT` only shrinks: a file with fewer copies than listed stays
// green; a new file, or a higher count, goes red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FAKE_EXEC, STUB, isTest } from '../kit/skills/test-quality/scripts/test-habits.ts';

const FETCH = /\b(?:globalThis|global|window|self)\.fetch\s*=(?!=)|defineProperty\(\s*globalThis\s*,\s*['"]fetch['"]/;
const FAMILIES: Record<string, { use: string; copy: (line: string) => boolean; planted: string[] }> = {
  'fake executable': {
    use: 'fakeClaude / releaseFake in test/helpers.ts, or test/mcp-agent.ts',
    copy: (l) => FAKE_EXEC.test(l),
    planted: ["writeFileSync(bin, '#!/bin/sh\\necho hi');", 'writeFileSync(bin, `#!${process.execPath}\\n`);'],
  },
  'browser stub': {
    use: 'test/page-stub.ts',
    copy: (l) => STUB.test(l) || FETCH.test(l),
    planted: ['globalThis.EventSource = class {};', 'window.fetch = async () => new Response();', "Object.defineProperty(globalThis, 'fetch', { value: f });"],
  },
};

// Today's copies by file: how many lines. Lower a count (or drop the file) when a copy moves onto a helper.
const KEPT: Record<string, Record<string, number>> = {
  'fake executable': {
    'test/apk-machine.test.ts': 1,
    // A systemctl whose restart runs a unit's ExecStartPre, and a cmp that finds a difference: neither is a claude (#3186).
    'test/move-databases.test.ts': 2,
    // A wsl.exe that answers in UTF-16 (#3175).
    'test/worker-install-distro.test.ts': 1,
    'test/apk-release.test.ts': 1,
    // A turn that keeps writing to its chat until told to stop (#3192).
    'test/selectact-browser.test.ts': 1,
    // A slow stand-in git, not a fake claude (#3083).
    'test/restore-dir-async.test.ts': 1,
    'test/app-copy.test.ts': 1,
    'test/app-turn-ends.test.ts': 2, // an agent that runs its prompt as a script (a child it leaves behind, dying mid-answer), and a podman that runs it: no shared helper plays those
    'test/app-services.test.ts': 1,
    'test/approvals.test.ts': 2,
    'test/auto-resume.test.ts': 1,
    'test/base-check.test.ts': 5, // a gradlew and a vitest that judge the scratch tree they run in: no shared helper plays those
    'test/boot-check.test.ts': 1, // a Chromium that stops reading its DevTools pipe, then dies (#2899): no shared helper plays a browser
    'test/branch.test.ts': 2,
    'test/build-branches.test.ts': 2,
    'test/burn-in.test.ts': 3,
    'test/card-links.test.ts': 6,
    'test/cloud-flakes.test.ts': 1, // stand-ins for id, npm, sqlite3 and Chromium that the VM's setup script runs (#2972): no shared helper plays those
    'test/gemini-turn.test.ts': 1,
    'test/gemini-review.test.ts': 2, // agy's own stream-json, `models` and `-p /usage`, not Claude's; and a podman that logs its argv
    'test/side-check.test.ts': 1, // a fake tail that looks at what side-check.sh has written so far, no claude
    'test/skill-loop.test.ts': 1, // a bwrap and a claude side by side, each with a result and a cost of its own, and a log of which was called
    'test/review-escapes-run.test.ts': 1, // a claude that ends its turn twice, each end with its own words and cost: fakeClaude ends once
    'test/chained-minions.test.ts': 5,
    'test/ci-failures.test.ts': 1,
    'test/ci-health.test.ts': 1,
    'test/ci-leftovers.test.ts': 1,
    'test/ci-store.test.ts': 1, // a curl that records its arguments and runs the real one: ci-upload.sh's upload cap (F4)
    'test/citadel-android-mic.test.ts': 1,
    'test/citadel-android.test.ts': 2,
    'test/citadel-callgrind.test.ts': 2,
    'test/citadel-heavy.test.ts': 7,
    'test/citadel-wait.test.ts': 1,
    'test/claude-container.test.ts': 4,
    'test/claude-link.test.ts': 1,
    'test/claude-pace.test.ts': 1,
    'test/close-self.test.ts': 1,
    'test/cloud-helper.test.ts': 6, // two are git hooks that refuse a push (pre-push, pre-receive), not a fake Claude; one is a fake Node release in a tarball, which only says its version
    'test/cloud-runner.test.ts': 1,
    'test/cloud-turn.test.ts': 1,
    'test/codex-lock.test.ts': 1,
    'test/codex-runner.test.ts': 3,
    'test/codex-turn.test.ts': 1,
    'test/codex-usage.test.ts': 2,
    'test/codex.test.ts': 3,
    'test/contraption-media.test.ts': 1,
    'test/contraption-read.test.ts': 1,
    'test/contraption-toolsuggest.test.ts': 1,
    'test/contraption-turn-audit.test.ts': 1,
    // The fourth is a fake agy (#2588: Gemini's own protocol), the fifth a slow magick (#2836); no shared fake speaks either.
    'test/contraption-turns.test.ts': 5,
    'test/contraption-usage.test.ts': 1,
    'test/deploy.test.ts': 5,
    'test/disk-budget.test.ts': 2, // an id that says root and a systemctl that answers only is-active for one unit, so runner-slot.sh's root delete runs as a person: fakeSystemd plays `--user show`, not is-active
    'test/fail-retry.test.ts': 1,
    'test/flake-proof-yields.test.ts': 2,
    'test/fmt.test.ts': 1,
    'test/fresh-session.test.ts': 1,
    'test/front.test.ts': 1,
    'test/gh-tally.test.ts': 1,
    'test/github-link.test.ts': 1,
    'test/github.test.ts': 1,
    'test/handover.test.ts': 1,
    'test/heavy-ci.test.ts': 2,
    'test/heavy-shim.test.ts': 3,
    'test/heavy-unit.test.ts': 2,
    'test/host-check.test.ts': 1,
    'test/host-tool-cards.test.ts': 1,
    'test/host-tools.test.ts': 1,
    'test/icon-gen.test.ts': 1,
    'test/instructions-verdicts.test.ts': 1,
    'test/keepalive.test.ts': 3,
    'test/kill-resume.test.ts': 1,
    'test/killed-spend.test.ts': 1,
    'test/kit-sync.test.ts': 9, // fake land.sh scripts per round shape; #2476's rebases and runs the scheme's smoke check
    'test/land-2.test.ts': 3,
    'test/land-4.test.ts': 1,
    'test/land-build.test.ts': 2,
    'test/land-deploy.test.ts': 7,
    'test/land-handoff.test.ts': 1,
    'test/land-numbers.test.ts': 1,
    'test/land-size-list.test.ts': 1,
    'test/land-tool.test.ts': 1,
    'test/land-train-early-2.test.ts': 1,
    'test/land-train-early.test.ts': 1,
    'test/land-train-split.test.ts': 1,
    'test/land-units.test.ts': 1,
    'test/land-verdicts.test.ts': 1,
    'test/land.test.ts': 2,
    'test/launch-plan.test.ts': 1,
    'test/light-check-run.test.ts': 5, // fake citadel-test, npm and burn-in.sh: bash stand-ins for tools, not Claude
    'test/light-check-stop.test.ts': 2,
    'test/light-effort.test.ts': 1,
    'test/login-notices.test.ts': 1, // `claude auth status`, answering by the account folder it is run on (#3020)
    'test/login-wiring.test.ts': 2, // a claude that says its version and who is signed in, and a podman with no containers
    'test/machine-agent-jobs.test.ts': 1, // a wsl.exe that hands the worker's podman calls on to the file's fake podman: no shared helper plays wsl.exe
    'test/machine-lend.test.ts': 1, // a Windows node.exe that answers the lend paste's join with a name and token: no shared helper plays node.exe for a PowerShell script
    'test/machine-folders.test.ts': 2, // a git that answers `remote get-url` or fails a clone as GitHub does with no login, and one that holds a clone until a file appears: no shared helper plays git
    'test/machine-jobs.test.ts': 2,
    'test/machine-setup.test.js': 4,
    'test/machine-sync.test.ts': 5,
    'test/machine-turn.test.ts': 2,
    'test/mandate-items.test.ts': 2,
    'test/media-tools.test.ts': 1,
    'test/merge-go.test.ts': 1,
    'test/minion-budget.test.ts': 1,
    'test/minion-jobs.test.ts': 1,
    'test/minion-lane.test.ts': 1,
    'test/network-resume.test.ts': 1,
    'test/off-thread-fs.test.ts': 2,
    'test/off-thread-review-kit.test.ts': 1,
    'test/off-thread-turn.test.ts': 2,
    'test/offbox-probe-replay.test.ts': 1,
    'test/offbox.test.ts': 1,
    'test/outside-kill.test.ts': 1,
    'test/parent-build.test.ts': 1,
    'test/pending-deploy.test.ts': 1,
    'test/people.test.ts': 1,
    'test/perigee-godot.test.ts': 3,
    'test/person-switch-session.test.ts': 2,
    'test/preview-mode.test.ts': 1,
    'test/prlinks.test.ts': 3,
    'test/prompt-hashes.test.ts': 1,
    'test/prompt-hold.test.ts': 1,
    'test/ps1-lint.test.ts': 1,
    'test/push-triggers.test.ts': 1,
    'test/question-merge.test.ts': 1,
    'test/queue-give-back.test.ts': 1,
    'test/quiet.test.ts': 1,
    'test/release-key-cards.test.ts': 2,
    'test/release-targets.test.ts': 1,
    'test/rename-project.test.ts': 2,
    'test/replay.test.ts': 1,
    'test/restart-hold.test.ts': 1,
    // A claude that echoes the API key it got back, and a podman exec that passes a bare `-e NAME` on from its own env (#2489).
    'test/review-describe.test.ts': 2,
    'test/review-set-api.test.ts': 1,
    'test/run-tests-scope.test.ts': 1,
    'test/runner-agent.test.ts': 2,
    'test/runner-linux-scripts.test.ts': 1,
    'test/runner-slot-start.test.ts': 1, // root's id, install -o, runuser and systemd-run, so runner-slot.sh start runs whole as a plain user: no shared helper plays them
    'test/runner-slot-logs.test.ts': 1, // the same root-tool stand-ins for runner-slot.sh logs (id -u, stat, runuser), run as a plain user (#2443): no shared helper plays them
    'test/running-turn.test.ts': 1,
    'test/scheme-setup-land-build.test.ts': 2,
    'test/scheme-setup-land-ci.test.ts': 5,
    'test/scheme-setup-land-fast.test.ts': 2,
    'test/scheme-setup-land-lanes.test.ts': 3,
    'test/scheme-setup-land.test.ts': 3, // and a git pre-commit hook that stops the ship as it commits (#3079) and a git whose grep exits 2 (#3149): no shared helper plays either
    'test/scheme-sources.test.ts': 2,
    'test/sd-watchdog.test.ts': 1,
    'test/seal-restart.test.ts': 1,
    'test/secrets.test.ts': 1,
    'test/settled.test.ts': 1,
    'test/ship-line-races.test.ts': 2,
    'test/ship-line.test.ts': 1,
    'test/ship-path-auto-merge.test.ts': 1,
    'test/side-ask.test.ts': 1,
    'test/skill-evals.test.ts': 1,
    'test/spend-turn.test.ts': 1,
    'test/stale-docs.test.ts': 1,
    'test/status-trailer.test.ts': 1,
    'test/steer.test.ts': 1,
    'test/step-times.test.ts': 1,
    'test/stop-sigint.test.ts': 1,
    'test/strike-text.test.ts': 1,
    'test/test-habits.test.ts': 2,
    'test/time-log-explain-route.test.ts': 1,
    'test/turn-asker.test.ts': 1,
    'test/turn-cost.test.ts': 1,
    'test/turn-launch.test.ts': 1,
    'test/turn-line.test.ts': 1,
    'test/turn-person-env.test.ts': 1,
    'test/turn-setup.test.ts': 2,
    'test/turn-supervisor.test.ts': 3,
    'test/turn-survives.test.ts': 1,
    'test/typecheck.test.ts': 1,
    'test/types-only.test.ts': 1,
    'test/ultrareview.test.ts': 6,
    'test/unit-thp.test.ts': 1,
    'test/wait-records.test.ts': 1,
    'test/wake-when-live.test.ts': 1,
    'test/watchdog.test.ts': 2,
    'test/worker-join.test.ts': 1,
    'test/worker-systemd.test.ts': 1,
    'test/worktree-base.test.ts': 1,
    'test/worktree-deps.test.ts': 2,
  },
  'browser stub': {
    'test/app-browser.test.ts': 2,
    'test/base.test.js': 6,
    'test/chat-follow.test.js': 3,
    'test/chat-in-sight-browser.test.ts': 3,
    'test/chat-reading-browser.test.ts': 2,
    'test/chat.test.js': 1,
    'test/composer-keeps-work-browser.test.ts': 2,
    'test/composer.test.js': 5,
    'test/frame-protocol-browser.test.ts': 1,
    'test/inbox-order.test.js': 2,
    'test/inbox.test.js': 3,
    'test/instant-open-browser.test.ts': 3, // as refused-click's: the real server answers, and the page's fetch only holds a chosen answer back
    'test/files-page-browser.test.ts': 1, // as refused-click's: the real server answers, and the page's fetch only replays an older answer of its own
    'test/grow-list-browser.test.ts': 1, // as list-bounds: reads are counted, the real server answers
    'test/late-minion-links-browser.test.ts': 1, // as refused-click's: the real server answers all but the PR list, which reads GitHub
    'test/list-bounds.test.ts': 1, // no stub: the real server answers, and the page's fetch only notes what it asked for
    'test/machine-remove-browser.test.ts': 1,
    'test/openrouter.test.ts': 1,
    'test/rail-browser.test.ts': 2,
    'test/machine-signin-browser.test.ts': 1, // as send-queue's: the real server answers all but the one start it refuses
    'test/reconnect-browser.test.ts': 1,
    'test/reviews-page-browser.test.ts': 2,
    'test/schemes.test.js': 2,
    'test/selectact.test.js': 1,
    'test/refused-click-browser.test.ts': 1, // as send-queue's: the real server answers, and the page's fetch only holds chosen requests; page-stub replaces the server
    'test/send-queue-browser.test.ts': 1,
    'test/settings-saves-browser.test.ts': 3,
    'test/status-ci-pages-browser.test.ts': 1,
    'test/test-habits.test.ts': 1,
    'test/thing-menus-browser.test.ts': 1, // as refused-click's: the real server answers, and the page's fetch only holds back one request
    'test/unsent-words-browser.test.ts': 4, // as send-queue's: the real server answers, and the page's fetch only fails or notes a send
    'test/upload-browser.test.ts': 2,
  },
};

const root = join(import.meta.dirname, '..');
const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'test'], { cwd: root, encoding: 'utf8' })
  .split('\0')
  .filter((f) => isTest(f) && existsSync(join(root, f)) && f !== 'test/harness-copies.test.ts');

for (const [name, fam] of Object.entries(FAMILIES)) {
  test(`${name}: no new copy of the shared harness`, () => {
    const extra: string[] = [];
    for (const f of files) {
      const n = readFileSync(join(root, f), 'utf8').split('\n').filter(fam.copy).length;
      const kept = KEPT[name][f] ?? 0;
      if (n > kept) extra.push(`${f}: ${n} copies${kept ? ` (${kept} kept)` : ''}`);
    }
    assert.deepEqual(extra, [], `Use ${fam.use} instead of a copy. A copy that truly differs goes in KEPT with a why.`);
  });
  test(`${name}: a planted copy is found`, () => {
    for (const p of fam.planted) assert.equal(p.split('\n').filter(fam.copy).length, 1, p);
  });
}
