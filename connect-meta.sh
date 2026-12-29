#!/usr/bin/env bash
# Point Meta's WhatsApp webhook at the deployed bridge. Run in Google Cloud Shell after deploy.sh:
#   bash connect-meta.sh        first app (KF Group Messaging) and its test account
#   bash connect-meta.sh 2      second app (KF Business Messaging); accounts are added on the /connect page
# Keys go from Secret Manager to Meta on stdin; nothing secret is printed.
set -euo pipefail
PROJECT=kf-whatsapp-bridge
REGION=asia-south1
APP_ID=1440334080985489; SECRET=APP_SECRET
[ "${1:-}" = 2 ] && { APP_ID=1644634773653779; SECRET=APP_SECRET_2; }
WABA_ID=${WABA_ID:-2670860263327082}   # test WhatsApp account
GRAPH=https://graph.facebook.com/v25.0
key() { gcloud secrets versions access latest --project $PROJECT --secret="$1" | tr -d '[:space:]'; }

URL=$(gcloud run services describe kf-whatsapp-bridge --project $PROJECT --region $REGION --format='value(status.url)')
echo "Health:";  curl -sS "$URL/health"; echo
echo "Set webhook on the app:"
curl -sS -X POST "$GRAPH/$APP_ID/subscriptions" -K - <<EOF
data-urlencode = "object=whatsapp_business_account"
data-urlencode = "callback_url=$URL/webhook"
data-urlencode = "fields=messages,smb_message_echoes,account_update,history"
data-urlencode = "verify_token=$(key VERIFY_TOKEN)"
data-urlencode = "access_token=$APP_ID|$(key $SECRET)"
EOF
echo
[ "${1:-}" = 2 ] && exit 0
echo "Subscribe the app to WhatsApp account $WABA_ID:"
curl -sS -X POST "$GRAPH/$WABA_ID/subscribed_apps" -K - <<EOF
header = "Authorization: Bearer $(key META_TOKEN)"
EOF
echo
echo "Numbers the token can see on that account:"
curl -sS "$GRAPH/$WABA_ID/phone_numbers?fields=id,display_phone_number,verified_name" -K - <<EOF
header = "Authorization: Bearer $(key META_TOKEN)"
EOF
echo
