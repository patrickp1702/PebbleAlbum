#!/usr/bin/env node
/**
 * cdp.mjs — tiny Chrome-DevTools-Protocol driver for SVG Studio QA (no dependencies;
 * Node 22's global WebSocket). The app must run with STUDIO_DEBUG_PORT=<port>.
 *
 *   node cdp.mjs <port> shot <out.png>            screenshot of the window
 *   node cdp.mjs <port> eval '<js expression>'    evaluate in the page (awaits promises, prints JSON)
 *   node cdp.mjs <port> click <x> <y> [shift|meta|alt]
 *   node cdp.mjs <port> dblclick <x> <y>
 *   node cdp.mjs <port> drag <x1> <y1> <x2> <y2> [steps] [shift|alt]
 *   node cdp.mjs <port> key <Key> [meta|shift|ctrl|alt]   e.g. key z meta · key Delete · key Escape
 *   node cdp.mjs <port> type '<text>'
 *   node cdp.mjs <port> size <w> <h>              set the viewport (device metrics)
 */
import { writeFileSync } from 'node:fs';

const [port, cmd, ...args] = process.argv.slice(2);
if (!port || !cmd) { console.error('usage: cdp.mjs <port> <cmd> …'); process.exit(2); }

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = targets.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
if (!page) { console.error('no page target'); process.exit(1); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0; const pending = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
const send = (method, params = {}) => new Promise((res, rej) => {
  const i = ++id; pending.set(i, (d) => (d.error ? rej(new Error(JSON.stringify(d.error))) : res(d.result)));
  ws.send(JSON.stringify({ id: i, method, params }));
});
const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
const mods = (s) => (s ? s.split('+').reduce((a, k) => a | (MOD[k] || 0), 0) : 0);
const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x: +x, y: +y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });

try {
  if (cmd === 'shot') {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(args[0], Buffer.from(r.data, 'base64'));
    console.log(args[0]);
  } else if (cmd === 'eval') {
    const r = await send('Runtime.evaluate', { expression: args[0], awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) { console.error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); process.exit(1); }
    console.log(JSON.stringify(r.result.value, null, 1));
  } else if (cmd === 'click' || cmd === 'dblclick') {
    const [x, y, m] = args; const modifiers = mods(m);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: +x, y: +y, modifiers });
    await mouse('mousePressed', x, y, { modifiers });
    await mouse('mouseReleased', x, y, { modifiers });
    if (cmd === 'dblclick') {
      await mouse('mousePressed', x, y, { modifiers, clickCount: 2 });
      await mouse('mouseReleased', x, y, { modifiers, clickCount: 2 });
    }
  } else if (cmd === 'drag') {
    const [x1, y1, x2, y2, stepsArg, m] = args; const steps = +(stepsArg || 12); const modifiers = mods(m);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: +x1, y: +y1, modifiers });
    await mouse('mousePressed', x1, y1, { modifiers });
    for (let i = 1; i <= steps; i++) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: +x1 + ((x2 - x1) * i) / steps, y: +y1 + ((y2 - y1) * i) / steps, button: 'left', buttons: 1, modifiers });
    }
    await mouse('mouseReleased', x2, y2, { modifiers });
  } else if (cmd === 'key') {
    const [key, m] = args; const modifiers = mods(m);
    const code = key.length === 1 ? `Key${key.toUpperCase()}` : key;
    const text = key.length === 1 && !(modifiers & (MOD.meta | MOD.ctrl)) ? key : undefined;
    const vk = { Delete: 46, Backspace: 8, Escape: 27, Enter: 13, Tab: 9, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 }[key] ?? key.toUpperCase().charCodeAt(0);
    await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, text, modifiers, windowsVirtualKeyCode: vk });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers, windowsVirtualKeyCode: vk });
  } else if (cmd === 'type') {
    await send('Input.insertText', { text: args[0] });
  } else if (cmd === 'size') {
    await send('Emulation.setDeviceMetricsOverride', { width: +args[0], height: +args[1], deviceScaleFactor: 1, mobile: false });
  } else { console.error(`unknown command ${cmd}`); process.exit(2); }
} finally { ws.close(); }
