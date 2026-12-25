import type { Router, Request, Response, RequestHandler } from 'express';
import type { PoolClient } from 'pg';
import type { Database } from '../../../packages/storage/src/postgres.js';
import { choiceVersion, IdentityError, uid, type Role } from '../../../packages/identity/src/types.js';
import { withEmployeeScope } from '../../../packages/storage/src/scope.js';
import {
  b08Roles, uploadAttachment, listAttachments, issueAttachmentTicket, claimAttachmentTicket,
  requestAttachmentDeletion, listAttachmentDeletionJobs, createFeedback, listFeedback, updateFeedbackStatus,
} from '../../../packages/storage/src/b08-feedback.js';
import { reportRange } from '../../../packages/storage/src/b06-reports.js';
import { exportOperatingReport, exportChannelReport, listExports } from '../../../packages/storage/src/b08-exports.js';
import { buildScreenshotArchive } from '../../../packages/storage/src/b08-archive.js';

type ScopeArg = Parameters<typeof withEmployeeScope>[1] & { propertyVersion: number };
type Access = <T>(req: Request, version: number, run: (scope: ScopeArg, identity: PoolClient) => Promise<T>,
  roles: readonly Role[], propertyId?: string, wrongPropertyStatus?: 403 | 409) => Promise<T>;
type Wrap = (fn: (req: Request, res: Response) => Promise<void>) => RequestHandler;
const disposition = (name: string) => `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`;

export function registerB08(router: Router, db: Database, wrap: Wrap, body: (req: Request) => Record<string, unknown>,
  selected: (req: Request) => number, access: Access, cookie: (req: Request) => string | undefined) {
  const session = (req: Request) => { const secret = cookie(req); if (!secret) throw new IdentityError(401, 'SIGN_IN_REQUIRED'); return secret; };
  router.post('/properties/:p/attachments', wrap(async (req, res) => {
    const input = body(req);
    res.status(201).json(await access(req, choiceVersion(input.selectionVersion),
      s => uploadAttachment(db, s, input), b08Roles, uid(req.params.p), 403));
  }));
  router.get('/properties/:p/attachments', wrap(async (req, res) => {
    const feedbackId = typeof req.query.feedbackId === 'string' ? req.query.feedbackId : undefined;
    res.json(await access(req, selected(req), s => listAttachments(db, s, feedbackId), b08Roles, uid(req.params.p), 403));
  }));
  router.post('/properties/:p/attachments/:id/download-tickets', wrap(async (req, res) => {
    const input = body(req), version = choiceVersion(input.selectionVersion);
    res.status(201).json(await access(req, version,
      s => issueAttachmentTicket(db, s, uid(req.params.id), version, session(req)), b08Roles, uid(req.params.p), 403));
  }));
  router.get('/properties/:p/attachments/download/:ticket', wrap(async (req, res) => {
    const version = selected(req);
    const file = await access(req, version,
      s => claimAttachmentTicket(db, s, String(req.params.ticket), version, session(req)), b08Roles, uid(req.params.p), 403);
    res.set({
      'Content-Type': file.mimeType,
      'Content-Length': String(file.content.length),
      'Content-Disposition': disposition(file.originalName),
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    });
    res.end(file.content);
  }));
  router.post('/properties/:p/attachments/:id/deletion-requests', wrap(async (req, res) => {
    const input = body(req), version = choiceVersion(input.selectionVersion);
    res.status(201).json(await access(req, version,
      s => requestAttachmentDeletion(db, s, uid(req.params.id)), ['admin'], uid(req.params.p), 403));
  }));
  router.get('/properties/:p/attachments/:id/deletion-requests', wrap(async (req, res) => {
    res.json(await access(req, selected(req),
      s => listAttachmentDeletionJobs(db, s, uid(req.params.id)), ['admin'], uid(req.params.p), 403));
  }));
  router.post('/properties/:p/feedback', wrap(async (req, res) => {
    const input = body(req), version = choiceVersion(input.selectionVersion), operationId = uid(req.get('Idempotency-Key'));
    res.status(201).json(await access(req, version,
      s => createFeedback(db, s, input, operationId), b08Roles, uid(req.params.p), 403));
  }));
  router.get('/properties/:p/feedback', wrap(async (req, res) => {
    res.json(await access(req, selected(req),
      s => listFeedback(db, s, req.query as Record<string, unknown>), b08Roles, uid(req.params.p), 403));
  }));
  router.post('/properties/:p/feedback/:id/status', wrap(async (req, res) => {
    const input = body(req), version = choiceVersion(input.selectionVersion), operationId = uid(req.get('Idempotency-Key'));
    res.json(await access(req, version,
      s => updateFeedbackStatus(db, s, { ...input, id: uid(req.params.id) }, operationId), ['admin'], uid(req.params.p), 403));
  }));
  router.get('/properties/:p/feedback/screenshots/archive', wrap(async (req, res) => {
    const zip = await access(req, selected(req), s => buildScreenshotArchive(db, s), ['admin'], uid(req.params.p), 403);
    res.set({
      'Content-Type': 'application/zip',
      'Content-Length': String(zip.content.length),
      'Content-Disposition': disposition(zip.originalName),
      'X-Archive-Count': String(zip.count),
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    });
    res.end(zip.content);
  }));
  router.post('/properties/:p/exports/operating', wrap(async (req, res) => {
    const input = body(req), range = reportRange(input), version = choiceVersion(input.selectionVersion), operationId = uid(req.get('Idempotency-Key'));
    res.status(201).json(await access(req, version,
      s => exportOperatingReport(db, s, range, operationId), ['admin', 'manager'], uid(req.params.p), 403));
  }));
  router.post('/properties/:p/exports/channel', wrap(async (req, res) => {
    const input = body(req), range = reportRange(input), version = choiceVersion(input.selectionVersion), operationId = uid(req.get('Idempotency-Key'));
    const query = { from: range.from, to: range.to, ...(input.channel === undefined ? {} : { channel: input.channel }) };
    res.status(201).json(await access(req, version,
      s => exportChannelReport(db, s, query, version, operationId), ['admin', 'manager'], uid(req.params.p), 403));
  }));
  router.get('/properties/:p/exports', wrap(async (req, res) => {
    res.json(await access(req, selected(req), s => listExports(db, s), ['admin', 'manager'], uid(req.params.p), 403));
  }));
}
