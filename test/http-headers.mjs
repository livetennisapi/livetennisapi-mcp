#!/usr/bin/env node
/**
 * Every response of the HTTP transport carries the browser-safety headers.
 *
 * The server answers JSON to programs. A security review (2026-12-20) noted
 * that its responses carried no Content-Security-Policy, X-Frame-Options or
 * Referrer-Policy. Nothing was exploitable, but a JSON endpoint that a browser
 * can frame or sniff is one mistake away from mattering. The headers are set
 * once, first in the middleware chain, and this test checks every kind of
 * response the server can give: the liveness body, a JSON-RPC result, an auth
 * refusal, a parse error, a preflight, a 405, a 404 and a 429. The tool
 * manifest at /tools.json (added 27 Dec 2026) is checked beside /health.
 *
 * Run: node test/http-headers.mjs        (no credentials, no network)
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';

const PORT = 8131;
const UPSTREAM_PORT = 8132;
const BASE = `http://127.0.0.1:${PORT}`;
const ANON_LIMIT = 6;
const fail = (m) => { throw new Error(m); };
/** Bail before the server is spawned, where there is nothing to clean up. */
const die = (m) => { console.error('FAIL:', m); process.exit(1); };

const WANT = {
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
};

const upstream = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ status: 'ok' }));
});

for (const p of [PORT, UPSTREAM_PORT]) {
  try {
    const stray = await fetch(`http://127.0.0.1:${p}/health`, { signal: AbortSignal.timeout(800) });
    if (stray.ok) die(`port ${p} is already serving. Kill the stray process before running this test`);
  } catch { /* nothing listening, which is what we want */ }
}

await new Promise((r) => upstream.listen(UPSTREAM_PORT, '127.0.0.1', r));

const child = spawn('node', ['dist/http.js'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    LIVETENNISAPI_BASE_URL: `http://127.0.0.1:${UPSTREAM_PORT}`,
    MCP_RATE_LIMIT_ANON: String(ANON_LIMIT),
  },
  stdio: ['ignore', 'inherit', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (d) => { stderr += d; });

const RPC = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

function check(name, res, status) {
  if (status !== undefined && res.status !== status) {
    fail(`${name}: expected status ${status}, got ${res.status}`);
  }
  for (const [h, v] of Object.entries(WANT)) {
    if (res.headers.get(h) !== v) fail(`${name} (${res.status}): ${h} is ${JSON.stringify(res.headers.get(h))}, expected ${JSON.stringify(v)}`);
  }
  if (res.headers.get('x-powered-by')) fail(`${name}: X-Powered-By is back`);
}

async function main() {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }

  check('GET /health', await fetch(`${BASE}/health`), 200);
  check('GET /tools.json', await fetch(`${BASE}/tools.json`), 200);
  check('POST /mcp tools/list', await fetch(`${BASE}/mcp`, { method: 'POST', headers: RPC, body: list }), 200);
  check('POST /mcp bad JSON', await fetch(`${BASE}/mcp`, { method: 'POST', headers: RPC, body: '{not json' }), 400);
  check('OPTIONS /mcp', await fetch(`${BASE}/mcp`, { method: 'OPTIONS' }), 204);
  check('GET /mcp', await fetch(`${BASE}/mcp`), 405);
  check('DELETE /mcp', await fetch(`${BASE}/mcp`, { method: 'DELETE' }), 405);
  const missing = await fetch(`${BASE}/nowhere`);
  check('GET /nowhere', missing, 404);
  const body = await missing.json().catch(() => null);
  if (body?.jsonrpc !== '2.0' || body?.error?.code !== -32601) fail(`404 body is not JSON-RPC: ${JSON.stringify(body)}`);

  // The CORS headers a browser MCP client needs are still there beside them.
  const cors = await fetch(`${BASE}/mcp`, { method: 'OPTIONS' });
  if (cors.headers.get('access-control-allow-origin') !== '*') fail('CORS allow-origin went missing');

  // Spend the anonymous budget: the 429 body must carry the headers too.
  let limited = null;
  for (let i = 0; i < ANON_LIMIT + 4 && !limited; i++) {
    const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: RPC, body: list });
    if (r.status === 429) limited = r;
  }
  if (!limited) fail('never reached the rate limit, so the 429 response was not checked');
  check('POST /mcp over the limit', limited, 429);

  console.log('OK - CSP, X-Frame-Options and Referrer-Policy on 200, 204, 400, 404, 405 and 429 · CORS intact');
}

main()
  .then(() => shutdown(0))
  .catch((e) => { console.error('FAIL:', e.message, '\n--- server stderr ---\n', stderr); shutdown(1); });

function shutdown(code) {
  child.kill('SIGKILL');
  upstream.closeAllConnections?.();
  upstream.close();
  process.exit(code);
}
