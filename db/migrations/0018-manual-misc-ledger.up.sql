-- B04 is a consumption ledger, not cash or a payment channel. Nothing in
-- this migration rewrites folios, daily snapshots, receipts or reservations.
CREATE TABLE pms_app.misc_entries (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, id uuid NOT NULL,
 reservation_id uuid NOT NULL, kind text NOT NULL, original_id uuid,
 cents bigint NOT NULL CHECK (cents BETWEEN -9007199254740991 AND 9007199254740991),
 business_day date NOT NULL, label text, reason_code text, actor_id uuid NOT NULL,
 command text NOT NULL CHECK (command = 'misc.' || kind), operation_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 revision bigint GENERATED ALWAYS AS IDENTITY,
 -- Calculated by the trigger, not writable by the application. The unique
 -- predecessor also prevents two corrections consuming the same remaining
 -- balance if a concurrent writer were reading an older MVCC snapshot.
 remaining_before bigint,
 after_checkout boolean NOT NULL CHECK (NOT after_checkout OR kind='reduce'),
 PRIMARY KEY (tenant_id,property_id,id),
 UNIQUE (tenant_id,property_id,reservation_id,id),
 UNIQUE (tenant_id,property_id,actor_id,command,operation_id),
 FOREIGN KEY (tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations,
 FOREIGN KEY (tenant_id,property_id,reservation_id,original_id)
   REFERENCES pms_app.misc_entries(tenant_id,property_id,reservation_id,id),
 FOREIGN KEY (tenant_id,property_id,actor_id) REFERENCES pms_identity.property_access,
 FOREIGN KEY (tenant_id,property_id,actor_id,command,operation_id) REFERENCES pms_app.operations,
 CHECK (
   (kind='charge' AND cents>0 AND original_id IS NULL AND remaining_before IS NULL
    AND reason_code IS NULL AND label IS NOT NULL AND label=btrim(label) AND length(label) BETWEEN 1 AND 60 AND label !~ '[[:cntrl:]]')
   OR (kind IN ('void','reduce') AND cents<0 AND original_id IS NOT NULL AND original_id<>id
    AND reason_code IS NOT NULL AND reason_code IN ('ENTRY_ERROR','DUPLICATE','AMOUNT_CORRECTION','OTHER')
    AND remaining_before IS NOT NULL AND remaining_before BETWEEN -cents AND 9007199254740991 AND label IS NULL))
);
CREATE UNIQUE INDEX b04_correction_predecessor ON pms_app.misc_entries(tenant_id,property_id,original_id,remaining_before)
 WHERE original_id IS NOT NULL;
CREATE UNIQUE INDEX b04_void_once ON pms_app.misc_entries(tenant_id,property_id,original_id) WHERE kind='void';
-- The last scoped change can be found without loading historical reservations;
-- outbox/ledger rows remain the authority. Rollbacks may leave sequence gaps.
CREATE INDEX b04_last_change ON pms_app.misc_entries(tenant_id,property_id,revision DESC);
CREATE INDEX b04_business_day ON pms_app.misc_entries(tenant_id,property_id,business_day);
-- Only the newest bounded window is used for this store's quick-entry suggestions.
CREATE INDEX b04_recent_labels ON pms_app.misc_entries(tenant_id,property_id,created_at DESC,id DESC)
 INCLUDE(label) WHERE kind='charge';
ALTER TABLE pms_app.misc_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.misc_entries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON pms_app.misc_entries FROM PUBLIC;
CREATE POLICY b04_business_read ON pms_app.misc_entries FOR SELECT TO pms_web_runtime
 USING(pms_app.inventory_staff(tenant_id,property_id,false));
CREATE POLICY b04_post_charge ON pms_app.misc_entries FOR INSERT TO pms_web_runtime
 WITH CHECK (actor_id::text=current_setting('pms.actor_id',true)
   AND pms_app.inventory_staff(tenant_id,property_id,kind<>'charge'));
GRANT SELECT,INSERT(tenant_id,property_id,id,reservation_id,kind,original_id,cents,business_day,label,reason_code,actor_id,command,operation_id)
 ON pms_app.misc_entries TO pms_web_runtime;

-- Same lock order as runPropertyCommand, night audit, check-out and payment:
-- property money gate -> current business day -> reservation -> original.
CREATE FUNCTION pms_app.b04_check_entry() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE day_now date; status_now text; source_day date; source_cents bigint;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('2a-money/'||NEW.tenant_id::text||'/'||NEW.property_id::text,0));
 SELECT business_day INTO day_now FROM pms_app.business_days
   WHERE (tenant_id,property_id)=(NEW.tenant_id,NEW.property_id) FOR SHARE;
 IF day_now IS NULL OR NEW.business_day IS DISTINCT FROM day_now OR EXISTS (
   SELECT FROM pms_app.day_audits WHERE (tenant_id,property_id,business_day)=(NEW.tenant_id,NEW.property_id,day_now)
 ) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='MISC_BUSINESS_DAY_MISMATCH'; END IF;
 SELECT status INTO status_now FROM pms_app.reservations
   WHERE (tenant_id,property_id,id)=(NEW.tenant_id,NEW.property_id,NEW.reservation_id) FOR UPDATE;
 -- A closed order may only receive a later-day reduction to a posted
 -- original. This is a refund due, never a cash refund or a reopened stay.
 IF status_now IS DISTINCT FROM 'checked_in'
    AND NOT (NEW.kind='reduce' AND status_now IS NOT DISTINCT FROM 'checked_out') THEN
   RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='MISC_STAY_NOT_OPEN';
 END IF;
 NEW.after_checkout := status_now='checked_out';
 IF NEW.kind='charge' THEN NEW.remaining_before:=NULL; RETURN NEW; END IF;
 SELECT business_day,cents INTO source_day,source_cents FROM pms_app.misc_entries
   WHERE (tenant_id,property_id,reservation_id,id)=(NEW.tenant_id,NEW.property_id,NEW.reservation_id,NEW.original_id)
     AND kind='charge';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='MISC_ORIGINAL_REQUIRED'; END IF;
 IF NEW.kind='void' AND (source_day<>day_now OR NEW.cents<>-source_cents) THEN
   RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='MISC_VOID_NOT_ALLOWED';
 ELSIF NEW.kind='reduce' AND (source_day>=day_now OR NOT EXISTS (
   SELECT FROM pms_app.day_audits WHERE (tenant_id,property_id,business_day)=(NEW.tenant_id,NEW.property_id,source_day)
 )) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='MISC_REDUCTION_NOT_ALLOWED'; END IF;
 SELECT source_cents + COALESCE(sum(cents),0) INTO NEW.remaining_before FROM pms_app.misc_entries
   WHERE (tenant_id,property_id,original_id)=(NEW.tenant_id,NEW.property_id,NEW.original_id);
 IF NEW.remaining_before + NEW.cents < 0 THEN
   RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='MISC_REMAINING_EXCEEDED';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pms_app.b04_check_entry() FROM PUBLIC;
CREATE TRIGGER b04_check_entry BEFORE INSERT ON pms_app.misc_entries FOR EACH ROW EXECUTE FUNCTION pms_app.b04_check_entry();

-- The existing B03 triggers already cover every current mutable business
-- relation (including the physical table behind the nightly price view).
-- Change their shared requirement atomically instead of creating another
-- redundant trigger per table. Legacy receipt replay still does no business write.
CREATE OR REPLACE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.b04_write_version',true) IS DISTINCT FROM '0018' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF; RETURN NULL;
END $$;
CREATE TRIGGER b04_write_version BEFORE INSERT OR UPDATE OR DELETE ON pms_app.misc_entries
 FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version();
CREATE OR REPLACE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.b04_write_version',true) IS DISTINCT FROM '0018' AND NOT EXISTS (
   SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=
   (NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
INSERT INTO pms_meta.schema_migrations(version) VALUES('0018');
