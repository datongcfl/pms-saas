-- Fixed, internal, property-bound archive. No production switch, deletion,
-- external destination, credential import, or execution of archived records.
CREATE SCHEMA pms_recovery;
REVOKE ALL ON SCHEMA pms_recovery FROM PUBLIC;
CREATE TABLE pms_recovery.archives (
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES pms_app.users(id),kind text NOT NULL CHECK(kind IN('backup','exit')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),data jsonb NOT NULL,
 sha256 text NOT NULL CHECK(sha256~'^[0-9a-f]{64}$'),table_counts jsonb NOT NULL,
 attachment_count int NOT NULL CHECK(attachment_count>=0),verified_at timestamptz,exported_at timestamptz,
 CHECK(exported_at IS NULL OR verified_at IS NOT NULL),
 PRIMARY KEY(tenant_id,property_id,id),FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
CREATE TABLE pms_recovery.receipts (
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,operation_id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES pms_app.users(id),input jsonb NOT NULL,result jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,property_id,operation_id),FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
CREATE TABLE pms_recovery.exit_intents (
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,archive_id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES pms_app.users(id),confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,property_id),FOREIGN KEY(tenant_id,property_id,archive_id) REFERENCES pms_recovery.archives(tenant_id,property_id,id)
);
CREATE TABLE pms_recovery.grants (
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,user_id uuid NOT NULL REFERENCES pms_app.users(id),
 enabled boolean NOT NULL,version int NOT NULL CHECK(version>0),authorization_version int NOT NULL,property_version int NOT NULL,
 PRIMARY KEY(tenant_id,property_id,user_id),FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
DO $$DECLARE name text;BEGIN
 FOREACH name IN ARRAY ARRAY['archives','receipts','exit_intents','grants'] LOOP
  EXECUTE format('ALTER TABLE pms_recovery.%I ENABLE ROW LEVEL SECURITY',name);
  EXECUTE format('ALTER TABLE pms_recovery.%I FORCE ROW LEVEL SECURITY',name);
  EXECUTE format('CREATE POLICY recovery_owner_scope ON pms_recovery.%I TO CURRENT_USER USING(pms_app.in_scope(tenant_id,property_id)) WITH CHECK(pms_app.in_scope(tenant_id,property_id))',name);
  EXECUTE format('CREATE POLICY recovery_admin_view ON pms_recovery.%I FOR SELECT TO pms_web_runtime USING(pms_support.store_admin(tenant_id,property_id))',name);
 END LOOP;
END$$;
GRANT USAGE ON SCHEMA pms_recovery TO pms_web_runtime;
GRANT SELECT(tenant_id,property_id,id,kind,created_at,sha256,table_counts,attachment_count,verified_at,exported_at) ON pms_recovery.archives TO pms_web_runtime;
GRANT SELECT(tenant_id,property_id,archive_id) ON pms_recovery.exit_intents TO pms_web_runtime;
-- The migration owner is distinct from every runtime login. Its fixed archive
-- operation sees scoped rows only; ordinary application table privileges and
-- policies are unchanged. Policy list is closed, including historical facts.
DO $$DECLARE name text;BEGIN
 FOREACH name IN ARRAY ARRAY[
 'floors','room_types','rooms','business_days','room_type_daily_rates','room_manual_rates','hourly_rules','price_limits',
 'reservations','reservation_nightly_price_versions','reservation_price_baselines','price_adjustments','folio_entries',
 'booking_deposit_dispositions','stay_settlements','early_checkout_fees','nightly_postings','hourly_postings','misc_entries',
 'linked_groups','linked_group_members','linked_transactions','linked_allocations','cleaning_orders','room_faults','room_maintenance_periods',
 'day_audits','shift_state','shift_sessions','shift_closures','shift_receipt_queue','shift_receipt_allocations',
 'channel_expectations','channel_statement_lines','report_day_facts','feedback_reports','attachments','report_exports','order_invoice_notes',
 'operations','audit_events','outbox','job_receipts','job_failures','approvals','b07_event_heads','b07_events','attachment_deletion_jobs'
 ] LOOP
  EXECUTE format('CREATE POLICY s05_archive_owner_read ON pms_app.%I FOR SELECT TO CURRENT_USER USING(pms_app.in_scope(tenant_id,property_id))',name);
 END LOOP;
END$$;
CREATE POLICY s05_archive_property ON pms_app.properties FOR SELECT TO CURRENT_USER USING(pms_app.in_scope(tenant_id,id));
CREATE POLICY s05_archive_actor ON pms_app.users FOR SELECT TO CURRENT_USER USING(id::text=current_setting('pms.actor_id',true));
CREATE POLICY s05_archive_member ON pms_app.tenant_memberships FOR SELECT TO CURRENT_USER USING(tenant_id::text=current_setting('pms.tenant_id',true) AND user_id::text=current_setting('pms.actor_id',true));
CREATE POLICY s05_archive_role ON pms_app.property_roles FOR SELECT TO CURRENT_USER USING(pms_app.in_scope(tenant_id,property_id) AND user_id::text=current_setting('pms.actor_id',true));
CREATE POLICY s05_archive_access ON pms_identity.property_access FOR SELECT TO CURRENT_USER USING(pms_app.in_scope(tenant_id,property_id) AND user_id::text=current_setting('pms.actor_id',true));

-- Recheck the live manager role and versions; a previously revoked or
-- invalidated grant cannot authorize a restored or newly re-enabled identity.
CREATE FUNCTION pms_recovery.allowed(t uuid,p uuid) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT coalesce(pms_support.store_admin(t,p),false) OR (
 current_setting('pms.active_role',true)='manager'
 AND pms_app.employee_can_access(t,p,false)
 AND EXISTS(SELECT 1 FROM pms_recovery.grants g
 JOIN pms_app.property_roles r ON (r.tenant_id,r.property_id,r.user_id)=(g.tenant_id,g.property_id,g.user_id)
 WHERE g.tenant_id=t AND g.property_id=p AND g.user_id::text=current_setting('pms.actor_id',true)
 AND r.role='manager' AND g.enabled AND g.authorization_version::text=current_setting('pms.authorization_version',true)
 AND g.property_version::text=current_setting('pms.property_version',true)))
$$;
REVOKE ALL ON FUNCTION pms_recovery.allowed(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_recovery.allowed(uuid,uuid) TO pms_web_runtime;
CREATE POLICY recovery_manager_archive ON pms_recovery.archives FOR SELECT TO pms_web_runtime
 USING(pms_recovery.allowed(tenant_id,property_id));
CREATE POLICY recovery_manager_exit ON pms_recovery.exit_intents FOR SELECT TO pms_web_runtime
 USING(pms_recovery.allowed(tenant_id,property_id));

CREATE FUNCTION pms_recovery.grant_version(t uuid,p uuid) RETURNS integer
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT CASE WHEN pms_support.store_admin(t,p) THEN 0
 WHEN pms_recovery.allowed(t,p) THEN (SELECT version FROM pms_recovery.grants
 WHERE tenant_id=t AND property_id=p AND user_id::text=current_setting('pms.actor_id',true))
 ELSE NULL END
$$;
REVOKE ALL ON FUNCTION pms_recovery.grant_version(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_recovery.grant_version(uuid,uuid) TO pms_web_runtime;
CREATE FUNCTION pms_recovery.grant_list(t uuid,p uuid) RETURNS jsonb
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('userId',g.user_id,'displayName',u.account_name,'version',g.version,
 'status',CASE WHEN g.enabled AND a.enabled AND m.enabled AND u.enabled AND a.version=g.property_version AND m.authorization_version=g.authorization_version
 AND EXISTS(SELECT FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id,r.user_id)=(g.tenant_id,g.property_id,g.user_id) AND r.role='manager')
 THEN 'active' ELSE 'revoked' END) ORDER BY u.account_name,g.user_id),'[]'::jsonb)
 FROM pms_recovery.grants g JOIN pms_app.users u ON u.id=g.user_id
 JOIN pms_identity.property_access a ON (a.tenant_id,a.property_id,a.user_id)=(g.tenant_id,g.property_id,g.user_id)
 JOIN pms_app.tenant_memberships m ON (m.tenant_id,m.user_id)=(g.tenant_id,g.user_id)
 WHERE g.tenant_id=t AND g.property_id=p AND pms_support.store_admin(t,p)
$$;
REVOKE ALL ON FUNCTION pms_recovery.grant_list(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_recovery.grant_list(uuid,uuid) TO pms_web_runtime;

CREATE FUNCTION pms_recovery.set_grant(t uuid,p uuid,actor uuid,op uuid,target uuid,enable boolean,expected int)
 RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE args jsonb; prior pms_recovery.receipts%ROWTYPE; g pms_recovery.grants%ROWTYPE; result jsonb; av int; pv int; live boolean;
BEGIN
 IF actor::text IS DISTINCT FROM current_setting('pms.actor_id',true) OR NOT coalesce(pms_support.store_admin(t,p),false)
 OR current_setting('pms.recovery_write_version',true) IS DISTINCT FROM '0030' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='S05_SCOPE_DENIED'; END IF;
 args:=jsonb_build_object('action','grant','userId',target,'enabled',enable,'expectedVersion',expected);
 SELECT * INTO prior FROM pms_recovery.receipts WHERE tenant_id=t AND property_id=p AND operation_id=op;
 IF FOUND THEN
  IF prior.actor_id<>actor OR prior.input<>args THEN RAISE EXCEPTION 'S05_OPERATION_CONFLICT'; END IF;
  RETURN prior.result;
 END IF;
 SELECT * INTO g FROM pms_recovery.grants WHERE tenant_id=t AND property_id=p AND user_id=target FOR UPDATE;
 IF coalesce(g.version,0)<>expected THEN RAISE EXCEPTION 'S05_GRANT_CHANGED'; END IF;
 SELECT m.authorization_version,a.version,a.enabled AND m.enabled AND u.enabled AND EXISTS(
 SELECT FROM pms_app.property_roles r WHERE r.tenant_id=t AND r.property_id=p AND r.user_id=target AND r.role='manager')
 INTO av,pv,live FROM pms_identity.property_access a JOIN pms_app.tenant_memberships m ON (m.tenant_id,m.user_id)=(a.tenant_id,a.user_id)
 JOIN pms_app.users u ON u.id=m.user_id WHERE a.tenant_id=t AND a.property_id=p AND a.user_id=target;
 IF (enable AND NOT coalesce(live,false)) OR (NOT enable AND g.version IS NULL) THEN RAISE EXCEPTION 'S05_GRANT_TARGET_INVALID'; END IF;
 INSERT INTO pms_recovery.grants(tenant_id,property_id,user_id,enabled,version,authorization_version,property_version)
 VALUES(t,p,target,enable,expected+1,coalesce(av,g.authorization_version),coalesce(pv,g.property_version))
 ON CONFLICT(tenant_id,property_id,user_id) DO UPDATE SET enabled=EXCLUDED.enabled,version=EXCLUDED.version,
 authorization_version=EXCLUDED.authorization_version,property_version=EXCLUDED.property_version;
 result:=jsonb_build_object('userId',target,'status',CASE WHEN enable THEN 'active' ELSE 'revoked' END,'version',expected+1);
 INSERT INTO pms_recovery.receipts(tenant_id,property_id,operation_id,actor_id,input,result) VALUES(t,p,op,actor,args,result);
 RETURN result;
END$$;
REVOKE ALL ON FUNCTION pms_recovery.set_grant(uuid,uuid,uuid,uuid,uuid,boolean,int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_recovery.set_grant(uuid,uuid,uuid,uuid,uuid,boolean,int) TO pms_web_runtime;

CREATE FUNCTION pms_recovery.snapshot(t uuid,p uuid) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE tbl text; rows jsonb; data jsonb := '{}'::jsonb; n int;
BEGIN
 -- One transaction snapshot; each entry arrays ordered by canonical row text.
 IF current_setting('transaction_isolation')<>'repeatable read' THEN RAISE EXCEPTION 'S05_SNAPSHOT_REQUIRED'; END IF;
 SELECT jsonb_agg(to_jsonb(x)) INTO rows FROM pms_app.properties x WHERE x.tenant_id=t AND x.id=p;
 IF jsonb_array_length(coalesce(rows,'[]'::jsonb))<>1 THEN RAISE EXCEPTION 'S05_SCOPE_FAILED'; END IF;
 data:=jsonb_build_object('properties',rows);
 FOREACH tbl IN ARRAY ARRAY[
 'floors','room_types','rooms','business_days','room_type_daily_rates','room_manual_rates','hourly_rules','price_limits',
 'reservations','reservation_nightly_price_versions','reservation_price_baselines','price_adjustments','folio_entries',
 'booking_deposit_dispositions','stay_settlements','early_checkout_fees','nightly_postings','hourly_postings','misc_entries',
 'linked_groups','linked_group_members','linked_transactions','linked_allocations','cleaning_orders','room_faults','room_maintenance_periods',
 'day_audits','shift_state','shift_sessions','shift_closures','shift_receipt_queue','shift_receipt_allocations',
 'channel_expectations','channel_statement_lines','report_day_facts','feedback_reports','attachments','report_exports','order_invoice_notes',
 'operations','audit_events','outbox','job_receipts','job_failures','approvals','b07_event_heads','b07_events','attachment_deletion_jobs'
 ] LOOP
  EXECUTE format('SELECT count(*) FROM (SELECT 1 FROM pms_app.%I WHERE tenant_id=$1 AND property_id=$2 LIMIT 100001) q',tbl) INTO n USING t,p;
  IF n>100000 THEN RAISE EXCEPTION 'S05_ARCHIVE_LIMIT'; END IF;
  IF tbl='attachments' THEN
   IF EXISTS(SELECT FROM pms_app.attachments a WHERE a.tenant_id=t AND a.property_id=p AND a.deleted_at IS NULL AND
    (a.content IS NULL OR octet_length(a.content)<>a.bytes OR encode(sha256(a.content),'hex')<>a.sha256)) THEN RAISE EXCEPTION 'S05_ATTACHMENT_INTEGRITY'; END IF;
   IF (SELECT coalesce(sum(bytes),0) FROM pms_app.attachments a WHERE a.tenant_id=t AND a.property_id=p AND a.deleted_at IS NULL)>16777216 THEN RAISE EXCEPTION 'S05_ARCHIVE_LIMIT'; END IF;
  END IF;
  EXECUTE format('SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY to_jsonb(q)::text),''[]''::jsonb) FROM pms_app.%I q WHERE tenant_id=$1 AND property_id=$2',tbl) INTO rows USING t,p;
  data:=data||jsonb_build_object(tbl,rows);
  IF octet_length(convert_to(data::text,'UTF8'))>67108864 THEN RAISE EXCEPTION 'S05_ARCHIVE_LIMIT'; END IF;
 END LOOP;
 RETURN jsonb_build_object('schema','pms-s05-v1','tenantId',t,'propertyId',p,'tables',data);
END$$;
REVOKE ALL ON FUNCTION pms_recovery.snapshot(uuid,uuid) FROM PUBLIC;

CREATE FUNCTION pms_recovery.perform(t uuid,p uuid,actor uuid,op uuid,action text,archive uuid,kind text,digest text,grant_ver int)
 RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE args jsonb; prior pms_recovery.receipts%ROWTYPE; row pms_recovery.archives%ROWTYPE; payload jsonb; result jsonb; counts jsonb; actual text; attachments int;
BEGIN
 IF actor::text IS DISTINCT FROM current_setting('pms.actor_id',true)
 OR NOT coalesce(pms_recovery.allowed(t,p),false) OR current_setting('pms.recovery_write_version',true) IS DISTINCT FROM '0030'
 OR current_setting('transaction_isolation')<>'repeatable read' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='S05_SCOPE_DENIED'; END IF;
 IF pms_recovery.grant_version(t,p) IS DISTINCT FROM grant_ver THEN RAISE EXCEPTION 'S05_GRANT_CHANGED'; END IF;
 IF current_setting('pms.active_role',true)='manager' THEN
  PERFORM FROM pms_recovery.grants WHERE tenant_id=t AND property_id=p AND user_id=actor AND enabled FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='S05_SCOPE_DENIED'; END IF;
 END IF;
 IF action NOT IN ('create','verify','confirm') THEN RAISE EXCEPTION 'S05_INVALID'; END IF;
 PERFORM set_config('TimeZone','UTC',true);
 args:=jsonb_build_object('action',action,'archiveId',archive,'kind',kind,'sha256',digest,'role',current_setting('pms.active_role',true),'authorizationVersion',grant_ver);
 SELECT * INTO prior FROM pms_recovery.receipts WHERE tenant_id=t AND property_id=p AND operation_id=op;
 IF FOUND THEN
  IF prior.actor_id<>actor OR prior.input<>args THEN RAISE EXCEPTION 'S05_OPERATION_CONFLICT'; END IF;
  RETURN prior.result;
 END IF;
 IF action='create' THEN
  IF kind NOT IN ('backup','exit') OR archive IS NOT NULL OR digest IS NOT NULL THEN RAISE EXCEPTION 'S05_INVALID'; END IF;
  payload:=pms_recovery.snapshot(t,p);
  actual:=encode(sha256(convert_to(payload::text,'UTF8')),'hex');
  SELECT jsonb_object_agg(key,jsonb_array_length(value)) INTO counts FROM jsonb_each(payload->'tables');
  attachments:=jsonb_array_length(payload->'tables'->'attachments');
  INSERT INTO pms_recovery.archives(tenant_id,property_id,id,actor_id,kind,data,sha256,table_counts,attachment_count)
   VALUES(t,p,op,actor,kind,payload,actual,counts,attachments) RETURNING * INTO row;
  result:=jsonb_build_object('archiveId',row.id,'kind',row.kind,'createdAt',row.created_at,'sha256',actual,'tableCounts',counts,'attachmentCount',attachments,'verified',false,'exported',false);
 ELSE
  SELECT * INTO row FROM pms_recovery.archives WHERE tenant_id=t AND property_id=p AND id=archive FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'S05_ARCHIVE_NOT_FOUND'; END IF;
  IF digest IS DISTINCT FROM row.sha256 OR encode(sha256(convert_to(row.data::text,'UTF8')),'hex')<>row.sha256 THEN RAISE EXCEPTION 'S05_ARCHIVE_INTEGRITY'; END IF;
  IF action='verify' THEN
   UPDATE pms_recovery.archives SET verified_at=clock_timestamp() WHERE tenant_id=t AND property_id=p AND id=archive;
   result:=jsonb_build_object('archiveId',archive,'sha256',digest,'verified',true);
  ELSE
   IF row.kind<>'exit' OR row.verified_at IS NULL OR row.exported_at IS NULL THEN RAISE EXCEPTION 'S05_EXIT_NOT_READY'; END IF;
   -- Confirmation is only a non-destructive intent. An archive stale relative
   -- to its source must be rebuilt and re-verified; no live state is replaced.
   IF pms_recovery.snapshot(t,p)<>row.data THEN RAISE EXCEPTION 'S05_ARCHIVE_STALE'; END IF;
   INSERT INTO pms_recovery.exit_intents(tenant_id,property_id,archive_id,actor_id)
   VALUES(t,p,archive,actor);
   result:=jsonb_build_object('archiveId',archive,'sha256',digest,'state','retention_pending');
  END IF;
 END IF;
 INSERT INTO pms_recovery.receipts(tenant_id,property_id,operation_id,actor_id,input,result) VALUES(t,p,op,actor,args,result);
 RETURN result;
END$$;
REVOKE ALL ON FUNCTION pms_recovery.perform(uuid,uuid,uuid,uuid,text,uuid,text,text,int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_recovery.perform(uuid,uuid,uuid,uuid,text,uuid,text,text,int) TO pms_web_runtime;
CREATE OR REPLACE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.recovery_write_version',true) IS DISTINCT FROM '0030' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF; RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.recovery_write_version',true) IS DISTINCT FROM '0030' AND NOT EXISTS(
  SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=
   (NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER s05_ai_settings_fence BEFORE INSERT OR UPDATE ON pms_ai.settings
 FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version();
CREATE TRIGGER s05_ai_config_receipt_fence BEFORE INSERT ON pms_ai.configuration_receipts
 FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version();
CREATE TRIGGER s05_ai_requests_fence BEFORE INSERT OR UPDATE ON pms_ai.requests
 FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version();
INSERT INTO pms_meta.schema_migrations(version) VALUES('0030');
