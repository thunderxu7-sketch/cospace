# Hosted pilot acceptance record

The hosted workflow was exercised on November 28 and repeated on November 29, 2026 (Beijing time). Both runs used two independent test inboxes, two accounts, two workspaces, and sample meeting notes. The November 29 observations are recorded below.

| Check | Observed result |
| --- | --- |
| Email and invitation | Each inbox received a login email and each account redeemed its link. The invited account also received and redeemed the workspace invitation, gaining the editor role. |
| Collaborative editing | Both accounts contributed to one document over WebSocket. Reading the saved document back showed both contributions in revision 2. |
| AI extraction | Groq (`openai/gpt-oss-20b`) proposed two actions. Each quoted text from the saved notes. The task list had the same entries before and after extraction. |
| Human confirmation | The owner selected one action, revised its title to **整理首轮团队试用反馈清单** (“Compile feedback from the first team trial”), and assigned it to the invited editor. Confirming created one task. |
| Sync and retry | The editor’s client received the task update over WebSocket. Repeating the confirmation returned the original receipt and left the new task count at one. A direct check in Neon PostgreSQL matched the document revision, task title, assignee, workspace, and receipt. |
| Workspace isolation | The other workspace’s lists excluded the shared document and task. After revocation, a request for the same document returned HTTP 200 for the workspace owner and HTTP 404 for the former editor. |

The [November 28 deployment notes](https://github.com/thunderxu7-sketch/cospace/blob/7514d4cd1e707bfd97f2522182519aa4ba29ee6a/docs/PILOT.md) record the first run. The [Playwright acceptance test](https://github.com/thunderxu7-sketch/cospace/blob/7514d4cd1e707bfd97f2522182519aa4ba29ee6a/tests/pilot/acceptance.spec.ts) shows how to reproduce the collaboration, confirmation, and access checks in a test environment.
