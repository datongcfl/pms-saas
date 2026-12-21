-- Stable UUIDs and old room numbers survive this additive migration.
DO $$
DECLARE catalog text;
BEGIN
  FOREACH catalog IN ARRAY ARRAY['floors','room_types'] LOOP
    EXECUTE format('ALTER TABLE pms_app.%I ADD COLUMN code text',catalog);
    EXECUTE format('CREATE POLICY c05_owner_update ON pms_app.%I TO CURRENT_USER USING (true)',catalog);
    EXECUTE format('UPDATE pms_app.%I SET code = ''OLD-'' || upper(id::text)',catalog);
    EXECUTE format('DROP POLICY c05_owner_update ON pms_app.%I',catalog);
    EXECUTE format('ALTER TABLE pms_app.%I ALTER COLUMN code SET NOT NULL, ADD UNIQUE (tenant_id,property_id,code), ADD CHECK (code ~ ''^[A-Z0-9][A-Z0-9_-]{0,47}$'')',catalog);
  END LOOP;
END $$;
ALTER TABLE pms_app.rooms
  ADD COLUMN enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN maintenance_locked boolean NOT NULL DEFAULT false,
  ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision > 0);
CREATE TABLE pms_app.room_manual_rates (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, room_id uuid NOT NULL,
 cents bigint CHECK (cents BETWEEN 0 AND 9007199254740991),
 PRIMARY KEY (tenant_id,property_id,room_id),
 FOREIGN KEY (tenant_id,property_id,room_id) REFERENCES pms_app.rooms(tenant_id,property_id,id)
);
ALTER TABLE pms_app.room_manual_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.room_manual_rates FORCE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,UPDATE ON pms_app.room_manual_rates TO pms_web_runtime;
CREATE POLICY c05_admin_only ON pms_app.room_manual_rates TO pms_web_runtime
 USING (pms_app.employee_can_access(tenant_id,property_id,true))
 WITH CHECK (pms_app.employee_can_access(tenant_id,property_id,true));
-- Catalog identities and scope columns are write-once; no hard-delete grant.
REVOKE UPDATE, DELETE ON pms_app.floors, pms_app.room_types, pms_app.rooms FROM pms_web_runtime;
GRANT UPDATE (code, display_name) ON pms_app.floors, pms_app.room_types TO pms_web_runtime;
GRANT UPDATE (room_no, enabled, maintenance_locked, revision) ON pms_app.rooms TO pms_web_runtime;
REVOKE UPDATE, DELETE ON pms_app.room_manual_rates FROM pms_web_runtime;
GRANT UPDATE (cents) ON pms_app.room_manual_rates TO pms_web_runtime;
INSERT INTO pms_meta.schema_migrations(version) VALUES ('0005');

