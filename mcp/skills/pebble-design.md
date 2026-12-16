# Design — pages that look like a premium studio album

> Use when: designing or redesigning a page, a spread or the whole album.

**On questions of style this document decides**, if another skill says otherwise.

Aim for an album a professional studio would deliver. The most common failure is a
book of equal square boxes on plain pages: correct, but it looks like a collage app.

## One idea per spread
Give every spread ONE clear idea and let the rest support it:

| Idea | How |
|---|---|
| **Hero + overlays** | one photo full-bleed as the background, 1–3 smaller framed photos on top, away from faces |
| **Cross lines** | `layout_diagonal`: 2–4 slanted strips; the gap shows the page colour as a diagonal line |
| **Faded portrait** | a large portrait with `fade {side, size:0.3–0.45}` melting into the page, text in the empty half |
| **Across the spread** | `place_across_spread` for a wide or group photo; keep faces away from the fold |
| **Cascade** | one tall portrait, then 2–3 overlapping photos stepping down diagonally |
| **Stagger** | two columns with one offset vertically, so the page is not a grid |
| **Quiet page** | one photo, wide margins, one line of text |

Use a plain grid rarely, when several photos matter equally. Never use the same
idea on two spreads in a row.

## Rhythm across the album
- Alternate loud and quiet: a hero spread, then a calm one.
- Open each chapter with a single strong photo and its title.
- Keep the photos in story order. Change the layout, not the story.
- The cover stands alone, then pages face each other in pairs: 2–3, 4–5… (as the
  user counts). Design both pages of a pair together.

## Photos
- **Make people large.** Faces read better big, with slim margins, than small and centred.
- Match shape to space: tall photos in tall frames, wide in wide.
- Set `focusX` / `focusY` / `zoom` so heads and hands are not cut. Look at the photo
  (`view_image`) before cropping tightly.
- Leave room in the direction a person is looking.
- Put the strongest photo in the largest frame. Two equal "heroes" cancel out.
- Keep group photos wide enough to recognise every face.

## Frames, colour, decoration
- One theme, one accent colour, two or three frame styles for the whole album.
- Thin, quiet frames suit hero photos. Save ornate frames for a few pages.
- Page backgrounds: soft and related to the photos. Busy patterns only at low
  opacity, and never behind text.
- Decoration answers a need: filling a corner, separating two groups, marking a
  chapter. One pattern and at most two small stickers per page; none is fine.
- Line work (`add_shape` line, dashed line, gold outline) looks more refined than
  another sticker.

## Text
- Two fonts in the album: one display/script, one plain. Script for names and short
  titles only.
- Few words. A name, a date, one line. Put it where the photo is empty.
- Over a photo use `captionSafe:true`, or move it to a plain area.
- Keep text at least 4% of the page width from every edge and clear of the fold.
- Quote verses exactly and give the reference. If you are not sure of the wording,
  ask the user instead of guessing.

## Build order for one page
1. `get_page` and `render_page`; view the photos you don't know.
2. Choose the idea in one sentence: "hero of the child, two small photos bottom right".
3. Build it: `fill_page` for a layout, `layout_diagonal` for strips, or
   `clear_page` → `place_images` (each item with `framed:true`) for a custom page. Never clear a page
   before you have noted every photo on it.
4. Background, then frames, then text, then (maybe) one decoration.
5. `render_page` and go through the checklist.

## Checklist before you say done
- Is the main photo obvious within a second?
- Are all faces whole, uncovered and away from the fold?
- Do edges line up, or clearly not line up on purpose?
- Is every photo that was on the page still in the album?
- Does it differ from the spread before and after it?
- Could something be removed? If so, remove it.

For a whole album: plan all the spreads first (one line each), build 3–4 at a time,
check with `render_album {spreads:true}`, and finish with one look at the complete book.
