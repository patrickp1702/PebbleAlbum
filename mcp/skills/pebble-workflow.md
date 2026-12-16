# Recommended Workflow — Designing an Album as an Agent

> Use when: building or rebuilding a whole album from its photos.

Follow this loop to produce a polished album the user will love.

## 1. Orient
1. Read `pebble-design` (how it should look), then **`pebble-gotchas`** (saves the most
   calls) and `pebble-catalogs`.
2. If you already have an open album (the in-app agent does), use that one. Otherwise
   `list_projects` → the project the user named, else the most recent.
3. `get_project` → read the meta (theme, dimensions, cover title, source folder)
   and the page summaries (note any `notPlaced` photos).
4. `list_images` → see every photo, its aspect ratio, and parsed filename labels.
   `read_skill pebble-labels` for the labels.
5. `list_catalog { kind:"layouts", project }` → learn each layout's **slot
   orientation** for THIS album (portrait vs landscape) so you can match photos and
   avoid face-cropping.
6. **Cull first.** `find_duplicates` → `view_group` any you're unsure about →
   `cull_duplicates` (keep the sharpest, best-exposed frame of each burst) or
   `select_photos`. Only kept photos are used in the album — this avoids near-dupes
   and blurry/overexposed shots before you spend effort laying them out.

## 2. Plan
- Decide a narrative/order. Group related photos onto pages.
- Pick layouts that match photo counts and shapes (portraits → tall slots,
  landscapes → wide slots). `list_catalog layouts`.
- Pick or confirm a theme that fits the occasion. `list_catalog themes`.
- Sample a few photos with `view_image` (small) if you need to judge content.

### Variety rules (so it doesn't look auto-generated)
- **Don't repeat a layout more than ~twice** in the album. Pull from the full
  catalog (heroes, mosaics, magazine, panorama, diagonal, polaroid scatter…), not
  just the portrait grids.
- **Match orientation:** portrait photo → portrait slot, landscape → landscape slot
  (use the `orientation` from `list_catalog … project`). This is what keeps faces
  intact.
### Finish checklist (style itself: `pebble-design` decides)
- **One frame family** for hero and feature photos, thin and quiet. Decorative frames
  (`list_catalog borderFrames`) on a few pages only.
- **Backgrounds related to the photos**: plain, a soft `backgroundGradient`, a pale
  `add_pattern` at low opacity, or a photo full-bleed. A calm plain page is fine.
- **Stickers only where they add something**, at most two small ones, never on faces.
  A child's birthday can take more (number badges, `cake`, `balloon_cluster`) than a
  wedding or a communion.
- **Focal crop faces**: `update_image { focusX, focusY, zoom }` so no one is
  decapitated (especially portraits in landscape slots).
- **Legible captions/proverbs**: when text sits over a photo, add a `background`
  plate or `strokeWidth`+`strokeColor` outline (`add_text`/`update_text`).
- Pick an **occasion theme** that fits (`set_theme`; e.g. `first_birthday`,
  `kids_primary`, `wedding_ivory`, `travel_adventure`).

Balance: one idea per spread, one accent colour. When in doubt, leave it out.

### Work in BULK (keep tool calls low)
- **Compose a page in ONE call** with `fill_page { page, layoutId, photos:[{filename,
  focusX?, focusY?, zoom?}], stylePreset? }` — it sets the layout, places every
  photo (cover-fit), applies focal crops, and styles them. This replaces a
  layout-set + N×`place_image` + N×focus + style. Use it as your default builder.
- `fill_page` returns the created image ids (slot order) — feed them straight into
  `update_images { page, items:[{imageId, mask?, border?, shadow?, detach?, …}] }` to
  restyle many photos at once; no `get_page` round-trip.
- Custom (non-grid) page: `clear_page` → `place_images { items:[{filename,x,y,width,
  rotation?,mask?,border?,shadow?}] }` → `add_text` / `add_pattern` / `add_sticker`.
  `clear_page` also resets a page you are redoing (add `text:true`, `decorations:true`
  to wipe those too).
- Create several pages at once with `add_pages [{type, layoutId}]`; insert/reorder
  with `add_page { atIndex }` / `move_page { from, to }` (no need to rebuild the book).
- Learn the photos in ONE call with `view_images` (grid of all sources) instead of
  many `view_image` calls.

## 3. Build / refine each page (if not using fill_page)
For each page:
1. `update_page` to set the `layoutId` (re-slots existing photos, cover-fit) and
   optionally `backgroundColor` / `backgroundGradient`. **Set layout BEFORE styling**.
2. `place_image` only to ADD a new photo to an empty slot. To rearrange use
   `move_image_to_slot` / `swap_images` — don't re-`place_image` (it duplicates).
3. **Batch-style in one call:** `set_page_image_style { page, preset }` (e.g.
   `matte_white`, `polaroid`, `scallop_frame`). Fine-tune with `update_image`.
   For a custom cover hero that needs free positioning, `update_image { detach:true,
   x, y, width, height }`.
4. Optional: `add_pattern` behind the photos; dial it in with `opacity` / `color` /
   `scale` / `positions` (or `update_decoration` later).
5. `add_sticker` sparingly for accents (SVG or emoji; corners read best).
6. `add_proverb` / `add_text` for captions/quotes. **For text over a photo pass
   `captionSafe:true`** (white text + dark plate + outline + shadow = always
   readable). Place in clear areas, never over faces.

## 3b. Verify cheaply
- Previews show masks, borders, frames, shadows, patterns, backgrounds and styled text
  like the app (see `pebble-gotchas` → "What the preview approximates"), so judge
  design details there — but fonts are only exact when the bundled fonts are installed.
- `render_album` → eyeball the WHOLE book in one labelled grid. Fix the pages that
  look off, then `render_page` just those at `maxWidth` ~520. Re-check with a final
  `render_album`.

## 4. Cover & polish
- Make page 0 a strong cover: a hero photo + the cover title/subtitle text,
  maybe a theme pattern and a corner accent.
- Keep the design consistent: reuse 2–3 layouts, one theme, one accent colour.
- Avoid clutter: 1 pattern + at most a couple of stickers per page.

## 5. Hand back
- Briefly tell the user what you built (themes, number of pages, highlights) and
  suggest they open/reload the project in PebbleAlbum to view the page-turn
  preview and export.

## Cost discipline
- **Batch** styling (`set_page_image_style`) instead of per-image calls — this alone
  roughly halves the work.
- **Verify with `render_album`** (one call) rather than `render_page` ×N.
- Use `get_page` (text, cheap) to read exact ids/positions instead of rendering.
- Render at small sizes; only re-render the specific pages you changed.

## Worked example (pattern to copy)
```
pebble_guide
read_skill pebble-gotchas
get_project { project:"frame" }
list_images { project:"frame" }
list_catalog { kind:"layouts", project:"frame" }      // learn slot orientations
set_theme { project:"frame", themeId:"festive_gold" }
# Cover
update_page { project:"frame", page:0, layoutId:"cover_full_bleed" }
add_text   { project:"frame", page:0, content:"Shawn — Happy 3rd Birthday", type:"title", ... }
add_sticker{ project:"frame", page:0, emoji:"🎉" }       // or an SVG sticker
# Interior — one idea per spread, different from its neighbours
layout_diagonal { project:"frame", page:1, filenames:["a.jpg","b.jpg","c.jpg"], angle:12 }
fill_page { project:"frame", page:2, layoutId:"magazine_spread", photos:[...], stylePreset:"thin_gold" }
place_across_spread { project:"frame", leftPage:3, filename:"group.jpg", x:0, y:0, width:7200 }
...
# Verify the whole book at once, fix outliers, re-verify
render_album { project:"frame" }
render_page  { project:"frame", page:3, maxWidth:520 }   // only the one that looked off
```
