export type Config = {
  databaseUrl: string;
  host: string;
  port: number;
};

export class ConfigurationError extends Error {}

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new ConfigurationError('DATABASE_URL is required');
  }

  try {
    if (databaseUrl !== databaseUrl.trim()) throw new Error();
    const parsed = new URL(databaseUrl);
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
      || !parsed.hostname || parsed.pathname.length < 2 || parsed.hash) {
      throw new Error();
    }
  } catch {
    throw new ConfigurationError('DATABASE_URL must specify a PostgreSQL host and database');
  }

  const host = env.PMS_HOST ?? '127.0.0.1';
  const rawPort = env.PMS_PORT ?? '3000';
  const port = Number(rawPort);
  if (!host || host !== host.trim() || !/^\d+$/.test(rawPort)
    || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigurationError('PMS_HOST or PMS_PORT is invalid');
  }

  return { databaseUrl, host, port };
}

export function startupMessage(error: unknown, fallback: string): string {
  return error instanceof ConfigurationError ? error.message : fallback;
}

// Keep the archived C01 suite reproducible without treating a C01-only
// database as ready for the current cloud version.
export function allowLocalC01Verification(databaseUrl: string, env: NodeJS.ProcessEnv): boolean {
  if (env.PMS_C01_VERIFY_BOOTSTRAP !== '1') return false;
  const url = new URL(databaseUrl);
  return ['127.0.0.1', 'localhost'].includes(url.hostname)
    && /^\/pms_c01_[a-z0-9_]+$/.test(url.pathname) && !url.search && !url.hash;
}
