# SVG Studio

A standalone desktop tool (Electron + Vue 3 + Pinia + Tailwind, its own window and
build) for making vector art for PebbleAlbum: describe it in the chat, the AI
generates an image through the **same provider setup as AI Enhance**, the image is
vectorised into clean SVG, and the result opens in a full SVG editor. Save it as
`.svg` / export PNG or JPEG, or **Add to Pebble** as a sticker, corner ornament or
photo frame.

It does not open or modify album projects (`.pebble`) and runs with Pebble closed.

## Run

```bash
npm run svg-studio:dev      # dev server + window (hot reload for the renderer)
npm run svg-studio:build    # typecheck + build into tools/svg-studio/out
npm run svg-studio          # run the built app
```

## Where things go

| What | Where |
| --- | --- |
| AI provider settings (read-only) | `$PEBBLE_HOME/ai-provider.json` (default `~/Documents/Pebble`), written by Pebble's AI Enhance |
| Generated PNGs, the tool's symbol library | the tool's userData folder (`svg-studio/work`, `svg-studio/library`) |
| Add to Pebble → sticker | `~/PebbleAlbum/stickers/<name>.png` (the album's "My Stickers"; SVG source in `stickers/.svg-src/`) |
| Add to Pebble → corner | `~/PebbleAlbum/corners/<name>.svg` (+ `<name>.json`) → album pattern `user_corner_<name>` |
| Add to Pebble → frame | `~/PebbleAlbum/frames/<name>.svg` (+ `<name>.json`) → album pattern `user_frame_<name>` |

`PEBBLE_LIBRARY_DIR` overrides `~/PebbleAlbum` (tests). Electron's `app.getPath('home')`
ignores `$HOME` on macOS, so tests must set `PEBBLE_LIBRARY_DIR`, never rely on `HOME`.

Sidecar `<name>.json` (corners/frames): `{ "label": "Rose corner", "goldArt": true }` —
`goldArt` = drawn in Pebble's gold family (`src/config/artColors.json` `goldFamily`), so the
album may recolour it to the theme's art colour. Corners are authored for the
**top-left** corner (the album rotates them for the other corners); frames are drawn
for the whole page with a transparent centre.

## Code map

| Area | Files |
| --- | --- |
| IPC contract (types + channels) | `shared/ipc.ts` |
| Main process | `electron/main.ts`, `electron/ipc.ts`, `electron/menu.ts`, `electron/vectorize/*` |
| Document model, selection, undo | `src/stores/doc.ts` (read its header before mutating the document) |
| Editor (canvas, tools, toolbars, rulers, Elements/Animations, XML) | `src/editor/*` |
| Inspector panels (Fill, Stroke, …) | `src/panels/*` |
| AI chat, trace preview, files, Add to Pebble | `src/ai/*` |
| QA helpers | `test/launch-scratch.sh`, `test/cdp.mjs` |

Reused from Pebble by import: `mcp/enhance/providerConfig.mjs`, `providers.mjs`,
`mcpClient.mjs`, `mcpServers.mjs` (AI), `src/components/ui/icons.ts` (icon set), the
design tokens in `src/style.css`.
