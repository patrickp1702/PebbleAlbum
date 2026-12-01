# Getting started with PebbleAlbum

**Repository:** https://github.com/patrickp1702/PebbleAlbum  
**Branch with the latest features:** `feature/ai-enhance-identity`

PebbleAlbum is a desktop app (macOS · Windows · Linux) that turns a folder of photos into a
print‑ready photo album: collage pages, themes, frames, stickers, text, a page‑turn preview and
PDF/JPEG export. An AI agent (for example Claude) can also design the album for you through the
built‑in **MCP server**.

This guide has two parts:

- **Part 1 — For people:** install, run, and use the app.
- **Part 2 — For AI agents:** exact steps to set up, connect and drive the app.

---

# Part 1 — For people

## 1. What you need (one time)

| Needed | How to get it | Check it works |
|---|---|---|
| **Git** | https://git-scm.com/downloads | `git --version` |
| **Node.js 20 or 22 (LTS)** | https://nodejs.org (choose "LTS") | `node --version` |
| A terminal | macOS: **Terminal** app · Windows: **PowerShell** · Linux: any terminal | — |

## 2. Download and install (one time, ~5 minutes)

Open your terminal and run these commands one by one:

```bash
git clone -b feature/ai-enhance-identity https://github.com/patrickp1702/PebbleAlbum.git
```

```bash
cd PebbleAlbum
```

```bash
npm install
```

`npm install` downloads everything the app needs (including Electron, ~200 MB). Wait until it
finishes and you see your prompt again.

## 3. Start the app (every time)

In the terminal, inside the `PebbleAlbum` folder:

```bash
npm run dev
```

After a few seconds the **PebbleAlbum** window opens.  
**Keep that terminal window open** while you use the app — closing it closes the app.  
To quit: close the app window, or press **Ctrl + C** in the terminal.

Next time, just open a terminal and run `cd PebbleAlbum` and then `npm run dev`.

## 4. Make your first album

1. On the **Welcome** screen click **New album**.
2. The **setup wizard** walks you through 6 short steps:
   1. **Folder** — pick the folder that holds your photos (photos are never copied or uploaded).
   2. **Details** — album name, page size (e.g. 12×12 in), print quality (DPI).
   3. **Theme** — colours and fonts.
   4. **Proverbs** — optional quotes/verses.
   5. **Advanced** — optional tuning (you can skip it).
   6. **Generate album** — PebbleAlbum lays out all the pages for you.
3. You land in the **Editor**. Everything you change is **saved automatically**.

Your albums are stored as `.pebble` files in **Documents → Pebble**.

## 5. A quick tour of the Editor

| Area | Where | What it does |
|---|---|---|
| **Pages** | left column | Every page as a thumbnail. Click to open; **Add page** at the bottom. |
| **Add bar** | above the page | **Photo**, **Text**, **Sticker** — add to the current page. |
| **Canvas** | centre | Drag, resize and rotate photos, text and stickers. |
| **Right panel tabs** | right column | **Layers** (stacking order) · **Layout** (page templates) · **Design** (borders, frames, shadows, filters, backgrounds, patterns) · **Text** (fonts, size, colour, spacing) · **Page** (background colour, page settings). |
| **Album strip** | bottom | **Images** (all photos; *Unused* shows ones not placed yet — drag onto a page) · **Themes** · **Re‑generate album**. |
| **Top bar** | top | **Home** · Undo/Redo · Zoom · **Select images** · **Connect AI** · **Enhance** · **Preview** (page‑turn view) · **Save** · **Export** (PDF/JPEG/PNG for printing). |

**Tools on the Welcome screen** (no album needed): Collage Creator, Pixart photo editor,
Duplicate Finder, Duplicate Folders, AI Enhance.

## 6. Let an AI design the album for you (optional)

1. Install **Claude Desktop** (https://claude.ai/download) or **Claude Code**.
2. In PebbleAlbum, open an album → top bar → **Connect AI**.
3. Click **Copy config** and paste it into your Claude config:
   - **Claude Desktop:** Settings → Developer → **Edit Config** (opens `claude_desktop_config.json`).
     Paste the `"pebble-album"` entry inside `"mcpServers"` and save.
   - **Claude Code:** use the command in Part 2 → step 3.
4. **Fully quit and reopen Claude** (it only loads new tools at start‑up).
5. In PebbleAlbum click **Copy prompt**, paste it into Claude and send.
6. **Important:** while the AI is working, **don't edit the same album in PebbleAlbum**. The app
   autosaves, and its older copy could overwrite the AI's work. When the AI says it's finished,
   go to **Home** and **reopen the album** to see the result.

## 7. If something goes wrong

| Problem | Fix |
|---|---|
| `npm: command not found` | Install Node.js (step 1), then open a **new** terminal. |
| `npm install` fails on `sharp` or with network errors | Run it again; if it still fails: `npm install --registry=https://registry.npmjs.org` |
| macOS says *"Electron.app contains malware"* / `spawn … Electron ENOENT` | A false alarm on old Electron builds — see **Troubleshooting** in `README.md` (run `node node_modules/electron/install.js`). |
| An album won't open | Wait a second and click again (it may be saving). The app also falls back to the `.bak` backup automatically. |
| The AI doesn't see the PebbleAlbum tools | Check the config was pasted correctly, then **fully restart** Claude. |

---

# Part 2 — For AI agents

Follow these steps exactly. Commands are for macOS/Linux; on Windows use PowerShell and the
equivalent paths.

## 1. Prerequisites

```bash
git --version && node --version   # Node >= 20 (LTS 20/22 tested)
```

## 2. Clone, install, run

```bash
git clone -b feature/ai-enhance-identity https://github.com/patrickp1702/PebbleAlbum.git
```

```bash
cd PebbleAlbum && npm install
```

```bash
npm run dev
```

- Run `npm run dev` in a terminal the **human can see and stop** (it is long‑running).
- `npm run typecheck` must pass after any code change.
- If the Electron binary is missing: `node node_modules/electron/install.js`.
- Optional, for inspecting the real renderer: `npx electron-vite dev --remoteDebuggingPort 9333`,
  then drive it over the Chrome DevTools Protocol (e.g. `Page.captureScreenshot`).

## 3. Register the MCP server

The server is `mcp/pebble-mcp-server.mjs` (Node, stdio). Use **absolute paths**.

**Claude Code:**

```bash
claude mcp add pebble-album -s user -e PEBBLE_HOME="$HOME/Documents/Pebble" -e PEBBLE_APP_ROOT="$PWD" -- node "$PWD/mcp/pebble-mcp-server.mjs"
```

**Claude Desktop / other MCP clients** — add to `mcpServers`
(macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`,
Windows: `%APPDATA%\Claude\claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "pebble-album": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/PebbleAlbum/mcp/pebble-mcp-server.mjs"],
      "env": {
        "PEBBLE_HOME": "/ABSOLUTE/PATH/TO/Documents/Pebble",
        "PEBBLE_APP_ROOT": "/ABSOLUTE/PATH/TO/PebbleAlbum"
      }
    }
  }
}
```

The app's **Connect AI** panel generates this JSON with the correct paths for the machine.  
After registering, the host must be **restarted**. Tools appear as `mcp__pebble-album__*`. The tool
list is read at start‑up, so tools added later need another restart.

## 4. Smoke test

1. `pebble_guide` → returns the overview and skill names.
2. `list_projects` → lists `.pebble` albums in `PEBBLE_HOME`. If there are none, ask the human to
   create one in the app (Part 1 → step 4).
3. `get_project {project}` then `render_album {project}` → a contact sheet of every page.

## 5. Working rules (important)

1. **Start with** `pebble_guide`, then `read_skill` for `pebble-gotchas`, `pebble-workflow` and
   `pebble-catalogs`.
2. **One write per call — never run editing tools in parallel.** Each tool does
   load → modify → save with no lock, so parallel writes silently lose edits. Reads
   (`render_page`, `get_page`, `view_image`) are safe in parallel.
3. **Ask the human not to edit the same album in the app while you work.** The app keeps an
   in‑memory copy and autosaves it over your changes. When you finish, tell them to go
   Home → reopen the album.
4. **Use only the human's photos** (`list_images`); never stretch photos. Match photo orientation
   to the slot, and use `focusX`/`focusY` for face‑safe crops.
5. **Efficient building:**
   - Custom pages: `clear_page` → `place_images` (exact x/y/width, borders, masks, filters, in one
     call) → `add_pattern {scale, color, opacity}` → `add_text {fontWeight, …}`.
   - Template pages: `fill_page` (returns image ids) → `update_images` (batch edits).
   - Verify: `render_album` for the whole book, then `render_page` for single pages. Previews
     show masks, frames, patterns and real fonts.
6. **Catalogs** (`list_catalog`): layouts · themes · patterns (includes `gold_hairline_frame`,
   `baroque_corner`, `eucalyptus_corner`, `gold_leaf_corner`) · stickers (includes `cross_fine`,
   `chalice_host`, `dove_line`, `ihs_monogram`, `laurel_wreath`) · borderFrames (includes
   `offset_hairline`, `gold_foil`, `double_hairline`, `pearl`) · masks (e.g. `arch`) · fonts
   (46 bundled, e.g. Cormorant Garamond, Pinyon Script, Tenor Sans, Instrument Serif).
7. Writes are confined to `PEBBLE_HOME/*.pebble` (+ `.bak`). Back up an album before a large
   redesign by copying it to a name that does **not** end in `.pebble`.

## 6. Reference

- `README.md` — features, build/packaging (`npm run dist:mac|win|linux`), troubleshooting.
- `docs/MCP.md` and `mcp/README.md` — MCP architecture, tools, environment variables.
- `docs/MCP_AGENT_FEEDBACK.md` — known gaps and planned improvements.
