-- Run as the schema owner with psql -v runtime_role=<dedicated login>.
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT SELECT ON schema_migrations TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON
  workspaces, workspace_members, users, sessions, tickets, email_links,
  documents, tasks, events, runs, mutations TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON sheets, task_webhook_outbox TO :"runtime_role";
GRANT USAGE ON SEQUENCE events_id_seq TO :"runtime_role";
