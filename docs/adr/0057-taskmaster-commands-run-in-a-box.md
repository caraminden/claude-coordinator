# 0057: A Taskmaster's commands run in a box, not past a card

Status: accepted, 2026-12-22. Minion #2834. Replaces, where the box works, the part of
[ADR 0053](0053-taskmaster-approval-cards.md) that sends a shell command its access rules don't settle to a card; the
card itself, its 2-minute hold and Allow always stay for what still asks.

## Their words

- Cara, 2026-12-22, on whether Taskmasters should run commands the way minions do, without asking her first: picked "Same
  as minions".
- The same day, on how to keep "a Taskmaster can't change code or other schemes" true against a script: picked "Yes, build
  the box". The option said: "Commands stop asking, and a script that tries to change code just fails. Minions are
  untouched. If the box can't start, that Taskmaster goes back to asking with cards."
- On 2026-10-29 she said "Not now" to Claude Code's own sandbox. This is not that one: nothing is mounted, and nothing
  is left on disk.

## Decision

- Every shell command of a Taskmaster's turn on Claude Code, on perigee or in a person's container, starts through
  `tools/command-box` (Claude Code's `CLAUDE_CODE_SHELL_PREFIX`, set in the turn's `--settings`). It asks the Linux kernel
  (Landlock) to hold the command and all it starts to a list of folders, then runs it. About 20 ms a command.
- **Writes:** the Taskmaster's working, chat, shared, temp and memory folders. In its scheme's repo, only what `git fetch`
  adds: objects, remote branches and tags.
- **Reads:** what its access rules opened before, less what a text rule couldn't hold against a script: `.env` files,
  `contraption.key`, logins, transcripts, and the two databases with logins and sessions in them (`citadel-db` reads those).
- No socket, signal or `/proc` environment of a process outside the box, so a script can't ask systemd or podman to run it
  loose.
- The hook (`src/command-box.ts`) allows a command once the turn's first call found that boxes work. `git push`,
  `gh pr merge` and a writing `gh api` call still ask: no box holds what happens on GitHub. So do the scheme's approval
  rules, now also for its Taskmaster.
- Whether boxes work is settled once a turn. If not, the turn runs as ADR 0053 has it. If so, a command whose box then
  fails isn't run at all.
- The turn's own hooks run outside the box, matched word for word: they keep notes in the turn's folder.

## Limits

- A script can still send: push a branch or call GitHub with the turn's login, or call the server, as a minion's can.
- `.env` files are looked for once a turn, and not in `node_modules`, `.git` or `target`. One in a folder the Taskmaster may write is
  its own to read.
- Landlock 9 (Linux 7.1) is the oldest that holds unix sockets. GitHub's runners have an older one, so CI runs every file
  route against the box and the socket test only on perigee.
- `systemctl --user` can't reach systemd from the box: `host_check` answers that.
- A tripwire block a minion could ask about is still refused for a Taskmaster, not carded: the box would stop it after the
  click too.

## Ruled out

- Claude Code's sandbox (bubblewrap): it leaves mount points behind and doesn't run in people's containers.
- Reading a script's text to judge it: that is what the rules before did, and a loop was already past them.
- Bypass mode with the tripwire alone: a script gets past the tripwire.
