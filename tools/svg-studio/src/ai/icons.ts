/**
 * Extra 24×24 stroke glyphs for SVG Studio, same convention as Pebble's
 * src/components/ui/icons.ts (open strokes, round caps; drawn by StudioIcon).
 * Owned by the ai/ area. Names are prefixed `ai-` to stay unique across icon files.
 */
export const AI_ICONS: Record<string, string> = {
  // File: page with a folded corner + plus
  'ai-new': 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M12 11v6M9 14h6',
  // Open: folder with an up arrow
  'ai-open': 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 16v-5M9.5 13.5 12 11l2.5 2.5',
  // Save as: floppy + pencil
  'ai-save-as': 'M15 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v4M7 3v5h8M7 21v-6h5M14.5 20.5l6-6 1.5 1.5-6 6H14.5z',
  // Export: box with arrow out
  'ai-export': 'M12 3v12M7.5 7.5 12 3l4.5 4.5M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6',
  // Pebble: a smooth pebble + sparkle
  'ai-pebble': 'M4 14.5C4 10 7.5 6.5 12 6.5s8 2.8 8 7-3.6 5.5-8 5.5-8-.5-8-4.5zM17.5 2.5v3M16 4h3',
  // Chat bubble with sparkle
  'ai-chat': 'M20 12.5a7.5 7.5 0 0 1-10.9 6.7L4 20.5l1.3-4.4A7.5 7.5 0 1 1 20 12.5zM12.5 9.5v4M10.5 11.5h4',
  // Vectorise: bézier curve with handles
  'ai-trace': 'M4 18C6 9 12 6 20 6M4 18h0M20 6h0M4 18l3-8M20 6l-6 3M3 17h2v2H3zM19 5h2v2h-2zM6 9h2v2H6zM13 8h2v2h-2z',
  // Send / generate: paper plane
  'ai-send': 'M21 3 10 14M21 3l-6.5 18-4.5-7-7-4.5z',
  // Import image: picture with arrow in
  'ai-import': 'M14 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6M4 16l4.5-4.5 4 4M14 14l2-2 4 4M18 2v7M15 6l3 3 3-3',
  // Sample (offline): flask
  'ai-sample': 'M9 3h6M10 3v6L5 19a1.5 1.5 0 0 0 1.3 2h11.4a1.5 1.5 0 0 0 1.3-2L14 9V3M7.5 15h9',
  // Reveal in Finder: magnifier over folder
  'ai-reveal': 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v3M3 7v10a2 2 0 0 0 2 2h6M17 15.5m-2.5 0a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0M19 17.5l2 2',
  // Corner ornament: L with a curl
  'ai-corner': 'M4 20V6a2 2 0 0 1 2-2h14M8 4c0 3 1 4 4 4M4 8c3 0 4 1 4 4M11 11c1.5-1.5 3.5-1.5 5 0',
  // Symbol / sticker: star in a circle
  'ai-symbol': 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7.5l1.3 2.8 3 .3-2.2 2 .6 3L12 14l-2.7 1.6.6-3-2.2-2 3-.3z',
  // Sketch: pencil line
  'ai-sketch': 'M3 21c3-1 4-4 7-4s3 2 6 1M14 4l4 4-8 8H6v-4z',
  // Insert into document
  'ai-insert': 'M12 5v10M7 10l5 5 5-5M5 19h14',
  // Compare (show source)
  'ai-compare': 'M12 3v18M5 5h5v14H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM14 5h5a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-5',
  // Library: stack of tiles
  'ai-library': 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 16.5h7M16.5 13v7',
};
