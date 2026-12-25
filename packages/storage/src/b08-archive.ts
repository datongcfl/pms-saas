import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import type { Database } from './postgres.js';
import { withEmployeeScope } from './scope.js';
import { InventoryError } from './inventory.js';

type Scope = Parameters<typeof withEmployeeScope>[1];
const fail = (status: number, code: string) => new InventoryError(status, code);
const ext: Record<string,string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

export async function buildScreenshotArchive(database: Database, s: Scope) {
  if (s.activeRole !== 'admin') throw fail(403, 'STORE_ADMIN_REQUIRED');
  return withEmployeeScope(database, s, async tx => {
    await tx.query("SELECT set_config('pms.active_role',$1,true)", [s.activeRole]);
    const rows = await tx.query(`SELECT a.id,a.feedback_id,a.original_name,a.mime_type,a.bytes,a.sha256,a.content,a.created_at
      FROM pms_app.attachments a JOIN pms_app.feedback_reports f
        ON (f.tenant_id,f.property_id,f.id)=(a.tenant_id,a.property_id,a.feedback_id)
      WHERE a.tenant_id=$1 AND a.property_id=$2 AND a.purpose='feedback_screenshot' AND a.feedback_id IS NOT NULL AND a.deleted_at IS NULL
      ORDER BY a.feedback_id,a.created_at,a.id`, [s.tenantId, s.propertyId]);
    const zip = new JSZip(), items: unknown[] = [];
    for (const row of rows.rows) {
      const content = row.content as Buffer | null;
      if (!Buffer.isBuffer(content) || content.length !== Number(row.bytes) || createHash('sha256').update(content).digest('hex') !== row.sha256) {
        throw fail(409, 'ATTACHMENT_ARCHIVE_INTEGRITY');
      }
      const path = `screenshots/${row.feedback_id}/${row.id}.${ext[row.mime_type] ?? 'bin'}`;
      zip.file(path, content);
      items.push({ feedbackId: row.feedback_id, attachmentId: row.id, path, originalName: row.original_name, mimeType: row.mime_type,
        bytes: Number(row.bytes), sha256: row.sha256 });
    }
    zip.file('manifest.json', JSON.stringify({ schema: 'pms-b08-screenshot-archive-v1', generatedAt: new Date().toISOString(), count: items.length, items }, null, 2) + '\n');
    const content = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    return { originalName: `feedback-screenshots-${new Date().toISOString().slice(0, 10)}.zip`, content, count: items.length };
  });
}
