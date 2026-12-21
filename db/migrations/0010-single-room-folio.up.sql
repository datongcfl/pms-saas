CREATE TABLE pms_app.folio_entries (
 tenant_id uuid NOT NULL,property_id uuid NOT NULL,id uuid NOT NULL,reservation_id uuid NOT NULL,room_id uuid NOT NULL,room_type_id uuid NOT NULL,
 category text NOT NULL CHECK(category IN ('booking_deposit','stay_deposit','room_payment')),
 cents bigint NOT NULL CHECK(cents BETWEEN -9007199254740991 AND 9007199254740991 AND cents<>0),
 method text CHECK(method IN ('cash','wechat','alipay','card')),
 original_id uuid,transfer_id uuid,actor_id uuid NOT NULL REFERENCES pms_app.users(id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 external_payment_ref text,expected_settlement_cents bigint,actual_settlement_ref text,
 PRIMARY KEY(tenant_id,property_id,id),
 FOREIGN KEY(tenant_id,property_id,room_id,room_type_id) REFERENCES pms_app.rooms(tenant_id,property_id,id,room_type_id),
 FOREIGN KEY(tenant_id,property_id,reservation_id) REFERENCES pms_app.reservations,
 FOREIGN KEY(tenant_id,property_id,original_id) REFERENCES pms_app.folio_entries,
 CHECK((transfer_id IS NOT NULL AND method IS NULL AND original_id IS NOT NULL) OR (transfer_id IS NULL AND method IS NOT NULL AND (cents>0 OR original_id IS NOT NULL)))
);
ALTER TABLE pms_app.folio_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE pms_app.folio_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY folio_staff ON pms_app.folio_entries TO pms_web_runtime
 USING(pms_app.inventory_staff(tenant_id,property_id,false)) WITH CHECK(pms_app.inventory_staff(tenant_id,property_id,false));
GRANT SELECT,INSERT ON pms_app.folio_entries TO pms_web_runtime;
GRANT UPDATE(status) ON pms_app.reservations TO pms_web_runtime;
-- A booked interval and a physical stay are distinct. Adjacent confirmed bookings
-- remain legal; only one actual stay can hold this scoped room at a time.
CREATE UNIQUE INDEX c07_one_physical_stay_per_room
 ON pms_app.reservations(tenant_id,property_id,held_room_id)
 WHERE status='checked_in';
INSERT INTO pms_meta.schema_migrations(version) VALUES('0010');
