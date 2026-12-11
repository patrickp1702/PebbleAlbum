# Tool Cheat-Sheet

All tools take `project` (the project name or .pebble path). Page tools take
`page` (zero-based index). Ids (image/text/decoration) come from `get_page`.

## Discovery
- `pebble_guide` — start here.
- `list_skills` / `read_skill {name}` — these docs.
- `list_projects` — saved albums.
- `get_project {project}` — meta + page summaries.
- `get_page {project, page}` — full page detail incl. all ids.
- `list_images {project, unusedOnly?}` — source photos + labels + usage.
- `list_catalog {kind, project?}` — layouts|themes|patterns|stickers|borderFrames|filters|fonts.
  For `layouts`, pass `project` to get per-slot **orientation/aspect** + capacity + `hasTextZone`.

## Vision (cheap previews)
- `render_album {project, from?, to?, columns?, thumbWidth?}` — the WHOLE book as one
  labelled thumbnail grid (verify in a single call — prefer this).
- `view_images {project, from?, to?, columns?, unusedOnly?}` — labelled grid of all
  SOURCE photos in one call (learn content without many view_image calls).
- `render_page {project, page, maxWidth?, quality?}` — JPEG of a single page.
- `view_image {project, filename, maxWidth?, quality?}` — JPEG of a source photo.

## Batch builders (fewest calls — use these)
- `fill_page {project, page, layoutId?, photos:[{filename, slotId?, focusX?, focusY?,
  zoom?, fit?}], stylePreset?}` — set layout + place all photos + focal-crop + style
  in ONE call. **Returns the created image ids in slot order** (`[{slotId, filename,
  imageId}]`) — no `get_page` needed afterwards.
- `update_images {project, page, items:[{imageId, detach?, focusX?, focusY?, zoom?,
  fit?, filter?, rotation?, opacity?, zIndex?, flipX?, flipY?, x?,y?,width?,height?,
  visible?, caption?, mask?, maskSkew?, clipPolygon?, fade?, locked?, border?, shadow?}]}`
  — `detach:true` frees the photo from
  its slot (same as `update_image detach`); `mask` = shape id or null; `border` /
  `shadow` = object or null. One call can fully style a custom page. Atomic: any bad
  item (unknown mask, bad frameId) aborts the whole call.
- `place_images {project, page, items:[{filename, x, y, width, rotation?, mask?,
  border?, shadow?, filter?, opacity?, fade?, background?}]}` — **batch free placement**
  (many "Add photo" overlays in one call, stacked in order). Returns `[{filename, imageId}]`.
  `background:true` = **full-bleed page background**: page-size framed cover-fit photo
  at the lowest z, locked (`locked:false` to keep it movable); then blur/brighten/fade it
  with `update_image`.

## Studio-album looks (cross lines, fades, spreads)
- `layout_diagonal {project, page, filenames[], box?:{x,y,width,height}, angle?=12,
  gutter?=24, direction?:"columns"|"rows", framed?=true, gutterColor?, border?, shadow?,
  filter?}` — split the box (default whole page) into N **slanted strips** sharing their
  cut edges, an even `gutter` (px, perpendicular to the cut) between them: the page
  background shows through as the diagonal "cross line" (or `gutterColor` draws a
  `behind` band along each cut). Each strip = framed cover-fit photo with `clipPolygon`,
  frame = polygon bounding box, so `update_images` focusX/focusY/zoom still work. Added on
  top — `clear_page` first. Returns image ids + frames.
- `update_image … clipPolygon:[{x,y}…]` (page px, ≥3) cuts any photo along your own
  polygon (frame → its bounding box, re-fit cover); `null` clears it.
- **Edge fade:** `update_image … fade:{side:"left"|"right"|"top"|"bottom"|"radial"|"all",
  size:0..1}` (or `null`) — smoothstep alpha over the photo's visible box so it dissolves
  into the page. Applied ON TOP of the clip, so it combines with masks / clipPolygon. Big
  portrait over a plain page: `fade:{side:"left", size:0.4}`.
- `place_across_spread {project, leftPage, filename, x, y, width, height?, framed?=true}`
  — one photo **across the gutter**: x/y/width/height are in spread px (0..2×albumWidth
  from the left page's left edge) and must cross x = albumWidth. Left page gets it, the
  facing page gets a twin at x − albumWidth; both share `spanId`, and `update_image` /
  `update_images` (and the app) mirror edits to the twin. **Facing pairs:** cover (0)
  alone, then (1,2), (3,4)…; covers never pair — anything else is refused.
- `render_album {…, spreads:true}` shows facing pages side by side to check spreads.
- Lines & shapes: see `add_shape` under Decorations.
- `clear_page {project, page, images?=true, text?=false, decorations?=false}` — wipe a
  page's content but keep its id/type/layout. `images` are TRULY deleted (slotted +
  parked); `text` also drops the page proverb; `decorations` = stickers + patterns.
  Typical custom-page build: `clear_page` → `place_images` → `add_text`.
- `add_pages {project, pages:[{type?, layoutId?}], atIndex?}`.

## Culling (remove duplicates / weak shots — do this FIRST)
- `find_duplicates {project, threshold?}` — group near-dupe/burst photos; returns the
  suggested keeper + per-photo flags (blurry / overexposed / underexposed).
- `view_group {project, groupId? | members?}` — one low-res montage of a group so you
  can compare frames with your vision and choose.
- `cull_duplicates {project, keep?}` — keep the best frame in EVERY group, skip the
  rest. `keep:[filenames]` overrides specific winners.
- `select_photos {project, keep?, skip?}` — manual keep/skip. **Only non-skipped
  photos are used in the album.**

## Batch styling (use instead of per-image loops)
- `set_page_image_style {project, page|allPages, imageIds?, preset?, border?, shadow?, fit?, filter?}`
  — style many photos in one call. Presets: `matte_white | thin_gold | soft_shadow |
  polaroid | scallop_frame | none`.

## Pages
- `add_page {project, type?, layoutId?, atIndex?}`
- `delete_page {project, page}` · `duplicate_page {project, page}`
- `move_page {project, from, to}`
- `update_page {project, page, backgroundColor?, backgroundGradient?{from,to,angle}?,
  backgroundPattern?, layoutId?, type?, locked?, notes?}` (layoutId re-slots photos;
  gradient/pattern give the page a richer background). **Gradient angle** (degrees,
  identical in the app and `render_page`): `0` = left→right, `90` = top→bottom,
  `180` = right→left, `270` = bottom→top, default `135` = top-left→bottom-right;
  `from` is the colour at the start of that direction.

## Images
- `place_image {project, page, filename, slotId?, free?, x?, y?, width?, rotation?,
  mask?, border?, shadow?, filter?}` — `free:true` = the app's **Add photo** overlay: a
  new free-floating photo on top of everything (no shadow unless given), even if slots
  are empty; `x,y,width` in album px, height follows the photo's aspect (as DISPLAYED —
  EXIF-rotated photos use their portrait/landscape size). For many, use `place_images`.
- `erase_image_region {project, page, imageId, x, y, width, height, mode?, shape?,
  opacity?, feather?}` — **non-destructive eraser** (one brush stroke). Box is 0..1
  fractions of the UN-FLIPPED SOURCE PHOTO (flipX/flipY and rotation are applied afterwards, so "left" always means the photo's own left); `mode` erase|restore, `shape` ellipse|rect,
  `opacity` 0..1 (0.4 = remove 40% per call; calls accumulate), `feather` 0..1
  (0 hard edge, 1 soft). Writes a new mask PNG to `.pebble_masks/` and sets the
  image's `eraseMask` (visible in `get_page` + `render_page`). Typical use: Add
  photo overlay, then erase its edges so the photo below shows through.
- `clear_image_erase {project, page, imageId}` — remove all erasing (file kept). Also
  the fix if `erase_image_region` reports an unreadable existing mask.
- `mask_image_filter_region {project, page, imageId, x, y, width, height, mode?, shape?,
  opacity?, feather?}` — **Filter brush** (one stroke): `mode` remove (that area shows
  the ORIGINAL photo) | restore (filter back in). Same box space / opacity / feather as
  `erase_image_region`. Masks the photo's filter + every adjust slider (not the
  vignette/border/shadow). Sets `filterMask` (in `get_page`; shown by `render_page`).
  Set the filter first with `update_image`. Typical use: B&W photo with the subject
  left in colour.
- `clear_image_filter_mask {project, page, imageId}` — filter everywhere again (file
  kept); also the fix for an unreadable filter mask.
- `copy_image_style` copies effects/border/shadow/fit, never a photo's masks.
- `render_page` mirrors the app: flip, rotation (clockwise about the photo's top-left),
  opacity, filters/adjustments, vignette, the Filter brush and erasing, **shape masks,
  line borders (solid/dashed/dotted/double/gradient/radius), decorative pattern frames
  and drop shadows**, page background (colour/gradient/pattern/theme), pattern +
  SVG-overlay decorations, stickers and styled text; photos partly off the page are
  cropped. See `pebble-gotchas` → "What the preview approximates".
- `update_image {project, page, imageId, focusX?,focusY?,zoom?, x?,y?,width?,height?,
  rotation?,opacity?, zIndex?,visible?,flipX?,flipY?,fit?, filter?,filterStrength?,
  exposure?,brightness?,contrast?,highlights?,shadows?,whites?,blacks?,
  vibrance?,clarity?, saturation?,temperature?, tint?,hue?, sharpness?,blur?,noise?,vignette?, caption?}` — **focusX/focusY
  (0..1) + zoom is the face-safe crop** (keeps auto cover-fit, re-centres on the
  focal point). Adjust sliders are −1..1 (pro ones: **vibrance** = saturation that
  favours dull colours and protects skin; **clarity** = mid-tone local contrast,
  keep ≤0.4; **whites/blacks** = white/black point; hue −180..180°, blur px, sharpness
  1=neutral..2, filterStrength 0..1).
- `set_image_mask {project, page, imageId, mask}` — clip the photo to a shape
  (circle | ellipse | squircle | heart | star | hexagon | diamond | arch | blob |
  scallop | slant_left | slant_right | parallelogram_left | parallelogram_right |
  trapezoid | diagonal_half_tl | diagonal_half_br | chevron), or `null` to restore the
  rectangle. The slanted ones take `maskSkew` 0.05..0.45 (default 0.2) via `update_image`.
  `list_catalog masks` lists ids.
- `set_image_border {project, page, imageId, border}` — `null`, or
  `{style, width, color, radius, gradient?, frameId?}`.
- `set_image_shadow {project, page, imageId, shadow}` — `null` or
  `{offsetX, offsetY, blur, color, opacity}`.
- `move_image_to_slot {project, page, imageId, slotId}` — move/rearrange without
  duplicating (swaps if the slot is taken; revives a parked photo).
- `copy_image_style {project, fromPage, fromImageId, toPage?, toImageIds?}` — copy
  border/shadow/filter/fit/focus to other photos for a consistent look.
- `remove_image {project, page, imageId, hard?}` — free image: deleted; slotted image:
  parked (not placed) unless `hard:true`, which deletes it outright (also deletes parked
  ones). · `swap_images {…, imageIdA, imageIdB}` (same page: frames trade places)
- `unassign_image {project, page, imageId}` — take a photo (placed OR parked) off its page
  and back to the **Unused** pool (the app's "Send to Unused" / drop on the Images tray /
  Shift+Delete). The file and registry entry are untouched; it counts as unused only if
  no other page uses the same file. Refused for spread halves (`spanId`) and locked pages.
- `move_image_to_page {project, page, imageId, toPage, x?, y?, width?}` — MOVE a photo to
  another page (the app's cross-page drag dropped on empty space). Keeps its id and whole
  look (effects/fade, border, shadow, mask, erase + filter masks, caption, pan/zoom,
  diagonal cut) and size; lands on top as a FRAMED cover-fit photo centred at `x,y`
  (page px, default page centre) and kept wholly on the page (shifted in; scaled down to
  fit if larger); `width` rescales proportionally. A rotated free photo
  stays free; a parked photo is placed at `width` (default 30% page width). Refused for
  locked/background photos, spread halves and locked pages.
- `swap_images {project, page, imageIdA, imageIdB, toPage}` — CROSS-PAGE swap (imageIdB
  is on `toPage`): A takes B's frame there and B goes to A's old frame. The FRAME keeps
  geometry, z-order, shape mask, border and shadow; each PHOTO keeps its own effects/fade,
  erase/filter masks, opacity, flips, caption, focus and cover zoom (re-fitted into the
  new cell). Same refusals as move_image_to_page. Check both pages with `render_page`.
- `remove_background {project, filename, saveAsSticker?}` — client-side AI cutout →
  `cutouts/<name>.png` (registered; place with place_image). saveAsSticker also
  copies it into the custom sticker library.
- `list_custom_stickers {}` — names of user cutout stickers; place one with
  `add_sticker {file: "<name>"}`.

## Decorations
- `add_pattern {project, page, patternId, opacity?, color?, finish?, scale?, positions?}`
  (behind photos) — returns the decoration id. Optional overrides are stored in the
  decoration's `params`: `opacity` 0..1, `color` hex or `"theme"` (tints SVG art /
  procedural colour; `"theme"`/`null` = follow the theme's art colour), `finish`
  `"foil"` (default, shaded) | `"flat"`, `scale` multiplier on the catalog
  size/`scaleFactor`, `positions` subset of the pattern's positions (e.g.
  `["top-left","bottom-right"]`). Adding a pattern already on the page updates its params
  instead of duplicating.
- `add_sticker {project, page, svg?|emoji?|file?, x?, y?, size?, color?, finish?}` (in
  front) — returns the decoration id. `color`/`finish` only for **tintable** gold line-art
  stickers (`list_catalog stickers` → `tintable`, plus `artPalette` swatches).
- `update_decoration {project, page, decorationId, opacity?, color?, finish?, scale?,
  positions?, x?, y?, size?, rotation?, visible?}` — tune a pattern
  (opacity/color/finish/scale/positions; `null` clears an override) or a sticker (opacity,
  x/y top-left, `size` = height px, `scale` multiplier, rotation°; tintable line art also
  `color` hex | `"theme"` and `finish`). Shapes: any `add_shape` field.
- **Art colour** (stickers + frames & corners): override `params.color` > the theme's art
  colour (`list_catalog themes` → `artColor`; gold themes have none, so art keeps its
  native gold) > the art's own default. Gold-foil shading is kept for any colour (derived
  dark/light shades); `finish:"flat"` = one solid colour. Full-colour stickers and emoji
  are never recoloured. Previews (`render_page`) honour all of it.
- `add_shape {project, page, kind, …}` — **lines & shapes** (studio cross lines):
  `line {x1,y1,x2,y2, strokeWidth, color, dash:"dashed"|"dotted"|[on,off], opacity}` ·
  `band {x,y,width,height,rotation | x1,y1,x2,y2 + strokeWidth as thickness, color or
  gradient:{from,to,angle}, opacity}` · `rect_outline {x,y,width,height, strokeWidth, color,
  dash}` (stroke inside the box: stripe frames around the page or a photo) · `circle
  {x,y,width,height, color, fill:false + strokeWidth = ring}`. Page px; rotation clockwise
  about the box top-left. Default layer = in front of photos (under stickers/text);
  `behind:true` = under the photos. Returns the decoration id; editable in the app.
- `remove_decoration {project, page, decorationId}` (patterns, stickers and shapes)

## Text / proverbs
- `add_text {project, page, content, type?, x?,y?,width?, fontFamily?, fontSize?,
  color?, align?, italic?, bold?, fontWeight?, textTransform?, letterSpacing?,
  lineHeight?, rotation?, curve?, background?, strokeWidth?, strokeColor?, shadow?,
  captionSafe?}` — returns the new text id and the computed box. `fontWeight` is
  100–900 or normal/bold (wins over `bold`); `textTransform` none|uppercase|lowercase|
  capitalize (stored on the block; `render_page` applies it). `letterSpacing` is in
  hundredths of an em (10 ≈ 0.1em). The block `height` is computed from fontSize ×
  wrapped lines × lineHeight (not a fixed number). `background`/`strokeWidth`+
  `strokeColor`/`shadow` are the **legibility kit** for text over busy photos.
- `add_proverb {project, page, text}` (movable, styled text block)
- `set_page_proverb {project, page, text}` · `clear_proverb {project, page}` (the
  simple auto-rendered page footer proverb)
- `update_text {project, page, textId, …same style args as add_text…, content?, opacity?,
  x?, y?, width?}` (height is recomputed) · `remove_text {project, page, textId}`

## Album
- `set_theme {project, themeId}`
- `update_album {project, name?, coverTitle?, coverSubtitle?, coverDate?, pageBackgroundColor?}`

## AI Enhance (identity-safe re-imagining — read `pebble-enhance` first)
New scene / wardrobe / lighting via the user's own image API, then the ORIGINAL
face is composited back. Full-res goes only to the provider + disk; you get ≤ 640 px
previews. Outputs: `<album>/enhanced/<stem>/attempt-<n>.png`, `final.jpg` (registered).
- `enhance_provider_status {}` — configured?, provider, model, keyHint (never the key), supportsMask.
- `enhance_get_queue {project}` — scenePrompt, identityText, keepFace, maxAttempts, provider, items (status, attempts + metrics, resultPath), counts.
- `enhance_set_settings {project, scenePrompt?, identityText?, keepFace?, maxAttempts?}`
- `enhance_set_queue {project, add?: [relativePath], remove?: [relativePath]}`
- `enhance_set_status {project, filename, status, note?}` — pending/generating/review/compositing/done/failed/skipped.
- `enhance_generate {project, filename, prompt, keepFace?, size?, quality?}` → attempt n, metrics
  (yawDiff/pitchDiff/rollDiff °, similarity), verdictHint + preview. Pass: yaw/pitch ≤ 8°, roll ≤ 6°. Enforces maxAttempts.
- `enhance_compare_faces {project, filename, variant?}` — source | variant face crops (variant = n or "final").
- `enhance_composite {project, filename, variant?, feather?=0.12, toneMatch?=0.85, expand?=1.05, maskTop?=0.35}`
  → final.jpg + metrics (alignmentResidualPx, scale, rotationDeg, maskPx) + preview + blend crop.
- `enhance_view {project, filename, which: source|attempt|final, attempt?, maxWidth?}`

## Utilities (not tied to a project)
- `find_duplicate_folders {roots[], threshold?=0.7, matchBy?='name_date', skipSystemDirs?=true, maxResults?=100}`
  — find duplicate FOLDERS + stray duplicate files within/across the given roots
  (even whole drives). Metadata-only (name/date/size, never content). Similarity
  is containment on the smaller folder; whole duplicated trees roll up into one
  outermost pair; each pair is tagged `within` (same root) or `across`. Returns
  `duplicateFolders` (the duplicate side first, `alsoIn` = where it's copied) +
  a stray-duplicate-file count. Read-only — great for spotting backup copies to
  delete.

Every edit saves the `.pebble` file immediately. Re-render to verify.
