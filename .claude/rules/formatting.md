---
paths:
  - "**/*.ts"
  - "**/*.js"
  - "**/*.mjs"
---

# Formatting

The standard is Biome with `biome.json`. Run `tools/fmt --own` (every file your branch changed, and untracked ones; or
`tools/fmt <files>`) before each commit, so your review and tests see what ships. `tools/land.sh` formats what you missed
in a commit of its own.
