/**
 * skills.test.mjs — `node mcp/skills.test.mjs`
 * The skill tools of the real server: root skill, "Use when" lines, sections, and that every
 * skill/section the root skill names exists (a wrong name would send an agent nowhere).
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioMcpClient } from './enhance/mcpClient.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const home = await mkdtemp(path.join(os.tmpdir(), 'pebble-skills-'));
const c = new StdioMcpClient({ name: 'pebble', command: process.execPath, args: [path.join(here, 'pebble-mcp-server.mjs')], env: { PEBBLE_HOME: home } });
const call = async (n, a = {}) => { const r = await c.callTool(n, a, 20000); return { err: !!r.isError, text: r.content.map((b) => b.text || '').join('\n') }; };
try {
  await c.start();
  const skills = JSON.parse((await call('list_skills')).text);
  assert.equal(skills[0].name, 'pebble-root');
  for (const s of skills) assert.ok(s.useWhen && s.title, `${s.name} needs a title and a "> Use when:" line`);

  const guide = (await call('pebble_guide')).text;
  assert.match(guide, /# Root skill/);
  for (const s of skills) assert.ok(guide.includes(`- ${s.name}: `), `${s.name} missing from pebble_guide`);

  const names = new Set(skills.map((s) => s.name));
  for (const m of guide.matchAll(/`(pebble-[a-z-]+)`(?: section "([^"]+)")?/g)) {
    assert.ok(names.has(m[1]), `root skill names unknown skill ${m[1]}`);
    if (m[2]) assert.equal((await call('read_skill', { name: m[1], section: m[2] })).err, false, `${m[1]} has no section "${m[2]}"`);
  }
  // Every document can be read completely: the first page + each listed section.
  for (const s of skills) {
    const first = await call('read_skill', { name: s.name });
    assert.ok(!first.err && first.text.length < 14000, `${s.name}: ${first.text.length} chars`);
    const rest = /This document is long[\s\S]*?:\n([\s\S]+)$/.exec(first.text)?.[1];
    for (const l of rest ? rest.split('\n') : []) {
      const r = await call('read_skill', { name: s.name, section: l.replace(/^- /, '') });
      assert.ok(!r.err && r.text.length < 14000, `${s.name} / ${l}`);
    }
  }
  assert.equal((await call('read_skill', { name: 'nope' })).err, true);
  assert.equal((await call('read_skill', { name: '../../package' })).err, true);
  assert.equal((await call('read_skill', { name: 'pebble-design', section: 'nope' })).err, true);
  console.log(`skills tests passed (${skills.length} skills; pebble_guide ${guide.length} chars)`);
} finally { c.close(); await rm(home, { recursive: true, force: true }); }
