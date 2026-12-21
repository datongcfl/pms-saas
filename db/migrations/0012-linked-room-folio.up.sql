CREATE TABLE pms_app.linked_groups(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,id uuid NOT NULL,payer_reservation_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,property_id,id),
 FOREIGN KEY(tenant_id,property_id,payer_reservation_id) REFERENCES pms_app.reservations);
CREATE TABLE pms_app.linked_group_members(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,group_id uuid NOT NULL,reservation_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,property_id,group_id,reservation_id), UNIQUE(tenant_id,property_id,reservation_id),
 FOREIGN KEY(tenant_id,property_id,group_id) REFERENCES pms_app.linked_groups,
 FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations);
ALTER TABLE pms_app.linked_groups ADD CONSTRAINT linked_payer_is_member
 FOREIGN KEY(tenant_id,property_id,id,payer_reservation_id) REFERENCES pms_app.linked_group_members(tenant_id,property_id,group_id,reservation_id) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE pms_app.linked_transactions(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,id uuid NOT NULL,group_id uuid NOT NULL,
 category text NOT NULL CHECK(category IN ('booking_deposit','stay_deposit','room_payment')),
 cents bigint NOT NULL CHECK(cents BETWEEN -9007199254740991 AND 9007199254740991 AND cents<>0),
 method text NOT NULL CHECK(method IN ('cash','wechat','alipay','card')),original_transaction_id uuid,
 actor_id uuid NOT NULL REFERENCES pms_app.users,operation_id uuid NOT NULL,command text NOT NULL DEFAULT 'linked.post' CHECK(command IN ('linked.post','folio.post','linked.checkout')),
 PRIMARY KEY(tenant_id,property_id,id), UNIQUE(tenant_id,property_id,group_id,id),
 FOREIGN KEY(tenant_id,property_id,group_id) REFERENCES pms_app.linked_groups,
 FOREIGN KEY(tenant_id,property_id,group_id,original_transaction_id) REFERENCES pms_app.linked_transactions(tenant_id,property_id,group_id,id),
 CHECK((cents>0 AND original_transaction_id IS NULL) OR(cents<0 AND original_transaction_id IS NOT NULL)));
CREATE TABLE pms_app.linked_allocations(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,group_id uuid NOT NULL,transaction_id uuid NOT NULL,
 reservation_id uuid NOT NULL,cents bigint NOT NULL CHECK(cents BETWEEN -9007199254740991 AND 9007199254740991 AND cents<>0),entry_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,property_id,transaction_id,reservation_id), UNIQUE(tenant_id,property_id,entry_id),
 FOREIGN KEY(tenant_id,property_id,group_id,transaction_id) REFERENCES pms_app.linked_transactions(tenant_id,property_id,group_id,id),
 FOREIGN KEY(tenant_id,property_id,group_id,reservation_id) REFERENCES pms_app.linked_group_members,
 FOREIGN KEY(tenant_id,property_id,entry_id) REFERENCES pms_app.folio_entries);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['linked_groups','linked_group_members','linked_transactions','linked_allocations'] LOOP
 EXECUTE format('ALTER TABLE pms_app.%I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE pms_app.%I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY linked_staff ON pms_app.%I TO pms_web_runtime USING(pms_app.inventory_staff(tenant_id,property_id,false)) WITH CHECK(pms_app.inventory_staff(tenant_id,property_id,false))',t);
 EXECUTE format('GRANT SELECT,INSERT ON pms_app.%I TO pms_web_runtime',t);
 END LOOP;
END $$;
-- Older processes do not acquire the shared financial coordination gate.
-- Refuse all financial/status writers from 0011 after upgrade rather than
-- allowing an old ungrouped command to race new group membership or day audit.
CREATE FUNCTION pms_app.require_linked_write_version() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.linked_write_version',true) IS DISTINCT FROM '0012' THEN
 RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pms_app.require_linked_write_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.require_linked_write_version() TO pms_web_runtime;
CREATE TRIGGER linked_folio_version BEFORE INSERT ON pms_app.folio_entries FOR EACH ROW EXECUTE FUNCTION pms_app.require_linked_write_version();
CREATE TRIGGER linked_status_version BEFORE UPDATE OF status ON pms_app.reservations FOR EACH ROW EXECUTE FUNCTION pms_app.require_linked_write_version();
CREATE TRIGGER linked_settlement_version BEFORE INSERT ON pms_app.stay_settlements FOR EACH ROW EXECUTE FUNCTION pms_app.require_linked_write_version();
CREATE TRIGGER linked_nightly_version BEFORE INSERT ON pms_app.nightly_postings FOR EACH ROW EXECUTE FUNCTION pms_app.require_linked_write_version();
CREATE TRIGGER linked_audit_version BEFORE INSERT ON pms_app.day_audits FOR EACH ROW EXECUTE FUNCTION pms_app.require_linked_write_version();
CREATE TRIGGER linked_day_version BEFORE UPDATE OF business_day ON pms_app.business_days FOR EACH ROW EXECUTE FUNCTION pms_app.require_linked_write_version();
INSERT INTO pms_meta.schema_migrations(version) VALUES('0012');
