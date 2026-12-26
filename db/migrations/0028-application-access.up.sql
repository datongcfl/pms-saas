-- One named application credential per explicit store grant; none are manufactured on upgrade.
CREATE SCHEMA pms_integration;
REVOKE ALL ON SCHEMA pms_integration FROM PUBLIC;
CREATE TABLE pms_integration.grants (
 id uuid PRIMARY KEY,tenant_id uuid NOT NULL,property_id uuid NOT NULL,display_name text NOT NULL CHECK(length(display_name) BETWEEN 1 AND 64),
 credential_hash char(64) UNIQUE NOT NULL CHECK(credential_hash~'^[0-9a-f]{64}$'),
 can_assign boolean NOT NULL DEFAULT false, issued_by uuid NOT NULL REFERENCES pms_app.users(id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),expires_at timestamptz NOT NULL,revoked_at timestamptz,
 CHECK(expires_at>created_at), UNIQUE(id,tenant_id,property_id), FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
CREATE TABLE pms_integration.requests (
 id uuid PRIMARY KEY, grant_id uuid NOT NULL,tenant_id uuid NOT NULL,property_id uuid NOT NULL,operation_id uuid NOT NULL,
 reservation_id uuid NOT NULL,room_id uuid NOT NULL,revision int NOT NULL CHECK(revision>0),created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 approved_by uuid REFERENCES pms_app.users(id),membership_version int,property_version int,approved_at timestamptz,
 business_op uuid NOT NULL UNIQUE,result jsonb, UNIQUE(grant_id,operation_id),FOREIGN KEY(grant_id,tenant_id,property_id) REFERENCES pms_integration.grants(id,tenant_id,property_id),
 FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations(tenant_id,property_id,id),
 FOREIGN KEY(tenant_id,property_id,room_id) REFERENCES pms_app.rooms(tenant_id,property_id,id),
 CHECK ((approved_by IS NOT NULL)=(approved_at IS NOT NULL) AND (approved_by IS NOT NULL)=(membership_version IS NOT NULL) AND (approved_by IS NOT NULL)=(property_version IS NOT NULL)),
 CHECK(result IS NULL OR approved_by IS NOT NULL)
);
CREATE TABLE pms_integration.audit(
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,tenant_id uuid NOT NULL,property_id uuid NOT NULL,grant_id uuid NOT NULL,
 request_id uuid REFERENCES pms_integration.requests(id),employee_id uuid REFERENCES pms_app.users(id),event text NOT NULL CHECK(event IN ('granted','revoked','requested','approved','executed','rooms_read','result_read')),
 admin_op uuid,input_hash text,created_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(tenant_id,property_id,admin_op),
 FOREIGN KEY(grant_id,tenant_id,property_id) REFERENCES pms_integration.grants(id,tenant_id,property_id)
);
CREATE INDEX integration_requests_store ON pms_integration.requests(tenant_id,property_id,created_at,id);
ALTER TABLE pms_integration.grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_integration.requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_integration.audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_integration.grants FORCE ROW LEVEL SECURITY;
ALTER TABLE pms_integration.requests FORCE ROW LEVEL SECURITY;
ALTER TABLE pms_integration.audit FORCE ROW LEVEL SECURITY;
CREATE POLICY grant_admin ON pms_integration.grants TO pms_web_runtime USING(pms_support.store_admin(tenant_id,property_id));
CREATE POLICY grant_token ON pms_integration.grants FOR SELECT TO pms_web_runtime USING(credential_hash=current_setting('pms.integration_digest',true));
CREATE POLICY grant_room_projection ON pms_integration.grants FOR SELECT TO CURRENT_USER USING(credential_hash=current_setting('pms.integration_digest',true));
CREATE FUNCTION pms_integration.live(g uuid,t uuid,p uuid,w boolean) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT FROM pms_integration.grants WHERE id=g AND tenant_id=t AND property_id=p AND credential_hash=current_setting('pms.integration_digest',true)
 AND revoked_at IS NULL AND expires_at>statement_timestamp() AND (NOT w OR can_assign))
$$;
CREATE POLICY request_admin_read ON pms_integration.requests FOR SELECT TO pms_web_runtime USING(pms_support.store_admin(tenant_id,property_id));
CREATE POLICY request_admin_approve ON pms_integration.requests FOR UPDATE TO pms_web_runtime
 USING(approved_by IS NULL AND pms_support.store_admin(tenant_id,property_id))
 WITH CHECK(result IS NULL AND approved_by::text=current_setting('pms.actor_id',true) AND pms_support.store_admin(tenant_id,property_id));
CREATE POLICY request_app_read ON pms_integration.requests FOR SELECT TO pms_web_runtime USING(pms_integration.live(grant_id,tenant_id,property_id,true));
CREATE POLICY request_app_submit ON pms_integration.requests FOR INSERT TO pms_web_runtime WITH CHECK(approved_by IS NULL AND result IS NULL AND pms_integration.live(grant_id,tenant_id,property_id,true));
CREATE POLICY request_app_execute ON pms_integration.requests FOR UPDATE TO pms_web_runtime
 USING(result IS NULL AND id::text=current_setting('pms.integration_execution',true) AND pms_integration.live(grant_id,tenant_id,property_id,true))
 WITH CHECK(result IS NOT NULL AND id::text=current_setting('pms.integration_execution',true) AND pms_integration.live(grant_id,tenant_id,property_id,true));
CREATE POLICY audit_admin ON pms_integration.audit TO pms_web_runtime USING(pms_support.store_admin(tenant_id,property_id));
CREATE POLICY audit_app ON pms_integration.audit FOR INSERT TO pms_web_runtime WITH CHECK(pms_integration.live(grant_id,tenant_id,property_id,false)
 AND event IN ('requested','executed','rooms_read','result_read'));
-- Definer projects fixed columns only; no raw guest, payment, order or staff fields returned.
CREATE FUNCTION pms_integration.room_access(t uuid,p uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT EXISTS (SELECT FROM pms_integration.grants WHERE tenant_id=t AND property_id=p AND credential_hash=current_setting('pms.integration_digest',true)
  AND revoked_at IS NULL AND expires_at>statement_timestamp())
$$;
DO $$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['rooms','reservations','cleaning_orders','room_faults','room_maintenance_periods','business_days'] LOOP
 EXECUTE format('CREATE POLICY s03_projection ON pms_app.%I FOR SELECT TO CURRENT_USER USING(pms_integration.room_access(tenant_id,property_id))',tab);
 END LOOP;
END $$;
CREATE FUNCTION pms_integration.room_page(t uuid,p uuid,after_id uuid)
 RETURNS TABLE(room_id uuid,room_no text,type_id uuid,state text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT r.id,r.room_no,r.room_type_id,CASE
 WHEN EXISTS(SELECT FROM pms_app.reservations v WHERE (v.tenant_id,v.property_id,v.held_room_id)=(t,p,r.id) AND v.status='checked_in') THEN 'occupied'
 WHEN EXISTS(SELECT FROM pms_app.cleaning_orders c WHERE (c.tenant_id,c.property_id,c.room_id)=(t,p,r.id) AND c.completed_at IS NULL) THEN 'dirty'
 WHEN NOT r.enabled OR r.maintenance_locked OR EXISTS(SELECT FROM pms_app.room_faults f WHERE (f.tenant_id,f.property_id,f.room_id)=(t,p,r.id) AND f.status='open' AND f.impact='blocking')
 OR EXISTS(SELECT FROM pms_app.room_maintenance_periods m JOIN pms_app.business_days d ON d.tenant_id=t AND d.property_id=p WHERE (m.tenant_id,m.property_id,m.room_id)=(t,p,r.id)
 AND m.released_at IS NULL AND m.begin_at<(d.business_day+1)::timestamp AT TIME ZONE 'Asia/Shanghai' AND m.end_at>d.business_day::timestamp AT TIME ZONE 'Asia/Shanghai') THEN 'out_of_service'
 ELSE 'available' END FROM pms_app.rooms r WHERE r.tenant_id=t AND r.property_id=p AND pms_integration.room_access(t,p) AND (after_id IS NULL OR r.id>after_id)
 ORDER BY r.id LIMIT 51
$$;
-- Accept two opaque identifiers only in the authorized store. Never return
-- reservation details to the application. Execution still performs the shared
-- inventory command's current revision, availability, and locking checks.
CREATE FUNCTION pms_integration.assignment_target(g uuid,t uuid,p uuid,order_id uuid,room_id uuid,rev int)
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT pms_integration.live(g,t,p,true) AND EXISTS(SELECT FROM pms_app.reservations b
 JOIN pms_app.rooms r ON (r.tenant_id,r.property_id,r.room_type_id)=(b.tenant_id,b.property_id,b.room_type_id)
 WHERE (b.tenant_id,b.property_id,b.id,b.revision)=(t,p,order_id,rev) AND b.status='confirmed' AND r.id=room_id)
$$;
-- Application is the executing principal, not a synthetic/currently logged-in employee.
-- The old actor_id FK stays as the human responsibility key for compatibility with
-- existing receipts/FKs, not as the identity of the caller for service-origin rows.
ALTER TABLE pms_integration.requests ADD UNIQUE(tenant_id,property_id,grant_id,id,operation_id,business_op,approved_by);
DO $$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['operations','audit_events'] LOOP
 EXECUTE format('ALTER TABLE pms_app.%I
 ADD COLUMN caller_kind text NOT NULL DEFAULT ''employee'',
 ADD COLUMN application_grant_id uuid, ADD COLUMN application_approval_id uuid,
 ADD COLUMN application_operation_id uuid, ADD COLUMN approved_by uuid,
 ADD CHECK ((caller_kind=''employee'' AND application_grant_id IS NULL AND application_approval_id IS NULL AND application_operation_id IS NULL AND approved_by IS NULL)
 OR (caller_kind=''application'' AND command=''inventory.assign'' AND approved_by IS NOT NULL AND actor_id=approved_by AND application_grant_id IS NOT NULL AND application_approval_id IS NOT NULL AND application_operation_id IS NOT NULL)),
 ADD FOREIGN KEY(tenant_id,property_id,application_grant_id,application_approval_id,application_operation_id,operation_id,approved_by)
 REFERENCES pms_integration.requests(tenant_id,property_id,grant_id,id,operation_id,business_op,approved_by)',tab);
 END LOOP;
END $$;
CREATE FUNCTION pms_integration.task(t uuid,p uuid) RETURNS SETOF pms_integration.requests
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT q.* FROM pms_integration.requests q WHERE q.id::text=nullif(current_setting('pms.integration_execution',true),'')
 AND q.tenant_id=t AND q.property_id=p AND q.approved_by IS NOT NULL
 AND pms_app.in_scope(t,p) AND pms_integration.live(q.grant_id,t,p,true)
$$;
CREATE POLICY verify_approval ON pms_integration.requests FOR SELECT TO CURRENT_USER USING
 (id::text=current_setting('pms.integration_request',true) AND pms_integration.live(grant_id,tenant_id,property_id,true));
-- Definer may take shared locks only on the exact consenting employee's live authority;
-- role/access revocation waits for this small command or wins before its authorization.
CREATE POLICY verify_user ON pms_app.users TO CURRENT_USER USING(id::text=current_setting('pms.integration_approver',true)) WITH CHECK(false);
CREATE POLICY verify_membership ON pms_app.tenant_memberships TO CURRENT_USER USING(tenant_id::text=current_setting('pms.tenant_id',true) AND user_id::text=current_setting('pms.integration_approver',true)) WITH CHECK(false);
CREATE POLICY verify_store_role ON pms_app.property_roles TO CURRENT_USER USING(pms_app.in_scope(tenant_id,property_id) AND user_id::text=current_setting('pms.integration_approver',true) AND role='admin') WITH CHECK(false);
CREATE POLICY verify_store_access ON pms_identity.property_access TO CURRENT_USER USING(pms_app.in_scope(tenant_id,property_id) AND user_id::text=current_setting('pms.integration_approver',true)) WITH CHECK(false);
CREATE FUNCTION pms_integration.begin_assignment(t uuid,p uuid,g uuid,a uuid,op uuid,external_op uuid) RETURNS uuid
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE q pms_integration.requests%ROWTYPE;
BEGIN
 IF coalesce(current_setting('pms.actor_id',true),'')<>'' OR coalesce(current_setting('pms.active_role',true),'')<>''
 OR NOT pms_app.in_scope(t,p) OR NOT pms_integration.live(g,t,p,true) THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('s03/'||g::text,0));
 PERFORM set_config('pms.integration_request',a::text,true);
 SELECT * INTO q FROM pms_integration.requests WHERE (tenant_id,property_id,grant_id,id,business_op,operation_id)=(t,p,g,a,op,external_op);
 IF q.approved_by IS NULL OR NOT pms_integration.live(g,t,p,true) THEN RETURN NULL; END IF;
 PERFORM set_config('pms.integration_approver',q.approved_by::text,true);
 PERFORM 1 FROM pms_app.users u JOIN pms_app.tenant_memberships m ON m.user_id=u.id
 JOIN pms_identity.property_access x ON x.tenant_id=m.tenant_id AND x.user_id=u.id
 JOIN pms_app.property_roles r ON (r.tenant_id,r.property_id,r.user_id)=(x.tenant_id,x.property_id,x.user_id)
 WHERE u.id=q.approved_by AND u.enabled AND m.tenant_id=t AND m.enabled AND m.authorization_version=q.membership_version AND x.property_id=p AND x.enabled AND x.version=q.property_version AND r.role='admin'
 FOR SHARE OF u,m,x,r;
 IF NOT FOUND THEN RETURN NULL; END IF;
 PERFORM set_config('pms.integration_execution',q.id::text,true);
 RETURN q.approved_by;
END $$;
-- Read the one target room and all blocking intervals for that room. Write only
-- the precise reservation selected and approved; no other service commands/routes.
CREATE POLICY s03_assign_room ON pms_app.rooms FOR SELECT TO pms_web_runtime USING(EXISTS(SELECT FROM pms_integration.task(tenant_id,property_id) q WHERE q.room_id=rooms.id));
CREATE POLICY s03_assign_maintenance ON pms_app.room_maintenance_periods FOR SELECT TO pms_web_runtime USING(EXISTS(SELECT FROM pms_integration.task(tenant_id,property_id) q WHERE q.room_id=room_maintenance_periods.room_id));
CREATE POLICY s03_assign_visibility ON pms_app.reservations FOR SELECT TO pms_web_runtime USING(EXISTS(SELECT FROM pms_integration.task(tenant_id,property_id) q WHERE q.reservation_id=reservations.id OR q.room_id=reservations.held_room_id));
CREATE POLICY s03_assign_update ON pms_app.reservations FOR UPDATE TO pms_web_runtime USING(EXISTS(SELECT FROM pms_integration.task(tenant_id,property_id) q WHERE q.reservation_id=reservations.id AND q.revision=reservations.revision AND q.result IS NULL))
 WITH CHECK(EXISTS(SELECT FROM pms_integration.task(tenant_id,property_id) q WHERE q.reservation_id=reservations.id AND q.room_id=reservations.assigned_room_id AND q.room_id=reservations.held_room_id AND q.revision+1=reservations.revision AND q.result IS NULL));
CREATE FUNCTION pms_integration.restrict_assignment() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF coalesce(current_setting('pms.integration_execution',true),'')<>'' AND (
   OLD.status<>'confirmed' OR (OLD.room_locked AND OLD.assigned_room_id IS DISTINCT FROM NEW.assigned_room_id) OR
   (to_jsonb(OLD)-ARRAY['revision','held_room_id','assigned_room_id'])<>(to_jsonb(NEW)-ARRAY['revision','held_room_id','assigned_room_id']))
 THEN RAISE insufficient_privilege; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER s03_only_assignment_fields BEFORE UPDATE ON pms_app.reservations FOR EACH ROW EXECUTE FUNCTION pms_integration.restrict_assignment();
CREATE FUNCTION pms_integration.stamp_caller() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE q pms_integration.requests%ROWTYPE;
BEGIN
 IF coalesce(current_setting('pms.integration_execution',true),'')='' THEN
   IF NEW.caller_kind<>'employee' THEN RAISE insufficient_privilege; END IF;
   RETURN NEW;
 END IF;
 SELECT * INTO q FROM pms_integration.task(NEW.tenant_id,NEW.property_id);
 IF q.id IS NULL OR NEW.command<>'inventory.assign' OR NEW.operation_id<>q.business_op OR NEW.actor_id<>q.approved_by THEN RAISE insufficient_privilege; END IF;
 IF TG_TABLE_NAME='operations' THEN
  IF NEW.input<>jsonb_build_object('id',q.reservation_id,'roomId',q.room_id,'revision',q.revision) THEN RAISE insufficient_privilege; END IF;
 END IF;
 NEW.caller_kind:='application'; NEW.approved_by:=q.approved_by; NEW.application_grant_id:=q.grant_id;
 NEW.application_approval_id:=q.id; NEW.application_operation_id:=q.operation_id;
 RETURN NEW;
END $$;
CREATE TRIGGER s03_operation_source BEFORE INSERT ON pms_app.operations FOR EACH ROW EXECUTE FUNCTION pms_integration.stamp_caller();
CREATE TRIGGER s03_audit_source BEFORE INSERT ON pms_app.audit_events FOR EACH ROW EXECUTE FUNCTION pms_integration.stamp_caller();
CREATE POLICY s03_own_operation ON pms_app.operations TO pms_web_runtime
 USING(caller_kind='application' AND EXISTS(SELECT FROM pms_integration.task(tenant_id,property_id) q WHERE q.id=operations.application_approval_id AND q.business_op=operations.operation_id))
 WITH CHECK(caller_kind='application' AND EXISTS(SELECT FROM pms_integration.task(tenant_id,property_id) q WHERE q.id=operations.application_approval_id AND q.business_op=operations.operation_id));
CREATE POLICY s03_own_audit ON pms_app.audit_events FOR INSERT TO pms_web_runtime
 WITH CHECK(caller_kind='application' AND EXISTS(SELECT FROM pms_integration.task(tenant_id,property_id) q WHERE q.id=audit_events.application_approval_id AND q.business_op=audit_events.operation_id));
CREATE POLICY s03_own_outbox ON pms_app.outbox FOR INSERT TO pms_web_runtime
 WITH CHECK(topic='inventory.changed' AND EXISTS(SELECT FROM pms_integration.task(tenant_id,property_id) q WHERE q.reservation_id=outbox.subject_id));

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pms_integration FROM PUBLIC;
GRANT USAGE ON SCHEMA pms_integration TO pms_web_runtime;
GRANT SELECT,INSERT ON pms_integration.grants,pms_integration.requests,pms_integration.audit TO pms_web_runtime;
GRANT UPDATE(revoked_at) ON pms_integration.grants TO pms_web_runtime;
GRANT UPDATE(approved_by,approved_at,membership_version,property_version,result) ON pms_integration.requests TO pms_web_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA pms_integration TO pms_web_runtime;
GRANT EXECUTE ON FUNCTION pms_integration.begin_assignment(uuid,uuid,uuid,uuid,uuid,uuid),pms_integration.task(uuid,uuid),pms_integration.assignment_target(uuid,uuid,uuid,uuid,uuid,int),pms_integration.room_page(uuid,uuid,uuid),pms_integration.live(uuid,uuid,uuid,boolean) TO pms_web_runtime;
CREATE OR REPLACE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.integration_write_version',true) IS DISTINCT FROM '0028' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF; RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.integration_write_version',true) IS DISTINCT FROM '0028' AND NOT EXISTS(
  SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=
   (NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
-- Old S02 reads still revalidate consent; only new consent/revocation must use 0028.
CREATE TRIGGER s03_support_fence BEFORE INSERT OR UPDATE ON pms_support.grants FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version();
INSERT INTO pms_meta.schema_migrations(version) VALUES('0028');
