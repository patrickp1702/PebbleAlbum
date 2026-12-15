/**
 * Extra 24×24 stroke glyphs for SVG Studio, same convention as Pebble's
 * src/components/ui/icons.ts (open strokes, round caps; drawn by StudioIcon).
 * Owned by the editor/ area. Names are prefixed `ed-` to stay unique across icon files.
 */
const circle = (cx: number, cy: number, r: number): string =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`;
const rect = (x: number, y: number, w: number, h: number, rx = 0): string =>
  rx === 0
    ? `M${x} ${y}h${w}v${h}h${-w}z`
    : `M${x + rx} ${y}h${w - 2 * rx}a${rx} ${rx} 0 0 1 ${rx} ${rx}v${h - 2 * rx}a${rx} ${rx} 0 0 1 ${-rx} ${rx}h${-(w - 2 * rx)}a${rx} ${rx} 0 0 1 ${-rx} ${-rx}v${-(h - 2 * rx)}a${rx} ${rx} 0 0 1 ${rx} ${-rx}z`;

export const EDITOR_ICONS: Record<string, string> = {
  // ── left tools ──
  'ed-select': 'M5 3l6.5 17 2.4-7.1L21 10.5z',
  'ed-node': `M4 3l5.5 15 2-5.5 5.5-2z${rect(16, 16, 5, 5)}`,
  'ed-pen': `M12 21V14${circle(12, 12, 2)}M12 3 6 10l2.5 7h7L18 10z`,
  'ed-freehand': 'M3 17c2.5-6 4.5-7 6-3.5s3.5 4 5.5-.5 4-6.5 6.5-4',
  'ed-ellipse': 'M3 12a9 6 0 1 0 18 0a9 6 0 1 0-18 0z',
  'ed-rect': rect(3, 5, 18, 14, 1.5),
  'ed-circle': circle(12, 12, 8.5),
  'ed-triangle': 'M12 4l9 16H3z',
  'ed-polygon': 'M12 3l8 4.5v9L12 21l-8-4.5v-9z',
  'ed-star': 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z',
  'ed-text': 'M5 7V4h14v3M12 4v16M9 20h6',
  'ed-textpath': 'M3 19c4-7 14-7 18 0M8 4h8M12 4v8',
  'ed-hand': 'M8 13V6a1.5 1.5 0 0 1 3 0v5M11 10.5V4.5a1.5 1.5 0 0 1 3 0V11M14 10.5V6a1.5 1.5 0 0 1 3 0v8.5a6.5 6.5 0 0 1-6.5 6.5h-.8a5.5 5.5 0 0 1-4.3-2.1L3.2 15.4a1.5 1.5 0 0 1 2.3-1.9L8 16',
  'ed-viewbox': 'M6 2v14a2 2 0 0 0 2 2h14M18 22V8a2 2 0 0 0-2-2H2',
  // ── toolbar ──
  'ed-dots-v': 'M12 5h.01M12 12h.01M12 19h.01',
  'ed-group': `M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2${rect(7, 7, 6, 5, 1)}${rect(11, 12, 6, 5, 1)}`,
  'ed-ungroup': `${rect(3, 3, 9, 8, 1)}${rect(12, 13, 9, 8, 1)}`,
  'ed-flip-h': 'M12 3v18M9 7 3 17h6zM15 7l6 10h-6z',
  'ed-flip-v': 'M3 12h18M7 9l10-6v6zM7 15l10 6v-6z',
  'ed-rot-cw': 'M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5',
  'ed-rot-ccw': 'M4 12a8 8 0 1 0 2.3-5.7M4 4v5h5',
  'ed-to-path': `M5 18C7 9 17 15 19 6${rect(2.5, 16.5, 4, 4)}${rect(17.5, 3.5, 4, 4)}`,
  'ed-apply-transform': 'M5 19 9 5h10l-4 14zM3 12h4M17 12h4',
  'ed-reset-transform': `M3 12a9 9 0 1 0 2.6-6.4L3 8M3 3v5h5${rect(9.5, 9.5, 5, 5)}`,
  'ed-align-left': `M4 3v18${rect(8, 6, 11, 4, 1)}${rect(8, 14, 7, 4, 1)}`,
  'ed-align-hcenter': `M12 3v18${rect(5, 6, 14, 4, 1)}${rect(8, 14, 8, 4, 1)}`,
  'ed-align-right': `M20 3v18${rect(5, 6, 11, 4, 1)}${rect(9, 14, 7, 4, 1)}`,
  'ed-align-top': `M3 4h18${rect(6, 8, 4, 11, 1)}${rect(14, 8, 4, 7, 1)}`,
  'ed-align-vmiddle': `M3 12h18${rect(6, 5, 4, 14, 1)}${rect(14, 8, 4, 8, 1)}`,
  'ed-align-bottom': `M3 20h18${rect(6, 5, 4, 11, 1)}${rect(14, 9, 4, 7, 1)}`,
  'ed-dist-h': `M3 4v16M21 4v16${rect(9, 7, 6, 10, 1)}`,
  'ed-dist-v': `M4 3h16M4 21h16${rect(7, 9, 10, 6, 1)}`,
  'ed-front': 'M4 20h16M4 16h16M12 12V3M8 7l4-4 4 4',
  'ed-forward': 'M4 20h16M12 16V5M8 9l4-4 4 4',
  'ed-backward': 'M4 4h16M12 8v11M8 15l4 4 4-4',
  'ed-back': 'M4 4h16M4 8h16M12 12v9M8 17l4 4 4-4',
  'ed-union': 'M12 6.8A6 6 0 1 0 12 17.2A6 6 0 1 0 12 6.8z',
  'ed-subtract': 'M12 6.8A6 6 0 1 0 12 17.2A6 6 0 0 1 12 6.8zM16 12h4',
  'ed-intersect': 'M12 6.8A6 6 0 0 1 12 17.2A6 6 0 0 1 12 6.8zM6.8 8.5A6 6 0 0 0 6.8 15.5M17.2 8.5A6 6 0 0 1 17.2 15.5',
  'ed-exclude': `${circle(9, 12, 6)}${circle(15, 12, 6)}M11 10l2 4M11 14l2-4`,
  'ed-divide': 'M11 6.8A6 6 0 1 0 11 17.2A6 6 0 0 1 11 6.8zM12 7.6A6 6 0 0 1 12 16.4A6 6 0 0 1 12 7.6zM13 6.8A6 6 0 1 1 13 17.2A6 6 0 0 0 13 6.8z',
  'ed-link': 'M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7',
  'ed-unlink': 'M18.8 13.4l1.7-1.7a5 5 0 0 0-7.1-7.1l-1.7 1.7M5.2 10.6l-1.7 1.7a5 5 0 0 0 7.1 7.1l1.7-1.7M8 2v3M2 8h3M16 22v-3M22 16h-3',
  'ed-code': 'M8 6l-6 6 6 6M16 6l6 6-6 6',
  'ed-node-smooth': `M3 18c4-9 14-9 18 0M5 8h14${rect(10.5, 6.5, 3, 3)}`,
  'ed-node-corner': `M3 19l9-12 9 12${rect(10.5, 4.5, 3, 3)}`,
  'ed-node-delete': `${rect(9, 9, 6, 6)}M3 12h6M15 12h6M5 5l14 14`,
  'ed-separate': 'M3 14l4-9 6 3-2 7zM15 12l6-2-1 8-6 1zM12 4l1.5-2M17 7l2-2',
  'ed-break-apart': `${rect(3, 3, 8, 8, 1.5)}${rect(13, 13, 8, 8, 1.5)}M15 3h6v6M3 15v6h6`,
  'ed-lasso': 'M5 15c-2-3 0-8 7-9s10 2 9 5-6 5-11 4M10 15c-2 1-2 3 0 4s1 2-1 3',
  'ed-duplicate': `${rect(8, 8, 13, 13, 2)}M4 16V5a2 2 0 0 1 2-2h11`,
  'ed-select-all': `M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2${rect(8, 8, 8, 8, 1)}`,
  'ed-fit': 'M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3M8 8h8v8H8z',
  'ed-fit-sel': `M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3${circle(12, 12, 3.5)}`,
  // ── docks ──
  'ed-dock': `${rect(3, 4, 18, 16, 2)}M3 14h18`,
  'ed-stop': rect(6, 6, 12, 12, 1.5),
  'ed-keyframe': 'M12 4l5 8-5 8-5-8z',
  'ed-fade': `${circle(12, 12, 8)}M12 4v16M14.5 5v14M17 6.5v11`,
  'ed-anim-move': 'M3 12h14M13 8l4 4-4 4M21 6v12',
  'ed-anim-scale': `${rect(3, 11, 10, 10, 1)}M13 11l8-8M15 3h6v6`,
  'ed-anim-colour': `${circle(12, 12, 9)}M12 3a9 9 0 0 0 0 18z`,
  'ed-caret-down': 'M7 10l5 5 5-5',
  'ed-caret-right': 'M10 7l5 5-5 5',
};
