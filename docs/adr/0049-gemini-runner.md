# 0049: Gemini (Antigravity CLI) as a third runner, on each person's own Google login

Status: being designed, 2026-12-01 (#2583).

## Their words

- Josh, 2026-11-05: "I think Codex/gemini as a second runner could be a good idea". Gemini was dropped then because
  Antigravity's terms forbade third-party use.
- Cara, 2026-12-01: "I thought you told me we couldnt support gemini? https://antigravity.google/docs/cli/headless/",
  then "Build it now" on the Taskmaster's card.
- Cara, 2026-12-01, on #2583's card:
  - Models: "Neon, Carbon, Hydrogen". Opus and Fable map to Gemini 4 Neon, Sonnet to Carbon, Haiku to Hydrogen, and
    effort becomes Gemini's thinking level (the `-low/-medium/-high/-xhigh` model suffix).
  - Logins: "Plan login only". No Gemini API key.
  - When: "A switch, like Codex", adding "We should also use if for automatic code review like codex".
  - Where: "Everywhere Codex runs".
- Cara, 2026-12-01, on #2583's second card:
  - Both switches on: "One at a time". Turning on Gemini turns Codex off, and the other way round.
  - Second-opinion reviews when someone has both: "Both".
  - An image tool like Codex's: "Yes, include it".
  - The build: "Split after the core". #2583 ships sign-in, the switch, minion and Taskmaster turns and the usage bar.
    Follow-up minions start from its handoffs for app (contraption) turns, the second-opinion review, and the image tool.
    App turns shipped in #2588, mirroring Codex's: only the app's own tools (the hook's contraption mode), blind turns on Claude.

## Why it is allowed now

Antigravity's terms (§6, read 2026-12-01) permit "using the Antigravity CLI in headless mode" and "calling it as a tool or
subagent from another harness". They forbid using its "credentials (such as OAuth tokens)" outside "the official
Antigravity runtime" and "sharing, pooling, or reselling individual entitlements across multiple users". So, as with
Codex: each person signs in themselves, in their own container. Citadel always runs the real `agy` binary, never reads
the token, and never runs one person's turn on another person's login.

## What the probe settled

`agy` 1.5.21 was tested against a fake Gemini endpoint. Findings are in
`shared/4939/agy-probe-findings.md`:

- `PreToolUse` hooks deny even with `--dangerously-skip-permissions`, fail closed (except a silent exit 0), and cover
  subagents.
- HTTP MCP servers work, and their calls pass through the hook.
- `--conversation <id>` resumes.
- Stream-json goes in and out.
- A per-turn `HOME` carries each turn's own hooks and MCP config.
