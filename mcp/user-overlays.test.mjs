// node mcp/user-overlays.test.mjs — sanitiser regression test (also checks the TS copy has identical rules).
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { sanitizeUserSvg } from './user-overlays.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const wrap = (inner, attrs = '') => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10" ${attrs}>${inner}</svg>`;
const bad = {
  script: wrap('<script>alert(1)</script>'),
  prefixedScript: wrap('<x:script xmlns:x="http://www.w3.org/2000/svg">alert(1)</x:script>'),
  prefixedForeign: wrap('<X:foreignObject xmlns:X="http://www.w3.org/2000/svg"/>'),
  onload: wrap('<rect/>', 'onload="x()"'),
  setHref: wrap('<a><set attributeName="href" to="https://evil.example/"/></a>'),
  animXlink: wrap('<a><animate attributeName="xlink:href" values="https://e/"/></a>'),
  animateTransform: wrap('<a><animateMotion attributeName=\'xml:base\' to="https://e/"/></a>'),
  extHref: wrap('<image href="https://evil.example/a.png"/>'),
  cssEscImport: wrap('<style>@imp\\ort "https://e/x.css";</style><rect/>'),
  cssEscUrl: wrap('<rect style="fill:u\\rl(https://e/x)"/>'),
  imageSet: wrap('<rect style="fill:image-set(url(#a) 1x)"/>'),
  entity: '<!DOCTYPE svg [<!ENTITY x "y">]>' + wrap('<rect/>'),
};
for (const [k, v] of Object.entries(bad)) assert.equal(sanitizeUserSvg(v), null, `should reject ${k}`);
const good = {
  gradient: wrap('<defs><linearGradient id="g"><stop offset="0" stop-color="#B8934F"/><stop offset="1" stop-color="#E6D3A3"/></linearGradient></defs><path d="M0 0L10 10" fill="url(#g)" style="opacity:.8"/><animate attributeName="opacity" values="0;1"/>'),
  style: wrap('<style>.a{fill:#fff}</style><rect class="a"/>'),
};
for (const [k, v] of Object.entries(good)) assert.ok(sanitizeUserSvg(v), `should accept ${k}`);
const lib = process.env.PEBBLE_LIBRARY_DIR;
if (lib) {
  for (const f of ['corners/test_rose.svg', 'frames/test_frame.svg']) assert.ok(sanitizeUserSvg(fs.readFileSync(path.join(lib, f), 'utf-8')), `should accept ${f}`);
  assert.equal(sanitizeUserSvg(fs.readFileSync(path.join(lib, 'corners/evil.svg'), 'utf-8')), null);
}
for (const f of fs.readdirSync(path.join(HERE, '..', 'assets', 'overlays')).filter((x) => x.endsWith('.svg'))) {
  assert.ok(sanitizeUserSvg(fs.readFileSync(path.join(HERE, '..', 'assets', 'overlays', f), 'utf-8')), `built-in ${f} should be accepted`);
}
// TS copy: same rule lines.
const rules = (src) => src.split('\n').map((l) => l.trim()).filter((l) => /\.test\(|matchAll\(|includes\(/.test(l)).map((l) => l.replace(/\s+/g, ''));
const ts = fs.readFileSync(path.join(HERE, '..', 'electron/ipc/overlays.ipc.ts'), 'utf-8');
const mjs = fs.readFileSync(path.join(HERE, 'user-overlays.mjs'), 'utf-8');
const sec = (s) => s.slice(s.indexOf('sanitizeUserSvg'), s.indexOf('scanDir'));
const norm = (l) => l.replace(/:string/g, '');
assert.deepEqual(rules(sec(ts)).map(norm), rules(sec(mjs)).map(norm), 'TS and MJS sanitiser rules differ');
console.log('user-overlays sanitiser: all checks passed');
