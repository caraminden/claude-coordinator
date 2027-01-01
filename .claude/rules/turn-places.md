---
paths:
  - "src/turn-launch.ts"
  - "src/machine-turn.ts"
  - "src/worker-join.ts"
  - "src/cloud-*.ts"
  - "src/cloud-*.mjs"
  - "src/ci-runner.ts"
  - "tools/land/ci.sh"
  - ".github/workflows/tests.yml"
  - "src/*-turn.ts"
  - "src/codex*.ts"
  - "src/gemini*.ts"
  - "src/plan-usage.ts"
  - "src/mcp-pool.ts"
  - "src/pool-client.mjs"
  - "public/machine-worker.mjs"
---

# A new place for turns or CI to run

When you add a place where a minion's turn, or part of one, runs away from perigee (a machine, a cloud
session, a container), or move where CI runs (GitHub's runners, a desktop, a fallback between them), these
go in the same ship, not in follow-ups:

- **An off switch a member can flip** without a deploy. It stops new work going there and says where that
  work runs instead. `CLOUD_OFF` in `src/cloud-pool.ts` and Pause all in `src/routes/machines.ts` are the
  existing examples.
- **Questions reach people** (a turn; a CI job asks none). When the turn there asks a question, someone in
  the chat sees it as a card,
  and the answer goes back to the turn. If the place can't do that, stop the turn from asking. `src/cloud-turn.mjs`
  does both (#2191).
- **What a stop or the switch does to work already running there.** Either it finishes, or it is brought
  back and rerun elsewhere (a turn on perigee, a CI job on the other runners). Say which, and test it.
- **What reads where the work ran.** List every reader that assumes the old place and update it, or put it
  in your brief's Done when. For CI: the CI page (`src/ci-view.ts`), the runner pool's
  books (`src/runner-pool.ts`), land reds and fallbacks. A reader you leave as it is goes in a handoff in this ship,
  not only in the risk reason, which nobody picks up.
- **What a second container shares with the first.** A lent PC runs two (`boxOf` in `public/machine-worker.mjs`): one
  for minions given the PC's own folders, one for the rest. They share the turns folder, the home volume and the
  network but count process ids apart, so a live process in one looks dead from the other. Give each container its own
  copy of any record kept by pid, as `poolDir` in `src/turn-launch.ts` does, or store which container the pid belongs
  to and let a holder in the other one expire by a heartbeat, as `src/codex-lock.ts` does.
- **A new runner** (a model other than Claude's, like Codex or Gemini): its readers are the files that already name
  an existing runner and not the new one. `comm -23 <(rg -l -i codex src public | sort) <(rg -l -i <new> src public | sort)`
  prints them; check each (the review gate, the progress bar's side checks, budgets, keepalives).

**Why:** #2153 put cloud sessions live with none of the first three, at 22:25 PST on 2026-11-26. Within 20 minutes a cloud
session's question had stranded on claude.ai, and Cara asked: "Lets turn off cloud sessions until we figure this out".
#2191 and #2193 were then built as follow-ups (`docs/retros/effort-worker-pool-across-machines-2026-11-27.md`, fix 2).
On 2026-11-27 #2209 moved ship CI to GitHub; the CI page still drew the desktop until Cara asked "should the CI page have
useful info on it?" (#2231), and the hold's desktop-shaped rules, named in #2209's risk reason, went to no one
(`docs/retros/effort-github-ship-ci-2026-11-27.md`, fix 1).
On 2026-12-01 Gemini (#2583) shipped as a runner while `src/review-gate.ts` still counted only Codex's review, and this
rule never loaded on its files (`docs/retros/effort-minions-on-gemini-2026-12-01.md`, fix 2).
On 2026-11-25 #2070 gave a lent PC its second container, sharing one tool-server record with the first; on 2026-12-31 both ran at
once and turns lost their Citadel tools for good (`docs/retros/effort-turns-work-wherever-they-run-2026-12-31.md`, finding 1).
