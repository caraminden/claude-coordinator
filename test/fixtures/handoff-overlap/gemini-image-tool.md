# Handoff: a generate_image_gemini tool, beside generate_image_codex

Checked on main dabb4f18b (2026-12-01), with #2583's branch (Gemini minion turns) not yet shipped.

## Goal
Minions and app turns can make PNGs on the person's own Gemini plan (agy in their container), the way `generate_image_codex` does on ChatGPT.

## Their words
- Cara, 2026-12-01, on #2583's second card, asked whether Gemini should get an image tool too, since Codex makes images for minions: "Yes, include it". Then "Split after the core": this is the image piece of that split.

## Done when
- First, check that agy can make an image headless on a plan login: a tool, a model or a command, run in Cara's container once she is signed in after #2583 ships. If it can't, stop and say so on a card with what you found. Don't build around it.
- If it can: `generate_image_gemini` (new: built here, beside `rg -n "name: 'generate_image_codex'" src/mcp-media.ts`) is offered to a turn whose person is signed in to Gemini, next to `generate_image_codex`. It writes the PNG and its `.json` note to the media folder, the same way.
- It refuses with a code (`gemini_not_ready`, `gemini_over_pace`: new, built here, after `rg -n codex_over_pace src/contraption-media.ts`) when the person has no Gemini login or is near a quota. The image routing line (`IMAGE_ROUTING` in `src/mcp-media.ts`) says when to use which tool.
- Tests with a fake agy.

## Already shipped on this
- Codex's tool: `src/contraption-media.ts` (`CODEX_TOOL`, `codexImage`, `mediaTools`), `src/mcp-media.ts` (the tool definition and `IMAGE_ROUTING`), and its `case 'generate_image_codex'` in `src/mcp.ts:210`.
- #2583 adds agy to every person's container and `src/gemini-link.ts`. Start this only once #2583 is live.
- Nothing else found on main dabb4f18b.

## Leave alone
- `generate_image_codex` and `generate_image` (Recraft): same behaviour.
- Run `who-touches src/contraption-media.ts src/mcp-media.ts src/mcp.ts` first.

## Ruled out or tried
- Plan login only (Cara, 2026-12-01).
- The probe never tried images: agy's stream-json input is text only (`reports/agy-probe-findings.md`). I don't know whether agy's headless mode can return an image file. That's why Done when starts with a check.

## Read first
- `src/contraption-media.ts` (`codexImage`): the shape to mirror.
- `src/mcp-media.ts`: the tool text and routing.
- `reports/agy-probe-findings.md` in the shared folder.

## Model
Opus 5.5 medium. The shape is known, but whether agy can do it at all is not.
Expected cost: ~$12
Ships to main. It needs #2583 live and Cara signed in to Gemini.
