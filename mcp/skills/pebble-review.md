# Review — checking an album for problems

> Use when: the user asks to check the album, prepare it for printing, or verify text.

Look first, report clearly, and fix only what you were asked to fix. "Check for
problems" means a report; "check and fix" means both.

## Order
1. `get_project`: page count, unplaced photos (`notPlaced`), album size.
2. `render_album {spreads:true}` in ranges of about 12 pages, so you can really see them.
3. `get_page` for pages that look wrong, and for every page with text.
4. `render_page` at a larger size for anything you are unsure about.

## What to look for

**Photos**
- A missing photo, an empty frame, or the same photo used twice (`list_images` shows usage).
- A cut-off head, a face hidden by text, a sticker or another photo, a face on the fold.
- Stretched or sideways photos.

**Print quality**
- Print DPI = picture width in pixels ÷ (printed box width in px ÷ album dpi).
  250 or more is excellent, 150–250 good, below 150 soft. Use `position.width` from
  `get_page` and the size from `list_images`.
- A low value usually means a small original. Make the photo smaller on the page or
  swap it. AI enhancement does not add real detail, and an AI version can have fewer
  pixels than the original.
- Text and faces should stay about 3% of the page width inside the trim edge.

**Text**
- Spelling, double spaces, names spelled the same everywhere, dates that agree.
- Verse wording and reference: compare with the translation the album uses. If you
  can't be certain, list it as "please verify". Never "correct" a verse from memory.
- Contrast: can it be read at arm's length? Does any line run out of its box?

**Design**
- The same layout on neighbouring spreads, or clutter.
- Accidental small misalignments. Deliberate offsets are fine.
- The number of pages, if the printer needs an even count.

## How to report
Short list, most serious first, with the page number as the user sees it:
- **Must fix**: missing photo, hidden face, wrong text.
- **Worth fixing**: below 150 DPI, weak contrast, repeated layout.
- **Your choice**: taste.

Say what you checked and what you could not. If it is all fine, say so in one line.
