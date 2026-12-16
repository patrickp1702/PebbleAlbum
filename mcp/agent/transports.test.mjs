// node mcp/agent/transports.test.mjs — Album agent transports without network or a browser:
// the API transport against a fake fetch (request shapes, key never in errors) and the MCP
// transport against a tiny fake stdio chat server (chatId follow-up, 'pending' polling, images).
import assert from 'node:assert/strict';
import { ApiChatTransport, McpChatTransport } from './transports.mjs';
import { normaliseSettings } from './settings.mjs';

const KEY = 'sk-test-SECRET-abcdef123456';
const fakeFetch = (handler) => async (url, init) => {
  const r = await handler(url, JSON.parse(init.body), init.headers);
  return { ok: r.status === 200, status: r.status, statusText: 'x', text: async () => JSON.stringify(r.body) };
};

// ── API: Gemini ──
{
  let seen;
  const t = new ApiChatTransport({ provider: 'gemini', model: 'gemini-flash-latest', apiKey: KEY }, fakeFetch((url, body) => {
    seen = { url, body };
    return { status: 200, body: { candidates: [{ content: { parts: [{ text: '{"done":true,"summary":"ok"}' }] } }] } };
  }));
  const r = await t.send({ text: 'hi', images: [{ data: 'AAAA', mime: 'image/jpeg' }], apiMessages: [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }] });
  assert.equal(r.text, '{"done":true,"summary":"ok"}');
  assert.match(seen.url, /\/v1beta\/models\/gemini-flash-latest:generateContent\?key=/);
  assert.deepEqual(seen.body.contents.map((c) => c.role), ['user', 'model', 'user']);
  assert.deepEqual(seen.body.contents[2].parts[1], { inline_data: { mime_type: 'image/jpeg', data: 'AAAA' } });
  const bad = new ApiChatTransport({ provider: 'gemini', model: 'm', apiKey: KEY }, fakeFetch((url) => ({ status: 400, body: { error: { message: `API key not valid: ${KEY} at ${url}` } } })));
  await assert.rejects(bad.send({ text: 'x' }), (e) => { assert.ok(!e.message.includes(KEY), e.message); assert.match(e.message, /API error 400/); return true; });
  console.log('ok - api gemini: contents history + inline image; key scrubbed from errors');
}
// ── API: OpenAI ──
{
  let seen;
  const t = new ApiChatTransport({ provider: 'openai', model: 'gpt-x', apiKey: KEY }, fakeFetch((url, body, headers) => {
    seen = { url, body, headers };
    return { status: 200, body: { choices: [{ message: { content: '{"ask":"?"}' } }] } };
  }));
  const r = await t.send({ text: 'hi', images: [{ data: 'BBBB' }] });
  assert.equal(r.text, '{"ask":"?"}');
  assert.equal(seen.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(seen.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(seen.body.messages[0].content[1].image_url.url, 'data:image/jpeg;base64,BBBB');
  assert.deepEqual(seen.body.response_format, { type: 'json_object' });
  console.log('ok - api openai: chat/completions, bearer auth, image_url data URL');
}

// ── MCP: a fake TabBridge-like chat server over stdio ──
const SERVER = `
let n = 0; let flaky = 0; let polls = 0; const rl = require('readline').createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const box = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
rl.on('line', (l) => { const m = JSON.parse(l); if (m.id === undefined) return;
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { serverInfo: { name: 'fake' } } });
  if (m.method !== 'tools/call') return send({ jsonrpc: '2.0', id: m.id, result: {} });
  const { name, arguments: a } = m.params; n += 1;
  if (name === 'Fake__image') return send({ jsonrpc: '2.0', id: m.id, result: box({ status: 'ok', chatId: a.chatId, text: 'saw ' + (1 + (a.images || []).length) + ' image(s); imageTool=' + a.imageTool + ' first=' + a.image.slice(0, 22) }) });
  if (a.prompt === undefined && a.chatId === 'c-lost') { polls += 1; return send(polls === 1 ? { jsonrpc: '2.0', id: m.id, error: { code: 1, message: 'showed no reply' } } : { jsonrpc: '2.0', id: m.id, result: box({ status: 'ok', chatId: 'c-lost', text: polls < 4 ? 'the  OLD reply' : 'the new reply' }) }); }
  if (a.prompt === undefined) return send({ jsonrpc: '2.0', id: m.id, result: box({ status: 'ok', chatId: a.chatId, chatUrl: 'u/' + a.chatId, text: 'final after polling' }) });
  if (a.prompt === 'slow') return send({ jsonrpc: '2.0', id: m.id, result: box({ status: 'pending', chatId: 'c-9', text: '' }) });
  if (a.prompt === 'flaky' || a.prompt === 'dead') { flaky += 1; if (a.prompt === 'dead' || flaky === 1) return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'Tool script failed in the domain tab: Gemini: Gemini took the prompt but showed no reply' }], isError: true } }); }
  if (a.prompt === 'lost') { polls = 0; return send({ jsonrpc: '2.0', id: m.id, error: { code: 1, message: 'Gemini took the prompt but showed no reply' } }); }
  if (a.prompt === 'timeout') { flaky += 1; return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'TabBridge: nothing answered in 90 s' }], isError: true } }); }
  if (a.prompt === 'count') return send({ jsonrpc: '2.0', id: m.id, result: box({ status: 'ok', chatId: 'c-1', text: String(flaky) }) });
  if (a.prompt === 'fail') return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'Gemini tab is hidden' }], isError: true } });
  send({ jsonrpc: '2.0', id: m.id, result: box({ status: 'ok', chatId: a.chatId || 'c-1', chatUrl: 'u/c-1', text: 'echo ' + a.prompt }) });
});`;
{
  const s = normaliseSettings({ transport: 'mcp', mcp: { server: 'fake', chatTool: 'Fake__chat', imageTool: 'Fake__image', imageToolArgs: { imageTool: false, output: 'none' } } });
  const t = new McpChatTransport(s.mcp, { name: 'fake', command: process.execPath, args: ['-e', SERVER], env: {} });
  try {
    const a = await t.send({ text: 'hello' });
    assert.deepEqual([a.text, a.chatId, a.chatUrl], ['echo hello', 'c-1', 'u/c-1']);
    const b = await t.send({ text: 'slow', chatId: 'c-1' });
    assert.deepEqual([b.text, b.chatId, b.chatUrl], ['final after polling', 'c-9', 'u/c-9']);
    const c = await t.send({ text: 'look', chatId: 'c-1', images: [{ data: 'AAAA' }, { data: 'BBBB' }] });
    assert.equal(c.text, 'saw 2 image(s); imageTool=false first=data:image/jpeg;base64');
    await assert.rejects(t.send({ text: 'fail' }), /Gemini tab is hidden/);
    // "showed no reply" without a chat: wait, send once more; a second failure is final
    t.resendWaitMs = 300;
    const t0 = Date.now(); assert.equal((await t.send({ text: 'flaky' })).text, 'echo flaky'); assert.ok(Date.now() - t0 >= 290);
    assert.equal((await t.send({ text: 'count' })).text, '2');
    await assert.rejects(t.send({ text: 'dead' }), /showed no reply/); assert.equal((await t.send({ text: 'count' })).text, '4', 'sent twice, not more');
    // a connector time-out is never resent
    await assert.rejects(t.send({ text: 'timeout' }), /nothing answered/); assert.equal((await t.send({ text: 'count' })).text, '5');
    // with a chat: poll it; the chat's OLD reply does not count as the new one
    const statuses = [];
    const lost = await t.send({ text: 'lost', chatId: 'c-lost', lastReply: 'the OLD reply' }, (s) => statuses.push(s));
    assert.deepEqual([lost.text, lost.chatId, statuses.length], ['the new reply', 'c-lost', 4]);
    await assert.rejects(t.send({ text: 'lost', chatId: 'c-lost', lastReply: null }), /showed no reply/); // an unread answer may be in the chat: don't guess
    console.log('ok - mcp: "showed no reply" → polled in a chat (the old reply is not taken for the new one), resent once without one; time-outs are not');
    console.log('ok - mcp: chat id continued, pending → polled with only the chat id, images via the image tool, tool errors surface');
  } finally { t.close(); }
}
console.log('\ntransport tests passed');
