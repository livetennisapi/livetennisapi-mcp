#!/usr/bin/env node
/**
 * Streamable-HTTP entry point — a MULTI-TENANT host for the same tools.
 *
 * Why this file exists at all: directories like Smithery can only introspect a
 * server they can reach over HTTP. A local stdio bundle is opaque to them, so
 * it lists with no capabilities.
 *
 * The security property that makes it safe
 * ----------------------------------------
 * The stdio server reads ONE key from the environment into ONE long-lived
 * client. Exposing that binary over HTTP would serve every anonymous caller on
 * the operator's key, at the operator's tier — a silent, permanent giveaway of
 * paid data.
 *
 * So here the key is per-request and nothing is shared:
 *
 *   - Every request builds its OWN `createServer(callerKey)`, whose client and
 *     tool closures exist only for that request.
 *   - The transport runs STATELESS (`sessionIdGenerator: undefined`), so there
 *     is no session map that could hand one caller another's server.
 *   - Both are closed when the response closes.
 *
 * There is deliberately no fallback to `process.env.LIVETENNISAPI_KEY`. A
 * missing caller key yields a server with an empty key — which every tool
 * already handles by explaining how to get one — rather than quietly borrowing
 * the operator's credentials. That fallback is exactly the bug this file exists
 * to avoid, so it must never be added "for convenience".
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type Request, type Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

import { bearerToken } from './auth.js';
import { jsonRpcErrorHandler } from './http-errors.js';
import { VERSION, createServer } from './server.js';

const PORT = Number(process.env.PORT ?? 8081);
const HOST = process.env.HOST ?? '127.0.0.1';
const BASE_URL = process.env.LIVETENNISAPI_BASE_URL;

/** Read a positive integer from the environment, ignoring anything unusable. */
function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

// Requests per minute, per caller. Tunable without a rebuild so these can be
// tightened during an incident, and so the tests can drive the limiter to
// exhaustion in a handful of requests instead of hundreds.
const ANON_LIMIT = envInt('MCP_RATE_LIMIT_ANON', 60);
const KEYED_LIMIT = envInt('MCP_RATE_LIMIT_KEYED', 300);

/**
 * Pull the caller's key off the request.
 *
 * Accepts the same shapes the REST API does, so a user needs to learn only one
 * convention: `Authorization: Bearer …`, `X-API-Key: …`, or `?token=` /
 * `?api_key=` for clients that cannot set headers.
 *
 * Never falls back to the process environment — see the file header.
 */
function callerKey(req: Request): string {
  const bearer = bearerToken(req.get('authorization') ?? '');
  if (bearer !== null) return bearer;

  const header = req.get('x-api-key');
  if (header) return header.trim();

  const q = req.query.token ?? req.query.api_key;
  if (typeof q === 'string') return q.trim();

  return '';
}

const app = express();

// Express names itself in an X-Powered-By header on every response. No client
// needs it.
app.disable('x-powered-by');

// Every response from this server is JSON for a program, never a page. If a
// browser ends up on one anyway, these three headers tell it to load nothing,
// to refuse being framed and to send no referrer onward. First in the chain,
// so the 429, the preflight 204 and the error bodies carry them too.
app.use((_req, res, next) => {
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// This process listens on loopback only and is reached through a Cloudflare
// tunnel, so the ONLY peer is cloudflared on 127.0.0.1. Trusting just the
// loopback hop lets `req.ip` resolve to the real client via X-Forwarded-For,
// while a forged header from outside cannot reach us to begin with. Never
// widen this to `true` — that would let anyone set their own rate-limit key.
app.set('trust proxy', 'loopback');

// Parsed on the /mcp route only, after the rate limiter, so a body that fails
// to parse still counts against the caller's budget.
const jsonBody = express.json({ limit: '1mb' });

/**
 * Bucket a caller for rate limiting.
 *
 * Keyed by API key when there is one, so two users behind one NAT (or one
 * corporate proxy) do not throttle each other, and one abusive key cannot spend
 * an innocent neighbour's budget.
 *
 * The key is HASHED. This map is long-lived process memory that ends up in heap
 * dumps and, if a limiter error is ever logged, in log lines — neither is a
 * place a customer's credential should be sitting. A hash buckets identically
 * without being able to give the secret back.
 *
 * With no key we fall back to IP. `ipKeyGenerator` is what normalises IPv6 to
 * its /64 — a single v6 host is routinely handed 2^64 addresses, so keying on
 * the raw address would let one machine trivially mint a fresh bucket per
 * request and bypass the limit entirely.
 */
function limiterKey(req: Request): string {
  const key = callerKey(req);
  if (key) return `k:${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
  return `ip:${ipKeyGenerator(req.ip ?? '')}`;
}

// Anonymous callers are indexers and browsers doing `initialize` + `tools/list`
// — cheap, and none of it touches the Live Tennis API. Authenticated callers get
// a far higher ceiling because the API enforces their real quota per key and
// per tier; this limit exists only to stop one client saturating the process.
const limiter = rateLimit({
  windowMs: 60_000,
  limit: (req: Request) => (callerKey(req) ? KEYED_LIMIT : ANON_LIMIT),
  keyGenerator: limiterKey,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  // Answer in the protocol the caller is speaking; an MCP client shown a stray
  // HTML error page reports something misleading, not "slow down".
  handler: (_req, res) =>
    res.status(429).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Rate limit exceeded. Retry shortly, or send an API key for a higher limit.' },
      id: null,
    }),
});

// Browser clients need CORS, and `mcp-session-id` must be exposed or the
// Streamable-HTTP client cannot read it. Wildcard origin with no credentials:
// authentication is the caller's own key, never a cookie.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, X-API-Key, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Max-Age', '86400');
    res.sendStatus(204);
    return;
  }
  next();
});

// Liveness only. Deliberately says nothing about keys or tiers.
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', server: 'livetennisapi-mcp', version: VERSION });
});

/**
 * The shipped tools.manifest.json, or null when this install cannot vouch for it.
 *
 * Added 27 Dec 2026. The site and the listings printed a tool count typed by
 * hand, and it read 24 and 12 while this server had 25. They now read this
 * file. scripts/emit-tools-manifest.mjs writes it from tools/list, and CI fails
 * when the committed copy differs from a fresh emit.
 *
 * A file from another version would state another server's tools, so it is
 * not served. The route is then absent and answers the JSON-RPC 404.
 */
function loadToolsManifest(): string | null {
  try {
    const text = readFileSync(new URL('../tools.manifest.json', import.meta.url), 'utf8');
    const manifest = JSON.parse(text) as { version?: unknown };
    if (manifest.version === VERSION) return text;
    console.error(`tools.manifest.json is for ${String(manifest.version)}, not ${VERSION}. /tools.json is off.`);
  } catch (err) {
    console.error(`tools.manifest.json is unreadable, /tools.json is off: ${(err as Error).message}`);
  }
  return null;
}

// The tool list as a file, read once at start. Public like tools/list itself.
const TOOLS_MANIFEST = loadToolsManifest();
if (TOOLS_MANIFEST !== null) {
  app.get('/tools.json', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.type('application/json').send(TOOLS_MANIFEST);
  });
}

// Directory ownership proof. Glama verifies that whoever controls this domain
// is the maintainer by fetching this file and matching the email against their
// account — the same pattern as a DNS TXT record, but over HTTP.
//
// The address comes from the environment rather than the source, because this
// repository is public and a maintainer's address baked into it is a spam
// target for anyone reading the code. The route simply does not exist unless an
// operator sets the variable, so a self-hoster never accidentally serves ours.
const MAINTAINER_EMAIL = process.env.MCP_MAINTAINER_EMAIL?.trim();
if (MAINTAINER_EMAIL) {
  app.get('/.well-known/glama.json', (_req, res) => {
    res.json({
      $schema: 'https://glama.ai/mcp/schemas/connector.json',
      maintainers: [{ email: MAINTAINER_EMAIL }],
    });
  });
}

app.post('/mcp', limiter, jsonBody, async (req: Request, res: Response) => {
  const id = randomUUID().slice(0, 8);
  // One server + one transport per request, bound to this caller's key alone.
  const server = createServer(callerKey(req), BASE_URL);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  res.on('close', () => {
    // Order matters: close the transport first so in-flight writes stop before
    // the server tears its handlers down.
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error(`[${id}] request failed:`, err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  }
});

// Stateless mode supports POST only; answer the others honestly rather than
// letting them 404 as if the endpoint did not exist.
const notAllowed = (_req: Request, res: Response) =>
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed. This endpoint is stateless; use POST.' },
    id: null,
  });
app.get('/mcp', notAllowed);
app.delete('/mcp', notAllowed);

// Any other path. Express's own 404 is an HTML page, and it replaces the
// Content-Security-Policy set above with its own, which has no
// frame-ancestors. A JSON body keeps the answer in one format and the headers
// as set.
app.use((_req: Request, res: Response) => {
  res.status(404).json({
    jsonrpc: '2.0',
    error: { code: -32601, message: 'Not found. The MCP endpoint is POST /mcp.' },
    id: null,
  });
});

// Last, so it receives every error the routes and the body parser raise.
app.use(jsonRpcErrorHandler);

const httpServer = app.listen(PORT, HOST, () => {
  console.error(`livetennisapi-mcp ${VERSION} (streamable-http) listening on ${HOST}:${PORT}`);
});

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    httpServer.close(() => process.exit(0));
  });
}
