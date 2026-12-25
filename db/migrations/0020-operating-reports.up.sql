-- No backfill: a pre-0020 night audit did not distinguish disabled rooms,
-- overlapping periods and physical rooms already sold. Today's inventory is not
-- evidence for yesterday's denominator. Its original audit remains readable.
CREATE TABLE pms_app.report_day_facts (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, business_day date NOT NULL,
 physical_rooms integer NOT NULL CHECK (physical_rooms>=0),
 disabled_rooms integer NOT NULL CHECK (disabled_rooms BETWEEN 0 AND physical_rooms),
 maintenance_rooms integer NOT NULL CHECK (maintenance_rooms BETWEEN 0 AND physical_rooms),
 sellable_rooms integer NOT NULL CHECK (sellable_rooms BETWEEN 0 AND physical_rooms),
 sold_room_nights integer NOT NULL CHECK (sold_room_nights BETWEEN 0 AND sellable_rooms),
 zero_room_nights integer NOT NULL CHECK (zero_room_nights BETWEEN 0 AND physical_rooms),
 room_revenue_cents bigint NOT NULL CHECK (room_revenue_cents BETWEEN 0 AND 9007199254740991),
 hourly_revenue_cents bigint NOT NULL CHECK (hourly_revenue_cents BETWEEN 0 AND 9007199254740991),
 hourly_postings_count integer NOT NULL CHECK (hourly_postings_count>=0),
 PRIMARY KEY(tenant_id,property_id,business_day),
 FOREIGN KEY(tenant_id,property_id,business_day) REFERENCES pms_app.day_audits,
 CHECK (sold_room_nights+zero_room_nights<=physical_rooms)
);
CREATE FUNCTION pms_app.b06_report_reader(t uuid,p uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT pms_app.employee_can_access(t,p,false)
 AND current_setting('pms.active_role',true) IN ('admin','manager')
 AND EXISTS(SELECT 1 FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id)=(t,p)
 AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role=current_setting('pms.active_role',true))
$$;
REVOKE ALL ON FUNCTION pms_app.b06_report_reader(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.b06_report_reader(uuid,uuid) TO pms_web_runtime;
ALTER TABLE pms_app.report_day_facts ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.report_day_facts FORCE ROW LEVEL SECURITY;
CREATE POLICY b06_report_read ON pms_app.report_day_facts FOR SELECT TO pms_web_runtime
 USING (pms_app.b06_report_reader(tenant_id,property_id));
GRANT SELECT ON pms_app.report_day_facts TO pms_web_runtime;

-- Only the night-audit trigger writes facts; the application cannot insert,
-- change or delete them. Scope is still enforced for the function owner.
CREATE POLICY b06_snapshot_writer ON pms_app.report_day_facts FOR INSERT TO CURRENT_USER
 WITH CHECK (pms_app.in_scope(tenant_id,property_id));
CREATE POLICY b06_snapshot_read ON pms_app.nightly_postings FOR SELECT TO CURRENT_USER
 USING (pms_app.in_scope(tenant_id,property_id));
-- C09 owner SELECT policies already cover rooms and room_maintenance_periods;
-- B03 already covers open blocking faults. No unrestricted table access.
CREATE INDEX b06_postings_by_day ON pms_app.nightly_postings(tenant_id,property_id,stay_date,room_id) INCLUDE(cents);
CREATE FUNCTION pms_app.b06_freeze_audit() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT pms_app.in_scope(NEW.tenant_id,NEW.property_id) THEN
   RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='REPORT_SCOPE_REQUIRED';
 END IF;
 WITH posted AS (
   SELECT room_id, sum(cents) cents FROM pms_app.nightly_postings
   WHERE (tenant_id,property_id,stay_date)=(NEW.tenant_id,NEW.property_id,NEW.business_day)
   GROUP BY room_id
 ), inventory AS (
   SELECT r.id,r.enabled,p.cents,
    r.maintenance_locked OR EXISTS(
      SELECT 1 FROM pms_app.room_maintenance_periods m
      WHERE (m.tenant_id,m.property_id,m.room_id)=(r.tenant_id,r.property_id,r.id)
       AND m.released_at IS NULL
       AND m.begin_at < ((NEW.business_day+1)::timestamp AT TIME ZONE 'Asia/Shanghai')
       AND m.end_at > (NEW.business_day::timestamp AT TIME ZONE 'Asia/Shanghai'))
     OR EXISTS(SELECT 1 FROM pms_app.room_faults f WHERE
      (f.tenant_id,f.property_id,f.room_id)=(r.tenant_id,r.property_id,r.id)
      AND f.status='open' AND f.impact='blocking') AS maintenance
   FROM pms_app.rooms r LEFT JOIN posted p ON p.room_id=r.id
   WHERE (r.tenant_id,r.property_id)=(NEW.tenant_id,NEW.property_id)
 )
 INSERT INTO pms_app.report_day_facts
  (tenant_id,property_id,business_day,physical_rooms,disabled_rooms,maintenance_rooms,sellable_rooms,
   sold_room_nights,zero_room_nights,room_revenue_cents,hourly_revenue_cents,hourly_postings_count)
 SELECT NEW.tenant_id,NEW.property_id,NEW.business_day,count(*),count(*) FILTER(WHERE NOT enabled),
   count(*) FILTER(WHERE maintenance),count(*) FILTER(WHERE (enabled AND NOT maintenance) OR cents>0),
   count(*) FILTER(WHERE cents>0),count(*) FILTER(WHERE cents=0),COALESCE(sum(cents),0),
   (NEW.accounting_snapshot->>'hourlyPostedCents')::bigint,(NEW.accounting_snapshot->>'hourlyPostedCount')::int
 FROM inventory;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pms_app.b06_freeze_audit() FROM PUBLIC;
CREATE TRIGGER b06_freeze_audit AFTER INSERT ON pms_app.day_audits
 FOR EACH ROW EXECUTE FUNCTION pms_app.b06_freeze_audit();

-- Property-scoped reconciliation, deliberately not a folio/cash transaction.
-- Unknown expected or actual is represented by NO corresponding row; an
-- explicit zero amount is a real observation. A platform-only row can be
-- recorded without inventing a PMS reservation.
CREATE TABLE pms_app.channel_expectations (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, reservation_id uuid NOT NULL,
 sale_cents bigint NOT NULL CHECK(sale_cents BETWEEN 0 AND 9007199254740991),
 commission_cents bigint NOT NULL CHECK(commission_cents BETWEEN 0 AND 9007199254740991),
 subsidy_cents bigint NOT NULL CHECK(subsidy_cents BETWEEN 0 AND 9007199254740991),
 expected_settlement_cents bigint NOT NULL CHECK(expected_settlement_cents BETWEEN 0 AND 9007199254740991),
 expected_day date NOT NULL, actor_id uuid NOT NULL, command text NOT NULL DEFAULT 'report.channel_expected'
 CHECK(command='report.channel_expected'), operation_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,property_id,reservation_id),
 FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations,
 FOREIGN KEY(tenant_id,property_id,actor_id,command,operation_id) REFERENCES pms_app.operations,
 UNIQUE(tenant_id,property_id,actor_id,command,operation_id),
 CHECK(expected_settlement_cents = sale_cents::numeric-commission_cents+subsidy_cents)
);
CREATE TABLE pms_app.channel_statement_lines (
 tenant_id uuid NOT NULL, property_id uuid NOT NULL, id uuid NOT NULL,
 channel text COLLATE "C" NOT NULL CHECK(channel ~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'),
 actual_ref text COLLATE "C" NOT NULL CHECK(length(actual_ref) BETWEEN 1 AND 128 AND btrim(actual_ref)<>'' AND actual_ref !~ '[[:cntrl:]]'),
 channel_order_no text COLLATE "C" NOT NULL CHECK(length(channel_order_no) BETWEEN 1 AND 128 AND btrim(channel_order_no)<>'' AND channel_order_no !~ '[[:cntrl:]]'),
 actual_cents bigint NOT NULL CHECK(actual_cents BETWEEN 0 AND 9007199254740991),
 departure_day date NOT NULL,settled_day date NOT NULL,
 actor_id uuid NOT NULL,command text NOT NULL DEFAULT 'report.channel_actual' CHECK(command='report.channel_actual'),operation_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,property_id,channel,actual_ref),
 UNIQUE(tenant_id,property_id,id),
 UNIQUE(tenant_id,property_id,actor_id,command,operation_id),
 FOREIGN KEY(tenant_id,property_id,actor_id,command,operation_id) REFERENCES pms_app.operations
);
CREATE INDEX b06_statement_order ON pms_app.channel_statement_lines(tenant_id,property_id,channel,channel_order_no,actual_ref);
CREATE INDEX b06_statement_departure ON pms_app.channel_statement_lines(tenant_id,property_id,departure_day,channel,channel_order_no);
DO $$ DECLARE tbl text; BEGIN
 FOREACH tbl IN ARRAY ARRAY['channel_expectations','channel_statement_lines'] LOOP
  EXECUTE format('ALTER TABLE pms_app.%I ENABLE ROW LEVEL SECURITY',tbl);
  EXECUTE format('ALTER TABLE pms_app.%I FORCE ROW LEVEL SECURITY',tbl);
  EXECUTE format('CREATE POLICY b06_read ON pms_app.%I FOR SELECT TO pms_web_runtime USING(pms_app.b06_report_reader(tenant_id,property_id))',tbl);
  EXECUTE format('CREATE POLICY b06_insert ON pms_app.%I FOR INSERT TO pms_web_runtime WITH CHECK(pms_app.b06_report_reader(tenant_id,property_id) AND actor_id::text=current_setting(''pms.actor_id'',true))',tbl);
  EXECUTE format('GRANT SELECT,INSERT ON pms_app.%I TO pms_web_runtime',tbl);
  EXECUTE format('CREATE TRIGGER b06_write_fence BEFORE INSERT ON pms_app.%I FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version()',tbl);
 END LOOP;
END $$;

-- Retain established 0017+ statement fence + operation claim triggers; change
-- only the required writer. Old, identical committed receipts remain readable.
CREATE OR REPLACE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.b06_write_version',true) IS DISTINCT FROM '0020' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF; RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.b06_write_version',true) IS DISTINCT FROM '0020' AND NOT EXISTS(
  SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=
   (NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
INSERT INTO pms_meta.schema_migrations(version) VALUES('0020');
