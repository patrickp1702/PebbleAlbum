# PebbleAlbum MCP Server

`pebble-mcp-server.mjs` is a standalone [Model Context Protocol](https://modelcontextprotocol.io)
server that lets an external AI agent design PebbleAlbum projects. It speaks
MCP over **stdio** (newline-delimited JSON-RPC 2.0) and depends only on Node
built-ins + `sharp` (already in the app's `node_modules`); the AI Enhance tools
also use `@vladmandic/face-api` (+ `@tensorflow/tfjs`), loaded lazily on first use.

It operates directly on the `.pebble` JSON files in `~/Documents/Pebble` — the
exact files the desktop app reads/writes — so anything the agent builds shows up
in the app when the project is reloaded.

## How a user connects it

In the app: **open a project → top bar → 🤖 Connect AI**. That panel gives you:

1. **MCP config JSON** to paste into your agent (Claude, etc.):
   ```json
   {
     "mcpServers": {
       "pebble-album": {
         "command": "node",
         "args": ["/abs/path/to/mcp/pebble-mcp-server.mjs"],
         "env": { "PEBBLE_HOME": "…/Documents/Pebble", "PEBBLE_APP_ROOT": "…" }
       }
     }
   }
   ```
   (Requires Node.js installed.)
2. A **starter prompt** that tells the agent to read the skills and design the
   open project.

## Tools (65)

- **Discovery:** `pebble_guide`, `list_skills`, `read_skill`, `list_projects`,
  `get_project`, `get_page`, `list_images`, `list_catalog`.
- **Vision (low-cost JPEGs):** `render_page`, `render_album`, `view_image` — previews mirror the app (masks, borders,
  frames, shadows, patterns, backgrounds, styled text); `render-fidelity.mjs` holds the shared SVG geometry and sets
  `FONTCONFIG_FILE` to `assets/fonts/fonts.conf` (when present) before `sharp` loads so previews use the bundled fonts.
- **Pages:** `add_page`, `delete_page`, `duplicate_page`, `move_page`, `update_page`, `clear_page`.
- **Images:** `place_image` (`free:true` = "Add photo" overlay), `place_images` (batch free placement), `update_image` (geometry + filter presets w/ strength +
  adjust sliders: exposure/brightness/contrast/highlights/shadows/whites/blacks/
  vibrance/clarity/saturation/
  temperature/tint/hue/sharpness/blur/grain/vignette), `set_image_mask` (shape
  crop), `set_image_border`, `set_image_shadow`, `remove_image`, `swap_images`, `erase_image_region` / `clear_image_erase`
  (non-destructive eraser; masks go to `<sourceFolder>/.pebble_masks/`),
  `mask_image_filter_region` / `clear_image_filter_mask` (Filter brush: remove/restore
  the photo's filter on part of it; `<imageId>_fx_<ts>.png` masks).
- **Decorations:** `add_pattern`, `add_sticker`, `update_decoration`, `remove_decoration`.
- **Text/proverbs:** `add_text`, `add_proverb`, `update_text`, `remove_text`.
- **Album:** `set_theme`, `update_album`.
- **AI Enhance in one step:** `enhance_photo` (photo + prompt → picture with the
  original faces put back, saved as a candidate) and `enhance_decide` (accept / reject /
  original) — `enhance/enhancePhoto.mjs`. A candidate never shows in the album until it
  is accepted there (sidecar `review` / `states`, per album — see `enhance/aiFiles.mjs`).
  Tests: `node mcp/enhance/aiFiles.test.mjs` (fast) and `node mcp/enhance/enhancePhoto.test.mjs <album-with-a-group-photo.pebble>`.
- **AI Enhance queue loop (studio's external agent):** `enhance_provider_status`,
  `enhance_get_queue`, `enhance_set_settings`, `enhance_set_queue`,
  `enhance_set_status`, `enhance_generate`, `enhance_compare_faces`,
  `enhance_composite`, `enhance_view` — code in `enhance/` (see "AI Enhance" below).
- …plus culling, collage, cutout (`remove_background`) and utility tools — call
  `tools/list` for the full set of 65.

Every edit tool loads the `.pebble`, mutates it, and saves immediately (+ `.bak`).
Render tools return small JPEGs (default ≤640px, q62 — a page is ~5–80 KB) so the
model can *see* its work without large token cost.

## Skills

`skills/*.md` teach the agent the app's purpose, workflow, design style, the
filename-label system, and the catalogs. `pebble-root.md` is the **root skill**:
`pebble_guide` returns it, and it says which skill to read for which request. Each
document starts with a `> Use when: …` line, which `list_skills` shows. `read_skill
{name, section?}` serves long documents by section.

## AI Enhance

`enhance/tools.mjs` (registered via `registerEnhanceTools`) + `enhance/face.mjs`
(@vladmandic/face-api, CPU, weights from the package — no network),
`enhance/composite.mjs` (5-point similarity alignment, feathered landmark mask,
Lab tone transfer) and `enhance/providers.mjs` (OpenAI images/edits, Gemini
generateContent, OpenAI-compatible, offline `mock`).

- **Provider config:** `<PEBBLE_HOME>/ai-provider.json` (mode 0600), written by the
  app's Enhance studio via `enhance/providerConfig.mjs`. The API key lives ONLY
  there: it is never put in the MCP config JSON, never written to a `.pebble`, and
  never returned or logged by a tool (`enhance_provider_status` shows a key hint).
- **Writes:** only `<sourceFolder>/ai-generated/<stem>__aiNN.png` and
  `<sourceFolder>/ai-edited/<stem>__editNN.jpg`. Both are versions of their photo,
  never album photos of their own.
- **Offline test:** `node mcp/enhance/smoke.mjs <photo-with-a-face.jpg> [--keep]`
  drives the whole loop over stdio with the `mock` provider in a temp folder.

## Env vars

| Var | Purpose | Default |
|---|---|---|
| `PEBBLE_HOME` | Projects folder | `~/Documents/Pebble` |
| `PEBBLE_APP_ROOT` | App root (finds `src/config`, `assets`) | parent of `mcp/` |
| `PEBBLE_CONFIG_DIR` | Override config dir (packaged builds) | `<root>/src/config` |
| `PEBBLE_ASSETS_DIR` | Override assets dir (packaged builds) | `<root>/assets` |
| `PEBBLE_SKILLS_DIR` | Override skills dir | `mcp/skills` |

## Run manually (debug)

```bash
PEBBLE_HOME=~/Documents/Pebble node mcp/pebble-mcp-server.mjs
# then send newline-delimited JSON-RPC on stdin, e.g.:
# {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{}}}
# {"jsonrpc":"2.0","id":2,"method":"tools/list"}
```
Logs go to **stderr**; stdout is reserved for protocol messages.
