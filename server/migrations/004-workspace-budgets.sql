-- Existing workbooks belong to the original demo workspace.
ALTER TABLE sheets ADD COLUMN workspace_id text NOT NULL DEFAULT 'demo'
  REFERENCES workspaces(id);
ALTER TABLE sheets DROP CONSTRAINT sheets_pkey;
ALTER TABLE sheets ADD PRIMARY KEY (workspace_id, id);

ALTER TABLE sheets ENABLE ROW LEVEL SECURITY;
ALTER TABLE sheets FORCE ROW LEVEL SECURITY;
CREATE POLICY sheets_current_workspace ON sheets
  USING (workspace_id = nullif(current_setting('cospace.workspace_id', true), ''))
  WITH CHECK (workspace_id = nullif(current_setting('cospace.workspace_id', true), ''));
