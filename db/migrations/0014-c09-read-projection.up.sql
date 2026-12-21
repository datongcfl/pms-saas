-- C09 safe housekeeping projection, not permission to read financial/guest rows.
-- The migration owner alone gets purpose read policies so FORCE RLS stays enabled;
-- the runtime receives only EXECUTE of this fixed projection. No BYPASSRLS role.
DO $$ DECLARE tbl text; BEGIN
 FOREACH tbl IN ARRAY ARRAY['rooms','reservations','cleaning_orders','business_days','room_maintenance_periods'] LOOP
  EXECUTE format('CREATE POLICY c09_projection_owner ON pms_app.%I FOR SELECT TO CURRENT_USER USING (pms_app.in_scope(tenant_id,property_id))',tbl);
 END LOOP;
END $$;
CREATE POLICY c09_projection_owner ON pms_app.users FOR SELECT TO CURRENT_USER USING (id::text=current_setting('pms.actor_id',true));
CREATE POLICY c09_projection_owner ON pms_app.tenant_memberships FOR SELECT TO CURRENT_USER USING (tenant_id::text=current_setting('pms.tenant_id',true) AND user_id::text=current_setting('pms.actor_id',true));
CREATE POLICY c09_projection_owner ON pms_app.property_roles FOR SELECT TO CURRENT_USER USING (pms_app.in_scope(tenant_id,property_id) AND user_id::text=current_setting('pms.actor_id',true));
CREATE POLICY c09_projection_owner ON pms_app.cleaning_confirm_grants FOR SELECT TO CURRENT_USER USING (pms_app.in_scope(tenant_id,property_id) AND user_id::text=current_setting('pms.actor_id',true));
CREATE POLICY c09_projection_owner ON pms_identity.property_access FOR SELECT TO CURRENT_USER USING (pms_app.in_scope(tenant_id,property_id) AND user_id::text=current_setting('pms.actor_id',true));
CREATE FUNCTION pms_app.c09_housekeeping_board(from_day date,day_count integer) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t uuid; p uuid; actor uuid; current_day date; until_day date; result jsonb;
BEGIN
 t:=nullif(current_setting('pms.tenant_id',true),'')::uuid;
 p:=nullif(current_setting('pms.property_id',true),'')::uuid;
 actor:=nullif(current_setting('pms.actor_id',true),'')::uuid;
 IF t IS NULL OR p IS NULL OR actor IS NULL OR NOT pms_app.employee_can_access(t,p,false)
 OR NOT EXISTS(SELECT 1 FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id,r.user_id)=(t,p,actor) AND r.role='housekeeping')
 OR day_count NOT IN (1,7,30) OR day_count IS NULL THEN
 RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='C09_PROJECTION_DENIED';
 END IF;
 SELECT business_day INTO current_day FROM pms_app.business_days WHERE tenant_id=t AND property_id=p;
 IF current_day IS NULL THEN RAISE EXCEPTION USING ERRCODE='P7510',MESSAGE='BUSINESS_DAY_UNSET'; END IF;
 from_day:=COALESCE(from_day,current_day);until_day:=from_day+day_count;
 SELECT jsonb_build_object(
 'businessDay',to_char(current_day,'YYYY-MM-DD'),'rooms',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',r.id,'room_no',r.room_no,'floor_id',r.floor_id,'room_type_id',r.room_type_id,'enabled',r.enabled,'maintenance_locked',r.maintenance_locked,'revision',r.revision,
  'status',CASE WHEN EXISTS(SELECT 1 FROM pms_app.reservations v WHERE (v.tenant_id,v.property_id,v.held_room_id)=(t,p,r.id) AND v.status='checked_in') THEN 'occupied'
  WHEN EXISTS(SELECT 1 FROM pms_app.cleaning_orders c WHERE (c.tenant_id,c.property_id,c.room_id)=(t,p,r.id) AND c.completed_at IS NULL) THEN 'dirty'
  WHEN NOT r.enabled OR r.maintenance_locked OR EXISTS(SELECT 1 FROM pms_app.room_maintenance_periods m WHERE (m.tenant_id,m.property_id,m.room_id)=(t,p,r.id) AND m.begin_at<(current_day+1)::timestamp AT TIME ZONE 'Asia/Shanghai' AND m.end_at>current_day::timestamp AT TIME ZONE 'Asia/Shanghai') THEN 'maintenance' ELSE 'available' END,
  'overduePhysicalHold',EXISTS(SELECT 1 FROM pms_app.reservations v WHERE (v.tenant_id,v.property_id,v.held_room_id)=(t,p,r.id) AND v.status='checked_in' AND (v.end_at AT TIME ZONE 'Asia/Shanghai')::date<=current_day)) ORDER BY r.room_no,r.id)
 FROM pms_app.rooms r WHERE r.tenant_id=t AND r.property_id=p),'[]'::jsonb),
 'cleaningOrders',CASE WHEN pms_app.can_confirm_clean(t,p) THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('id',c.reservation_id,'roomId',c.room_id,'roomNo',r.room_no) ORDER BY r.room_no,c.reservation_id) FROM pms_app.cleaning_orders c JOIN pms_app.rooms r ON (r.tenant_id,r.property_id,r.id)=(c.tenant_id,c.property_id,c.room_id) WHERE c.tenant_id=t AND c.property_id=p AND c.completed_at IS NULL),'[]'::jsonb) ELSE '[]'::jsonb END,
 'blocks',COALESCE((SELECT jsonb_agg(b.val ORDER BY b.val->>'roomId',b.val->>'begin',b.val->>'kind') FROM (
  SELECT jsonb_build_object('roomId',v.held_room_id,'begin',v.begin_at,'end',CASE WHEN v.status='checked_in' THEN until_day::timestamp AT TIME ZONE 'Asia/Shanghai' ELSE v.end_at END,'kind',CASE WHEN v.status='checked_in' THEN 'occupied' ELSE 'reserved' END) val FROM pms_app.reservations v WHERE v.tenant_id=t AND v.property_id=p AND pms_app.reservation_blocks(v.status,v.begin_at,v.blocked_until,from_day::timestamp AT TIME ZONE 'Asia/Shanghai',until_day::timestamp AT TIME ZONE 'Asia/Shanghai')
  UNION ALL SELECT jsonb_build_object('roomId',m.room_id,'begin',m.begin_at,'end',m.end_at,'kind','maintenance') FROM pms_app.room_maintenance_periods m WHERE m.tenant_id=t AND m.property_id=p AND m.begin_at<until_day::timestamp AT TIME ZONE 'Asia/Shanghai' AND m.end_at>from_day::timestamp AT TIME ZONE 'Asia/Shanghai'
  UNION ALL SELECT jsonb_build_object('roomId',c.room_id,'begin',current_day,'end',until_day,'kind','cleaning') FROM pms_app.cleaning_orders c WHERE c.tenant_id=t AND c.property_id=p AND c.completed_at IS NULL
 ) b),'[]'::jsonb)) INTO result;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION pms_app.c09_housekeeping_board(date,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.c09_housekeeping_board(date,integer) TO pms_web_runtime;
-- The history projection checks authority once, then uses the narrow owner
-- scope policy. It avoids reevaluating recursive staff joins for every old row.
CREATE FUNCTION pms_app.c09_history_page(after_id uuid) RETURNS SETOF jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE t uuid; p uuid; actor uuid;
BEGIN
 t:=nullif(current_setting('pms.tenant_id',true),'')::uuid;
 p:=nullif(current_setting('pms.property_id',true),'')::uuid;
 actor:=nullif(current_setting('pms.actor_id',true),'')::uuid;
 IF t IS NULL OR p IS NULL OR actor IS NULL OR NOT pms_app.employee_can_access(t,p,false)
 OR NOT EXISTS(SELECT 1 FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id,r.user_id)=(t,p,actor) AND r.role IN ('admin','manager','frontdesk')) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='C09_PROJECTION_DENIED';
 END IF;
 RETURN QUERY SELECT to_jsonb(page) FROM (
  SELECT id,room_type_id,assigned_room_id,kind,begin_at,end_at,status,channel,channel_order_no,revision
  FROM pms_app.reservations WHERE tenant_id=t AND property_id=p
  AND status IN ('cancelled','no_show','checked_out') AND (after_id IS NULL OR id>after_id)
  ORDER BY id LIMIT 51
 ) page;
END $$;
REVOKE ALL ON FUNCTION pms_app.c09_history_page(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.c09_history_page(uuid) TO pms_web_runtime;
-- This read-only migration deliberately leaves every 0013 write fence unchanged.
-- In-flight 0013 writes remain valid; old binaries fail readiness on unknown 0014.
CREATE INDEX c09_terminal_history ON pms_app.reservations(tenant_id,property_id,id) WHERE status IN ('cancelled','no_show','checked_out');
CREATE INDEX c09_active_board ON pms_app.reservations(tenant_id,property_id,begin_at,id) WHERE status IN ('confirmed','checked_in');
CREATE INDEX c09_active_folio_lookup ON pms_app.folio_entries(tenant_id,property_id,reservation_id,created_at,id);
INSERT INTO pms_meta.schema_migrations(version) VALUES('0014');
