/**
 * The last middleware on the HTTP transport. Every error that reaches Express
 * leaves as a JSON-RPC error object, in the protocol the caller is speaking.
 *
 * Express's own fallback is an HTML page, and outside NODE_ENV=production that
 * page prints the error's stack. The deploy unit sets NODE_ENV=production, but
 * what a client sees must not depend on how the process was started.
 *
 *   - A body that is not valid JSON gets the JSON-RPC parse error with 400.
 *   - Any other 4xx the body parser raises (too large, unsupported charset or
 *     encoding) keeps its status. The message is the plain HTTP reason phrase,
 *     never the error's own text.
 *   - Anything else is a 500 with a fixed message. The error is logged here,
 *     under a short id, and nothing from it goes into the response.
 *
 * It is a module of its own so test/http-errors.mjs can mount it on a bare
 * Express app and drive the 500 path, which no request to the real server can
 * reach.
 */

import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';

import type { NextFunction, Request, Response } from 'express';

export const PARSE_ERROR = {
  jsonrpc: '2.0',
  error: { code: -32700, message: 'Parse error' },
  id: null,
} as const;

export const INTERNAL_ERROR = {
  jsonrpc: '2.0',
  error: { code: -32603, message: 'Internal server error' },
  id: null,
} as const;

/** The 4xx status a body-parser (http-errors) error carries, or null. */
function clientStatus(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) return null;
  const { status, statusCode } = err as { status?: unknown; statusCode?: unknown };
  const s = typeof status === 'number' ? status : statusCode;
  return typeof s === 'number' && Number.isInteger(s) && s >= 400 && s < 500 ? s : null;
}

export function jsonRpcErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  // Part of a response already went out, so a JSON body can no longer follow
  // it. Express's default handler closes the connection, which is the only
  // clean end left.
  if (res.headersSent) {
    next(err);
    return;
  }

  const status = clientStatus(err);
  if (status === 400 && (err as { type?: unknown }).type === 'entity.parse.failed') {
    res.status(400).json(PARSE_ERROR);
    return;
  }
  if (status !== null) {
    res.status(status).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: STATUS_CODES[status] ?? 'Bad Request' },
      id: null,
    });
    return;
  }

  const id = randomUUID().slice(0, 8);
  console.error(`[${id}] unhandled error:`, err);
  res.status(500).json(INTERNAL_ERROR);
}
