-- One durable per-store gate; no automatic stay cancellation or production restore.
CREATE SCHEMA pms_maintenance;
REVOKE ALL ON SCHEMA pms_maintenance FROM PUBLIC;
CREATE TABLE pms_maintenance.states(
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, enabled boolean NOT NULL DEFAULT false,
 version int NOT NULL DEFAULT 0 CHECK(version>=0),
 PRIMARY KEY(tenant_id,property_id), FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
CREATE TABLE pms_maintenance.changes(
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, operation_id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES pms_app.users(id), previous_version int NOT NULL, enabled boolean NOT NULL,
 version int NOT NULL CHECK(version=previous_version+1), changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,property_id,operation_id), UNIQUE(tenant_id,property_id,version),
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_maintenance.states
);
CREATE POLICY s06_backfill ON pms_app.properties FOR SELECT TO CURRENT_USER USING(true);
INSERT INTO pms_maintenance.states(tenant_id,property_id) SELECT tenant_id,id FROM pms_app.properties;
DROP POLICY s06_backfill ON pms_app.properties;
CREATE FUNCTION pms_maintenance.seed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN INSERT INTO pms_maintenance.states(tenant_id,property_id) VALUES(NEW.tenant_id,NEW.id); RETURN NEW; END$$;
CREATE TRIGGER s06_seed AFTER INSERT ON pms_app.properties FOR EACH ROW EXECUTE FUNCTION pms_maintenance.seed();

-- Only the existing migration/backup owner and separate host provisioning CLI
-- are outside the online runtime fence; they have no new HTTP authority.
CREATE FUNCTION pms_maintenance.runtime_session() RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT NOT EXISTS(SELECT FROM pg_roles WHERE rolname=session_user AND rolsuper) AND (
 pg_has_role(session_user,'pms_web_runtime','MEMBER') OR pg_has_role(session_user,'pms_identity_runtime','MEMBER')
 OR pg_has_role(session_user,'pms_worker_runtime','MEMBER'))
$$;
CREATE FUNCTION pms_maintenance.require_version() RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN IF current_setting('pms.maintenance_write_version',true) IS DISTINCT FROM '0031' THEN
 RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF; END$$;

-- A writer holds a shared row lock through its actual commit. A switch takes
-- the same row exclusively, NOWAIT, so it can neither race a writer nor wedge
-- a hotel waiting for a long transaction. REPEATABLE READ conflicts fail closed.
CREATE FUNCTION pms_maintenance.lock_state(t uuid,p uuid) RETURNS boolean
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE on_hold boolean;
BEGIN
 SELECT enabled INTO on_hold FROM pms_maintenance.states WHERE tenant_id=t AND property_id=p FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN on_hold;
END$$;
CREATE FUNCTION pms_maintenance.worker_permitted(t uuid,p uuid) RETURNS boolean
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT pg_has_role(session_user,'pms_worker_runtime','MEMBER') OR NOT pms_app.in_scope(t,p) THEN RAISE EXCEPTION USING ERRCODE='42501'; END IF;
 PERFORM pms_maintenance.require_version(); RETURN NOT pms_maintenance.lock_state(t,p);
END$$;

-- The original actor/scope grants are still checked by the existing APIs/RLS.
-- This trigger adds a version and maintenance write fence, not a new grant.
CREATE FUNCTION pms_maintenance.fence() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE n jsonb; prior jsonb; t uuid; p uuid; hold boolean; control boolean:=false; control_key text;
BEGIN
 IF NOT pms_maintenance.runtime_session() THEN IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF; END IF;
 IF TG_OP='DELETE' THEN t:=OLD.tenant_id; p:=OLD.property_id;
 ELSE t:=NEW.tenant_id; p:=NEW.property_id; END IF;
 IF TG_OP='UPDATE' AND (NEW.tenant_id,NEW.property_id) IS DISTINCT FROM (OLD.tenant_id,OLD.property_id)
 THEN RAISE EXCEPTION USING ERRCODE='42501'; END IF;
 -- Do not serialize potentially large attachment or recovery archive payloads
 -- just to find their store. Only control rows and operation receipts need JSON.
 IF TG_OP<>'DELETE' AND (TG_TABLE_SCHEMA,TG_TABLE_NAME) IN (('pms_app','operations'),('pms_support','audit'),('pms_integration','audit')) THEN
  n:=to_jsonb(NEW); END IF;
 -- Old processes may still recover an existing completed operation via the
 -- original ON CONFLICT/SELECT path. No new row can result from this exception.
 IF TG_TABLE_SCHEMA='pms_app' AND TG_TABLE_NAME='operations' AND TG_OP='INSERT' AND EXISTS(
  SELECT FROM pms_app.operations o WHERE o.tenant_id=t AND o.property_id=p AND o.actor_id=(n->>'actor_id')::uuid
  AND o.command=n->>'command' AND o.operation_id=(n->>'operation_id')::uuid AND o.input=n->'input' AND o.result IS NOT NULL
 ) THEN RETURN NEW; END IF;
 -- Existing access logging and ticket operations are strictly observational.
 -- Preserve reads (including old authorized readers) and mandatory audit.
 IF TG_TABLE_SCHEMA='pms_support' AND TG_TABLE_NAME='audit' AND n->>'event' IN ('read','read_denied') THEN RETURN NEW; END IF;
 IF TG_TABLE_SCHEMA='pms_integration' AND TG_TABLE_NAME='audit' AND n->>'event' IN ('rooms_read','result_read') THEN RETURN NEW; END IF;
 PERFORM pms_maintenance.require_version();
 hold:=pms_maintenance.lock_state(t,p);
 IF NOT hold THEN IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF; END IF;
 IF TG_OP<>'DELETE' AND n IS NULL AND (TG_TABLE_SCHEMA,TG_TABLE_NAME) IN (
 ('pms_identity','property_access'),('pms_identity','invitations'),('pms_support','grants'),('pms_integration','grants'),
 ('pms_recovery','grants'),('pms_ai','settings'),('pms_ai','requests'),('pms_ai','configuration_receipts'),
 ('pms_app','audit_events'),('pms_app','cleaning_confirm_grants'),('pms_app','invoice_correction_grants')
 ) THEN n:=to_jsonb(NEW); END IF;
 IF TG_TABLE_SCHEMA='pms_ai' AND TG_TABLE_NAME='requests' AND TG_OP='UPDATE' THEN prior:=to_jsonb(OLD); END IF;
 -- Necessary control-plane revocations never create positive authority.
 IF TG_TABLE_SCHEMA='pms_identity' THEN
  control:=(TG_TABLE_NAME='property_access' AND TG_OP='UPDATE' AND n->'enabled'='false'::jsonb)
   OR (TG_TABLE_NAME='invitations' AND TG_OP='UPDATE' AND n->>'claimed_at' IS NOT NULL);
 ELSIF TG_TABLE_SCHEMA='pms_support' OR TG_TABLE_SCHEMA='pms_integration' THEN
  control:=(TG_TABLE_NAME='grants' AND TG_OP='UPDATE' AND n->>'revoked_at' IS NOT NULL)
   OR (TG_TABLE_NAME='audit' AND TG_OP='INSERT' AND n->>'event'='revoked');
 ELSIF TG_TABLE_SCHEMA='pms_recovery' THEN
  -- Existing backup/verification/export/exit-intent contract and revocation;
  -- these tables never alter operating facts or add new authority.
  control:=TG_TABLE_NAME IN ('archives','receipts','exit_intents')
   OR (TG_TABLE_NAME='grants' AND n->'enabled'='false'::jsonb);
 ELSIF TG_TABLE_SCHEMA='pms_ai' THEN
  control:=(TG_TABLE_NAME='settings' AND n->'enabled'='false'::jsonb)
   OR (TG_TABLE_NAME='configuration_receipts' AND n->'input'->'enabled'='false'::jsonb)
   OR (TG_TABLE_NAME='requests' AND TG_OP='UPDATE' AND prior->>'state'='pending' AND n->>'state'<>'pending');
 ELSIF TG_TABLE_SCHEMA='pms_app' THEN
  -- These two strictly negative permission commands use the existing ordinary
  -- audit/outbox transaction. Their marker cannot enable any business table.
  control_key:=t::text||'/'||p::text||'/';
  IF TG_TABLE_NAME='operations' AND TG_OP IN ('INSERT','UPDATE') AND n->>'command' IN ('cleaning.permission','invoice.permission')
    AND n->'input'->'enabled'='false'::jsonb THEN
   PERFORM set_config('pms.maintenance_revoke',control_key||(n->>'command')||'/'||(n->>'operation_id'),true); control:=true;
  ELSIF TG_TABLE_NAME='audit_events' AND TG_OP='INSERT' AND current_setting('pms.maintenance_revoke',true)=control_key||(n->>'command')||'/'||(n->>'operation_id') THEN
   control:=true;
  ELSIF TG_TABLE_NAME IN ('outbox','b07_event_heads','b07_events') AND left(coalesce(current_setting('pms.maintenance_revoke',true),''),length(control_key))=control_key THEN
   control:=true;
  ELSIF TG_TABLE_NAME IN ('cleaning_confirm_grants','invoice_correction_grants') AND n->'enabled'='false'::jsonb THEN
   control:=true;
  END IF;
 END IF;
 IF control IS DISTINCT FROM true THEN RAISE EXCEPTION USING ERRCODE='P7530',MESSAGE='STORE_MAINTENANCE_ACTIVE'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END$$;

-- Install on every current property-scoped business table, including non-command
-- attachment/report paths and historical event/receipt tables. Tickets are
-- ephemeral access transport; they retain existing authorization and audit.
DO $$ DECLARE item record; BEGIN
 FOR item IN SELECT c.table_schema,c.table_name FROM information_schema.columns c
  WHERE c.column_name='property_id' AND c.table_schema IN ('pms_app','pms_support','pms_integration','pms_recovery','pms_ai')
  AND NOT (c.table_schema='pms_app' AND c.table_name IN ('b07_tickets','attachment_tickets'))
  AND EXISTS(SELECT FROM information_schema.tables t WHERE t.table_schema=c.table_schema AND t.table_name=c.table_name AND t.table_type='BASE TABLE')
 LOOP
  EXECUTE format('CREATE TRIGGER s06_maintenance_fence BEFORE INSERT OR UPDATE OR DELETE ON %I.%I FOR EACH ROW EXECUTE FUNCTION pms_maintenance.fence()',item.table_schema,item.table_name);
 END LOOP;
 FOR item IN SELECT unnest(ARRAY['property_access','invitations']) table_name LOOP
  EXECUTE format('CREATE TRIGGER s06_maintenance_fence BEFORE INSERT OR UPDATE OR DELETE ON pms_identity.%I FOR EACH ROW EXECUTE FUNCTION pms_maintenance.fence()',item.table_name);
 END LOOP;
END$$;
-- Subscription changes are tenant-wide control, not single-store business.
-- Their established operator authority remains independent of one store's hold,
-- but rolling version protection still applies.
CREATE FUNCTION pms_maintenance.service_version() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF pms_maintenance.runtime_session() THEN PERFORM pms_maintenance.require_version(); END IF;
 RETURN NULL;
END$$;
CREATE TRIGGER s06_service_contract BEFORE UPDATE OF state,valid_until,grace_until,max_properties,max_rooms,version ON pms_service.subscriptions
 FOR EACH STATEMENT EXECUTE FUNCTION pms_maintenance.service_version();
CREATE TRIGGER s06_service_ledger BEFORE INSERT OR UPDATE OR DELETE ON pms_service.ledger
 FOR EACH STATEMENT EXECUTE FUNCTION pms_maintenance.service_version();

CREATE FUNCTION pms_maintenance.status(t uuid,p uuid) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb;
BEGIN
 IF NOT coalesce(pms_app.employee_can_access(t,p,false),false) OR NOT EXISTS(
 SELECT FROM pms_app.property_roles r WHERE r.tenant_id=t AND r.property_id=p
 AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role=current_setting('pms.active_role',true))
 THEN RAISE EXCEPTION USING ERRCODE='42501'; END IF;
 SELECT jsonb_build_object('enabled',enabled,'version',version) INTO result FROM pms_maintenance.states WHERE tenant_id=t AND property_id=p;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='P7507'; END IF;
 RETURN result;
END$$;
-- Only metadata of pending calls in the same store is consulted to drain the
-- bounded synthetic model reservation; model data is not returned.
CREATE POLICY s06_pending_model ON pms_ai.requests FOR SELECT TO CURRENT_USER USING(pms_app.in_scope(tenant_id,property_id));
CREATE FUNCTION pms_maintenance.change(t uuid,p uuid,actor uuid,op uuid,want boolean,expected int)
 RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE old pms_maintenance.changes%ROWTYPE; s pms_maintenance.states%ROWTYPE;
BEGIN
 IF NOT coalesce(pms_support.store_admin(t,p),false) OR actor::text IS DISTINCT FROM current_setting('pms.actor_id',true)
 THEN RAISE EXCEPTION USING ERRCODE='42501'; END IF;
 PERFORM pms_maintenance.require_version();
 SELECT * INTO old FROM pms_maintenance.changes WHERE tenant_id=t AND property_id=p AND operation_id=op;
 IF FOUND THEN
  IF old.actor_id<>actor OR old.enabled<>want OR old.previous_version<>expected THEN RAISE EXCEPTION USING ERRCODE='P7533'; END IF;
  RETURN jsonb_build_object('enabled',old.enabled,'version',old.version);
 END IF;
 BEGIN SELECT * INTO s FROM pms_maintenance.states WHERE tenant_id=t AND property_id=p FOR UPDATE NOWAIT;
 EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION USING ERRCODE='P7532',MESSAGE='MAINTENANCE_BUSY'; END;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='P7507'; END IF;
 -- A concurrent same-number change may have committed before the row lock.
 SELECT * INTO old FROM pms_maintenance.changes WHERE tenant_id=t AND property_id=p AND operation_id=op;
 IF FOUND THEN
  IF old.actor_id<>actor OR old.enabled<>want OR old.previous_version<>expected THEN RAISE EXCEPTION USING ERRCODE='P7533'; END IF;
  RETURN jsonb_build_object('enabled',old.enabled,'version',old.version);
 END IF;
 IF s.version<>expected OR s.enabled=want OR s.version>=2147483647 THEN RAISE EXCEPTION USING ERRCODE='P7531',MESSAGE='MAINTENANCE_VERSION_CONFLICT'; END IF;
 IF want AND EXISTS(SELECT FROM pms_ai.requests WHERE tenant_id=t AND property_id=p AND state='pending' AND deadline>clock_timestamp())
 THEN RAISE EXCEPTION USING ERRCODE='P7532',MESSAGE='MAINTENANCE_BUSY'; END IF;
 UPDATE pms_maintenance.states SET enabled=want,version=s.version+1 WHERE tenant_id=t AND property_id=p;
 INSERT INTO pms_maintenance.changes(tenant_id,property_id,operation_id,actor_id,previous_version,enabled,version)
 VALUES(t,p,op,actor,s.version,want,s.version+1);
 RETURN jsonb_build_object('enabled',want,'version',s.version+1);
END$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pms_maintenance FROM PUBLIC;
GRANT USAGE ON SCHEMA pms_maintenance TO pms_web_runtime,pms_identity_runtime,pms_worker_runtime;
GRANT EXECUTE ON FUNCTION pms_maintenance.runtime_session(),pms_maintenance.require_version()
 TO pms_web_runtime,pms_identity_runtime,pms_worker_runtime;
GRANT EXECUTE ON FUNCTION pms_maintenance.worker_permitted(uuid,uuid) TO pms_worker_runtime;
GRANT EXECUTE ON FUNCTION pms_maintenance.status(uuid,uuid),pms_maintenance.change(uuid,uuid,uuid,uuid,boolean,int) TO pms_web_runtime;
INSERT INTO pms_meta.schema_migrations(version) VALUES('0031');
