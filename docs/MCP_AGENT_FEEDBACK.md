# PebbleAlbum MCP — Agent Feedback (from designing "liana joe holy communion")

Written by the design agent while building a 66-page First Holy Communion album through the
`pebble-album` MCP server (30 Nov – 1 Dec 2026). Each item is **problem → why it matters → concrete
change**, so another agent can implement it directly.

Severity: **P0** blocks quality or costs many calls · **P1** notable friction · **P2** polish.
Status: **[FIXED]** = implemented during this job (verify in code) · **[OPEN]** = still to do.

---

## A. Tool surface — missing, too narrow, too wide

| # | Sev | Status | Problem | Change |
|---|-----|--------|---------|--------|
| A1 | P0 | FIXED | No way to empty a page. `fill_page`/`update_page{layoutId}` only *park* photos; `remove_image` on a slotted photo only hides it. Redesigning an existing album left ~200 hidden ghosts, so 64 pages had to be deleted one call at a time. | `clear_page {page, images, text, decorations}` and `remove_image {hard:true}` added. **OPEN:** let `delete_page` take `pages:[…]` or a range. |
| A2 | P0 | FIXED | No batch free placement; `update_images` items couldn't `detach`. A no-crop magazine page needed N×`place_image` + N×`update_image`. | `place_images {page, items:[{filename,x,y,width,mask?,border?,shadow?,filter?}]}` returns ids; `update_images` items accept `detach`, `border`, `shadow`. |
| A3 | P1 | FIXED | Builders returned no ids (`fill_page`, `add_pattern`, `add_sticker`) → a 2–4 KB `get_page` before every follow-up. | All now return ids. |
| A4 | P1 | FIXED | `add_pattern` had no options (opacity, colour, scale, which corners). | `add_pattern {opacity,color,scale,positions}` + `update_decoration`. |
| A5 | P1 | OPEN | No justified/gallery layout helper. Consistent gallery margins (300 px) and gutters (60 px) with zero cropping required computing every rectangle outside the tool. This was the single biggest time sink. | `layout_photos {page, filenames[], mode:"rows"\|"columns"\|"hero+stack"\|"auto", margin, gutter, box?, borderInset?}` → exact-aspect justified placement, no crop/stretch. Album-level `margin`/`gutter` honoured by stock layouts too. |
| A6 | P1 | FIXED | Text had only `bold`; no light weights; every block got a fixed `height:288`. | `fontWeight` 100–900, `textTransform`, computed height. |
| A7 | P1 | OPEN | **Stale tool list:** new tools only appear to a client after a full restart of the host (Claude); a session started earlier sees the old 62 tools even though the server has 65. | Emit `notifications/tools/list_changed` after start, and document "reconnect the server" in `pebble_guide`. |
| A8 | P1 | OPEN | `update_page {backgroundPattern:null}` is rejected (`Unknown backgroundPattern "null"`); only `""` clears it. Same risk for other nullable args when a client serialises `null` as a string. | Accept JSON `null`, the string `"null"`, and `""` as "clear" for every nullable arg (`backgroundPattern`, `backgroundGradient`, `border`, `shadow`, `mask`). |
| A9 | P2 | OPEN | `get_page` omits `maskId` (and pattern `params`) for images, so the agent can't confirm a mask was applied. | Include `mask`, and full decoration `params`, in `get_page`. |
| A10 | P2 | OPEN | Corner patterns accept only their catalog `positions` (e.g. `eucalyptus_corner` = top-left + bottom-right), so facing pages can't be mirrored. | Allow any of the four corners for corner overlays (rotate/mirror the art). |
| A11 | P2 | OPEN | Overlap: `add_proverb` ≈ `add_text{type:"proverb"}`; `set_image_border`/`shadow`/`mask` ≈ fields of `update_image`; `clear_proverb` is legacy. | Keep, but mark legacy in descriptions; let `update_image` take `border`/`shadow`/`mask`. |
| A12 | P2 | OPEN | `update_images` silently skips unknown ids (only the count reveals it). | List skipped ids in the result. |

| A13 | P1 | OPEN | **No AI asset generation inside Pebble.** Sketches and frames had to be generated outside the server (Gemini via the TabBridge MCP), then traced to vectors with a scratch potrace script and copied into `assets/` by hand. | Add `generate_art {prompt, kind:"sticker"\|"corner"\|"frame", id}` that calls the configured image provider, auto-cleans the background, **vectorises line art to SVG** (potrace: threshold, turdSize, gold gradient fill) and registers it in the catalog. Keep PNG as the fallback for painterly art. |
| A14 | P2 | OPEN | Asset-format guidance is missing from the skills. | Document it: **SVG** for stickers/frames/corners (sharp at any print size, tiny, recolourable); **PNG** only for raster art, sized ≥ the printed pixel size (a 12" frame needs 3600 px at 300 DPI); **JPEG** only for photos. |

| A15 | P1 | OPEN | **No `clone_project` tool.** Cloning the album for a "pro edit" variant meant copying the `.pebble` by hand and renaming `meta.name`. | `clone_project {project, newName}` (copy + new name, keep sourceFolder, reset recents). |
| A16 | P1 | OPEN | **No photo analysis / auto-grade helper.** Grading 201 photos needed a scratch script (sharp stats: luminance percentiles, clipped-white %, neutral-midtone R/B cast) → rule-based slider values. | `analyze_images {project, page?}` returning p1/p50/p99, clip %, cast, saturation per photo, and `suggest_grade` that proposes restrained exposure/highlights/shadows/whites/blacks/temperature/vibrance/clarity values the agent can review before applying. |
| A17 | P2 | FIXED | Adjust panel lacked pro controls. | Added **Vibrance**, **Clarity**, **Whites**, **Blacks** (app WebGL + Canvas2D, MCP preview). Note: Highlights/Shadows are still simple global ops (linear compress / gamma) — consider true masked tone-range curves. |
| A18 | P2 | FIXED | Free photos (place_images) had no frame → no Cover zoom / pan-inside-frame. | `framed:true` on place_images, `frame_free_images`, `update_images {frame:true}`. |

| A19 | P1 | FIXED | No way to add a photo that was dropped into the source folder after the album was created (only remove_background registered new files). | `import_images {filenames?}` registers new photos (true EXIF-oriented size) without touching existing ones. |

## B. Bugs & behavioural surprises

| # | Sev | Status | Problem | Change |
|---|-----|--------|---------|--------|
| B1 | P0 | FIXED | **Albums would not open from the home screen during agent edits.** Both the MCP server and the app wrote the `.pebble` with plain `writeFile` (truncate + write ~1 MB) on every edit; the app's `loadProject` read a half-written file → `JSON.parse` error → "Could not open project". | Atomic temp-file + `rename` in `mcp/pebble-mcp-server.mjs` `saveProject` and `electron/ipc/project.ipc.ts`; `loadProject` retries 5× with back-off, then falls back to `.bak`. |
| B2 | P0 | FIXED | **Fonts were never loaded.** `fonts.json` listed 31 Google families but there was no `@font-face`, `assets/fonts/` was empty, CSP `font-src 'self' data:` — every font fell back to a system font in editor, preview and export. | 46 families bundled (OFL), `src/assets/fonts.css`, `ensureFontsLoaded()` before render/export, weight picker. |
| B3 | P0 | FIXED | Editor crashed on open: `AppDropdown.vue` had `defineEmits` moved into a plain `<script>` block (regression from the font work). | Moved back into `<script setup>`. Add a renderer smoke test that mounts the editor. |
| B4 | P1 | OPEN | **Parallel writes lose edits** — every tool is load→mutate→save with no lock (seen twice during this job). | Per-project async mutex inside the server (queue `edit()` by file path). |
| B5 | **P0** | OPEN | The app silently keeps a stale in-memory copy while the MCP edits the file; any app edit then autosaves over the agent's work. **Seen for real:** during the white-and-gold pass, edits made in the open app (13 extra patterns, page 45's photos deleted) were merged into the file mid-build and had to be found by a scan and reverted. | Watch the `.pebble` (`fs.watch` / mtime) and offer "Reload — this album was changed by the AI agent"; optionally an "AI is editing — read-only" lock while an MCP session is active, and a per-page `updatedBy`/revision so conflicts are detectable. |
| B6 | P1 | FIXED (doc) | Gradient angle undocumented (0 = left→right, 90 = top→bottom). | Documented in `update_page`. |
| B7 | P2 | OPEN | New images get `effects.sharpness: 0` from `defaultEffects()`; docs say 1 = neutral. Harmless (no sharpen) but inconsistent. | Default to 1. |
| B8 | P2 | OPEN | `fit:"auto"` becomes *contain* when aspects differ a lot → letterboxed photos in cover layouts. | Default slot photos to `cover` + focus. |
| B10 | P2 | OPEN | A photo copied out of WhatsApp carried a macOS privacy lock; reading it fails with EPERM, which sharp reports as the misleading "Input file contains unsupported image format". | Catch EPERM/EACCES before sharp and say "macOS blocked access to this file — re-save or copy it (e.g. `cat f > copy.jpg`)". |
| B9 | P2 | OPEN | `✝` (U+271D) is missing from most bundled fonts (tofu in previews). | Use the new `cross_fine` sticker; or add a symbol font fallback to the bundle. |

## C. Catalog / content gaps

| # | Sev | Status | Problem | Change |
|---|-----|--------|---------|--------|
| C1 | P0 | FIXED | No religious or refined stickers (only kids-party clip-art). | 20 gold-foil / watercolour SVGs: cross_fine, cross_floral, dove_line, chalice_host, ihs_monogram, laurel_wreath, lily_stem, olive_branch, wheat_grapes, rosary_drop, candle_taper, pearl_strand, bow_satin, eucalyptus_sprig, babys_breath_sprig, gold_leaf_sprig, flourish_divider, hairline_divider_dot, arch_frame_line, sparkle_gold. |
| C2 | P1 | FIXED | Overlays were blunt single-colour blobs. | gold_hairline_frame, eucalyptus_corner, gold_leaf_corner, baroque_corner, greenery_border, arch_window_bg, linen_wash (+ `tint:false`, `fit`, `color` flags). |
| C3 | P1 | FIXED | No modern photo frames. | gold_foil, offset_hairline (floating gallery frame), double_hairline, laurel, pearl, filigree — trace arch/circle masks. |
| C4 | P1 | OPEN | No **chapter-opener** or **gallery** layouts (photo + text zone; real margins). Every opener had to be free-placed by hand. | Add opener layouts (landscape photo 60 % + centred text block; arch hero left + text right; full-bleed + caption band). |
| C5 | P1 | OPEN | No sacrament theme. | `holy_communion` theme: ivory/champagne/royal-navy, gold accent #B08D57, Cormorant Garamond + Tenor Sans + Pinyon Script, default page frame. |
| C6 | P2 | OPEN | `baroque_corner` still reads thin; `lily_stem` a little stiff (per the art agent). | Refine art. |

## D. Preview / verification

| # | Sev | Status | Problem | Change |
|---|-----|--------|---------|--------|
| D1 | P0 | FIXED | `render_page`/`render_album` ignored masks, borders, frames, shadows, patterns, plates, letter-spacing and real fonts. | `mcp/render-fidelity.mjs`: all of these, fontkit text outlines from bundled TTFs, app's own `borderFrames.ts` art. |
| D2 | P1 | OPEN | No way for the agent to see the **real app** render. I had to relaunch Electron with `--remoteDebuggingPort` and drive it over CDP. | MCP `render_page_app` that asks the running app (localhost IPC) for a true export JPEG of a page; plus `open_in_app {page}`. |
| D3 | P2 | OPEN | Hairline frames vanish at the default preview width (1000 px). | Draw strokes ≥1 px at preview scale. |

## E. What was built during this job (on `feature/ai-enhance-identity`)

- **Fonts:** `assets/fonts/**` (woff2 + TTF + `fonts.conf`), `src/assets/fonts.css`, `src/engine/fontLoader.ts`, `fonts.json` (+15 trendy families: Instrument Serif, Italiana, Pinyon Script, Parisienne, Tenor Sans, Jost, Gilda Display, Bellefair, Fraunces, DM Serif Display, Marcellus, Cormorant, Gloock, Mrs Saint Delafield, Italianno), weight dropdown, `THIRD_PARTY_NOTICES.md`.
- **Decor:** 20 stickers, 7 overlays, 6 border frames, per-decoration `params` (opacity/color/scale/positions), `double` border, `textTransform`, shadow opacity (`pageRenderer.ts`, `decoEngine.ts`, `overlays.ts`, `borderFrames.ts`, `AlbumCanvas.vue` outset-frame drag fix).
- **MCP:** `place_images`, `clear_page`, `update_decoration`; batch `update_images` detach/border/shadow; ids returned; `add_text` weight/transform/height; high-fidelity previews; EXIF-orientation-correct dimensions; atomic saves.
- **App:** atomic project saves + resilient `loadProject` (B1); `AppDropdown.vue` fix (B3).
- **Raster support:** built-in PNG stickers (`assets/sticker/*.png`) and a new `image_overlay` pattern type (`assets/overlays/*.png`: full_frame / corners / bands) in the app, picker and MCP previews.
- **AI-generated art (Gemini via TabBridge → potrace → gold SVG):** stickers `sketch_church`, `sketch_bouquet`, `sketch_communion_cake`, `sketch_praying_hands`, `sketch_sisters`, `sketch_floral_arch`, `sketch_rose_corner`; overlays `ai_gold_filigree_frame` (full frame) and `ai_rose_corner` (corners) in `patterns.json`.
- **Made app-wide defaults (not album-specific):** the sticker picker is grouped (Elegant line art · Hand-drawn sketches · Faith & ceremony · Celebration · Everyday · Numbers, `STICKER_GROUPS` in `src/config/stickers.ts`) with generic labels (e.g. `sketch_communion_cake` → "Tiered Cake (sketch)"; ids unchanged). Frames & corners are grouped via an optional `group` field in `patterns.json` ("Elegant gold & greenery" first). Decorative photo frames are grouped Elegant / Classic (`BORDER_FRAME_GROUPS`). New built-in **White & Gold** theme (`white_gold`) uses `gold_hairline_frame` + `gold_leaf_corner` by default. The MCP's `list_catalog` does not expose these groups yet (catalogs are flat id lists).
- **Audit:** an independent audit agent reviewed all of the above (typecheck, build, CSP, SVG safety, regressions); its findings were fixed.

## F. Suggested next steps for a maintainer agent (priority order)
1. B4 server-side write mutex · B5 app reload-on-external-change.
2. A5 `layout_photos` justified layout helper + C4 opener layouts.
3. D2 render/open in the real app from MCP.
4. A7 tools/list_changed · A8 null handling · A9 mask in `get_page`.
5. C5 `holy_communion` theme; add a renderer smoke test (would have caught B3).

## G. Remaining work — consolidated list (4 Dec 2026)

Everything still **OPEN** after the live QA pass (which fixed: multi-select resize, crop-mode ghost handles for zoomed photos, inline text edits not saving, undo after swap, delete-last-page, reorder jumping pages, duplicate-page ids).

**App: editor**
1. Undo/redo for right-panel edits: sliders, borders, masks, shadows, text style, theme. Today only canvas moves and resizes are undoable.
2. Delete page needs a confirmation and an undo.
3. Outside crop mode, a cell that hangs off the page still has unreachable handles. Also round the X/Y/W/H fields after a crop-mode zoom.
4. B5: reload prompt when the open album changes on disk (an AI agent is editing), or an "AI editing" read-only lock. Prevents stale autosaves.
5. Built-in non-grid layouts: staggered, cascade/overlap, chapter openers (C4), and justified gallery (A5).
6. Copy a page's layout to another album: geometry only, keep each photo's grade.

**App: photo editing**

7. Local adjustments: a face/skin brush, highlight recovery, a white-balance eyedropper, and a stronger temperature range. Today's slider gives only red ×1.10 / blue ×0.85, which can't fix stage-blue lighting.
8. True tone-range Highlights/Shadows curves (today: a global gain/gamma).

**App: design catalog**

9. Mirror corner overlays to any corner (A10). Refine the `baroque_corner` and `lily_stem` art (C6). Add a ✝ symbol font fallback (B9).

**MCP server**
10. B4: per-project write lock. Parallel calls still lose edits.
11. `clone_project` (A15), and a `copy_page_layout` between albums (item 6).
12. `analyze_images` + `suggest_grade` (A16): stats on the GRADED result, face-aware.
13. `render_page` / `render_album` on any `.pebble` path. Today it refuses files outside `~/Documents/Pebble`, so a proposed grade can't be previewed.
14. D2: render or open a page in the real running app.
15. A7: emit `tools/list_changed`. A8: accept `null` as "clear". A9: `mask` and decoration `params` in `get_page`. A12: list skipped ids. A1: `delete_page` with a range.
16. `list_catalog` should expose the sticker and frame groups (Elegant line art, Faith, Celebration…).
17. A13: `generate_art` (AI sketch → vector SVG → catalog).

**Small fixes:** B7 (`sharpness` default 1), B8 (`fit:auto` → cover), B10 (clear EPERM message for locked files), D3 (hairlines vanish in previews).
