-- V1.1 3.5: classify only the two existing offline collection categories.
-- Preserve every old card entry, archive, original reference and receipt as-is.
ALTER TABLE pms_app.folio_entries DROP CONSTRAINT folio_entries_method_check,
 ADD CONSTRAINT folio_entries_method_check CHECK(method IN ('cash','wechat','alipay','card','pos_card','bank_transfer'));
ALTER TABLE pms_app.linked_transactions DROP CONSTRAINT linked_transactions_method_check,
 ADD CONSTRAINT linked_transactions_method_check CHECK(method IN ('cash','wechat','alipay','card','pos_card','bank_transfer'));

-- New external positive rows must choose an explicit method; legacy values
-- remain valid for negative refunds. Existing historical positive rows are not
-- rewritten and this insert-only rule does not fire for migration validation.
CREATE FUNCTION pms_app.require_explicit_payment_method() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.cents>0 AND NEW.method='card' THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='LEGACY_PAYMENT_METHOD_NOT_FOR_NEW_COLLECTION';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pms_app.require_explicit_payment_method() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.require_explicit_payment_method() TO pms_web_runtime;
CREATE TRIGGER explicit_payment_method BEFORE INSERT ON pms_app.folio_entries FOR EACH ROW EXECUTE FUNCTION pms_app.require_explicit_payment_method();
CREATE TRIGGER explicit_payment_method BEFORE INSERT ON pms_app.linked_transactions FOR EACH ROW EXECUTE FUNCTION pms_app.require_explicit_payment_method();

-- Keep all existing shared business write fences, with the same exact completed
-- receipt replay exception. Running 0023 APIs cannot claim new operations.
CREATE OR REPLACE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.payment_channels_write_version',true) IS DISTINCT FROM '0024' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF; RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.payment_channels_write_version',true) IS DISTINCT FROM '0024' AND NOT EXISTS(
  SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=
   (NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
INSERT INTO pms_meta.schema_migrations(version) VALUES('0024');
