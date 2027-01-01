# The fresh judge: work that isn't code

Work a person will read or decide from is read first by an agent with its own context: it sees the ask and the
work, never your reasoning. (Cara, 2026-12-27: "we should use new agents with different context to judge a minions
work", "not just for code, for all kinds of work".) Code has its own: `citadel:self-review`.

Citadel checks it from your chat's record when you link a document in a reply that ends your turn, post a choices
page or pictured options on a card, or post a plan card, and sends you back when no judge has read the work.

## Which judge

| Work | Judge | Hand it |
|---|---|---|
| A report, an audit, a comparison, a doc of facts | `citadel:critic` with `<kit>/skills/critique/rubrics/grounded-claims.md` | the ask, the report, its sources (quotes with URLs, queries, file paths, a person's words with their minion): it calls a true claim unproven when it can't find the source |
| A plan, a design, a mock or a choices page | `citadel:fresh-eyes` | the person's words with their times, the file, its screenshots |
| Art, sound, a clip, a written piece | the scheme's critic for it, else `citadel:fresh-eyes` | the same |

A scheme critic marked `creative:` that covers the work (section 1 of the skill) runs as well.
When `citadel-codex-review --check` or `citadel-gemini-review --check` prints `ready`, that model reads it too, as an
extra (the skill's section 7 has the command). It never replaces the judge, and not ready means skip it.
On a Codex or Gemini turn there are no Grunts: that outside review is the judge.

## No judge

- An answer in the chat, a status, a card's wording, a progress note.
- A scheduled check that found nothing. If the reply is sent back for its report file, answer as it says to keep it.
- A revision after the person's notes, or a new version of a file you already linked in an earlier turn.
- A handoff or brief for a minion; a screenshot that is proof of a change; someone else's file, linked for reference.
- A document that ships in a diff: the change's own reviewer reads it.

## Steps

1. **Brief it** in the foreground: the Grunt line, the work's absolute path (Citadel matches the judge to the work by
   its file name), the person's words pasted whole with their times, the sources. Leave out why you made it this way
   and what you think of it: a judge told the reasons tends to agree with them. A plan goes in a file first,
   named `plan-<what>.md`.
2. **Fix what is right,** and say in one line why a finding is wrong when it is. A person's pick or standing decision
   stands over any judge.
3. **One more round** only when a fix changed what the work says or offers. Two rounds are the most, unless the
   scheme's rubric sets its own.
4. **Hand it over** with what is still open: under the link, "The judge found, not fixed:" and a line each. Nothing
   open: say nothing about it.

**It can't run** (a usage limit, an error): hand the work over. Citadel says in the chat that no judge read it.

*Done when* the judge has reported and each finding is fixed, answered or shown with the work.
