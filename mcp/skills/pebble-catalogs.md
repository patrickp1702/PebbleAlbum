# Catalogs — Valid ids for layouts, themes, patterns, borders, stickers

> Use when: choosing layouts, themes, patterns, borders or stickers.

Always fetch the live list with `list_catalog { kind }` before using a value —
this doc explains what each catalog is for. The app ships with these (your
install may have more).

## layouts (`list_catalog layouts`)
Slot templates for a page. Each has `minImages`/`maxImages` and named `slots`.
Match photo count + shape to a layout:
- Single: `single_full`, `cover_full_bleed`, `cover_title_right`.
- Two: `two_equal`, `two_horizontal`, `diagonal_split`.
- Three+: `grid_3_asymmetric`, `grid_3_banner`, `grid_4_equal`,
  `grid_4_hero_left`, `grid_5_mosaic`, `magazine_spread`,
  `overlapping_collage`, `polaroid_scatter`, `film_strip_row`.
- Divider: `divider_page`.
Set a page's layout with `update_page { layoutId }` (re-slots photos, cover-fit).

## masks (`list_catalog masks`)
Shape crops for `set_image_mask` / `update_images mask`: circle, ellipse, squircle,
heart, star, hexagon, diamond, arch, blob, scallop, and the **straight diagonal cuts**
slant_left, slant_right (one slanted edge), parallelogram_left / _right, trapezoid,
chevron (slant via `maskSkew` 0.05..0.45, default 0.2) and diagonal_half_tl / _br
(triangle halves). For several strips sharing their cuts use `layout_diagonal`; for any
custom cut, `clipPolygon`.

## shapes (`add_shape kind`)
`line` · `band` (solid or 2-stop `gradient`) · `rect_outline` (stripe frame) · `circle`
(filled, or `fill:false` ring). `dash`: `solid` | `dashed` | `dotted` | `[on, off]` px.
Photo `fade.side`: `left` | `right` | `top` | `bottom` | `radial` | `all`.

## themes (`list_catalog themes`)
A theme sets default colours, fonts, page background, and suggested
decorations/proverbs. Examples: `elegant_rose`, `classic_black`,
`vintage_sepia`, `modern_minimal`, `festive_gold`, `nature_green`, `royal_blue`,
`warm_autumn`, `pastel_dream`, `dark_cinematic`, `wedding_ivory`,
`birthday_vibrant`, `graduation_navy`, `travel_adventure`, `family_warmth`
(+ classic/industrial sets). Set with `set_theme`.

## patterns (`list_catalog patterns`)
Page decorations drawn BEHIND photos. Two kinds:
- Procedural fills: `bokeh_circles`, `confetti`, `dot_pattern`, `geometric_grid`,
  `hearts_scatter`, `stars_scatter`, `triangles_scatter`, `crosshatch`,
  `polka_large`, `sunburst_rays`, `plus_grid`, `film_grain`, `vignette_deco`, …
- SVG edge art: `floral_corner`, `floral_border`, `lace_border`,
  `scallop_border`, `leaves_corner`, `art_deco_corner`, `botanical_frame`,
  `star_corner`, `geo_corner`, `wave_band`, `snowflake_corner`, `heart_corner`,
  `sun_rays_bg`, `watercolour_wash`, `compass_rose`, `torn_edge`, `ribbon_banner`.
- PNG art (`"type": "image_overlay"`, `"asset": "overlays/<file>.png"` in patterns.json): ornate
  frames/corners that keep their own colours (no `color` tint; `opacity`/`scale`/`positions` work).
  `mode: "full_frame"` (or washes) fits the PNG inside the page, centred, never stretched — generate
  frames square for square albums; corner `positions` anchor + rotate per corner at width
  `scaleFactor`×page width; `top`/`bottom` bands stretch to the page width.
Add with `add_pattern`. Use **one** per page for taste. Each pattern accepts
`opacity` (0..1), `color` (hex), `scale` (size multiplier) and — for corner/band art —
`positions` (subset of its positions, e.g. `["top-left","bottom-right"]`); later tweak
with `update_decoration`. Plain texture ideas: `linen_texture` (fine crosshatch),
`dot_pattern`, `polka_large`, `film_grain`, `kraft_speckle` (all subtle — also usable as
`update_page { backgroundPattern }`). `add_pattern`/`add_sticker` return the decoration id.

## borderFrames (`list_catalog borderFrames`)
Decorative photo-border motifs for `set_image_border { style:"pattern", frameId }`.
The id list is derived from the app's `borderFrames.ts` at server start, so it always
matches the installed app (currently: `scallop_fan` (shell/fan band), `scallop`, `dots`,
`dashes`, `zigzag`, `wave`, `greek_key`, `rope`, `beads`, `deco_lines`, `vine`, `hearts`,
`triangles`, `washi_tape`, `film_strip`, `studs`, `pinstripe`, plus any the app adds —
e.g. `gold_foil`, `offset_hairline`, `double_hairline`, `laurel`, `pearl`, `filigree`
once present). Always `list_catalog borderFrames` for the live list.
For a plain border use `style:"solid|dashed|dotted|double"`; add a `gradient`
`{from,to,angle}` for a gradient stroke.

## stickers (`list_catalog stickers`)
Full-colour sticker ids — SVG or PNG art (`assets/sticker/<id>.svg|png`; PNG line-art
illustrations ship with the app and keep their true aspect), any aspect ratio, never stretched, e.g.
`butterfly`, `balloon`, `heart`, `star`, `flower`, `leaf`, `camera`,
`ribbon_bow`, `sun`, `cloud`, `crown`, `rainbow`, `diamond`, `music_note`,
`sparkle`, `pennant_banner`. Or pass an `emoji` instead. Add with `add_sticker`.

## filters (`list_catalog filters`)
Image colour treatments for `update_image { filter }`: `none, auto_enhance, bw,
sepia, vivid, muted, warm, warm_skin, cool, faded, dramatic, portrait_glow, lomo,
chrome, fade, matte_film`. `auto_enhance` is a safe one-tap polish; `warm_skin` /
`portrait_glow` flatter people shots; `matte_film` is a faded matte look.

Pro adjust sliders (−1..1, 0 = off) combine with any filter: `whites`/`blacks`
(white/black point), `vibrance` (saturation that favours dull colours and protects
skin tones — safer than `saturation` on people), `clarity` (mid-tone local
contrast for lace/fabric; ≤0.4 stays halo-free, negative softens). Typical
portrait polish: `vibrance 0.2..0.3, clarity 0.15..0.3, whites 0.1, blacks -0.1`.

## Page backgrounds & text legibility
A page can have a richer background via `update_page { backgroundGradient:{from,to,
angle} }` (angle: 0 = left→right, 90 = top→bottom, 135 default = diagonal) or `{ backgroundPattern:"<pattern id>" }` (a faint full-page texture), not
just a solid `backgroundColor`. For text over busy photos, use the legibility kit on
`add_text`/`update_text`: `background` (plate colour), `strokeWidth`+`strokeColor`
(outline), `shadow:true` (drop shadow). Also `fontWeight` (100–900), `italic`,
`letterSpacing`, `lineHeight`, `textTransform:"uppercase"` and `curve`.

## fonts (`list_catalog fonts`)
Font families for text blocks (`add_text`/`update_text { fontFamily }`).
