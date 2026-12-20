DO $$
BEGIN
  IF (SELECT count(*) FROM pms_meta.schema_migrations) <> 1
     OR NOT EXISTS (SELECT 1 FROM pms_meta.schema_migrations WHERE version = '0001')
  THEN
    RAISE EXCEPTION 'The database is not at the C01-only migration baseline';
  END IF;
END $$;

DROP TABLE pms_meta.schema_migrations RESTRICT;
DROP SCHEMA pms_meta RESTRICT;
