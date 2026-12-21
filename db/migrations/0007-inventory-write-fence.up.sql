-- Opt-in per catalog transaction only, after authoritative occupancy and
-- type serialization. Old processes cannot opt in. This is a rollout
-- compatibility fence, not an authorization credential; RLS stays in force.
CREATE FUNCTION pms_app.require_inventory_write_version()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  IF current_setting('pms.inventory_write_version', true) IS DISTINCT FROM '0007' THEN
    RAISE EXCEPTION USING ERRCODE='P7507', MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION pms_app.require_inventory_write_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.require_inventory_write_version() TO pms_web_runtime;
CREATE TRIGGER room_inventory_write_fence
BEFORE UPDATE OF enabled,maintenance_locked ON pms_app.rooms
FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_inventory_write_version();
INSERT INTO pms_meta.schema_migrations(version) VALUES ('0007');
