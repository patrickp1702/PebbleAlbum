/**
 * Extra 24×24 stroke glyphs for SVG Studio, same convention as Pebble's
 * src/components/ui/icons.ts (open strokes, round caps; drawn by StudioIcon).
 * Owned by the panels/ area. Names are prefixed `pn-` to stay unique across icon files.
 */
const circle = (cx: number, cy: number, r: number): string =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`;
const rect = (x: number, y: number, w: number, h: number, rx = 0): string =>
  rx === 0
    ? `M${x} ${y}h${w}v${h}h${-w}z`
    : `M${x + rx} ${y}h${w - 2 * rx}a${rx} ${rx} 0 0 1 ${rx} ${rx}v${h - 2 * rx}a${rx} ${rx} 0 0 1 ${-rx} ${rx}h${-(w - 2 * rx)}a${rx} ${rx} 0 0 1 ${-rx} ${-rx}v${-(h - 2 * rx)}a${rx} ${rx} 0 0 1 ${rx} ${-rx}z`;

export const PANELS_ICONS: Record<string, string> = {
  // panel strip
  'pn-fill': 'M12 3c3.6 4.6 6 7.6 6 10.5a6 6 0 0 1-12 0C6 10.6 8.4 7.6 12 3z',
  'pn-stroke': `${rect(4, 4, 16, 16, 3)}${rect(9, 9, 6, 6, 1)}`,
  'pn-composite': `${circle(9, 12, 6)}${circle(15, 12, 6)}`,
  'pn-ruler': 'M3 17 17 3l4 4L7 21zM7 13l2 2M10 10l2 2M13 7l2 2',
  'pn-comment': 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1.1-4.6A8 8 0 1 1 21 12z',
  'pn-outline': 'M4 5h8M8 12h12M8 19h12M5 5v14M5 12h3M5 19h3',
  'pn-defs': 'M12 3 4 7v10l8 4 8-4V7zM4 7l8 4 8-4M12 11v10',
  'pn-gear': `${circle(12, 12, 3)}M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1`,
  // paint types
  'pn-none': `${circle(12, 12, 8)}M6.3 17.7 17.7 6.3`,
  'pn-solid': `${rect(4, 4, 16, 16, 2)}${rect(8, 8, 8, 8, 1)}`,
  'pn-linear': `${rect(4, 4, 16, 16, 2)}M4 13l9-9M4 19 19 4M10 20l10-10`,
  'pn-radial': `${circle(12, 12, 9)}${circle(12, 12, 5)}${circle(12, 12, 1.2)}`,
  'pn-pattern': `${rect(4, 4, 6, 6)}${rect(14, 14, 6, 6)}M14 4h6v6M4 14h6v6`,
  // misc
  'pn-eyedrop': 'M14 5l5 5M4 20l1-4 9-9 3 3-9 9zM15.5 3.5a2.1 2.1 0 0 1 3 3L17 8l-3-3z',
  'pn-swap': 'M7 4v14M4 15l3 3 3-3M17 20V6M14 9l3-3 3 3',
  'pn-lock-on': `${rect(5, 11, 14, 9, 2)}M8 11V8a4 4 0 0 1 8 0v3`,
  'pn-lock-off': `${rect(5, 11, 14, 9, 2)}M8 11V8a4 4 0 0 1 7.5-2`,
  'pn-link': 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  'pn-star': 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z',
  'pn-spiral': 'M12 12a1 1 0 0 1 2 0 3 3 0 0 1-5 2 5 5 0 0 1 8-4 7 7 0 0 1-9 9',
  'pn-grid-lines': 'M4 4h16v16H4zM4 12h16M12 4v16',
  'pn-radial-rep': `${circle(12, 12, 2)}${circle(12, 5, 1.5)}${circle(18.1, 15.5, 1.5)}${circle(5.9, 15.5, 1.5)}`,
  'pn-array': `${rect(4, 4, 6, 6, 1)}${rect(14, 4, 6, 6, 1)}${rect(4, 14, 6, 6, 1)}${rect(14, 14, 6, 6, 1)}`,
  'pn-clip': `${rect(3, 3, 13, 13, 2)}${circle(15, 15, 6)}`,
  'pn-drag': 'M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01',
};
