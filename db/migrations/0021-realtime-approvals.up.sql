ALTER TABLE pms_identity.sessions ADD COLUMN binding_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;
CREATE TABLE pms_app.approvals (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('night-audit','price-adjust')),
 requester_id uuid NOT NULL REFERENCES pms_app.users(id), requester_role text NOT NULL CHECK(requester_role IN ('frontdesk','manager','admin')),
 membership_version integer NOT NULL CHECK(membership_version>0), grant_version integer NOT NULL CHECK(grant_version>0),
 session_id uuid NOT NULL, selection_version integer NOT NULL CHECK(selection_version>0), request_operation uuid NOT NULL,
 request_command text GENERATED ALWAYS AS ('approval.request'::text) STORED,
 business_day date NOT NULL, preview_version text NOT NULL CHECK(preview_version ~ '^[0-9a-f]{64}$'),
 snapshot_before bigint, snapshot_after bigint, snapshot_count integer, snapshot_posted bigint,
 reservation_id uuid, delta_cents bigint, confirm_equal boolean NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 reviewer_id uuid REFERENCES pms_app.users(id),reviewer_role text CHECK(reviewer_role IN ('admin','manager')),review_operation uuid,
 review_command text GENERATED ALWAYS AS (CASE status WHEN 'approved' THEN 'approval.approve' WHEN 'rejected' THEN 'approval.reject' END) STORED,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), decided_at timestamptz,
 PRIMARY KEY(tenant_id,property_id,id),
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id),
 FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations,
 FOREIGN KEY(tenant_id,property_id,requester_id,request_command,request_operation) REFERENCES pms_app.operations DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(tenant_id,property_id,reviewer_id,review_command,review_operation) REFERENCES pms_app.operations DEFERRABLE INITIALLY DEFERRED,
 CHECK((kind='night-audit' AND requester_role IN ('admin','manager') AND reservation_id IS NULL AND delta_cents IS NULL AND NOT confirm_equal)
 OR (kind='price-adjust' AND reservation_id IS NOT NULL AND delta_cents IS NOT NULL AND delta_cents<>0 AND delta_cents BETWEEN -9007199254740991 AND 9007199254740991)),
 CHECK((status='pending' AND num_nonnulls(reviewer_id,reviewer_role,review_operation,decided_at)=0) OR
 (status<>'pending' AND num_nonnulls(reviewer_id,reviewer_role,review_operation,decided_at)=4 AND reviewer_id<>requester_id))
);
CREATE INDEX b07_approval_list ON pms_app.approvals(tenant_id,property_id,((status='pending')) DESC,created_at DESC,id DESC);
ALTER TABLE pms_app.approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY b07_approval_read ON pms_app.approvals FOR SELECT TO pms_web_runtime USING (
 pms_app.employee_can_access(tenant_id,property_id,false) AND EXISTS(SELECT FROM pms_app.property_roles r
 WHERE r.tenant_id=approvals.tenant_id AND r.property_id=approvals.property_id AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role=current_setting('pms.active_role',true)
 AND (r.role IN ('admin','manager') OR (r.role='frontdesk' AND requester_role='frontdesk' AND requester_id=r.user_id))));
CREATE POLICY b07_approval_create ON pms_app.approvals FOR INSERT TO pms_web_runtime WITH CHECK (
 pms_app.employee_can_access(tenant_id,property_id,false) AND status='pending' AND requester_id::text=current_setting('pms.actor_id',true)
 AND requester_role=current_setting('pms.active_role',true) AND EXISTS(SELECT FROM pms_app.property_roles r WHERE r.tenant_id=approvals.tenant_id AND r.property_id=approvals.property_id AND r.user_id=requester_id AND r.role=requester_role));
CREATE POLICY b07_approval_decide ON pms_app.approvals FOR UPDATE TO pms_web_runtime USING (
 pms_app.b06_report_reader(tenant_id,property_id) AND status='pending' AND requester_id::text<>current_setting('pms.actor_id',true))
 WITH CHECK (pms_app.b06_report_reader(tenant_id,property_id) AND status<>'pending' AND reviewer_id::text=current_setting('pms.actor_id',true) AND reviewer_role=current_setting('pms.active_role',true));
GRANT SELECT,INSERT ON pms_app.approvals TO pms_web_runtime;
GRANT UPDATE(status,reviewer_id,reviewer_role,review_operation,decided_at) ON pms_app.approvals TO pms_web_runtime;

CREATE TRIGGER b07_approval_write BEFORE INSERT OR UPDATE OR DELETE ON pms_app.approvals
 FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version();

-- An INSERT into the transactional outbox advances exactly one store's clock.
-- A nextval()/time/UUID cursor alone cannot order concurrent commits.
CREATE TABLE pms_app.b07_event_heads(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,seq bigint NOT NULL CHECK(seq>0),
 PRIMARY KEY(tenant_id,property_id),FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
CREATE TABLE pms_app.b07_events(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,seq bigint NOT NULL CHECK(seq>0),
 event_id uuid NOT NULL,audience text NOT NULL CHECK(audience IN ('room','desk','approval')),approval_id uuid,
 CHECK((audience='approval')=(approval_id IS NOT NULL)),
 PRIMARY KEY(tenant_id,property_id,seq),
 UNIQUE(tenant_id,property_id,event_id),
 FOREIGN KEY(tenant_id,property_id,event_id) REFERENCES pms_app.outbox,
 FOREIGN KEY(tenant_id,property_id,approval_id) REFERENCES pms_app.approvals
);
ALTER TABLE pms_app.b07_event_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.b07_event_heads FORCE ROW LEVEL SECURITY;
ALTER TABLE pms_app.b07_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.b07_events FORCE ROW LEVEL SECURITY;
CREATE POLICY b07_stream_counter ON pms_app.b07_event_heads TO CURRENT_USER
 USING(pms_app.in_scope(tenant_id,property_id)) WITH CHECK(pms_app.in_scope(tenant_id,property_id));
CREATE POLICY b07_derive_event ON pms_app.b07_events FOR INSERT TO CURRENT_USER WITH CHECK(pms_app.in_scope(tenant_id,property_id));
CREATE POLICY b07_read_event ON pms_app.b07_events FOR SELECT TO pms_web_runtime USING(
 pms_app.employee_can_access(tenant_id,property_id,false) AND EXISTS(
 SELECT FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id)=(b07_events.tenant_id,b07_events.property_id)
 AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role=current_setting('pms.active_role',true)
 AND (audience='room' OR (audience='desk' AND r.role<>'housekeeping') OR
 (audience='approval' AND EXISTS(SELECT FROM pms_app.approvals a WHERE
 (a.tenant_id,a.property_id,a.id)=(b07_events.tenant_id,b07_events.property_id,b07_events.approval_id)))))
);
GRANT SELECT ON pms_app.b07_events TO pms_web_runtime;
CREATE FUNCTION pms_app.b07_publish_event() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE n bigint; channel text;
BEGIN
 IF NOT pms_app.in_scope(NEW.tenant_id,NEW.property_id) THEN RAISE insufficient_privilege; END IF;
 INSERT INTO pms_app.b07_event_heads(tenant_id,property_id,seq) VALUES(NEW.tenant_id,NEW.property_id,1)
 ON CONFLICT(tenant_id,property_id) DO UPDATE SET seq=pms_app.b07_event_heads.seq+1 RETURNING seq INTO n;
 channel:=CASE WHEN NEW.topic IN('approval.requested','approval.approved','approval.rejected') THEN 'approval'
 WHEN NEW.topic IN ('catalog.changed','inventory.changed','cleaning.confirmed','cleaning.assignment_changed',
  'cleaning.permission_changed','room.fault_reported','room.fault_resolved','room.maintenance_released',
  'business_day.closed','business_day.initialized','stay.checked_out','linked.checked_out') THEN 'room'
 ELSE 'desk' END;
 INSERT INTO pms_app.b07_events(tenant_id,property_id,seq,event_id,audience,approval_id)
 VALUES(NEW.tenant_id,NEW.property_id,n,NEW.id,channel,CASE WHEN channel='approval' THEN NEW.subject_id END);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pms_app.b07_publish_event() FROM PUBLIC;
CREATE TRIGGER b07_after_outbox_insert AFTER INSERT ON pms_app.outbox
 FOR EACH ROW EXECUTE FUNCTION pms_app.b07_publish_event();

-- The one-time handle is not sufficient to read a stream: redemption requires
-- the same live session, selection, role and authorization versions as issuance.
CREATE TABLE pms_app.b07_tickets(
 ticket_hash bytea PRIMARY KEY CHECK(octet_length(ticket_hash)=32),session_hash bytea NOT NULL CHECK(octet_length(session_hash)=32),
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,actor_id uuid NOT NULL REFERENCES pms_app.users,
 role text NOT NULL CHECK(role IN('admin','manager','frontdesk','housekeeping')),
 selection_version integer NOT NULL,authorization_version integer NOT NULL,property_version integer NOT NULL,
 after_seq bigint NOT NULL CHECK(after_seq>=0),expires_at timestamptz NOT NULL DEFAULT(clock_timestamp()+interval '30 seconds'),
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id)
);
CREATE INDEX b07_tickets_expiry ON pms_app.b07_tickets(expires_at);
ALTER TABLE pms_app.b07_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.b07_tickets FORCE ROW LEVEL SECURITY;
CREATE POLICY b07_ticket_owner ON pms_app.b07_tickets TO pms_web_runtime USING(
 pms_app.employee_can_access(tenant_id,property_id,false) AND actor_id::text=current_setting('pms.actor_id',true)
 AND role=current_setting('pms.active_role',true)) WITH CHECK(
 pms_app.employee_can_access(tenant_id,property_id,false) AND actor_id::text=current_setting('pms.actor_id',true)
 AND role=current_setting('pms.active_role',true));
GRANT SELECT,INSERT,DELETE ON pms_app.b07_tickets TO pms_web_runtime;
-- Bounded global cleanup also covers abandoned sessions and closed stores.
CREATE POLICY b07_expired_tickets ON pms_app.b07_tickets TO CURRENT_USER USING(expires_at<=statement_timestamp());
CREATE FUNCTION pms_app.b07_prune_tickets() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 DELETE FROM pms_app.b07_tickets WHERE ticket_hash IN
 (SELECT ticket_hash FROM pms_app.b07_tickets WHERE expires_at<=statement_timestamp() ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pms_app.b07_prune_tickets() FROM PUBLIC;
CREATE TRIGGER b07_ticket_gc AFTER INSERT ON pms_app.b07_tickets FOR EACH STATEMENT EXECUTE FUNCTION pms_app.b07_prune_tickets();
CREATE OR REPLACE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.b07_write_version',true) IS DISTINCT FROM '0021' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF; RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.b07_write_version',true) IS DISTINCT FROM '0021' AND NOT EXISTS(
  SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=
   (NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
INSERT INTO pms_meta.schema_migrations(version) VALUES('0021');
