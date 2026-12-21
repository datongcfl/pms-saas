-- C06: allocations are private capacity holds; no room is presented as assigned
-- until the explicit assignment action is recorded on its own reservation.
ALTER TABLE pms_app.rooms ADD UNIQUE (tenant_id,property_id,id,room_type_id);

CREATE TABLE pms_app.reservations (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, id uuid NOT NULL,
 room_type_id uuid NOT NULL, held_room_id uuid NOT NULL, assigned_room_id uuid,
 begin_at timestamptz NOT NULL, end_at timestamptz NOT NULL, blocked_until timestamptz NOT NULL,
 kind text NOT NULL CHECK(kind IN ('overnight','hourly')),
 channel text NOT NULL CHECK(channel ~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'),
 channel_order_no text COLLATE "C" CHECK(channel_order_no IS NULL OR length(btrim(channel_order_no)) BETWEEN 1 AND 128),
 revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
 PRIMARY KEY(tenant_id,property_id,id),
 UNIQUE(tenant_id,property_id,channel,channel_order_no),
 CHECK(begin_at<end_at AND end_at<=blocked_until),
 CHECK(assigned_room_id IS NULL OR assigned_room_id=held_room_id),
 FOREIGN KEY(tenant_id,property_id,room_type_id) REFERENCES pms_app.room_types,
 FOREIGN KEY(tenant_id,property_id,held_room_id,room_type_id)
   REFERENCES pms_app.rooms(tenant_id,property_id,id,room_type_id),
 FOREIGN KEY(tenant_id,property_id,assigned_room_id,room_type_id)
   REFERENCES pms_app.rooms(tenant_id,property_id,id,room_type_id)
);
CREATE INDEX reservations_room_range ON pms_app.reservations(tenant_id,property_id,held_room_id,begin_at,blocked_until);
CREATE INDEX reservations_property_range ON pms_app.reservations(tenant_id,property_id,begin_at,id);

CREATE TABLE pms_app.room_maintenance_periods (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, id uuid NOT NULL, room_id uuid NOT NULL,
 begin_at timestamptz NOT NULL, end_at timestamptz NOT NULL,
 PRIMARY KEY(tenant_id,property_id,id),
 CHECK(begin_at<end_at),
 FOREIGN KEY(tenant_id,property_id,room_id) REFERENCES pms_app.rooms
);
CREATE INDEX c06_maintenance_range ON pms_app.room_maintenance_periods(tenant_id,property_id,room_id,begin_at,end_at);

CREATE FUNCTION pms_app.inventory_staff(t uuid,p uuid,managed boolean)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
  SELECT pms_app.employee_can_access(t,p,managed) AND EXISTS (
    SELECT 1 FROM pms_app.property_roles r
      WHERE r.tenant_id=t AND r.property_id=p
        AND r.user_id::text=nullif(current_setting('pms.actor_id',true),'')
        AND r.role IN ('admin','manager','frontdesk')
  )
$$;
REVOKE ALL ON FUNCTION pms_app.inventory_staff(uuid,uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.inventory_staff(uuid,uuid,boolean) TO pms_web_runtime;

ALTER TABLE pms_app.reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY c06_reservations_staff ON pms_app.reservations TO pms_web_runtime
 USING(pms_app.inventory_staff(tenant_id,property_id,false)) WITH CHECK(pms_app.inventory_staff(tenant_id,property_id,false));
GRANT SELECT,INSERT ON pms_app.reservations TO pms_web_runtime;
GRANT UPDATE(held_room_id,assigned_room_id,revision) ON pms_app.reservations TO pms_web_runtime;

ALTER TABLE pms_app.room_maintenance_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.room_maintenance_periods FORCE ROW LEVEL SECURITY;
CREATE POLICY c06_maintenance_read ON pms_app.room_maintenance_periods FOR SELECT TO pms_web_runtime
 USING(pms_app.inventory_staff(tenant_id,property_id,false));
CREATE POLICY c06_maintenance_write ON pms_app.room_maintenance_periods FOR INSERT TO pms_web_runtime
 WITH CHECK(pms_app.inventory_staff(tenant_id,property_id,true));
GRANT SELECT,INSERT ON pms_app.room_maintenance_periods TO pms_web_runtime;
INSERT INTO pms_meta.schema_migrations(version) VALUES ('0006');

