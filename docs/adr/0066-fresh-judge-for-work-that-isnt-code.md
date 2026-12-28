# 0066: Work that isn't code gets a fresh judge before a person does

Status: accepted, 2026-12-27. Minion #3000.

Cara, 2026-12-27: "we should use new agents with different context to judge a minions work" and "We should do this not just
for code, for all kinds of work, right?" On other companies' models: "I dont necessarily mean we need to ALWAYS use
gemini/codex (although we should use them as much as we can)". Where the line falls, and the shape below, are the minion's.

## Decision

- A document, choices page, plan or piece of art a minion made is read by an agent with its own context before a person
  gets it. The judge sees the ask and the work, not the author's reasons. The rule, with which judge reads what:
  `kit/skills/critique/references/fresh-judge.md`. It reuses the critic and fresh-eyes; there is no new agent.
- The server checks it from the minion's stored chat (`src/judge-gate.ts`), in every scheme, at three places: a reply that
  links the work and ends the turn, a card with takes to pick from (a choices page or pictured options), and a plan card.
- Any verdict lets the work through; what is still open is shown with it. A judge that couldn't run lets it through with a
  line in the chat. A reply is sent back once at most, then goes out with that line.
- Codex or Gemini is an extra reader when it is ready, never the only one, except on a turn that itself runs on Codex or
  Gemini: those have no Grunts, so there the outside review is the judge.
- Switching a scheme's critique skill off switches this off too, since that skill holds the rule.

## The line

The check looks at the file linked, not at the state. The brief expected state `complete`; in the 14 days to 2026-12-27
reports went out about as often as `ready` (about 23 replies against 20).

Not judged: chat answers, statuses, card wording, a scheduled check that found nothing, handoffs, a file older than the
minion, a file it already linked in an earlier turn, a plan's revisions, screenshots from a minion whose work isn't
pictures, a document in the diff that the change's reviewer read, and a Taskmaster's own chat. Work handed over before this
shipped is left as it is.

A judge is matched to a file by the file's name in its brief. A plan has no file on its card, so a judge
whose brief says "plan" counts, and after an approved plan the next one needs its own. A card's pictures may be judged as a
sheet or a folder, so any judge the minion ran counts for them. So does any outside review on a Codex or Gemini turn, whose
brief isn't in the chat's record. Files are documents (.md, .html, .pdf, .docx, .pptx) and an art, design or ideation
minion's media; data files are not asked about.

## Numbers

Replayed on the same 14 days, the reply check sends back 24 replies. All 24 link a report no judge had read. There were 31
choices-page cards, 9 cards with pictured options and 3 minions' first plans.

Three real, unjudged pieces, judged for this:

| Piece | Judge | Cost | Minutes |
|---|---|---|---|
| A report | critic (Sonnet) | $0.20 | 1.1 |
| A choices page | fresh-eyes (Opus) | $0.76 | 1.6 |
| A plan | fresh-eyes (Opus) | $0.40 | 1.0 |

At those prices two weeks cost about $30 to $40, under 1 % of the $4,364 all turns cost. The author's own time to fix findings comes on
top and wasn't measured.

## What would reverse it

Findings that people or authors mostly wave off, or replies that keep going out with "No fresh judge read". Then drop the
kind of work it adds least to, rather than loosening the match.

## Left out

- Checking that findings were fixed: the server can't tell a fixed finding from one shown with the work.
- Codex turns get no send-back on a reply (they have no Stop hook). The two card checks reach them.
