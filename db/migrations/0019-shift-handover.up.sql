-- A08 is a cash desk cut, not a hotel business-day cut. Only receipts actually
-- inserted after this migration are eligible. Never infer shift ownership of
-- 0018 rows from operator names, wall time, business date or reservation state.
CREATE TABLE pms_app.shift_sessions (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, id uuid NOT NULL,
 owner_id uuid NOT NULL, actor_id uuid NOT NULL, command text NOT NULL,
 operation_id uuid NOT NULL, opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 opening_cash_cents bigint NOT NULL CHECK(opening_cash_cents BETWEEN 0 AND 9007199254740991),
 PRIMARY KEY(tenant_id,property_id,id),
 UNIQUE(tenant_id,property_id,id,owner_id),
 UNIQUE(tenant_id,property_id,actor_id,command,operation_id),
 FOREIGN KEY(tenant_id,property_id,owner_id) REFERENCES pms_identity.property_access,
 FOREIGN KEY(tenant_id,property_id,actor_id,command,operation_id) REFERENCES pms_app.operations,
 CHECK((command='shift.open' AND owner_id=actor_id)
    OR command='shift.handover')
);
CREATE TABLE pms_app.shift_closures (
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,shift_id uuid NOT NULL,
 actor_id uuid NOT NULL, command text NOT NULL, operation_id uuid NOT NULL,
 owner_id uuid NOT NULL,takeover_reason text, successor_id uuid, next_shift_id uuid,
 closed_at timestamptz NOT NULL DEFAULT clock_timestamp(), kind text NOT NULL, business_day date NOT NULL,
 opening_cash_cents bigint NOT NULL CHECK(opening_cash_cents BETWEEN 0 AND 9007199254740991),
 expected_cash_cents bigint NOT NULL CHECK(abs(expected_cash_cents::numeric)<=9007199254740991),
 counted_cash_cents bigint NOT NULL CHECK(counted_cash_cents BETWEEN 0 AND 9007199254740991),
 variance_cents bigint NOT NULL CHECK(abs(variance_cents::numeric)<=9007199254740991),
 net_cents bigint NOT NULL CHECK(abs(net_cents::numeric)<=9007199254740991),
 cash_net_cents bigint NOT NULL CHECK(abs(cash_net_cents::numeric)<=9007199254740991),
 summary jsonb NOT NULL CHECK(jsonb_typeof(summary)='object'),
 preview_version text NOT NULL CHECK(length(preview_version) BETWEEN 1 AND 256),
 discrepancy_reason text,close_reason text,
 PRIMARY KEY(tenant_id,property_id,shift_id),
 UNIQUE(tenant_id,property_id,next_shift_id),
 UNIQUE(tenant_id,property_id,actor_id,command,operation_id),
 FOREIGN KEY(tenant_id,property_id,shift_id,owner_id) REFERENCES pms_app.shift_sessions(tenant_id,property_id,id,owner_id),
 FOREIGN KEY(tenant_id,property_id,actor_id,command,operation_id) REFERENCES pms_app.operations,
 FOREIGN KEY(tenant_id,property_id,next_shift_id,successor_id) REFERENCES pms_app.shift_sessions(tenant_id,property_id,id,owner_id) DEFERRABLE INITIALLY DEFERRED,
 CHECK((owner_id=actor_id AND takeover_reason IS NULL) OR
       (owner_id<>actor_id AND takeover_reason IS NOT NULL AND takeover_reason='owner_ineligible')),
 CHECK((kind='seal' AND command='shift.seal' AND next_shift_id IS NULL AND successor_id IS NULL AND close_reason IS NOT NULL AND close_reason='no_successor')
   OR (kind='handover' AND command='shift.handover' AND successor_id IS NOT NULL AND successor_id<>owner_id
         AND next_shift_id IS NOT NULL AND next_shift_id<>shift_id AND close_reason IS NULL)),
 CHECK(expected_cash_cents::numeric=opening_cash_cents::numeric+cash_net_cents
   AND variance_cents::numeric=counted_cash_cents::numeric-expected_cash_cents),
 CHECK((variance_cents=0 AND discrepancy_reason IS NULL) OR
       (variance_cents<0 AND discrepancy_reason IS NOT NULL AND discrepancy_reason IN ('count_short','other')) OR
       (variance_cents>0 AND discrepancy_reason IS NOT NULL AND discrepancy_reason IN ('count_over','other')))
);
CREATE INDEX shift_history_by_closer ON pms_app.shift_closures(tenant_id,property_id,actor_id,closed_at DESC,shift_id DESC);
CREATE INDEX shift_history_by_owner ON pms_app.shift_closures(tenant_id,property_id,owner_id,closed_at DESC,shift_id DESC);
CREATE INDEX shift_history_by_successor ON pms_app.shift_closures(tenant_id,property_id,successor_id,closed_at DESC,shift_id DESC);

-- A small current pointer is mutable, not the sessions, closures or ledger.
-- Runtime can read it, but cannot write it separately from a real transition.
CREATE TABLE pms_app.shift_state (
 tenant_id uuid NOT NULL,property_id uuid NOT NULL, active_shift_id uuid,
 active_owner_id uuid,last_closed_shift_id uuid,has_unattributed_prior boolean NOT NULL DEFAULT false,
 PRIMARY KEY(tenant_id,property_id),
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id),
 FOREIGN KEY(tenant_id,property_id,active_shift_id,active_owner_id) REFERENCES pms_app.shift_sessions(tenant_id,property_id,id,owner_id),
 FOREIGN KEY(tenant_id,property_id,last_closed_shift_id) REFERENCES pms_app.shift_closures,
 CHECK((active_shift_id IS NULL)=(active_owner_id IS NULL))
);
-- No duplicate amounts: each enrollment and each assignment refers to exactly
-- one physical cash receipt/refund. The two rows are themselves append-only.
CREATE TABLE pms_app.shift_receipt_queue (
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,folio_id uuid NOT NULL,
 waiting_at_capture boolean NOT NULL, after_shift_id uuid,
 PRIMARY KEY(tenant_id,property_id,folio_id),
 FOREIGN KEY(tenant_id,property_id,after_shift_id) REFERENCES pms_app.shift_closures,
 CHECK(waiting_at_capture OR after_shift_id IS NULL),
 FOREIGN KEY(tenant_id,property_id,folio_id) REFERENCES pms_app.folio_entries
);
-- The pending interval is a logical handover boundary, not a timestamp. A
-- long-running shop need not revisit years of receipts when a new shift opens.
CREATE INDEX shift_pending_interval ON pms_app.shift_receipt_queue(tenant_id,property_id,after_shift_id)
 INCLUDE(folio_id) WHERE waiting_at_capture;
CREATE TABLE pms_app.shift_receipt_allocations (
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,folio_id uuid NOT NULL,shift_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,property_id,folio_id),
 FOREIGN KEY(tenant_id,property_id,folio_id) REFERENCES pms_app.shift_receipt_queue,
 FOREIGN KEY(tenant_id,property_id,shift_id) REFERENCES pms_app.shift_sessions
);
CREATE INDEX shift_receipts_by_session ON pms_app.shift_receipt_allocations(tenant_id,property_id,shift_id,folio_id);

-- CREATE TRIGGER below and the explicit lock keep the old/new source boundary
-- atomic with this one-time per-store existence flag. The temporary SELECT policy
-- belongs only to the migration owner and is dropped in the same transaction.
LOCK TABLE pms_app.folio_entries IN SHARE ROW EXCLUSIVE MODE;
CREATE POLICY b05_migration_scan ON pms_app.folio_entries FOR SELECT TO CURRENT_USER USING(true);
INSERT INTO pms_app.shift_state(tenant_id,property_id,has_unattributed_prior)
 SELECT DISTINCT tenant_id,property_id,true FROM pms_app.folio_entries WHERE transfer_id IS NULL AND method IS NOT NULL;
DROP POLICY b05_migration_scan ON pms_app.folio_entries;

DO $$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['shift_sessions','shift_closures','shift_state','shift_receipt_queue','shift_receipt_allocations'] LOOP
  EXECUTE format('ALTER TABLE pms_app.%I ENABLE ROW LEVEL SECURITY',tab);
  EXECUTE format('ALTER TABLE pms_app.%I FORCE ROW LEVEL SECURITY',tab);
  EXECUTE format('REVOKE ALL ON pms_app.%I FROM PUBLIC',tab);
  EXECUTE format('GRANT SELECT ON pms_app.%I TO pms_web_runtime',tab);
  -- Only the fixed trigger functions run as this separate migration owner.
  -- No BYPASSRLS grant or search path derived from inputs.
  EXECUTE format('CREATE POLICY b05_scope_internal ON pms_app.%I TO CURRENT_USER USING(pms_app.in_scope(tenant_id,property_id)) WITH CHECK(pms_app.in_scope(tenant_id,property_id))',tab);
  EXECUTE format('CREATE TRIGGER b05_write_version BEFORE INSERT OR UPDATE OR DELETE ON pms_app.%I FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version()',tab);
 END LOOP;
END $$;
CREATE POLICY b05_folio_close_check ON pms_app.folio_entries FOR SELECT TO CURRENT_USER USING(pms_app.in_scope(tenant_id,property_id));
-- A multi-role employee working as housekeeping is not a cashier.
CREATE FUNCTION pms_app.b05_cashier(t uuid,p uuid) RETURNS boolean
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT pms_app.inventory_staff(t,p,false) AND EXISTS(SELECT FROM pms_app.property_roles r
  WHERE (r.tenant_id,r.property_id)=(t,p) AND r.user_id::text=current_setting('pms.actor_id',true)
    AND r.role=current_setting('pms.active_role',true) AND r.role IN ('frontdesk','manager','admin'))
$$;
REVOKE ALL ON FUNCTION pms_app.b05_cashier(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.b05_cashier(uuid,uuid) TO pms_web_runtime;
CREATE POLICY shift_status_read ON pms_app.shift_state FOR SELECT TO pms_web_runtime USING(pms_app.b05_cashier(tenant_id,property_id));
CREATE POLICY shift_source_read ON pms_app.shift_receipt_queue FOR SELECT TO pms_web_runtime USING(pms_app.b05_cashier(tenant_id,property_id));
CREATE POLICY shift_allocation_read ON pms_app.shift_receipt_allocations FOR SELECT TO pms_web_runtime USING(pms_app.b05_cashier(tenant_id,property_id));

-- A staff member sees their own history by immutable ID. Higher roles may
-- view store history; an explicitly selected frontdesk role remains limited.
CREATE POLICY shift_session_read ON pms_app.shift_sessions FOR SELECT TO pms_web_runtime USING(
 pms_app.b05_cashier(tenant_id,property_id) AND (owner_id::text=current_setting('pms.actor_id',true)
  OR actor_id::text=current_setting('pms.actor_id',true)
  OR (current_setting('pms.active_role',true) IN ('manager','admin') AND pms_app.b03_maintenance_manager(tenant_id,property_id))));
CREATE POLICY shift_history_read ON pms_app.shift_closures FOR SELECT TO pms_web_runtime USING(
 pms_app.b05_cashier(tenant_id,property_id) AND (owner_id::text=current_setting('pms.actor_id',true) OR actor_id::text=current_setting('pms.actor_id',true)
  OR successor_id::text=current_setting('pms.actor_id',true)
  OR (current_setting('pms.active_role',true) IN ('manager','admin') AND pms_app.b03_maintenance_manager(tenant_id,property_id))));
CREATE POLICY shift_session_insert ON pms_app.shift_sessions FOR INSERT TO pms_web_runtime
 WITH CHECK(pms_app.b05_cashier(tenant_id,property_id) AND actor_id::text=current_setting('pms.actor_id',true));
CREATE POLICY shift_history_insert ON pms_app.shift_closures FOR INSERT TO pms_web_runtime
 WITH CHECK(pms_app.b05_cashier(tenant_id,property_id) AND actor_id::text=current_setting('pms.actor_id',true));
GRANT INSERT(tenant_id,property_id,id,owner_id,actor_id,command,operation_id,opening_cash_cents)
 ON pms_app.shift_sessions TO pms_web_runtime;
GRANT INSERT(tenant_id,property_id,shift_id,actor_id,command,operation_id,successor_id,next_shift_id,
 kind,business_day,owner_id,takeover_reason,opening_cash_cents,expected_cash_cents,counted_cash_cents,variance_cents,net_cents,cash_net_cents,summary,preview_version,discrepancy_reason,close_reason)
 ON pms_app.shift_closures TO pms_web_runtime;

-- Every financial command uses 2a-money before operation/folio locks; these
-- triggers also take that same per-store lock. Time and the UUID sort order
-- are never used to decide which side of a concurrent cut receives the row.
-- Keep every shift/gap within the exact integer-cent contract before the
-- originating payment (or opening transition) commits. Positive/negative
-- gross totals bound each individual channel and all signed net totals.
-- PostgreSQL SUM(bigint) is exact numeric. This walks only the current
-- allocation or pending interval via its scoped index, never prior shifts.
CREATE FUNCTION pms_app.b05_check_window(t uuid,p uuid,active uuid,previous uuid) RETURNS void
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE received numeric; refunded numeric; cash_net numeric; opening bigint;
BEGIN
 SELECT COALESCE(sum(v.cents) FILTER(WHERE v.cents>0),0),
        -COALESCE(sum(v.cents) FILTER(WHERE v.cents<0),0),
        COALESCE(sum(v.cents) FILTER(WHERE v.method='cash'),0)
 INTO received,refunded,cash_net FROM (
   SELECT f.cents,f.method FROM pms_app.shift_receipt_allocations a JOIN pms_app.folio_entries f
    ON (f.tenant_id,f.property_id,f.id)=(a.tenant_id,a.property_id,a.folio_id)
   WHERE active IS NOT NULL AND (a.tenant_id,a.property_id,a.shift_id)=(t,p,active)
   UNION ALL
   SELECT f.cents,f.method FROM pms_app.shift_receipt_queue q JOIN pms_app.folio_entries f
    ON (f.tenant_id,f.property_id,f.id)=(q.tenant_id,q.property_id,q.folio_id)
   WHERE active IS NULL AND previous IS NULL AND q.waiting_at_capture
     AND (q.tenant_id,q.property_id)=(t,p) AND q.after_shift_id IS NULL
   UNION ALL
   SELECT f.cents,f.method FROM pms_app.shift_receipt_queue q JOIN pms_app.folio_entries f
    ON (f.tenant_id,f.property_id,f.id)=(q.tenant_id,q.property_id,q.folio_id)
   WHERE active IS NULL AND previous IS NOT NULL AND q.waiting_at_capture
     AND (q.tenant_id,q.property_id,q.after_shift_id)=(t,p,previous)
 ) v;
 IF active IS NOT NULL THEN SELECT opening_cash_cents INTO STRICT opening FROM pms_app.shift_sessions s
   WHERE (s.tenant_id,s.property_id,s.id)=(t,p,active);
 ELSE opening:=0; END IF;
 IF received>9007199254740991 OR refunded>9007199254740991 OR abs(opening::numeric+cash_net)>9007199254740991 THEN
  RAISE EXCEPTION USING ERRCODE='P7514',MESSAGE='AMOUNT_OUT_OF_RANGE';
 END IF;
END $$;
REVOKE ALL ON FUNCTION pms_app.b05_check_window(uuid,uuid,uuid,uuid) FROM PUBLIC;
CREATE FUNCTION pms_app.b05_capture_payment() RETURNS trigger LANGUAGE plpgsql
 SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE active uuid; last_closed uuid;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('2a-money/'||NEW.tenant_id::text||'/'||NEW.property_id::text,0));
 SELECT active_shift_id,last_closed_shift_id INTO active,last_closed FROM pms_app.shift_state
  WHERE (tenant_id,property_id)=(NEW.tenant_id,NEW.property_id);
 INSERT INTO pms_app.shift_receipt_queue VALUES(NEW.tenant_id,NEW.property_id,NEW.id,active IS NULL,
  CASE WHEN active IS NULL THEN last_closed END);
 IF active IS NOT NULL THEN
  INSERT INTO pms_app.shift_receipt_allocations VALUES(NEW.tenant_id,NEW.property_id,NEW.id,active);
 END IF;
 PERFORM pms_app.b05_check_window(NEW.tenant_id,NEW.property_id,active,last_closed);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pms_app.b05_capture_payment() FROM PUBLIC;
CREATE TRIGGER b05_capture_payment AFTER INSERT ON pms_app.folio_entries FOR EACH ROW
 WHEN(NEW.transfer_id IS NULL AND NEW.method IS NOT NULL) EXECUTE FUNCTION pms_app.b05_capture_payment();

CREATE FUNCTION pms_app.b05_session_started() RETURNS trigger LANGUAGE plpgsql
 SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE current_shift uuid; last_closed uuid;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('2a-money/'||NEW.tenant_id::text||'/'||NEW.property_id::text,0));
 SELECT active_shift_id,last_closed_shift_id INTO current_shift,last_closed FROM pms_app.shift_state
  WHERE (tenant_id,property_id)=(NEW.tenant_id,NEW.property_id) FOR UPDATE;
 IF current_shift IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='SHIFT_ALREADY_OPEN'; END IF;
 IF NEW.command='shift.handover' AND NOT EXISTS(
  SELECT FROM pms_app.shift_closures WHERE (tenant_id,property_id,shift_id,next_shift_id,actor_id,successor_id,operation_id)=
    (NEW.tenant_id,NEW.property_id,last_closed,NEW.id,NEW.actor_id,NEW.owner_id,NEW.operation_id)
 ) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='SHIFT_HANDOVER_REQUIRED'; END IF;
 INSERT INTO pms_app.shift_state(tenant_id,property_id,active_shift_id,active_owner_id)
 VALUES(NEW.tenant_id,NEW.property_id,NEW.id,NEW.owner_id)
 ON CONFLICT(tenant_id,property_id) DO UPDATE SET active_shift_id=EXCLUDED.active_shift_id,active_owner_id=EXCLUDED.active_owner_id
  WHERE pms_app.shift_state.active_shift_id IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='SHIFT_ALREADY_OPEN'; END IF;
 INSERT INTO pms_app.shift_receipt_allocations(tenant_id,property_id,folio_id,shift_id)
 SELECT q.tenant_id,q.property_id,q.folio_id,NEW.id FROM pms_app.shift_receipt_queue q
 WHERE (q.tenant_id,q.property_id)=(NEW.tenant_id,NEW.property_id) AND q.waiting_at_capture
   AND (q.after_shift_id=last_closed OR (q.after_shift_id IS NULL AND last_closed IS NULL));
 PERFORM pms_app.b05_check_window(NEW.tenant_id,NEW.property_id,NEW.id,last_closed);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pms_app.b05_session_started() FROM PUBLIC;
CREATE TRIGGER b05_session_started AFTER INSERT ON pms_app.shift_sessions FOR EACH ROW EXECUTE FUNCTION pms_app.b05_session_started();

-- The application verifies the successor personally; the database rechecks
-- live eligibility when committing. No additional staff/credential SELECT is
-- granted to the runtime. The narrowly scoped owner policies are visible only
-- to the migration owner inside fixed functions, as with the C09 projection.
CREATE POLICY b05_scope_candidates ON pms_identity.property_access FOR SELECT TO CURRENT_USER
 USING(pms_app.in_scope(tenant_id,property_id));
CREATE POLICY b05_scope_role ON pms_app.property_roles FOR SELECT TO CURRENT_USER
 USING(pms_app.in_scope(tenant_id,property_id));
CREATE POLICY b05_scope_members ON pms_app.tenant_memberships FOR SELECT TO CURRENT_USER
 USING(EXISTS(SELECT FROM pms_identity.property_access a WHERE
  (a.tenant_id,a.user_id)=(tenant_memberships.tenant_id,tenant_memberships.user_id) AND pms_app.in_scope(a.tenant_id,a.property_id)));
CREATE POLICY b05_scope_users ON pms_app.users FOR SELECT TO CURRENT_USER
 USING(EXISTS(SELECT FROM pms_identity.property_access a WHERE a.user_id=users.id AND pms_app.in_scope(a.tenant_id,a.property_id)));
CREATE FUNCTION pms_app.b05_session_ended() RETURNS trigger LANGUAGE plpgsql
 SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE current_shift uuid; current_owner uuid; opening bigint; cash_net numeric; net numeric; eligible uuid[];
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('2a-money/'||NEW.tenant_id::text||'/'||NEW.property_id::text,0));
 SELECT active_shift_id,active_owner_id INTO current_shift,current_owner FROM pms_app.shift_state
  WHERE (tenant_id,property_id)=(NEW.tenant_id,NEW.property_id) FOR UPDATE;
 IF current_shift IS DISTINCT FROM NEW.shift_id OR current_owner IS DISTINCT FROM NEW.owner_id THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='SHIFT_NOT_CURRENT'; END IF;
 SELECT array_agg(a.user_id) INTO eligible FROM pms_identity.property_access a
 JOIN pms_app.tenant_memberships m USING(tenant_id,user_id) JOIN pms_app.users u ON u.id=a.user_id
 WHERE (a.tenant_id,a.property_id)=(NEW.tenant_id,NEW.property_id) AND a.enabled AND m.enabled AND u.enabled
   AND EXISTS(SELECT FROM pms_identity.credentials c WHERE c.user_id=a.user_id)
   AND EXISTS(SELECT FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id,r.user_id)=(a.tenant_id,a.property_id,a.user_id)
              AND r.role IN ('frontdesk','admin','manager'));
 eligible:=coalesce(eligible,'{}'::uuid[]);
 IF NOT (NEW.actor_id=ANY(eligible)) OR (NEW.actor_id<>current_owner AND (
   current_owner=ANY(eligible) OR coalesce(current_setting('pms.active_role',true),'') NOT IN ('admin','manager')
   OR NOT pms_app.b03_maintenance_manager(NEW.tenant_id,NEW.property_id))) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='SHIFT_TAKEOVER_DENIED';
 END IF;
 IF (NEW.kind='seal' AND cardinality(array_remove(eligible,current_owner))>0)
   OR (NEW.kind='handover' AND NOT(NEW.successor_id=ANY(eligible))) THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='SHIFT_SUCCESSOR_CHANGED'; END IF;
 SELECT opening_cash_cents INTO STRICT opening FROM pms_app.shift_sessions
  WHERE (tenant_id,property_id,id)=(NEW.tenant_id,NEW.property_id,NEW.shift_id);
 SELECT COALESCE(sum(f.cents) FILTER (WHERE f.method='cash'),0),COALESCE(sum(f.cents),0) INTO cash_net,net
  FROM pms_app.shift_receipt_allocations a JOIN pms_app.folio_entries f
   ON (f.tenant_id,f.property_id,f.id)=(a.tenant_id,a.property_id,a.folio_id)
  WHERE (a.tenant_id,a.property_id,a.shift_id)=(NEW.tenant_id,NEW.property_id,NEW.shift_id);
 IF NEW.opening_cash_cents<>opening OR NEW.cash_net_cents<>cash_net OR NEW.net_cents<>net THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='SHIFT_TOTALS_CHANGED'; END IF;
 UPDATE pms_app.shift_state SET active_shift_id=NULL,active_owner_id=NULL,last_closed_shift_id=NEW.shift_id
  WHERE (tenant_id,property_id)=(NEW.tenant_id,NEW.property_id);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pms_app.b05_session_ended() FROM PUBLIC;
CREATE TRIGGER b05_session_ended AFTER INSERT ON pms_app.shift_closures FOR EACH ROW EXECUTE FUNCTION pms_app.b05_session_ended();

-- Reject fresh business claims by in-flight 0018 writers, but still allow a
-- completed identical operation to be recovered without a business write.
CREATE OR REPLACE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.b05_write_version',true) IS DISTINCT FROM '0019' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF; RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.b05_write_version',true) IS DISTINCT FROM '0019' AND NOT EXISTS (
   SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=
   (NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
INSERT INTO pms_meta.schema_migrations(version) VALUES('0019');
