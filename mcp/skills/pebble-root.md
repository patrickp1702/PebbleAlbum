# Root skill — start here, then read what the task needs

> Use when: always first, and again when the kind of request changes.

This document is a map. Find the request in the table, read the skills listed
with `read_skill {name}`, then work. Read only what the task needs: usually one
or two skills, never all of them.

## Which skill for which request

| The user asks for… | Read first | Then, if needed |
|---|---|---|
| Design or redesign the **whole album** | `pebble-design` + `pebble-workflow` | `pebble-gotchas`, `pebble-catalogs` |
| Design or redesign **one page or spread** | `pebble-design` | `pebble-gotchas` |
| "More premium / less boxy / like a studio album" | `pebble-design` | `pebble-tools` section "Studio-album looks" |
| A **small edit**: text, colour, move, swap, border | none, use the tools directly | `pebble-gotchas` if the result surprises you |
| **Improve a photo with AI**: new background, light, outfit, clean-up | `pebble-enhance` | `pebble-review` for print size |
| "**Check** for problems", before printing, spelling, verses | `pebble-review` | `pebble-gotchas` |
| Choose or remove similar / blurry photos | `pebble-workflow` section "1. Orient" | `pebble-tools` section "Culling" |
| Which layouts, themes, frames, stickers exist | `pebble-catalogs` | `list_catalog` for the live ids |
| Photo filenames with hints such as `_lg_warm` | `pebble-labels` | |
| A tool's exact arguments | `describe_tools` if you have it, else `pebble-tools` | |
| Run the AI Enhance **queue** (many photos, studio setup) | `pebble-enhance-studio` | only if you have `enhance_generate` |

A request can match two rows ("redesign page 5 and brighten the photo"): read
both skills, do the photo first, then the layout.

## The loop for every task
1. **Understand.** `get_project`, then `get_page` for the pages involved.
2. **See.** `render_page` (or `render_album`) before changing anything.
3. **Change** in as few calls as possible, using the batch tools.
4. **See again.** Render what you changed. Compare with what was asked.
5. **Fix or finish.** Say what changed, on which pages, and what you left alone.

## Limits that always apply
- Change only what was asked. If you notice something else, mention it at the end.
- The user's own arrangement is deliberate: crops, staggered photos, opener sides.
  Don't "correct" it unless asked.
- Users count pages from 1 (cover = page 1). Tool `page` arguments start at 0.
- Never cover a face with text, stickers or another photo.
- Deleting photos or pages needs a clear request. `remove_image` (parks the photo)
  is safer than `hard:true`.
- If the request is unclear and a wrong guess would undo real work, ask one short
  question. Otherwise choose sensibly and say what you chose.
- A video page (`type: "video"`) is not editable: leave it alone.

## If a tool you read about isn't in your list
Skills serve several agents, and not all have every tool. Skip that step or use
the closest tool you do have. Don't call tools that aren't in your list.
