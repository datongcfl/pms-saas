-- No model endpoint or credential from a user is stored. A store can only
-- explicitly enable the separately configured synthetic model.
CREATE SCHEMA pms_ai;
REVOKE ALL ON SCHEMA pms_ai FROM PUBLIC;
CREATE TABLE pms_ai.settings(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,
 enabled boolean NOT NULL,endpoint_id text CHECK(endpoint_id='local-synthetic'),
 daily_limit int NOT NULL CHECK(daily_limit BETWEEN 0 AND 100000),
 version int NOT NULL CHECK(version>0), PRIMARY KEY(tenant_id,property_id),
 CHECK(NOT enabled OR endpoint_id IS NOT NULL), FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
CREATE TABLE pms_ai.configuration_receipts(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,operation_id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES pms_app.users(id),input jsonb NOT NULL,result jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,property_id,operation_id),FOREIGN KEY(tenant_id,property_id) REFERENCES pms_ai.settings
);
CREATE TABLE pms_ai.requests(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,request_id uuid NOT NULL, actor_id uuid NOT NULL REFERENCES pms_app.users(id),
 session_scope char(64) NOT NULL CHECK(session_scope~'^[0-9a-f]{64}$'),
 role text NOT NULL CHECK(role IN('admin','manager','frontdesk','housekeeping')),
 selection_version int NOT NULL CHECK(selection_version>0),
 config_version int NOT NULL CHECK(config_version>0),
 action text NOT NULL CHECK(action IN('room_status','shift_guidance','night_audit_guidance')),
 context_id uuid, note_code text NOT NULL CHECK(note_code IN('', '[redacted]')),
 quota_date date NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(), deadline timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','ok','timeout','unavailable','invalid_response')),
 answer_code text CHECK(answer_code IN('room_status_help','shift_help','night_audit_help')),
 CHECK((state='ok')=(answer_code IS NOT NULL)),
 PRIMARY KEY(tenant_id,property_id,request_id), FOREIGN KEY(tenant_id,property_id) REFERENCES pms_ai.settings,
 FOREIGN KEY(tenant_id,property_id,context_id) REFERENCES pms_ai.requests
);
CREATE INDEX ai_usage ON pms_ai.requests(tenant_id,property_id,quota_date);
DO $$DECLARE tab text;BEGIN
 FOREACH tab IN ARRAY ARRAY['settings','configuration_receipts','requests'] LOOP
 EXECUTE format('ALTER TABLE pms_ai.%I ENABLE ROW LEVEL SECURITY',tab);
 EXECUTE format('ALTER TABLE pms_ai.%I FORCE ROW LEVEL SECURITY',tab);
 END LOOP;
END$$;
CREATE POLICY ai_settings_view ON pms_ai.settings FOR SELECT TO pms_web_runtime USING(pms_app.employee_can_access(tenant_id,property_id,false));
CREATE POLICY ai_settings_manage ON pms_ai.settings TO pms_web_runtime USING(pms_support.store_admin(tenant_id,property_id)) WITH CHECK(pms_support.store_admin(tenant_id,property_id));
CREATE POLICY ai_receipt_admin ON pms_ai.configuration_receipts TO pms_web_runtime USING(pms_support.store_admin(tenant_id,property_id)) WITH CHECK(pms_support.store_admin(tenant_id,property_id));
-- Only the authorized service roles can read governance rows. Route
-- projections never expose another actor's task. The store-wide count is
-- used for shared reservation accounting; employees only receive availability.
CREATE FUNCTION pms_ai.can_use(t uuid,p uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT pms_app.employee_can_access(t,p,false) AND EXISTS(
 SELECT 1 FROM pms_app.property_roles r WHERE r.tenant_id=t AND r.property_id=p
 AND r.user_id::text=current_setting('pms.actor_id',true)
 AND r.role=current_setting('pms.active_role',true) AND r.role IN('admin','frontdesk','manager'))
$$;
REVOKE ALL ON FUNCTION pms_ai.can_use(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_ai.can_use(uuid,uuid) TO pms_web_runtime;
CREATE POLICY ai_request_access ON pms_ai.requests FOR SELECT TO pms_web_runtime USING(pms_ai.can_use(tenant_id,property_id));
CREATE POLICY ai_request_create ON pms_ai.requests FOR INSERT TO pms_web_runtime WITH CHECK(pms_ai.can_use(tenant_id,property_id) AND role=current_setting('pms.active_role',true) AND actor_id::text=current_setting('pms.actor_id',true) AND state='pending');
CREATE POLICY ai_request_finish ON pms_ai.requests FOR UPDATE TO pms_web_runtime USING(pms_ai.can_use(tenant_id,property_id) AND role=current_setting('pms.active_role',true) AND actor_id::text=current_setting('pms.actor_id',true) AND state='pending') WITH CHECK(pms_ai.can_use(tenant_id,property_id) AND role=current_setting('pms.active_role',true) AND actor_id::text=current_setting('pms.actor_id',true) AND state<>'pending');
GRANT USAGE ON SCHEMA pms_ai TO pms_web_runtime;
GRANT SELECT,INSERT ON pms_ai.settings,pms_ai.configuration_receipts,pms_ai.requests TO pms_web_runtime;
GRANT UPDATE(enabled,endpoint_id,daily_limit,version) ON pms_ai.settings TO pms_web_runtime;
GRANT UPDATE(state,answer_code) ON pms_ai.requests TO pms_web_runtime;
CREATE OR REPLACE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.ai_write_version',true) IS DISTINCT FROM '0029' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF; RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.ai_write_version',true) IS DISTINCT FROM '0029' AND NOT EXISTS(
  SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=
   (NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER s04_application_grant_fence BEFORE INSERT OR UPDATE ON pms_integration.grants FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version();
CREATE TRIGGER s04_application_request_fence BEFORE INSERT OR UPDATE ON pms_integration.requests FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version();
INSERT INTO pms_meta.schema_migrations(version) VALUES('0029');
