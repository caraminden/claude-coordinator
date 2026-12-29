# 0076: A settings card saves through the setting's own page route

Status: accepted, 2026-12-29 (#3111).

Cara, 2026-12-29: "we should have a more generic system for minions/taskmasters to be able to ask for settings type changes right?" and, of the card, "a button to just do it".

One tool, `propose_setting`, asks for any setting in `src/settings-registry.ts`. Approve calls the route the setting's page calls, as the person who pressed it, so the card can't widen who may change what or skip a check the page makes. A value that changed while the card waited is never overwritten: the card shows the newer one and asks again.

Cara's picks, 2026-12-29, from two takes each:

- "The setting itself, on the card", preset to the value asked for, with "Color the Medium and High in the Now/Asked for section to make it more visible what is changing".
- "A button, with a plain warning" for a setting that loosens a safety check.

Passwords, keys, logins, who can get in and deleting things have no button: the card links to the spot and says why. A new scheme setting, Citadel-wide switch or settings route fails `test/settings-registry.test.ts` until it is declared, or left out with a reason.

`propose_machine_lend` keeps its own card: a machine's lending is a set of limits, not one value.
