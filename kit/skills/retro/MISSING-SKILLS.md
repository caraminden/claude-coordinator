# Missing skills

Finds a method worth keeping before the work that made it is forgotten, and offers it to a person (Cara, 2026-12-30:
"I dont want to be in a situation where I could have forgotten to ask about it and we just lose some of our ability to
repeat our work in the future"). Read by citadel:retro (step 3) and the weekly ship lessons run.

## The test

A **missing skill** passes all four. Write the evidence for each (files, #N):

1. **Worked out here.** The minions had to find the steps; no brief or doc gave them. The strongest sign is a first way that failed or was corrected before a later one was kept.
2. **Needed again.** Two or more minions did it, rebuilding it from scratch included, or named work still to come needs it: name that work. Minions outside this effort count. The strongest sign here is a brief telling a minion to copy an earlier one's report.
3. **Scattered.** A new minion would have to put it together from several places: READMEs, briefs, scripts, memory notes, chats. One full how-to that sits only in the shared folder counts too: no turn loads it by itself.
4. **Not written yet.** Read the repo's skills, rules and docs and the kit's skills for it: this is the part most candidates fail. One that nearly covers it needs a line added, an ordinary edit of this run with no offer. An open minion already writing it, or one it would be a line in, counts as written: tell that minion. A doc for a way since given up covers nothing.

A method is steps that would work again next time. A fact, a gotcha, a taste, a one-time fix, or a hunt whose cause is different each time is none. Most efforts have no missing skill; "none", with the nearest miss and the part it failed, is a full answer.

## The offer

1. `ideas` with query `skill-` lists the offers made before. Started, built, skipped or declined: leave it. Proposed: its card still waits, leave it. Later: offer it again when it was put off over two weeks ago or its effort has ended, with its handoff brought up to date.
2. At most two offers a run, the one with the most named later work first, and methods that share most of their steps as one; name the rest in your reply.
3. Write each as `handoffs/skill-<name>.md` in the scheme's shared folder, by citadel:briefing: the later work that needs it, where the pieces are now, an outline of its steps (8 lines at most), and what is still changing. It goes in the scheme's repo (`.claude/skills/`), or in the Citadel kit when two or more schemes would use it. Its "done when" is the repeat in citadel:writing-for-agents, "Testing a skill".
4. Post one ask_question card with one single-pick question per offer: what the method does, which later work needs it and its rough steps, in plain words, with the handoff linked in your reply, then **Make it** (with its `start`, type `chore`; for a kit skill outside Citadel no `start`, and on this pick send the handoff's path to your Taskmaster to pass on), **Not yet** (it comes back in two weeks or when the effort ends) and **No** (it isn't offered again). Recommend Not yet while the steps still change from day to day. Stay open until it is answered.
5. Record the answer on its `ideas` row, by `id` with `set_status`: Not yet is `later`, No is `declined`, Make it is null.
