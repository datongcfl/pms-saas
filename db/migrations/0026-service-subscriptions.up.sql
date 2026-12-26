-- S01: customer contracts are not hotel financial records. No migration
-- infers a sale, trial, renewal, price, cap or expiry from hotel activity.
LOCK TABLE pms_app.tenants,pms_app.properties,pms_app.rooms IN SHARE ROW EXCLUSIVE MODE;
CREATE SCHEMA pms_service;
REVOKE ALL ON SCHEMA pms_service FROM PUBLIC;
CREATE TABLE pms_service.platform_operators(
 user_id uuid PRIMARY KEY REFERENCES pms_app.users(id)
);
CREATE TABLE pms_service.subscriptions(
 tenant_id uuid PRIMARY KEY REFERENCES pms_app.tenants(id),
 display_name text NOT NULL,
 state text NOT NULL DEFAULT 'active' CHECK(state IN ('trial','active','grace','restricted','closed')),
 valid_until timestamptz, grace_until timestamptz,
 version int NOT NULL DEFAULT 1 CHECK(version>0),
 property_count int NOT NULL DEFAULT 0 CHECK(property_count>=0),
 room_count int NOT NULL DEFAULT 0 CHECK(room_count>=0),
 max_properties int CHECK(max_properties>=property_count), max_rooms int CHECK(max_rooms>=room_count),
 CHECK(grace_until IS NULL OR valid_until IS NULL OR grace_until>=valid_until)
);
CREATE TABLE pms_service.ledger(
 tenant_id uuid NOT NULL REFERENCES pms_service.subscriptions,operation_id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES pms_service.platform_operators,
 version int NOT NULL, action text NOT NULL,reference text NOT NULL CHECK(length(reference) BETWEEN 1 AND 160),
 input jsonb NOT NULL,receipt jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,operation_id), UNIQUE(tenant_id,version)
);
CREATE POLICY s01_verify_upgrade ON pms_app.rooms FOR SELECT TO CURRENT_USER USING(true);
CREATE POLICY s01_verify_upgrade ON pms_app.properties FOR SELECT TO CURRENT_USER USING(true);
CREATE POLICY s01_verify_upgrade ON pms_app.tenants FOR SELECT TO CURRENT_USER USING(true);
INSERT INTO pms_service.subscriptions(tenant_id,display_name,property_count,room_count)
 SELECT t.id,t.display_name,coalesce(p.c,0),coalesce(r.c,0) FROM pms_app.tenants t
 LEFT JOIN (SELECT tenant_id,count(*) c FROM pms_app.properties GROUP BY tenant_id)p ON p.tenant_id=t.id
 LEFT JOIN (SELECT tenant_id,count(*) c FROM pms_app.rooms GROUP BY tenant_id)r ON r.tenant_id=t.id;
DROP POLICY s01_verify_upgrade ON pms_app.rooms;
DROP POLICY s01_verify_upgrade ON pms_app.properties;
DROP POLICY s01_verify_upgrade ON pms_app.tenants;
CREATE FUNCTION pms_service.effective(state text, validity timestamptz, grace timestamptz, at_time timestamptz)
 RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog AS $$
 SELECT CASE WHEN state IN ('closed','restricted') THEN state
 WHEN state='grace' THEN CASE WHEN grace>at_time THEN 'grace' ELSE 'restricted' END
 WHEN validity IS NULL OR validity>at_time THEN state WHEN grace>at_time THEN 'grace' ELSE 'restricted' END
$$;
-- Definers below have fixed paths and only trigger-specific operations.
-- Runtime roles receive no direct update privilege on quota counters.
CREATE FUNCTION pms_service.initialize_customer() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN INSERT INTO pms_service.subscriptions(tenant_id,display_name) VALUES(NEW.id,NEW.display_name); RETURN NEW; END $$;
CREATE TRIGGER s01_customer AFTER INSERT ON pms_app.tenants FOR EACH ROW EXECUTE FUNCTION pms_service.initialize_customer();
CREATE FUNCTION pms_service.consume_capacity() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE s pms_service.subscriptions%ROWTYPE;
BEGIN
 SELECT * INTO STRICT s FROM pms_service.subscriptions WHERE tenant_id=NEW.tenant_id FOR UPDATE;
 IF pms_service.effective(s.state,s.valid_until,s.grace_until,clock_timestamp()) IN ('restricted','closed')
 THEN RAISE EXCEPTION USING ERRCODE='P7526',MESSAGE='SUBSCRIPTION_SALES_RESTRICTED'; END IF;
 IF TG_TABLE_NAME='properties' THEN
  IF s.property_count>=s.max_properties THEN RAISE EXCEPTION USING ERRCODE='P7527',MESSAGE='SUBSCRIPTION_QUOTA_REACHED'; END IF;
  UPDATE pms_service.subscriptions SET property_count=property_count+1 WHERE tenant_id=NEW.tenant_id;
 ELSE
  IF s.room_count>=s.max_rooms THEN RAISE EXCEPTION USING ERRCODE='P7527',MESSAGE='SUBSCRIPTION_QUOTA_REACHED'; END IF;
  UPDATE pms_service.subscriptions SET room_count=room_count+1 WHERE tenant_id=NEW.tenant_id;
 END IF; RETURN NEW;
END $$;
-- AFTER (not BEFORE) counts inserted rows only, including ON CONFLICT paths.
CREATE TRIGGER s01_property_capacity AFTER INSERT ON pms_app.properties FOR EACH ROW EXECUTE FUNCTION pms_service.consume_capacity();
CREATE TRIGGER s01_room_capacity AFTER INSERT ON pms_app.rooms FOR EACH ROW EXECUTE FUNCTION pms_service.consume_capacity();
CREATE FUNCTION pms_service.separate_operator() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN IF EXISTS(SELECT FROM pms_service.platform_operators WHERE user_id=NEW.user_id)
 THEN RAISE EXCEPTION USING ERRCODE='P7528',MESSAGE='PLATFORM_ACCOUNT_SEPARATE'; END IF; RETURN NEW; END $$;
CREATE TRIGGER s01_separate_membership BEFORE INSERT OR UPDATE ON pms_app.tenant_memberships FOR EACH ROW EXECUTE FUNCTION pms_service.separate_operator();
-- New reservations and incremental *contracted* nights are new sales.
-- Physical occupancy, safety, repricing an existing room-night and previously
-- committed operations are not new sales. An hourly-to-overnight conversion
-- creates its first contracted overnight room-night, even for a shorter interval.
-- All writes requiring a sales decision share the subscription row with the
-- platform command. Evaluate wall-clock expiry only after obtaining the lock.
CREATE FUNCTION pms_service.sales_gate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE s pms_service.subscriptions%ROWTYPE;
BEGIN
 IF TG_OP='UPDATE' THEN
  IF NEW.kind=OLD.kind AND NEW.end_at-NEW.begin_at<=OLD.end_at-OLD.begin_at THEN RETURN NEW; END IF;
 END IF;
 SELECT * INTO STRICT s FROM pms_service.subscriptions WHERE tenant_id=NEW.tenant_id FOR SHARE;
 IF pms_service.effective(s.state,s.valid_until,s.grace_until,clock_timestamp()) IN ('restricted','closed')
 THEN RAISE EXCEPTION USING ERRCODE='P7526',MESSAGE='SUBSCRIPTION_SALES_RESTRICTED'; END IF; RETURN NEW;
END $$;
CREATE TRIGGER s01_new_sale BEFORE INSERT OR UPDATE OF begin_at,end_at,kind ON pms_app.reservations
 FOR EACH ROW EXECUTE FUNCTION pms_service.sales_gate();
CREATE FUNCTION pms_service.is_platform_actor() RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT FROM pms_service.platform_operators WHERE user_id::text=current_setting('pms.platform_actor',true))
$$;
ALTER TABLE pms_service.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_service.ledger ENABLE ROW LEVEL SECURITY;
CREATE POLICY platform_scope ON pms_service.subscriptions TO pms_identity_runtime USING(pms_service.is_platform_actor()) WITH CHECK(pms_service.is_platform_actor());
CREATE POLICY platform_scope ON pms_service.ledger TO pms_identity_runtime USING(pms_service.is_platform_actor()) WITH CHECK(pms_service.is_platform_actor() AND actor_id::text=current_setting('pms.platform_actor',true));
CREATE POLICY hotel_service_status ON pms_service.subscriptions FOR SELECT TO pms_web_runtime USING(
 tenant_id::text=current_setting('pms.tenant_id',true) AND pms_app.employee_can_access(tenant_id,nullif(current_setting('pms.property_id',true),'')::uuid,false));
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pms_service FROM PUBLIC;
GRANT USAGE ON SCHEMA pms_service TO pms_identity_operator,pms_identity_runtime,pms_web_runtime;
GRANT INSERT,SELECT ON pms_service.platform_operators TO pms_identity_operator;
GRANT SELECT ON pms_service.platform_operators TO pms_identity_runtime;
GRANT SELECT ON pms_service.subscriptions TO pms_identity_runtime,pms_web_runtime;
GRANT UPDATE(state,valid_until,grace_until,max_properties,max_rooms,version) ON pms_service.subscriptions TO pms_identity_runtime;
GRANT INSERT,SELECT ON pms_service.ledger TO pms_identity_runtime;
GRANT EXECUTE ON FUNCTION pms_service.effective(text,timestamptz,timestamptz,timestamptz) TO pms_identity_runtime,pms_web_runtime;
GRANT EXECUTE ON FUNCTION pms_service.is_platform_actor() TO pms_identity_runtime;
CREATE OR REPLACE FUNCTION pms_app.require_b03_write_version() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.subscription_write_version',true) IS DISTINCT FROM '0026' THEN
  RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH';
 END IF; RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION pms_app.b03_operation_write_fence() RETURNS trigger LANGUAGE plpgsql
 SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF current_setting('pms.subscription_write_version',true) IS DISTINCT FROM '0026' AND NOT EXISTS(
  SELECT FROM pms_app.operations o WHERE (o.tenant_id,o.property_id,o.actor_id,o.command,o.operation_id)=
   (NEW.tenant_id,NEW.property_id,NEW.actor_id,NEW.command,NEW.operation_id) AND o.input=NEW.input AND o.result IS NOT NULL
 ) THEN RAISE EXCEPTION USING ERRCODE='P7507',MESSAGE='DATABASE_WRITE_VERSION_MISMATCH'; END IF;
 RETURN NEW;
END $$;
INSERT INTO pms_meta.schema_migrations(version) VALUES('0026');
