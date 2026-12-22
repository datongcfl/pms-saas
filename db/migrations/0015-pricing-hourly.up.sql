-- B01: scoped, explicitly configured business rules. Existing reservations
-- keep their historic snapshots; nullable columns never infer a price.
CREATE TABLE pms_app.hourly_rules (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, room_type_id uuid NOT NULL,
 base_minutes integer NOT NULL CHECK(base_minutes>0),
 buffer_minutes integer NOT NULL CHECK(buffer_minutes>=0),
 grace_minutes integer NOT NULL CHECK(grace_minutes>=0),
 cents bigint NOT NULL CHECK(cents BETWEEN 0 AND 9007199254740991),
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 PRIMARY KEY(tenant_id,property_id,room_type_id),
 FOREIGN KEY(tenant_id,property_id,room_type_id) REFERENCES pms_app.room_types
);
CREATE TABLE pms_app.price_limits (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL,
 role text NOT NULL CHECK(role IN ('frontdesk','manager')),
 limit_cents bigint NOT NULL CHECK(limit_cents BETWEEN 0 AND 9007199254740991),
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 PRIMARY KEY(tenant_id,property_id,role),
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties
);
ALTER TABLE pms_app.reservations
 ADD COLUMN hourly_base_minutes integer, ADD COLUMN hourly_buffer_minutes integer,
 ADD COLUMN hourly_grace_minutes integer, ADD COLUMN hourly_base_cents bigint,
 ADD CONSTRAINT b01_hourly_snapshot_shape CHECK(
  (num_nonnulls(hourly_base_minutes,hourly_buffer_minutes,hourly_grace_minutes,hourly_base_cents)=0)
  OR (num_nonnulls(hourly_base_minutes,hourly_buffer_minutes,hourly_grace_minutes,hourly_base_cents)=4
  AND hourly_base_minutes>0 AND hourly_buffer_minutes>=0 AND hourly_grace_minutes>=0
  AND hourly_base_cents BETWEEN 0 AND 9007199254740991));
CREATE TABLE pms_app.price_adjustments (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, id uuid NOT NULL,
 sequence bigint GENERATED ALWAYS AS IDENTITY,
 reservation_id uuid NOT NULL, before_cents bigint NOT NULL CHECK(before_cents BETWEEN 0 AND 9007199254740991),
 after_cents bigint NOT NULL CHECK(after_cents BETWEEN 0 AND 9007199254740991),
 delta_cents bigint NOT NULL, abs_delta_cents bigint NOT NULL,
 reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 240),
 source text NOT NULL CHECK(source IN ('manual','system_auto')),
 confirm_zero_weight_split boolean NOT NULL DEFAULT false CHECK(NOT confirm_zero_weight_split OR source='manual'),
 actor_id uuid NOT NULL REFERENCES pms_app.users, authorized_by uuid REFERENCES pms_app.users,
 command text NOT NULL, operation_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,property_id,id),
 UNIQUE(tenant_id,property_id,actor_id,command,operation_id),
 FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations,
 FOREIGN KEY(tenant_id,property_id,actor_id,command,operation_id)
  REFERENCES pms_app.operations DEFERRABLE INITIALLY DEFERRED,
 CHECK(delta_cents=after_cents-before_cents AND abs_delta_cents=abs(delta_cents)),
 CHECK((source='manual' AND authorized_by IS NOT NULL AND delta_cents<>0) OR source='system_auto')
);
CREATE TABLE pms_app.hourly_postings (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, reservation_id uuid NOT NULL, business_day date NOT NULL,
 room_id uuid NOT NULL, room_type_id uuid NOT NULL, cents bigint NOT NULL CHECK(cents BETWEEN 0 AND 9007199254740991),
 actor_id uuid NOT NULL REFERENCES pms_app.users,
 PRIMARY KEY(tenant_id,property_id,reservation_id),
 FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations,
 FOREIGN KEY(tenant_id,property_id,room_id) REFERENCES pms_app.rooms,
 FOREIGN KEY(tenant_id,property_id,room_type_id) REFERENCES pms_app.room_types
);
CREATE INDEX b01_hourly_postings_day ON pms_app.hourly_postings(tenant_id,property_id,business_day);
CREATE INDEX b01_adjustments_reservation ON pms_app.price_adjustments(tenant_id,property_id,reservation_id,sequence);
CREATE TRIGGER hourly_rule_revision_guard BEFORE INSERT OR UPDATE ON pms_app.hourly_rules
 FOR EACH ROW EXECUTE FUNCTION pms_app.check_daily_rate_revision();
CREATE TRIGGER price_limit_revision_guard BEFORE INSERT OR UPDATE ON pms_app.price_limits
 FOR EACH ROW EXECUTE FUNCTION pms_app.check_daily_rate_revision();
CREATE FUNCTION pms_app.validate_new_hourly_snapshot() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN
 IF NEW.kind='hourly' AND NEW.hourly_base_minutes IS NULL THEN
  RAISE EXCEPTION USING ERRCODE='P7511',MESSAGE='HOURLY_RATE_NOT_CONFIGURED';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pms_app.validate_new_hourly_snapshot() FROM PUBLIC;
CREATE TRIGGER b01_new_hourly_snapshot BEFORE INSERT ON pms_app.reservations
 FOR EACH ROW EXECUTE FUNCTION pms_app.validate_new_hourly_snapshot();
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['hourly_rules','price_limits','price_adjustments','hourly_postings'] LOOP
  EXECUTE format('ALTER TABLE pms_app.%I ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE pms_app.%I FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('CREATE POLICY b01_scope_read ON pms_app.%I FOR SELECT TO pms_web_runtime USING(pms_app.inventory_staff(tenant_id,property_id,false))',t);
  EXECUTE format('CREATE POLICY b01_scope_insert ON pms_app.%I FOR INSERT TO pms_web_runtime WITH CHECK(pms_app.inventory_staff(tenant_id,property_id,%s))',t,CASE WHEN t IN ('hourly_rules','price_limits') THEN 'true' ELSE 'false' END);
  IF t IN ('hourly_rules','price_limits') THEN
   EXECUTE format('CREATE POLICY b01_scope_update ON pms_app.%I FOR UPDATE TO pms_web_runtime USING(pms_app.inventory_staff(tenant_id,property_id,true)) WITH CHECK(pms_app.inventory_staff(tenant_id,property_id,true))',t);
  END IF;
 END LOOP;
END $$;
GRANT SELECT,INSERT ON pms_app.hourly_rules,pms_app.price_limits,pms_app.price_adjustments,pms_app.hourly_postings TO pms_web_runtime;
GRANT UPDATE(base_minutes,buffer_minutes,grace_minutes,cents,revision) ON pms_app.hourly_rules TO pms_web_runtime;
GRANT UPDATE(limit_cents,revision) ON pms_app.price_limits TO pms_web_runtime;
GRANT INSERT(hourly_base_minutes,hourly_buffer_minutes,hourly_grace_minutes,hourly_base_cents) ON pms_app.reservations TO pms_web_runtime;
GRANT UPDATE(kind,begin_at,end_at,blocked_until) ON pms_app.reservations TO pms_web_runtime;
CREATE FUNCTION pms_app.require_b01_write_version() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN
 IF current_setting('pms.b01_write_version',true) IS DISTINCT FROM '0015' THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pms_app.require_b01_write_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.require_b01_write_version() TO pms_web_runtime;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['rooms','reservations','room_type_daily_rates','reservation_nightly_prices','folio_entries','nightly_postings','business_days','day_audits','stay_settlements','early_checkout_fees','cleaning_orders','linked_groups','linked_group_members','linked_transactions','linked_allocations','hourly_rules','price_limits','price_adjustments','hourly_postings','room_maintenance_periods'] LOOP
  EXECUTE format('CREATE TRIGGER b01_write_version BEFORE INSERT OR UPDATE OR DELETE ON pms_app.%I FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b01_write_version()',t);
 END LOOP;
END $$;
INSERT INTO pms_meta.schema_migrations(version) VALUES('0015');
