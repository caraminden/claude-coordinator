# 0048: A scheme picks the tools its Windows CI jobs need, and machines install them by themselves

Status: accepted, 2026-12-01 (#2576, taking in #2529); built in src/ci-tools.ts (the pick list, placement), src/tool-install.ts
(`toInstall`, `ToolInstalls`), public/tool-install.mjs (the agent's `ToolInstall`) and tools/ci-runner/install-tools.ps1.

## Their words

- Cara, 2026-12-01, on #2556's card: "We should stop making machines without the capabilities they meed" and "All of them
  should work" (every machine she lends should run Delve's jobs, over unticking schemes per box).
- Cara, 2026-12-01, picking the handoff: "We also need to fix our machine setup so it gets everything it needs automatically,
  without shell commands".
- Cara, 2026-12-01, on #2576's card: where a scheme says what it needs, "Pick list on its CI page"; machines install their
  lent schemes' tools, "Yes, every machine, by itself"; GPU partitions for new test boxes, "No, a follow-up does that"; the one
  pasted connect line for a new PC, "Keep it".
- Cara, 2026-12-01, relayed by #2556: "Can we do that automatically? we really need to be able to do these setups more automated".

## Decision

A scheme ticks its Windows jobs' tools on its CI page (setting `ci-tools:<scheme>`; a Rust scheme needs MSVC without ticking it,
as placement already did since #2390). The pool starts a Windows job only on a machine whose runner agent reported every
ticked tool; with none, the job waits and says what's missing. Every minute Citadel asks each connected Windows runner agent
to install the tools its lent schemes need that it reported missing (the GPU aside: no installer gives one). The agent runs
the installers as SYSTEM (no consent step), checks each download's signature or SHA-256, writes `C:\citadel-pool\@tools.env`
(merged into every slot before the scheme's own `<repo>.env`), and reports how it went. A failure shows on the CI page with
its reason and is asked again an hour later; the MSVC button on a PC's CI card asks at once.
Not covered: GPU partitions for new test boxes (a follow-up); a test box's own setup script installs nothing more, since its
runner agent installs the tools once it connects.
