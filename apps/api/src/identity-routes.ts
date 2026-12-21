import { randomUUID } from 'node:crypto';
import express, { type Request, type Response, type NextFunction } from 'express';
import type { Database } from '../../../packages/storage/src/postgres.js';
import { CatalogError, catalogCommand, listCatalog } from '../../../packages/storage/src/catalog.js';
import { CommandError } from '../../../packages/storage/src/command.js';
import { PropertyScopeError } from '../../../packages/storage/src/scope.js';
import { identityTransaction } from '../../../packages/identity/src/transaction.js';
import { requireStoreAdmin, authenticate, logout, selectProperty, sessionView } from '../../../packages/identity/src/sessions.js';
import { changeAccess, claimInvite, invite, staff } from '../../../packages/identity/src/staff.js';
import { recover } from '../../../packages/identity/src/recovery.js';
import { choiceVersion, IdentityError, uid } from '../../../packages/identity/src/types.js';

type Endpoint = (req: Request, res: Response) => Promise<void>;

export function identityRoutes(db: Database, origin: string, catalogDb?: Database) {
  const router = express.Router();
  const local = new URL(origin).protocol === 'http:';
  const cookieName = local ? 'pms_c03_local_session_' + (new URL(origin).port || '80') : '__Host-pms_session';
  const options = { httpOnly: true, secure: !local, sameSite: 'strict' as const, path: '/' };
  const cookie = (req: Request) => req.headers.cookie?.split(';')
    .map(item => item.trim()).find(item => item.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const hits = new Map<string, { until: number; count: number }>();
  function throttle(req: Request) {
    const now = Date.now();
    for (const [key, v] of hits) if (v.until <= now) hits.delete(key);
    const key = req.ip ?? 'local';
    const current = hits.get(key);
    if (current ? current.count >= 24 : hits.size >= 1024) throw new IdentityError(429, 'IDENTITY_RETRY_LATER');
    hits.set(key, current ? { ...current, count: current.count + 1 } : { until: now + 60_000, count: 1 });
  }

  router.use((req, res, next) => {
    res.locals.requestId = randomUUID();
    res.set({ 'Cache-Control': 'no-store', 'X-Request-Id': res.locals.requestId as string });
    if (req.method === 'POST' && (req.get('Origin') !== origin || !req.is('application/json'))) {
      res.status(403).json({ code: 'ORIGIN_NOT_ALLOWED', request_id: res.locals.requestId }); return;
    }
    next();
  });
  router.use(express.json({ limit: '8kb' }));
  const wrap = (fn: Endpoint) => (req: Request, res: Response, next: NextFunction) => {
    void fn(req, res).catch(next);
  };
  const body = (req: Request): Record<string, unknown> => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new IdentityError(422, 'INVALID_BODY');
    return req.body as Record<string, unknown>;
  };

  router.post('/auth/login', wrap(async (req, res) => {
    throttle(req);
    const input = body(req);
    const token = await authenticate(db, input.account, input.password, cookie(req));
    res.cookie(cookieName, token, { ...options, maxAge: 12 * 60 * 60 * 1000 }).status(204).end();
  }));
  router.post('/auth/logout', wrap(async (req, res) => {
    await logout(db, cookie(req));
    res.clearCookie(cookieName, options).status(204).end();
  }));
  router.get('/me/properties', wrap(async (req, res) => {
    res.json(await sessionView(db, cookie(req)));
  }));
  router.post('/me/properties/select', wrap(async (req, res) => {
    const input = body(req);
    res.json(await selectProperty(db, cookie(req), uid(input.tenantId), uid(input.propertyId)));
  }));
  router.get('/me/staff', wrap(async (req, res) => {
    const value = req.query.selectionVersion;
    const version = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
    res.json(await staff(db, cookie(req), choiceVersion(version)));
  }));
  router.post('/me/staff/invite', wrap(async (req, res) => {
    const input = body(req);
    const code = await invite(db, cookie(req), choiceVersion(input.selectionVersion), input.account, input.role);
    res.status(201).json({ code });
  }));
  router.post('/me/staff/access', wrap(async (req, res) => {
    const input = body(req);
    await changeAccess(db, cookie(req), choiceVersion(input.selectionVersion), uid(input.user), input.enabled);
    res.status(204).end();
  }));
  router.post('/auth/invitations/claim', wrap(async (req, res) => {
    throttle(req);
    const input = body(req);
    await claimInvite(db, input.code, input.password, cookie(req));
    res.status(204).end();
  }));
  router.post('/auth/recovery/claim', wrap(async (req, res) => {
    throttle(req);
    const input = body(req);
    await recover(db, input.code, input.password);
    res.clearCookie(cookieName, options).status(204).end();
  }));

  if (catalogDb) {
    // Hold the identity selection/access row through the scoped catalog
    // transaction, so switch/logout cannot race the authorized command.
    const inCatalog = <T>(req: Request, version: number, run: (s: {
      tenantId: string; propertyId: string; actorId: string; authorizationVersion: number; propertyVersion: number;
    }) => Promise<T>) => identityTransaction(db, async tx => {
      const { s, scope } = await requireStoreAdmin(tx, cookie(req), version);
      return run({tenantId: scope.tenant_id, propertyId: scope.property_id, actorId:s.user_id,
        authorizationVersion:scope.membership_version, propertyVersion:scope.property_version});
    });
    router.get('/me/catalog', wrap(async (req,res) => {
      const value = req.query.selectionVersion;
      const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
      res.json(await inCatalog(req,choiceVersion(number),scope=>listCatalog(catalogDb,scope)));
    }));
    router.post('/me/catalog', wrap(async (req,res) => {
      const input=body(req);
      res.json(await inCatalog(req,choiceVersion(input.selectionVersion),scope=>catalogCommand(catalogDb,scope,input)));
    }));
  }

  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof CommandError) {
      res.status(error.code==='OPERATION_CONFLICT'?409:error.code==='FORBIDDEN'?403:422)
        .json({code:error.code,request_id:res.locals.requestId}); return;
    }
    if (error instanceof PropertyScopeError && error.code==='SCOPE_DENIED') {
      res.status(403).json({code:'SCOPE_DENIED',request_id:res.locals.requestId}); return;
    }
    if (error instanceof IdentityError || error instanceof CatalogError) { res.status(error.status).json({ code: error.code, request_id: res.locals.requestId }); return; }
    const kind = error && typeof error === 'object' ? error as { type?: string; code?: string } : {};
    if (kind.type === 'entity.parse.failed') { res.status(400).json({ code: 'INVALID_JSON', request_id: res.locals.requestId }); return; }
    if (kind.type === 'entity.too.large') { res.status(413).json({ code: 'BODY_TOO_LARGE', request_id: res.locals.requestId }); return; }
    if (catalogDb && _req.path==='/me/catalog' && (kind.code==='23505' || kind.code==='23503'
      || kind.code==='40P01' || kind.code==='40001')) {
      res.status(409).json({code:'CATALOG_CONFLICT',request_id:res.locals.requestId}); return;
    }
    if (kind.code === '23505' || kind.code === '40P01' || kind.code === '40001') {
      res.status(409).json({ code: 'IDENTITY_CONFLICT', request_id: res.locals.requestId }); return;
    }
    res.status(503).json({ code: 'IDENTITY_NOT_READY', request_id: res.locals.requestId });
  });
  return router;
}
