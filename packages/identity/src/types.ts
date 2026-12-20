export const ROLES = ['admin', 'manager', 'frontdesk', 'housekeeping'] as const;
export type Role = typeof ROLES[number];

export class IdentityError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export function accountName(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._-]{3,64}$/.test(value)) {
    throw new IdentityError(422, 'INVALID_ACCOUNT');
  }
  return value.toLowerCase();
}

export function roleName(value: unknown): Role {
  if (typeof value !== 'string' || !ROLES.includes(value as Role)) throw new IdentityError(422, 'INVALID_ROLE');
  return value as Role;
}

export function uid(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) {
    throw new IdentityError(422, 'INVALID_IDENTIFIER');
  }
  return value.toLowerCase();
}

export function choiceVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2147483647) {
    throw new IdentityError(422, 'INVALID_SCOPE_VERSION');
  }
  return value;
}
