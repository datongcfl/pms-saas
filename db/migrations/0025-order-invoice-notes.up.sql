-- Manual order records only. No default rows or status backfill for old orders.
CREATE TABLE pms_app.invoice_correction_grants (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, user_id uuid NOT NULL, enabled boolean NOT NULL,
 access_version int NOT NULL CHECK(access_version>0),
 PRIMARY KEY(tenant_id,property_id,user_id),
 FOREIGN KEY(tenant_id,property_id) REFERENCES pms_app.properties(tenant_id,id),
 FOREIGN KEY(tenant_id,user_id) REFERENCES pms_app.tenant_memberships(tenant_id,user_id)
);
ALTER TABLE pms_app.invoice_correction_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.invoice_correction_grants FORCE ROW LEVEL SECURITY;
CREATE FUNCTION pms_app.invoice_role(t uuid,p uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT pms_app.employee_can_access(t,p,false) AND EXISTS(
 SELECT FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id)=(t,p)
 AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role=current_setting('pms.active_role',true)
 AND r.role IN ('admin','frontdesk','manager'))
$$;
REVOKE ALL ON FUNCTION pms_app.invoice_role(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.invoice_role(uuid,uuid) TO pms_web_runtime;
CREATE POLICY invoice_grant_read ON pms_app.invoice_correction_grants FOR SELECT TO pms_web_runtime
 USING(pms_app.invoice_role(tenant_id,property_id) AND
 (user_id::text=current_setting('pms.actor_id',true) OR current_setting('pms.active_role',true)='admin'));
CREATE POLICY invoice_grant_insert ON pms_app.invoice_correction_grants FOR INSERT TO pms_web_runtime
 WITH CHECK(pms_app.invoice_role(tenant_id,property_id) AND current_setting('pms.active_role',true)='admin');
CREATE POLICY invoice_grant_update ON pms_app.invoice_correction_grants FOR UPDATE TO pms_web_runtime
 USING(pms_app.invoice_role(tenant_id,property_id) AND current_setting('pms.active_role',true)='admin')
 WITH CHECK(pms_app.invoice_role(tenant_id,property_id) AND current_setting('pms.active_role',true)='admin');
GRANT SELECT,INSERT ON pms_app.invoice_correction_grants TO pms_web_runtime;
GRANT UPDATE(enabled,access_version) ON pms_app.invoice_correction_grants TO pms_web_runtime;
CREATE FUNCTION pms_app.can_correct_invoice(t uuid,p uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT pms_app.invoice_role(t,p) AND (current_setting('pms.active_role',true)='admin' OR EXISTS(
 SELECT FROM pms_app.invoice_correction_grants g WHERE (g.tenant_id,g.property_id)=(t,p)
 AND g.user_id::text=current_setting('pms.actor_id',true) AND g.enabled
 AND g.access_version::text=current_setting('pms.property_version',true)))
$$;
REVOKE ALL ON FUNCTION pms_app.can_correct_invoice(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.can_correct_invoice(uuid,uuid) TO pms_web_runtime;
CREATE TABLE pms_app.order_invoice_notes (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, reservation_id uuid NOT NULL,
 revision integer NOT NULL CHECK(revision > 0), status text NOT NULL CHECK(status IN ('not_issued','issued')),
 title text NOT NULL CHECK(char_length(title)<=150), tax_number text NOT NULL CHECK(char_length(tax_number)<=64),
 note text NOT NULL CHECK(char_length(note)<=300), actor_id uuid NOT NULL REFERENCES pms_app.users(id),
 action text NOT NULL CHECK(action IN ('record','correct')), correction_reason text, operation_id uuid NOT NULL,
 command text GENERATED ALWAYS AS (CASE WHEN action='correct' THEN 'invoice.correct' ELSE 'invoice.record' END) STORED,
 CHECK ((action='record' AND correction_reason IS NULL) OR (action='correct' AND status='not_issued' AND correction_reason IS NOT NULL AND char_length(btrim(correction_reason)) BETWEEN 1 AND 300)),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,property_id,reservation_id,revision),
 FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations(tenant_id,property_id,id),
 FOREIGN KEY(tenant_id,property_id,actor_id,command,operation_id) REFERENCES pms_app.operations,
 UNIQUE(tenant_id,property_id,actor_id,command,operation_id)
);
ALTER TABLE pms_app.order_invoice_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.order_invoice_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY invoice_role_scope ON pms_app.order_invoice_notes AS RESTRICTIVE TO pms_web_runtime
 USING (pms_app.invoice_role(tenant_id,property_id));
CREATE POLICY invoice_read ON pms_app.order_invoice_notes FOR SELECT TO pms_web_runtime USING (true);
CREATE POLICY invoice_append ON pms_app.order_invoice_notes FOR INSERT TO pms_web_runtime WITH CHECK(actor_id::text=current_setting('pms.actor_id',true) AND (action='record' OR pms_app.can_correct_invoice(tenant_id,property_id)));
GRANT SELECT,INSERT ON pms_app.order_invoice_notes TO pms_web_runtime;
CREATE OR REPLACE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.invoice_write_version',true) IS DISTINCT FROM '0025' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF; RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.invoice_write_version',true) IS DISTINCT FROM '0025' AND NOT EXISTS(
  SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=
   (NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER invoice_note_version BEFORE INSERT ON pms_app.order_invoice_notes FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version();
CREATE TRIGGER invoice_grant_version BEFORE INSERT OR UPDATE ON pms_app.invoice_correction_grants FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version();
INSERT INTO pms_meta.schema_migrations(version) VALUES('0025');
