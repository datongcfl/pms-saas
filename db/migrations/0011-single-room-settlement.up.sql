-- Reject incomplete predecessor schema. No in-place rewrite of 0010.
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='pms_app' AND c.relname='c07_one_physical_stay_per_room' AND i.indrelid='pms_app.reservations'::regclass
 AND i.indisvalid AND i.indisunique AND i.indpred IS NOT NULL) THEN
 RAISE EXCEPTION 'C07 physical occupancy index missing';
 END IF;
END $$;
CREATE TABLE pms_app.business_days(tenant_id uuid NOT NULL,property_id uuid NOT NULL,business_day date NOT NULL,
 PRIMARY KEY(tenant_id,property_id),FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id));
CREATE TABLE pms_app.nightly_postings(tenant_id uuid NOT NULL,property_id uuid NOT NULL,reservation_id uuid NOT NULL,stay_date date NOT NULL,cents bigint NOT NULL CHECK(cents BETWEEN 0 AND 9007199254740991),room_id uuid NOT NULL,room_type_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,property_id,reservation_id,stay_date),FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations,
 FOREIGN KEY(tenant_id,property_id,room_id,room_type_id) REFERENCES pms_app.rooms(tenant_id,property_id,id,room_type_id));
CREATE TABLE pms_app.day_audits(tenant_id uuid NOT NULL,property_id uuid NOT NULL,business_day date NOT NULL,posted_cents bigint NOT NULL,posted_count int NOT NULL, accounting_snapshot jsonb NOT NULL,
 PRIMARY KEY(tenant_id,property_id,business_day), FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id));
ALTER TABLE pms_app.folio_entries ADD COLUMN business_day date;
CREATE TABLE pms_app.stay_settlements(tenant_id uuid NOT NULL,property_id uuid NOT NULL,reservation_id uuid NOT NULL,business_day date NOT NULL,deposit_applied_cents bigint NOT NULL CHECK(deposit_applied_cents>=0),
 PRIMARY KEY(tenant_id,property_id,reservation_id),FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations);
CREATE TABLE pms_app.cleaning_orders(tenant_id uuid NOT NULL,property_id uuid NOT NULL,reservation_id uuid NOT NULL,room_id uuid NOT NULL,completed_at timestamptz,
 PRIMARY KEY(tenant_id,property_id,reservation_id),FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations,
 FOREIGN KEY(tenant_id,property_id,room_id) REFERENCES pms_app.rooms);
CREATE UNIQUE INDEX c08_room_dirty_once ON pms_app.cleaning_orders(tenant_id,property_id,room_id) WHERE completed_at IS NULL;
DO $$ DECLARE tbl text; BEGIN
 FOREACH tbl IN ARRAY ARRAY['business_days','nightly_postings','day_audits','stay_settlements','cleaning_orders'] LOOP
 EXECUTE format('ALTER TABLE pms_app.%I ENABLE ROW LEVEL SECURITY',tbl);
 EXECUTE format('ALTER TABLE pms_app.%I FORCE ROW LEVEL SECURITY',tbl);
 EXECUTE format('CREATE POLICY c08_staff ON pms_app.%I TO pms_web_runtime USING(pms_app.inventory_staff(tenant_id,property_id,false)) WITH CHECK(pms_app.inventory_staff(tenant_id,property_id,false))',tbl);
 EXECUTE format('GRANT SELECT, INSERT ON pms_app.%I TO pms_web_runtime',tbl);
 END LOOP;
END $$;
GRANT UPDATE(business_day) ON pms_app.business_days TO pms_web_runtime;
CREATE FUNCTION pms_app.require_c08_status_version() RETURNS trigger
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
 BEGIN
 IF current_setting('pms.settlement_write_version',true) IS DISTINCT FROM '0011' THEN
  RAISE EXCEPTION USING ERRCODE='P7507', MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF;
 RETURN NULL;
 END $$;
REVOKE ALL ON FUNCTION pms_app.require_c08_status_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.require_c08_status_version() TO pms_web_runtime;
CREATE TRIGGER c08_require_status_version BEFORE UPDATE OF status ON pms_app.reservations
 FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_c08_status_version();
ALTER TABLE pms_app.folio_entries ADD CONSTRAINT new_folio_has_business_day CHECK (business_day IS NOT NULL) NOT VALID;
INSERT INTO pms_meta.schema_migrations(version) VALUES('0011');
