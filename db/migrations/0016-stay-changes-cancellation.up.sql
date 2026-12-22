-- B02: append-only nightly versions and independent cleaning task identity.
-- Owner-only migration transaction uses predecessor fence for the data-preserving backfill.
SELECT set_config('pms.b01_write_version','0015',true);
ALTER TABLE pms_app.cleaning_orders ADD COLUMN id uuid;
ALTER TABLE pms_app.cleaning_orders NO FORCE ROW LEVEL SECURITY;
UPDATE pms_app.cleaning_orders SET id=reservation_id;
ALTER TABLE pms_app.cleaning_orders FORCE ROW LEVEL SECURITY;
ALTER TABLE pms_app.cleaning_orders ALTER COLUMN id SET NOT NULL;
ALTER TABLE pms_app.cleaning_orders DROP CONSTRAINT cleaning_orders_pkey;
ALTER TABLE pms_app.cleaning_orders ADD PRIMARY KEY(tenant_id,property_id,id);
CREATE FUNCTION pms_app.b02_cleaning_identity() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN
 IF NEW.id IS NULL THEN
  IF NOT EXISTS(SELECT FROM pms_app.cleaning_orders WHERE tenant_id=NEW.tenant_id AND property_id=NEW.property_id AND id=NEW.reservation_id) THEN NEW.id=NEW.reservation_id;
  ELSE NEW.id=gen_random_uuid(); END IF;
 END IF; RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pms_app.b02_cleaning_identity() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.b02_cleaning_identity() TO pms_web_runtime;
CREATE TRIGGER b02_cleaning_identity BEFORE INSERT ON pms_app.cleaning_orders FOR EACH ROW EXECUTE FUNCTION pms_app.b02_cleaning_identity();
GRANT INSERT(id) ON pms_app.cleaning_orders TO pms_web_runtime;

-- Separate reservation identity from the historic room type. Neither the
-- runtime nor this migration deletes or overwrites a contracted price.
ALTER TABLE pms_app.reservation_nightly_prices RENAME TO reservation_nightly_price_versions;
DO $$ DECLARE c text; BEGIN
 FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='pms_app.reservation_nightly_price_versions'::regclass AND confrelid='pms_app.reservations'::regclass LOOP
  EXECUTE format('ALTER TABLE pms_app.reservation_nightly_price_versions DROP CONSTRAINT %I',c);
 END LOOP;
END $$;
ALTER TABLE pms_app.reservation_nightly_price_versions
 ADD FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations,
 ADD FOREIGN KEY(tenant_id,property_id,room_type_id) REFERENCES pms_app.room_types,
 ADD COLUMN version bigint NOT NULL DEFAULT 1 CHECK(version>0), ADD COLUMN active boolean NOT NULL DEFAULT true;
ALTER TABLE pms_app.reservation_nightly_price_versions DROP CONSTRAINT reservation_nightly_prices_pkey;
ALTER TABLE pms_app.reservation_nightly_price_versions ADD PRIMARY KEY(tenant_id,property_id,reservation_id,stay_date,version);
CREATE VIEW pms_app.reservation_nightly_prices WITH(security_invoker=true) AS
 SELECT tenant_id,property_id,reservation_id,room_type_id,stay_date,cents,source,currency,rate_id,rate_revision,locked_by FROM (
  SELECT DISTINCT ON(tenant_id,property_id,reservation_id,stay_date) * FROM pms_app.reservation_nightly_price_versions
  ORDER BY tenant_id,property_id,reservation_id,stay_date,version DESC
 ) p WHERE active;
GRANT SELECT,INSERT ON pms_app.reservation_nightly_prices TO pms_web_runtime;
CREATE FUNCTION pms_app.b02_insert_nightly_version() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN
 INSERT INTO pms_app.reservation_nightly_price_versions(tenant_id,property_id,reservation_id,room_type_id,stay_date,cents,source,currency,rate_id,rate_revision,locked_by,version,active)
 VALUES(NEW.tenant_id,NEW.property_id,NEW.reservation_id,NEW.room_type_id,NEW.stay_date,NEW.cents,NEW.source,NEW.currency,NEW.rate_id,NEW.rate_revision,NEW.locked_by,COALESCE((SELECT max(version)+1 FROM pms_app.reservation_nightly_price_versions WHERE tenant_id=NEW.tenant_id AND property_id=NEW.property_id AND reservation_id=NEW.reservation_id AND stay_date=NEW.stay_date),1),true);
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pms_app.b02_insert_nightly_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.b02_insert_nightly_version() TO pms_web_runtime;
CREATE TRIGGER b02_insert_nightly_version INSTEAD OF INSERT ON pms_app.reservation_nightly_prices FOR EACH ROW EXECUTE FUNCTION pms_app.b02_insert_nightly_version();
CREATE FUNCTION pms_app.b02_preserve_posted_nights() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN
 IF EXISTS(SELECT FROM pms_app.nightly_postings WHERE tenant_id=NEW.tenant_id AND property_id=NEW.property_id AND reservation_id=NEW.reservation_id AND stay_date=NEW.stay_date) THEN
  RAISE EXCEPTION USING ERRCODE='P7512',MESSAGE='POSTED_NIGHT_IMMUTABLE';
 END IF;
 IF NEW.version<>COALESCE((SELECT max(version)+1 FROM pms_app.reservation_nightly_price_versions WHERE tenant_id=NEW.tenant_id AND property_id=NEW.property_id AND reservation_id=NEW.reservation_id AND stay_date=NEW.stay_date),1) THEN
  RAISE EXCEPTION USING ERRCODE='P7513',MESSAGE='NIGHT_PRICE_VERSION_CONFLICT';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pms_app.b02_preserve_posted_nights() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.b02_preserve_posted_nights() TO pms_web_runtime;
CREATE TRIGGER b02_preserve_posted_nights BEFORE INSERT ON pms_app.reservation_nightly_price_versions FOR EACH ROW EXECUTE FUNCTION pms_app.b02_preserve_posted_nights();

-- A price baseline is a version boundary, never a rewrite of manual allowance
-- usage or of an already posted room night. Later manual entries are additive.
CREATE TABLE pms_app.reservation_price_baselines(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,id uuid NOT NULL,
 reservation_id uuid NOT NULL,total_cents bigint NOT NULL CHECK(total_cents BETWEEN 0 AND 9007199254740991),
 adjustment_sequence bigint NOT NULL CHECK(adjustment_sequence>=0),
 night_amounts jsonb NOT NULL CHECK(jsonb_typeof(night_amounts)='array'),
 sequence bigint GENERATED ALWAYS AS IDENTITY,actor_id uuid NOT NULL REFERENCES pms_app.users,
 command text NOT NULL,operation_id uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,property_id,id),FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations,
 FOREIGN KEY(tenant_id,property_id,actor_id,command,operation_id) REFERENCES pms_app.operations DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX b02_price_baseline_lookup ON pms_app.reservation_price_baselines(tenant_id,property_id,reservation_id,sequence DESC);
CREATE TABLE pms_app.booking_deposit_dispositions(
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,reservation_id uuid NOT NULL,
 status text NOT NULL CHECK(status IN('cancelled','no_show')),forfeited_cents bigint NOT NULL CHECK(forfeited_cents BETWEEN 0 AND 9007199254740991),
 refunded_cents bigint NOT NULL CHECK(refunded_cents BETWEEN 0 AND 9007199254740991),business_day date NOT NULL,
 actor_id uuid NOT NULL REFERENCES pms_app.users,command text NOT NULL,operation_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,property_id,reservation_id),FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations,
 FOREIGN KEY(tenant_id,property_id,actor_id,command,operation_id) REFERENCES pms_app.operations DEFERRABLE INITIALLY DEFERRED);
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['reservation_price_baselines','booking_deposit_dispositions'] LOOP
 EXECUTE format('ALTER TABLE pms_app.%I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE pms_app.%I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY b02_staff_read ON pms_app.%I FOR SELECT TO pms_web_runtime USING(pms_app.inventory_staff(tenant_id,property_id,false))',t);
 EXECUTE format('CREATE POLICY b02_staff_insert ON pms_app.%I FOR INSERT TO pms_web_runtime WITH CHECK(pms_app.inventory_staff(tenant_id,property_id,false))',t);
 EXECUTE format('GRANT SELECT,INSERT ON pms_app.%I TO pms_web_runtime',t);
END LOOP; END $$;
ALTER TABLE pms_app.linked_transactions DROP CONSTRAINT linked_transactions_command_check;
ALTER TABLE pms_app.linked_transactions ADD CONSTRAINT linked_transactions_command_check CHECK(command IN('linked.post','folio.post','linked.checkout','stay.checkout','b02.cancel','b02.no_show'));
GRANT UPDATE(room_type_id,held_room_id,assigned_room_id,begin_at,end_at,blocked_until,room_locked,revision,status) ON pms_app.reservations TO pms_web_runtime;
CREATE FUNCTION pms_app.require_b02_write_version() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN
 IF current_setting('pms.b02_write_version',true) IS DISTINCT FROM '0016' THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pms_app.require_b02_write_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.require_b02_write_version() TO pms_web_runtime;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['floors','room_types','rooms','room_manual_rates','cleaning_confirm_grants','reservations','room_type_daily_rates','reservation_nightly_price_versions','reservation_price_baselines','booking_deposit_dispositions','folio_entries','nightly_postings','business_days','day_audits','stay_settlements','early_checkout_fees','cleaning_orders','linked_groups','linked_group_members','linked_transactions','linked_allocations','hourly_rules','price_limits','price_adjustments','hourly_postings','room_maintenance_periods'] LOOP
  EXECUTE format('CREATE TRIGGER b02_write_version BEFORE INSERT OR UPDATE OR DELETE ON pms_app.%I FOR EACH STATEMENT EXECUTE FUNCTION pms_app.require_b02_write_version()',t);
 END LOOP;
END $$;
-- Reject old new operations before they acquire inventory lock protocols.
-- An exact completed historical operation is a read-only replay, not a new write.
CREATE FUNCTION pms_app.b02_operation_write_fence() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN
 IF current_setting('pms.b02_write_version',true) IS DISTINCT FROM '0016' AND NOT EXISTS(
  SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=(NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pms_app.b02_operation_write_fence() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.b02_operation_write_fence() TO pms_web_runtime;
CREATE TRIGGER b02_operation_write_fence BEFORE INSERT ON pms_app.operations FOR EACH ROW EXECUTE FUNCTION pms_app.b02_operation_write_fence();
INSERT INTO pms_meta.schema_migrations(version) VALUES('0016');

CREATE OR REPLACE FUNCTION pms_app.c09_housekeeping_board(from_day date,day_count integer) RETURNS jsonb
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
 'cleaningOrders',CASE WHEN pms_app.can_confirm_clean(t,p) THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('id',c.id,'roomId',c.room_id,'roomNo',r.room_no) ORDER BY r.room_no,c.reservation_id) FROM pms_app.cleaning_orders c JOIN pms_app.rooms r ON (r.tenant_id,r.property_id,r.id)=(c.tenant_id,c.property_id,c.room_id) WHERE c.tenant_id=t AND c.property_id=p AND c.completed_at IS NULL),'[]'::jsonb) ELSE '[]'::jsonb END,
 'blocks',COALESCE((SELECT jsonb_agg(b.val ORDER BY b.val->>'roomId',b.val->>'begin',b.val->>'kind') FROM (
  SELECT jsonb_build_object('roomId',v.held_room_id,'begin',v.begin_at,'end',CASE WHEN v.status='checked_in' THEN until_day::timestamp AT TIME ZONE 'Asia/Shanghai' ELSE v.end_at END,'kind',CASE WHEN v.status='checked_in' THEN 'occupied' ELSE 'reserved' END) val FROM pms_app.reservations v WHERE v.tenant_id=t AND v.property_id=p AND pms_app.reservation_blocks(v.status,v.begin_at,v.blocked_until,from_day::timestamp AT TIME ZONE 'Asia/Shanghai',until_day::timestamp AT TIME ZONE 'Asia/Shanghai')
  UNION ALL SELECT jsonb_build_object('roomId',m.room_id,'begin',m.begin_at,'end',m.end_at,'kind','maintenance') FROM pms_app.room_maintenance_periods m WHERE m.tenant_id=t AND m.property_id=p AND m.begin_at<until_day::timestamp AT TIME ZONE 'Asia/Shanghai' AND m.end_at>from_day::timestamp AT TIME ZONE 'Asia/Shanghai'
  UNION ALL SELECT jsonb_build_object('roomId',c.room_id,'begin',current_day,'end',until_day,'kind','cleaning') FROM pms_app.cleaning_orders c WHERE c.tenant_id=t AND c.property_id=p AND c.completed_at IS NULL
 ) b),'[]'::jsonb)) INTO result;
 RETURN result;
END $$;
