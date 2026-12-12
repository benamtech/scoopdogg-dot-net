import type { IncomingMessage, ServerResponse } from 'node:http';

export type ApiRequest = IncomingMessage & { body?: unknown };
export type ApiResponse = ServerResponse;

/**
 * A request the caller got wrong, carrying the status the route should answer with. A malformed
 * body used to reach `input.name` and come back as a 500; a 4xx is what it is (b8-fix F10).
 */
export class HttpError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export function sendJson(res: ApiResponse, status: number, payload: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

/** Reads a JSON body with a hard byte cap, so a huge POST cannot exhaust the function. */
export async function readJsonBody(req: ApiRequest, limitBytes = 256 * 1024) {
  if (req.body && typeof req.body === 'object') return req.body as Record<string, unknown>;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > limitBytes) throw new HttpError('Request body is too large.', 413);
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError('Send the request as JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError('Send the request as a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Never let a driver message, a stack, or a phone number reach a customer's screen.
 * The customer gets one reviewed sentence; the detail goes to the server log.
 */
export function safeError(scope: string, error: unknown) {
  const name = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[api:${scope}]`, { name, message: message.replace(/\+?\d[\d\s().-]{6,}\d/g, '[redacted-phone]').slice(0, 200) });
}
