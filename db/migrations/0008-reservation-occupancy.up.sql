-- Preserve legacy bookings as confirmed and previously assigned rooms as soft.
ALTER TABLE pms_app.reservations
  ADD COLUMN status text NOT NULL DEFAULT 'confirmed'
    CHECK (status IN ('confirmed','checked_in','checked_out','cancelled','no_show')),
  ADD COLUMN room_locked boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT v11_locked_requires_assignment CHECK (NOT room_locked OR assigned_room_id IS NOT NULL);
GRANT UPDATE(room_locked) ON pms_app.reservations TO pms_web_runtime;

CREATE FUNCTION pms_app.reservation_blocks(s text, a timestamptz, z timestamptz,
  from_at timestamptz, until_at timestamptz)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
  SELECT (until_at IS NULL OR a < until_at)
    AND (s = 'checked_in' OR (s = 'confirmed' AND z > from_at))
$$;
REVOKE ALL ON FUNCTION pms_app.reservation_blocks(text,timestamptz,timestamptz,timestamptz,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.reservation_blocks(text,timestamptz,timestamptz,timestamptz,timestamptz) TO pms_web_runtime;

CREATE FUNCTION pms_app.require_reservation_write_version()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  IF current_setting('pms.reservation_write_version', true) IS DISTINCT FROM '0008' THEN
    RAISE EXCEPTION USING ERRCODE='P7507', MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION pms_app.require_reservation_write_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.require_reservation_write_version() TO pms_web_runtime;
CREATE TRIGGER reservation_write_fence BEFORE INSERT OR UPDATE ON pms_app.reservations
FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_reservation_write_version();
-- The existing 0007 trigger remains installed; after 0008 it requires the new occupancy protocol.
CREATE OR REPLACE FUNCTION pms_app.require_inventory_write_version()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  IF current_setting('pms.inventory_write_version', true) IS DISTINCT FROM '0008' THEN
    RAISE EXCEPTION USING ERRCODE='P7507', MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER maintenance_reservation_write_fence BEFORE INSERT ON pms_app.room_maintenance_periods
FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_reservation_write_version();
INSERT INTO pms_meta.schema_migrations(version) VALUES ('0008');
