-- C02: no customer rows, credentials, or business workflows are seeded here.
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_roles
      WHERE rolname IN ('pms_web_runtime', 'pms_worker_runtime')
        AND NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) <> 2
  THEN
    RAISE EXCEPTION 'C02 requires two pre-provisioned restricted runtime groups';
  END IF;
  IF pg_catalog.pg_has_role(current_user, 'pms_web_runtime', 'MEMBER')
     OR pg_catalog.pg_has_role(current_user, 'pms_worker_runtime', 'MEMBER')
  THEN
    RAISE EXCEPTION 'C02 migration owner must be separate from the runtime roles';
  END IF;
END $$;

CREATE SCHEMA pms_app;
REVOKE ALL ON SCHEMA pms_app FROM PUBLIC;

CREATE TABLE pms_app.tenants (
  id uuid PRIMARY KEY,
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0)
);

CREATE TABLE pms_app.users (
  id uuid PRIMARY KEY,
  account_name text NOT NULL UNIQUE CHECK (length(btrim(account_name)) > 0),
  enabled boolean NOT NULL DEFAULT true
);

CREATE TABLE pms_app.tenant_memberships (
  tenant_id uuid NOT NULL REFERENCES pms_app.tenants(id),
  user_id uuid NOT NULL REFERENCES pms_app.users(id),
  enabled boolean NOT NULL DEFAULT true,
  authorization_version integer NOT NULL DEFAULT 1 CHECK (authorization_version > 0),
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE pms_app.properties (
  tenant_id uuid NOT NULL REFERENCES pms_app.tenants(id),
  id uuid NOT NULL,
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE pms_app.property_roles (
  tenant_id uuid NOT NULL,
  property_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('admin', 'manager', 'frontdesk', 'housekeeping')),
  PRIMARY KEY (tenant_id, property_id, user_id, role),
  FOREIGN KEY (tenant_id, property_id) REFERENCES pms_app.properties(tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES pms_app.tenant_memberships(tenant_id, user_id)
);

CREATE TABLE pms_app.floors (
  tenant_id uuid NOT NULL,
  property_id uuid NOT NULL,
  id uuid NOT NULL,
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  PRIMARY KEY (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES pms_app.properties(tenant_id, id)
);

CREATE TABLE pms_app.room_types (
  tenant_id uuid NOT NULL,
  property_id uuid NOT NULL,
  id uuid NOT NULL,
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  PRIMARY KEY (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES pms_app.properties(tenant_id, id)
);

CREATE TABLE pms_app.rooms (
  tenant_id uuid NOT NULL,
  property_id uuid NOT NULL,
  id uuid NOT NULL,
  room_no text NOT NULL CHECK (length(btrim(room_no)) > 0),
  floor_id uuid NOT NULL,
  room_type_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, property_id, id),
  UNIQUE (tenant_id, property_id, room_no),
  FOREIGN KEY (tenant_id, property_id) REFERENCES pms_app.properties(tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, floor_id) REFERENCES pms_app.floors(tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, property_id, room_type_id) REFERENCES pms_app.room_types(tenant_id, property_id, id)
);

CREATE FUNCTION pms_app.in_scope(row_tenant uuid, row_property uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT coalesce(
    row_tenant::text = nullif(current_setting('pms.tenant_id', true), '')
    AND row_property::text = nullif(current_setting('pms.property_id', true), ''),
    false
  )
$$;

CREATE FUNCTION pms_app.employee_can_access(row_tenant uuid, row_property uuid, for_write boolean)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT pms_app.in_scope(row_tenant, row_property) AND EXISTS (
    SELECT 1
    FROM pms_app.property_roles AS p
    JOIN pms_app.tenant_memberships AS m ON (m.tenant_id, m.user_id) = (p.tenant_id, p.user_id)
    JOIN pms_app.users AS u ON u.id = m.user_id
    WHERE p.tenant_id = row_tenant AND p.property_id = row_property
      AND p.user_id::text = nullif(current_setting('pms.actor_id', true), '')
      AND m.authorization_version::text = nullif(current_setting('pms.authorization_version', true), '')
      AND m.enabled AND u.enabled AND (NOT for_write OR p.role = 'admin')
  )
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA pms_app FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pms_app FROM PUBLIC;
GRANT USAGE ON SCHEMA pms_app, pms_meta TO pms_web_runtime, pms_worker_runtime;
GRANT SELECT ON pms_meta.schema_migrations TO pms_web_runtime, pms_worker_runtime;
GRANT EXECUTE ON FUNCTION pms_app.in_scope(uuid, uuid) TO pms_web_runtime, pms_worker_runtime;
GRANT EXECUTE ON FUNCTION pms_app.employee_can_access(uuid, uuid, boolean) TO pms_web_runtime;
GRANT SELECT ON pms_app.users, pms_app.tenant_memberships, pms_app.property_roles TO pms_web_runtime;
GRANT SELECT ON pms_app.properties, pms_app.floors, pms_app.room_types, pms_app.rooms TO pms_web_runtime;
GRANT SELECT ON pms_app.properties, pms_app.rooms TO pms_worker_runtime;
GRANT INSERT, UPDATE ON pms_app.floors, pms_app.room_types, pms_app.rooms TO pms_web_runtime;

ALTER TABLE pms_app.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.tenants FORCE ROW LEVEL SECURITY;
ALTER TABLE pms_app.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.users FORCE ROW LEVEL SECURITY;
ALTER TABLE pms_app.tenant_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.tenant_memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE pms_app.property_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.property_roles FORCE ROW LEVEL SECURITY;
ALTER TABLE pms_app.properties ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.properties FORCE ROW LEVEL SECURITY;
ALTER TABLE pms_app.floors ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.floors FORCE ROW LEVEL SECURITY;
ALTER TABLE pms_app.room_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.room_types FORCE ROW LEVEL SECURITY;
ALTER TABLE pms_app.rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.rooms FORCE ROW LEVEL SECURITY;

CREATE POLICY own_actor ON pms_app.users FOR SELECT TO pms_web_runtime USING (
  id::text = nullif(current_setting('pms.actor_id', true), '')
);
CREATE POLICY own_membership ON pms_app.tenant_memberships FOR SELECT TO pms_web_runtime USING (
  tenant_id::text = nullif(current_setting('pms.tenant_id', true), '')
  AND user_id::text = nullif(current_setting('pms.actor_id', true), '')
);
CREATE POLICY own_scoped_role ON pms_app.property_roles FOR SELECT TO pms_web_runtime USING (
  pms_app.in_scope(tenant_id, property_id)
  AND user_id::text = nullif(current_setting('pms.actor_id', true), '')
);
CREATE POLICY employee_property_read ON pms_app.properties FOR SELECT TO pms_web_runtime USING (
  pms_app.employee_can_access(tenant_id, id, false)
);
CREATE POLICY worker_property_read ON pms_app.properties FOR SELECT TO pms_worker_runtime USING (
  pms_app.in_scope(tenant_id, id)
);
CREATE POLICY worker_room_read ON pms_app.rooms FOR SELECT TO pms_worker_runtime USING (
  pms_app.in_scope(tenant_id, property_id)
);

-- The three initial catalogue tables use the same read/write scope rules.
DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['floors', 'room_types', 'rooms'] LOOP
    EXECUTE format(
      'CREATE POLICY employee_read ON pms_app.%I FOR SELECT TO pms_web_runtime USING
       (pms_app.employee_can_access(tenant_id, property_id, false))',
      table_name
    );
    EXECUTE format(
      'CREATE POLICY employee_insert ON pms_app.%I FOR INSERT TO pms_web_runtime WITH CHECK
       (pms_app.employee_can_access(tenant_id, property_id, true))',
      table_name
    );
    EXECUTE format(
      'CREATE POLICY employee_update ON pms_app.%I FOR UPDATE TO pms_web_runtime USING
       (pms_app.employee_can_access(tenant_id, property_id, true)) WITH CHECK
       (pms_app.employee_can_access(tenant_id, property_id, true))',
      table_name
    );
  END LOOP;
END $$;

INSERT INTO pms_meta.schema_migrations(version) VALUES ('0002');
