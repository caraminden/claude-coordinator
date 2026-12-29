# 0074: Every ship says in plain words what changed for people

Status: accepted, 2026-12-29. Minion #3103, the first of two pieces; the card that shows the words is the second.

Cara, 2026-12-29: "I think we should have a system set up that writes little summaries of deployments and sends them to the
taskmaster chat whenever a ship goes live to help users keep track of what actually gets shipped and then potentially let
them proactively test things once they go live."

Cara's picks, 2026-12-29, on the choices page:

- "One pinned card"
- "What you can see first"
- "Tick it off or report it"
- "Only minions you own"
- "One line in your chat"

## Decision

- The minion that did the work writes the words, at hand-off (on the same page under "decided unless you object"; no
  objection). A model call per ship would be about 50 a day, from a model that never saw the work, and today's ship notes
  read as notes to reviewers.
- `hand_off_land`, `log_learned` and the `land` tool take them: a sentence, the page to open, up to two steps. Missing words
  never refuse a ship. It counts as behind the scenes, like "nothing", and the reply says so, a ship card's too. A second call
  without words, or with "nothing", keeps the sentence given before: it may only fix work that reached main already.
- Every finished ship leaves one row in `ship_words`, "nothing" included. The row is written at hand-off and finished when
  tools/land.sh's ship lands or GitHub says the pull request merged. A minion that only moved its branch has none. Nor has a
  tools/land.sh a turn runs by hand: the server never hears its end, and the last week's 485 ships had none.
- A merge into a build is a finished row too, with the build's branch in `into_build`: it is on main once the build ships.
- A finished row says the ship landed, not that it is live. The card works that out from the releases.
- Citadel's own failed deployments are rows in `deploy_failures`: when, which minions, whether the version before runs. The
  next restart that comes up marks them fixed. Going back on purpose (Roll back on the Releases page, `deploy.sh --to`) is no
  failure and leaves none. They are not in `releases`, whose newest row is read as what is running. An
  app's outcomes are in `contraption_deploys` already.
- Ships from before this have no row, on purpose.
