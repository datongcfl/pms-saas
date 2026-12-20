CREATE SCHEMA IF NOT EXISTS pms_meta;

CREATE TABLE IF NOT EXISTS pms_meta.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO pms_meta.schema_migrations (version)
VALUES ('0001') ON CONFLICT (version) DO NOTHING;
