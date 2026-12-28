# KF WhatsApp Bridge

Connects the Meta WhatsApp Cloud API to KF Ledger.

- Customer messages a KF WhatsApp number → a **WA Message** row (direction In) is added, linked to the customer's open **Lead** (or a new Lead is created: source "WhatsApp", status "Follow-up", assigned to the number's `assign_to`).
- Team adds a **WA Message** row (direction Out) in KF Ledger → with status "queued" → Cloud Scheduler calls `/sweep` every minute → the message goes out and the row gets its `wamid` and status (sending → sent → delivered → read, or failed + error). A row left on "sending" means the result is unknown; check before sending again. Do not use an AppSheet webhook step: the Workspace policy blocks it and the whole app stops loading.
- Replies typed on the phone app (coexistence numbers) are recorded too (sent_by "Phone app").

Lead matching: last 10 digits of the phone vs Lead `contact`. An open lead is reused if it is under 30 days old (7 days for existing customers). Existing customers are recognised from Customer `contact`.

Templates: set `template_id`; put the template's variables in `body` separated by `|`.

Media: stored as `meta-media:<id>` for now (download/Drive copy is a later step).

Outgoing phone-app messages never create a Lead; they are linked to an open one if it exists.

## Connect a phone-app number (coexistence)
`/connect` is off (404) until both values are given at deploy time, and it can connect only that one number:

`ES_CONFIG_ID=<configuration ID> CONNECT_NUMBER=919633444790 bash deploy.sh`

Do this only after Meta approves the app, and only with the owner's go-ahead for that number:
1. Meta app: publish it; create a Facebook Login for Business configuration (login variation WhatsApp Embedded Signup, product Cloud API); add the bridge address to Allowed domains and Valid OAuth redirect URIs.
2. Meta webhook fields: add `smb_message_echoes` and `account_update`. Leave `history` and `smb_app_state_sync` off: the bridge does not store old chats or contacts.
3. KF Ledger, WA Number: add the number with account, phone and `assign_to`, and leave `phone_number_id` empty. Leads: every new customer message creates one lead (company from WA Account, owner by lead routing, shown as Customer Waiting). Job seekers, drivers, partners, staff and people in Hiring never become leads. Set `mode` to `Log only` to stop lead creation for a number. Hiring_Pipeline must be shared (Viewer) with the bridge's service account.
4. Open `/connect` with the phone at hand. Afterwards run `bash deploy.sh` without the two values to switch the page off.

Meta refuses to link a number through an app of the number's own portfolio (error 3441170), so 790 and 723 are linked through the second app, KF Business Messaging (owned by KF Securities). Before the first use: put its app secret into Secret Manager as APP_SECRET_2, create its Facebook Login for Business configuration (Embedded Signup, token that never expires), run `ES_CONFIG_ID=<id> CONNECT_NUMBER=919633444790 CHAT_AUD=<id> bash deploy.sh` and then `bash connect-meta.sh 2`. The bridge keeps each linked number's key in the secret WA_NUMBER_TOKENS. The page asks Meta for contact and history sync because Meta requires that within 24 hours.

## Deploy
Google Cloud Shell, project `kf-whatsapp-bridge`: `bash deploy.sh` (see comments in the script).
Secrets live only in Secret Manager: META_TOKEN (system-user token), APP_SECRET (Meta app secret), VERIFY_TOKEN (generated).
Share the KF Ledger sheet with `kf-bridge@kf-whatsapp-bridge.iam.gserviceaccount.com` as Editor.
