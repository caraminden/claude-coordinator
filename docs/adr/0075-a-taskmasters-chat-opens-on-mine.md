# 0075: A Taskmaster's chat opens on Mine, and loads only its recent part

Status: accepted, 2026-12-29. Minion #3108. Changes #920's remembered pick.

Cara's chat froze her tab for a minute. Everyone's newest page reached back to the oldest waiting card of any session: a card
from Dec 21 in a quiet one brought 11,170 events (8.6 MB) where a page is about 200.

- Cara, 2026-12-29: "We probably dont even need to load "Everyone" until you click on it". Your Taskmaster's chat opens on
  Mine every time; the pick is no longer kept on the device. A link or a Needs-you row for something only Everyone shows opens it there.
- Cara, 2026-12-29: "but when you do we should only load the relevant part of the chat". Everyone opens on its recent page, whatever
  cards wait in it. Mine still reaches back to a waiting card (#329) while the whole page stays within 1,000 events.

## Numbers

The same chat on a copy, processor slowed 4x: 10.6 s of held tab before, no hold over 0.2 s after a click on Everyone.

A link, a Needs-you row or a Find hit older than what's loaded brings the part around it, about 200 events, in every
chat (`around=`, `aroundPage` in `src/history.ts`). The newest messages stay loaded under it, with a "Load newer" row where
the ones between are left out (`public/history-gap.js`). What settled the part's cards since comes along, so an old card
that was answered never looks open. Find no longer loads back to its oldest hit: it counts the rest (`3/3+`) and loads a
part as you step to it.

## Reverse it when

People ask for Everyone to stay picked. The page's limit stays either way.
