/**
 * sanitize.ts — the SVG safety pass every SVG goes through before SVG Studio saves,
 * exports, adds to Pebble or stores it in the library (and the `studio:sanitize` channel).
 *
 * svgo parses the document (it never fetches anything) and a custom plugin walks the
 * tree. Removed:
 *   • <script>, <foreignObject>, <iframe>, <embed>, <object>, <handler>, <listener>,
 *     audio/video/canvas, and animations that target href / event attributes
 *   • every on* attribute, xml:base
 *   • href / xlink:href unless "#id" or data:image/(png|jpeg|gif|webp)
 *   • attribute values with javascript:/vbscript:/data:text, or url(…) to anything but #id
 *   • style attributes / <style> text: @import, url(…) not to #id, expression(), behavior,
 *     -moz-binding (only the offending declarations go)
 *   • <!DOCTYPE> (and with it every entity declaration), processing instructions
 *   • <a> without a local #href is unwrapped (children kept)
 * No Electron imports (runs in the trace worker and in plain-node tests).
 */
import { optimize } from 'svgo';

interface XNode { type: string; name?: string; attributes?: Record<string, string>; children?: XNode[]; value?: string }

const DROP_ELEMENTS = new Set([
  'script', 'foreignobject', 'iframe', 'embed', 'object', 'handler', 'listener', 'audio', 'video', 'canvas',
  'html', 'body', 'frame', 'frameset', 'meta', 'link', 'base',
]);
/** Animations that name a target attribute (animateMotion has none: it is kept; its <mpath href> obeys the href rule). */
const ANIMATIONS = new Set(['animate', 'set', 'animatetransform', 'animatecolor']);
const localName = (name: string | undefined): string => {
  const full = String(name || '').toLowerCase();
  return full.includes(':') ? full.slice(full.lastIndexOf(':') + 1) : full; // <svg:script>, <h:style>
};
const SAFE_DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp)[;,]/i;
const BAD_SCHEME = /(java|vb)script\s*:|data\s*:\s*text\/|livescript\s*:/i;

/** Decode the entity/escape tricks used to hide schemes ("jav&#x09;ascript:", "\\6a avascript"). */
function normalise(v: string): string {
  return v
    .replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCodePoint(parseInt(h, 16) || 32))
    .replace(/&#(\d+);?/g, (_, d) => String.fromCodePoint(parseInt(d, 10) || 32))
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, h) => String.fromCodePoint(parseInt(h, 16) || 32))
    .replace(/[\u0000- \u007f-\u009f]+/g, '');
}

function isLocalRef(u: string): boolean { return /^#[^\s"'()]*$/.test(u.trim()); }

/** Every url(...) in a value points to a local #id. */
function urlsAreLocal(v: string): boolean {
  const re = /url\s*\(\s*(['"]?)(.*?)\1\s*\)/gi;
  let m: RegExpExecArray | null;
  let found = false;
  while ((m = re.exec(v))) { found = true; if (!isLocalRef(m[2])) return false; }
  if (!found && /url\s*\(/i.test(v)) return false; // malformed url( … — refuse
  return true;
}

function cssIsUnsafe(decl: string): boolean {
  // CSS escapes (\6a, \o …) can hide anything — no legitimate drawing needs them here.
  if (decl.includes('\\')) return true;
  const n = normalise(decl).toLowerCase();
  return BAD_SCHEME.test(n)
    || /expression\s*\(|behavior\s*:|-moz-binding|@import|image-set\s*\(|(^|[^a-z-])image\s*\(|cross-fade\s*\(|element\s*\(/.test(n)
    // A quoted string that looks like a URL ("https://…", "file:…") — fetchable without url().
    || /(["'])[^"']*(:|\/\/)[^"']*\1/.test(n)
    || !urlsAreLocal(n);
}

/** Clean a CSS declaration list (style="…"): drop unsafe declarations. */
export function cleanStyleAttr(css: string): string {
  return css.split(';').map((d) => d.trim()).filter((d) => d && !cssIsUnsafe(d)).join(';');
}

/** Clean a stylesheet (<style>): drop @import rules and unsafe declarations. */
export function cleanStylesheet(css: string): string {
  if (css.includes('\\')) return ''; // escapes can rebuild @import / url( — drop the sheet
  let s = css.replace(/@import[^;]*;?/gi, '').replace(/@namespace[^;]*;?/gi, '');
  s = s.replace(/\{([^{}]*)\}/g, (_, body: string) => `{${cleanStyleAttr(body)}}`);
  // Anything unsafe left outside a block (malformed CSS) → drop the whole sheet.
  return cssIsUnsafe(s.replace(/\{[^{}]*\}/g, '{}')) ? '' : s;
}

function cleanElement(el: XNode): void {
  const attrs = el.attributes || {};
  const tag = localName(el.name);
  for (const name of Object.keys(attrs)) {
    const lname = name.toLowerCase();
    const raw = attrs[name];
    const v = normalise(raw);
    if (lname.startsWith('on') || lname === 'xml:base' || lname === 'formaction') { delete attrs[name]; continue; }
    if (lname === 'href' || lname.endsWith(':href') || lname === 'src') {
      const t = v.trim();
      if (!(isLocalRef(t) || SAFE_DATA_IMAGE.test(t))) delete attrs[name];
      continue;
    }
    if (lname === 'style') {
      const c = cleanStyleAttr(raw);
      if (c) attrs[name] = c; else delete attrs[name];
      continue;
    }
    if (BAD_SCHEME.test(v) || /@import/i.test(v) || !urlsAreLocal(v)) delete attrs[name];
  }
  if (tag === 'style') {
    // One sheet from ALL text + CDATA children (a rule can be split across them), cleaned, as one text node.
    const css = (el.children || []).filter((c) => c.type === 'text' || c.type === 'cdata').map((c) => c.value || '').join('');
    const clean = cleanStylesheet(css);
    el.children = clean.trim() ? [{ type: 'text', value: clean }] : [];
  }
}

function walk(parent: XNode): void {
  const out: XNode[] = [];
  for (const node of parent.children || []) {
    if (node.type === 'doctype' || node.type === 'instruction') continue;
    if (node.type !== 'element') { out.push(node); continue; }
    const tag = localName(node.name);
    if (DROP_ELEMENTS.has(tag)) continue;
    if (ANIMATIONS.has(tag)) {
      const target = String(node.attributes?.attributeName || node.attributes?.attributename || '').toLowerCase().trim();
      const t = localName(target);
      if (!t || t.includes('href') || t.startsWith('on') || t === 'style' || t === 'base' || t === 'src' || target.startsWith('xml:')) continue;
    }
    cleanElement(node);
    walk(node);
    if (tag === 'a') {
      const href = node.attributes?.href ?? node.attributes?.['xlink:href'];
      if (!href || !isLocalRef(href)) { out.push(...(node.children || [])); continue; }
    }
    out.push(node);
  }
  parent.children = out;
}

/**
 * Sanitise SVG markup. Throws when it is not a parseable SVG document.
 * `pretty` = indented output (saved files); default compact.
 */
export function sanitizeSvg(svg: string, opts: { pretty?: boolean } = {}): string {
  if (typeof svg !== 'string' || !svg.trim()) throw new Error('Empty SVG.');
  if (svg.length > 60 * 1024 * 1024) throw new Error('SVG is too large (over 60 MB).');
  let text = svg.replace(/^﻿/, '');
  // Illustrator declares namespace URIs as entities (<!ENTITY ns_svg "http://www.w3.org/2000/svg">,
  // xmlns="&ns_svg;"). Expand ONLY simple entities whose value is an http(s) URI (no markup,
  // no '&', so nothing recursive); every other entity is dropped with the DOCTYPE.
  const doctype = /<!DOCTYPE[^[>]*(\[[\s\S]*?\])?\s*>/i.exec(text);
  const nsEntities = new Map<string, string>();
  if (doctype?.[1]) {
    for (const m of doctype[1].matchAll(/<!ENTITY\s+([A-Za-z_][\w.-]*)\s+(["'])(https?:\/\/[^"'<>&%\s]{1,200})\2\s*>/g)) nsEntities.set(m[1], m[3]);
  }
  // DOCTYPE (with its internal entity subset) goes before parsing: no other entity expansion at all.
  text = text.replace(/<!DOCTYPE[^[>]*(\[[\s\S]*?\])?\s*>/gi, '');
  if (nsEntities.size) text = text.replace(/&([A-Za-z_][\w.-]*);/g, (m, n: string) => nsEntities.get(n) ?? m);
  const pre = text;
  let rootOk = false;
  const plugin = {
    name: 'studioSanitize',
    fn: () => ({
      root: {
        enter: (root: XNode) => {
          walk(root);
          const first = (root.children || []).find((c) => c.type === 'element');
          rootOk = !!first && localName(first.name) === 'svg';
        },
      },
    }),
  };
  let data: string;
  try {
    data = optimize(pre, {
      multipass: false,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      plugins: [plugin as any],
      js2svg: opts.pretty ? { pretty: true, indent: 2 } : { pretty: false },
    }).data;
  } catch (e) {
    throw new Error(`Not a valid SVG: ${String((e as Error)?.message || e).split('\n')[0].slice(0, 200)}`);
  }
  if (!rootOk) throw new Error('Not an SVG document (the root element must be <svg>).');
  return data;
}
