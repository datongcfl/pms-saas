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
CREATE TABLE pms_app.cleaning_confirm_grants(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,user_id uuid NOT NULL,enabled boolean NOT NULL,access_version int NOT NULL CHECK(access_version>0),
 PRIMARY KEY(tenant_id,property_id,user_id),FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id),
 FOREIGN KEY(tenant_id,user_id) REFERENCES pms_app.tenant_memberships(tenant_id,user_id));
ALTER TABLE pms_app.cleaning_confirm_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.cleaning_confirm_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY c08_clean_grant_read ON pms_app.cleaning_confirm_grants FOR SELECT TO pms_web_runtime USING(
 pms_app.employee_can_access(tenant_id,property_id,false) AND
 (user_id::text=current_setting('pms.actor_id',true) OR pms_app.employee_can_access(tenant_id,property_id,true)));
CREATE POLICY c08_clean_grant_insert ON pms_app.cleaning_confirm_grants FOR INSERT TO pms_web_runtime
 WITH CHECK(pms_app.employee_can_access(tenant_id,property_id,true));
CREATE POLICY c08_clean_grant_update ON pms_app.cleaning_confirm_grants FOR UPDATE TO pms_web_runtime
 USING(pms_app.employee_can_access(tenant_id,property_id,true)) WITH CHECK(pms_app.employee_can_access(tenant_id,property_id,true));
GRANT SELECT,INSERT ON pms_app.cleaning_confirm_grants TO pms_web_runtime;
GRANT UPDATE(enabled,access_version) ON pms_app.cleaning_confirm_grants TO pms_web_runtime;

CREATE FUNCTION pms_app.can_confirm_clean(t uuid,p uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
 SET search_path=pg_catalog AS $$
 SELECT pms_app.employee_can_access(t,p,false) AND (
  pms_app.employee_can_access(t,p,true) OR (
   EXISTS(SELECT 1 FROM pms_app.property_roles r WHERE r.tenant_id=t AND r.property_id=p
    AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role IN ('frontdesk','housekeeping'))
   AND EXISTS(SELECT 1 FROM pms_app.cleaning_confirm_grants g WHERE g.tenant_id=t AND g.property_id=p
    AND g.user_id::text=current_setting('pms.actor_id',true) AND g.enabled AND g.access_version::text=current_setting('pms.property_version',true))
  ));
$$;
REVOKE ALL ON FUNCTION pms_app.can_confirm_clean(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.can_confirm_clean(uuid,uuid) TO pms_web_runtime;
ALTER TABLE pms_app.cleaning_orders ADD COLUMN completed_by uuid REFERENCES pms_app.users,
 ADD CONSTRAINT c08_clean_actor_time CHECK ((completed_at IS NULL)=(completed_by IS NULL));
DROP POLICY c08_staff ON pms_app.cleaning_orders;
CREATE POLICY c08_clean_staff_read ON pms_app.cleaning_orders FOR SELECT TO pms_web_runtime USING(pms_app.inventory_staff(tenant_id,property_id,false));
CREATE POLICY c08_clean_staff_insert ON pms_app.cleaning_orders FOR INSERT TO pms_web_runtime WITH CHECK(pms_app.inventory_staff(tenant_id,property_id,false) AND completed_at IS NULL AND completed_by IS NULL);
CREATE POLICY c08_clean_confirm_read ON pms_app.cleaning_orders FOR SELECT TO pms_web_runtime USING(pms_app.can_confirm_clean(tenant_id,property_id));
CREATE POLICY c08_clean_confirm_write ON pms_app.cleaning_orders FOR UPDATE TO pms_web_runtime USING(pms_app.can_confirm_clean(tenant_id,property_id) AND completed_at IS NULL)
 WITH CHECK(pms_app.can_confirm_clean(tenant_id,property_id) AND completed_by::text=current_setting('pms.actor_id',true));
GRANT UPDATE(completed_at,completed_by) ON pms_app.cleaning_orders TO pms_web_runtime;
INSERT INTO pms_meta.schema_migrations(version) VALUES('0011');
