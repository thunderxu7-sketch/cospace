# From meeting notes to an assigned task

During a hosted CoSpace trial, two teammates edited the same meeting notes using separate test accounts. Groq proposed two follow-ups, each with a quote from the saved revision. The owner revised one to “Compile feedback from the first team trial,” assigned it to the invited editor, and confirmed it. The editor saw the task arrive over WebSocket. The other suggestion stayed a draft.

Repeating the confirmation returned the same receipt. PostgreSQL held one new task. Revoking the editor’s membership then closed their access to the notes. A third tester joined the workspace using invitation and sign-in emails delivered to a separate inbox.

## What the receiving system saw

On December 6, we confirmed a test task in workspace A on the public pilot. CoSpace saved the task and its outgoing webhook event in one PostgreSQL transaction. The receiver saw four deliveries.

1. The receiver returned **503** and wrote nothing.
2. It returned **503** again and requested a 150-second delay. PostgreSQL held the pending event and its next retry time when Render restarted the sender.
3. The new sender picked up the event when it was due. The receiver **committed one row**, then withheld its reply past the sender’s five-second timeout.
4. The sender retried with the same event ID and body. A unique key on `(destination, event_id)` made the duplicate insert a no-op. The receiver returned **204**, and CoSpace marked the event delivered.

The receiver verified all four HMAC signatures. When we changed one byte and reused the signature, it returned 401. Workspace B’s receiver received only its own test event.

[Four-delivery acceptance record](PILOT-ACCEPTANCE.md#december-6-2026--public-webhook-delivery-across-a-render-restart) · [Full pilot acceptance record](PILOT-ACCEPTANCE.md) · [Open the hosted pilot](https://cospace-pilot.onrender.com/)
