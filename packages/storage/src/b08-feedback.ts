import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {maintenanceReady,type Database} from './postgres.js';
import { withEmployeeScope, withWorkerScope } from './scope.js';
import { InventoryError } from './inventory.js';
import { runPropertyCommand } from './command.js';

type Scope = Parameters<typeof withEmployeeScope>[1];
type Role = NonNullable<Scope['activeRole']>;
export const b08Roles = ['admin', 'manager', 'frontdesk', 'housekeeping'] as const;
const roleOrder = new Set<Role>(b08Roles);
const uuidRe = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const fail = (status: number, code: string) => new InventoryError(status, code);
const digestText = (value: string) => createHash('sha256').update(value).digest('hex');
const sessionHash = (secret: string) => createHash('sha256').update('b08-session:').update(secret).digest();
const text = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max + 1) : '';
const iso = (value: unknown) => value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : null;
const toBytes = (value: unknown) => typeof value === 'bigint' ? Number(value) : typeof value === 'string' ? Number(value) : value as number;

function active(s: Scope): Role {
  if (!s.activeRole || !roleOrder.has(s.activeRole)) throw fail(403, 'STORE_ROLE_REQUIRED');
  return s.activeRole;
}
async function putRole(tx: PoolClient, role: Role) {
  await tx.query("SELECT set_config('pms.active_role',$1,true)", [role]);
}
function isAdmin(s: Scope) { return active(s) === 'admin'; }
function meta(row: any) {
  return {
    id: row.id as string, feedbackId: row.feedback_id as string | null, purpose: row.purpose as string,
    originalName: row.original_name as string, mimeType: row.mime_type as string,
    bytes: toBytes(row.bytes), sha256: row.sha256 as string, uploadedBy: row.uploaded_by as string,
    createdAt: iso(row.created_at) as string, deletedAt: iso(row.deleted_at),
  };
}
function imageMime(buffer: Buffer): string | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 6).equals(Buffer.from('GIF87a')) || buffer.subarray(0, 6).equals(Buffer.from('GIF89a'))) return 'image/gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).equals(Buffer.from('RIFF')) && buffer.subarray(8, 12).equals(Buffer.from('WEBP'))) return 'image/webp';
  return null;
}
function safeName(value: unknown): string {
  if (typeof value !== 'string') throw fail(422, 'INVALID_ATTACHMENT_NAME');
  const name = value.trim();
  if (!name || name.length > 200 || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || /[\u0000-\u001f\u007f]/.test(name)) throw fail(422, 'INVALID_ATTACHMENT_NAME');
  return name;
}

export async function uploadAttachment(database: Database, s: Scope, raw: Record<string, unknown>) {
  const role = active(s);
  if (typeof raw.dataBase64 !== 'string' || !raw.dataBase64) throw fail(422, 'INVALID_ATTACHMENT');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw.dataBase64) || raw.dataBase64.length % 4 !== 0) throw fail(422, 'INVALID_ATTACHMENT');
  const buffer = Buffer.from(raw.dataBase64, 'base64');
  if (!buffer.length || buffer.length > 5 * 1024 * 1024) throw fail(413, 'ATTACHMENT_TOO_LARGE');
  const detected = imageMime(buffer);
  if (!detected || detected !== raw.mimeType) throw fail(422, 'INVALID_ATTACHMENT_TYPE');
  const name = safeName(raw.originalName);
  const id = randomUUID();
  const objectKey = `${s.tenantId}/${s.propertyId}/${id}`;
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  return withEmployeeScope(database, s, async tx => {
    if (!roleOrder.has(role)) throw fail(403, 'STORE_ROLE_REQUIRED');
    await putRole(tx, role);
    const result = await tx.query(`INSERT INTO pms_app.attachments
      (tenant_id,property_id,id,purpose,original_name,mime_type,bytes,sha256,object_key,uploaded_by,content)
      VALUES($1,$2,$3,'feedback_screenshot',$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [s.tenantId, s.propertyId, id, name, detected, buffer.length, sha256, objectKey, s.actorId, buffer]);
    return meta(result.rows[0]);
  });
}

export async function listAttachments(database: Database, s: Scope, feedbackId?: string) {
  const role = active(s);
  if (feedbackId !== undefined && !uuidRe.test(feedbackId)) throw fail(422, 'INVALID_ATTACHMENT_QUERY');
  return withEmployeeScope(database, s, async tx => {
    await putRole(tx, role);
    const result = await tx.query(`SELECT id,feedback_id,purpose,original_name,mime_type,bytes,sha256,uploaded_by,created_at,deleted_at FROM pms_app.attachments
      WHERE tenant_id=$1 AND property_id=$2 AND ($3::uuid IS NULL OR feedback_id=$3)
      ORDER BY created_at DESC,id DESC LIMIT 200`, [s.tenantId, s.propertyId, feedbackId ?? null]);
    return { items: result.rows.map(meta) };
  });
}

export async function issueAttachmentTicket(database: Database, s: Scope, attachmentId: string, selectionVersion: number, sessionSecret: string) {
  const role = active(s);
  if (s.propertyVersion === undefined) throw fail(409, 'STORE_SELECTION_CHANGED');
  if (!uuidRe.test(attachmentId)) throw fail(422, 'INVALID_ATTACHMENT');
  if (typeof sessionSecret !== 'string' || !sessionSecret) throw fail(401, 'SIGN_IN_REQUIRED');
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest();
  return withEmployeeScope(database, s, async tx => {
    await putRole(tx, role);
    const attachment = await tx.query('SELECT id FROM pms_app.attachments WHERE tenant_id=$1 AND property_id=$2 AND id=$3 AND deleted_at IS NULL', [s.tenantId, s.propertyId, attachmentId]);
    if (attachment.rowCount !== 1) throw fail(404, 'ATTACHMENT_NOT_FOUND');
    const result = await tx.query(`INSERT INTO pms_app.attachment_tickets
      (ticket_hash,session_hash,tenant_id,property_id,attachment_id,actor_id,role,selection_version,authorization_version,property_version)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING expires_at`,
    [hash, sessionHash(sessionSecret), s.tenantId, s.propertyId, attachmentId, s.actorId, role, selectionVersion, s.authorizationVersion, s.propertyVersion]);
    return { attachmentId, ticket: token, expiresAt: iso(result.rows[0].expires_at) };
  });
}

export async function claimAttachmentTicket(database: Database, s: Scope, token: string, selectionVersion: number, sessionSecret: string) {
  const role = active(s);
  if (s.propertyVersion === undefined) throw fail(409, 'STORE_SELECTION_CHANGED');
  if (typeof token !== 'string' || token.length < 20 || token.length > 120) throw fail(403, 'ATTACHMENT_TICKET_INVALID');
  if (typeof sessionSecret !== 'string' || !sessionSecret) throw fail(401, 'SIGN_IN_REQUIRED');
  const hash = createHash('sha256').update(token).digest();
  return withEmployeeScope(database, s, async tx => {
    await putRole(tx, role);
    const claimed = await tx.query(`UPDATE pms_app.attachment_tickets SET used_at=clock_timestamp()
      WHERE ticket_hash=$1 AND tenant_id=$2 AND property_id=$3 AND actor_id=$4 AND role=$5
        AND selection_version=$6 AND authorization_version=$7 AND property_version=$8 AND session_hash=$9
        AND used_at IS NULL AND expires_at>clock_timestamp()
      RETURNING attachment_id`,
    [hash, s.tenantId, s.propertyId, s.actorId, role, selectionVersion, s.authorizationVersion, s.propertyVersion, sessionHash(sessionSecret)]);
    if (claimed.rowCount !== 1) throw fail(403, 'ATTACHMENT_TICKET_INVALID');
    const attachment = await tx.query(`SELECT original_name,mime_type,bytes,sha256,content FROM pms_app.attachments
      WHERE tenant_id=$1 AND property_id=$2 AND id=$3 AND deleted_at IS NULL`, [s.tenantId, s.propertyId, claimed.rows[0].attachment_id]);
    const row = attachment.rows[0];
    if (!row || !row.content) throw fail(404, 'ATTACHMENT_NOT_FOUND');
    return { originalName: row.original_name as string, mimeType: row.mime_type as string, sha256: row.sha256 as string, bytes: Number(row.bytes), content: row.content as Buffer };
  });
}

export async function requestAttachmentDeletion(database: Database, s: Scope, attachmentId: string) {
  const role = active(s);
  if (role !== 'admin') throw fail(403, 'STORE_ADMIN_REQUIRED');
  if (!uuidRe.test(attachmentId)) throw fail(422, 'INVALID_ATTACHMENT');
  return withEmployeeScope(database, s, async tx => {
    await putRole(tx, role);
    const attachment = await tx.query('SELECT id FROM pms_app.attachments WHERE tenant_id=$1 AND property_id=$2 AND id=$3 AND deleted_at IS NULL', [s.tenantId, s.propertyId, attachmentId]);
    if (attachment.rowCount !== 1) throw fail(404, 'ATTACHMENT_NOT_FOUND');
    const existing = await tx.query("SELECT id FROM pms_app.attachment_deletion_jobs WHERE tenant_id=$1 AND property_id=$2 AND attachment_id=$3 AND status='pending' LIMIT 1", [s.tenantId, s.propertyId, attachmentId]);
    if (existing.rowCount) return { jobId: existing.rows[0].id as string, status: 'pending' };
    if (s.propertyVersion === undefined) throw fail(409, 'STORE_SELECTION_CHANGED');
    const id = randomUUID();
    const inserted = await tx.query(`INSERT INTO pms_app.attachment_deletion_jobs
      (tenant_id,property_id,id,attachment_id,requested_by,authorization_version,property_version)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`,
    [s.tenantId, s.propertyId, id, attachmentId, s.actorId, s.authorizationVersion, s.propertyVersion]);
    if (inserted.rowCount) return { jobId: id, status: 'pending' };
    const racing = await tx.query("SELECT id FROM pms_app.attachment_deletion_jobs WHERE tenant_id=$1 AND property_id=$2 AND attachment_id=$3 AND status='pending' LIMIT 1", [s.tenantId, s.propertyId, attachmentId]);
    if (racing.rowCount) return { jobId: racing.rows[0].id as string, status: 'pending' };
    throw fail(409, 'DELETION_REQUEST_CONFLICT');
  });
}

// Worker-side consumer. One transaction claims at most one task; a missing blob
// still closes the task after recording the result, never before.
export async function processAttachmentDeletion(database: Database, s: {tenantId:string;propertyId:string}) {
  let failedJob: string | undefined;
  try {
    return await withWorkerScope(database, s, async tx => {
      if(maintenanceReady(database)&&(await tx.query('SELECT pms_maintenance.worker_permitted($1,$2) permitted',[s.tenantId,s.propertyId])).rows[0]?.permitted!==true)return false;
      const job = await tx.query(`SELECT id,attachment_id,requested_by,authorization_version,property_version FROM pms_app.attachment_deletion_jobs
        WHERE tenant_id=$1 AND property_id=$2 AND status='pending'
        ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`, [s.tenantId, s.propertyId]);
      if (!job.rowCount) return false;
      failedJob = job.rows[0].id as string;
      const valid = await tx.query('SELECT pms_app.b08_deletion_requester_valid($1,$2,$3,$4,$5) AS valid',
        [s.tenantId, s.propertyId, job.rows[0].requested_by, job.rows[0].authorization_version, job.rows[0].property_version]);
      if (valid.rows[0]?.valid !== true) {
        await tx.query("UPDATE pms_app.attachment_deletion_jobs SET status='failed',attempts=attempts+1,last_error='B08_DELETION_REQUESTER_REVOKED',completed_at=clock_timestamp() WHERE tenant_id=$1 AND property_id=$2 AND id=$3", [s.tenantId, s.propertyId, job.rows[0].id]);
        return true;
      }
      await tx.query('UPDATE pms_app.attachments SET content=NULL,deleted_at=clock_timestamp() WHERE tenant_id=$1 AND property_id=$2 AND id=$3 AND deleted_at IS NULL', [s.tenantId, s.propertyId, job.rows[0].attachment_id]);
      await tx.query("UPDATE pms_app.attachment_deletion_jobs SET status='done',attempts=attempts+1,completed_at=clock_timestamp(),last_error=NULL WHERE tenant_id=$1 AND property_id=$2 AND id=$3", [s.tenantId, s.propertyId, job.rows[0].id]);
      return true;
    });
  } catch (error) {
    if (failedJob) {
      try { await withWorkerScope(database, s, async tx => { if(maintenanceReady(database)&&(await tx.query('SELECT pms_maintenance.worker_permitted($1,$2) permitted',[s.tenantId,s.propertyId])).rows[0]?.permitted!==true)return; await tx.query("UPDATE pms_app.attachment_deletion_jobs SET attempts=attempts+1,last_error='B08_DELETE_FAILED',status=CASE WHEN attempts+1>=3 THEN 'failed' ELSE 'pending' END,completed_at=CASE WHEN attempts+1>=3 THEN clock_timestamp() ELSE completed_at END WHERE tenant_id=$1 AND property_id=$2 AND id=$3 AND status='pending'", [s.tenantId, s.propertyId, failedJob]); }); } catch { /* the task remains pending and is retried */ }
    }
    throw error;
  }
}

export async function listAttachmentDeletionJobs(database: Database, s: Scope, attachmentId: string) {
  const role = active(s);
  if (role !== 'admin') throw fail(403, 'STORE_ADMIN_REQUIRED');
  if (!uuidRe.test(attachmentId)) throw fail(422, 'INVALID_ATTACHMENT');
  return withEmployeeScope(database, s, async tx => {
    await putRole(tx, role);
    const rows = await tx.query(`SELECT id,status,attempts,last_error,requested_by,created_at,completed_at
      FROM pms_app.attachment_deletion_jobs
      WHERE tenant_id=$1 AND property_id=$2 AND attachment_id=$3 ORDER BY created_at DESC,id DESC LIMIT 50`,
    [s.tenantId, s.propertyId, attachmentId]);
    return { items: rows.rows.map(row => ({
      id: row.id as string, status: row.status as string, attempts: row.attempts as number,
      lastError: row.last_error as string | null, requestedBy: row.requested_by as string,
      createdAt: iso(row.created_at), completedAt: iso(row.completed_at),
    })) };
  });
}

export async function createFeedback(database: Database, s: Scope, raw: Record<string, unknown>, operationId: string) {
  active(s);
  if (!uuidRe.test(operationId)) throw fail(422, 'INVALID_FEEDBACK');
  const description = text(raw.description, 300);
  const pageName = text(raw.pageName, 80);
  if ((raw.relatedRef !== undefined && raw.relatedRef !== null && typeof raw.relatedRef !== 'string')
    || (raw.lastError !== undefined && raw.lastError !== null && typeof raw.lastError !== 'string')) throw fail(422, 'INVALID_FEEDBACK');
  const relatedRef = text(raw.relatedRef, 100);
  const lastError = text(raw.lastError, 200);
  const appVersion = text(raw.appVersion, 30);
  if (!description || description.length > 300 || !pageName || pageName.length > 80
    || relatedRef.length > 100 || lastError.length > 200 || !appVersion || appVersion.length > 30) throw fail(422, 'INVALID_FEEDBACK');
  const rawIds = raw.attachmentIds ?? [];
  if (!Array.isArray(rawIds) || rawIds.length > 5 || rawIds.some(v => typeof v !== 'string' || !uuidRe.test(v)) || new Set(rawIds).size !== rawIds.length) throw fail(422, 'INVALID_FEEDBACK_ATTACHMENTS');
  const ids = [...(rawIds as string[])].sort();
  const commandInput = {
    feedbackId: operationId, descriptionDigest: digestText(description), pageNameDigest: digestText(pageName),
    relatedRefDigest: digestText(relatedRef), lastErrorDigest: digestText(lastError), appVersion, attachmentIds: ids.join(','),
  };
  return runPropertyCommand(database, s, {
    name: 'feedback.create', roles: b08Roles,
    async authorize(tx, roles) { if (!s.activeRole || !roles.includes(s.activeRole)) throw fail(403, 'STORE_ROLE_REQUIRED'); await putRole(tx, s.activeRole); },
    async execute(tx, input) {
      const feedbackId = String(input.feedbackId), wanted = String(input.attachmentIds);
      const idList = wanted ? wanted.split(',') : [];
      if (idList.length > 5 || new Set(idList).size !== idList.length) throw fail(422, 'INVALID_FEEDBACK_ATTACHMENTS');
      if (idList.length) {
        const got = await tx.query(`SELECT id FROM pms_app.attachments
          WHERE tenant_id=$1 AND property_id=$2 AND uploaded_by=$3 AND feedback_id IS NULL AND purpose='feedback_screenshot'
            AND id=ANY($4::uuid[]) FOR UPDATE`, [s.tenantId, s.propertyId, s.actorId, idList]);
        if (got.rowCount !== idList.length) throw fail(422, 'FEEDBACK_ATTACHMENT_UNAVAILABLE');
      }
      await tx.query(`INSERT INTO pms_app.feedback_reports
        (tenant_id,property_id,id,reporter_id,description,page_name,related_ref,last_error,app_version)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [s.tenantId, s.propertyId, feedbackId, s.actorId, description, pageName, relatedRef || null, lastError || null, appVersion]);
      if (idList.length) {
        const linked = await tx.query(`UPDATE pms_app.attachments SET feedback_id=$1 WHERE tenant_id=$2 AND property_id=$3 AND uploaded_by=$4 AND feedback_id IS NULL AND id=ANY($5::uuid[])`,
          [feedbackId, s.tenantId, s.propertyId, s.actorId, idList]);
        if (linked.rowCount !== idList.length) throw fail(422, 'FEEDBACK_ATTACHMENT_UNAVAILABLE');
      }
      return { receipt: { feedbackId, status: 'pending', attachmentCount: idList.length }, event: { topic: 'feedback.created', subjectId: feedbackId } };
    },
  }, operationId, commandInput);
}

export async function listFeedback(database: Database, s: Scope, query: Record<string, unknown>) {
  const role = active(s);
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail(422, 'INVALID_FEEDBACK_QUERY');
  let before: [string,string] | null = null;
  if (query.cursor !== undefined) {
    if (typeof query.cursor !== 'string') throw fail(422, 'INVALID_FEEDBACK_QUERY');
    try { const parsed = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')); if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string' || !uuidRe.test(parsed[1]) || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[+-]\d{2}(?::\d{2})?$/.test(parsed[0])) throw new Error(); before = [parsed[0], parsed[1]]; }
    catch { throw fail(422, 'INVALID_FEEDBACK_QUERY'); }
  }
  return withEmployeeScope(database, s, async tx => {
    await putRole(tx, role);
    const rows = await tx.query(`SELECT *, created_at::text AS cursor_ts FROM pms_app.feedback_reports WHERE tenant_id=$1 AND property_id=$2
      ${before ? 'AND (created_at,id)<($3::timestamptz,$4::uuid)' : ''}
      ORDER BY created_at DESC,id DESC LIMIT $${before ? 5 : 3}`,
    before ? [s.tenantId, s.propertyId, before[0], before[1], limit + 1] : [s.tenantId, s.propertyId, limit + 1]);
    const visible = rows.rows.slice(0, limit);
    const ids = visible.map((r: any) => r.id);
    const attachments = ids.length ? await tx.query('SELECT id,feedback_id,purpose,original_name,mime_type,bytes,sha256,uploaded_by,created_at,deleted_at FROM pms_app.attachments WHERE tenant_id=$1 AND property_id=$2 AND feedback_id=ANY($3::uuid[]) ORDER BY created_at,id', [s.tenantId, s.propertyId, ids]) : { rows: [] as any[] };
    const byId = new Map<string, any>();
    for (const a of attachments.rows) { const list = byId.get(a.feedback_id) ?? []; list.push(meta(a)); byId.set(a.feedback_id, list); }
    const items = visible.map((r: any) => ({
      id: r.id as string, reporterId: r.reporter_id as string, description: r.description as string, pageName: r.page_name as string,
      relatedRef: r.related_ref as string | null, lastError: r.last_error as string | null, appVersion: r.app_version as string,
      status: r.status as string, adminNote: r.admin_note as string, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), attachments: byId.get(r.id) ?? [],
    }));
    const last = visible.at(-1);
    const nextCursor = rows.rows.length > limit && last ? Buffer.from(JSON.stringify([last.cursor_ts, last.id])).toString('base64url') : null;
    return { items, nextCursor };
  });
}

export async function updateFeedbackStatus(database: Database, s: Scope, raw: Record<string, unknown>, operationId: string) {
  if (!isAdmin(s)) throw fail(403, 'STORE_ADMIN_REQUIRED');
  const id = typeof raw.id === 'string' && uuidRe.test(raw.id) ? raw.id : '';
  const status = raw.status;
  if (raw.adminNote !== undefined && raw.adminNote !== null && typeof raw.adminNote !== 'string') throw fail(422, 'INVALID_FEEDBACK_STATUS');
  const adminNote = text(raw.adminNote, 500);
  if (!id || !['pending','in_progress','resolved'].includes(String(status)) || adminNote.length > 500 || typeof raw.adminNote === 'string' && adminNote.length !== raw.adminNote.trim().length) throw fail(422, 'INVALID_FEEDBACK_STATUS');
  return runPropertyCommand(database, s, {
    name: 'feedback.update', roles: ['admin'],
    async authorize(tx, roles) { if (!s.activeRole || !roles.includes(s.activeRole)) throw fail(403, 'STORE_ADMIN_REQUIRED'); await putRole(tx, s.activeRole); },
    async execute(tx, input) {
      const updated = await tx.query('UPDATE pms_app.feedback_reports SET status=$4,admin_note=$5,updated_at=clock_timestamp() WHERE tenant_id=$1 AND property_id=$2 AND id=$3 RETURNING id', [s.tenantId, s.propertyId, input.id, input.status, adminNote]);
      if (updated.rowCount !== 1) throw fail(404, 'FEEDBACK_NOT_FOUND');
      return { receipt: { feedbackId: String(input.id), status: String(input.status) }, event: { topic: 'feedback.updated', subjectId: String(input.id) } };
    },
  }, operationId, { id, status: String(status), adminNoteDigest: digestText(adminNote) });
}
