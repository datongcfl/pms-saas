-- B08: per-property feedback and private attachment manifest.
-- Existing write gates remain authoritative; this migration bumps them to 0023.
CREATE TABLE pms_app.feedback_reports(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,id uuid NOT NULL,
 reporter_id uuid NOT NULL REFERENCES pms_app.users(id),
 description text NOT NULL CHECK(char_length(description) BETWEEN 1 AND 300),
 page_name text NOT NULL CHECK(char_length(page_name) BETWEEN 1 AND 80),
 related_ref text CHECK(related_ref IS NULL OR char_length(related_ref) BETWEEN 1 AND 100),
 last_error text CHECK(last_error IS NULL OR char_length(last_error) BETWEEN 1 AND 200),
 app_version text NOT NULL CHECK(char_length(app_version) BETWEEN 1 AND 30),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN('pending','in_progress','resolved')),
 admin_note text NOT NULL DEFAULT '' CHECK(char_length(admin_note)<=500),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,property_id,id),
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
CREATE INDEX b08_feedback_property ON pms_app.feedback_reports(tenant_id,property_id,created_at DESC,id DESC);
ALTER TABLE pms_app.feedback_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.feedback_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY b08_feedback_select ON pms_app.feedback_reports FOR SELECT TO pms_web_runtime USING(
 pms_app.employee_can_access(tenant_id,property_id,false) AND (
  reporter_id::text=current_setting('pms.actor_id',true)
  OR (current_setting('pms.active_role',true)='admin' AND EXISTS(
   SELECT 1 FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id)=(feedback_reports.tenant_id,feedback_reports.property_id)
    AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role='admin'))
 )
);
CREATE POLICY b08_feedback_insert ON pms_app.feedback_reports FOR INSERT TO pms_web_runtime WITH CHECK(
 pms_app.employee_can_access(tenant_id,property_id,false) AND reporter_id::text=current_setting('pms.actor_id',true)
);
CREATE POLICY b08_feedback_update ON pms_app.feedback_reports FOR UPDATE TO pms_web_runtime USING(
 pms_app.employee_can_access(tenant_id,property_id,false) AND current_setting('pms.active_role',true)='admin'
 AND EXISTS(SELECT 1 FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id)=(feedback_reports.tenant_id,feedback_reports.property_id)
  AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role='admin')
) WITH CHECK(
 pms_app.employee_can_access(tenant_id,property_id,false) AND current_setting('pms.active_role',true)='admin'
 AND EXISTS(SELECT 1 FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id)=(feedback_reports.tenant_id,feedback_reports.property_id)
  AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role='admin')
);
GRANT SELECT,INSERT,UPDATE ON pms_app.feedback_reports TO pms_web_runtime;

CREATE TABLE pms_app.attachments(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,id uuid NOT NULL,feedback_id uuid,
 purpose text NOT NULL CHECK(purpose IN('feedback_screenshot','report_export')),
 original_name text NOT NULL CHECK(char_length(original_name) BETWEEN 1 AND 200),
 mime_type text NOT NULL CHECK(mime_type IN('image/png','image/jpeg','image/gif','image/webp','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')),
 bytes bigint NOT NULL CHECK(bytes BETWEEN 1 AND 5242880),
 sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 object_key text NOT NULL,
 uploaded_by uuid NOT NULL REFERENCES pms_app.users(id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 deleted_at timestamptz,
 content bytea,
 PRIMARY KEY(tenant_id,property_id,id),
 UNIQUE(tenant_id,property_id,object_key),
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id),
 FOREIGN KEY(tenant_id,property_id,feedback_id) REFERENCES pms_app.feedback_reports(tenant_id,property_id,id),
 CHECK(object_key=tenant_id::text||'/'||property_id::text||'/'||id::text),
 CHECK(purpose<>'feedback_screenshot' OR mime_type IN('image/png','image/jpeg','image/gif','image/webp')),
 CHECK(purpose<>'report_export' OR (mime_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' AND feedback_id IS NULL)),
 CHECK((deleted_at IS NULL) OR content IS NULL),
 CHECK(deleted_at IS NOT NULL OR content IS NOT NULL)
);
CREATE INDEX b08_attachments_feedback ON pms_app.attachments(tenant_id,property_id,feedback_id);
ALTER TABLE pms_app.attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.attachments FORCE ROW LEVEL SECURITY;
CREATE POLICY b08_attachment_select ON pms_app.attachments FOR SELECT TO pms_web_runtime USING(
 pms_app.employee_can_access(tenant_id,property_id,false) AND (
  uploaded_by::text=current_setting('pms.actor_id',true)
  OR (feedback_id IS NOT NULL AND current_setting('pms.active_role',true)='admin' AND EXISTS(
   SELECT 1 FROM pms_app.feedback_reports f WHERE (f.tenant_id,f.property_id,f.id)=(attachments.tenant_id,attachments.property_id,attachments.feedback_id)
    AND pms_app.employee_can_access(f.tenant_id,f.property_id,false)
    AND (f.reporter_id::text=current_setting('pms.actor_id',true) OR EXISTS(
     SELECT 1 FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id)=(f.tenant_id,f.property_id)
      AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role='admin')
    )
  ))
  OR (purpose='report_export' AND current_setting('pms.active_role',true)='admin' AND EXISTS(
   SELECT 1 FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id)=(attachments.tenant_id,attachments.property_id)
    AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role='admin'))
 )
);
CREATE POLICY b08_attachment_insert ON pms_app.attachments FOR INSERT TO pms_web_runtime WITH CHECK(
 pms_app.employee_can_access(tenant_id,property_id,false) AND uploaded_by::text=current_setting('pms.actor_id',true)
 AND feedback_id IS NULL AND deleted_at IS NULL AND content IS NOT NULL
);
CREATE POLICY b08_attachment_link ON pms_app.attachments FOR UPDATE TO pms_web_runtime USING(
 pms_app.employee_can_access(tenant_id,property_id,false) AND uploaded_by::text=current_setting('pms.actor_id',true)
 AND feedback_id IS NULL AND deleted_at IS NULL
) WITH CHECK(
 pms_app.employee_can_access(tenant_id,property_id,false) AND uploaded_by::text=current_setting('pms.actor_id',true)
 AND feedback_id IS NOT NULL AND deleted_at IS NULL AND content IS NOT NULL
);
GRANT SELECT,INSERT,UPDATE ON pms_app.attachments TO pms_web_runtime;

CREATE TABLE pms_app.report_exports(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN('operating','channel')),
 params jsonb NOT NULL,
 attachment_id uuid NOT NULL,
 requested_by uuid NOT NULL REFERENCES pms_app.users(id),
 operation_id uuid NOT NULL,
 authorization_version integer NOT NULL CHECK(authorization_version>0),
 property_version integer NOT NULL CHECK(property_version>0),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,property_id,id),
 UNIQUE(tenant_id,property_id,requested_by,operation_id,kind),
 FOREIGN KEY(tenant_id,property_id,attachment_id) REFERENCES pms_app.attachments(tenant_id,property_id,id)
);
CREATE INDEX b08_exports_property ON pms_app.report_exports(tenant_id,property_id,created_at DESC,id DESC);
ALTER TABLE pms_app.report_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.report_exports FORCE ROW LEVEL SECURITY;
CREATE POLICY b08_export_select ON pms_app.report_exports FOR SELECT TO pms_web_runtime USING(
 pms_app.employee_can_access(tenant_id,property_id,false) AND (
  requested_by::text=current_setting('pms.actor_id',true)
  OR (current_setting('pms.active_role',true)='admin' AND EXISTS(
   SELECT 1 FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id)=(report_exports.tenant_id,report_exports.property_id)
    AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role='admin'))
 )
);
CREATE POLICY b08_export_insert ON pms_app.report_exports FOR INSERT TO pms_web_runtime WITH CHECK(
 pms_app.employee_can_access(tenant_id,property_id,false) AND requested_by::text=current_setting('pms.actor_id',true)
 AND current_setting('pms.active_role',true) IN('admin','manager')
);
GRANT SELECT,INSERT ON pms_app.report_exports TO pms_web_runtime;

CREATE TABLE pms_app.attachment_tickets(
 ticket_hash bytea PRIMARY KEY CHECK(octet_length(ticket_hash)=32),
 session_hash bytea NOT NULL CHECK(octet_length(session_hash)=32),
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,attachment_id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES pms_app.users(id),
 role text NOT NULL CHECK(role IN('admin','manager','frontdesk','housekeeping')),
 selection_version integer NOT NULL,authorization_version integer NOT NULL,property_version integer NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT(clock_timestamp()+interval '120 seconds'),
 used_at timestamptz,
 FOREIGN KEY(tenant_id,property_id,attachment_id) REFERENCES pms_app.attachments(tenant_id,property_id,id),
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
CREATE INDEX b08_tickets_attachment ON pms_app.attachment_tickets(tenant_id,property_id,attachment_id);
ALTER TABLE pms_app.attachment_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.attachment_tickets FORCE ROW LEVEL SECURITY;
CREATE POLICY b08_ticket_owner ON pms_app.attachment_tickets TO pms_web_runtime USING(
 pms_app.employee_can_access(tenant_id,property_id,false)
 AND actor_id::text=current_setting('pms.actor_id',true) AND role=current_setting('pms.active_role',true)
) WITH CHECK(
 pms_app.employee_can_access(tenant_id,property_id,false)
 AND actor_id::text=current_setting('pms.actor_id',true) AND role=current_setting('pms.active_role',true)
);
GRANT SELECT,INSERT,UPDATE ON pms_app.attachment_tickets TO pms_web_runtime;

CREATE TABLE pms_app.attachment_deletion_jobs(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,id uuid NOT NULL,attachment_id uuid NOT NULL,
 requested_by uuid NOT NULL REFERENCES pms_app.users(id),
 authorization_version integer NOT NULL CHECK(authorization_version>0),
 property_version integer NOT NULL CHECK(property_version>0),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN('pending','done','failed')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 last_error text,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 completed_at timestamptz,
 PRIMARY KEY(tenant_id,property_id,id),
 FOREIGN KEY(tenant_id,property_id,attachment_id) REFERENCES pms_app.attachments(tenant_id,property_id,id)
);
CREATE INDEX b08_deletion_jobs_pending ON pms_app.attachment_deletion_jobs(tenant_id,property_id,status,created_at);
CREATE UNIQUE INDEX b08_deletion_one_pending ON pms_app.attachment_deletion_jobs(tenant_id,property_id,attachment_id) WHERE status='pending';
ALTER TABLE pms_app.attachment_deletion_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.attachment_deletion_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY b08_deletion_select ON pms_app.attachment_deletion_jobs FOR SELECT TO pms_web_runtime USING(
 pms_app.employee_can_access(tenant_id,property_id,false) AND (
  requested_by::text=current_setting('pms.actor_id',true)
  OR (current_setting('pms.active_role',true)='admin' AND EXISTS(
   SELECT 1 FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id)=(attachment_deletion_jobs.tenant_id,attachment_deletion_jobs.property_id)
    AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role='admin'))
 )
);
CREATE POLICY b08_deletion_insert ON pms_app.attachment_deletion_jobs FOR INSERT TO pms_web_runtime WITH CHECK(
 pms_app.employee_can_access(tenant_id,property_id,false) AND current_setting('pms.active_role',true)='admin'
 AND requested_by::text=current_setting('pms.actor_id',true) AND status='pending'
);
GRANT SELECT,INSERT ON pms_app.attachment_deletion_jobs TO pms_web_runtime;
CREATE POLICY b08_deletion_worker ON pms_app.attachment_deletion_jobs FOR ALL TO pms_worker_runtime USING(
 pms_app.in_scope(tenant_id,property_id)
) WITH CHECK(pms_app.in_scope(tenant_id,property_id));
GRANT SELECT,UPDATE ON pms_app.attachment_deletion_jobs TO pms_worker_runtime;
CREATE POLICY b08_attachment_worker ON pms_app.attachments FOR SELECT TO pms_worker_runtime USING(pms_app.in_scope(tenant_id,property_id));
CREATE POLICY b08_attachment_worker_update ON pms_app.attachments FOR UPDATE TO pms_worker_runtime
 USING(pms_app.in_scope(tenant_id,property_id)) WITH CHECK(pms_app.in_scope(tenant_id,property_id));
GRANT SELECT,UPDATE ON pms_app.attachments TO pms_worker_runtime;

-- Worker rechecks the requester's current enabled state, admin role and the
-- exact grant versions recorded when the deletion was requested. Function-owner
-- read policies (C09) let this definer query those identity rows; values are
-- transaction-local and disappear with the worker transaction.
CREATE FUNCTION pms_app.b08_deletion_requester_valid(
 job_tenant uuid,job_property uuid,requester uuid,job_authorization integer,job_property_version integer
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.tenant_id',true) IS DISTINCT FROM job_tenant::text
   OR current_setting('pms.property_id',true) IS DISTINCT FROM job_property::text THEN RETURN false; END IF;
 PERFORM set_config('pms.actor_id',requester::text,true);
 PERFORM set_config('pms.authorization_version',job_authorization::text,true);
 PERFORM set_config('pms.property_version',job_property_version::text,true);
 RETURN pms_app.employee_can_access(job_tenant,job_property,true);
END $$;
REVOKE ALL ON FUNCTION pms_app.b08_deletion_requester_valid(uuid,uuid,uuid,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.b08_deletion_requester_valid(uuid,uuid,uuid,integer,integer) TO pms_worker_runtime;

CREATE OR REPLACE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.b08_write_version',true) IS DISTINCT FROM '0023' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF; RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.b08_write_version',true) IS DISTINCT FROM '0023' AND NOT EXISTS(
  SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=
   (NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
INSERT INTO pms_meta.schema_migrations(version) VALUES('0023');
