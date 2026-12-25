-- B05 shift preview read projection.
-- The shift preview used to evaluate b05_cashier()/inventory_staff() for every
-- candidate folio and queue row. With a real receipt burst that is a per-row
-- staff/member/role join repeated hundreds or thousands of times and it can
-- exceed the 1500ms statement timeout. The C09 projection (0014) solved the
-- same shape of problem. These functions check the caller's current store,
-- active role and cashier authority once, then read only their current
-- allocation/pending interval through the existing in-scope owner policies.
-- They return aggregate rows only, never guest or financial detail, and expose
-- no write path. FORCE RLS stays enabled for the runtime role.

CREATE FUNCTION pms_app.b05_shift_totals(p_shift uuid)
RETURNS TABLE(method text, receipt_count text, received text, refunded text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
 t uuid;
 p uuid;
BEGIN
 t := nullif(current_setting('pms.tenant_id',true),'')::uuid;
 p := nullif(current_setting('pms.property_id',true),'')::uuid;
 IF t IS NULL OR p IS NULL OR NOT pms_app.b05_cashier(t,p) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='B05_SHIFT_READ_DENIED';
 END IF;
 RETURN QUERY
  SELECT f.method, pg_catalog.count(*)::text,
   COALESCE(pg_catalog.sum(f.cents) FILTER (WHERE f.cents>0),0)::text,
   (-COALESCE(pg_catalog.sum(f.cents) FILTER (WHERE f.cents<0),0))::text
  FROM pms_app.shift_receipt_allocations a
  JOIN pms_app.folio_entries f ON (f.tenant_id,f.property_id,f.id)=(a.tenant_id,a.property_id,a.folio_id)
  WHERE (a.tenant_id,a.property_id)=(t,p) AND a.shift_id=p_shift
  GROUP BY f.method ORDER BY f.method;
END $$;
REVOKE ALL ON FUNCTION pms_app.b05_shift_totals(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.b05_shift_totals(uuid) TO pms_web_runtime;

CREATE FUNCTION pms_app.b05_pending_totals(p_after uuid)
RETURNS TABLE(method text, receipt_count text, received text, refunded text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
 t uuid;
 p uuid;
BEGIN
 t := nullif(current_setting('pms.tenant_id',true),'')::uuid;
 p := nullif(current_setting('pms.property_id',true),'')::uuid;
 IF t IS NULL OR p IS NULL OR NOT pms_app.b05_cashier(t,p) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='B05_SHIFT_READ_DENIED';
 END IF;
 RETURN QUERY
  SELECT f.method, pg_catalog.count(*)::text,
   COALESCE(pg_catalog.sum(f.cents) FILTER (WHERE f.cents>0),0)::text,
   (-COALESCE(pg_catalog.sum(f.cents) FILTER (WHERE f.cents<0),0))::text
  FROM pms_app.shift_receipt_queue a
  JOIN pms_app.folio_entries f ON (f.tenant_id,f.property_id,f.id)=(a.tenant_id,a.property_id,a.folio_id)
  WHERE (a.tenant_id,a.property_id)=(t,p) AND a.waiting_at_capture
    AND a.after_shift_id IS NOT DISTINCT FROM p_after
  GROUP BY f.method ORDER BY f.method;
END $$;
REVOKE ALL ON FUNCTION pms_app.b05_pending_totals(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pms_app.b05_pending_totals(uuid) TO pms_web_runtime;

INSERT INTO pms_meta.schema_migrations(version) VALUES('0022');
