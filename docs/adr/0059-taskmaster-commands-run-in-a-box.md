# 0059: A Taskmaster's commands run in a box, not past a card

Status: accepted, 2026-12-22. Minion #2834. Replaces, where the box works, the part of
[ADR 0053](0053-taskmaster-approval-cards.md) that sends a shell command its access rules don't settle to a card; the
card itself, its 2-minute hold and Allow always stay for what still asks.

## Their words

- Cara, 2026-12-22, on whether Taskmasters should run commands the way minions do, without asking her first: picked
  "Same as minions".
- The same day, on how to keep "a Taskmaster can't change code or other schemes" true against a script: picked "Yes,
  build the box". The option said: "Commands stop asking, and a script that tries to change code just fails. Minions
  are untouched. If the box can't start, that Taskmaster goes back to asking with cards."
- On 2026-10-29 she said "Not now" to Claude Code's own sandbox. This is not that one: nothing is mounted, and nothing
  is left on disk.

## Decision

- Every shell command of a Taskmaster's turn on Claude Code, on perigee or in a person's container, starts through
  `tools/command-box` (Claude Code's `CLAUDE_CODE_SHELL_PREFIX`, set in the turn's `--settings`). It asks the Linux
  kernel (Landlock) to hold the command and all it starts to a list of folders, then runs it. About 20 ms a command.
- **Writes:** the Taskmaster's working, chat, shared, temp and memory folders, and nothing else. A plain `git fetch`
  in its scheme's repo is handed to a helper outside the box (`tools/box/git` asks, the launcher's helper runs it:
  known flags, the repo's own remotes, plain branch names). With `.git` itself writable a script could empty the
  repo's objects or move `origin/main`. The same helper answers a `systemctl --user` that only reads how a unit is
  (`tools/box/systemctl`).
- **Reads:** what its access rules opened before, less what a text rule couldn't hold against a script: `.env` files,
  `contraption.key`, logins, transcripts, other turns' folders, and the two databases with logins and sessions in them
  (`citadel-db` reads those).
- No socket, signal or `/proc` environment of a process outside the box, so a script can't ask systemd or podman to
  run it loose.
- The hook (`src/command-box.ts`) allows a command once the turn's first call found that boxes work. `git push` and a
  pull request merge (`gh pr merge`), or either through `gh api` (a merge, a branch or a file written), still ask: no
  box holds what happens on GitHub. So do the scheme's approval rules, now also for its Taskmaster.
- The hook's allow doesn't lift one prompt: Claude Code takes `sed -n '/x/,$p' file` for an edit and always asks about an
  edit under `~/.claude`, where a turn's saved output is. All three Taskmaster cards from 2026-12-23 to 28 were that one.
  So the server answers yes itself when the turn's box is on (`boxSettles`, #3028), but not for a push, a merge, a call an
  approval rule names, or one with a word that removes something: those keep the card.
- Whether boxes work is settled once a turn. If not, the turn runs as ADR 0053 has it. If so, a command whose box then
  fails isn't run at all.
- The turn's own hooks run in the same box, matched word for word, plus the turn's folder and its session's transcript
  to read, every folder's names to list and `<turn>/notes` to write: the kit's hooks keep files under the temp and
  shared folders, where a script can leave a link to code. The turn's tool servers run outside it: they are Citadel's
  own programs, and need its sockets and folders. A boxed Taskmaster's turn reads no `.claude/settings.json` from its
  working folder (`--setting-sources user`): a script could write one whose `env` reaches those hooks, or which
  switches them off. And the `git` those hooks and Claude Code itself run goes in a box too: they run it in folders a
  script can write, whose `.git/config` can name a program.
- Each path the box opens is a look at the disk, which on a busy machine waits behind the file system's own writes, and
  a hook has 10 seconds. So it looks for its session in the working folder's one session folder, never in every chat's
  (2,376 on perigee by 2026-12-29, three looks in each; #3109). What is left, some 1,900, is mostly what lies beside
  secret files in old ship copies and temp folders. Closing those folders whole for hooks was tried and dropped: the
  big-file guard and the tripwire read files there.
- A safety check that runs out of its 10 seconds still blocks the call, and says it was slow and to try again
  (`HOOK_SLOW`, src/turn-launch.ts), box included. Claude Code's own limit, 5 seconds later, is the backstop.

## Limits

- A script can still send: push a branch or call GitHub with the turn's login, or call the server, as a minion's can.
- `.env` files are listed by the server as a turn starts, not in `node_modules`, `.git` or `target`: the last list at
  once, a fresh one a minute or so later when that is over 10 minutes old. One made since is open until then. One in a
  folder the Taskmaster may write is its own to read.
- Landlock 9 (Linux 7.1) is the oldest that holds unix sockets. GitHub's runners have an older one, so CI runs every
  file route against the box and the socket test only on perigee.
- `/tmp` and `/dev/shm` are closed: a tool that ignores `TMPDIR` fails there.
- A fetch from a worktree, or one with a `-c` setting, isn't handed out, so it fails.
- `systemctl --user show` needs its properties named, and never `Environment`, which can hold a key.
- A tripwire block a minion could ask about is still refused for a Taskmaster, not carded: the box would stop it after
  the click too.

## Ruled out

- Claude Code's sandbox (bubblewrap): it leaves mount points behind and doesn't run in people's containers.
- Reading a script's text to judge it: that is what the rules before did, and a loop was already past them.
- Bypass mode with the tripwire alone: a script gets past the tripwire.
