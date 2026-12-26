-- S02: no implicit grants, translated hotel roles, copied guest data, or changes to existing hotel rows.
CREATE SCHEMA pms_support;
REVOKE ALL ON SCHEMA pms_support FROM PUBLIC;
CREATE TABLE pms_support.agents(
 user_id uuid PRIMARY KEY REFERENCES pms_app.users(id), display_name text NOT NULL CHECK(length(display_name) BETWEEN 1 AND 40)
);
-- Hotel memberships FORCE RLS even for their owner. Give the definer only a
-- targeted, transient subject lookup while enforcing the three-way roster invariant.
CREATE POLICY s02_roster_subject ON pms_app.tenant_memberships FOR SELECT TO CURRENT_USER
 USING(user_id::text=current_setting('pms.support_check_subject',true));
CREATE FUNCTION pms_support.reject_mixed_identity() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 -- All three registry insertions for this subject use the same transaction lock.
 -- Do not grant by retiring a hotel role: even disabled membership retains its provenance.
 PERFORM pg_advisory_xact_lock(hashtextextended('s02-identity/'||NEW.user_id::text,0));
 IF TG_TABLE_SCHEMA='pms_support' THEN
  PERFORM set_config('pms.support_check_subject',NEW.user_id::text,true);
  IF EXISTS(SELECT FROM pms_service.platform_operators WHERE user_id=NEW.user_id)
   OR EXISTS(SELECT FROM pms_app.tenant_memberships WHERE user_id=NEW.user_id)
   THEN RAISE EXCEPTION USING ERRCODE='P7528',MESSAGE='PLATFORM_ACCOUNT_SEPARATE'; END IF;
  PERFORM set_config('pms.support_check_subject','',true);
 ELSIF EXISTS(SELECT FROM pms_support.agents WHERE user_id=NEW.user_id) THEN
  RAISE EXCEPTION USING ERRCODE='P7528',MESSAGE='PLATFORM_ACCOUNT_SEPARATE';
 END IF;
 RETURN NEW;
END $$;
-- Support provisioning creates a NEW user in the same transaction; no promotion/import API.
CREATE TRIGGER s02_separate_support BEFORE INSERT OR UPDATE OF user_id ON pms_support.agents FOR EACH ROW EXECUTE FUNCTION pms_support.reject_mixed_identity();
CREATE TRIGGER s02_separate_membership BEFORE INSERT OR UPDATE OF user_id ON pms_app.tenant_memberships FOR EACH ROW EXECUTE FUNCTION pms_support.reject_mixed_identity();
CREATE TRIGGER s02_separate_operator BEFORE INSERT OR UPDATE OF user_id ON pms_service.platform_operators FOR EACH ROW EXECUTE FUNCTION pms_support.reject_mixed_identity();
CREATE TABLE pms_support.grants(
 id uuid PRIMARY KEY,seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,tenant_id uuid NOT NULL,property_id uuid NOT NULL,
 agent_id uuid NOT NULL REFERENCES pms_support.agents,display_name text NOT NULL,
 purpose text NOT NULL CHECK(purpose='catalog_diagnosis'),
 action text NOT NULL CHECK(action='read_service_diagnostics'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),expires_at timestamptz NOT NULL,revoked_at timestamptz,
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id),
 UNIQUE(tenant_id,property_id,id), CHECK(expires_at>created_at)
);
CREATE INDEX support_grant_property ON pms_support.grants(tenant_id,property_id,seq DESC);
CREATE INDEX support_grant_agent ON pms_support.grants(agent_id,seq DESC);
CREATE TABLE pms_support.audit(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, tenant_id uuid NOT NULL,property_id uuid NOT NULL,grant_id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES pms_app.users,event text NOT NULL CHECK(event IN ('granted','revoked','read','read_denied')),
 operation_id uuid, action text CHECK(action='read_service_diagnostics'),created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 -- Input stores normalized consent fields only for idempotent admin commands, never a diagnostic result.
 command_input jsonb, FOREIGN KEY(tenant_id,property_id,grant_id) REFERENCES pms_support.grants(tenant_id,property_id,id),
 CHECK((event IN ('granted','revoked'))=(operation_id IS NOT NULL)),
 CHECK((event IN ('granted','revoked'))=(command_input IS NOT NULL)),
 CHECK((event IN ('read','read_denied'))=(action IS NOT NULL)),
 UNIQUE(tenant_id,property_id,operation_id)
);
CREATE INDEX support_audit_property ON pms_support.audit(tenant_id,property_id,id DESC);
CREATE FUNCTION pms_support.store_admin(t uuid,p uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT current_setting('pms.active_role',true)='admin' AND pms_app.employee_can_access(t,p,true)
$$;
CREATE FUNCTION pms_support.agent_name(who uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT display_name FROM pms_support.agents WHERE user_id=who
$$;
CREATE FUNCTION pms_support.service_status(t uuid) RETURNS text LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT pms_service.effective(s.state,s.valid_until,s.grace_until,clock_timestamp())
 FROM pms_service.subscriptions s WHERE s.tenant_id=t AND EXISTS(
  SELECT FROM pms_support.agents WHERE user_id::text=current_setting('pms.support_actor',true))
$$;
ALTER TABLE pms_support.grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_support.audit ENABLE ROW LEVEL SECURITY;
CREATE POLICY hotel_support ON pms_support.grants TO pms_web_runtime USING(pms_support.store_admin(tenant_id,property_id))
 WITH CHECK(pms_support.store_admin(tenant_id,property_id));
CREATE POLICY agent_grants ON pms_support.grants FOR SELECT TO pms_identity_runtime USING(agent_id::text=current_setting('pms.support_actor',true));
CREATE POLICY hotel_audit ON pms_support.audit FOR SELECT TO pms_web_runtime USING(pms_support.store_admin(tenant_id,property_id));
CREATE POLICY hotel_command_audit ON pms_support.audit FOR INSERT TO pms_web_runtime WITH CHECK(pms_support.store_admin(tenant_id,property_id)
 AND actor_id::text=current_setting('pms.actor_id',true) AND event IN ('granted','revoked'));
CREATE POLICY agent_read_audit ON pms_support.audit FOR INSERT TO pms_identity_runtime WITH CHECK(
 actor_id::text=current_setting('pms.support_actor',true) AND event IN ('read','read_denied') AND EXISTS(
 SELECT FROM pms_support.grants g WHERE g.id=grant_id AND g.agent_id=actor_id));
-- The aggregate runs under the migration identity, which remains subject to FORCE RLS on rooms.
-- This policy grants that identity only the rows of the currently validated named grant.
CREATE POLICY s02_room_count ON pms_app.rooms FOR SELECT TO CURRENT_USER USING(EXISTS(
 SELECT FROM pms_support.grants g WHERE g.id::text=current_setting('pms.support_grant',true)
 AND g.agent_id::text=current_setting('pms.support_actor',true)
 AND g.tenant_id=rooms.tenant_id AND g.property_id=rooms.property_id
 AND g.revoked_at IS NULL AND g.expires_at>statement_timestamp()));
CREATE FUNCTION pms_support.room_count(gid uuid,t uuid,p uuid) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result bigint;
BEGIN
 IF NOT EXISTS(SELECT FROM pms_support.grants g WHERE g.id=gid AND g.tenant_id=t AND g.property_id=p
   AND g.agent_id::text=current_setting('pms.support_actor',true) AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp()
   AND g.action='read_service_diagnostics') THEN RETURN NULL; END IF;
 PERFORM set_config('pms.support_grant',gid::text,true);
 SELECT count(*) INTO result FROM pms_app.rooms WHERE tenant_id=t AND property_id=p;
 RETURN result;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pms_support FROM PUBLIC;
GRANT USAGE ON SCHEMA pms_support TO pms_identity_operator,pms_identity_runtime,pms_web_runtime;
GRANT SELECT,INSERT ON pms_support.agents TO pms_identity_operator;
GRANT SELECT ON pms_support.agents,pms_support.grants TO pms_identity_runtime;
GRANT SELECT,INSERT ON pms_support.audit,pms_support.grants TO pms_web_runtime;
GRANT UPDATE(revoked_at) ON pms_support.grants TO pms_web_runtime;
GRANT INSERT ON pms_support.audit TO pms_identity_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA pms_support TO pms_web_runtime,pms_identity_runtime;
GRANT EXECUTE ON FUNCTION pms_support.store_admin(uuid,uuid),pms_support.agent_name(uuid) TO pms_web_runtime;
GRANT EXECUTE ON FUNCTION pms_support.room_count(uuid,uuid,uuid),pms_support.service_status(uuid) TO pms_identity_runtime;
-- Preserve recovery of prior receipts; reject NEW writes from already-running 0026 hotel and subscription processes.
CREATE OR REPLACE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.support_write_version',true) IS DISTINCT FROM '0027' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF; RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.support_write_version',true) IS DISTINCT FROM '0027' AND NOT EXISTS(
  SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=
   (NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
-- S01 counter triggers still maintain actual usage; this gate applies to contract changes only.
CREATE TRIGGER s02_subscription_write_fence BEFORE UPDATE OF state,valid_until,grace_until,max_properties,max_rooms,version ON pms_service.subscriptions
 FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version();
INSERT INTO pms_meta.schema_migrations(version) VALUES('0027');
