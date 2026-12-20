DO $$
BEGIN
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('pms_identity_runtime', 'pms_identity_operator')
      AND NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) <> 2
    OR pg_has_role(current_user, 'pms_identity_runtime', 'MEMBER')
    OR pg_has_role(current_user, 'pms_identity_operator', 'MEMBER')
  THEN RAISE EXCEPTION 'C03 requires separate restricted identity groups'; END IF;
END $$;

CREATE SCHEMA pms_identity;
REVOKE ALL ON SCHEMA pms_identity FROM PUBLIC;

CREATE TABLE pms_identity.database_binding (
  singleton boolean PRIMARY KEY CHECK (singleton),
  id uuid NOT NULL
);
INSERT INTO pms_identity.database_binding VALUES (true, gen_random_uuid());

CREATE TABLE pms_identity.credentials (
  user_id uuid PRIMARY KEY REFERENCES pms_app.users(id),
  password_digest text NOT NULL,
  credential_version integer NOT NULL DEFAULT 1 CHECK (credential_version > 0)
);
CREATE TABLE pms_identity.property_access (
  tenant_id uuid NOT NULL,
  property_id uuid NOT NULL,
  user_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  enabled boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, property_id, user_id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES pms_app.properties(tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES pms_app.tenant_memberships(tenant_id, user_id)
);
-- Preserve C02's existing scope associations without creating credentials/accounts.
CREATE POLICY c03_owner_backfill ON pms_app.property_roles FOR SELECT TO CURRENT_USER USING (true);
INSERT INTO pms_identity.property_access (tenant_id, property_id, user_id)
  SELECT DISTINCT tenant_id, property_id, user_id FROM pms_app.property_roles;
DROP POLICY c03_owner_backfill ON pms_app.property_roles;

CREATE TABLE pms_identity.sessions (
  token_digest bytea PRIMARY KEY CHECK (octet_length(token_digest) = 32),
  user_id uuid NOT NULL REFERENCES pms_app.users(id),
  credential_version integer NOT NULL CHECK (credential_version > 0),
  expires_at timestamptz NOT NULL,
  selection_version integer NOT NULL DEFAULT 0 CHECK (selection_version >= 0),
  tenant_id uuid,
  property_id uuid,
  membership_version integer,
  property_version integer,
  CHECK (num_nonnulls(tenant_id, property_id, membership_version, property_version) IN (0,4)),
  FOREIGN KEY (tenant_id, property_id, user_id) REFERENCES pms_identity.property_access(tenant_id, property_id, user_id)
);
CREATE INDEX sessions_user ON pms_identity.sessions(user_id);

CREATE TABLE pms_identity.invitations (
  token_digest bytea PRIMARY KEY CHECK (octet_length(token_digest) = 32),
  tenant_id uuid NOT NULL,
  property_id uuid NOT NULL,
  issuer_id uuid NOT NULL,
  issued_scope_version integer NOT NULL CHECK (issued_scope_version > 0),
  account_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin', 'manager', 'frontdesk', 'housekeeping')),
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  FOREIGN KEY (tenant_id, property_id, issuer_id) REFERENCES pms_identity.property_access(tenant_id, property_id, user_id)
);
CREATE INDEX invitations_subject ON pms_identity.invitations(tenant_id, property_id, account_name);

CREATE TABLE pms_identity.recoveries (
  token_digest bytea PRIMARY KEY CHECK (octet_length(token_digest) = 32),
  user_id uuid NOT NULL REFERENCES pms_app.users(id),
  credential_version integer NOT NULL CHECK (credential_version > 0),
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz
);
CREATE INDEX recoveries_user ON pms_identity.recoveries(user_id);

-- Identity roles cannot see the business catalogue. The Web role can inspect
-- only the same transaction-bound access row via its scoped policy below.
GRANT USAGE ON SCHEMA pms_app, pms_meta, pms_identity TO pms_identity_runtime, pms_identity_operator;
GRANT USAGE ON SCHEMA pms_identity TO pms_web_runtime;
GRANT SELECT ON pms_meta.schema_migrations TO pms_identity_runtime, pms_identity_operator;
GRANT SELECT ON pms_identity.database_binding TO pms_identity_runtime, pms_identity_operator, pms_web_runtime;
GRANT SELECT ON pms_identity.property_access TO pms_web_runtime;
GRANT SELECT ON pms_app.users, pms_app.properties, pms_app.tenant_memberships, pms_app.property_roles TO pms_identity_runtime;
GRANT INSERT ON pms_app.users, pms_app.tenant_memberships, pms_app.property_roles TO pms_identity_runtime;
GRANT SELECT ON pms_app.users TO pms_identity_operator;
GRANT INSERT ON pms_app.tenants, pms_app.properties, pms_app.users, pms_app.tenant_memberships, pms_app.property_roles TO pms_identity_operator;

GRANT SELECT, INSERT ON pms_identity.credentials, pms_identity.property_access TO pms_identity_runtime;
GRANT UPDATE (password_digest, credential_version) ON pms_identity.credentials TO pms_identity_runtime;
GRANT UPDATE (version, enabled) ON pms_identity.property_access TO pms_identity_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON pms_identity.sessions TO pms_identity_runtime;
GRANT SELECT, INSERT ON pms_identity.invitations TO pms_identity_runtime;
GRANT UPDATE (claimed_at) ON pms_identity.invitations TO pms_identity_runtime;
GRANT SELECT ON pms_identity.recoveries TO pms_identity_runtime;
GRANT UPDATE (claimed_at) ON pms_identity.recoveries TO pms_identity_runtime;
GRANT SELECT (user_id, credential_version), INSERT ON pms_identity.credentials TO pms_identity_operator;
GRANT INSERT ON pms_identity.property_access, pms_identity.recoveries TO pms_identity_operator;

CREATE POLICY c03_identity_read ON pms_app.users FOR SELECT TO pms_identity_runtime, pms_identity_operator USING (true);
CREATE POLICY c03_identity_insert ON pms_app.users FOR INSERT TO pms_identity_runtime, pms_identity_operator WITH CHECK (true);
CREATE POLICY c03_identity_read ON pms_app.properties FOR SELECT TO pms_identity_runtime USING (true);
CREATE POLICY c03_operator_insert ON pms_app.properties FOR INSERT TO pms_identity_operator WITH CHECK (true);
CREATE POLICY c03_operator_insert ON pms_app.tenants FOR INSERT TO pms_identity_operator WITH CHECK (true);
CREATE POLICY c03_identity_read ON pms_app.tenant_memberships FOR SELECT TO pms_identity_runtime USING (true);
CREATE POLICY c03_identity_insert ON pms_app.tenant_memberships FOR INSERT TO pms_identity_runtime, pms_identity_operator WITH CHECK (true);
CREATE POLICY c03_identity_read ON pms_app.property_roles FOR SELECT TO pms_identity_runtime USING (true);
CREATE POLICY c03_identity_insert ON pms_app.property_roles FOR INSERT TO pms_identity_runtime, pms_identity_operator WITH CHECK (true);

ALTER TABLE pms_identity.property_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_identity.property_access FORCE ROW LEVEL SECURITY;
CREATE POLICY c03_identity_read ON pms_identity.property_access FOR SELECT TO pms_identity_runtime USING (true);
CREATE POLICY c03_identity_insert ON pms_identity.property_access FOR INSERT TO pms_identity_runtime, pms_identity_operator WITH CHECK (true);
CREATE POLICY c03_identity_update ON pms_identity.property_access FOR UPDATE TO pms_identity_runtime USING (true) WITH CHECK (true);
CREATE POLICY c03_scope_read ON pms_identity.property_access FOR SELECT TO pms_web_runtime USING (
  pms_app.in_scope(tenant_id, property_id)
  AND user_id::text = nullif(current_setting('pms.actor_id', true), '')
);

CREATE OR REPLACE FUNCTION pms_app.employee_can_access(row_tenant uuid, row_property uuid, for_write boolean)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT pms_app.in_scope(row_tenant, row_property) AND EXISTS (
    SELECT 1 FROM pms_app.property_roles AS p
    JOIN pms_app.tenant_memberships AS m ON (m.tenant_id, m.user_id) = (p.tenant_id, p.user_id)
    JOIN pms_app.users AS u ON u.id = m.user_id
    JOIN pms_identity.property_access AS a ON (a.tenant_id, a.property_id, a.user_id) = (p.tenant_id, p.property_id, p.user_id)
    WHERE p.tenant_id = row_tenant AND p.property_id = row_property
      AND p.user_id::text = nullif(current_setting('pms.actor_id', true), '')
      AND m.authorization_version::text = nullif(current_setting('pms.authorization_version', true), '')
      AND a.version::text = nullif(current_setting('pms.property_version', true), '')
      AND m.enabled AND u.enabled AND a.enabled AND (NOT for_write OR p.role = 'admin')
  )
$$;

INSERT INTO pms_meta.schema_migrations(version) VALUES ('0003');
