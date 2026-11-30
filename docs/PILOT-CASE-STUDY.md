# How two teammates turned meeting notes into one assigned task

In a CoSpace pilot session, two teammates wrote down two follow-ups. Only one was ready to assign. They needed a way to keep the original notes, check what the AI had understood, and agree on who would do the work.

Each teammate signed in from a separate test inbox. A workspace owner invited the other account to edit. They added their notes to the same document, and both contributions appeared in the saved second revision.

Groq suggested compiling pilot feedback and reviewing the invitation email template. Each suggestion came with a quote from the saved revision. At that point, the task list still looked exactly as it had before extraction.

The owner narrowed the first suggestion to “Compile feedback from the first team trial,” assigned it to the invited editor, and confirmed it. The editor’s connected client received the task update over WebSocket. Retrying the confirmation returned the same receipt. Neon PostgreSQL held one new task, with the revised title, the chosen owner, and the correct workspace.

The team also checked what happened after the collaboration ended. Once the editor’s temporary membership was revoked, the owner could still open the document. The former editor received a 404 for that same document.

The pilot uses test accounts and sample meeting notes. The hosted sign-in page is public. On November 30, a third independent inbox received an invitation and a separate sign-in email. Its owner used both to enter the same workspace as an editor.

[Read the acceptance record](PILOT-ACCEPTANCE.md) · [Open the hosted pilot](https://cospace-pilot.onrender.com/)
