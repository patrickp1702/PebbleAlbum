#!/usr/bin/env node
/**
 * sanitize-test.mjs — proves SVG Studio's sanitiser (electron/sanitize.ts, bundled on the
 * fly with esbuild; no Electron) removes the malicious cases and keeps legitimate content.
 *   node tools/svg-studio/test/sanitize-test.mjs
 */
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const studio = path.resolve(here, '..');
const cacheDir = path.resolve(studio, '../../node_modules/.cache/svg-studio-test');
await mkdir(cacheDir, { recursive: true });
const bundle = path.join(cacheDir, 'sanitize.bundle.mjs');
await build({ entryPoints: [path.join(studio, 'electron/sanitize.ts')], bundle: true, platform: 'node', format: 'esm', outfile: bundle, packages: 'external', logLevel: 'error' });
const { sanitizeSvg } = await import(pathToFileURL(bundle).href);

const S = (inner, attrs = '') => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10"${attrs}>${inner}</svg>`;
let pass = 0; let fail = 0;
function check(name, input, { absent = [], present = [], throws = false } = {}) {
  let out;
  try { out = sanitizeSvg(input); } catch (e) {
    if (throws) { pass++; console.log(`ok   ${name} (rejected: ${e.message.slice(0, 60)})`); return; }
    fail++; console.log(`FAIL ${name}: threw ${e.message}`); return;
  }
  if (throws) { fail++; console.log(`FAIL ${name}: expected rejection, got ${out}`); return; }
  const lower = out.toLowerCase();
  const bad = absent.filter((s) => lower.includes(s.toLowerCase()));
  const missing = present.filter((s) => !out.includes(s));
  if (bad.length || missing.length) { fail++; console.log(`FAIL ${name}: still has ${JSON.stringify(bad)} / lost ${JSON.stringify(missing)}\n     → ${out}`); }
  else { pass++; console.log(`ok   ${name}`); }
}

check('script element', S('<script>alert(1)</script><path d="M0 0h5v5z"/>'), { absent: ['<script', 'alert'], present: ['<path'] });
check('script in svg: prefix', `<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg:svg>`, { absent: ['script', 'alert'] });
check('CDATA script', S('<script><![CDATA[alert(1)]]></script>'), { absent: ['script', 'alert'] });
check('foreignObject', S('<foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)"/></body></foreignObject>'), { absent: ['foreignobject', 'onerror', '<img'] });
check('iframe/embed/object', S('<iframe src="https://evil"/><embed src="x.swf"/><object data="x"/>'), { absent: ['iframe', 'embed', 'object', 'evil'] });
check('onload on root', S('<rect width="5" height="5"/>', ' onload="alert(1)"'), { absent: ['onload', 'alert'], present: ['<rect'] });
check('onclick + ONMOUSEOVER', S('<rect onclick="x()" ONMOUSEOVER="y()" width="1" height="1"/>'), { absent: ['onclick', 'onmouseover'], present: ['<rect'] });
check('external <a> unwrapped', S('<a href="https://evil.example"><circle r="2"/></a>'), { absent: ['<a', 'evil'], present: ['<circle'] });
check('javascript: <a> unwrapped', S('<a xlink:href="javascript:alert(1)"><circle r="2"/></a>'), { absent: ['javascript', '<a'], present: ['<circle'] });
check('local <a> kept', S('<a href="#c"><circle id="c" r="2"/></a>'), { present: ['<a href="#c"', '<circle'] });
check('entity-hidden javascript', S('<a href="jav&#x09;ascript:alert(1)"><circle r="2"/></a>'), { absent: ['ascript', '<a'], present: ['<circle'] });
check('external image href', S('<image href="https://evil/x.png" width="1" height="1"/><image xlink:href="file:///etc/passwd"/>'), { absent: ['evil', 'file:', 'passwd'], present: ['<image'] });
check('svg data URL image', S('<image href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="/>'), { absent: ['data:image/svg'] });
check('png data URL kept', S('<image href="data:image/png;base64,iVBORw0KGgo=" width="1" height="1"/>'), { present: ['data:image/png;base64,iVBORw0KGgo='] });
check('external use', S('<use href="https://evil/sprite.svg#a"/><use xlink:href="other.svg#b"/>'), { absent: ['evil', 'other.svg'] });
check('local use kept', S('<defs><path id="p" d="M0 0h1v1z"/></defs><use href="#p"/>'), { present: ['href="#p"'] });
check('fill url external', S('<rect fill="url(https://evil/x.svg#g)" width="1" height="1"/>'), { absent: ['evil'] });
check('fill url local kept', S('<defs><linearGradient id="g"/></defs><rect fill="url(#g)" width="1" height="1"/>'), { present: ['url(#g)'] });
check('style attr url + expression', S('<rect style="fill:url(#g);background:url(http://evil/x);width:expression(alert(1))" width="1" height="1"/>'), { absent: ['evil', 'expression'], present: ['fill:url(#g)'] });
check('style element @import + url', S('<style>@import url(https://evil/x.css); .a{fill:red;background:url("http://evil/y.png")} .b{fill:url(#g)}</style>'), { absent: ['@import', 'evil'], present: ['fill:red', 'url(#g)'] });
check('javascript in style', S('<rect style="background:url(javascript:alert(1))" width="1" height="1"/>'), { absent: ['javascript'] });
check('animate href', S('<a href="#x"><set attributeName="href" to="javascript:alert(1)"/><animate attributeName="xlink:href" values="javascript:alert(1)"/><circle id="x" r="1"/></a>'), { absent: ['javascript', '<set', '<animate'], present: ['<circle'] });
check('animate onclick', S('<rect width="1" height="1"><set attributeName="onclick" to="alert(1)"/></rect>'), { absent: ['<set', 'alert'] });
check('animate fill kept', S('<rect width="1" height="1"><animate attributeName="opacity" values="0;1" dur="1s"/></rect>'), { present: ['<animate'] });
check('doctype + entities', `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]>${S('<text>hi</text>')}`, { absent: ['doctype', 'entity'], present: ['<text>hi</text>'] });
check('xml-stylesheet PI', `<?xml-stylesheet href="https://evil/x.css"?>${S('<rect width="1" height="1"/>')}`, { absent: ['evil', 'xml-stylesheet'] });
check('xml:base', S('<g xml:base="https://evil/"><use href="#a"/></g>'), { absent: ['xml:base', 'evil'] });
check('not svg', '<html><body>hi</body></html>', { throws: true });
check('garbage', 'not xml at all <<<', { throws: true });
// ── Audit additions (Dec 15): bypasses verified against Chromium's CSS/XML parsers ──
check('prefixed svg-ns <s:style>', `<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:style>@import url(https://evil/x.css); rect{fill:url(https://evil/y)}</s:style></svg>`, { absent: ['@import', 'evil'] });
check('xhtml-ns <h:style>', `<svg xmlns="http://www.w3.org/2000/svg" xmlns:h="http://www.w3.org/1999/xhtml"><h:style>@import "https://evil/x.css";</h:style></svg>`, { absent: ['@import', 'evil'] });
check('@import split by CDATA', S('<style>@imp<![CDATA[ort "https://evil/x.css";]]></style>'), { absent: ['evil'] });
check('@import split by comment', S('<style>@imp<!---->ort "https://evil/x.css";</style>'), { absent: ['evil'] });
check('CSS non-hex escape @imp\\ort', S('<style>@imp\\ort "https://evil/x.css";</style>'), { absent: ['evil'] });
check('CSS non-hex escape u\\rl( in sheet', S('<style>.a{mask-image:u\\rl(https://evil/m.png)}</style>'), { absent: ['evil'] });
check('CSS non-hex escape u\\rl( in style attr', S('<rect style="mask-image:u\\rl(https://evil/m.png)" width="1" height="1"/>'), { absent: ['evil'], present: ['<rect'] });
check('image-set() bare string URL (attr)', S('<rect style="mask-image:image-set(\'https://evil/m.png\' 1x)" width="1" height="1"/>'), { absent: ['evil'] });
check('-webkit-image-set() bare string URL (sheet)', S('<style>svg{background-image:-webkit-image-set("https://evil/b.png" 1x)}</style>'), { absent: ['evil'] });
check('<set attributeName="xml:base">', S('<g><set attributeName="xml:base" to="https://evil/"/></g>'), { absent: ['evil', 'xml:base'] });
check('onbegin on animation', S('<rect width="1" height="1"><animate attributeName="opacity" values="0;1" dur="1s" onbegin="alert(1)"/></rect>'), { absent: ['onbegin', 'alert'], present: ['<animate'] });
check('<set href> on <image>', S('<image width="1" height="1"><set attributeName="href" to="https://evil/x.png"/></image>'), { absent: ['evil', '<set'] });
check('&#106;avascript: href', S('<a href="&#106;avascript:alert(1)"><circle r="1"/></a>'), { absent: ['avascript', '<a'], present: ['<circle'] });
check('UPPERCASE <SCRIPT>/<FOREIGNOBJECT>', S('<SCRIPT>alert(1)</SCRIPT><FOREIGNOBJECT><x/></FOREIGNOBJECT>'), { absent: ['script', 'foreignobject', 'alert'] });
check('@font-face external src', S('<style>@font-face{font-family:x;src:url(https://evil/f.woff)}</style>'), { absent: ['evil'] });
// Functional: legit content the editor can author must survive a save.
check('animateMotion kept (editor authors it)', S('<rect width="1" height="1"><animateMotion dur="1s" path="M0 0L5 5"/></rect>'), { present: ['<animateMotion'] });
check('Illustrator entity namespaces open', `<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [<!ENTITY ns_svg "http://www.w3.org/2000/svg">]><svg xmlns="&ns_svg;" width="10" height="10"><rect width="5" height="5"/></svg>`, { present: ['<rect'] });
check('animateMotion mpath external href dropped', S('<path id="p" d="M0 0L5 5"/><rect width="1" height="1"><animateMotion dur="1s"><mpath href="https://evil/p.svg#q"/></animateMotion></rect>'), { absent: ['evil'], present: ['<animateMotion', '<mpath'] });
check('animateMotion local mpath kept', S('<path id="p" d="M0 0L5 5"/><rect width="1" height="1"><animateMotion dur="1s"><mpath href="#p"/></animateMotion></rect>'), { present: ['href="#p"'] });
check('<set attributeName="svg:href"> prefixed', S('<a href="#c"><set attributeName="x:href" to="javascript:alert(1)"/><circle id="c" r="1"/></a>'), { absent: ['javascript', '<set'] });
check('entity with markup value not expanded', `<!DOCTYPE svg [<!ENTITY x "<script>alert(1)</script>">]><svg xmlns="http://www.w3.org/2000/svg"><text>&x;</text></svg>`, { throws: true });
check('entity with javascript: value not expanded', `<!DOCTYPE svg [<!ENTITY x "javascript:alert(1)">]><svg xmlns="http://www.w3.org/2000/svg"><a href="&x;"><circle r="1"/></a></svg>`, { throws: true });
check('style attr quoted https string', S('<rect style="fill:red;cursor:\'https://evil/c.cur\'" width="1" height="1"/>'), { absent: ['evil'], present: ['fill:red'] });
check('legit font-family string kept', S('<text style="font-family:\'Playfair Display\', serif;fill:#333">Hi</text>'), { present: ['Playfair Display', 'fill:#333'] });
check('legit <style> kept', S('<style>.a{fill:#B8934F;stroke:url(#g)}</style><rect class="a" width="1" height="1"/>'), { present: ['fill:#B8934F', 'url(#g)'] });

check('gold art untouched', S('<defs><linearGradient id="gold-a" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8C6A32"/></linearGradient></defs><path fill="url(#gold-a)" fill-rule="evenodd" d="M0 0h5v5z"/>'), { present: ['url(#gold-a)', '#8C6A32', 'fill-rule="evenodd"', 'd="M0 0h5v5z"'] });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
