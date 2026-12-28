#!/usr/bin/env node
/**
 * Write tools.manifest.json from the server's own tools/list.
 *
 * Why this exists (27 Dec 2026): the tool count was typed by hand in seven
 * repositories and several listing forms. The server had 25 tools while the
 * site said 24 and two listings said 12. Every page that prints a count now
 * reads this file instead, so the number has one source: the server.
 *
 * It starts the BUILT stdio server (dist/index.js, the binary npx users run)
 * with no API key, asks for tools/list through the MCP client, and writes
 *
 *   { "version": "<server version>", "count": <tools>, "tools": [{ "name", "title", "plan" }] }
 *
 * in the order the server lists them. `plan` is the lowest plan a tool answers
 * on: NONE (answers without a key), FREE, BASIC, PRO or ULTRA. It is read from
 * the plan sentence every tool description carries, so the manifest says what
 * the model is told. A description that names no plan, or two, stops the emit:
 * a new tool cannot ship without saying who can call it.
 *
 *   npm run build && node scripts/emit-tools-manifest.mjs     # write the file
 *   npm run build && node scripts/emit-tools-manifest.mjs --check
 *
 * --check writes nothing and exits 1 when the committed file differs from a
 * fresh emit. test/manifest-fresh.mjs runs the same comparison in CI.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const MANIFEST_PATH = join(ROOT, 'tools.manifest.json');
export const PLANS = ['NONE', 'FREE', 'BASIC', 'PRO', 'ULTRA'];

/**
 * The lowest plan a tool answers on, from its description.
 *
 * Every description ends with one plan sentence. "Requires the PRO plan
 * (serve_return requires ULTRA)" is PRO: the parenthesis names a field, not
 * the tool's gate. Throws when the sentence is missing or ambiguous.
 */
export function planOf(name, description) {
  const d = description ?? '';
  const found = new Set();
  if (/\bWorks with no key\b/.test(d)) found.add('NONE');
  if (/\bWorks on the FREE plan\b/.test(d)) found.add('FREE');
  for (const m of d.matchAll(/\bRequires the (BASIC|PRO|ULTRA) plan\b/g)) found.add(m[1]);
  if (found.size !== 1) {
    const why = found.size ? `names ${[...found].join(' and ')}` : 'names no plan';
    throw new Error(
      `${name}: its description ${why}. End it with exactly one of "Works with no key.", ` +
        '"Works on the FREE plan (no card needed).", or "Requires the BASIC|PRO|ULTRA plan."',
    );
  }
  return [...found][0];
}

/** Ask the built server for its tools and build the manifest object. */
export async function emitManifest() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const env = getDefaultEnvironment();
  // The list must not depend on a key, and an indexer sees exactly this.
  delete env.LIVETENNISAPI_KEY;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'dist', 'index.js')],
    env,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'emit-tools-manifest', version: pkg.version });
  await client.connect(transport);
  try {
    const server = client.getServerVersion();
    if (server?.version !== pkg.version) {
      throw new Error(
        `the built server reports ${server?.version ?? 'no version'} but package.json is ${pkg.version}. ` +
          'Rebuild, or align VERSION in src/server.ts.',
      );
    }
    const listed = [];
    let cursor;
    do {
      const page = await client.listTools(cursor ? { cursor } : {});
      listed.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);

    const names = listed.map((t) => t.name);
    const twice = names.filter((n, i) => names.indexOf(n) !== i);
    if (twice.length) throw new Error(`tools/list names a tool twice: ${twice.join(', ')}`);

    const tools = listed.map((t) => {
      const title = t.title ?? t.annotations?.title;
      if (!title) throw new Error(`${t.name}: no title`);
      return { name: t.name, title, plan: planOf(t.name, t.description) };
    });
    return { version: server.version, count: tools.length, tools };
  } finally {
    await client.close();
  }
}

/** The exact bytes written to disk: two-space JSON and one trailing newline. */
export function renderManifest(manifest) {
  return JSON.stringify(manifest, null, 2) + '\n';
}

/** Readable differences between two manifests, for a failing check. */
export function describeDrift(committed, fresh) {
  const out = [];
  if (committed?.version !== fresh.version) out.push(`version: committed ${committed?.version}, server ${fresh.version}`);
  if (committed?.count !== fresh.count) out.push(`count: committed ${committed?.count}, server ${fresh.count}`);
  const have = new Map((committed?.tools ?? []).map((t) => [t.name, t]));
  const want = new Map(fresh.tools.map((t) => [t.name, t]));
  for (const [name, t] of want) {
    const c = have.get(name);
    if (!c) out.push(`${name}: listed by the server, missing from the file`);
    else if (c.title !== t.title || c.plan !== t.plan) {
      out.push(`${name}: file has ${JSON.stringify({ title: c.title, plan: c.plan })}, server ${JSON.stringify({ title: t.title, plan: t.plan })}`);
    }
  }
  for (const name of have.keys()) if (!want.has(name)) out.push(`${name}: in the file, no longer listed by the server`);
  if (!out.length) out.push('same tools, different order or formatting');
  return out;
}

async function main() {
  const check = process.argv.includes('--check');
  const fresh = await emitManifest();
  const text = renderManifest(fresh);
  if (!check) {
    writeFileSync(MANIFEST_PATH, text);
    console.log(`wrote tools.manifest.json: ${fresh.count} tools, version ${fresh.version}`);
    return 0;
  }
  let committedText = '';
  try { committedText = readFileSync(MANIFEST_PATH, 'utf8'); } catch { /* reported below */ }
  if (committedText === text) {
    console.log(`tools.manifest.json is current: ${fresh.count} tools, version ${fresh.version}`);
    return 0;
  }
  let committed = null;
  try { committed = JSON.parse(committedText); } catch { /* an absent or broken file differs everywhere */ }
  console.error('tools.manifest.json differs from the server:\n  ' + describeDrift(committed, fresh).join('\n  '));
  console.error('Regenerate it: npm run build && node scripts/emit-tools-manifest.mjs');
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (err) => {
    console.error('emit-tools-manifest:', err.message);
    process.exit(1);
  });
}
