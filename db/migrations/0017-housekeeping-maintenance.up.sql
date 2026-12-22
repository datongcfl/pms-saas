-- B03 additive migration. Existing stays, amounts, irreversible receipts and the
-- partial unique index c08_room_dirty_once are untouched. All DDL/backfill is
-- inside db/migrate.ts's single transaction and migration advisory lock.

-- First checkout prior to 0017 could reuse its reservation's UUID as a task ID.
-- Rotate only those pending IDs, never previously completed tasks/receipts or
-- independent IDs returned by B02 move. A stale, not-yet-submitted old task
-- must be refreshed, not interpreted as a reservation command.
SELECT set_config('pms.b01_write_version','0015',true), set_config('pms.b02_write_version','0016',true);
ALTER TABLE pms_app.cleaning_orders ADD COLUMN assigned_to uuid,
 ADD FOREIGN KEY (tenant_id,property_id,assigned_to) REFERENCES pms_identity.property_access(tenant_id,property_id,user_id);
CREATE POLICY b03_backfill ON pms_app.cleaning_orders TO CURRENT_USER USING(true) WITH CHECK(true);
UPDATE pms_app.cleaning_orders SET id=gen_random_uuid() WHERE completed_at IS NULL AND id=reservation_id;
DROP POLICY b03_backfill ON pms_app.cleaning_orders;
ALTER TABLE pms_app.cleaning_orders ADD CONSTRAINT b03_opaque_pending_task CHECK(completed_at IS NOT NULL OR id<>reservation_id);
CREATE OR REPLACE FUNCTION pms_app.b02_cleaning_identity() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.id IS NULL THEN NEW.id:=gen_random_uuid(); END IF;
 RETURN NEW;
END $$;

-- Scoped manager privilege is narrow: it is NOT the admin-wide catalogue grant.
CREATE FUNCTION pms_app.b03_maintenance_manager(t uuid,p uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT pms_app.employee_can_access(t,p,false) AND EXISTS(
  SELECT FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id)=(t,p)
    AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role IN('admin','manager'))
$$;
REVOKE ALL ON FUNCTION pms_app.b03_maintenance_manager(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.b03_maintenance_manager(uuid,uuid) TO pms_web_runtime;

-- Preserve the C08 admin rule; manager, frontdesk and housekeeping all need a
-- real enabled cleaning grant at the current property-access version.
CREATE OR REPLACE FUNCTION pms_app.can_confirm_clean(t uuid,p uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT pms_app.employee_can_access(t,p,false) AND (
  pms_app.employee_can_access(t,p,true) OR (
   EXISTS(SELECT FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id)=(t,p)
    AND r.user_id::text=current_setting('pms.actor_id',true) AND r.role IN ('manager','frontdesk','housekeeping'))
   AND EXISTS(SELECT FROM pms_app.cleaning_confirm_grants g WHERE (g.tenant_id,g.property_id)=(t,p)
    AND g.user_id::text=current_setting('pms.actor_id',true) AND g.enabled
    AND g.access_version::text=current_setting('pms.property_version',true))));
$$;

-- Row selection for management and confirmation are independent. Assigning a
-- task is not a grant to confirm cleaning; finishing cleaning cannot reassign it.
DROP POLICY c08_clean_confirm_read ON pms_app.cleaning_orders;
CREATE POLICY b03_clean_confirm_read ON pms_app.cleaning_orders FOR SELECT TO pms_web_runtime
 USING (pms_app.can_confirm_clean(tenant_id,property_id) AND
   (assigned_to IS NULL OR assigned_to::text=current_setting('pms.actor_id',true)));
DROP POLICY c08_clean_confirm_write ON pms_app.cleaning_orders;
CREATE POLICY b03_clean_task_update ON pms_app.cleaning_orders FOR UPDATE TO pms_web_runtime
 USING(completed_at IS NULL AND (pms_app.inventory_staff(tenant_id,property_id,false)
   OR (pms_app.can_confirm_clean(tenant_id,property_id) AND
       (assigned_to IS NULL OR assigned_to::text=current_setting('pms.actor_id',true)))))
 WITH CHECK(pms_app.employee_can_access(tenant_id,property_id,false));
GRANT UPDATE(assigned_to) ON pms_app.cleaning_orders TO pms_web_runtime;
CREATE FUNCTION pms_app.b03_guard_clean_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF OLD.completed_at IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='CLEAN_TASK_NOT_PENDING'; END IF;
 IF NEW.completed_at IS NULL THEN
  IF NOT pms_app.inventory_staff(OLD.tenant_id,OLD.property_id,false) THEN
   RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='STORE_ROLE_REQUIRED';
  END IF;
 ELSE
  IF NOT pms_app.can_confirm_clean(OLD.tenant_id,OLD.property_id)
    OR NEW.completed_by::text IS DISTINCT FROM current_setting('pms.actor_id',true)
    OR NEW.assigned_to IS DISTINCT FROM OLD.assigned_to
    OR (OLD.assigned_to IS NOT NULL AND OLD.assigned_to::text<>current_setting('pms.actor_id',true)
        AND NOT pms_app.inventory_staff(OLD.tenant_id,OLD.property_id,false)) THEN
   RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='CLEAN_CONFIRM_PERMISSION_REQUIRED';
  END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pms_app.b03_guard_clean_transition() FROM PUBLIC;
CREATE TRIGGER b03_guard_clean_transition BEFORE UPDATE OF assigned_to,completed_at,completed_by
 ON pms_app.cleaning_orders FOR EACH ROW EXECUTE FUNCTION pms_app.b03_guard_clean_transition();

-- No reservation IDs or booking rows returned to a housekeeping principal.
-- Caller holds the room-type inventory lock before this authoritative recheck.
CREATE FUNCTION pms_app.b03_room_has_stay(t uuid,p uuid,room uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT pms_app.can_confirm_clean(t,p) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='CLEAN_CONFIRM_PERMISSION_REQUIRED';
 END IF;
 RETURN EXISTS(SELECT FROM pms_app.reservations v WHERE
   (v.tenant_id,v.property_id,v.held_room_id)=(t,p,room) AND v.status='checked_in');
END $$;
REVOKE ALL ON FUNCTION pms_app.b03_room_has_stay(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.b03_room_has_stay(uuid,uuid,uuid) TO pms_web_runtime;

CREATE TABLE pms_app.room_faults (
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,id uuid NOT NULL,room_id uuid NOT NULL,
 impact text NOT NULL CHECK(impact IN('advisory','blocking')),
 status text NOT NULL DEFAULT 'open' CHECK(status IN('open','resolved')),
 summary text NOT NULL CHECK(length(summary) BETWEEN 1 AND 120 AND summary=btrim(summary) AND summary !~ '[[:cntrl:]]'),
 reported_by uuid NOT NULL,reported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 report_command text NOT NULL DEFAULT 'b03.fault_report' CHECK(report_command='b03.fault_report'),
 report_operation_id uuid NOT NULL,resolved_by uuid,resolved_at timestamptz,
 resolution_note text CHECK(length(resolution_note) BETWEEN 1 AND 120 AND resolution_note=btrim(resolution_note) AND resolution_note !~ '[[:cntrl:]]'),
 resolve_command text NOT NULL DEFAULT 'b03.fault_resolve' CHECK(resolve_command='b03.fault_resolve'),
 resolve_operation_id uuid,
 PRIMARY KEY(tenant_id,property_id,id),
 FOREIGN KEY(tenant_id,property_id,room_id) REFERENCES pms_app.rooms,
 FOREIGN KEY(tenant_id,property_id,reported_by) REFERENCES pms_identity.property_access,
 FOREIGN KEY(tenant_id,property_id,resolved_by) REFERENCES pms_identity.property_access,
 FOREIGN KEY(tenant_id,property_id,reported_by,report_command,report_operation_id) REFERENCES pms_app.operations DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(tenant_id,property_id,resolved_by,resolve_command,resolve_operation_id) REFERENCES pms_app.operations DEFERRABLE INITIALLY DEFERRED,
 CHECK((status='open' AND num_nonnulls(resolved_by,resolved_at,resolution_note,resolve_operation_id)=0)
    OR (status='resolved' AND num_nonnulls(resolved_by,resolved_at,resolution_note,resolve_operation_id)=4))
);
CREATE INDEX b03_open_room_faults ON pms_app.room_faults(tenant_id,property_id,room_id,impact,id) WHERE status='open';
ALTER TABLE pms_app.room_faults ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.room_faults FORCE ROW LEVEL SECURITY;
REVOKE ALL ON pms_app.room_faults FROM PUBLIC;
CREATE POLICY b03_fault_business_read ON pms_app.room_faults FOR SELECT TO pms_web_runtime
 USING(pms_app.inventory_staff(tenant_id,property_id,false));
CREATE POLICY b03_fault_board_owner ON pms_app.room_faults FOR SELECT TO CURRENT_USER
 USING(pms_app.in_scope(tenant_id,property_id));
CREATE POLICY b03_fault_insert ON pms_app.room_faults FOR INSERT TO pms_web_runtime
 WITH CHECK(status='open' AND pms_app.employee_can_access(tenant_id,property_id,false)
  AND reported_by::text=current_setting('pms.actor_id',true));
CREATE POLICY b03_fault_resolve ON pms_app.room_faults FOR UPDATE TO pms_web_runtime
 USING(status='open' AND pms_app.b03_maintenance_manager(tenant_id,property_id))
 WITH CHECK(status='resolved' AND pms_app.b03_maintenance_manager(tenant_id,property_id)
  AND resolved_by::text=current_setting('pms.actor_id',true));
GRANT SELECT,INSERT(tenant_id,property_id,id,room_id,impact,status,summary,reported_by,report_operation_id)
 ON pms_app.room_faults TO pms_web_runtime;
GRANT UPDATE(status,resolved_by,resolved_at,resolution_note,resolve_operation_id)
 ON pms_app.room_faults TO pms_web_runtime;

-- Keep historic periods. A release is a one-way transition, not a delete.
ALTER TABLE pms_app.room_maintenance_periods ADD COLUMN released_at timestamptz, ADD COLUMN released_by uuid,
 ADD FOREIGN KEY(tenant_id,property_id,released_by) REFERENCES pms_identity.property_access,
 ADD CHECK((released_at IS NULL)=(released_by IS NULL));
DROP POLICY c06_maintenance_write ON pms_app.room_maintenance_periods;
CREATE POLICY b03_maintenance_insert ON pms_app.room_maintenance_periods FOR INSERT TO pms_web_runtime
 WITH CHECK(pms_app.b03_maintenance_manager(tenant_id,property_id) AND released_at IS NULL);
CREATE POLICY b03_maintenance_release ON pms_app.room_maintenance_periods FOR UPDATE TO pms_web_runtime
 USING(released_at IS NULL AND pms_app.b03_maintenance_manager(tenant_id,property_id))
 WITH CHECK(released_at IS NOT NULL AND released_by::text=current_setting('pms.actor_id',true)
   AND pms_app.b03_maintenance_manager(tenant_id,property_id));
GRANT UPDATE(released_at,released_by) ON pms_app.room_maintenance_periods TO pms_web_runtime;
CREATE POLICY b03_manager_maintenance ON pms_app.rooms FOR UPDATE TO pms_web_runtime
 USING(pms_app.b03_maintenance_manager(tenant_id,property_id)) WITH CHECK(pms_app.b03_maintenance_manager(tenant_id,property_id));
-- Additional manager policy must not give managers room renames/disables, or
-- write access to any other column. Admin catalogue rules
-- are unchanged. Runtime SELECT FOR UPDATE uses these same row-scope policies.
CREATE FUNCTION pms_app.b03_guard_room_update() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT pms_app.employee_can_access(OLD.tenant_id,OLD.property_id,true)
   AND (NOT pms_app.b03_maintenance_manager(OLD.tenant_id,OLD.property_id)
     OR (to_jsonb(OLD)-ARRAY['maintenance_locked','revision']) IS DISTINCT FROM
        (to_jsonb(NEW)-ARRAY['maintenance_locked','revision'])
     OR NEW.revision<>OLD.revision+1) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='STORE_ADMIN_REQUIRED';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pms_app.b03_guard_room_update() FROM PUBLIC;
CREATE TRIGGER b03_guard_room_update BEFORE UPDATE ON pms_app.rooms FOR EACH ROW EXECUTE FUNCTION pms_app.b03_guard_room_update();

-- The web role has no authority to query the reservation data behind this
-- board as housekeeping. Keep the fixed bounded projection owner, forced RLS,
-- scope guard, search_path and execute grants from migration 0014.
CREATE OR REPLACE FUNCTION pms_app.c09_housekeeping_board(from_day date,day_count integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t uuid; p uuid; actor uuid; current_day date; until_day date; can_clean boolean;
BEGIN
 t:=nullif(current_setting('pms.tenant_id',true),'')::uuid;
 p:=nullif(current_setting('pms.property_id',true),'')::uuid;
 actor:=nullif(current_setting('pms.actor_id',true),'')::uuid;
 IF t IS NULL OR p IS NULL OR actor IS NULL OR NOT pms_app.employee_can_access(t,p,false)
 OR NOT EXISTS(SELECT FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id,r.user_id)=(t,p,actor) AND r.role='housekeeping')
 OR day_count NOT IN (1,7,30) OR day_count IS NULL THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='C09_PROJECTION_DENIED';
 END IF;
 SELECT business_day INTO current_day FROM pms_app.business_days WHERE tenant_id=t AND property_id=p;
 IF current_day IS NULL THEN RAISE EXCEPTION USING ERRCODE='P7510',MESSAGE='BUSINESS_DAY_UNSET'; END IF;
 from_day:=COALESCE(from_day,current_day); until_day:=from_day+day_count;
 can_clean:=pms_app.can_confirm_clean(t,p);
 RETURN jsonb_build_object(
  'businessDay',to_char(current_day,'YYYY-MM-DD'),
  'rooms',COALESCE((SELECT jsonb_agg(jsonb_build_object(
   'id',r.id,'room_no',r.room_no,'floor_id',r.floor_id,'room_type_id',r.room_type_id,'enabled',r.enabled,
   'maintenance_locked',r.maintenance_locked,'revision',r.revision,
   'status',CASE
    WHEN EXISTS(SELECT FROM pms_app.reservations v WHERE (v.tenant_id,v.property_id,v.held_room_id)=(t,p,r.id) AND v.status='checked_in') THEN 'occupied'
    WHEN EXISTS(SELECT FROM pms_app.cleaning_orders c WHERE (c.tenant_id,c.property_id,c.room_id)=(t,p,r.id) AND c.completed_at IS NULL) THEN 'dirty'
    WHEN NOT r.enabled OR r.maintenance_locked
     OR EXISTS(SELECT FROM pms_app.room_faults f WHERE (f.tenant_id,f.property_id,f.room_id)=(t,p,r.id) AND f.status='open' AND f.impact='blocking')
     OR EXISTS(SELECT FROM pms_app.room_maintenance_periods m WHERE (m.tenant_id,m.property_id,m.room_id)=(t,p,r.id)
               AND m.released_at IS NULL AND m.begin_at<(current_day+1)::timestamp AT TIME ZONE 'Asia/Shanghai' AND m.end_at>current_day::timestamp AT TIME ZONE 'Asia/Shanghai') THEN 'maintenance'
    ELSE 'available' END,
   'overduePhysicalHold',EXISTS(SELECT FROM pms_app.reservations v WHERE (v.tenant_id,v.property_id,v.held_room_id)=(t,p,r.id)
      AND v.status='checked_in' AND (v.end_at AT TIME ZONE 'Asia/Shanghai')::date<=current_day)) ORDER BY r.room_no,r.id)
    FROM pms_app.rooms r WHERE (r.tenant_id,r.property_id)=(t,p)),'[]'::jsonb),
  'cleaningOrders',COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'id',c.id,'roomId',c.room_id,'roomNo',r.room_no,'assignedTo',c.assigned_to,
    'assignedLabel',CASE WHEN c.assigned_to IS NOT NULL THEN '员工·'||right(c.assigned_to::text,8) END) ORDER BY r.room_no,c.id)
   FROM pms_app.cleaning_orders c JOIN pms_app.rooms r ON (r.tenant_id,r.property_id,r.id)=(c.tenant_id,c.property_id,c.room_id)
   WHERE (c.tenant_id,c.property_id)=(t,p) AND c.completed_at IS NULL
      AND (c.assigned_to=actor OR (can_clean AND c.assigned_to IS NULL))),'[]'::jsonb),
  -- Do not propagate staff-entered text, reporter identity, or old operator
  -- input into housekeeping's projection. The action needs a room and impact.
  'faults',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',f.id,'roomId',f.room_id,'impact',f.impact,'status',f.status,
    'summary',CASE WHEN f.impact='blocking' THEN '影响入住' ELSE '仅提醒' END) ORDER BY f.room_id,f.reported_at,f.id)
   FROM pms_app.room_faults f WHERE (f.tenant_id,f.property_id)=(t,p) AND f.status='open'),'[]'::jsonb),
  'blocks',COALESCE((SELECT jsonb_agg(b.val ORDER BY b.val->>'roomId',b.val->>'begin',b.val->>'kind') FROM (
   SELECT jsonb_build_object('roomId',v.held_room_id,'begin',v.begin_at,'end',CASE WHEN v.status='checked_in' THEN until_day::timestamp AT TIME ZONE 'Asia/Shanghai' ELSE v.end_at END,'kind',CASE WHEN v.status='checked_in' THEN 'occupied' ELSE 'reserved' END) val
    FROM pms_app.reservations v WHERE (v.tenant_id,v.property_id)=(t,p)
    AND pms_app.reservation_blocks(v.status,v.begin_at,v.blocked_until,from_day::timestamp AT TIME ZONE 'Asia/Shanghai',until_day::timestamp AT TIME ZONE 'Asia/Shanghai')
   UNION ALL SELECT jsonb_build_object('roomId',m.room_id,'begin',m.begin_at,'end',m.end_at,'kind','maintenance')
    FROM pms_app.room_maintenance_periods m WHERE (m.tenant_id,m.property_id)=(t,p) AND m.released_at IS NULL
    AND m.begin_at<until_day::timestamp AT TIME ZONE 'Asia/Shanghai' AND m.end_at>from_day::timestamp AT TIME ZONE 'Asia/Shanghai'
   UNION ALL SELECT jsonb_build_object('roomId',c.room_id,'begin',current_day,'end',until_day,'kind','cleaning')
    FROM pms_app.cleaning_orders c WHERE (c.tenant_id,c.property_id)=(t,p) AND c.completed_at IS NULL
  ) b),'[]'::jsonb));
END $$;

-- Different from a row-content constraint: old instances may not make fresh
-- claims on an upgraded DB, even before any potentially expensive room locks.
-- Identical, completed own operations are still readable/replayable. Runtime
-- business writes that do not claim a new operation are fenced at table level.
CREATE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.b03_write_version',true) IS DISTINCT FROM '0017' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pms_app.require_b03_write_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.require_b03_write_version() TO pms_web_runtime;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['floors','room_types','rooms','room_manual_rates','cleaning_confirm_grants','reservations',
  'room_type_daily_rates','reservation_nightly_price_versions','reservation_price_baselines','booking_deposit_dispositions',
  'folio_entries','nightly_postings','business_days','day_audits','stay_settlements','early_checkout_fees','cleaning_orders',
  'linked_groups','linked_group_members','linked_transactions','linked_allocations','hourly_rules','price_limits',
  'price_adjustments','hourly_postings','room_maintenance_periods','room_faults'] LOOP
  EXECUTE format('CREATE TRIGGER b03_write_version BEFORE INSERT OR UPDATE OR DELETE ON pms_app.%I FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b03_write_version()',t);
 END LOOP;
END $$;
CREATE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.b03_write_version',true) IS DISTINCT FROM '0017' AND NOT EXISTS(
  SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)
   =(NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pms_app.b03_operation_write_fence() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.b03_operation_write_fence() TO pms_web_runtime;
CREATE TRIGGER b03_operation_write_fence BEFORE INSERT ON pms_app.operations FOR EACH ROW EXECUTE FUNCTION pms_app.b03_operation_write_fence();
INSERT INTO pms_meta.schema_migrations(version) VALUES('0017');
