# Cards say why an option isn't recommended

Status: accepted, 2026-12-22 (#2879).

Cara, 2026-12-22: "When a card has options that a minion does not recommend, it should include an explaination of why it is not recommended".

Each option of an `ask_question` card that isn't recommended carries `why_not`, a real reason of at most 200 characters, shown on it apart from its description. The server refuses a card without them and names the options (`src/why-not.ts`); no prompt text carries the rule, since a prompt rule alone gets forgotten and costs tokens every turn. A choices page follows it too: `why_not` on a mock kit board, `data-why-not` on an option card.

- One exemption, the builder's pick and open to change (as is the 200): a by-hand step, when the question's options are only "Doing it now", "Later" and "Can't", word for word. Those answer where a person is, they aren't rejected alternatives.
- Cards the server writes give a reason wherever they recommend something. The ones that recommend nothing (budget, big start, machine needs) have no reason to give.
- Cards posted before this keep drawing and can still be answered; nothing was migrated.
- A cloud session's card that lacks a real reason is posted with "The cloud session didn't say why.", since it can't be asked again.
