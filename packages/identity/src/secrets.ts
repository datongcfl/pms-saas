import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const dummy = Buffer.alloc(16).toString('base64url') + '.' + Buffer.alloc(32).toString('base64url');

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password, salt, 32, options,
    (error, result) => error ? reject(error) : resolve(result)));
}

export function validPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 12 && Buffer.byteLength(value) <= 256;
}

export async function hashPassword(password: string): Promise<string> {
  if (!validPassword(password)) throw new Error('INVALID_PASSWORD_LENGTH');
  const salt = randomBytes(16);
  return salt.toString('base64url') + '.' + (await derive(password, salt)).toString('base64url');
}

export async function verifyPassword(password: unknown, digest: string | undefined): Promise<boolean> {
  if (!validPassword(password)) return false;
  const [salt, hash] = (digest ?? dummy).split('.');
  const expected = Buffer.from(hash ?? '', 'base64url');
  if (expected.length !== 32) return false;
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'base64url')), expected) && digest !== undefined;
}

export const issueToken = () => randomBytes(32).toString('base64url');
export function tokenDigest(token: unknown): Buffer | null {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token)
    ? createHash('sha256').update(token).digest() : null;
}
