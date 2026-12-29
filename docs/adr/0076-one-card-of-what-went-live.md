# 0076: One card of what went live, each person's own, until they press Got it

Status: accepted, 2026-12-29. Minion #3104, after #3103. Builds on 0074 (the words come from there).

Cara, 2026-12-29: "maybe something that is pinned to the bottom of the chat and auto updates until acknowledged and then
resets?"; "I wasnt thinking a card per ship, but per deployment?"; "but I am open to suggestions". Picks on the choices page the
same day: "One pinned card", "What you can see first", "Tick it off or report it", "Only minions you own", "One line in your chat".

## Decision

- One line over a person's own Taskmaster's message box counts the deployments with a change of theirs in them. It is never in
  the Overlord's chat, sends no ping, and is not in Needs you.
- A deployment is a saved row (`went_live`), taken from what the Releases page reads, so every kind of target in every scheme
  counts the same way. No ship or deploy script tells anyone. A scheme with no deployments, only main, counts each finished ship.
- Whose change it is, is `minionOwner`, read when the card is: a minion handed to someone else moves to their card.
- Got it is a mark, "cleared up to this row", sent with the newest row the page had shown. What arrives late stays, and what
  was not opened goes: an untried thing does not outlive Got it.
- Something's off goes through the message box's own routes from the person's page, so it is their message on their login.
- The Taskmaster is not woken. Its next turn's note has one line.

## Ruled out

One card per deployment; a chip in the waiting row; untried things surviving Got it; everyone's changes on everyone's card.

## Limits

The card reads a scheme's newest 500 deployments. Nothing from before it first ran is listed: those ships had no words. A build
handed over as a file doesn't say what is in it, so it counts for its minion and for every ship finished since the last file.

## Reverse it when

People press Got it without opening it, week after week: then the words are not worth a line over the box.
