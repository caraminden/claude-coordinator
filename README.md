# Citadel

A shared web UI for running headless Claude Code sessions as **minions**. Several
people sign in, open a scheme, and talk to its **Taskmaster**: a long-lived
Claude session that creates, messages, renames and dismisses the scheme's other
minions. A sidebar lists the minions (running, waiting for input, errored,
dismissed), and any minion can also be opened and chatted with directly. Each
minion is one Claude Code session working in its own git worktree.

This is the proof-of-concept stage: minions, chat, live output and a board.

## How it works

- Each chat message spawns one `claude -p --input-format stream-json --output-format stream-json` process
  in the minion's working directory, with `--resume <session_id>` after the
  first turn. Idle minions cost nothing, and a restart loses nothing.
- Each turn runs in a memory group of its own (`systemd-run`, in
  `citadel-turns.slice`), its claude's output written to a file in
  `$DATA_DIR/run/turns/` that the server tails. A host turn starts in the shared
  turn supervisor (#1343, `src/turn-supervisor.mjs`, one process per turns folder
  and version, about 21 MB in all), which runs it in a scope of its own; a turn it
  can't take at once, and container, test and dev turns, get a node wrapper of their
  own instead (`src/turn-wrapper.mjs` in a unit, about 21 MB each). A turn outlives a
  supervisor crash and a new one adopts it; `TURN_SUPERVISOR=0` goes back to a wrapper
  per turn. A restart
  leaves running turns alone: the next server re-attaches and catches up, and the
  turns' MCP calls wait for it (up to 2 min). If `systemd-run` fails, the turn
  (or landing, or ultra review) still runs, inside the server: `/api/health`'s
  `fallbacks` counts those since start, and the first of each cause each day is a Mandate
  alert for every admin (`src/fallbacks.ts`).
- Each minion and Taskmaster gets its own temp folder, `$DATA_DIR/projects/<scheme id>/tmp/<ticket id>`
  (`TMPDIR`, `TMP`, `TEMP` and `CLAUDE_CODE_TMPDIR`), on disk rather than in the
  shared `/tmp` tmpfs. A dismissed minion's stays a day, so a reopen finds its files; server
  start and an hourly sweep then clear it (`sweepTmp`, `src/dismissed-cleanup.ts`).
- People sign in with their own login and password. An admin invites them from
  Settings → People with a one-time link (7 days) that sets their password; the
  same button makes a reset link later. Each person sees only the schemes they own
  or were added to (Settings → Members); admins see every scheme. A turn runs on
  the Claude plan of the person who sent its messages: the server's own login for
  its owner (the first admin), and everyone else's own linked Claude (below). A
  message from someone who hasn't linked is kept with a note.
- Passwords and keys go in the secret store (`src/secrets.ts`, #838), never a chat: a minion asks
  with a secret card (ask_question `secret`), people add, replace and delete theirs and their schemes'
  in Settings → Your account, and the message box asks before sending text that looks like one
  (`public/secret-check.js`). Values are sealed in `stored_secrets`, never shown again, dropped from
  off-box copies, and reach turns only as `$CITADEL_SECRET_<NAME>` env vars (the scheme's, plus a
  person's own when they are the only person who wrote in the turn and it runs as them; a minion's relay or
  a notice riding along changes nothing, and one that starts the turn alone brings none). A value a turn prints is masked in the chat
  and failure notes, but Claude's own session transcript keeps it, so minions are told never to print one.
  Contraptions read them by name (`GET /api/contraptions/secrets/<name>`).
- Every stream event is stored in SQLite and pushed to browsers over
  server-sent events.
- Messages sent while a turn is running are queued and sent together as the
  next turn. Messages reach Claude as `[Name]: text`.
- Tool calls stay out of the chat. Minions plan with the
  `plan` tool (#1275), and a Taskmaster's turns run with `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` to
  plan with
  TaskCreate/TaskUpdate; `public/progress.js` (shared by the server and the
  browser) replays the events into a readout in the minion bar:
  "Running tests… · 3 of 7 done", expandable to each step and the tool calls made while
  it was in progress. Each turn leaves one collapsed "Turn finished · N
  actions" line in the chat, and board cards show the same summary line.
- Images pasted, dropped or attached in the composer are shrunk in the browser
  if needed, saved under `projects/<id>/uploads/<ticket>/`, and sent to Claude
  as image blocks alongside the message text.
- `projects/<id>/shared/project/` is a folder every minion and the Taskmaster can read and
  write (`--add-dir`, plus a line in the system prompt) for handoffs, specs and notes. Its
  documents, pages, pictures and clips are listed in the scheme's Files view (`public/files.js`, with what
  minions linked), where people also upload into it: `inbox/` unless they pick a folder. The Taskmaster can
  also read and write the repo's Claude Code memory folder.
- Opening a scheme creates its Taskmaster minion on first visit. Its turns
  run with an extra MCP server (`src/mcp.ts`) whose tools call this app's API
  with a bearer token that only reaches that scheme's minions (never the
  Taskmaster itself). The one way past that is `message_taskmaster`, which
  messages another scheme's Taskmaster (never its minions): one the turn's person is also in (an admin is
  in all), or Citadel's from anywhere, labelled with who asks and whether they're a Citadel member;
  Citadel's may answer a scheme for 7 days after it last wrote (`src/access.ts`). A loop guard allows
  by default 6 messages per pair of Taskmasters in 10 minutes (a scheme can set 3–20, in 5–60
  minutes). The token is passed in the environment, not on the
  command line, so other users on the box can't read it from `ps`.
- A **contraption**'s own server (local, with its contraption key, never through Caddy) sends its people's
  bug reports and feature asks to its home scheme with `POST /api/contraptions/asks`: files (16 MiB in all
  as base64, or big ones up to 200 MiB each streamed first to `POST /api/contraptions/asks/files` and named by
  the id it answers) go into that scheme's shared folder under `inbox/<contraption>/<login>/`, and the ask reaches its
  Taskmaster labelled like `message_taskmaster`'s; a non-member's feature ask is a proposal only
  (`src/contraption-asks.ts`). Its body is `{ person, kind: 'bug' | 'feature', text, summary?, item?, files? }`:
  the chat shows a header line (kind, contraption, person, `item` such as an aura's name, at most 100
  characters) and `summary` (at most 200; without one, the text's first sentence), the full text behind a
  toggle; the Taskmaster's turn reads it all. An ask to change how the contraption itself behaves (its
  skills, prompts or agent instructions) is a feature ask like any other. A `kind: 'data'` ask (#318)
  only files, for a member or not: its files, plus `<time>-ask.json` beside them with `{ contraption,
  person, item, summary, text, files, at }` (`text` optional); no chat message, no wake, and its own loop
  cap of 60 per person in 10 minutes. All kinds answer 202 `{ scheme, member, proposal, files }`, data
  adding `sidecar`, the JSON's path.
- Each scheme can have **instructions** (up to 32,000 characters), edited on the
  scheme's Settings page (linked along the foot of the overview panel's account box). They're appended
  to the system prompt of the Taskmaster and every minion, so they apply from each one's next turn. "Import from Claude Code" lists
  the instruction and memory files of the login the app runs as (`~/.claude/CLAUDE.md`
  and `rules/`, the repo's `CLAUDE.md` files, and auto-memory) to add with a tick.
  A file upload or a paste works too. The Taskmaster can read and change them
  with its `get_project_instructions` and `set_project_instructions` tools.
- **Machines** lend minions MCP servers that run on people's own computers, such as a
  Godot editor that runs builds on a laptop. Add one in Settings, on the Machines tab,
  with **Connect a computer**: it shows one line for that computer (Windows, Linux or macOS)
  carrying a
  join code (one use, 15 minutes), which downloads `public/machine-agent.mjs` (Linux and macOS need
  Node 18+) and runs it in the background from then on. The row is named from the computer's
  hostname,
  which you can change. The agent reports what it found there:
  the names (never the commands or env) of the MCP servers in that computer's Claude Code
  config, servers its owner wrote under `"servers"` in `machine-agent.json` beside it, and
  that file's workspaces. A person ticks, in the machine's line, the one server and the folders
  it lends; the agent serves only what is ticked and what it found itself, so the app can
  name a server and never a command, and a tick needs no new token. The agent dials out to the app and holds an event stream open, so the computer
  needs no open ports and can be anywhere. A machine is off for a minion's turn unless the
  minion names it (#2351; the prompt
  lists the rest, to ask for; `windows` names the pooled screen tools, and server tools go by
  name too). A minion turn
  (never the Taskmaster's) gets each named machine that is online when it starts as an MCP
  server named after it
  (`mcp__<name>__…`): the turn's shared tool server links it through the app
  (`src/pool-machine.ts`, `src/machines.ts`) on its first call, answering its start from the
  machine's remembered tool list, and the agent runs a separate copy of the MCP server per session.
  Tokens are checked by their hash; a sealed copy (#1355) lets a machine's owner, and no one
  else, Show
  and Copy it again on its line, to set up another tool there. A new token or removing the machine disconnects it. With
  `MACHINES_URL` set (perigee uses its tailnet name), agents connect only there, on a second
  listener that serves nothing else, and the public address refuses them.
  An agent installed before ticks (started with `--claude-mcp <name>` or `-- <command>`)
  keeps lending what its command line says, shown as "set on that computer" until it is
  reinstalled with a new token. Each machine's notes ("never
  restart it", where the clone is) go into minion prompts while it is online. On Windows
  the install line registers a Task Scheduler task that starts the agent now and at every
  logon, in the person's own session, with no reboot; on macOS and Linux the agent installs
  itself as a launchd agent or a systemd user unit.
  **Workspace tools** (#90): the agent reads workspaces from that file, which only the computer's owner (or an admin, from the Machines page) edits:
  a folder, extra read-only folders, and named tasks with a fixed argv (no shell; a minion's
  arguments are appended only to a task that says `"args": true`). With a folder ticked (an older agent: its "All its folders" switch on),
  turns that name the machine also get `mcp__<name>-ws__…`: `workspaces`, `git_sync` (fetch
  origin, detached
  checkout; stops rather than overwrite local changes), `run_task`/`job` (one job per
  workspace, long ones return a job id), `read_file`, `list_files`, and `fetch_file`, which
  copies a file of up to 20 MB into the minion's shared files under `machine-files/<machine>/`.
  `stop_job` ends a running job and what it started. For the Windows test box (#369,
  `tools/win-test-box/`), `"screenshots": true` adds `screenshot` (the screen or one window as a PNG,
  copied over like `fetch_file`), and `"screen_lock": <file>` makes tasks (unless `"screen": false`)
  and screenshots take one lock file that the box's CI desktop jobs take too.
  A workspace its owner keeps on a branch (an Obsidian vault with Obsidian Git) sets
  `"git_sync": false`: `git_sync` refuses there, `workspaces` and the Machines page say it's off,
  and an agent whose workspaces all have it off doesn't offer the tool.
  A folder is added (#2373), and its tasks, read folders, `git_sync` and the `screenshots` switch are edited (#2468), from its row on the Machines page: the agent writes only that entry of the file, keeps the rest byte for byte with a `.bak` beside it, and refuses a file it can't splice safely, naming the line to write by hand. Task hints, `screen`, servers and the jobs block stay hand edits in that file.
  CI runners (`tools/ci-runner/`) are a role on the computer's row: switch it on and press
  **Set up** for the runner agent's install line.
  The agent re-reads the file when it changes. Builds still run whatever the repo's project
  files say, so this limits what minions can ask for; it is not a sandbox.
  The Taskmaster sees them too (#307): `list_machines` gives each machine its scheme can see
  (all of them for an admin's ask, else those its asker's minion turns there would get) with its
  live state, and `check_machine` opens a session like a turn's proxy, sends MCP `initialize` and
  `tools/list` to each server a turn would get, and reports pass or fail. It calls no tool.
- **GitHub** wakes a minion about its pull request. `src/github.ts` polls each open
  minion's branch for its newest PR with one `gh api graphql` call, one minion at a time
  (every 2 minutes while a PR is open, backing off to 15 while nothing changes; 30 for
  minions without one; every turn's end looks again soon). A CI verdict on the head commit,
  a new review or comment, or a merge or close is sent into the minion as a message from
  "GitHub". The gh account is the minions' own, so its remarks, merges and closes during that
  minion's turns are skipped, as are bots. Handled events are kept in `github_seen`, so
  nothing is sent twice, and a PR's first look sends nothing.
- **Push notifications**: "Notify me on this device" (Settings → Notifications) subscribes that
  browser (desktop, or the installed Android app) with Web Push, and once on, a scheme can be
  muted there, or the device kept to "Only my pinned minions": the minions that person pinned,
  anyone's, in schemes they're still in, plus the Taskmaster, which can't be pinned. Claude only pings for decisions, blockers and results: a question card (from a
  minion or the Taskmaster), a failed turn, or a minion set to ready, try or blocked; never for
  plain replies, and never the person who caused it. One notification per minion, replaced by the
  next; clicking it opens the minion. `src/push.ts` signs with VAPID and encrypts payloads
  (RFC 8291) using only `node:crypto`; the key pair is made on first start as `vapid.json` in
  `DATA_DIR` (mode 600). Replacing that file orphans every subscription.
- Schemes with a repo URL are cloned once; each minion gets
  `git worktree add -b ticket/<id>-<slug>` from the default branch.

No dependencies: Node 24+ runs the TypeScript directly (type stripping) and
uses the built-in `node:sqlite`. Nothing in `src/` imports a package: the devDependencies are
`@biomejs/biome`, the formatter (`biome.json`), `fast-check`, for the property tests only
(`test/lanes-property.test.ts`, `test/claims-property.test.ts`;
`docs/adr/0029-fast-check-for-tests-only.md`), and `typescript` with `@types/node`, for the type check
(`tsconfig.json` and the front end's two, `test/typecheck.test.ts`; `docs/adr/0034-typecheck-ratchet.md`). A fresh worktree gets them from `npm ci`.

## Layout

| Path | What |
| --- | --- |
| `server.ts` | HTTP server, JSON API, SSE stream, static files |
| `src/runner.ts` | Spawns `claude` turns, parses stream-json, queues messages |
| `src/wrapper-alive.ts` | Whether a turn's wrapper still runs, from its folder and `/proc`: on the thread at boot, off it for a followed turn's poll |
| `src/claude-events.ts`, `src/stream-events.ts` | Types for the Claude CLI's stream-json events and content blocks, and reading one event (what is stored, what it says the minion is doing) |
| `src/claude-bare.ts` | A turn whose init looks like a bare-mode start (#2691): its error, the Claude Code version marked bad, and new perigee turns sent back to the last good version |
| `src/claude-update.ts` | Keeping the server's Claude Code current (#2772): updates it when npm's `latest` is newer, and tells the Citadel Taskmaster when it stays 7 days behind |
| `src/thrown.ts` | `thrown(err)`: a caught value's error fields (message, code, stderr), typed |
| `src/gh-bodies.ts` | Types for the fields Citadel reads from GitHub's REST answers (runs, jobs, errors) |
| `src/turn-launch.ts` | What a turn is launched with: pinned copies of the server files, hooks, settings, env and tool lists |
| `src/prompts.ts` | The agent instructions: the minion and Taskmaster prompts, onboarding, and the messages a turn is sent |
| `src/mcp.ts` | The MCP server: each role's tool lists in order, who may call what, and the tools no family file holds yet; a tool's definition and handler live together in its `src/mcp-<family>.ts` |
| `src/mcp-call.ts` | What every family of MCP tools shares: the turn's settings, the API call, minion number lookups, shared field text |
| `src/mcp-apps.ts` | MCP tools for apps and contraptions: definitions and handlers (make_app, deploys, releases, app reads and turns) |
| `src/mcp-ship.ts` | MCP tools for shipping and CI: definitions and handlers (hand_off_land, wakes, the ship line, runners, CI files, ship lessons and unfixed faults) |
| `src/mcp-cards.ts` | MCP tools that put a card in front of a person: definitions and handlers (questions, steps, plans, proposals, approvals) |
| `src/routes/answer-once.ts` | A card's answer sent again while the first is still on its way: it waits for the first one's outcome, and nothing runs twice |
| `src/card-hold.ts`, `src/routes/card-hold.ts`, `public/card-hold.js` | A Taskmaster's hold on a minion's Ship It card (`hold_ship_card`): what refuses a press, its one route, and what the card says |
| `src/step-card.ts`, `src/routes/steps.ts`, `public/steps-card.js` | The steps card (`ask_steps`): a test a person does by hand, one step open at a time; its rules and words, its two routes, and the card on the page |
| `src/owed-steps.ts` | The steps by hand a minion still owes people (a card answered Doing it now or Later, an unfinished steps card): a ship leaves it open for them, and `hand_off_land` asks for `stay_open` |
| `src/mcp-scheme.ts` | MCP tools for a scheme's settings, instructions, properties, schedules and review set: definitions and handlers |
| `src/mcp-minions.ts` | MCP tools for minions and messages: definitions and handlers (create, read, message, close, claims, plan) |
| `src/mcp-lookup.ts` | MCP tools that look things up: definitions and handlers (searches, artifacts, machines and their jobs, usage) |
| `src/mcp-types.ts` | Types only: the API answers and requests `src/mcp.ts`'s tools read (#1799) |
| `src/approvals.ts` | Approval rules, plugin folders, and the Approve / Deny cards |
| `src/command-box.ts`, `tools/command-box`, `tools/box/` | The box a Taskmaster's shell commands run in (Landlock): what it may read and write, the hook's answer, the launcher, and the `git` its commands see, whose fetch goes to a helper outside (#2834, ADR 0059) |
| `src/taskmaster-cards.ts` | A Taskmaster's approval cards: the 2-minute hold, the cards it carried on without, and Allow always |
| `src/inbox.ts`, `public/inbox.js` | The Needs-you inbox: a scheme's open cards and ready/try minions, as a strip at the top of the minions list |
| `src/memory.ts` | Semantic memory (#331): the memory_chunks table, the background indexer (each person's message with the final reply, and minions' titles and notes; never tool output or person notes) and search by meaning behind `/api/projects/:project/memory` and the `search_memory` MCP tool |
| `src/schedules.ts`, `public/schedules.js` | Scheduled minions: cron parsing, the schedules table, and the panel the clock in the Minions header swaps in; the server's timer starts each due run as a fresh minion |
| `src/schedule-cards.ts` | One open card per schedule (#2842, ADR 0057): the line a held run shows, what a run's brief says about older unanswered cards, and closing those as "Replaced by #N" once its own is posted |
| `src/ship-words.ts` | What each ship changed for people, in its minion's words, and Citadel's own failed deployments ([ADR 0074](docs/adr/0074-ships-say-what-changed-for-people.md)) |
| `src/gone-live.ts`, `src/gone-live-watch.ts` | What went live from each person's own minions until their Got it: the card over the Taskmaster's message box and the Taskmaster's line ([ADR 0077](docs/adr/0077-one-card-of-what-went-live.md)); the watch saves each deployment as the Releases page reads it |
| `src/ship-hold.ts`, `src/risk-kinds.ts`, `src/routes/ship-hold.ts` | High-risk ships that go by themselves (#2848): what always asks a person, what starts and ends a hold on the rest, and what the Releases page and Minion rules say of it, with Ship now |
| `src/scheme-pause.ts`, `src/routes/scheme-pause.ts`, `public/scheme-pause.js` | Pause a scheme (#2803): the one saved fact schedules, triggers, kit syncs, Needs-you and the runner read, its Pause and Resume, and the catch-up a resume leaves in the Taskmaster's chat |
| `src/file-thread.ts`, `src/file-jobs.ts` | The one thread that walks folders and looks for scheme icons (#2892), so a page's file work is one message, not thousands of trips through Node's shared thread pool |
| `src/program-thread.ts` | The thread the server's `execFile` runs on, and one for the watchdog's ping (#3241): the kernel holds whoever starts a program until it is loaded, which on a busy box held every answer for seconds |
| `src/last-known.ts` | A page's read on a busy box (#2892): the last answer when the new one takes over 300 ms, for the Files list and the attention list's Status verdicts |
| `src/off-thread-reads.ts` | Reads that fetch thousands of scattered events (the scheme recap's counts, a schedule's ship count, a whole chat), run on a worker's read-only connection so they don't hold the server (#2663) |
| `src/chat-reads.ts` | What a whole stored chat says, for those reads: the reviews and judges a minion ran, what the minion index keeps of it |
| `src/effort-retros.ts` | Effort retros (#1751): when every minion sharing an `effortName` (named, or an unnamed start_after chain) has closed, the server starts a citadel:retro minion in that scheme; a judge that acts (Cara, 2026-11-24: "Start for real now"). Also `TroubleRetros` (#1796): a closed minion past four times its budget, or one a Taskmaster stepped up, gets one citadel:post-mortem minion, a second judge, log-only likewise |
| `src/tripwire.ts` | PreToolUse hook every turn gets: blocks known accidents (live data, checkout, units, keys) |
| `src/push.ts` | Web Push: VAPID keys and signing, payload encryption, when to notify |
| `src/machines.ts` | Relays MCP traffic between minion turns and connected machines |
| `src/tool-install.ts` | A Windows CI PC's CI tools install (MSVC, .NET 8, Godot), asked for by Citadel when a lent scheme needs one, or on its CI card, and run by its runner agent (#2529, #2576) |
| `src/running-turn.ts` | A running turn behind one interface (#1937, ADR 0024): signal, stop before its claude starts, alive, re-attach and what a restart would do to it, for each kind (the server's child, a unit or supervisor scope, a container), so the runner doesn't ask the kind for these |
| `src/kill-guard.c`, `src/kill-guard.ts` | The library loaded into everything a host turn runs (#3088): a signal to the systemd manager, a service, a login session or another minion's turn is refused, wherever the pid came from. A static or Go program, and a turn in a container, go without it; built once with the box's `cc` |
| `src/turn-files.ts` | What the server reads and writes in a running turn's folder off its own thread (#2137): a steer's append to steer.jsonl, in order, and the files a turn's end reads (steer.sent, stderr.log, a Codex log) |
| `src/turn-supervisor.mjs`, `src/supervisor-client.ts`, `src/turn-run.mjs` | The shared turn supervisor (#1343) that starts host turns' claude, each in a scope of its own; the runner's side of it; and what it and the per-turn wrapper (`src/turn-wrapper.mjs`) both run |
| `src/mcp-pool.ts`, `src/pool-client.mjs`, `src/pool-machine.ts` | The shared tool server (#1259): one process per place (a person's container, or the host) and pinned version serves every turn's `src/mcp.ts` tools and machine links over HTTP MCP, each call as the turn whose token reached it; the turn's wrapper starts it and keeps the turn registered. `TURN_POOL=0` goes back to helpers per turn |
| `src/machine-mcp.ts` | Per-turn stdio stand-in for a machine's MCP server, for a turn whose shared tool server won't start, and Codex turns |
| `src/server-tools.ts` | Tools the server itself runs for some schemes' minions (#2179), behind the machine proxies under their own names: `SERVER_TOOLS` says which schemes get each (perigee-godot: Delve and Peek Auras) |
| `public/machine-agent.mjs` | Agent people run on their own computers to connect them |
| `public/machine-boot-task.mjs` | Adds the machine agent's twin task at boot on Windows (#2416), run by the setup paste from an admin PowerShell |
| `src/cloud-pool.ts`, `src/cloud-turn.mjs` | Cloud sessions as the worker pool's first place for the jobs they may take (#2153): which minions go (research and ideation unless kept home, marked test sweeps; no step over 110 minutes (`CLOUD.stepMinutes`), no cap on sessions; a card start carries its handoff's text), their kept session, and the driver a cloud turn runs in claude's place (pty start, follow-ups, the result read off its `cloud/` branch) |
| `src/cloud-flakes.ts`, `tools/cloud-flake.ts`, `tools/cloud-flake-vm.sh` | Flaky tests' repeat runs in a cloud session (#2187): a minion's flake proof off perigee's CPU (home fallback: the burn-in), the nightly sweep of the flakiest files on main, its nights and costs on the Test health tab, and cloud sightings that start no fix minion and refuse no ship |
| `src/cloud-helper.ts`, `src/cloud-run-vm.mjs`, `tools/citadel-cloud` | Cloud helpers (#2200, ADR 0042): `citadel-cloud`, one step of a home minion's turn in a cloud session on the turn's own login (a command on its last commit, or a brief), its progress lines, the result back, and exit 69 to run it at home; the runner the session runs, which beats every 2 minutes and pushes the result itself; off behind the cloud helpers switch |
| `src/cloud-pick.ts` | citadel-cloud's pick of where a step runs (#2200, ADR 0042): a machine, GitHub's runners, a cloud session or home; pure, so the server's pick (Plot 13 S6) uses the same one |
| `src/machine-turn.ts` | A minion turn placed on a connected machine (Build 7): its `machine` file, the RunningTurn for it, and the agent's sync that keeps the server's copy of the turn folder in step |
| `src/machine-start.ts` | A turn's start on a connected machine (#3198): the step its worker is on, whether that still moves, when it counts as stuck and is taken back, and the working line people read meanwhile |
| `src/machine-away.ts` | When a worker machine is away (Build 7 T6): the record of what each machine holds of each minion, sending it home aside, clearing it once its minion has closed or the machine is removed, and the away turn's chat line and prompt |
| `src/machine-sync.ts` | The server's half of a machine turn's state (Build 7): its worktree, session, uploads and folders, sent before the turn and taken in at each checkpoint |
| `public/machine-sync.mjs` | The same, the part both sides share and the program a machine runs: worktree snapshots as git commits, packs, and folders by file list |
| `public/machine-worker.mjs` | The agent's worker: starts placed turns in a container on that computer, syncs their folders, forwards their tools' calls home; `--self-test` checks the container |
| `public/worker-agent.mjs` | A worker's own program on its owner's PC (Build 7): keeps its image current, holds the owner's caps, says which sign-ins are there, runs the self-test |
| `public/this-computer.js` | In the desktop app: the Machines page's This computer card, and the state its tray icon shows (#3035); the app's side is `desktop/this-pc.cjs`, `reach.cjs`, `tray.cjs` and `offline.html` |
| `public/this-computer-fix.js` | That card's Fix it (#3036): when it is offered, its steps, how it ended and the connection's log; the app's side is `desktop/connect-script.cjs`, which runs the script `/api/connection/<name>/fix` serves (`tools/lend/lend.ps1`, the connection part only) |
| `public/this-computer-setup.js` | That card's Set up this PC (#3038): when it is offered, its steps, a No, and the restart WSL can need; the app runs the script `/api/connection/<code or name>/setup` serves (the lend paste's, `tools/lend/lend.ps1`), and what it says after a restart comes from `GET /api/machines/:id/lend` |
| `public/machine-card.js` | A computer's row on the Machines page (#2939): how it is in a word, its one fix button, and what it opens to (For me, For my schemes, Folders, then When it lends, Its work and This computer), and the rows of others' computers lent to your schemes |
| `public/machine-problems.js` | What is wrong with your computers, one entry per cause with its fix in it (#3106): the part Needs you, a phone's line over the chat, Home's Broken now and the Machines page's To fix all draw |
| `public/machine-health.js` | How a computer is, in one toned word and one line, and the one thing that fixes it (Raise, Sign in, Update, Resume), for its row |
| `public/machine-lending.js` | When it lends and Its work in a computer's opened row: Pause, lending hours, battery, metered and upload limits, and what CI uses there |
| `public/machine-folders.js` | Folders minions may use, in a computer's opened row: one list and one Add that asks who uses the folder |
| `public/machine-agent-copies.js` | A computer's row: "Needs you to sign in" while the copy Windows started at boot holds it, and two copies on one token side by side with Keep this one (#2416) |
| `public/machine-role-cards.js`, `src/machine-pause.ts` | A machine's role parts its row uses (switching a role, its state, scheme chips, limits that save from the page, the order line), and Pause all with its one click back, by itself at its time when it has one |
| `src/machine-problems.ts` | What is wrong with each of a person's computers, one entry per cause: what stopped, why, since when, and its one button or who it waits for (#3106); Needs you, Home and the Machines page draw it |
| `src/agent-links.ts` | Why each PC's machine agent lost its connection (#3150): what the server saw, what the agent said as it came back, and whether its CI runner held |
| `src/machine-notices.ts` | Telling a machine's owner when their PC needs them (friends' PCs F2): away, a sign-in, low disk, a failed daily check, build images a ship changed, an agent that keeps reconnecting or two copies on one token, a Set up they pressed that failed, by push, once per spell and held overnight; and each switched-on role's daily check |
| `src/machine-fit.ts` | Can this machine take this job now (#2515): the one reason (being removed, offline for the agent the kind needs, the owner's Pause and manners for CI and builds, the jobs' Pause for GPU jobs) every placer reads, and what fills the scheduler's `Place.off` |
| `src/box-jobs.ts` | News of a followed job to its minion, taken back once old (#3063), and the jobs minions started with a PC's workspace tools and whose they are (#2856): reading one's result or stopping it books no screen or thread, and after a restart a minion's Windows tools go back to the PC that has it |
| `src/machine-pick.ts` | Automatic use (Build 7 M5): which Windows screen machine a minion's pooled `mcp__windows__` tools use (sticky while it stays eligible), and where a GPU job with no machine named goes |
| `src/turn-tools.ts` | Which lent machines, server tools and the Windows pool a minion's turn gets (#2351): only the names on its machines list, the rest named in its prompt as off; the names a scheme may list, and the guard that flags an unnamed one a turn started with |
| `public/machine-rows.js` | Every row of the Machines page, the VMs inside their hosts too, and a row as the page holds it now |
| `public/machine-remove.js` | Removing a machine on the Machines page: the Removing… row and the command that takes a worker off its PC |
| `src/role-setup.ts`, `src/machine-proof.ts`, `src/routes/role-setup.ts`, `public/role-setup.js`, `public/role-setup-card.js`, `public/role-setup-agent.mjs` | A role's Set up and self-test (Build 7 M4): the server's runs kept on the role, the card's buttons and steps, the administrator command made from fixed words, and the agent's steps, which it downloads at each press; CI's last step is a real job on the PC (`machine-proof.ts`, `.github/workflows/machine-proof.yml`: the `proof-pc-<id>` label keeps it to that PC) |
| `src/routes/machine-lend.ts`, `tools/lend/` | The lend paste (friends' PCs F8): one line in normal PowerShell sets up a new Windows PC with a join code, or updates a connected one in place with the token its task holds (Update this PC). It gets a portable Node, starts the agent, makes the WSL disks sparse, asks for admin once (`lend-admin.ps1`: Git, the CI runner agent, WSL, the boot task) and after a WSL install runs again at the next sign-in; each step goes to Citadel and shows live in the Connect wizard |
| `src/test-box.ts`, `src/routes/test-box.ts`, `public/test-box-part.js`, `public/machine-testbox-agent.mjs` | The Windows test box Citadel makes on a lent PC (friends' PCs F10): its owner's opt-in on the PC's card and at the end of the Connect wizard (greyed on Home), the box's row made as the PC's VM lending the screen and CI, and the PC agent's ask each minute (run, save while the PC is short on memory, paused or held by its owner's manners, off), which it writes for the SYSTEM task the admin step installed (`tools/win-test-box/box-host.ps1`) |
| `src/worker-join.ts`, `public/machine-worker-row.js` | Joining a machine as a worker: the server's side of that program and its self-test, and Minion turns on the machine's row of the Machines page |
| `public/signin-card.js` | The chat's notice that a Claude sign-in expired or runs out soon: the link to where it is fixed, and a computer's sign-in run inside the card (#3106) |
| `src/worker-signin.ts`, `public/machine-signin.js` | Signing a computer in to Claude from the Machines page: how a sign-in its worker runs stands, how long it may take and how it ended, and its button, link and code box on the row |
| `src/folder-asks.ts` | Folders added when first needed (#2599): which folder on a machine is a scheme's, the Windows screen role's "no folder yet" schemes, and a minion's ask for the Windows tools with none: one card to the machine's owner whose click clones the repo, adds the run and build tasks and ticks it, and the waiting minions told once it's there |
| `src/machine-folders.ts`, `src/routes/machine-folders.ts`, `public/machine-folders-agent.mjs`, `public/machine-folder-edit.js`, `public/machine-config-edit.js` | Folders added from the Machines page (#2373): the owner's add, removal, path suggestions and a scheme's repo cloned there, and (#2468, owner or admin) a folder's tasks, read folders, git sync and the screenshots switch (`machine-folder-edit.js` on the card), and (#2472) a task's hints and screen switch, MCP servers and the GPU jobs block's limits and folders (`machine-config-edit.js`), sent to the machine's agent, which takes `machine-folders-agent.mjs` from the app at each ask and writes only that entry of its own machine-agent.json |
| `src/host-reach.ts` | What a minion marked for a machine reaches on its owner's turn there (Build 7 T8): who gets it, the `run_on_host` starts sent to that PC's agent, and the chat's line on what it wrote to the owner's folders |
| `tools/worker/` | What makes a PC a worker, served at `/worker-setup/`: `install-worker.ps1` (Windows, a WSL distro of its own), `install-worker.sh` (Linux and inside that distro), and `citadel-worker`, the owner's sign-ins and caps there |
| `tools/build-images/`, `.github/workflows/build-images.yml` | Citadel's build images for a machine's Builds role (Android, Node, Rust; H1): their Dockerfiles, the hello-world APK the self-test builds, and `images.json`, each pinned by digest, which the server hands the agent at Set up; the workflow builds, checks and pushes them to ghcr.io |
| `kit/android-shell/test-harness/`, `.github/workflows/android-shell.yml` | The shared Android shell's JVM tests on CI (#2690): a small Gradle project that pulls Capacitor's Android library at the apps' version, and the workflow that runs `testDebugUnitTest` on GitHub's runner whenever a push changes `kit/android-shell/` |
| `public/refstate.js` | Paints minion links in chat (`a.thread-ref`) by their minion's state: waiting, working, deployed (`refBucket` in `public/threadstate.js`) |
| `src/github.ts` | Watches minions' pull requests and messages them about CI, reviews and merges |
| `src/workspace.ts` | Clones scheme repos, creates per-ticket worktrees |
| `src/instructions.ts` | Finds Claude Code instruction and memory files to import as scheme instructions |
| `src/kill-wave.ts` | Turns that died together with no record of how: their notes say how many and in which container (#1938) |
| `src/turn-row.ts` | One turn's row: what a result event says of it, and its write, shared by `recordTurn` and `backfillTurns` (#1877) |
| `src/db.ts`, `src/db-schema.ts`, `src/db-rows.ts` | The SQLite database: `db.ts` opens it and holds the migrations, settings and area list; `db-schema` is the CREATE TABLE text; `db-rows` holds the row types and the option lists and limits that go with them, which `db.ts` re-exports |
| `src/auth.ts` | Per-person sign-in (and the admin's shared password), invite links, signed session cookies |
| `src/avatar.ts`, `public/avatars.js`, `public/avatar-card.js` | Speaker avatars in chat, a person's own switch (off until turned on) and picture: saved, marked on every speaker's name (drawn by `public/avatars.css`), and its account row |
| `src/access.ts`, `src/routes/people.ts`, `public/people.js` | Who sees what: news filtered by scheme membership, the turn gate, People and Members |
| `public/` | Front end (vanilla JS, no build); its files are in the rows below |
| `kit/` | The Citadel kit: a Claude Code plugin (skills, agents, hooks) every turn of every scheme loads |
| `public/progress.js` | Task-list and step tracking, shared with the server |
| `deploy/claude-coordinator.service` | systemd user unit, with drop-ins in `.service.d/`; `citadelserver.slice` is its own memory room, `citadel.slice` caps what it runs, `claude-coordinator.socket` holds the port across restarts |
| `deploy/citadel-embed.service`, `deploy/embed-install.sh` | Semantic memory's embedding model (llama-server with Qwen3-Embedding-0.6B on localhost:21434) and its installer |
| `deploy/host-tools.json`, `tools/host-tools.ts` | The tools minions asked for and a Citadel member approved (#1147, ADR 0019); `node tools/host-tools.ts install` puts them on a fresh box, `check` names what it lacks |
| `tools/move-databases.sh` | Moves the live databases to another drive, or back, inside one restart (#3186); a person runs it |
| `deploy/backup.sh`, `deploy/prune.sh` | Nightly database backup; pruning of long-closed minions (each with a `.service` and `.timer`) |
| `tools/shared-history.ts` | The nightly history of every scheme's shared folder, run by backup.sh, its off-box copies, and the commands that get a file back, take one out or restore a history (#3189, #3191) |
| `deploy/offbox.sh`, `deploy/offbox-serve.sh`, `deploy/desktop/` | The off-box copy set backup.sh refreshes, the forced command the desktop's key runs, and the desktop's pull script and setup |
| `tools/land.sh` | Lands a minion's branch: rebase onto main, test, fast-forward main, deploy, under the deploy lock; `--into build/<n>` and `--build` for build branches |
| `tools/land/` | land.sh's parts, sourced up front (definitions only); land.sh keeps the arguments, locks, traps, re-execs and the order of the phases: `common.sh` (retro log, phase times, gh calls), `prepare.sh` (before the line: base, number merges, conflicts, smoke), `build.sh` (build branches), `guards.sh` (guard tests, boot check), `ci.sh` (waiting on CI, reruns, flakes), `train.sh` (the ship train and its verdict), `early.sh` (early runs), `blame.sh` (whose ship a red is: suspects, pin, bisect), `main-red.sh` (main's own red, known flakes), `rebase.sh` (the rebase phase and the rewrites after it), `gate.sh` (the checks before CI, the gate and its verdict switch), `settings.sh` (the gate's settings), `ship.sh` (main moving, the deploy, main going back), `quick.sh` (the gap train: a quick train right after a full one, off by default) |
| `tools/citadel-slow-disk` | One command on a slow disk: reads, fsyncs or renames under one folder delayed, each call logged, to bring back freezes and flaky tests (#3236); on every turn's PATH, and `citadel:diagnosing-bugs` says when |
| `tools/deploy-queue.sh` | The line for the deploy lock, and whether another Citadel job has the CI desktop, sourced by `land.sh` and `deploy.sh`: oldest waiter first, each told its place |
| `tools/deploy.sh`, `tools/boot-check.ts` | Safe deploys: checks, front-end reloads, restarts that keep turns running, rollback |
| `tools/ci-runner/`, `src/ci-runner.ts`, `public/runner-agent.mjs`, `public/tool-install.mjs` | Every scheme's CI on members' PCs: the runner agent there (installed once, as SYSTEM, by CI's Set up) that starts a one-job runner for each job the runner pool places on it and lists a scheme's runners when a member asks (`ci_runners`, list only since Build 11 P7), its scripts, the `runs-on` line, and the route that gives a runner slot its scheme's names (never a token) |
| `src/ci-lost.ts` | A CI job whose machine dropped off the network runs again on one with room (#2909), at most twice, and one whose PC couldn't look up an address, once (#2997): which jobs, and what holds their red meanwhile |
| `src/ci-told.ts` | What CI health keeps past GitHub's short run lists: which dispatched runs' attempts their minions heard, and when the ship fallback streak was last cleared |
| `src/runner-slots.ts` | One-job runners in warm slot folders (runner pool P2, #2269): mints a slot's just-in-time runner config, holds it under a one-time id for the slot's low-rights launcher, asks the runner agent to start the slot, takes its reports and removes what its runners left on GitHub |
| `src/pre-ship.ts` | The full suite on GitHub while a minion waits for its go to ship (#2210): its branch squashed onto main is pushed to `pre/<branch>` in every scheme whose repo is public and has a workflow on `pre/**`; the newest commit only, the result in the minion's chat (a red wakes it), and cancelled for a ship's run (land.sh's `pre_yield`), then run again |
| `src/ci-store.ts`, `src/routes/ci-store.ts`, `kit/skills/ci-store/` | Citadel's own store for what CI builds, in place of GitHub's artifact storage: a job on a scheme's runner uploads to the machines address with GitHub's run token for the job (no secret), files are kept in each scheme's own folder (`projects/<id>/ci-store/`) with a `ci_files` row, read by URL or the `ci_files` tool, and swept by rule (reports 7 days, the newest 5 build runs and 10 release runs per workflow and target, plus any release younger than 180 days, 20 GiB a scheme, 60 GiB in all). The kit skill carries the upload script and the rules for workflows |
| `src/routes/all.ts`, `src/routes/app.ts`, `src/routes/judge.ts`, `src/routes/projects.ts`, `src/routes/proposals.ts`, `src/routes/tickets.ts`, `src/routes/ticket-cards.ts`, `src/routes/ticket-calls.ts` | The HTTP routes `server.ts` mounts, one file per area: `all.ts` is the table that mounts the rest, `app.ts` the app-wide ones (status, health, settings), `projects.ts` schemes (and `LINE_FIELDS`, what a minion's line in `list_tickets` carries), `tickets.ts` minions and their chats, `ticket-cards.ts` the cards waiting on people in them (questions, secrets, the answers), `ticket-calls.ts` what a minion's own turn asks of the server (status, messages, shipping, waits, closing), `proposals.ts` what a minion asks a person for in its chat (plans, machine notes and lending, host tools, release keys, tool-call approvals) and their verdicts |
| `src/routes/ci-pool.ts`, `src/routes/cloud-helpers.ts`, `src/routes/contraptions.ts`, `src/routes/desktop.ts`, `src/routes/files.ts`, `src/routes/gone-live.ts`, `src/routes/jobs.ts`, `src/routes/machines.ts`, `src/routes/heavy.ts`, `src/routes/heavy-builds.ts`, `src/routes/memory-curator.ts`, `src/routes/minion-jobs.ts`, `src/routes/push.ts`, `src/routes/sched-jobs.ts`, `src/routes/sched-ask.ts`, `src/routes/reviews.ts`, `src/routes/schedule-api.ts`, `src/routes/skills.ts`, `src/routes/units.ts`, `src/routes/urgent.ts`, `src/routes/usage.ts`, `src/routes/workers.ts` | More routes: the runner pool's line (`/api/ci/pool`), cloud helpers (their switch and the nightly cloud sweep), contraption apps, desktop update feeds, the shared folder's files, host jobs, machines, the memory curator, Web Push, the Jobs page's read (Plot 13 S2, #2433: the books by place, with each place's room and the Waiting order; its page is `public/sched-jobs.js`), the one ask call for a job (Plot 13 S7: minions and apps ask for a build, GPU job or cloud step and are told placed, waiting or refused; citadel-heavy's book, citadel-cloud's ask and queue_job are fronts on it), the Reviewers page, a schedule's request and reply (fields, standard audit part, view), skills, systemd units, and usage |
| `src/db/artifacts.ts`, `src/db/cabals.ts`, `src/db/cards.ts`, `src/db/ci-numbers.ts`, `src/db/claude-state.ts`, `src/db/contraption-runs.ts`, `src/db/contraptions.ts`, `src/db/credentials.ts`, `src/db/deliveries.ts`, `src/db/events.ts`, `src/db/flakes.ts`, `src/db/health.ts`, `src/db/machines.ts`, `src/db/minions.ts`, `src/db/people.ts`, `src/db/push.ts`, `src/db/read-warm.ts`, `src/db/releases.ts`, `src/db/runner-pool.ts`, `src/db/sched-jobs.ts`, `src/db/app-requests.ts`, `src/db/schemes.ts`, `src/db/seen.ts`, `src/db/settings.ts`, `src/db/slow-moments.ts`, `src/db/turns.ts`, `src/db/views.ts`, `src/db/wait-records.ts` | `src/db.ts`'s area files (`test/db-areas.test.ts`): a new query goes in its area's file. Artifacts, cabal boards' rows, asks and logs, CI files and pins, open and recent cards, CI numbers, saved Claude state, contraption stop and restart runs, contraptions (sessions, turns, audits, errors), credentials and secrets (OpenRouter calls too), delivery rows, the chat log's events, flaky tests, health events and host samples, machines, minions, people (users, members, what each can see), push subscriptions, the readers' warm-up, releases and what shipped, the runner pool's jobs, the books' rows (`sched_jobs`), schemes and instructions, what a person has seen and pinned (the recap too), settings, the slow moments pages report (#1752), turns and what they cost, and the read-only views; SQL two of them share goes in `src/db-rows.ts` |
| `src/db-begin.ts`, `src/db-copy.ts`, `src/db-keys.ts`, `src/db-home.ts`, `src/db-nocow.ts`, `src/db-view.ts`, `src/db-warmer.ts`, `src/db-writer.ts`, `src/hot-reads.ts`, `src/checkpoint.ts`, `src/events-db.ts`, `src/cache-health.ts`, `src/host-check.ts` | Around the database: starting a transaction that locks only the main file (`db-begin`), consistent copies, settings key builders, the no-copy-on-write file, the read-only secret-masked query (`db-view`), keeping the file in memory, the writer thread, the hottest reads seeing its queued writes, WAL checkpoints, the chat log's own file, and the host checks a container turn asks for |
| `src/front.ts`, `src/reader.ts`, `src/collect.ts` (a route called in-process, its answer kept), `src/reader-live.ts`, `src/read-scope.ts`, `src/only-reads.ts`, `src/handover.ts`, `src/warm-up.ts` (what a handover's new server reads before it says ready), `src/answer-time.ts`, `src/box-capacity.ts` (how many minions fit), `src/realtime.ts`, `src/loop-lag.ts`, `src/safely.ts`, `src/sd-watchdog.ts`, `src/watchdog.ts`, `src/keepalive.ts`, `src/keepalive-run.ts` (running them), `src/settled.ts`, `src/soon.ts`, `src/server-work.ts` | The server's threads and staying up (#1563): the front thread that owns the socket, reader threads that answer people's reads, the warm handover, answer timing, event-loop lag, keeping one failing request from taking it down, the watchdogs, what the process is still doing, and telling a burst of changes once |
| `src/config.ts`, `src/http.ts`, `src/proxy.ts`, `src/ports.ts`, `src/exec.ts`, `src/shell.ts`, `src/clock.ts`, `src/every.ts`, `src/within.ts`, `src/pacific.ts`, `src/quote.ts`, `src/icons.ts`, `src/wording.ts`, `src/theme.ts`, `src/breathe.ts`, `src/exit-with-parent.ts`, `src/fault-points.ts`, `src/json-lines.ts` | Small shared plumbing: server.ts's settings, HTTP helpers, a stream's JSON lines, streaming to a local port, test ports, running programs, shell quoting, the clock, periodic jobs, a time limit on a queued step, Pacific times, icons and the words people read |
| `src/books.ts`, `src/books-ingest.ts` | The books (Plot 13 S0, #2431): a `sched_jobs` row for every job of every kind as its placer placed it, through one write (`bookRows`), and the reader that books perigee's heavy jobs and cloud steps from the lines they write as they end. A turn's measured CPU is `src/turn-cpu.ts` |
| `src/scheduler.ts`, `src/sched-watch.ts`, `tools/sched-replay.ts` | The one job scheduler's core (Plot 13 S1, #2432): the pure `place()` over every kind of job and every place (one room rule, one order, the ask's types), and its watcher, which places nothing: for each job in the books it writes where it would have put it, at the moment it was asked, in `sched_would`. `tools/sched-replay.ts <db> <day>` replays a day's turns and CI jobs through it |
| `src/sched-gate.ts` | The scheduler's gate (Plot 13 S3, #2434): on every machine, CI, builds, GPU jobs, Windows screens and owners' turns ask it for room and start only with a booking (a short lease until the books show the start); perigee's own jobs still go by its lanes behind the `sched-perigee` switch |
| `src/sched-outside.ts` | GitHub's runners and each person's cloud sessions as the scheduler's places (Plot 13 S6, #2437): Citadel's jobs on GitHub per account of 20, overflow held while a ship's tests wait there, and citadel-cloud's step placed and booked by the server, on its asker's own login only; off behind the `sched-outside` switch |
| `src/turn-*.ts`, `src/worker-wait.ts`, `src/machine-pools.ts`, `src/machine-needs.ts` (what a minion needs of where its turn runs, commands, paths and windows, its scheme's and its own, each place's answers and the one matcher that places by them, machine needs N1; mise for a repo's mise.toml since #2456), `src/needs-probe.mjs` (the one `sh -c` that answers a list of needs, in a turn's own box just before Claude starts), `src/needs-wait.ts` (when no place has what a minion needs: its blocked line, its owner's card and its Taskmaster's one wake per need, machine needs N3), `src/machine-rank.ts` (which machine a job goes to first), `src/heavy-place.ts` (heavy jobs' sizes, and Windows test runs' room asks, #2120), `src/runner-pool.ts` (the runner pool's line and placing rule, and its books of every CI job it sees), `src/heavy-builds.ts` (where citadel-heavy sends a job whose files come back, or in a scheme with no CI: a machine's Builds role, perigee last, H2), `src/booked-now.ts` (what each lent PC has booked by CI and turns, and which turns wait, for the Workers tile, #2491), `src/heavy-now.ts` (each place's running and waiting heavy jobs, for the Workers tile, #2109), `src/heavy-book.ts` (perigee's measured room with the server's share set aside, and citadel-heavy's bookings there behind the `sched-perigee` switch, Plot 13 S5), `src/runs-on.ts`, `src/card-wait.ts`, `src/fresh.ts` (fresh starts and their handoffs), `src/starting-turns.ts` (the turns that have left the line but don't run yet, their session's restore included: what Stop and the list ask, #2844), `src/launch-build.ts` (what a turn is launched with: its folder, prompt, review set and launch plan), `src/turn-view.ts` (a minion as the API shows it, one and a list's rows), `src/turn-folder.ts` (a built launch's folder filled: the keepalive fingerprint, the session put back from the database, the prompt, spec, cloud and machine files), `src/turn-refs.ts` (a minion's card links and the scheme-refs snapshot its link check reads), `src/turn-progress.ts` (a minion's task list as its readout shows it, and the steps it finished), `src/turn-spend.ts` (a running turn's spend meter and the minion's budget marks), `src/plan-usage.ts` (each plan's Claude and Codex usage, and whose plan a turn runs on), `src/urgent.ts`, `src/start-now.ts`, `src/line-place.ts`, `src/compactions.ts`, `src/cut-offs.ts`, `src/ship-trail.ts`, `src/urgent-fixes.ts`, `src/pin-spares.ts`, `src/fallbacks.ts`, `src/sessions.ts`, `src/resumes.ts`, `src/quiet.ts`, `src/hide-tokens.ts`, `src/hook-*.ts`, `src/pre-tool-hook.ts`, `src/link-check.ts`, `src/grunts.ts`, `src/grunt-fill.ts` (past Grunts' tokens, filled once from their transcripts, #3254), `src/done-lines.ts`, `src/send-ids.ts`, `src/minion-queue.ts`, `src/prompt-hashes.ts`, `src/prompt-hold.ts`, `src/tool-hold.ts`, `src/prompt-cost.ts`, `src/status-trailer.ts`, `src/minion-jobs.ts`, `src/turn-wrapper.mjs`, `src/proc-ticks.mjs` (a turn tree's CPU from /proc, for perigee's sampler and a PC turn's wrapper, Plot 13 S4) | Turns: images, outcomes and temp files per turn, spare copies of the pinned server files, jobs `systemd-run` couldn't start in their own unit, the Claude session files a resume needs, the auto-resume waits, the worker pool and the line of turns waiting for one (`turn-line.ts`), the owner's order across their machines (`machine-rank.ts`), who is marked Urgent (`urgent.ts`), whose minion has a worker of its own past the pool (`start-now.ts`), what puts one ahead inside a share (`line-place.ts`), the server's own Urgent marks (`urgent-fixes.ts`), noticing a quiet turn, hiding the GitHub token from `env`, its settings keys (`turn-keys.ts`), what a turn is given and reports (`turn-messages.ts`), its process started, followed and stopped (`turn-follow.ts`), what each line of its stream does (`turn-events.ts`), the hooks every turn gets, the Stop hook that checks links, Grunts, the done-lines rule, one durable queue per minion, the jobs and waits that outlive a turn (`minion-jobs.ts`; `tools/citadel-job`), the commands a time limit cut off (`cut-offs.ts`), each ship's places and stages for the time log (`ship-trail.ts`), what each turn was launched with and what it costs, and the status line a reply ends on |
| `src/owner-busy.ts`, `src/routes/owner-busy.ts` | Build 11 P4: a CI machine's Pause (an hour, until tomorrow 8 AM, until resumed) and its owner's busy spells (a game or full-screen app in front, from the machine agent; the owner's own CPU over half for 2 minutes; free memory under the next job's need; clears after 5 quiet minutes), which stop the runner pool starting new jobs there; "Run CI anyway" for one spell. Its numbers live in `BUSY`. |
| `src/runner-fallback.ts` | Build 11 P5: where a pool job goes when no machine could take it for 10 minutes: GitHub's runners for a public repo, perigee's podman runner (one at a time, while quiet) for a private repo's Linux job, GitHub's paid minutes under 80% of the included ones for a private repo's Windows job; the Taskmaster's notice and the ship line's "waiting for a machine" |
| `src/tripwire-base.ts`, `src/tripwire-blocks.ts`, `src/tripwire-git.ts` | The tripwire's pieces: base paths, the summary of what it blocks, and its git rules (`src/tripwire.ts`) |
| `src/tripwire-judge.ts` | An approval card's tripwire verdict, worked out in a worker thread so the server's thread never waits on the disk or git for it; fails closed |
| `src/time-log.ts` (where a minion's time went, cut from its stored events), `src/time-log-explain.ts` (Explain: Haiku's reading of each step, on the presser's login), `src/routes/time-log.ts`, `src/day-strips.ts` and `src/routes/day-strips.ts` (a scheme's minions that went live on a day, each cut from start to live), `src/new-minion.ts`, `src/taskmaster-files.ts`, `src/brief-lint.ts`, `src/brief-names.ts`, `src/minion-index.ts`, `src/minion-budget.ts`, `src/minion-relay.ts`, `src/held-mail.ts`, `src/needs.ts`, `src/mentions.ts`, `src/handoff-tidy.ts`, `src/held-starts.ts`, `src/reaper.ts`, `src/closing.ts`, `src/dismissed-cleanup.ts`, `src/worktree-sweep.ts`, `src/worktree-deps.ts`, `src/tmp-sweep.ts`, `src/branch.ts`, `src/builds.ts`, `src/prlinks.ts`, `src/repo-slug.ts`, `src/live-facts.ts`, `src/live-state.ts`, `src/history.ts`, `src/properties.ts`, `src/property-seed.ts`, `src/first-week.ts`, `src/stuck-list.ts` | Minions: starting one and linting its brief, files relayed across schemes, searching past ones, their budgets, messages between them and what a message needs, held mail with seals, sleep and the loop guard (`held-mail`), Needs-you mentions, handoff clean-up, queued starts, what a closed one left running, dismissing one and what keeps it open (`closing`), removing a dismissed one's folders and restoring a reopened one's (`dismissed-cleanup`), sweeps of worktrees and temp files, a worktree's installed dependencies, a ticket's branch and PR, build branches, live facts, chat history, the property registry, and the first-week check |
| `src/plan-cards.ts`, `src/card-links.ts`, `src/card-tools-down.ts` (whether a turn found the card tools out of reach, so the end-of-turn checks ask for no card, #3212; twin of `kit/hooks/card-tools-down.ts`), `src/card-label.ts`, `src/card-twins.ts`, `src/setting-asks.ts`, `src/setting-cards.ts` and `src/settings-registry.ts` (`propose_setting`: every setting an agent can ask for, and the card that saves it through its page's route, #3111), `src/routes/settings-ask.ts`, `public/setting-card.js`, `src/card-starts.ts`, `src/card-questions.ts`, `src/why-not.ts`, `src/ask-form.ts`, `src/merge-card.ts`, `src/doc-preview.ts`, `src/side-ask.ts`, `src/side-guard.ts`, `src/taskmaster-reads.ts`, `src/scratch.ts`, `src/slash-commands.ts`, `src/show-parts.ts`, `src/mcp-media.ts`, `src/mcp-text.ts`, `src/pool-context.ts` | Cards and MCP tool answers: plan and question cards, the checks on a question, secret or choices card before it is posted (#2875), links to them, refusing twin cards, sending back a card that asks for a setting change with no button or link (#3107), a pick that starts its minion (#2050), forms, the PR behind a merge approval, picture previews, side asks, which Taskmaster shell and Read calls only read and so need no card (#2814), the commands a side question may run (`side-guard`, its own allow-list), guarding the variables in a minion's `rm` of its own scratch (#2828), slash commands, and the text and media halves of `src/mcp.ts` |
| `src/ship-*.ts`, `src/armed-handoff.ts`, `src/land.ts`, `src/land-news.ts`, `src/land-reds.ts`, `src/lanes.ts`, `src/last-green.ts`, `src/rollback.ts`, `src/rollback-starters.ts`, `src/main-rollback.ts`, `src/auto-deploy.ts`, `src/deploy-watch.ts`, `src/fast-mode.ts`, `src/quick-view.ts`, `src/fix-proof.ts`, `src/critic-gate.ts`, `src/review-gate.ts`, `src/judge-gate.ts`, `src/standing-checks.ts`, `src/standard-audits.ts`, `src/unit-drift.ts`, `src/unit-thp.ts`, `src/kit-sync.ts`, `src/kit-sync-ci.ts`, `src/kit-ui-check.ts` | Shipping: the ship line and its state, risk, status and failures, ship lessons, the land tool, hand-offs armed for the pipeline lane, land lanes, last green and the rollback, telling minions cut from commits a reset took off main, a scheme's CI run on its main when a deploy changes the UI kit its tests load, auto-deploy, the post-deploy watch, fast mode, what the Releases page says about quick trains, a bug fix's proof, the critic gate, the review gate, a big ship's live probe, checks that run on a schedule, and kit syncs, which ship to every scheme by themselves (Cara, 2026-12-22: "Can we just auto ship the kit syncs?", ADR 0015) |
| `src/youtube.ts` | `citadel-youtube` (`tools/citadel-youtube`), a video's title, channel and transcript, and the line `promptMessage` adds under a message that links a video (#2936) |
| `src/youtube-reads.ts`, `src/routes/youtube.ts` | The server's side of `citadel-youtube` (#2936): one kept copy of each transcript (`youtube/` in the data folder), read through a lent PC when YouTube refuses this server; the PC's half is `relayYouTube` in `public/machine-agent.mjs` |
| `src/file-wake.ts` | wake_when_file: a minion sealed until a file lands in its scheme's shared folder (an outbox kind, met by upload hooks and a minute's scan) |
| `src/ci-*.ts` (also `src/ci-store.ts` above), `src/flakes.ts`, `src/flake-evidence.ts`, `src/flake-fixes.ts`, `src/repeat-bugs.ts`, `src/judges.ts`, `src/incidents.ts`, `src/alert-wakes.ts`, `src/timer-alerts.ts`, `src/down-alerts.ts`, `src/watchdog-state.ts` and `src/mandate-push.ts` (the down alert: a Mandate item, or straight to Mandate's devices), `src/spend-alert.ts` | CI and what goes wrong: health, load, numbers, problems, verdicts, the land gate's alarm, runs GitHub leaves pending restarted (up to 3 an hour a workflow and branch), mirrored runs, armed waits, flaky tests and their evidence and fixes, repeat bugs, judges, incident timelines, and the alerts that wake a Taskmaster |
| `src/app-shots.ts`, `src/shot-judge.ts`, `tools/app-shots/` | The nightly contraption screenshots (#1783): `src/app-shots.ts` starts a run a night and tells the owning scheme's Taskmaster what newly broke; `tools/app-shots/` shoots each app as a sealed copy of its deployed checkout (`sandbox.sh`, `inner.ts`), every page on one fixed date (`clock.ts`) and writes the page people look at (`reports/app-shots/` in the shared folder); `src/shot-judge.ts` says what counts as broken. By hand: `node tools/app-shots/app-shots.ts --out <dir> --apps <apps.json>` |
| `src/github-link.ts`, `src/gh-api.ts`, `src/gh-helper.ts`, `src/git.ts`, `src/repo-access.ts`, `src/repo-setup.ts`, `src/scheme-repo.ts`, `src/scheme-icon.ts`, `src/scheme-refs.ts`, `src/catalogue.ts`, `src/credentials.ts`, `src/secrets.ts`, `src/claims.ts`, `src/ship-lane.ts`, `src/decisions.ts`, `src/decisions-load.ts`, `src/ideas.ts`, `src/ideas-view.ts`, `src/idea-rows.ts`, `src/list-page.ts`, `src/files-page.ts`, `src/look-book.ts`, `src/routes/look-book.ts`, `src/memory-curator.ts`, `src/memory-files.ts`, `src/memory-storms.ts`, `src/container-relief.ts`, `src/instructions-save.ts`, `src/msg-settings.ts`, `src/card-answer.ts`, `src/scheme-settings.ts`, `src/mandate-items.ts`, `src/review-*.ts`, `src/rule-*.ts`, `src/welcome.ts`, `src/join-check.ts` | Schemes and their rules: linking GitHub (OAuth, `gh` reads, repo access), setting a scheme's repo up, its icon, cross-scheme links, the catalogue, linked accounts and saved secrets, claims and the ship-script lane's skip and ship-together, the decisions page, the ideas ledger, the memory curator and memory notes, saving Settings text, message settings, the card-answer route's checks, the scheme settings PATCH's validation, Mandate items, the review set, one home per rule, the welcome and the join checklist |
| `src/claude-link.ts`, `src/login-notices.ts` (telling a person their sign-in expired or runs out soon, #3020), `src/account-pick.ts`, `src/ai-use.ts` (how each person lets Citadel use each AI: its review box, #2597), `src/codex*.ts`, `src/gemini*.ts`, `src/runner-probe.ts`, `src/codex-locked.ts` and `src/routes/runner-probe.ts` (a minion's fixed agy and codex checks in its person's container, #2608), `src/alt-threads.ts`, `src/openrouter.ts`, `src/azure-speech.ts`, `src/costs.ts`, `src/usage-ledger.ts`, `src/outside-spend.ts`, `src/cpu-ledger.ts`, `src/host-load.ts`, `src/host-signals.ts`, `src/pressure.ts`, `src/memory-ease.ts`, `src/container-room.ts`, `src/growth-stop.ts`, `src/load-stretch.ts`, `src/long-jobs.ts`, `src/host-job.ts`, `src/host-tool*.ts`, `src/containers.ts`, `src/machine-jobs.ts`, `src/machine-lend.ts`, `src/machine-roles.ts`, `src/machine-join.ts`, `src/emulator-lease.ts`, `src/tool-suggest.ts`, `src/plugin-scan.ts`, `src/skills.ts`, `src/png-matte.ts`, `src/image-size.ts` | Accounts, spend and the box: each person's Claude plan and which account a turn uses, Codex and Gemini (`gemini-turn.ts` runs a turn on Antigravity's `agy`, `alt-threads.ts` hands a minion over to them and back), OpenRouter and Azure speech, what turns cost, the usage ledger, outside spend, CPU and load readings, easing off as memory runs low (#1748), each container's memory room (#1982), host jobs and host tools, rootless containers, jobs on people's machines and each machine's roles (Tools and folders, Windows screen, CI runners, Minion turns, GPU jobs: `machine-roles.ts`), connecting a computer with a join code (`machine-join.ts`), the emulator lease, skills and plugins, and picture helpers |
| `src/apps.ts`, `src/app-services.ts`, `src/app-snapshots.ts`, `src/app-copy.ts`, `src/app-copy-run.ts`, `src/app-requests.ts`, `src/appname.ts`, `src/contraption*.ts`, `src/make-app.ts`, `src/relay.ts`, `src/replay*.ts`, `src/pwa-check.ts`, `src/fcm.ts`, `src/backup*.ts`, `src/backup.html`, `src/artifact*.ts`, `src/chunked-uploads.ts`, `src/uploads.ts`, `src/apk-*.ts`, `src/apk-version.init.gradle`, `src/build-cache.ts`, `src/build-output.ts`, `src/desktop-*.ts`, `src/release*.ts`, `src/previews.ts`, `src/artifacts.ts` | Contraptions, files and releases: the app proxy, each app's service and data snapshots, the apps' agents, asks and errors, minions' requests to them (`contraption_request`), `make_app`, the relay between apps, chat replay, push to apps, the `/backup` chat (frozen; `backup.html`) and backup checks, artifacts, uploads, Android APK builds and releases, desktop update feeds, release targets, and previews |
| `src/inbox.ts` (`homeView`) | Home: every minion waiting on you across the schemes you belong to (`public/home.js`, #1140) |
| `src/waits.ts`, `src/waits-on.ts` (what a release, change or minion waits on, for the waits-on chip), `src/attention.ts` and `src/routes/attention.ts` (`/api/attention`: what needs you, is stuck or is moving per scheme, and each scheme's one dot), `src/frozen-ships.ts`, `src/wait-tail.ts`, `src/waits-readout.ts`, `src/chains.ts`, `src/wake.ts`, `src/outbox.ts`, `src/presence.ts`, `src/stats.ts`, `src/status-page.ts`, `src/growth-alarm.ts`, `src/ultrareview.ts`, `src/review-backfill.json` | What a minion waits on and wakes for, who waits on whom (the Chains page), the one outbox of "send this later", presence, stats, the Status page, the growth alarm on the box (#1762), frozen ships and checks (#1881), and the ultrareview trial |
| `public/app.js`, `public/core.js`, `public/usage-meters.js` (the top bar's usage bars), `public/event-cache.js` (chats' histories kept for the session), `public/resync.js`, `public/connection.js`, `public/base.js`, `public/rail.js`, `public/navstack.js`, `public/page-scope.js`, `public/boot-guard.js`, `public/error-beacon.js`, `public/slow-moments.js`, `public/sw.js`, `public/index.html`, `public/appswitch.js`, `public/look.js`, `public/frames.js`, `public/extlinks.js`, `public/hidden.js`, `public/live-card.js` (what went live, over your Taskmaster's message box), `public/units.js`, `public/update-when.js`, `public/context-menu.js`, `public/app-menu.js`, `public/last-minute.js`, `public/point-box.js` (a point for a chat you aren't in: a small box over the page), `public/rename-minion.js` (the box its Rename opens), `public/ticket-copies.js` (every object a minion is drawn from), `public/last-minute-note.js` | The front end's shell: boot, shared helpers, the rail and navigation, page scope, the service worker, the page itself, the slow-load recorder (any wait over 2 s, split into server, busy-server, network and tab time, shown on the Status page), the app switcher, the look of Citadel's own pages, and its right-click menu, and the one rail.js gives every app, and the page's last minute that "That was wrong" sends |
| `public/sched-jobs.js` (the Jobs page: a lane per place, its jobs, one Waiting lane, kind filters), `public/thread*.js`, `public/chattext.js`, `public/bubbles.js`, `public/cards.js`, `public/approval-body.js` (what an approval card shows of its call), `public/approval-words.js` (the call as one plain sentence, for the card, Needs you and the server's card links), `public/askcard.js`, `public/requestcard.js` (a minion's request to a contraption, as a slim card), `public/cardreply.js`, `public/replies.js`, `public/narration.js`, `public/history-gap.js` (a chat's loaded history with a part left out), `public/eventcut.js`, `public/heldmsg.js`, `public/composer.js`, `public/attachments.js` (a message's images and files, and their drafts), `public/chat-markdown.js` (a chat's markdown: file cards, #N and PR links), `public/model-pickers.js` (the model, effort and tools pickers beside Send), `public/chat-find.js` (Find in chat), `public/unsent-words.js` (messages that never went, back in the draft on a reload), `public/chat-place.js` (where a chat opens and comes back to), `public/keyboard-watch.js`, `public/paste.js`, `public/slash-commands.js`, `public/selectact.js`, `public/pick*.js`, `public/plan-diff.js`, `public/show-part.js`, `public/strike.js`, `public/annotate.js`, `public/recap.js`, `public/grunts.js`, `public/progress-ui.js`, `public/time-log*.js` (what its line opens to: the ribbon), `public/sidethread.js`, `public/wait.js`, `public/waits-on.js` (the waits-on chip and its next line), `public/wait-tail.js`, `public/chains.js`, `public/waiting*.js`, `public/briefs.js` | A minion's chat: the thread and its head and groups, message text and bubbles, cards and their replies, held messages, the composer and pasting, slash commands, pickers, plan diffs, parts shown inline, struck text, image marks, recaps, Grunts, the progress bar, side threads, what a minion waits on, and the Chains page of who waits on whom |
| `public/project.js`, `public/orders-fold.js`, `public/schemes.js`, `public/scheme-switch.js`, `public/schemecounts.js`, `public/sidebar.js`, `public/home.js`, `public/mine.js`, `public/closedlist.js`, `public/propfilter.js`, `public/shared-read.js`, `public/properties.js`, `public/reorder.js`, `public/welcome.js`, `public/join-check.js`, `public/where.js`, `public/unused.js`, `public/help*.js`, `public/ideas.js`, `public/look-book.js`, `public/decisions.js`, `public/memory.js`, `public/files.js`, `public/artifacts.js`, `public/artifact-bridge.js`, `public/bridge-host.js`, `public/skills.js`, `public/settings*.js`, `public/minion-rules.js`, `public/models.js`, `public/model-table.js`, `public/reviews.js`, `public/shipping.js`, `public/ultrareview.js`, `public/status.js`, `public/presence.js`, `public/seen.js`, `public/plot-colour.js` | Pages and lists: a scheme's page, the scheme switcher and counts, the sidebar, Home and Mine, closed and filtered lists, properties, help, ideas, decisions, memory, files, artifacts and their bridge, skills, Settings, the models table, Reviewers, the ship line, the Status page, presence and seen marks, each Plot's own colour |
| `public/steady.js` | A list's redraw keeps the keyboard's place and the rows on screen (the minions list, Needs you, Home; #3158) |
| `public/growlist.js` | A list that can grow without end, loaded and drawn 50 rows at a time (`src/list-page.ts` is its server half, #3110) |
| `public/ci*.js`, `public/code-map.js`, `public/work-flow.js`, `public/flowmath.js`, `public/codemath.js`, `public/releases.js`, `public/day-strips.js` (Status: start to live, minion by minion), `public/release-extras.js`, `public/release-quick.js` (a Releases card's quick trains), `public/release-ci.js` (a Releases card's ship under way: its CI jobs, #2600, and land.sh lines), `public/releasemath.js`, `public/contraptions.js`, `public/jobs.js`, `public/machine-setup.js`, `public/machine-connect.js` (Connect a computer: its 3-step modal and the join panel), `public/claudeusage.js`, `public/codexusage.js`, `public/gemini*.js` (Settings' Gemini card and its usage), `public/ai-use.js` (the Codex and Gemini cards' "Use for automatic code reviews" box, #2597), `public/cost.js`, `public/prompt-cost.js`, `public/payer.js`, `public/secret-check.js`, `public/schedule-text.js`, `public/wco-hint.js`, `public/login-map*.js`, `public/drawers.js`, `public/workers.js`, `public/box-capacity.js` (how many minions fit), `public/worker-line*.js`, `public/runs-on.js` | The CI page and its tabs (Code: which files to split), releases, contraptions, jobs, setting up a machine, Claude, Codex and Gemini usage, costs, whose plan pays, secret checks, schedule wording, the sign-in map, drawers, the worker pool's tile, and the line for a worker with its Urgent marks |
| `public/ui/` | Citadel UI (`citadel:contraption-ui`): the components, tokens and parts served to every app at `/apps/_citadel/ui/`; `test/ui-contract.json` is its contract |
| `public/types.d.ts`, `public/types/` | The API's shapes as the pages get them, for JSDoc: the shared core (ticket, scheme, event, card, view) in `types.d.ts`, and one file per area in `types/` (chat, list, ci, releases, usage and so on); a new shape goes in its area's file (#2128) |
| `tools/citadel-*`, `tools/heavy-*`, `tools/claude-pace`, `tools/ci-*`, `tools/lane.sh`, `tools/lanes`, `tools/mem-room`, `tools/test-gate.ts`, `tools/light-check*.sh`, `tools/own-check.sh`, `tools/ship-format.sh`, `tools/ship-runs.ts`, `tools/land-core.sh`, `tools/land.local.sh`, `tools/guard.sh`, `tools/flake-proof.sh`, `tools/test-deps.sh`, `tools/test-alone.sh`, `tools/burn-in.sh`, `tools/kit-land-drift.sh`, `tools/kit-tests.ts`, `tools/run-tests.sh`, `tools/suite-runner.ts`, `tools/affected.ts`, `tools/reach.ts`, `tools/test-reads.ts`, `tools/test-reads-hook.cjs`, `tools/quick-train.ts`, `tools/size-room.ts`, `tools/known-flakes.ts` | Commands on every turn's PATH and the ship and test machinery: `citadel-test`, `citadel-heavy` (and its shim and units), the nested `claude` pacer, `citadel-dev-copy`, `citadel-wait`, `citadel-where`, `citadel-youtube`, `citadel-replay`, `citadel-android`, `ci-failures`, ship lanes, how much memory heavy work has room for, the light and own checks, the formatting of a ship's own files, a ship's room in the size list after the ships in line, ships' CI runs before and after a moment, the shared core of `land.sh`, the push guard, flake proofs and the test runners |
| `src/types-only.ts`, `tools/types-only.ts` | Is a change types-only (#2143): a file's tokens compared with base's once Node strips the types, comments, redundant parentheses and line breaks no semicolon reads are gone. Self-review's `TYPES ONLY` fact and the critic gate read it |
| `tsconfig.json`, `tsconfig.public.json`, `tsconfig.sw.json`, `tools/typecheck.ts` | The type check (#1789): tsc over server.ts, `src/`, `tools/`, `test/` and `kit/`, and the front end's JSDoc (`public/`, #2010), plus a count of explicit `any`, `as unknown as` and `@ts-ignore` per file, held to `test/typecheck-baseline.json`, which only goes down (`test/typecheck.test.ts`) |
| `src/code-counts.ts`, `tools/code-counts.ts` | The Releases page's Code tab: each scheme's files counted from git once a day, in a process of its own (kept in `DATA_DIR/code-counts/<scheme id>.json`) |
| `src/pc-meter.ts`, `src/db/pc-meter.ts`, `tools/pool-replay.ts`, `public/machine-meter.js` | What each lent PC adds (friends' PCs F6): the day books per machine, day and scheme and its online spells, kept for good; the nightly replay of the pool's `place()` leaving each PC out, run on perigee's heavy slot; and the meter on each PC's card |
| `src/job-profile.ts`, `src/pool-watch.ts`, `tools/sizing-replay.ts` | CI sizing from measured profiles (#2542, Z1 of #2537's CI sizing design): each pool job's trace (`pool_jobs.trace`, threads and memory per 30 s step), a kind's profile from its last 10, each PC's Windows correction, and the pure `fits()` (the steady line and the burst line, seeded draws); its watcher, which places nothing: after each pool look it writes the model's answer beside the pool's in `pool_would`, a row when either moves. `tools/sizing-replay.ts <db copy>` replays the pool's books through today's rules and the model |
| `src/pool-place.ts` | The runner pool's pure placer (#2566): `POOL`'s numbers, the CPU-learning helpers (`runnerCpuOf`, `countedRuns`, `sizeOfKind`: a CI job's size from its profile), `needsOf`, the line (`line`, `stepOf`), `place()`, `poolRoom`, `settle` and the view's types. No state; `src/runner-pool.ts` drives it and re-exports all of it. |
| `src/pool-sight.ts` | What each PC can take now (#2874): a machine's roles, lends, agents, owner's use, load and disk turned into the runner pool's PCs (`poolPcs`), the scheduler's places (`schedPlaces`) and the builds lane's whole-PC say (`buildPc`). It lists what it reads; `server.ts` makes it. |
| `src/pool-accepted.ts` | A job accepted over its line on purpose (#2602): who, when, why and the size, one settings row per scheme; `stillOk` says whether it has grown past what was accepted (1.5 times) and so is a problem again. |
| `src/runners-back.ts` | `wake_when_runners_back` (#541), moved out of `ci-health.ts` (#2625): the minions sealed until their scheme's runners are back, and the `runners_back` outbox kind that sends their wake. |
| `src/pool-backup.ts` | The runner pool's backup for when GitHub's run lists lie (#2638): idle while they're right; a known ship ref no list has for 60 s is asked of the Checks API, and while on, its runs are read by id for the pool. Off after 10 min of right lists. GitHub's queue down: one line to people, one canary start per scheme every 5 min. `view().lists` is its on/off signal. |
| `src/pool-standby.ts` | Standby runners while the backup is on (#2639): one idle runner per shared-label set that ran a job in the last day (8 at most), last in the pool's line, sized as its set's biggest job, booked through the gate; it gives way to any job the pool sees, and every idle one is taken off GitHub the look the backup is off. Its name carries a 15-minute idle limit the runner agent reads. |
| `src/pool-oversize.ts` | A CI job kind over its line (#2554): too big to run beside another on the smallest PC lending its kind of job (`BESIDE`, `oversizeOf`). `src/runner-pool.ts` keeps the kinds; CI health makes the quiet problem that wakes the scheme's Taskmaster. |
| `src/pool-disk.ts` | Citadel's disk on a lent PC (friends' PCs F3): `DISK`'s starting values, `diskCap`, `lowDisk`, `diskUse` and `diskBudget`, what the runner agent is told. `src/runner-pool.ts` exports them too. |
| `src/pool-fit.ts` | The profile model placing (#2543, Z3 of #2537's design): a lent PC as `fits()` asks of it, from the pool's readings. On every PC lending CI (a test-box VM never; no switch since #2672), `place()` in `src/pool-place.ts` and `tryTier` in `src/scheduler.ts` each ask `fits()` for a CI job's CPU room and nothing else decides it; the self-check (CI's minutes over 90% in a day halve that PC's allowed chance) is `PoolWatch`'s, shown on the machine's card |
| `src/safeguards.ts`, `src/db/safeguards.ts` | Claude's safeguards (#2815): reads a turn's stream for one that stopped it, moved it to another model or cut off a reply, its line in the chat, and the table the Flow tab counts from |
| `src/work-flow.ts`, `src/db/flow.ts`, `tools/work-flow.ts` | The Releases page's Flow tab: each minion's kind, way to main and ending, from its chat, releases and git |
| `src/cabal-board.ts`, `src/cabal-pulse.ts` (which members run and their last call, asked every few seconds), `src/cabal-cards.ts`, `src/routes/cabals.ts`, `src/mcp-cabal.ts`, `public/cabal.js`, `public/cabal-card.js` | A cabal's board (#2090): a lead (the cabal's Overseer) and its members, each row's state, merges, claims, start_after, spend and risk read from facts, notes, asks and the lead's log; the `cabal_board` tool, the ledger panel in the lead's chat and the board's page, and the one card each open cabal is in the minions list (#2092) |
| `src/minion-create.ts` | `createMinion` (#2677, moved out of `src/routes/projects.ts`): a new minion from a person, a Taskmaster, a card pick or `cabal_start`, with the start checks, proof context and look-alike notes it runs. |
| `src/cabal-start.ts` | A cabal lead's hands (#2091): the forming card whose go approves the roster, `cabal_start` from an approved row, the width and its next-up starts when a member merges, closes or is sealed, and `cabal_member` (unseal, stop, reseal its own members) |
| `tools/doc-map.sh`, `tools/who-touches`, `tools/handoff-overlap`, `tools/who-uses`, `tools/stale-docs`, `tools/handoffs-sweep.ts`, `tools/commit-titles.sh`, `tools/open-requests.ts`, `tools/ship-numbers.ts`, `tools/review-escapes/`, `tools/tier-scorecard.ts`, `tools/stall-split.ts`, `tools/typing-lag.ts`, `tools/page-holds.ts`, `tools/has-cost.ts`, `tools/advisor-trial.ts`, `tools/watchdog*`, `tools/memory-cap-trial.sh`, `tools/taskmaster-room-trial.sh`, `tools/prompt-hold-readout.ts`, `tools/events-unsplit.ts`, `tools/codex-login-check.ts`, `tools/parse-check.ts`, `tools/win-test-box/`, `tools/android/`, `tools/plugins/`, `tools/drills`, `tools/jobs-runner/` | Helpers and measurements: map a doc's sections, see who touches a file, which files a set of handoffs shares with no order, who uses a file or symbol and which tests reach it, find stale docs, sweep handoffs, count requests and typing lag, time how long opening a page freezes the tab (`page-holds.ts`, run on the `year` seed, `tools/dev-seeds-year.ts`), ship numbers and review escapes, the trials, Windows test box setup, Android and plugin helpers, the fault drills and the host jobs runner |
| `tools/skill-loop/` | The skill loop (#2928): runs versions of one kit skill on the same past bugs in sandboxes, scores them with hidden checks and a blind judge, and says whether a rewrite beats the noise (its `README.md`) |
| `tools/dev-copy.ts`, `tools/fmt`, `biome.json`, `test/format.test.ts`, `test/format-own.test.ts`, `tools/dev-seeds.ts`, `tools/dev-seeds-flow.ts`, `tools/dev-seeds-live.ts`, `tools/dev-seeds-cabal.ts`, `tools/dev-seeds-testbox.ts`, `tools/dev-seeds-requests.ts`, `tools/dev-seeds-schedules.ts`, `tools/dev-seeds-taskmaster.ts`, `tools/dev-seeds-settings.ts`, `tools/dev-seeds-steps.ts`, `tools/dev-seeds-hold.ts`, `tools/dev-seeds-login.ts`, `tools/ui-shot.ts`, `tools/citadel-shot`, `tools/citadel-shot.ts`, `tools/ui-sweep.ts`, `tools/app-ui-gate.ts`, `tools/boot-check-claude.ts`, `tools/progress-reporter.ts`, `tools/failed-files-reporter.ts`, `tools/fix-replay.ts`, `tools/judge-replay.ts`, `tools/judge-replays/`, `tools/prompt-eval`, `tools/prompt-evals/`, `tools/skill-evals/`, `tools/skill-trigger-eval`, `tools/dev-seeds-year.ts`, `tools/dev-seeds-decisions.ts`, `tools/go-live.ts` | Dev copies and their seeded states, screenshots, marked shots of a live page for a person's step (any scheme's turn), the whole-app UI sweep, the app UI gate, the test reporters, and the replays and evals for fixes, judges, prompts and skills |

## Running

Configuration comes from the environment; `src/config.ts` reads it once for `server.ts`, with each setting's type and default (a row that names another file is read there):

| Variable | Default | |
| --- | --- | --- |
| `COORDINATOR_PASSWORD` | (required, 12+ chars) | The admin's master password: it signs in as the admin whose login is typed (or the first admin for any other login). Never hand it out; invite people instead |
| `COORDINATOR_ADMIN` | `Cara` | Name of the admin made on first start, when the database has no people yet; their login is the name in lower case |
| `SESSION_SECRET` | (required, 32+ chars) | Signs session cookies, and encrypts people's linked accounts: changing it unlinks everyone's GitHub |
| `CITADEL_CONTRAPTIONS_DIR` | `~/.config/citadel/contraptions` (another `DATA_DIR`: its `contraptions/`) | Where each contraption's key folder goes (`<name>/identity.pub`, `<name>/contraption.key`), which its own service reads |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | (unset, and no GitHub App either: turns use the box's gh login) | The OAuth App people link their own GitHub through (below) |
| `GITHUB_APP_CLIENT_ID` / `GITHUB_APP_CLIENT_SECRET` / `GITHUB_APP_SLUG` | (unset: no limited links) | The GitHub App behind the limited way to link GitHub, and its URL name for the install link (below) |
| `CITADEL_EMBED_URL` / `CITADEL_EMBED_MODEL` | `http://127.0.0.1:21434` / `Qwen3-Embedding-0.6B-Q8_0` | Semantic memory's embedding service, and the model name stored with each vector: a new name embeds everything again |
| `CITADEL_SERVER_TOOLS` | `1` | `0` turns off the tools the server runs for some schemes (`src/server-tools.ts`); test servers set it |
| `CITADEL_MEMORY_SCHEMES` | (unset: every scheme) | Comma-separated scheme ids whose chats get indexed for search by meaning |
| `HOST` / `PORT` | `127.0.0.1` / `8573` | Listen address |
| `DATA_DIR` | `~/.local/share/claude-coordinator` | Database, clones, worktrees |
| `CLAUDE_BIN` | `claude` | Claude Code executable |
| `APPS_DOMAIN` | (unset: contraptions at `/apps/<name>/` on Citadel's host) | Each contraption on its own host, `<name>.<APPS_DOMAIN>` (live: `citadel.zip`), so its page can't reach Citadel's API or login; people are shown `https://<name>.<APPS_DOMAIN>/` as its link while the app keeps serving under `/apps/<name>/`; needs `*.<APPS_DOMAIN>` to reach the app with `Host` intact ([ADR 0005](docs/adr/0005-contraptions-on-subdomains.md)) |
| `CITADEL_PUBLIC_URL` | `https://citadel.zip` (a dev copy or preview: the host it was reached at) | Citadel's address in links handed to someone else: invite and reset links, a machine's setup url, the desktop feed, preview links (`publicOrigin` in `src/http.ts`) |
| `MACHINES_URL` | (unset: agents use the app's address) | Private address machines' agents connect to, e.g. `http://perigee.tail59477f.ts.net:8574`; the app listens there for agents only |
| `PUSH_SUBJECT` | the app's address, from the first subscribe | VAPID contact (`https://…` or `mailto:…`) push services see |

**A dev copy** (to try a change, curl the API or take screenshots): `tools/citadel-dev-copy start|seed|env|stop`
(`--help`) runs one on its own port and a copy of the data. Never start `server.ts` by hand from a worktree:
without `DATA_DIR` and `PORT` it opens the live database. `node tools/ui-shot.ts` drives a page on it.

On perigee the secrets live in `~/.config/claude-coordinator/env` (mode 600,
never committed) and the app runs as a user service:

```sh
ln -s ~/claude-coordinator/deploy/claude-coordinator.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now claude-coordinator
journalctl --user -u claude-coordinator -f
```

The service runs with `UMask=0077`, so the database and everything it writes are
private (mode 600). `citadel.slice` caps everything the service runs (host turns, lands,
each person's container) at `MemoryMax=22G` and `MemorySwapMax=12G` of perigee's 29G, which is shared
(the numbers behind it are in the file). The service itself has `citadelserver.slice` (`resources.conf`, at most 8G), so a full `citadel.slice` never stalls the page (#3199). `citadel-turns.slice` gives host turns no cap of their own and protects their first 8G from reclaim (`MemoryLow=8G`, #1338: turns slow down rather than being killed at their own slice's line), `citadel-builds.slice` another 10G beside it for ships, kit-sync and fast-verify, `citadel-heavy.slice` the heavy commands a turn runs itself, each in a scope of its own (`tools/heavy-unit`: throttled from 8G, and past 10G the kernel kills only that command, never its turn), `citadel-taskmasters.slice` 6G (2G of it kept from reclaim) and more CPU for Taskmaster turns, on the host and in each person's Taskmaster container, and the shared tools pool, which oomd passes over, and each person's other container's own unit caps it at 14G (throttled from 12G). `contraptions.slice` caps the apps at 5G, once their units name it. systemd-oomd's rules for these slices (who it kills first, and when) are drop-ins installed apart: `deploy/oomd.md`. `claude-coordinator.socket` holds port
8573 while the server restarts, so requests then wait instead of failing
(`socket.conf` makes the service use it). `priority.conf` keeps the server out of swap and
ahead of the turns for CPU; it and the host settings that go with it are in `deploy/priority.md`:

```sh
mkdir -p ~/.config/systemd/user/claude-coordinator.service.d
# link only files the live checkout has: a link to a missing unit file breaks every new turn's unit (#504)
for f in citadel.slice citadelserver.slice citadel-turns.slice citadel-builds.slice citadel-heavy.slice citadel-taskmasters.slice contraptions.slice; do test -e ~/claude-coordinator/deploy/$f && ln -sf ~/claude-coordinator/deploy/$f ~/.config/systemd/user/ || echo "missing: $f, land it first"; done
ln -s ~/claude-coordinator/deploy/claude-coordinator.socket ~/.config/systemd/user/
ln -s ~/claude-coordinator/deploy/claude-coordinator.service.d/resources.conf ~/.config/systemd/user/claude-coordinator.service.d/
ln -s ~/claude-coordinator/deploy/claude-coordinator.service.d/socket.conf ~/.config/systemd/user/claude-coordinator.service.d/
ln -s ~/claude-coordinator/deploy/claude-coordinator.service.d/priority.conf ~/.config/systemd/user/claude-coordinator.service.d/
ln -s ~/claude-coordinator/deploy/claude-coordinator.service.d/watchdog.conf ~/.config/systemd/user/claude-coordinator.service.d/
systemctl --user daemon-reload
```

The socket takes effect at the next restart after that; until then the server
binds the port itself.
`watchdog.conf` (#1135) restarts a hung server: link it only once the live server pings
(`src/sd-watchdog.ts`), then restart, since the server reads the watchdog's limit at start;
`tools/watchdog-trial.sh` tries it on a scratch unit first.

**Backups.** `deploy/backup.sh` takes an online copy (`VACUUM INTO`, one read transaction) at 04:00 into
`$DATA_DIR/backups/`, checks the copy restores (integrity check plus the core
tables), and keeps 7 dailies and 4 weeklies (hard links), mode 600. Hand-made
`backups/coordinator-before-<what>.db` copies go once they are 7 days old.
Session state (`claude_state`, most of the bytes) lives in `state.db` beside
`coordinator.db`, attached by the server; it gets its own `state-<day>.db`, 3
dailies and no weeklies. The chat log (the `events` table) lives in `events.db`
beside it (#1169), attached as `chat`; it gets `events-<day>.db` and
`events-weekly-<week>.db`, kept like the main ones. Previews copy all of it, the
boot check only open minions' chats, and the pre-deploy copy only `coordinator.db`.
Then `deploy/offbox.sh` refreshes `$DATA_DIR/offbox/`, the copy
set Cara's Windows desktop pulls each morning over SSH (dailies and weeklies with
linked-account secrets stripped, the newest `state-*`, each contraption's
newest 7 days of `~/.local/share/<app>/backups/<day>/`, and every scheme's shared folder history); setup is in
`deploy/desktop/README.md`. To restore, stop `claude-coordinator.socket` and the service
(the socket starts it again at the next request) and copy a backup over
`coordinator.db` (and a `state-*` one over `state.db`, an `events-*` one over
`events.db`), removing their `-wal`/`-shm`. Do it in the folder the databases are
really in (`dirname "$(realpath "$DATA_DIR/coordinator.db")"`), with `cp` and never
`mv` at the old names: those may be links (below), and `mv` would put a file on the
old drive in a link's place, beside the other drive's log. With the service stopped,
`node tools/events-unsplit.ts <coordinator.db> --service-stopped` puts the chat log
back in the main file, for a release older than the one that reads `events.db`.

**Databases on another drive.** `tools/move-databases.sh /data/cara/citadel` moves the
three live databases there inside one restart and leaves a link at each old name, so
everything that names them still works (#3186, `src/db-home.ts`); backups stay where
they are. The old files stay in `backups/before-move/<time>/`. Before a person deletes
them, at least 7 days on, `tools/move-databases.sh --check` must pass, after the next nightly backup: old
files, live files and that backup all whole, with the same tables and most of their rows. After the first write they are out of date, so going back is
`tools/move-databases.sh --back`, which copies the current files. With that drive
missing the server refuses to start and says so in its journal.

**Shared folder history.** In that run, before the off-box set, `tools/shared-history.ts` saves every scheme's shared folder into a git repo
of its own, `$DATA_DIR/projects/<id>/shared-history.git` (mode 700, every night kept, deleted with the scheme). It takes
text files up to 1 MB (the backup's log names each bigger one); pictures, video, archives, caches and `.replay/` (people's
kept app chats, which Citadel promises to delete) stay out. A job's text results stay in the history after
`jobs/` is cleared. To get a file back as it was one night, deleted since or not (leave the day out for its last version):

```sh
node tools/shared-history.ts get 2 reports/plan.md 2026-12-30 > plan.md
```

`deleted 2` lists what is gone from the folder, `versions 2 <path>` the days a file changed, and `remove 2 <path>` takes
a secret out of every night (delete it from the folder first). A failed or missed night joins the backup problems on the
Status page and in the down alerts. Each night every history also goes to Cara's desktop whole, as
`apps\shared-history\<day>\<id>.bundle`, 14 days of them (about 32 MB a night at first, so about 450 MB there), and `restore 2 2.bundle` makes scheme 2's history again from one:
steps, and what to delete there after a `remove`, in `deploy/desktop/README.md`. Secrets in these files are not stripped.

**Pruning.** `deploy/prune.sh` lists, and with `--apply` deletes, the session
state (`claude_state`) of minions closed over 14 days ago. Worktrees are the
server's: daily, it removes a dismissed minion's worktree 3 days after its latest
dismissal, and Grunt worktrees (`.claude/worktrees/agent-*`) no running turn can
be using, keeping branches and saving work not on them to `refs/citadel/saved/`
first; a reopen brings the folder and that work back (`src/worktree-sweep.ts`).
`--stale-backups` also removes the ad-hoc `coordinator.db.backup-*` and
`.bak-*` copies once they are 7 days old, while the newest nightly backup is
under 2 days old and passes its check; the nightly timer runs `--apply
--stale-backups`. Always read a dry run before the first `--apply`. The units are
symlinks into this checkout, so after a deploy that changes one, run
`systemctl --user daemon-reload` for systemd to pick it up.

```sh
for u in backup prune; do
  ln -s ~/claude-coordinator/deploy/claude-coordinator-$u.{service,timer} ~/.config/systemd/user/
done
systemctl --user daemon-reload
systemctl --user enable --now claude-coordinator-backup.timer claude-coordinator-prune.timer
```

**Installed or not.** Every unit and drop-in in `deploy/` is checked against `~/.config/systemd/user/` (`deploy/system/` against `/etc/systemd/system/`) at boot and every 6 hours (read-only, `src/unit-drift.ts`): Settings > Units (admins) lists each as installed, missing or different with its fish install command (a root one for `system/`), and Citadel's members get one push when one newly goes missing or different. A unit kept out on purpose goes in `deploy/not-installed.txt`.

**Down alerts.** Every minute `deploy/system/citadel-watchdog.timer` runs
`tools/watchdog.ts` (`src/watchdog.ts`): it checks `claude-coordinator.service`
and `/api/health`, and each contraption's `citadel-app-<name>.service` while it is
enabled, with its manifest's health path or its port. Once one has been down or
not answering for 10 minutes (`WATCHDOG_MINUTES`; Citadel itself 2) every admin with Mandate on hears, and for a contraption its home scheme's
owner too. With Citadel and Mandate both up it is one alert item in Mandate for all that is down, as CI health's is, put and cleared by the
live server from the watchdog's state file (`src/down-alerts.ts`). With either down, the script pushes straight to the
devices people turned on in Mandate, using the installed Mandate's own `src/push.ts` and key files
(`src/mandate-push.ts`), and once more, silently, when it is back (the Android app just takes the notification away). That way is loaded every round: broken, or no admin with a
device there, it is a finding of its own ("Down alerts to phones"). Who has no Mandate, or no device there that took it,
gets Citadel's own web push. It never restarts
anything. It is a system unit that runs as cara, so it still pushes when the account's service manager and
everything under it is gone (#3098); its state is in `/var/lib/citadel-watchdog/`. The account's own
`deploy/citadel-watchdog.timer` (state in `~/.local/state/citadel-watchdog/`) skips its rounds while the system one's
are fresh, and picks up again when they stop for 5 minutes. `node tools/watchdog.ts --dry-run` shows a round without saving or sending.

As root (copies, not links: cara must not be able to edit a system unit):

```sh
install -m 644 /home/cara/claude-coordinator/deploy/system/citadel-watchdog.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now citadel-watchdog.timer
```

The account's own:

```sh
ln -s ~/claude-coordinator/deploy/citadel-watchdog.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now citadel-watchdog.timer
```

**Android emulator.** `tools/citadel-android` (on every turn's PATH) drives one shared headless
emulator, the `citadel` AVD that `tools/android/install-sdk.sh` makes. It runs in a WSL distro on
Cara's desktop, started on demand and stopped after 15 idle minutes; a tunnel from there puts its
starter (`127.0.0.1:18590`) and its console and adb ports on this box's loopback, and the adb server
stays here (`deploy/citadel-android-adb.service`). Setup and the switch-over:
`deploy/desktop/android/README.md`. The `citadel:android-app` kit skill has
the loop.

**Semantic memory.** `deploy/citadel-embed.service` runs llama-server with
Qwen3-Embedding-0.6B on `127.0.0.1:21434`, at nice 10 on 4 threads. Every minute the
server embeds what was said since its last pass in the indexed schemes, and minions and
the Taskmaster there get the `search_memory` tool. Without the service, indexing waits
and search answers 503; nothing else changes. To install it (downloads llama.cpp and the
model, about 660 MB, checked against pinned hashes):

```sh
bash ~/claude-coordinator/deploy/embed-install.sh
```

Turns for the server login's owner run as the service's user on that user's
Claude Code login. Everyone else's run in a Claude container of their own.

**People's own Claude.** Each person links their Claude plan in Settings → Your
account (`src/claude-link.ts`); one person may link up to three accounts (#779), each in its own
config folder, and `src/account-pick.ts` picks which one a turn uses. Linking starts a rootless podman container,
`citadel-claude-<user id>`, from `deploy/claude-container/Containerfile`, with a
named volume as its HOME. `claude auth login` runs inside it; the person opens the
link, signs in with Anthropic and pastes the one-time code back into the card, and
the login stays in the volume. Citadel never sees a password or token. The
container runs `sleep infinity` under a transient `systemd-run --user` unit (no
unit file to install), with the host network, `--userns=keep-id` and a memory limit
(throttled past 12 GB, killed past 14). Their Taskmasters' turns run in a second one,
`citadel-claude-<user id>-tm`, on the same volume, login and mounts but with its own
limit (3 GB and 4) in `citadel-taskmasters.slice`, so minions filling the first can't
slow or kill them (#1882; `tools/taskmaster-room-trial.sh` measures it).
It mounts the data dir's `projects/`, its own turns' folder `run/turns/person-<user id>/`
(never the host's turns or another person's), the schemes' memory folders,
Claude Code's versions folder and the tool folders (read-only), and never `~/.ssh`,
`~/.config/gh`, the server's `~/.claude`, the database or the user bus. A turn goes
in with `podman exec -d … node src/turn-wrapper.mjs`; its liveness is a heartbeat
file. Usage is kept per person (`usage:user:<id>`). If Anthropic turns the login
down mid-turn, the link is marked expired and the turn says so. Unlinking an account signs
it out and removes its folder; unlinking the last one also stops both containers and deletes the volume. A turn in a container lands with the
`land` tool (mcp__thread), which runs `tools/land.sh` on the host for it, since
podman and systemd aren't reachable from inside, and a land.sh in the container can't see
the host's landings in line. That goes for every scheme. A container turn runs two
of its worktree's scripts outside its container, as the server's user: `tools/land.sh`, with the
box's
GitHub login, and `tools/judge-replay.ts`, through `host_check`'s `judge_replay` (admin asks
only). The tripwire keeps turns away from
`citadel-claude-*` containers and podman's storage.

**Codex reviews (#330).** The image also has the Codex CLI, pinned, so self-review
can get a second opinion from another model family on the person's own ChatGPT
plan: `citadel-codex-review` (`src/codex-review.ts`, on every turn's PATH) drives
`codex app-server` in a read-only, ephemeral thread and prints the review. The
person signs in from Settings → Your account (`src/codex-link.ts`), which runs
`codex login --device-auth` in their container and shows OpenAI's link and code; the
login stays in `~/.codex/auth.json` in their volume, which the tripwire won't let a
turn read. The image's `/etc/codex/requirements.toml` (`deploy/claude-container/codex/`)
runs Citadel's tripwire as Codex's only hook, failing closed: the hook reads the
turn's config from the file `$CITADEL_CODEX_TRIPWIRE` names, allows shell commands
only, and blocks the tripwire's ask tier. A review won't run on the host or in a
container built before this, which have no managed hook. The server login's turns run
on the host, so once it has signed in to Codex (#341's Codex container), the runner
names that container in their Codex config and a review from them runs there (#398):
`podman exec` of a copy of the driver and the turn's tripwire, put in the person's
mounted turns folder, against the same worktree path; that copy checks the hook and
sign-in itself. A host turn also starts that container if it stopped. It reads the person's Codex
usage first and skips the review when the 5-hour or weekly window is 80% used (or at
the person's own ceiling for it, which replaces 80%) or running ahead of an even pace to its reset, so reviews
never max out their plan.
`--image <path>` (repeatable, #408) attaches a screenshot or art sheet as one of Codex's
local image inputs, for critique's cross-family pass on visual work; it takes only image
files inside the worktree or the turn's shared folders.

**Gemini turns (#2583, ADR 0049).** The image also has Google's Antigravity CLI
(`agy`, pinned by version and sha512). A person signs in from Settings → Your account
(`src/gemini-link.ts`): `agy -p /usage` runs in their container, Settings shows
Google's link, and they paste back the code Google shows; agy keeps the login in a
file in their volume, which Citadel never reads. With a Gemini model picked, or the
person's Gemini switch on (only one of Gemini's and Codex's at once), a minion's turn
runs `src/gemini-turn.ts` in place of `claude`: it runs `agy` headless with a
per-turn `HOME` whose `~/.gemini/config/hooks.json` makes
`/etc/gemini/citadel-hook.mjs` (`deploy/claude-container/gemini/`) the PreToolUse
hook, failing closed, and whose `~/.gemini/config/mcp_config.json` gives it the turn's MCP servers;
it turns agy's stream into Claude's events, resumes the same conversation on the
next turn, and reports usage for the bar. Someone with no Gemini login who picks a
Gemini model gets Claude, with a note saying why. App turns run on Gemini the same
way (#2588, as Codex's): the shim's `--gemini-mode contraption` and the hook's
contraption mode give the agent only the app's own MCP tools, and a blind turn stays on Claude.

**Gemini reviews (#2589).** Beside Codex's, `citadel-gemini-review` (`src/gemini-review.ts`,
on every turn's PATH) gives self-review a second opinion on the person's own Gemini plan:
`--check` prints `ready` once `agy models` says they're signed in, in a container that has
the hook. It reads their `/usage` first and skips (exit 4) when a quota is 80% used (their own
ceiling replaces the 80%), then
runs `agy` once with a fresh `HOME` whose hook gets the turn's tripwire config in mode
`review`. agy has no read-only sandbox, so that hook is the guard: file reads and
`run_command` with a short list of reading programs (git's reading commands, rg, grep, cat,
head, tail, `sed -n 'A,Bp'`, ls, find's tests, wc), each with only the options it lists, and
no variables, `$(…)`, brace lists or redirects; no writes, MCP or web. A host turn's review
runs in the server login's Codex container, as Codex's does.

**People's own GitHub.** With an OAuth App set up, each person links their GitHub
in Settings → Your account, and a turn pushes and opens pull requests as the
person it runs for (who sent its messages; a relay counts as its sender's
person). A turn for someone who hasn't linked gets no GitHub login at all, so it
commits but can't push, and says so. With neither that nor the GitHub App (below), turns use the
box's own `gh` login as before. To set it up, once:

1. On github.com: Settings → Developer settings → [OAuth Apps](https://github.com/settings/developers) → New OAuth App.
   Homepage `https://citadel.zip`, and a redirect URI per hostname people
   reach Citadel at (up to 10; #489): `https://citadel.zip/api/github/callback`
   and, for the old alias, `https://cara.apps.webplatformisbestplatform.net/api/github/callback`. Citadel sends GitHub the one for the hostname the person
   is on, so a hostname left out fails to link with "redirect_uri mismatch". Leave wildcard matching,
   "Enable Device Flow" and "Expire user access tokens" off.
2. Generate a client secret, and add both to `~/.config/claude-coordinator/env`
   as `GITHUB_CLIENT_ID=…` and `GITHUB_CLIENT_SECRET=…`, then restart.
3. Link your own GitHub too: from then on an unlinked person's turns, the
   admin's included, can't push.

**A limited GitHub link (#464).** Beside the OAuth App's full access, a person can link through a
GitHub App instead. That token reaches a repo only when the repo's owner installed the App on it and
the person already has access to it
([GitHub's docs](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)),
so nothing else in their account. Settings → Your account then offers both ways and lists what a
limited link reaches. To set it up, once:

1. [Register a new GitHub App](https://github.com/settings/apps/new). Homepage
   `https://citadel.zip`, callback URL
   `https://citadel.zip/api/github/callback` (add one per hostname people
   reach Citadel at, up to 10, as for the OAuth App). Setup URL
   `https://citadel.zip/api/github/installed` (an App registered earlier with the old host there keeps working), with **Redirect on update**
   ticked: installing the App links nothing, so this brings people back from GitHub and, if they have
   no link yet, straight on to Link GitHub (limited). It takes one URL, so someone who installs the App
   from another hostname comes back on this one and may have to sign in there once. Leave "Request user authorization (OAuth) during
   installation" and "Enable Device Flow" off. Untick **Expire user authorization tokens**: GitHub's refresh kills the old
   token at once, which would cut off a person's other running turns
   ([refreshing user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)).
   Untick Webhook → Active.
2. Repository permissions: **Read and write** for Actions, Administration, Contents, Issues, Pull
   requests and Workflows; **Read-only** for Checks, Commit statuses and Metadata. Administration is what
   collaborator invites, CI runner tokens and making a repo use; it only works for a person who is
   already an admin of that repo. No account or organization permissions.
3. "Where can this GitHub App be installed?": **Any account**, since other people's and organizations'
   repos need it too.
4. Create it, then on the App's page press **Generate a new client secret**. Add three lines to
   `~/.config/claude-coordinator/env`: `GITHUB_APP_CLIENT_ID=…` (the Client ID, not the App ID),
   `GITHUB_APP_CLIENT_SECRET=…`, and `GITHUB_APP_SLUG=…` (the name in the App's public URL,
   `github.com/apps/<this>`). No private key is needed. Then restart.
5. Install the App (its page → Install App) on each account that owns a scheme's repo, choosing the
   scheme repos or all. Only a repo's owner can do this for their own repos; Settings → Your account
   links to the install page and says the order: install on your repos, then link.

If GitHub hands back an expiring token anyway, Citadel links nothing, tells the person it's on
Citadel's side, and Settings → People shows the admins who was refused and the setting to untick.

A scheme owner on a limited link needs the App on the scheme's repo for invites, CI runner tokens and
the server's own reads of the repo (fetches, pull-request state, merges) to work, and a repo moved to another account needs the App installed by its new owner.

Tokens are kept encrypted with a key from `SESSION_SECRET`; changing that secret
leaves every link needing linking again. Deploys still push `main` with the box's
`gh` login, and the pull-request watcher reads with it.

### Deploying

A minion lands its branch with `tools/land.sh`, run from its worktree. Under
the deploy lock it rebases the branch onto the local `main`, waits for the full
suite to pass on that exact commit, fast-forwards `main` in the scheme repo, then
runs `tools/deploy.sh`. Landings waiting in line ride one ship train
(`tools/land/train.sh`, ADR 0020): the front one stacks up to 6 of them on its commit, runs CI
once on
the top, then moves `main` and deploys once for all. The suite runs on GitHub's own runners, 19
shards and a burn-in job
(`.github/workflows/tests.yml`, on a scratch branch `land/<branch>`; ADR 0043). When a shard hasn't
started within `LAND_CI_GH_START` or one fails before its tests, `land.sh` cancels the run and starts it on Cara's desktop; when no
desktop runner is registered, none wakes or CI doesn't answer in time, `land.sh` prints `CI FALLBACK` and
runs it on perigee (`LAND_CI=0` forces that). A conflict
or a red test stops it before `main` moves; a deploy whose checks fail puts
`main` back too.

Usually the minion doesn't run it itself: it hands the land off with the
`hand_off_land` tool (mcp__thread, #706) and ends its turn, so a clean land costs no
model calls. The server refuses uncommitted work at once, runs `tools/land.sh` in the
worktree as the `land` tool does (a host job under `run/landings/<minion>/`, which
outlives the restart it queues), and polls it every 5 s (`LandHandoffs` in
`src/land.ts`). On exit 0 it posts the shipped line (commit, the minion's summary and
risk label, live or waiting) and dismisses the minion, or sets pending-deploy when the
restart is still to come. In a scheme that owns contraptions, a clean land on `main`
first deploys them (#712, through auto-deploy's start, `deployApps` in `src/land.ts`) and
waits: the shipped line says whether each went live, a failed one wakes the minion with
its log, and `deploy: false` on the hand-off skips it. Exit 75 seals it until the scheme's runners are back. Any
other exit wakes the minion with the end of the output. A run killed before it could say
how it ended (a restart, a signal) is looked up on `main` first (#3096, `shippedAnyway` in
`src/ship-handoff.ts`): its work there gets the shipped line and a wake naming what the cut
may have skipped, and is never called failed. A
message for the minion while its land waits (a person's or a relay, not a GitHub
notice) keeps it open: it is told the result instead of dismissed. A build minion's
`--into build/<n> --full` isn't handed off, since it isn't the end of its work.

A big feature can run as a build: a branch `build/<n>` its minions merge into and
that lands on `main` once (the design is `specs/build-branches.md` in the scheme's
shared folder). `tools/land.sh --into build/<n> <test files>` merges a feeder in:
it rebases onto the build, runs only the named test files and moves the branch,
with no CI, no deploy and `main` untouched. `--into build/<n> --full` is the build
minion's merge of `main`, on the full suite in the lands' line, and `--build` lands
the build: `main` comes in by merge, not rebase, so the build's merges and its
feeders' commit hashes survive, then the gate and deploy as above, then the branch
is deleted. A plain land refuses a branch that carries a build's commits.

Landings and deploys wait for the deploy lock in a line (`tools/deploy-queue.sh`),
oldest first: each takes a numbered ticket in `.git/cc-deploy/queue/` of the live
checkout, and only the oldest ticket tries the lock. A waiter prints its place, an
estimate from the last few landings, and what the one ahead is doing. It has no
time limit while the line moves; it gives up only after 15 minutes with no change
at the head of the line (no new head, no new phase), which means the holder is
stuck and a person needs to look. A waiter whose process is gone drops out by
itself, so a stopped run loses its place: run `land.sh` in the background with a
long timeout.

The queued restart has a lock of its own, the restart lock (`.git/cc-deploy/restart.lock`),
from its database copy until it has its verdict and has reported. So it restarts at
once, and the next landing in line rebases and waits for CI beside it. That landing
takes the restart lock before it moves `main` or the live checkout, so neither moves
while a restart is still being judged. If the restart is rolled back and its commit
comes off `main`, the landing behind rebases without it and waits for CI again.

When the deploy's boot check fails, `deploy.sh` leaves `.git/cc-deploy/refusing` in the
live checkout, and removes it when a boot check next passes. While it is there, each
landing runs the boot check on its rebased commit before its CI run: a commit that
fails is refused at once ("deploy has been refusing since ..."), with no CI run spent,
and one that passes (the fix, say) lands as usual. To turn that off, set
`LAND_PREFLIGHT=0` for one landing, or `touch ~/claude-coordinator/.git/cc-deploy/preflight-off`
for all of them.

`tools/deploy.sh` on its own deploys whatever is on `main`. Restarting doesn't
interrupt turns:

1. It fast-forwards `~/claude-coordinator` to `main`, runs `node --test` (unless
   `land.sh` just had it pass on that same commit, in CI or here, with no files outside the commit
   in its worktree or here), and boots the new code on a spare port against a copy of the database
   (`tools/boot-check.ts`: `node --check` on `public/*.js`, `/api/health`, the
   app signed in and rendered in Playwright's headless Chromium with no console
   error, the file viewer's details of a linked and a shared file, and a minion
   turn and a Taskmaster turn started through the runner's real arguments with
   `tools/boot-check-claude.ts` as claude: each turn's MCP server answers
   initialize and read-only calls, the Taskmaster's including `read_ticket` on
   the longest open chat and the scheme instructions, and no launch argument
   passes 100 KiB, with the busiest scheme's worktree folders mirrored). If any
   of that fails it puts the checkout back and exits non-zero; nothing restarts.
2. It sorts what changed since the commit the server booted from (`change_kind`):
   - all under `public/`, none of them in `SERVER_HELD` (the files the server runs
     itself, so it must restart for them): it sends `SIGHUP`. The server re-reads `public/` and tells
     open tabs, which reload once nobody is typing. No restart, no interrupted turns.
   - only `public/`, `kit/` and `tools/`, again none in `SERVER_HELD`: after the
     tests and boot check it sends `SIGHUP`, and the server re-pins the kit and tools
     for new turns (running turns keep theirs).
   - only docs and config no code reads (the light lane) and `test/`: no restart and
     no boot check; a change with no `test/` files skips step 1's tests too.
3. Otherwise it queues the fixed-name `cc-restart-when-idle` unit (a second
   deploy joins the one already queued), which restarts straight away. It first tries a warm
   handover
   (`SIGUSR2`: the running server starts the new one beside it, up to 160 s, `src/handover.ts`), and
   restarts cold only if that is off, refused or too slow, or the env file changed. Turns
   in units of their own carry on and the new server re-attaches to them; it
   only waits while turns a restart would cut off are running (`/api/health`'s
   `interruptible`: turns an older server started as its own children), and
   gives up after 2 h of that. On `SIGTERM` the old server has 5 s to finish
   its requests. Then it waits up to 60 s for `/api/health` to answer from the
   new commit, checks again 30 s later (the same 60 s to answer, as the first
   minute after a restart is slow, and the same server process), and only then
   tags it `last-good` and reports. If it doesn't come up or stay up, it resets
   to `last-good` and restarts again. `tools/deploy.sh --now` restarts without
   waiting, cutting off those turns (#33's auto-resume picks them up); the
   tripwire asks a person before it runs. It takes a place in the line and
   runs the checks again first; for a restart that is already queued and
   waiting on turns, `touch ~/claude-coordinator/.git/cc-deploy/now` (the
   same person's OK) sends it ahead within 10 s instead.
4. Once the new code is live (after the reload, or after the healthy restart
   and `last-good` tag, inside the unit), it pushes that commit to `main` on
   GitHub (`origin`), with the gh CLI's git credentials. GitHub's `main` is
   what's live and the off-box copy. It never force-pushes: if GitHub's `main`
   has diverged, it says so and leaves it. A failed push (no network, auth, a
   rejection) doesn't fail or roll back the deploy: its report shows as an
   error and notifies, with the reason and any fix, but still dismisses the
   minion, and the next deploy retries. Also in `journalctl --user -t
   cc-restart-when-idle`.

How a queued restart went is posted in the deploying minion's chat (a failure
as an error, which pushes) and in the journal: `journalctl --user -u
cc-restart-when-idle` and `-u claude-coordinator`. A landing takes its rolled-back commit off
`main`; a deploy by hand leaves it there, so fix forward. Before every restart the unit copies the
database to `backups/pre-deploy-<commit>.db` (no copy, no restart; a retry
keeps the first copy; the newest 3 are kept, rotated only after a healthy
deploy), and a rollback report names it. `src/db.ts` keeps a `schema_version`
setting: bump `SCHEMA_VERSION` with any schema or data migration, and
`test/schema-compat.test.ts` checks the last release (`last-good`, else
`origin/main`) still reads and writes the migrated database.

The limits are environment variables, for a person who needs to change one for
a run (the defaults are set for perigee; each script's comments say more):

| Variable | Default | What it limits |
|---|---|---|
| `LAND_CI_GH_START` | 60 s | `land.sh`: a ship's run on GitHub with a shard not started by then goes to the desktop (#2209) |
| `LAND_CI_START` | 90 s | `land.sh`: wait for a runner to take the CI job while none is online or asleep, then fall back |
| `LAND_CI_WAKE` | 180 s | `land.sh`: the same wait while the label's runners are all asleep under Citadel's runner plan (offline on GitHub; the queued job wakes one, #2299) |
| `LAND_CI_START_ONLINE` | 900 s | `land.sh`: the same wait while a runner is online but busy |
| `LAND_CI_ROOM` | 7200 s | `land.sh` and the kit's: how long a ship waits on while Citadel's runner pool holds its CI for room on a busy machine that can take it (#2523); a restart of Citadel doesn't end the wait: only a third no or missed answer in a row does (#2816); at 15 min its Taskmaster is asked to check |
| `LAND_CI_ROOM_POLL` | 60 s | the kit's `land.sh`: how often that wait asks the pool (#2816) |
| `LAND_CI_TIMEOUT` | 540 s | `land.sh`: wait for the CI run to finish once a runner took it, then fall back |
| `LAND_CI_DOWN` | 600 s | `land.sh`: after a landing's CI wait ran out, the next landings skip CI for this long |
| `LAND_BUILD_WAIT` | 3600 s | `land.sh --into`, `--full`, `--build`: wait for the run on the same build ahead of it |
| `DEPLOY_QUEUE_STALL` | 900 s | the line: give up when nothing at its head has moved for this long |
| `DEPLOY_TEST_TIMEOUT` | 600 s | `run-tests.sh`: the suite on perigee (a ship's fallback gives it longer: `fallback_limit` in `land.sh`; the daily run on the desktop has 1200 s, in `tests.yml`) |
| `DEPLOY_BOOT_TIMEOUT` | 600 s | `deploy.sh`: the boot check, from outside (it gives up by itself at 180 s, counted afresh up to three times) |
| `DEPLOY_UNKNOWN_WAIT` | 60 s | the queued restart: a server that is up but doesn't answer, before it restarts anyway |
| `CITADEL_HEAVY_MAX_WAIT` | 3600 s | `citadel-heavy`: give up (exit 75) when no slot has changed hands for this long |
| `CITADEL_HEAVY_HEAD_STALE` | 60 s | `citadel-heavy`: a head of the line silent this long is stopped, and jobs go past it |
| `CITADEL_HEAVY_HERE` | unset | `citadel-heavy`: `1` keeps a job on perigee (as `--here`), never on the repo's CI or another machine's Builds role |
| `CITADEL_HEAVY_UNATTENDED` | unset | `citadel-heavy`: `1` places a job on the Builds role once more when its machine goes away mid-job (a job nobody watches); a minion's is only stopped and reported |
| `CITADEL_HEAVY_BUILD_MINUTES` | 120 | `citadel-heavy`: the time limit of a job on another machine's Builds role, at most 720 |
| `CITADEL_HEAVY_REPLACE_S` | 60 s | `citadel-heavy`: how often a job waiting in perigee's line asks the Builds role again |
| `CITADEL_HEAVY_CI_SLOTS` | 1 | `citadel-heavy`: heavy jobs one repo may have on its CI at once; the rest wait on perigee |
| `CITADEL_HEAVY_CI_QUEUE` | 600 s | `citadel-heavy`: a CI job no runner takes this long, while nothing else runs on the repo's CI either (the desktop is off), is cancelled and runs on perigee; while the runners are busy it keeps waiting |
| `CITADEL_HEAVY_PLAIN_SLOTS` | 1 | `citadel-heavy`: perigee slots plain jobs share, at nice 19; deploy and APK builds get one more of their own |
| `CITADEL_HEAVY_JUDGE` | on | `citadel-heavy`: `0` sends every job to the line; otherwise only heavy jobs queue and light ones run here at once |
| `CITADEL_HEAVY_MIN_RUN` | 180 s | `citadel-heavy`: a job is heavy only when its last runs' median is at least this long… |
| `CITADEL_HEAVY_MIN_CPU` | 75 % | `citadel-heavy`: …and their median CPU time (over all cores) is at least this share of it; jobs that run Claude are always light |
| `CITADEL_HEAVY_GUESS` | light | `citadel-heavy`: what a job with no past runs counts as; `heavy` is `--heavy` for every job |
| `CITADEL_PACE_SPACING`, `CITADEL_PACE_HOLD` | 60 s, 600 s | `claude-pace` (a turn's nested `claude`, #1748): while Citadel eases off memory, one nested session of a turn starts per spacing; while it's tight they hold, at most this long |

## Permissions

Headless turns can't show a permission prompt, so every minion runs in
`bypassPermissions`: full access as the service user. What would still prompt
goes to the `approve` tool (below), which shows a card only for a tripwire ask
or a scheme's approval rules and denies anything else. A Taskmaster runs under access
rules instead, and what they don't settle shows a card in its chat (#2762, ADR 0053);
its shell commands run in a box and mostly don't ask (#2834, ADR 0059).

**Needs approval (Minion rules).** A scheme can list Claude Code permission rules, such as
`Bash(gh pr merge:*)` or `mcp__*__merge_pull_request`, in the "Needs approval" list on the "Minion rules"
tab of the scheme's Settings page (or the Taskmaster's `set_project_settings` tool). Every
minion runs with (its `ask` rules are the two merge asks, `MERGE_ASKS` in `src/turn-launch.ts`, plus the scheme's list;
in a scheme with an empty list nobody can answer, so a matching call is refused, not carded):

```
--permission-mode bypassPermissions
--permission-prompts host
--permission-prompt-tool mcp__thread__approve
--settings <turn folder>/settings.json   # {"permissions":{"ask":[<the rules>]},"hooks":{…}}
```

`ask` rules are still checked in `bypassPermissions`, so only matching calls
prompt; everything else runs as before. (`--permission-prompts none` would deny
them outright, even with a prompt tool.) The prompt goes to the `thread` MCP
server's `approve` tool, which posts an Approve / Deny card in the chat and waits
until someone signed in clicks; the chat records who. Only a person's Approve
allows the call. Cards live in memory with the turn that asked: Stop or a failed
turn expires them, a server restart restores the cards of turns that survive it (#209) and expires
the rest, and an expired card denies. The turn runs
with `MCP_TOOL_TIMEOUT` raised to a week so a card can wait overnight; a timeout
also denies. With the scheme's rules set, anything else that would prompt in
`bypassPermissions` gets a card too, instead of being denied.

Rules are guardrails against mistakes, not a sandbox: a Bash rule matches how a
command starts, and a minion with full shell access could reach the same result
another way.

**A Taskmaster's cards** (#2762, `src/taskmaster-cards.ts`). A Taskmaster's turn runs
with its read-only access rules (`coordinatorAccess` in `src/turn-launch.ts`); any
other call goes to the same `approve` tool on its `coordinator` server and shows a
card in its chat, in every scheme. The turn holds 2 minutes, then carries on without
the call and the card stays open: Approve wakes the Taskmaster to run exactly that
call once, Deny is mail for its next turn. While a card is unanswered, later ones
don't hold. "Allow always" saves the kind of command (its first words, like
`gh run rerun`) for that scheme, checked by the server at each prompt and listed
under Settings, "Minion rules", "Taskmaster runs without asking"; a chain, a `$(…)`,
a program that runs another, a flag that could make it run one, a merge and whatever the scheme's approval rules name
never get one. Without the box below, the scheme's list above doesn't otherwise apply to it; a deny rule
still denies, and a tripwire block is refused, never carded.
A Taskmaster's shell command mostly never gets that far (#2834, ADR 0059): each runs in a box the kernel keeps
(`tools/command-box`, Landlock), which writes only in the Taskmaster's own folders, whatever a script does, and reads no
login, key or `.env` file the server's last search found (its limits are in the ADR). So the turn's hook (`src/command-box.ts`) allows loops, scripts and `$(…)` as they
are; `git push`, a pull request merge (either one through `gh api` too) and what the scheme's approval rules name still ask. `git fetch` works in
the scheme's repo, and `systemctl --user status` and the like say how a unit is. Where the kernel can't make a box, the turn goes back to
cards, and only a call that just reads skips one: the hook reads the whole call (#2814,
`src/taskmaster-reads.ts`) and allows it when every part of a pipe or `;` chain is a known read (`sed -n`, `git grep`,
`awk`) of folders the rules above already open. The Read tool gets that check too, so a Taskmaster opens long output its
own session saved without a card.

An `rm` in a minion's own scratch folder doesn't put a card up either (#2828, `src/scratch.ts`). Claude Code asks
about `rm -rf $O/$j` every time, because a variable may be empty. When that path is a full one in the minion's `$TMPDIR`
for every value the call gives those variables, the turn's hook rewrites it to `rm -rf ${O:?}/${j:?}` (and the variables
those values are made of), which stops on an empty one and isn't asked about. It allows nothing itself: the ask and deny
rules judge the rewritten call, and a tripwire block still wins. What it can't tell goes on as it was: a path that counts
on a `cd`, an `rm "$D"` whose `D` an earlier `if` or `&&` may have left unset (it did nothing, and a guard would stop
the call), a variable set any other way than `D=x` or `for D in x` (`read D`, `D+=x`), a call with `eval`, `source` or
`ln`, a link that is there already, and `..`.

Nor does a call Claude Code only misread (#2855, `misread` in `src/scratch.ts`). Some text it can't follow, such as a price
in a JavaScript template (`$${price}`) inside a quoted script, or zsh's `${(f)x}`, and it then asks in case the call removes
something. Citadel answers yes itself when the call holds one of those shapes, no word that removes anything, nothing in a
`.claude` or `.git` folder, and no command an approval rule names (the scheme's, or an `ask` rule in the repo's or the login's settings). Anything else gets the card, or the
refusal in a scheme with no rules, as before.

A boxed Taskmaster's command doesn't either when all Claude Code has against it is a caution of its own (#3028, `boxSettles`
in `src/command-box.ts`). It takes `sed -n '/x/,$p' file` for an edit of the file, and asks about any edit under
`~/.claude`, where a turn's own saved output is. The box holds the command whatever it does, so Citadel answers yes. A
push, a merge, a command an approval rule names, and one with a word that removes something still get the card.

Nor does a Taskmaster's note (#3059, `isMinionsNote` in `src/memory-files.ts`): a Write or Edit of one `.md` file right in its own
scheme's minions' memory folder, which is under `~/.claude` too. An approval rule that names Edit or Write still gets the card.

**Tripwire.** Every turn, Taskmaster or minion in any scheme, gets a `PreToolUse`
hook (`src/tripwire.ts`) in its `--settings`, alongside the repo's own hooks. It
blocks known accidents and says why and what to do instead: writes to the live data
dir (the database, its backups, other schemes' folders under `projects/`), the live
checkout (except `tools/deploy.sh` itself, and in a scheme with no `tools/deploy.sh` a
fast-forward `git pull` there), `~/.config/claude-coordinator/` and the systemd and Quadlet
unit folders; `systemctl --user restart|stop|kill` of the app's or Godot's units;
reading `~/.ssh` or the Claude login; people's Claude containers and podman's
storage; the credentials table; signing Claude in; running `server.ts` without `DATA_DIR`
and `PORT`; and git habits that lose work (`src/tripwire-git.ts`: `git stash`, a checkout,
merge or reset over uncommitted changes, a push to main or a plain force push from a
minion's worktree). It reads the command text, so it's a tripwire, not a sandbox: a
script, an interpreter or a path in a variable gets past it. The table of blocked and
allowed commands is `test/tripwire.test.ts`.

Some blocks are things a person may reasonably want once, so in a minion's turn
they *ask* instead (the hook returns `permissionDecision: "ask"`, which Claude Code
sends to the `approve` tool even in `bypassPermissions`): Bash writes in the data
dir other than the live database files (SQL on the live database asks when the
whole of it is in the command), copying units into the user unit folders, and
`systemctl --user enable`/`link` and the like. The card shows the exact call, the
minion's Bash description as its reason, and the tripwire's reason; Approve runs
that one call once. The server works the verdict out again (the hook's reason
doesn't reach the prompt tool), and refuses the card without a description of at
least 20 characters, while another tripwire card from that minion is waiting, or
after one was denied that turn. Everything else stays a hard block: credentials,
the live checkout, the env file, other schemes, restarts, `server.ts` on live data,
and clobbering the live database file. A scratch address typed without its
`projects/<scheme>` part (`<data>/tmp/…`) is refused with the right folder named, never
carded (#2828). For a Taskmaster those asks are blocks too:
its cards are only for calls its access rules don't settle.

**Plugin folders.** Every turn of every scheme, the Taskmaster's too, loads the
Citadel kit (`kit/`, see its README) from a copy pinned when the server started. A
scheme can also list folders relative to the repo root (e.g. `tools/mods/delve`) or
absolute ones, plus an optional list a minion picks from in the composer's Tools menu; each minion turn gets
`--plugin-dir <worktree>/<folder>` (or the absolute path) for every one that exists, the scheme's and its own picks
(`turnPluginDirs` in `src/approvals.ts`). Turns also get `COORDINATOR_SHARED_DIR` (the
scheme's shared folder) and `COORDINATOR_FILES_DIR` (the minion's own) in their environment,
for plugins and hooks that write files people should see. A turn answering one person's
own typed message also gets `CITADEL_PERSON_ID` (their user id, the `sub` of a contraption
identity) and `CITADEL_PERSON_LOGIN`, so a contraption's hook guard can let the session read
that person's data and nobody else's; every other turn (a relay, a wake, a schedule, a resume,
GitHub, a contraption's post) has neither, not even empty. They're fixed when the turn
starts: another person's typed message waits for a turn of its own rather than steering in.
Host and container turns alike.

The Taskmaster itself runs in `acceptEdits` with only its MCP tools
pre-approved, so it can read the code and manage minions; its shell commands run in the command box
(above) or wait on a card, and it hands the real work to minions.

## stale-docs (#1164)

`tools/stale-docs` (on every turn's PATH, plain JS, any scheme's repo): `stale-docs refs` fails when a backticked path in CLAUDE.md, README.md, `.claude/skills/*/SKILL.md` or `.claude/rules/*.md` isn't in the repo (a repo's `.stale-docs-allow` lists the on-purpose ones, each with a reason; nested CLAUDE.md/AGENTS.md and a copied skill's other `.md` files count, `template/` folders don't). `stale-docs refs --new-since <rev>` reports only pairs not already dead at `<rev>`: Citadel's land.sh smoke check runs it (#1395; the kit's template land.sh doesn't), so a plain ship that adds a dead path is refused before the line and old debt never blocks one; `stale-docs shared --dir <shared folder> --refs <repo> <memory folder> --pins <file>` lists which `handoffs/` and `specs/` files nothing points at, and `stale-docs archive --dir <shared folder> --list <approved list> --refs <the same paths>` moves only those to `archive/`, never deleting.
