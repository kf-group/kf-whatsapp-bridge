# KF WhatsApp Bridge

Connects the Meta WhatsApp Cloud API to KF Ledger.

- Customer messages a KF WhatsApp number → a **WA Message** row (direction In) is added, linked to the customer's open **Lead** (or a new Lead is created: source "WhatsApp", status "Follow-up", assigned to the number's `assign_to`).
- Team adds a **WA Message** row (direction Out) in KF Ledger → with status "queued" → Cloud Scheduler calls `/sweep` every minute → the message goes out and the row gets its `wamid` and status (sending → sent → delivered → read, or failed + error). A row left on "sending" means the result is unknown; check before sending again. Do not use an AppSheet webhook step: the Workspace policy blocks it and the whole app stops loading.
- Replies typed on the phone app (coexistence numbers) are recorded too (sent_by "Phone app").

Lead matching: last 10 digits of the phone vs Lead `contact`. An open lead is reused if it is under 30 days old (7 days for existing customers). Existing customers are recognised from Customer `contact`.

Templates: set `template_id`; put the template's variables in `body` separated by `|`.

Media: stored as `meta-media:<id>` for now (download/Drive copy is a later step).

## Deploy
Google Cloud Shell, project `kf-whatsapp-bridge`: `bash deploy.sh` (see comments in the script).
Secrets live only in Secret Manager: META_TOKEN (system-user token), APP_SECRET (Meta app secret), VERIFY_TOKEN (generated).
Share the KF Ledger sheet with `kf-bridge@kf-whatsapp-bridge.iam.gserviceaccount.com` as Editor.
