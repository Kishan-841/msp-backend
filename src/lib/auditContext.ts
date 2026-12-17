import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request, Response, NextFunction } from 'express';

// Who is doing the current request — read by the audit log (lib/prisma.ts) without passing the
// user through every service. Set per request; `authenticate` / the integration key fill in actor.

export interface AuditActor {
  id: string | null;
  name: string;
  email?: string | null;
  role: string; // UserRole, or SYSTEM / API
}

export interface AuditContext {
  actor?: AuditActor;
  ip?: string;
  userAgent?: string;
  skip?: boolean; // internal housekeeping that shouldn't appear in the log
}

const storage = new AsyncLocalStorage<AuditContext>();
const byRequest = new WeakMap<Request, AuditContext>();

export const auditContext = () => storage.getStore();

/** Every request gets its own context. Stream-based middleware (body parsers, multer) runs
 *  `next` from a stream callback, which drops it — use this again after them; it re-enters the
 *  request's existing context (actor included). */
export function auditContextMiddleware(req: Request, _res: Response, next: NextFunction) {
  let ctx = byRequest.get(req);
  if (!ctx) {
    ctx = { ip: req.ip, userAgent: req.get('user-agent')?.slice(0, 300) };
    byRequest.set(req, ctx);
  }
  storage.run(ctx, next);
}

export function setAuditActor(actor: AuditActor) {
  const store = storage.getStore();
  if (store) store.actor = actor;
}

/** Runs `fn` without recording its writes (e.g. upgrading a password hash on login) */
export function withoutAudit<T>(fn: () => Promise<T>): Promise<T> {
  return storage.run({ ...(storage.getStore() ?? {}), skip: true }, fn);
}

// ── Request trail ─────────────────────────────────────────────────────────────
// Besides record changes (lib/auditCapture.ts) the system log keeps:
//  • failed / blocked actions — any write that was refused (403 no permission, 400 validation,
//    409 conflict, 5xx), and any request refused for lack of permission — with the message shown
//  • downloads & exports — CSV exports, attached files, PO documents
// Plain page reads aren't logged (that would bury the log). Sign-in failures are logged by auth.

const SKIP = /^\/api\/v1\/(auth|notifications|tasks|health)/; // own logging / background polling
const DOWNLOAD = /^\/api\/v1\/(attachments\/[^/]+\/download|purchase-orders\/[^/]+\/document)/;

export function auditRequestMiddleware(req: Request, res: Response, next: NextFunction) {
  const started = Date.now();
  const path = req.originalUrl.split('?')[0];
  if (SKIP.test(path)) return next();

  // keep the message the user was shown when something is refused
  const json = res.json.bind(res);
  res.json = (body: unknown) => {
    if (res.statusCode >= 400 && body && typeof body === 'object' && 'message' in body) {
      res.locals.auditError = String((body as { message: unknown }).message);
    }
    return json(body);
  };

  res.on('finish', () => {
    const ctx = byRequest.get(req);
    if (!ctx?.actor) return; // not signed in (expired token etc.) — nothing to attribute
    const status = res.statusCode;
    const write = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
    const csv = req.query.format === 'csv';
    void (async () => {
      const { recordEvent } = await import('../services/audit.service.js');
      await storage.run(ctx, async () => {
        if (status >= 400 && (write || status === 403 || status >= 500)) {
          await recordEvent('API', status === 403 ? 'BLOCKED' : 'FAILED', {
            meta: {
              request: `${req.method} ${path}`,
              status,
              reason: res.locals.auditError ?? null,
              ms: Date.now() - started,
            },
          });
        } else if (status < 400 && req.method === 'GET' && (csv || DOWNLOAD.test(path))) {
          const disposition = String(res.getHeader('content-disposition') ?? '');
          const file = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1];
          await recordEvent('EXPORT', csv ? 'EXPORT' : 'DOWNLOAD', {
            entityLabel: file ? decodeURIComponent(file) : path.replace('/api/v1/', ''),
            meta: { request: `GET ${req.originalUrl}`, file: file ? decodeURIComponent(file) : null },
          });
        }
      });
    })().catch((err) => console.error('Audit log write failed', err));
  });
  next();
}
