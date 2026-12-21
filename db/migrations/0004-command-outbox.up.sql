CREATE TABLE pms_app.operations (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES pms_app.users(id), command text NOT NULL, operation_id uuid NOT NULL, input jsonb NOT NULL, result jsonb, PRIMARY KEY(tenant_id,property_id,actor_id,command,operation_id),
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
ALTER TABLE pms_app.operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.operations FORCE ROW LEVEL SECURITY;
CREATE TABLE pms_app.audit_events (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL,
 id uuid NOT NULL, actor_id uuid NOT NULL REFERENCES pms_app.users(id), command text NOT NULL, operation_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,property_id,id), UNIQUE(tenant_id,property_id,actor_id,command,operation_id), FOREIGN KEY(tenant_id,property_id,actor_id,command,operation_id) REFERENCES pms_app.operations,
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
ALTER TABLE pms_app.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.audit_events FORCE ROW LEVEL SECURITY;
CREATE TABLE pms_app.outbox (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL,
 id uuid NOT NULL, topic text NOT NULL, subject_id uuid NOT NULL, audit_id uuid NOT NULL, available_at timestamptz NOT NULL DEFAULT clock_timestamp(), attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5), status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','done','failed')), last_error text CHECK(last_error IN ('HANDLER_FAILED','HANDLER_UNAVAILABLE')), PRIMARY KEY(tenant_id,property_id,id), FOREIGN KEY(tenant_id,property_id,audit_id) REFERENCES pms_app.audit_events,
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
ALTER TABLE pms_app.outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.outbox FORCE ROW LEVEL SECURITY;
CREATE TABLE pms_app.job_receipts (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL,
 event_id uuid NOT NULL, completed_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,property_id,event_id), FOREIGN KEY(tenant_id,property_id,event_id) REFERENCES pms_app.outbox,
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
ALTER TABLE pms_app.job_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.job_receipts FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON pms_app.operations TO pms_web_runtime;
GRANT UPDATE (result) ON pms_app.operations TO pms_web_runtime;
GRANT INSERT ON pms_app.audit_events, pms_app.outbox TO pms_web_runtime;
CREATE POLICY employee_own ON pms_app.operations TO pms_web_runtime USING (pms_app.employee_can_access(tenant_id,property_id,false) AND actor_id::text = current_setting('pms.actor_id', true)) WITH CHECK (pms_app.employee_can_access(tenant_id,property_id,false) AND actor_id::text = current_setting('pms.actor_id', true));
CREATE POLICY employee_insert ON pms_app.audit_events FOR INSERT TO pms_web_runtime WITH CHECK (pms_app.employee_can_access(tenant_id,property_id,false) AND actor_id::text = current_setting('pms.actor_id', true));
CREATE POLICY employee_insert ON pms_app.outbox FOR INSERT TO pms_web_runtime WITH CHECK (pms_app.employee_can_access(tenant_id,property_id,false));
GRANT SELECT ON pms_app.outbox, pms_app.job_receipts TO pms_worker_runtime;
GRANT UPDATE (status, attempts, last_error, available_at) ON pms_app.outbox TO pms_worker_runtime;
GRANT INSERT ON pms_app.job_receipts TO pms_worker_runtime;
CREATE POLICY worker_current_property ON pms_app.outbox TO pms_worker_runtime USING (pms_app.in_scope(tenant_id,property_id)) WITH CHECK (pms_app.in_scope(tenant_id,property_id));
CREATE POLICY worker_current_property ON pms_app.job_receipts TO pms_worker_runtime USING (pms_app.in_scope(tenant_id,property_id)) WITH CHECK (pms_app.in_scope(tenant_id,property_id));
CREATE INDEX outbox_pending ON pms_app.outbox(tenant_id, property_id, available_at, id) WHERE status='pending';
CREATE TABLE pms_app.job_failures (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, event_id uuid NOT NULL,
 attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 5),
 reason text NOT NULL CHECK(reason IN ('HANDLER_FAILED','HANDLER_UNAVAILABLE')),
 attempted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,property_id,event_id,attempt),
 FOREIGN KEY(tenant_id,property_id,event_id) REFERENCES pms_app.outbox
);
ALTER TABLE pms_app.job_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.job_failures FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON pms_app.job_failures TO pms_worker_runtime;
CREATE POLICY worker_current_property ON pms_app.job_failures TO pms_worker_runtime
 USING (pms_app.in_scope(tenant_id,property_id)) WITH CHECK (pms_app.in_scope(tenant_id,property_id));
INSERT INTO pms_meta.schema_migrations(version) VALUES ('0004');

