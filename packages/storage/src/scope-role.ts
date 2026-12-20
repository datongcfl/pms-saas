import type { Pool, PoolClient } from 'pg';

export type RuntimeGroup = 'pms_web_runtime' | 'pms_worker_runtime';

// Test the actual connected login, not a migration login temporarily SET ROLE'd
// into a weaker role. Runtime identities may inherit one restricted group only.
export async function runtimeRoleEligible(
  connection: Pool | PoolClient, group: RuntimeGroup,
): Promise<boolean> {
  const other = group === 'pms_web_runtime' ? 'pms_worker_runtime' : 'pms_web_runtime';
  const result = await connection.query<{ eligible: boolean }>(
    `SELECT current_user = session_user
        AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
        AND pg_has_role(current_user, $1, 'USAGE')
        AND NOT pg_has_role(current_user, $2, 'MEMBER')
        AND NOT EXISTS (
          SELECT 1 FROM pg_namespace
          WHERE nspname IN ('pms_app', 'pms_meta')
            AND pg_has_role(current_user, nspowner, 'MEMBER')
        ) AS eligible
      FROM pg_roles WHERE rolname = current_user`,
    [group, other],
  );
  return result.rows[0]?.eligible === true;
}
