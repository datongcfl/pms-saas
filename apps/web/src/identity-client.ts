import { boundary } from './session-boundary.js';
import { API_ROOT } from '../../../packages/contracts/src/platform-health.js';

export type PropertyItem = {
  tenant_id: string; property_id: string; display_name: string; roles: string[]; membership_version?:number; property_version?:number;
};
export type IdentityView = { id: string; account: string; selectionVersion: number; selected: PropertyItem | null; properties: PropertyItem[] };
export type Staff = { user_id: string; account_name: string; enabled: boolean; roles: string[]; canGrantClean?: true };

export class ClientIdentityError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export async function identityRequest<T>(path: string, data?: object, signal?: AbortSignal, operationId?: string): Promise<T> {
  const stamp = boundary().stamp;
  const response = await fetch(API_ROOT + path, {
    credentials: 'same-origin', signal,
    ...(data === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(operationId ? {'Idempotency-Key':operationId} : {}) }, body: JSON.stringify(data),
    }),
  });
  if (stamp !== boundary().stamp) throw new ClientIdentityError(409, 'STORE_SELECTION_CHANGED');
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { code?: string } | null;
    throw new ClientIdentityError(response.status, body?.code ?? 'REQUEST_FAILED');
  }
  const result = response.status === 204 ? undefined as T : await response.json() as T;
  if (stamp !== boundary().stamp) throw new ClientIdentityError(409, 'STORE_SELECTION_CHANGED');
  return result;
}

export const roleLabel: Record<string, string> = { admin: '店长', manager: '值班经理', frontdesk: '前台', housekeeping: '客房' };

export function identityMessage(error: unknown): string {
  if (!(error instanceof ClientIdentityError)) return '连接未确认，请重试。';
  switch (error.code) {
    case 'STORE_MAINTENANCE_ACTIVE': return '本店维护中，新增营业写入已暂停，本次操作未办理。';
    case 'INVALID_CREDENTIALS': return '账号或密码不正确。';
    case 'INVALID_PASSWORD_LENGTH': return '请填写至少 12 字符的新密码。';
    case 'INVITATION_NOT_USABLE': return '邀请码已过期、已使用或已撤销。';
    case 'INVITATION_ACCOUNT_REQUIRED':
    case 'SIGN_IN_REQUIRED': return '请先使用对应账号登录。';
    case 'RECOVERY_NOT_USABLE': return '找回码已过期、已使用或已失效。';
    case 'ACTIVATION_REQUIRED': return '请让本店店长重新启用该员工。';
    case 'STORE_SELECTION_CHANGED':
    case 'STORE_NOT_AVAILABLE':
    case 'STORE_ADMIN_REQUIRED': return '当前门店权限已变化，请重新选店。';
    default: return '未完成，请核对输入或稍后重试。';
  }
}
