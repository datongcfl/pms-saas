-- Provision once per PostgreSQL cluster through an authorized database administrator.
-- These are NOLOGIN privilege groups, never credential-bearing accounts.
CREATE ROLE pms_web_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE pms_worker_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
