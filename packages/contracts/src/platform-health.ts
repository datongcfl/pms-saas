export const API_ROOT = '/api/saas/v1';
export const HEALTH_PATH = `${API_ROOT}/health`;
export const READY_PATH = `${API_ROOT}/ready`;

export type Readiness =
  | { status: 'ready' }
  | { status: 'not_ready'; code: 'DATABASE_NOT_READY' };
