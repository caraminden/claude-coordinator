---
paths:
  - "public/**"
  - "docs/design-system/**"
  - "tools/ui-shot.ts"
  - "tools/dev-copy.ts"
---

# Checking a UI change

**Tap targets:** the ui-screenshots rubric fails anything you tap under `--citadel-control-h` on phones or 24 px on desktop (a text link in a sentence is exempt). Its `ui-measure` script (`citadel:self-review` section 3) flags each one as a `tap` finding before the critic does: #2460 spent two critic fix commits on it. A "clean" from it covers only what was on screen, so it can pass a loading screen or a closed panel: `--wait <selector>` runs before `--before`, so give it the page or the panel's opener, then open the panel in `--before` and `await` its contents there.

**Critic before the hand-off.** Any diff under `public/**`, however small or non-visual, needs a recorded ui-screenshots critic run; shoot after the page has settled (`citadel:self-review` section 3).

Moved from CLAUDE.md's "Check commands" (it points here). A UI change is also checked in a dev copy
or preview (scheme instructions, "UI checks"): shoot and drive its pages with
`node tools/ui-shot.ts <#route>...` (its header: widths, dark, steps, display-mode), under a second a shot
on the dev copy it starts and keeps, then `citadel-dev-copy stop`. It is also the page driver: a check like
"click this, did that appear" is one command, `--step 'fill .composer textarea | hi' --step 'click .send-group > button'
--step 'wait .msg.user | hi'`, and its `open()` gives a script a signed-in page.
Three things to use rather than work around: `--stub '/api/x={"a":1}'` answers a fetch from before the page's first script
(`--before` runs after the first read, too late for that); the step `open-drawer` pulls the minions list out at 390 px (a
phone's shot is the chat otherwise; `open-drawer left` is the overview, and at desktop widths it does nothing); and `eval`
exits 1 when a `?.` gives `undefined` (a missing selector), so return `null` when that is the answer; an action like `.click()` still prints `undefined`. An IIFE works in `eval`.
`ui-measure` re-reads a dev copy's `public/` itself, as ui-shot does. A scratch server takes its port from
`freePort()` (`src/ports.ts`), and a page that isn't Citadel's gets `test/browser.ts` (headless Chromium over a pipe,
no port, no dependency).

Every other dev server and browser debugging port follows the ports rule in `citadel:contraption-ui` ("Ports for dev
servers and browsers"), picking from 1024-32767; `freePort()` does it for a script.
- A page that feels slow or freezes: after `citadel-dev-copy start --data empty && citadel-dev-copy seed year` (`tools/dev-seeds-year.ts`), `node tools/page-holds.ts '#/p/1' [--throttle 4]` (or another route the seed prints) gives its longest hold, total held and what held it. Not a CI gate.
