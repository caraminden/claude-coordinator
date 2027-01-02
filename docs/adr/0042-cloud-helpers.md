# Cloud helpers: a step a home minion hands to a cloud session, not a minion in the cloud

Status: accepted, 2026-11-27 (#2200).

Cara, 2026-11-26 ~23:55 PST: "a local perigee minion orchestrating a cloud session that does certain types of CPU work …
more like a remote pool of smaller "free" compute that the minions can leverge when it makes sense", then "I guess they
would act more like subagents?". Cloud *minion* turns (#2153) stay off: "I think we should call cloud sessions a failure
until we rethink and retry them" (~00:00 PST), and on resuming the helpers (~00:40 PST): "Resume now". Shipped dark
(2026-11-27, "Ship dark, switch off"): every helper path sits behind the helpers switch #2187 adds, off by default, turned
on after the end-to-end proof.

`citadel-cloud` is a command a minion runs in its own turn, as it runs a Grunt or `citadel-heavy`. The minion keeps its
chat, cards, tools and shared folder; only the step runs in a Claude Code cloud session, on the turn's own login (sender
pays). Exit 69 (EX_UNAVAILABLE) means the cloud couldn't be used, and the minion runs the step at home; 75 keeps
its Citadel-wide meaning, "handed over to the server, end your turn" (citadel-heavy, citadel-job, citadel-wait).

Picked on #2200's card, 2026-11-27 (all four as recommended):
- **Job kinds: "Commands and briefs".** A command job runs a fixed script on a cheap model, and the script reports
  progress itself every couple of minutes. A brief job (research, a review) lets the model think, with a hard deadline.
- **Who picks the cloud: "Minion calls it".** A minion runs `citadel-cloud` when its guide says the step fits; where it
  then runs is the helper's pick (below).
- **In the chat: "Live line per step".** One chat line per cloud step, updated in place: what runs, minutes so far, the
  session link, the latest output, then done or fell back home.
- **Wait or carry on: "Both, by length".** The minion waits in its turn; a step that outlasts the wait is handed to the
  server (#1890's minion jobs) and wakes the minion with its result.
- **Where a job runs: "Helper checks first"** (2026-11-27). Cara's priorities, in her order: "1. Keep perigee not under
  heavy load so it can be responsive at all times 2. No overload machines that are running time sensitive jobs that could
  get flakey if more is offloaded to them 3. Not put tasks that will be WAY slower on the cloud VMs into the cloud 4. Not
  use cloud sessions when a free github runner would do the same task". The minion still calls the helper, which picks
  before it starts anything (`pickPlace`, `src/cloud-helper.ts`). The server answers what a turn can't see
  (`GET /api/tickets/:ticket/cloud-helpers/place`: the switch, and whether a machine lending the scheme CI has room for a
  suite with no ship or CI waiting there, as the scheduler counts it); the helper adds whether the repo is public (`gh api`) and the
  command's cloud runs over its perigee runs in citadel-heavy's history. A command job runs in the first place that
  passes: a connected machine with room, then GitHub's free runners on a public repo (citadel-heavy with
  `CITADEL_HEAVY_GITHUB=1`), then a cloud session unless its runs were 3× slower or worse, then perigee's small slot
  (`citadel-heavy --here`). A cloud session that can't start or goes quiet falls back to that slot by itself. A command
  asking for files back skips both CI places, which return only output. A brief needs a model: a cloud session, or exit
  69 and a Grunt at home.

GitHub's runners or a cloud session (#2198's timings, 2026-11-26): on a public repo GitHub's runners are free and
unmetered, 4 vCPU and 16 GB each, at most 20 jobs at once, and Citadel's suite split 16 ways took 4:45-4:59 there against
6:26 on Cara's desktop. Neither reaches the tailnet, and both run a snapshot or commit, not perigee's live data. GitHub
wins every model-free command on a public repo: no plan usage, no model in the loop, and the workflow's own logs. A cloud
session wins on a private repo (other schemes' repos are, so the kit's citadel-heavy workflow template isn't changed),
for a brief, which needs a model, and when GitHub's 20 jobs are taken.

Why non-delivery is caught in minutes: on 2026-11-26 a session (ticket 4254) never pushed its result branch. Its
follow-up started a 25-30 minute test run in the background and ended its turn; the cloud environment's own Stop hook
then made it push a draft to its working branch (`claude/…`), which Citadel didn't watch, and the home turn showed nothing
for 17 minutes until it was stopped. So a result names its job, the helper reads the session's working branch as well as
its result branch, a command job's silence past a few minutes ends in a read-back and then a run at home, and a brief job ends at
its deadline the same way.

Consequences: a session's work draws on its sender's plan (an estimate per step is counted in the minion's spend; the real
use never reaches Citadel). A session's GitHub access is its claude.ai account's: a repo it can't reach is exit 69, not a
setup step for people.

## Amended 2026-12-04 (#2667): minions are told at the moment, and every run is recorded

Cara picked "Change how minions are told of the cloud helpers" on #2666's card (2026-12-04), after its use audit: in its
first week (Nov 27 to Dec 4) citadel-cloud ran 19 times in 10 minions, most in Peek, 3 real runs in Citadel's scheme
(#2286, #2466) besides #2232's proof, and none anywhere after Dec 2 but one. Its only mention was one descriptive line in
the turn note, while the citadel-heavy nudge, which fires the moment a minion types a heavy command, named citadel-heavy and
citadel-job; and the skills that run long steps never named it.

- **Told where the step is typed.** While the Cloud helpers switch is on, a minion's heavy nudge
  (`kit/hooks/heavy-nudge.ts`, `CLOUD_NUDGE`; the turn's `cloud` hook setting from `src/launch-build.ts`) names
  `citadel-cloud run` instead of citadel-heavy, the turn note's line says long steps go there rather than citadel-job or
  citadel-heavy, and self-review, bug-fixing and diagnosing-bugs name it for a step of minutes "when your turn note names
  it", so they read right in every scheme with the switch either way. A burn-in typed by hand (`tools/burn-in.sh`) gets
  the cloud line too, and Citadel's tests rule sends a minion's pre-ship burn-ins there as one step. Quick checks stay on
  the local test command. The prompt eval's case for it (`cloud01-full-suite-unprompted`) passed on main too, since the
  old line already named citadel-cloud and the eval runs no hooks: what the audit saw was the nudge at the command, which
  only the hook tests cover.
- **Picked away, run away.** A step picked for a machine or GitHub goes to citadel-heavy with `CITADEL_HEAVY_JUDGE=0`:
  citadel-heavy calls an unseen command light and would run it on perigee at once, under a record saying GitHub.
- **Every run is a books row.** Each run ends with one `ended` news carrying the run's record (`ran`: where it ran, the
  place it fell back from, seconds, a plan-usage estimate, the command) to `POST /api/tickets/:ticket/cloud-helpers/step`,
  under the server's books key when it booked the step as it asked, else the turn's own `<minion id>:<started ms>`. Its
  `cloud-step` row in `sched_jobs` is reopened and filled: place (perigee for home, other for a brief left to a Grunt), outcome, started and ended, and the
  label says the fallback and the estimate (the cloud session's minutes only) in words (the books have no column for them). A run on a machine, GitHub or
  perigee is booked there too, so citadel-heavy's own row and this one both exist: count citadel-cloud runs by
  `kind = 'cloud-step'`. Through the server, a run from a turn on another machine is recorded as well; the history file
  on perigee would miss it. A record the server didn't take falls back to the cloud-history line, as before.
- **The row says why** (#3257). The label of a step that fell back from the cloud, or was never sent there, carries the
  reason in words (`ran.why`): what git said of a refused push, Claude Code's last screen, the pick's own reason.
- **Its branches skip the repo's push hook** (#3257). `cloud/*` branches only carry a commit to the session and its result
  back, and are deleted after. Peek's pre-push hook runs its whole check and refuses any commit but HEAD, so every step
  there fell back, and a cloud session turns the same hook on. `--no-verify` is on these pushes alone, all made by our own scripts. A brief's session pushes its answer itself and is
  told a plain push, since each repo's guard refuses an agent the flag: in a repo with such a hook a brief can still fall back.
- **It says Yes to one trust question only** (#3257). Claude Code asks to trust a plain checkout's folder, and a git
  worktree's (every minion's folder) whole repository. Both are where the minion's own turn already runs, so a start
  answers Yes; the answer is kept in the person's Claude config. A wider Yes (the home folder, every worktree) or any
  question it doesn't know gets no key: the start ends with its words, and the step runs at home.
- **A step runs on home's Node** (#3257). A session's machine came with Node 22 and Peek Auras' tests need 26. Where git
  tracks a `package.json` and the major versions differ, the runner puts the version the step would have had at home first in its PATH (about 3 s from
  nodejs.org) and the output's first line names it. Home's version, not the repo's `engines`: that line can sit in any
  subfolder and is a range to interpret, and a step should mean the same in both places. If it can't be fetched the step
  runs on the machine's Node with a warning: TripPresenter's `engines` asks for a newer Node than 22, and only a permission test (next bullet) failed there.
- **A step runs as root** (#3257), so a test that a read-only folder refuses a write fails there (TripPresenter). A normal
  user has no cargo or bun (they live under `/root`) and no `apt`; root without the two capabilities that skip file
  permissions keeps both toolchains but `apt-get` fails. Installs matter to more steps than permission tests, so it stays root,
  and a step that fails as root says so with the `setpriv` prefix that brings the checks back.
- **Before this, no row.** Runs before 2026-12-04 are booked only when they ran in a cloud session (cloud-history); the
  rest are only in their chats' live lines (`events` notes with `helper: true`). They stay as they are.
