CREATE TABLE task_webhook_outbox (
  event_id uuid PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces(id),
  task_id uuid NOT NULL,
  destination_key text NOT NULL,
  body text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_http_status integer,
  delivered_at timestamptz,
  UNIQUE (workspace_id, task_id)
);

ALTER TABLE task_webhook_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_webhook_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY task_webhook_workspace ON task_webhook_outbox
  USING (workspace_id = nullif(current_setting('cospace.workspace_id', true), ''))
  WITH CHECK (workspace_id = nullif(current_setting('cospace.workspace_id', true), ''));

CREATE INDEX task_webhook_due_idx
  ON task_webhook_outbox (workspace_id, destination_key, next_attempt_at, event_id)
  WHERE delivered_at IS NULL;
