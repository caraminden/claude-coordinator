# Third-party code

The kit's copied skills are listed in `kit/skills/THIRD_PARTY.md`.

## Copies

Same format as the kit's table, read by `citadel:upstream-check`.

| Upstream repo | Upstream path | Pinned commit | Path here | Licence | Copied | Checked |
|---------------|---------------|---------------|-----------|---------|--------|---------|
| [anthropics/claude-plugins-official](https://github.com/anthropics/claude-plugins-official) | `.claude-plugin/marketplace.json` (the LSP plugin entries) | `1aa4a4b` | `tools/plugins/lsp/` | Apache-2.0 | adapted: TS 7's own server (`tsc --lsp --stdio`) run through `mise x`, not the marketplace's typescript-language-server | `d9e78ca` 2026-12-01 |
| anthropics/claude-plugins-official | `.claude-plugin/marketplace.json` (the `chrome-devtools-mcp` entry) | `1aa4a4b` | `tools/plugins/devtools/` | Apache-2.0 | adapted: re-pinned and run through `mise x` on the Playwright chrome-headless-shell (`launch.sh`) | `d9e78ca` 2026-12-01 |
