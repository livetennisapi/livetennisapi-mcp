#!/usr/bin/env node
/**
 * Errors on the HTTP transport come back as JSON-RPC, with no stack trace and
 * no X-Powered-By header.
 *
 * Express's fallback error page prints the stack unless NODE_ENV=production.
 * The server is started here with NODE_ENV=development on purpose, so these
 * checks hold even on a host where the unit's NODE_ENV=production is missing.
 *
 * Part 1 drives the real server (dist/http.js) with bodies that fail in the
 * body parser. Part 2 mounts the same error handler on a bare Express app with
 * a route that throws, because no request to the real server reaches the 500
 * path.
 *
 * Run: node test/http-errors.mjs        (needs `npm run build` first, no network)
 */

import { spawn } from 'node:child_process';

import express from 'express';

import { INTERNAL_ERROR, PARSE_ERROR, jsonRpcErrorHandler } from '../dist/http-errors.js';

const PORT = 8129;
const BASE = `http://127.0.0.1:${PORT}`;
// Throws rather than exiting, so failure unwinds into main()'s catch and runs
// shutdown(). An exit() here would strand the spawned server on the test port.
const fail = (m) => { throw new Error(m); };
/** Bail before the server is spawned, where there is nothing to clean up. */
const die = (m) => { console.error('FAIL:', m); process.exit(1); };

const PARSE_ERROR_TEXT = '{"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error"},"id":null}';

try {
  const stray = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(800) });
  if (stray.ok) die(`port ${PORT} is already serving. Kill the stray process before running this test`);
} catch { /* nothing listening, which is what we want */ }

const child = spawn('node', ['dist/http.js'], {
  env: {
    ...process.env,
    NODE_ENV: 'development',
    PORT: String(PORT),
    // Nothing here calls a tool, so nothing should go upstream. If something
    // does, it goes to a closed local port and not to the real API.
    LIVETENNISAPI_BASE_URL: 'http://127.0.0.1:9',
  },
  stdio: ['ignore', 'inherit', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (d) => { stderr += d; });

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

/** POST a raw body to /mcp and return status, headers and the body as text. */
async function post(body, headers = MCP_HEADERS) {
  const res = await fetch(`${BASE}/mcp`, { method: 'POST', headers, body });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

/**
 * What must never be in an error body: a stack frame, a module path, the
 * working directory, an HTML page or the parser's own error name.
 */
function assertNothingLeaks(label, text) {
  const leaks = [
    [/\bat .+:\d+:\d+/, 'a stack frame'],
    [/node_modules/, 'a node_modules path'],
    [process.cwd(), 'the working directory'],
    [/<html|<!DOCTYPE/i, 'an HTML page'],
    [/SyntaxError|PayloadTooLargeError|UnsupportedMediaTypeError/, "the parser's error name"],
  ];
  for (const [pattern, what] of leaks) {
    const hit = typeof pattern === 'string' ? text.includes(pattern) : pattern.test(text);
    if (hit) fail(`${label}: the body contains ${what}: ${text.slice(0, 300)}`);
  }
}

function assertNoPoweredBy(label, headers) {
  const v = headers.get('x-powered-by');
  if (v !== null) fail(`${label}: X-Powered-By is still sent (${v})`);
}

function assertJsonRpcError(label, r, status, code) {
  if (r.status !== status) fail(`${label}: status ${r.status}, expected ${status}: ${r.text.slice(0, 300)}`);
  if (!(r.headers.get('content-type') ?? '').startsWith('application/json')) {
    fail(`${label}: content-type is ${r.headers.get('content-type')}, expected JSON`);
  }
  let body;
  try { body = JSON.parse(r.text); } catch { fail(`${label}: body is not JSON: ${r.text.slice(0, 300)}`); }
  if (body.jsonrpc !== '2.0' || body.id !== null || body.error?.code !== code || typeof body.error?.message !== 'string') {
    fail(`${label}: not the JSON-RPC error expected (code ${code}): ${r.text}`);
  }
  if (Object.keys(body).sort().join() !== 'error,id,jsonrpc' || Object.keys(body.error).sort().join() !== 'code,message') {
    fail(`${label}: the error object carries extra fields: ${r.text}`);
  }
  assertNothingLeaks(label, r.text);
  assertNoPoweredBy(label, r.headers);
}

async function partOne() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) break; } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 100));
  }

  // 1. Malformed JSON gets exactly the JSON-RPC parse error, with 400.
  for (const [label, body] of [
    ['truncated object', '{"jsonrpc":"2.0","id":1,'],
    ['bare brace', '{'],
    ['not JSON at all', '{bad json'],
  ]) {
    const r = await post(body);
    assertJsonRpcError(`malformed body (${label})`, r, 400, -32700);
    if (r.text !== PARSE_ERROR_TEXT) fail(`malformed body (${label}): got ${r.text}, expected ${PARSE_ERROR_TEXT}`);

    // The parser runs after the limiter and after CORS. A browser client can
    // read the error, and the request counted against the caller's budget.
    if (r.headers.get('access-control-allow-origin') !== '*') {
      fail(`malformed body (${label}): no CORS header, so a browser client cannot read the error`);
    }
    if (!r.headers.get('ratelimit')) {
      fail(`malformed body (${label}): no RateLimit header, so the body was parsed before the limiter ran`);
    }
  }
  if (JSON.stringify(PARSE_ERROR) !== PARSE_ERROR_TEXT) fail(`exported PARSE_ERROR drifted: ${JSON.stringify(PARSE_ERROR)}`);

  // 2. Other body-parser errors keep their 4xx status, still as JSON-RPC.
  const tooLarge = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', pad: 'x'.repeat(1_100_000) }));
  assertJsonRpcError('body over 1mb', tooLarge, 413, -32000);

  const charset = await post('{}', { ...MCP_HEADERS, 'content-type': 'application/json; charset=latin1' });
  assertJsonRpcError('unsupported charset', charset, 415, -32000);

  // 3. No X-Powered-By anywhere: success, refusal, preflight, liveness, 404.
  const ok = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
  if (ok.status !== 200) fail(`tools/list returned ${ok.status}, expected 200`);
  assertNoPoweredBy('tools/list', ok.headers);

  const checks = [
    ['GET /health', fetch(`${BASE}/health`)],
    ['GET /mcp', fetch(`${BASE}/mcp`)],
    ['OPTIONS /mcp', fetch(`${BASE}/mcp`, { method: 'OPTIONS' })],
    ['GET /no-such-path', fetch(`${BASE}/no-such-path`)],
  ];
  for (const [label, pending] of checks) {
    const res = await pending;
    await res.arrayBuffer();
    assertNoPoweredBy(label, res.headers);
  }

  // 4. The process is still serving after all of that.
  const health = await fetch(`${BASE}/health`);
  if (!health.ok) fail(`/health returned ${health.status} after the error requests`);
}

async function partTwo() {
  const SECRET = '/opt/secret-install-path/lib/thing.js';
  const app = express();
  app.disable('x-powered-by');
  app.get('/throws', () => { throw new Error(`boom at ${SECRET}`); });
  app.get('/throws-string', () => { throw `bare string ${SECRET}`; });
  app.get('/throws-500', () => { throw Object.assign(new Error(SECRET), { status: 503, expose: false }); });
  app.use(jsonRpcErrorHandler);

  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  // The handler logs 500s on the server. Capture that, so the test can check
  // it happened and the run output stays readable.
  const logged = [];
  const realError = console.error;
  console.error = (...args) => { logged.push(args); };
  try {
    for (const path of ['/throws', '/throws-string', '/throws-500']) {
      const res = await fetch(base + path);
      const r = { status: res.status, headers: res.headers, text: await res.text() };
      assertJsonRpcError(`route ${path}`, r, 500, -32603);
      if (r.text !== JSON.stringify(INTERNAL_ERROR)) fail(`route ${path}: got ${r.text}, expected the fixed internal error`);
      if (r.text.includes('secret-install-path')) fail(`route ${path}: the error's own text reached the client`);
    }
  } finally {
    console.error = realError;
    server.close();
  }
  if (logged.length !== 3 || !logged.every((args) => /^\[[0-9a-f]{8}\] unhandled error:$/.test(String(args[0])))) {
    fail(`expected 3 server-side log lines with an id, got ${JSON.stringify(logged.map((a) => String(a[0])))}`);
  }
}

async function main() {
  await partOne();
  await partTwo();
  console.log('OK - malformed JSON gets the JSON-RPC parse error (400) · 413 and 415 as JSON-RPC · '
    + 'thrown errors give a generic 500 · no stack, no X-Powered-By · CORS and limiter run before the parser');
}

main()
  .then(() => shutdown(0))
  .catch((e) => { console.error('FAIL:', e.message, '\n--- server stderr ---\n', stderr); shutdown(1); });

function shutdown(code) {
  child.kill('SIGKILL');
  process.exit(code);
}
