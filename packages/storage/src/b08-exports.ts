import { createHash, randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import type { Database } from './postgres.js';
import { withEmployeeScope } from './scope.js';
import { InventoryError } from './inventory.js';
import { runPropertyCommand } from './command.js';
import { operatingResult, storeOperating } from './b06-reports.js';
import { channelReport } from './b06-channel.js';

type Scope = Parameters<typeof withEmployeeScope>[1];
type ReportRange = {from:string;to:string};
type OperatingReport = ReturnType<typeof operatingResult>;
type Unit = NonNullable<OperatingReport['stores'][number]['totals']>;
type ChannelPage = Awaited<ReturnType<typeof channelReport>>;
const fail = (status: number, code: string) => new InventoryError(status, code);
const metricFields: readonly (readonly [keyof Unit & string, string])[] = [
  ['physicalRooms', '物理房数'], ['disabledRooms', '停用房数'], ['maintenanceRooms', '维修房数'],
  ['sellableRooms', '可售房数'], ['soldRoomNights', '已售房晚'], ['zeroRoomNights', '零房价房晚'],
  ['roomRevenueCents', '房费收入(分)'], ['hourlyRevenueCents', '钟点房收入(分)'], ['hourlyPostingsCount', '钟点房笔数'],
  ['occupancyBps', '出租率(bp)'], ['adrCents', '平均房价(分)'], ['revparCents', '单房收益(分)'],
];
const statusLabel: Record<string,string> = { archived: '已归档', unclosed: '未夜审', legacy_unknown: '旧数据未知' };
function active(s: Scope) {
  if (!s.activeRole || !['admin', 'manager'].includes(s.activeRole)) throw fail(403, 'REPORT_ROLE_REQUIRED');
  return s.activeRole;
}
async function putRole(tx: any, role: string) { await tx.query("SELECT set_config('pms.active_role',$1,true)", [role]); }

export async function buildOperatingWorkbook(report: OperatingReport): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'pms-saas B08';
  report.stores.forEach((store, index) => {
    const sheet = wb.addWorksheet(index === 0 ? '经营报表' : `经营报表${index + 1}`, { views: [{ state: 'frozen', ySplit: 5 }] });
    sheet.addRow([`${store.displayName} 经营报表`]);
    sheet.addRow([`门店：${store.displayName}（${store.propertyId}）`]);
    sheet.addRow([`日期：${report.from} 至 ${report.to}；金额单位：分；出租率为万分比；complete=${report.complete}`]);
    sheet.addRow([]);
    const header = ['营业日', '状态', ...metricFields.map(x => x[1]), '外部实收(JSON)', '已归档夜审房费(分)', '已归档入账(分)'];
    const head = sheet.addRow(header);
    head.font = { bold: true };
    for (const day of store.days) {
      const m = day.metrics as Record<string, unknown> | null;
      sheet.addRow([
        day.businessDay, statusLabel[day.status] ?? day.status, ...metricFields.map(([key]) => m ? m[key] : null),
        JSON.stringify(day.externalByMethod), day.archivedRoomRevenueCents, day.archivedTotalPostedCents,
      ]);
    }
    if (store.totals) {
      const m = store.totals as Record<string, unknown>;
      sheet.addRow(['合计', '', ...metricFields.map(([key]) => m[key]), '', null, null]);
    }
    for (const row of sheet.getRows(1, 4) ?? []) row.font = { ...(row.font ?? {}), bold: row.number === 1 };
    sheet.columns.forEach((column, i) => { column.width = i < 2 ? 14 : 20; });
  });
  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer as ArrayBuffer);
}

export async function buildChannelWorkbook(page: ChannelPage, items: ChannelPage['items']): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'pms-saas B08';
  const sheet = wb.addWorksheet('渠道核账');
  sheet.addRow(['渠道核账明细']);
  sheet.addRow([`日期：${page.from} 至 ${page.to}；渠道：${page.channel ?? '全部'}；金额单位：分`]);
  sheet.addRow([]);
  const header = ['渠道', '渠道订单号', '预订ID', '离店日', '房费售价(分)', '佣金(分)', '平台补贴(分)', '应收结算(分)',
    '预计结算日', '实收结算(分)', '差额(分)', '状态', '实收明细条数', '明细是否截断', '实收明细(JSON)'];
  const head = sheet.addRow(header); head.font = { bold: true };
  for (const row of items) {
    sheet.addRow([row.channel, row.channelOrderNo, row.reservationId, row.departureDay, row.saleCents, row.commissionCents,
      row.subsidyCents, row.expectedSettlementCents, row.expectedDay, row.actualSettlementCents, row.differenceCents, row.status,
      row.lineCount, row.linesTruncated, JSON.stringify(row.lines)]);
  }
  sheet.columns.forEach((column, i) => { column.width = i === 0 ? 12 : i === 4 ? 16 : 20; });
  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer as ArrayBuffer);
}

type ExportInput = { kind: 'operating' | 'channel'; originalName: string; content: Buffer; params: Record<string, string>; operationId: string };

async function saveExport(database: Database, s: Scope, input: ExportInput) {
  const role = active(s);
  if (s.propertyVersion === undefined) throw fail(409, 'STORE_SELECTION_CHANGED');
  if (input.content.length > 5 * 1024 * 1024) throw fail(413, 'EXPORT_TOO_LARGE');
  const exportId = randomUUID(), attachmentId = randomUUID();
  const sha256 = createHash('sha256').update(input.content).digest('hex');
  const objectKey = `${s.tenantId}/${s.propertyId}/${attachmentId}`;
  return runPropertyCommand(database, s, {
    name: 'export.' + input.kind, roles: ['admin', 'manager'],
    async authorize(tx, roles) { if (!s.activeRole || !roles.includes(s.activeRole)) throw fail(403, 'REPORT_ROLE_REQUIRED'); await putRole(tx, s.activeRole); },
    async execute(tx) {
      await tx.query(`INSERT INTO pms_app.attachments
        (tenant_id,property_id,id,purpose,original_name,mime_type,bytes,sha256,object_key,uploaded_by,content)
        VALUES($1,$2,$3,'report_export',$4,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',$5,$6,$7,$8,$9)`,
      [s.tenantId, s.propertyId, attachmentId, input.originalName, input.content.length, sha256, objectKey, s.actorId, input.content]);
      await tx.query(`INSERT INTO pms_app.report_exports(tenant_id,property_id,id,kind,params,attachment_id,requested_by,operation_id,authorization_version,property_version)
        VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10)`, [s.tenantId, s.propertyId, exportId, input.kind, JSON.stringify(input.params), attachmentId, s.actorId, input.operationId, s.authorizationVersion, s.propertyVersion]);
      return { receipt: { exportId, attachmentId, kind: input.kind, bytes: input.content.length, sha256, originalName: input.originalName },
        event: { topic: 'export.created', subjectId: exportId } };
    },
  }, input.operationId, { kind: input.kind, ...input.params, role });
}

export async function exportOperatingReport(database: Database, s: Scope, range: ReportRange, operationId: string) {
  active(s);
  const store = await storeOperating(database, s, range as Parameters<typeof storeOperating>[2]);
  const report = operatingResult(s.tenantId, range as Parameters<typeof operatingResult>[1], 'store', [store], s.activeRole === 'admin');
  if (!report.stores[0]?.days.length) throw fail(409, 'REPORT_EMPTY');
  const content = await buildOperatingWorkbook(report);
  return saveExport(database, s, { kind: 'operating', originalName: `经营报表_${range.from}_${range.to}.xlsx`, content, params: { from: range.from, to: range.to }, operationId });
}

export async function exportChannelReport(database: Database, s: Scope, query: Record<string, unknown>, selectionVersion: number, operationId: string) {
  active(s);
  let page = await channelReport(database, s, query, selectionVersion);
  const items = [...page.items];
  let cursor = page.nextCursor, loops = 1;
  while (cursor) {
    if (++loops > 200) throw fail(413, 'CHANNEL_EXPORT_TOO_LARGE');
    page = await channelReport(database, s, { ...query, cursor }, selectionVersion);
    items.push(...page.items); cursor = page.nextCursor;
  }
  const content = await buildChannelWorkbook(page, items);
  const params: Record<string, string> = { from: page.from, to: page.to, channel: page.channel ?? '' };
  return saveExport(database, s, { kind: 'channel', originalName: `渠道核账_${page.from}_${page.to}.xlsx`, content, params, operationId });
}

export async function listExports(database: Database, s: Scope) {
  const role = active(s);
  return withEmployeeScope(database, s, async tx => {
    await putRole(tx, role);
    const result = await tx.query('SELECT * FROM pms_app.report_exports WHERE tenant_id=$1 AND property_id=$2 ORDER BY created_at DESC,id DESC LIMIT 100', [s.tenantId, s.propertyId]);
    return { items: result.rows.map(row => ({ id: row.id as string, kind: row.kind as string, params: row.params as Record<string, string>,
      attachmentId: row.attachment_id as string, requestedBy: row.requested_by as string,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at) })) };
  });
}
