---
name: break-it
description: 'Trying to break one area on purpose, fixing the bugs it proves. Use for "try to break X", "break it on purpose", "go hunt for bugs in X", and to brief such a hunt. Not for one reported bug (citadel:bug-fixing), nor a review that only reads code.'
---

# Break it

One minion, one area, one spend line, one report. A hunt mostly runs with nobody watching, so it
never stops to ask: pick, note the pick in the report, go on. What only a person can decide becomes
a row on the one card at the end.

## The brief

The method and the end state are here, so whoever writes the brief brings only four things: the
**area**, the **first families** to try (below), the **spend line** and what to **leave alone**. Several
areas are several minions. Copy this and fill it in:

```markdown
Open `citadel:break-it` first.
**Goal:** try to break <area>, fix what you prove, leave one report.
**Their words:** <who, date: "the ask">
**Done when:** the skill's own Done when.
**Already shipped on this:** yours to look up (the skill's first step).
**First families:** <three to six, aimed at this area>
**Leave alone:** <open minions on this code, siblings' areas>
**Expected cost:** ~$<spend line>
```

No spend line given: $25. It covers everything, so **hunting ends at about 70% of it** and the rest pays
for review, shipping and the report. Model and effort: as `citadel:briefing` says.

## Before the first try

1. **Read what is proven.** Find the area's recent changes (`git log`) and read their tests. New,
   large changes are good places to attack, but past what their tests already show.
2. **Take a sibling's fixes first.** If another hunt fixed bugs in a similar area, try each of those
   here before anything else. They are often here too.
3. **Set up the real thing**, on a copy: the page in a browser, a scratch server, real captures or
   recordings put through the shipped code. Never live data or a live app.
4. **Start the report** (its shape is below) with the families as rows marked "not reached", so
   whatever stops you, it is true.

## Families

A **family** is one kind of trouble with many tries in it. Take these where they fit, and add the
area's own:

- **Cut off part-way:** reload, close, lose the connection, restart the server, crash.
- **Two at once:** two tabs, two people, a double click, an answer that lands late or after someone else's.
- **Size and shape:** huge, empty, odd characters, very old, very many; phone width, keyboard open, turned sideways.
- **The world shifts under it:** a list that moves mid-tap, a cursor or tooltip over the spot, other
  brightness, scale or resolution, a slow machine.
- **Look-alikes:** input that is nearly right and must be refused.
- **Just shipped:** whatever changed in the last weeks.

Then combine families that held on their own.

## Each try

1. Do it for real. A bug seen only in the code is a **lead** until you have reproduced it.
2. Write its row before the next try:
   - **Held** needs two things seen: the trouble really happened at the moment that matters (the list
     did move while the finger was down), and the right result came out. The row says how you saw
     each. Missing either, it is "not reached".
   - **Broke:** reproduce it twice, then find the cause and fix it with `citadel:bug-fixing`, starting
     from a test that is red. The row becomes **fixed**.
   - **Handed off:** too big or risky for this run, needs a person's pick, or lives in someone else's
     code. Write a handoff (`citadel:briefing`).
   - **By design:** someone chose it. Quote them; it is not counted as a bug.
3. Commit after each family. Looks and wording you would do differently are not breaks.

**Stop hunting** when two whole families in a row give nothing new, or when hunting's 70% of the
spend line is used, and say in the report which it was. Few or no bugs is a good result: don't pad the list.

## Shipping the fixes

In one or two batches, each the scheme's usual way. A fix that has to wait for a person's go ships
apart, so it never holds up the others.

## Before anyone reads the report

A cold reader checks it: a Grunt (`citadel:subagents`) gets the report, your scripts and their
output, and tries to prove each row says more than was seen, "held" rows first. Rerun every row it
doubts on the code as it ships, then correct the report. In Citadel #3158 one doubted "held" row
turned out to be a bug: 8 phone taps in 8 opened the wrong item.

## The report

One file in the shared folder's `reports/`, named `break-<area>-<date>.md`, kept up to date all along:

1. **In short**, two minutes in plain words: how many tries, held and broke, what the bugs had in
   common, what changes for people, what they have to decide.
2. **Every way I tried**, one row each: what was tried, the result (held, fixed, handed off, by
   design, not reached), what happened, how it was checked (by hand, or a test that stays).
3. **Left as they are**: faults you know of and didn't fix, and why.
4. **The numbers**: hours, dollars, ways tried, real bugs (reproduced ones only; several rows with
   one cause are one bug), fixed, dollars per real bug, and why you stopped.

End with one card asking which handoffs to start, worst first. No handoffs and nothing to decide: no card.

*Done when* every family has its rows, every fixed row has a test that was red first and is live or waiting
on its go card, the cold reader's doubts are settled, and the report's totals match its table.
