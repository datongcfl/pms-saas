-- Migration owner only: transaction-held table DDL locks prevent runtime access
-- while immutable historic vouchers are checked across all tenant scopes.
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['linked_transactions','linked_allocations','folio_entries','operations'] LOOP EXECUTE format('ALTER TABLE pms_app.%I NO FORCE ROW LEVEL SECURITY',t); END LOOP; END $$;
-- Only derive historic fields when all immutable allocation vouchers agree.
ALTER TABLE pms_app.linked_transactions ADD COLUMN created_at timestamptz, ADD COLUMN business_day date;
WITH proof AS (SELECT a.tenant_id,a.property_id,a.transaction_id,
 CASE WHEN count(*)=count(f.created_at) AND count(DISTINCT f.created_at)=1 THEN min(f.created_at) END created_at,
 CASE WHEN count(*)=count(f.business_day) AND count(DISTINCT f.business_day)=1 THEN min(f.business_day) END business_day
 FROM pms_app.linked_allocations a JOIN pms_app.folio_entries f ON (f.tenant_id,f.property_id,f.id)=(a.tenant_id,a.property_id,a.entry_id) GROUP BY a.tenant_id,a.property_id,a.transaction_id)
UPDATE pms_app.linked_transactions t SET created_at=p.created_at,business_day=p.business_day FROM proof p WHERE(t.tenant_id,t.property_id,t.id)=(p.tenant_id,p.property_id,p.transaction_id);
ALTER TABLE pms_app.linked_transactions ADD CONSTRAINT linked_new_time_required CHECK(created_at IS NOT NULL AND business_day IS NOT NULL) NOT VALID;
DO $$ BEGIN IF EXISTS(SELECT FROM pms_app.linked_transactions t WHERE NOT EXISTS(SELECT FROM pms_app.operations o WHERE(o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=(t.tenant_id,t.property_id,t.actor_id,t.command,t.operation_id))) THEN RAISE EXCEPTION 'LINKED_OPERATION_ORPHAN'; END IF; END $$;
ALTER TABLE pms_app.linked_transactions ADD FOREIGN KEY(tenant_id,property_id,actor_id,command,operation_id) REFERENCES pms_app.operations DEFERRABLE INITIALLY DEFERRED;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['linked_transactions','linked_allocations','folio_entries','operations'] LOOP EXECUTE format('ALTER TABLE pms_app.%I FORCE ROW LEVEL SECURITY',t); END LOOP; END $$;
ALTER TABLE pms_app.linked_transactions DROP CONSTRAINT linked_transactions_command_check;
ALTER TABLE pms_app.linked_transactions ADD CHECK(command IN ('linked.post','folio.post','linked.checkout','stay.checkout'));
ALTER TABLE pms_app.reservations ADD COLUMN deposit_waived boolean NOT NULL DEFAULT false, ADD COLUMN deposit_waived_by uuid REFERENCES pms_app.users;
GRANT UPDATE(deposit_waived,deposit_waived_by) ON pms_app.reservations TO pms_web_runtime;
ALTER TABLE pms_app.audit_events ADD COLUMN deposit_waived boolean;
CREATE TABLE pms_app.early_checkout_fees(tenant_id uuid NOT NULL,property_id uuid NOT NULL,reservation_id uuid NOT NULL,cents bigint NOT NULL CHECK(cents BETWEEN 1 AND 9007199254740991),business_day date NOT NULL,actor_id uuid NOT NULL REFERENCES pms_app.users,PRIMARY KEY(tenant_id,property_id,reservation_id),FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations);
ALTER TABLE pms_app.early_checkout_fees ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.early_checkout_fees FORCE ROW LEVEL SECURITY;
CREATE POLICY fee_staff ON pms_app.early_checkout_fees TO pms_web_runtime USING(pms_app.inventory_staff(tenant_id,property_id,false)) WITH CHECK(pms_app.inventory_staff(tenant_id,property_id,false));
GRANT SELECT,INSERT ON pms_app.early_checkout_fees TO pms_web_runtime;
ALTER TABLE pms_app.reservation_nightly_prices ALTER COLUMN rate_id DROP NOT NULL, ALTER COLUMN rate_revision DROP NOT NULL;
ALTER TABLE pms_app.reservation_nightly_prices DROP CONSTRAINT reservation_nightly_prices_source_check;
ALTER TABLE pms_app.reservation_nightly_prices ADD CHECK(source IN ('public_calendar','confirmed_manual'));
ALTER TABLE pms_app.reservation_nightly_prices ADD COLUMN locked_by uuid REFERENCES pms_app.users;
ALTER TABLE pms_app.reservation_nightly_prices ADD CHECK((source='public_calendar' AND rate_id IS NOT NULL AND rate_revision IS NOT NULL) OR(source='confirmed_manual' AND rate_id IS NULL AND rate_revision IS NULL AND locked_by IS NOT NULL));
CREATE FUNCTION pms_app.require_business_write_version() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN
 IF current_setting('pms.business_write_version',true) IS DISTINCT FROM '0013' THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW; END $$;
REVOKE ALL ON FUNCTION pms_app.require_business_write_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.require_business_write_version() TO pms_web_runtime;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['folio_entries','linked_groups','linked_group_members','linked_transactions','linked_allocations','reservation_nightly_prices','nightly_postings','day_audits','stay_settlements','early_checkout_fees'] LOOP EXECUTE format('CREATE TRIGGER business_write_version BEFORE INSERT ON pms_app.%I FOR EACH ROW EXECUTE FUNCTION pms_app.require_business_write_version()',t); END LOOP; END $$;
CREATE TRIGGER business_state_version BEFORE UPDATE OF status ON pms_app.reservations FOR EACH ROW EXECUTE FUNCTION pms_app.require_business_write_version();
CREATE TRIGGER business_day_version BEFORE UPDATE ON pms_app.business_days FOR EACH ROW EXECUTE FUNCTION pms_app.require_business_write_version();
CREATE TRIGGER business_command_version BEFORE INSERT ON pms_app.operations FOR EACH ROW WHEN(NEW.command LIKE 'folio.%' OR NEW.command LIKE 'linked.%' OR NEW.command IN('stay.checkout','day.audit','night.price_lock')) EXECUTE FUNCTION pms_app.require_business_write_version();
INSERT INTO pms_meta.schema_migrations(version) VALUES('0013');

CREATE FUNCTION pms_app.fill_linked_transaction_time() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN
 NEW.created_at=clock_timestamp(); SELECT business_day INTO NEW.business_day FROM pms_app.business_days WHERE tenant_id=NEW.tenant_id AND property_id=NEW.property_id; RETURN NEW; END $$;
REVOKE ALL ON FUNCTION pms_app.fill_linked_transaction_time() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.fill_linked_transaction_time() TO pms_web_runtime;
CREATE TRIGGER fill_linked_time BEFORE INSERT ON pms_app.linked_transactions FOR EACH ROW EXECUTE FUNCTION pms_app.fill_linked_transaction_time();
