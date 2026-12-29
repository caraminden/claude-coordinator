# 0053: A Taskmaster's prompted call shows an approval card

Date: 2026-12-21. Minion #2762. A Taskmaster's shell commands now run in a box and mostly don't ask:
[ADR 0059](0059-taskmaster-commands-run-in-a-box.md).

## Their words

- Cara, 2026-12-21, in Peek Auras' Taskmaster chat: "why couldnt the card show in this chat?" She picked "Ask Citadel to
  build it". Until then a Taskmaster's call that needed approval was denied at once.
- Her picks on #2762's card the same day:
  - the turn while a card waits: "Hold 2 min, then carry on";
  - an Allow always button: "Yes, that command's kind";
  - whether an allowed command may change things: "Yes, your click is the check";
  - `who-touches` and `ci-failures` without asking: "Yes, add both".

## Decision

- Every scheme's Taskmaster asks `mcp__coordinator__approve`; what its access rules don't settle shows a card in its chat.
  Deny rules act before any prompt, and a tripwire block stays a block, one a minion could ask about included.
- After 2 minutes, or at once while an earlier card is unanswered, the turn carries on and the card stays open. Allowing it
  then wakes the Taskmaster to run exactly that call, once. A late Deny is mail for its next turn.
- Allow always saves a kind of command per scheme (`gh run rerun`), checked by the server on each prompt, not written as a
  Claude Code rule: removing it on Minion rules works at once, and nothing chained onto the command rides along.
- No kind for a merge, a push, a delete, any git command but `fetch`, `pull`, `clone`, `add` and `commit`, a command with a flag or a quote where its subcommand goes, a program that runs
  another, a flag that could make it run one (git keeps a list of safe flags, `gh` refuses what follows `--`, any other program has no kind with a flag; a repo's script keeps its kind), or what a project's file says (`npm`, `make`), a script outside the scheme's repo (the Taskmaster could rewrite
  it), or what the scheme's approval rules name. Those can still be allowed once.
- A card the turn carried on without doesn't count as holding it: the chat's row reads as working or idle, and Needs you
  lists the card.
- An Approve is for the turn its message starts. A turn still running can't spend it, so the call never runs twice.

## Limits

- "Your click is the check" covers a script too: Claude Code's edit rules don't see what a script or `git commit` writes, so
  an allowed one could change the repo.
- The programs with no kind are a list of known ones, not a sandbox: it guards against a careless click, not a hostile one.
- An Approve lasts for the turn it wakes; one cut off before the call asks again.

## Added 2026-12-28 (#3058): a card says what the call does and why

Cara, 2026-12-28, over a card that read "Write", a path and escaped JSON: "This should describe what the agent is wanting to
do", then "I mean I guess it is writing a file, but why?" For minions' cards as well as Taskmasters'.

- What: one plain sentence made from the call's input (`public/approval-words.js`), on the card, in Needs you and in card
  links. A Bash call's own description is its sentence.
- Why: only the agent's words, never the server's guess. They count when they stand right before the call in the same
  message. Anything earlier is about another call: on Cara's card it would have read "The redirect failed. Trying again."
- A call with no such words is sent back once, with no card, asking for a sentence and then the same call. Made again, it gets its card
  whatever it says, and the card says so if there is still no reason. A Bash call with a description is not sent back.
- Two more get their card at once: a Grunt's call, as Claude Code leaves a Grunt's words out of the stream (the card says so), and any
  call made while five others still owe a reason. What was sent back is kept in memory, so a restart can send a call back once more.
- Sending back changes nothing about what an Approve covers: that is still exactly the call on the card.
- Cards from before this show their sentence and no why.
