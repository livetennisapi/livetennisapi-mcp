#!/usr/bin/env node
/**
 * The committed tools.manifest.json is what the built server lists, and it
 * ships the way consumers read it.
 *
 * Why (27 Dec 2026): the site, three extension READMEs and two listings typed
 * the tool count by hand, and it drifted to 24 and 12 while the server had 25.
 * They now read this file, so a stale file would spread a wrong number to all
 * of them at once. This fails until the file is regenerated:
 *
 *   npm run build && node scripts/emit-tools-manifest.mjs
 *
 * It checks five things:
 *   1. the committed file equals a fresh emit, byte for byte
 *   2. count, names and plans are well formed
 *   3. the npm package ships the file (package.json "files")
 *   4. the README tool table lists the same tools with the same plans
 *   5. the HTTP transport serves the same bytes at /tools.json
 *
 * Run: node test/manifest-fresh.mjs        (needs `npm run build` first, no network)
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { MANIFEST_PATH, PLANS, ROOT, describeDrift, emitManifest, renderManifest } from '../scripts/emit-tools-manifest.mjs';

const PORT = 8133;
const BASE = `http://127.0.0.1:${PORT}`;
const fail = (m) => { throw new Error(m); };
let child = null;
let stderr = '';

async function main() {
  // 1. Fresh emit against the committed bytes.
  const fresh = await emitManifest();
  const text = renderManifest(fresh);
  let committedText = '';
  try { committedText = readFileSync(MANIFEST_PATH, 'utf8'); } catch { fail('tools.manifest.json is missing. Run: npm run build && node scripts/emit-tools-manifest.mjs'); }
  if (committedText !== text) {
    let committed = null;
    try { committed = JSON.parse(committedText); } catch { /* differs everywhere */ }
    fail('tools.manifest.json differs from the server:\n  ' + describeDrift(committed, fresh).join('\n  ')
      + '\nRegenerate it: npm run build && node scripts/emit-tools-manifest.mjs');
  }

  // 2. Shape. A consumer prints `count`, so it must be the length of `tools`.
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  if (fresh.version !== pkg.version) fail(`manifest version ${fresh.version} is not package.json ${pkg.version}`);
  if (fresh.count !== fresh.tools.length) fail(`count ${fresh.count} but ${fresh.tools.length} tools`);
  if (!fresh.count) fail('the server lists no tools');
  for (const t of fresh.tools) {
    if (!/^[a-z][a-z0-9_]*$/.test(t.name)) fail(`odd tool name ${JSON.stringify(t.name)}`);
    if (!PLANS.includes(t.plan)) fail(`${t.name}: plan ${t.plan} is not one of ${PLANS.join(', ')}`);
  }

  // 3. The hosted install unpacks the npm tarball, so the file must be in it.
  if (!(pkg.files ?? []).includes('tools.manifest.json')) fail('package.json "files" does not ship tools.manifest.json');

  // 4. The README table is what the npm page shows. Same tools, same plans.
  //    The table writes NONE as an em dash, as it did before the manifest.
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const rows = new Map();
  for (const m of readme.matchAll(/^\| `([a-z][a-z0-9_]*)` \|[^\n]*\| ([A-Z]+|—) \|$/gm)) rows.set(m[1], m[2] === '—' ? 'NONE' : m[2]);
  const tableProblems = [];
  for (const t of fresh.tools) {
    if (!rows.has(t.name)) tableProblems.push(`${t.name}: not in the README tool table`);
    else if (rows.get(t.name) !== t.plan) tableProblems.push(`${t.name}: README says ${rows.get(t.name)}, the server says ${t.plan}`);
  }
  for (const name of rows.keys()) if (!fresh.tools.some((t) => t.name === name)) tableProblems.push(`${name}: in the README table, not listed by the server`);
  if (tableProblems.length) fail('README tool table:\n  ' + tableProblems.join('\n  '));

  // 5. /tools.json on the HTTP transport is the committed file itself.
  try {
    const stray = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(800) });
    if (stray.ok) fail(`port ${PORT} is already serving. Kill the stray process before running this test`);
  } catch (e) { if (e.message.startsWith('port ')) throw e; }
  child = spawn('node', ['dist/http.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), LIVETENNISAPI_BASE_URL: 'http://127.0.0.1:9' },
    stdio: ['ignore', 'inherit', 'pipe'],
  });
  child.stderr.on('data', (d) => { stderr += d; });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  const res = await fetch(`${BASE}/tools.json`);
  if (res.status !== 200) fail(`GET /tools.json answered ${res.status}`);
  if (!(res.headers.get('content-type') ?? '').startsWith('application/json')) fail(`/tools.json content-type ${res.headers.get('content-type')}`);
  if (res.headers.get('access-control-allow-origin') !== '*') fail('/tools.json lost the CORS header that browser readers need');
  const served = await res.text();
  if (served !== committedText) fail('/tools.json is not the committed tools.manifest.json');

  console.log(`OK - tools.manifest.json matches the server (${fresh.count} tools, ${fresh.version}) · shipped in the package · README table agrees · served at /tools.json`);
}

main()
  .then(() => shutdown(0))
  .catch((e) => {
    console.error('FAIL:', e.message);
    if (stderr) console.error('--- server stderr ---\n', stderr);
    shutdown(1);
  });

function shutdown(code) {
  child?.kill('SIGKILL');
  process.exit(code);
}
