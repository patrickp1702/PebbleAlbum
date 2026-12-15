# SVG Studio

A standalone desktop tool (Electron + Vue 3 + Pinia + Tailwind, its own window and
build) for making vector art for PebbleAlbum: describe it in the chat, the AI
generates an image through the **same provider setup as AI Enhance**, the image is
vectorised into clean SVG (one `<path>` per shape), and the result opens in a full SVG
editor. Export `.svg` / PNG / JPEG, or **Add to Pebble** as a sticker, corner ornament
or photo frame. Kinds: symbol, corner, frame, sketch, icon; styles: gold foil, line
art, filled (solid), flat colours.

It does not open or modify album projects (`.pebble`) and runs with Pebble closed.

## Run

**From Pebble:** on the Welcome screen, under **Design tools**, click **SVG Studio**. It opens in its
own window (its own process). If its build is missing or older than its sources, Pebble builds it first
("Building SVG Studio…"); clicking again while it is open just focuses it (single-instance lock).
Works when Pebble runs from the project folder (dev / built `out`), not from a packaged install.

Standalone (no Pebble needed):

```bash
npm run svg-studio:dev      # dev server + window (hot reload for the renderer)
npm run svg-studio:build    # typecheck + build into tools/svg-studio/out
npm run svg-studio          # run the built app
```

## Tabs, chats and projects

- **Tabs** (header; ⌘N new, ⌘W close, ⌃Tab next): each tab is its own drawing **and its own AI chat**.
  Inside one tab every message continues the same AI chat (TabBridge `Gemini__image` gets the
  previous `chatId`, so "make the lines thinner" refines the last image); **New chat** in the chat
  header, or a new tab, starts a fresh one.
- **Session:** all open tabs (drawing, undo history — the last 40 steps —, view, reference layer,
  chat) are kept in `svg-studio/session.json` in the tool's userData and come back on the next start.
  Closing the window therefore never asks about unsaved changes.
- **Projects** (⌘S Save project, ⇧⌘S Save project as, ⌘O Open): a `.svgstudio` file holds the drawing,
  its chat and the chat's source images, to close and reopen any time (also on another machine).
  ⌘O opens `.svg` files too. Opening a project is treated as untrusted input: the drawing is
  sanitised, the chat reduced to plain fields, images re-encoded.

## Upload an image

**⌘U**, the upload button in the header or the chat, or **drop files anywhere on the window**:

- **PNG, JPEG, WebP, GIF, TIFF, AVIF** → a card in the tab's chat, exactly like an AI image:
  it is traced to SVG at once (the composer's kind + style chips set the defaults; tune with
  *Vectorise*), then *Open in editor* or *Add to Pebble*.
- **SVG / SVGZ** → used as is (sanitised): in an empty tab it becomes the drawing, otherwise it is
  added as one group (a tiny icon is scaled up to half the artboard).
- Files up to 50 MB; several dropped files are handled in order. (A pasted PNG stays an `<image>`.)

## Editing tips

- **Make part of a path its own element:** Node tool (A) → click the path, then drag a rectangle or a
  lasso (⌥-drag, or the lasso toggle) over the points, or click a piece of the drawing to select that
  whole shape → **⇧⌘E Separate**. A filled path is cut exactly along the dragged region; line art
  splits into the selected segments. The new element is selected, ready to move, delete, ⌘D
  duplicate or clone. **Break apart** (⇧⌘E with the Select tool) splits a path into all its shapes.
- **Paste an SVG** from anywhere (⌘V): it is sanitised, then becomes the drawing if the tab is empty,
  else one group fitted to the artboard (⇧⌘G ungroups).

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
| Tabs + session | `src/stores/tabs.ts`, `electron/session.ts` (also `.svgstudio` projects) |
| QA helpers | `test/launch-scratch.sh`, `test/cdp.mjs`; `STUDIO_QA_OPEN_FILE` / `STUDIO_QA_SAVE_DIR` answer the Open / Save-project dialogs in scripted tests |

Reused from Pebble by import: `mcp/enhance/providerConfig.mjs`, `providers.mjs`,
`mcpClient.mjs`, `mcpServers.mjs` (AI), `src/components/ui/icons.ts` (icon set), the
design tokens in `src/style.css`.
