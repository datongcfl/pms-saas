-- V1.1 registered 0009 pricing migration; requires 0008 reservation occupancy.
ALTER TABLE pms_app.reservations ADD UNIQUE(tenant_id,property_id,id,room_type_id);

CREATE TABLE pms_app.room_type_daily_rates (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, room_type_id uuid NOT NULL,
 stay_date date NOT NULL CHECK(stay_date BETWEEN DATE '1000-01-01' AND DATE '9999-12-31'),
 id uuid NOT NULL, cents bigint NOT NULL CHECK(cents BETWEEN 0 AND 9007199254740991),
 revision integer NOT NULL DEFAULT 1 CHECK(revision > 0),
 PRIMARY KEY(tenant_id,property_id,room_type_id,stay_date),
 UNIQUE(tenant_id,property_id,id),
 UNIQUE(tenant_id,property_id,room_type_id,stay_date,id),
 FOREIGN KEY(tenant_id,property_id,room_type_id) REFERENCES pms_app.room_types
);
-- Runtime cannot skip a version or rewrite a past revision.
CREATE FUNCTION pms_app.check_daily_rate_revision()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revision <> 1 THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='RATE_INITIAL_REVISION_INVALID';
    END IF;
  ELSIF NEW.revision::bigint <> OLD.revision::bigint + 1 THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='RATE_REVISION_NOT_NEXT';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION pms_app.check_daily_rate_revision() FROM PUBLIC;
CREATE TRIGGER daily_rate_revision_guard BEFORE INSERT OR UPDATE ON pms_app.room_type_daily_rates
 FOR EACH ROW EXECUTE FUNCTION pms_app.check_daily_rate_revision();

CREATE TABLE pms_app.reservation_nightly_prices (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, reservation_id uuid NOT NULL,
 room_type_id uuid NOT NULL, stay_date date NOT NULL,
 cents bigint NOT NULL CHECK(cents BETWEEN 0 AND 9007199254740991),
 source text NOT NULL CHECK(source='public_calendar'),
 currency text NOT NULL CHECK(currency='CNY'),
 rate_id uuid NOT NULL, rate_revision integer NOT NULL CHECK(rate_revision>0),
 PRIMARY KEY(tenant_id,property_id,reservation_id,stay_date),
 FOREIGN KEY(tenant_id,property_id,reservation_id,room_type_id)
   REFERENCES pms_app.reservations(tenant_id,property_id,id,room_type_id),
 FOREIGN KEY(tenant_id,property_id,room_type_id,stay_date,rate_id)
   REFERENCES pms_app.room_type_daily_rates(tenant_id,property_id,room_type_id,stay_date,id)
);
ALTER TABLE pms_app.room_type_daily_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.room_type_daily_rates FORCE ROW LEVEL SECURITY;
ALTER TABLE pms_app.reservation_nightly_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.reservation_nightly_prices FORCE ROW LEVEL SECURITY;
CREATE POLICY daily_rates_read ON pms_app.room_type_daily_rates FOR SELECT TO pms_web_runtime
 USING(pms_app.inventory_staff(tenant_id,property_id,false));
CREATE POLICY daily_rates_admin_insert ON pms_app.room_type_daily_rates FOR INSERT TO pms_web_runtime
 WITH CHECK(pms_app.inventory_staff(tenant_id,property_id,true) AND EXISTS (
 SELECT 1 FROM pms_app.property_roles r WHERE r.tenant_id=room_type_daily_rates.tenant_id
 AND r.property_id=room_type_daily_rates.property_id AND r.role='admin'
 AND r.user_id::text=nullif(current_setting('pms.actor_id',true),'')
 ));
CREATE POLICY daily_rates_admin_update ON pms_app.room_type_daily_rates FOR UPDATE TO pms_web_runtime
 USING(pms_app.inventory_staff(tenant_id,property_id,true) AND EXISTS (
 SELECT 1 FROM pms_app.property_roles r WHERE r.tenant_id=room_type_daily_rates.tenant_id
 AND r.property_id=room_type_daily_rates.property_id AND r.role='admin'
 AND r.user_id::text=nullif(current_setting('pms.actor_id',true),'')
 ));
CREATE POLICY nightly_prices_read ON pms_app.reservation_nightly_prices FOR SELECT TO pms_web_runtime
 USING(pms_app.inventory_staff(tenant_id,property_id,false));
CREATE POLICY nightly_prices_insert ON pms_app.reservation_nightly_prices FOR INSERT TO pms_web_runtime
 WITH CHECK(pms_app.inventory_staff(tenant_id,property_id,false));
GRANT SELECT ON pms_app.room_type_daily_rates TO pms_web_runtime;
GRANT INSERT(tenant_id,property_id,room_type_id,stay_date,id,cents) ON pms_app.room_type_daily_rates TO pms_web_runtime;
GRANT SELECT,INSERT ON pms_app.reservation_nightly_prices TO pms_web_runtime;
GRANT UPDATE(cents,revision) ON pms_app.room_type_daily_rates TO pms_web_runtime;
-- Old 0008 API processes may still assign existing rooms; they cannot create new unpriced overnight reservations.
CREATE FUNCTION pms_app.require_priced_overnight_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.kind='overnight' AND current_setting('pms.pricing_write_version',true) IS DISTINCT FROM '0009' THEN
    RAISE EXCEPTION USING ERRCODE='P7507', MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION pms_app.require_priced_overnight_insert() FROM PUBLIC;
CREATE TRIGGER priced_overnight_insert BEFORE INSERT ON pms_app.reservations
FOR EACH ROW EXECUTE FUNCTION pms_app.require_priced_overnight_insert();
INSERT INTO pms_meta.schema_migrations(version) VALUES ('0009');
