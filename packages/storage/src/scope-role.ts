import type { Pool, PoolClient } from 'pg';

const groups = ['pms_web_runtime', 'pms_worker_runtime', 'pms_identity_runtime', 'pms_identity_operator'] as const;
export type RuntimeGroup = typeof groups[number];

// Test the actual connected login, not a migration login temporarily SET ROLE'd
// into a weaker role. Runtime identities may inherit one restricted group only.
export async function runtimeRoleEligible(
  connection: Pool | PoolClient, group: RuntimeGroup,
): Promise<boolean> {
  const others = groups.filter(value => value !== group);
  const result = await connection.query<{ eligible: boolean }>(
    `SELECT current_user = session_user
        AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
        AND pg_has_role(current_user, $1, 'USAGE')
        AND NOT EXISTS (SELECT 1 FROM pg_roles conflicting WHERE conflicting.rolname=ANY($2::text[])
          AND pg_has_role(current_user, conflicting.oid, 'MEMBER'))
        AND NOT EXISTS (
          SELECT 1 FROM pg_namespace
          WHERE nspname IN ('pms_app', 'pms_meta', 'pms_identity', 'pms_service', 'pms_support', 'pms_integration', 'pms_ai', 'pms_recovery', 'pms_maintenance')
            AND pg_has_role(current_user, nspowner, 'MEMBER')
        ) AS eligible
      FROM pg_roles WHERE rolname = current_user`,
    [group, others],
  );
  return result.rows[0]?.eligible === true;
}
