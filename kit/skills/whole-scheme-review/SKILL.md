---
name: whole-scheme-review
description: 'Run a round of fresh-eyes reviews over one scheme or all of them: code and architecture, then product and ideas, ending in one page of picks. A person asks for a round; each minion''s brief names this file.'
disable-model-invocation: true
---

# Whole-scheme review

A round reads a scheme with no history of how it was built, proves what it finds, and ends in picks.
It fixes and builds nothing. For one repo's design alone use `citadel:improve-codebase-architecture`;
for a plain-English audit of one area or repo, `citadel:ponytail-review`.

Look up model names, efforts and prices when you run it (`citadel:subagents`, the `claude-api`
skill, anything newer on how the new model reviews), and put them in the briefs, not here.

## Planning the round

- **Ask which schemes**, and what the person wants from it, in their words. Quote them in every brief.
- **Two minions per scheme:** code and architecture first, then product and ideas, which starts from
  the first's report. A small scheme gets one minion that does both in less depth.
- Each brief (`citadel:briefing`) says: "Open `citadel:subagents`, then Read
  `../whole-scheme-review/SKILL.md` from that skill's folder and follow 'A review minion'." That path
  works in every scheme (on Codex the folder is `../citadel-whole-scheme-review/`); the Skill tool
  can't open this one. The brief also names the half, the
  scheme's earlier reports and what to leave alone, and gives an expected cost and a stop line.
- Run one scheme first and fold what it taught into the other briefs before starting them.
- Clearing old open minions is a separate job. If it ran, the product half reads its picks before
  proposing anything.

## A review minion

Read-only on code and live data; `.env` files and contraption keys stay unread. Reports go in the scheme's `reports/<round name>/`.

### Order

1. **Look with fresh eyes and write findings down.** Only then open earlier reports, and mark each
   finding **new**, **already known** (link where) or **back** (fixed once and returned).
2. **Check** (below).
3. **Report**, opening with the counts by severity, new against known, and what each part cost: that
   answers whether this model was worth a round.

### Code and architecture

- **Read whole areas nobody has read before**, each Grunt given 2,000 to 3,300 lines to read in full, so
  an area of 7,000 takes two or three. This is where the money goes. Areas already reviewed are skipped
  unless they changed a lot since.
- **At most one themed sweep**, over what reading area by area misses: how changes interact across the
  repo, build, CI and test tooling, and behaviour under failure (retries, timeouts, a restart halfway).
- **Architecture** you lead yourself, with Grunts returning facts with file and line. Weigh by pain:
  which files collide, which changes needed edits in many places. Each candidate says what gets easier,
  what it costs and the case for leaving it alone; "leave it" is a valid result.

Each reader's brief says:

- the purpose and the judge: "find bugs a person or a minion would actually hit; a second reviewer
  will try to disprove each one";
- report every finding with a concrete failing case, with no target number: file and line, the input or
  state that triggers it, the wrong result, severity and how sure it is;
- list what it didn't read, assumed or couldn't check, and where code, docs and decisions disagree;
- write its own report file, which nobody edits.

### Product and ideas

- Use the app as a person would before reading its code, at desktop and phone widths where it has both.
  Separate what you saw from what you think. Say who hits each problem and how often, or that you
  don't know. Include what to remove or merge.
- Start ideas from what people asked for, worked around or complained about, and quote them. Label your
  own bolder ones. Each gets its cost and the strongest reason not to build it; list ideas already
  rejected and what changed. Mock the best two or three.

### Checking

- A fresh `citadel:finding-checker` gets the findings without the reader's reasoning, tries to disprove
  each. Its brief also asks it to **rate severity afresh** on every confirmed line. One round, two at most.
- Open the code yourself behind every high finding and a few refuted ones. A high finding in a risky
  area gets a second, separate checker.
- The report lists every dropped finding with why.

### Money and models

- **Add up what the Grunts have cost before each new round**, and keep enough back for the checkers.
- Name the exact model on each Grunt and check which one ran.

### Ending

One choices page per scheme (`citadel:docs-and-mocks`): fix batches, architecture changes, product
problems and ideas, in plain words, new first, your recommendation marked, a handoff ready for each
option. The person picks; nothing starts before that. The report and the page end with **what was not
read**; that, what was assumed or couldn't be checked, and each problem only estimated are also measured by a
handoff or named on the page as left out (`citadel:briefing`, "Writing a handoff"). The first half of a two-minion
scheme posts no page: it sends the report's path and counts to the Taskmaster, and the second half carries
its findings, and those gaps, onto the page.
