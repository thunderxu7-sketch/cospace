ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;
CREATE POLICY documents_current_workspace ON documents
  USING (workspace_id = nullif(current_setting('cospace.workspace_id', true), ''))
  WITH CHECK (workspace_id = nullif(current_setting('cospace.workspace_id', true), ''));

ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tasks_current_workspace ON tasks
  USING (workspace_id = nullif(current_setting('cospace.workspace_id', true), ''))
  WITH CHECK (workspace_id = nullif(current_setting('cospace.workspace_id', true), ''));

CREATE INDEX tasks_workspace_assignee_page_idx
  ON tasks (workspace_id, assignee, created_at DESC, id DESC);
