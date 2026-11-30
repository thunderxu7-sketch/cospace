export const taskListQuery = `SELECT t.*,to_char(t.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
         FROM tasks t WHERE ($1::text IS NULL OR t.assignee=$1)
           AND ($2::timestamptz IS NULL OR (t.created_at,t.id)<($2::timestamptz,$3::uuid))
           AND t.workspace_id=$5
         ORDER BY t.created_at DESC,t.id DESC LIMIT $4`;
