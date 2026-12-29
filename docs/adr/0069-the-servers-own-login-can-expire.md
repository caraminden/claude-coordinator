# 0069: The server's own Claude login can be marked expired

Status: accepted, 2026-12-28. Minion #3020.

On 2026-12-28 the login on perigee itself (account 1) expired, and turns were tried on it again and again while the same
person's other accounts worked (#3010). Cara picked "Fix it" and added: "And we should surface the login expiry better".

## Decision

- Account 1 is marked expired like any other account, and turns move on to another account of the same person. #1379 and
  #2490 left it out because Citadel can't sign it in from the page, so nothing would have cleared the mark.
- The server clears it. Once a minute, for a marked account of the server login, it looks at the age of the sign-in file
  (never what is in it); if that is newer than the failed turn, it asks `claude auth status`.
- The person gets one card in Needs you per expiry, which also pings their devices, naming the account, the computer and
  how to sign in. It settles by itself once they have.
- `claude auth status` says when a sign-in runs out (`loginExpiresAt`), so the same card comes three days ahead. Three days
  is the minion's pick.
- With every account expired, turns still go to account 1 and fail at once with the way to sign in. Holding them would also
  hold Codex turns and connected computers, which don't need that login.
- The mark is about this server only. A connected computer has a sign-in of its own for account 1 (#3022).
- Amended 2026-12-29 (#3073): that holds for every account and everyone, not only the server login's account 1. Someone
  whose sign-ins in their container all expired has their messages taken, and their turns run, on a computer of theirs that
  is signed in, and never on the dead sign-in here; with no such computer the message is refused with the words to link
  again, as before. One only at its usage limit counts as able: the message waits in the line until the limit lifts. A
  Taskmaster's turns run only here, so its messages are refused as before. A turn that loses its last sign-in here moves
  to such a computer. Unlinking an account also takes down its expiry card and mark for each of the person's computers.
