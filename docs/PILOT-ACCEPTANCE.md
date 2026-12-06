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

## November 30, 2026 · Database isolation

The pilot connects to Neon PostgreSQL 16.16 as `cospace_runtime`. The migration owner uses a separate login. Both `documents` and `tasks` have forced row-level security (RLS). Each authenticated request sets its workspace inside the database transaction. PostgreSQL compares each row’s workspace with that setting on reads and writes.

| Check on Neon | Observed result |
| --- | --- |
| Runtime identity | The login and effective role both reported `cospace_runtime`. It owns neither table, has no superuser or RLS bypass privilege, and PostgreSQL reported active RLS on both tables. |
| Missing workspace filter | With a known document and task in each team, the same connection executed `SELECT workspace_id, count(*) FROM documents GROUP BY workspace_id` and the equivalent task query. In A, both returned only A. In B, both returned only B. |
| Connection reuse | Each query returned zero rows before setting a workspace, after rollback, and after committing a subsequent scoped transaction. |
| Cross-workspace writes | In each direction, inserting into the other team’s workspace failed with SQLSTATE `42501` for both tables. The acceptance transaction rolled back all fixture rows. |

Render marked release `e399e27` live and its startup log reported `Workspace RLS active` with `databaseRole=cospace_runtime`. After deployment, both existing test accounts loaded their own workspace and “My tasks” page over HTTPS. The same saved document and task each returned HTTP 200 in their owning workspace and HTTP 404 in the other. The public readiness check returned HTTP 200.

The database trusts the workspace supplied by the authenticated server. The SQL check covers a missing query predicate. The local two-account Playwright run also exercised collaborative editing, AI review, confirmation, task sync and membership revocation with a restricted application login and test email and model providers. [Isolation check](https://github.com/thunderxu7-sketch/cospace/blob/e399e278feefcbed650cc68573d82f8aeb6ad5c5/scripts/check-workspace-rls.ts) · [Migration and policies](https://github.com/thunderxu7-sketch/cospace/blob/e399e278feefcbed650cc68573d82f8aeb6ad5c5/server/migrations/003-workspace-rls.sql)

### Query plan for “My tasks”

`GET /api/tasks?assignee=me&limit=30` fetches 31 rows in descending creation-time and ID order. The extra row tells the client whether another page exists. On the same Neon instance and runtime login, a session-local task table contained 131,072 synthetic rows across 32 workspaces and 64 assignees. The selected pair had 64 matches. The table used the live task policy, forced RLS and the existing task indexes. Both runs returned the same 31 IDs in the same order.

| EXPLAIN ANALYZE, first page | Existing indexes | Added (workspace_id, assignee, created_at DESC, id DESC) |
| --- | --- | --- |
| Plan | Combine the workspace and assignee indexes with a bitmap AND, fetch 64 matching rows, then use a top-N sort | Ordered composite index scan, stop at 31 rows |
| Median execution time | 0.607 ms | 0.129 ms |
| Local buffer hits at the root | 108 | 34 |

Each figure is the median of five executions following one warm-up per configuration. The timings measure database execution on synthetic data. Both representative plans recorded zero local block reads. The benchmark used a temporary table and rolled back at the end. [Full median plans and five timings](evidence/2026-11-30-task-list-explain.json) · [Reproducible benchmark](https://github.com/thunderxu7-sketch/cospace/blob/e399e278feefcbed650cc68573d82f8aeb6ad5c5/scripts/bench-task-list.ts)

## Third-inbox invitation and sign-in

On November 30, 2026, a workspace owner invited a third, independently authenticated test mailbox as an editor through the [public CoSpace pilot](https://cospace-pilot.onrender.com/). The mailbox started empty and had a different account ID from each of the two earlier test inboxes. The live service used Brevo Free with a verified sender. The two messages arrived from Brevo’s shared sending domain. Times below are Beijing time (UTC+8).

| Message received | What the recipient did | Result on the hosted service |
| --- | --- | --- |
| 14:42:34 · **加入 CoSpace 工作区** (workspace invitation) | Opened the HTTPS link from the message and confirmed the invitation. | At 14:43:17 the account opened the invited workspace with the editor role. Signing out then made the workspace endpoint return HTTP 401. |
| 14:43:27 · **登录 CoSpace** (sign-in) | Requested a new sign-in link from the public page in a fresh browser session, then opened the second message and confirmed sign-in. | At 14:43:51 the same account returned to the same workspace as an editor. Its workspace list contained only that workspace. |

The inbox supplied two distinct message IDs. Neon contained one redeemed invitation and one redeemed login link for the same user and workspace, with an active editor membership. First-time participants can now receive an administrator’s invitation beyond the original two sandbox recipients. The current free plan allows 300 sends per day. [Hosted release](https://github.com/thunderxu7-sketch/cospace/commit/0e783af116b6df19ecdf57fc7866decfafbcc47f) · [Brevo Free limits](https://help.brevo.com/hc/en-us/articles/208580669-FAQs-What-are-the-limits-of-the-Free-plan)

## Third member collaboration and live task delivery

On November 30, 2026, the owner and the editor from the third-inbox invitation opened the public pilot in separate Chromium sessions. The editor used a fresh email sign-in link. They worked in the same trial workspace with sample notes. Times below are Beijing time (UTC+8).

| Step | What the two participants saw |
| --- | --- |
| Co-edit the notes | The owner wrote “管理员负责复核试用邀请的权限设置。” The editor saw it and added “第三位成员负责整理首次登录的问题清单。” The owner saw the addition. Reading the saved document back at 14:52:58 showed both contributions in revision 2. |
| Extract action items | Groq (`openai/gpt-oss-20b`) proposed two tasks, one for each sentence, with a verbatim quote from the saved notes. The editor’s workspace still contained the same three task IDs. |
| Review and assign | The owner selected the second proposal, changed its title from **整理首次登录问题清单** to **整理首登问题并附复现步骤** (“List first-login issues and include steps to reproduce”), and assigned it to **CoSpace 第三邮箱验收**, the invited editor. The first proposal stayed unselected. |
| Receive the task | Before confirmation, the editor had the task list open and filtered to the revised title. It showed no matching row. After confirmation, the row appeared on that same page, with the editor selected as assignee. The editor’s “My tasks” API response also included its ID. |

The owner’s browser sent the confirmation at **14:53:03.854**. The editor’s browser received the task event for that AI run at **14:53:04.411** (+557 ms). By **14:53:05.204** (+1.350 s), the browser check had verified the visible task row and its selected assignee. The editor never refreshed or navigated during this interval. These timings describe this single run.

![The assigned task row on the third member’s open task page](evidence/2026-11-30-third-member-task.png)

A read-only Neon query using the application role matched the source document and revision to the owner’s applied AI run. The confirmation receipt, stored task and editor’s task list agreed on the task ID. The database contained exactly one task and one task event for this run. The workspace task count rose from three to four.

## December 6, 2026 · Signed task confirmation webhooks

This run used the pilot API on loopback, a disposable PostgreSQL 16 database, two workspace owners with separate sessions, and two HTTP receiver paths with different signing keys. The API connected as a non-owner runtime role with forced row-level security. Each workspace started with a saved document and a seeded AI proposal. The test submitted the human edits through the regular confirmation endpoint.

| Delivery to workspace A's receiver | Observed result |
| --- | --- |
| Attempts 1 and 2 | The receiver returned HTTP 503 twice. PostgreSQL recorded two attempts and a pending event. The test killed the API process that runs the sender and started a new process against the same database. |
| Attempt 3 | The new process sent the same event. The receiver verified its signature and committed one row. The test killed the sender again while the receiver was withholding its response. |
| Attempt 4 | After the delivery lease expired, the third process resent the same body and event ID. The receiver's unique key matched the existing row. It inserted zero rows and returned HTTP 204. CoSpace recorded the delivery as complete. |

All four requests passed independent HMAC verification. Reusing a signature after adding one byte to the body returned HTTP 401. Two concurrent confirmations returned identical receipts and produced one task and one outbox row. A forced outbox insertion failure in an earlier transaction rolled back the task as well.

Workspace B's owner received HTTP 404 when attempting to confirm A's proposal. B's receiver received zero requests for A. As a positive control, B then confirmed its own proposal and its receiver acknowledged that separate event with HTTP 204.

The run produced event `9b5edefa-9163-408d-99ac-c84792eddb54` for task `de8a26ba-4c4f-4d96-b044-9757b798d272`. The three successive sender process IDs were `66752`, `66757`, and `66786`. The [integration test](../tests/integration/task-webhook.test.mjs) reproduces the experiment with `COSPACE_PILOT_TEST_DATABASE_URL` set to an empty disposable PostgreSQL database and `npm run test:webhook`.

## December 6, 2026 · Public webhook delivery across a Render restart

Two synthetic workspaces had separate owners, sessions, HTTPS receiver paths and HMAC keys. Each started with a saved document and a pending test proposal. Confirmation went through the public pilot API. Neon applied migrations 005 and 006 before Render deployed commit `761efef`. The application's non-owner login had active outbox RLS and the required read/write grants. Times below are Beijing time (UTC+8).

| Workspace A delivery | Receiver observation | Rows inserted |
| --- | --- | ---: |
| 1 · 18:40:19.594 | Valid signature. Returned 503. | 0 |
| 2 · 18:40:22.567 | Valid signature. Returned 503 with a 150-second retry interval. Neon showed two attempts and a pending event. | 0 |
| 3 · 18:42:54.155 | After the Render restart, verified the same event and committed it. The receiver withheld its reply past the sender's five-second timeout. | 1 |
| 4 · 18:43:07.052 | Verified the same event again. Its unique key already existed. Returned 204. | 0 |

Render reported a successful restart between attempts 2 and 3. Its logs showed instance `qnj29` before the restart and `cw77k` starting at 18:40:57. The four accepted signatures covered identical body bytes and event ID `03b8f369-a343-4707-b26b-9acbeedb415e`. Resending the signed request with a single extra byte returned 401. Two simultaneous confirmations returned the same receipt. Neon held one confirmed A task and one delivered outbox row.

B's owner received 404 for A's confirmation. A runtime-role read in B without a workspace predicate returned zero outbox rows before B confirmed its own task. B's receiver received zero A requests and returned 204 for its own signed control event.

[Request timestamps and database results](evidence/2026-12-06-hosted-webhook.json) · [Release deployment](https://dashboard.render.com/web/srv-dc40d961egvs73evm440/deploys/dep-dcajlh7lk1mc73ah427g) · [Release CI](https://github.com/thunderxu7-sketch/cospace/actions/runs/47639083239)
