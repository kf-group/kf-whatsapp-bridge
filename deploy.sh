#!/usr/bin/env bash
# KF WhatsApp Bridge – deploy to Cloud Run. Run in Google Cloud Shell (as sales@kfsons.com):
#   bash deploy.sh
# Safe to run again: it only creates what is missing and redeploys the code.
set -euo pipefail
PROJECT=kf-whatsapp-bridge
REGION=asia-south1
SERVICE=kf-whatsapp-bridge
SA=kf-bridge@${PROJECT}.iam.gserviceaccount.com
LEDGER_ID=18PMXUzfN_KcZ2z5pgtuE7k9G_CBBK_5dH_8M4-1bMrw

gcloud config set project $PROJECT >/dev/null
echo "== Turning on the Google Cloud services the bridge needs"
gcloud services enable run.googleapis.com secretmanager.googleapis.com sheets.googleapis.com \
  cloudbuild.googleapis.com artifactregistry.googleapis.com cloudscheduler.googleapis.com

echo "== Service account"
gcloud iam service-accounts describe $SA >/dev/null 2>&1 || \
  gcloud iam service-accounts create kf-bridge --display-name "KF WhatsApp Bridge"

echo "== Secrets"
for S in VERIFY_TOKEN META_TOKEN APP_SECRET APP_SECRET_2 WA_NUMBER_TOKENS TATA_TOKEN CALL_SECRET; do
  gcloud secrets describe $S >/dev/null 2>&1 || gcloud secrets create $S --replication-policy=automatic >/dev/null
  gcloud secrets add-iam-policy-binding $S --member=serviceAccount:$SA --role=roles/secretmanager.secretAccessor >/dev/null
done
# the bridge itself keeps the key of each number that is linked on the /connect page here
gcloud secrets add-iam-policy-binding WA_NUMBER_TOKENS --member=serviceAccount:$SA --role=roles/secretmanager.secretVersionAdder >/dev/null
# this random key is generated here; nobody needs to type it
for S in VERIFY_TOKEN; do
  if ! gcloud secrets versions list $S --filter=state=enabled --format='value(name)' | grep -q .; then
    openssl rand -hex 24 | tr -d '\n' | gcloud secrets versions add $S --data-file=- >/dev/null
  fi
done
MISSING=""
for S in META_TOKEN APP_SECRET; do
  gcloud secrets versions list $S --filter=state=enabled --format='value(name)' | grep -q . || MISSING="$MISSING $S"
done
if [ -n "$MISSING" ]; then
  echo
  echo "STOP: add a value for:$MISSING"
  echo "  Console > Security > Secret Manager > (secret) > + New version > paste > Add new version"
  echo "Then run:  bash deploy.sh   again."
  exit 0
fi

# Which Meta app links the number on the /connect page. Meta refuses an app of the business that owns the number, so:
#   790, 723 (owned by kfGo)      second app, KF Business Messaging, owned by KF Securities (default)
#   704 (owned by KF Securities)  first app, KF Group Messaging, owned by kfGo:  CONNECT_APP=1
SECRETS=META_TOKEN=META_TOKEN:latest,APP_SECRET=APP_SECRET:latest,VERIFY_TOKEN=VERIFY_TOKEN:latest
case "${CONNECT_NUMBER:-}:${CONNECT_APP:-2}" in
  919633444704:2) echo "STOP: 704 needs CONNECT_APP=1"; exit 1;;
  919633444790:1|919633444723:1) echo "STOP: 790 and 723 need the second app, leave CONNECT_APP out"; exit 1;;
  *:1|*:2) ;;
  *) echo "STOP: CONNECT_APP is 1 or 2"; exit 1;;
esac
if [ "${CONNECT_APP:-2}" = 1 ]; then
  CONNECT_APP_ID=1440334080985489
  SECRETS=$SECRETS,CONNECT_APP_SECRET=APP_SECRET:latest
  gcloud secrets versions list APP_SECRET_2 --filter=state=enabled --format='value(name)' | grep -q . && SECRETS=$SECRETS,APP_SECRET_2=APP_SECRET_2:latest
elif gcloud secrets versions list APP_SECRET_2 --filter=state=enabled --format='value(name)' | grep -q .; then
  CONNECT_APP_ID=1644634773653779
  SECRETS=$SECRETS,APP_SECRET_2=APP_SECRET_2:latest,CONNECT_APP_SECRET=APP_SECRET_2:latest
else
  CONNECT_APP_ID=1644634773653779
  echo "Note: APP_SECRET_2 has no value yet, so the connect page stays off."
fi

# Phone calls (Tata Smartflo) stay off until both have a value.
HAS_CALLS=yes
for S in TATA_TOKEN CALL_SECRET; do
  gcloud secrets versions list $S --filter=state=enabled --format='value(name)' | grep -q . || HAS_CALLS=
done
if [ -n "$HAS_CALLS" ]; then SECRETS=$SECRETS,TATA_TOKEN=TATA_TOKEN:latest,CALL_SECRET=CALL_SECRET:latest
else echo "Note: TATA_TOKEN or CALL_SECRET has no value yet, so phone calls stay off."; fi

echo "== Deploying (2-4 minutes)"
gcloud run deploy $SERVICE --source . --region $REGION --service-account $SA \
  --allow-unauthenticated --max-instances 1 --min-instances 0 --memory 512Mi --cpu-throttling \
  --set-env-vars LEDGER_ID=$LEDGER_ID,GRAPH_VERSION=v25.0,SCHEDULER_SA=$SA,ES_CONFIG_ID=${ES_CONFIG_ID:-},CONNECT_NUMBER=${CONNECT_NUMBER:-},CONNECT_APP_ID=$CONNECT_APP_ID,NUMBER_TOKENS_SECRET=projects/$PROJECT/secrets/WA_NUMBER_TOKENS,CHAT_AUD=${CHAT_AUD:-},CHAT_USER=ops@kfsecurities.com \
  --set-secrets $SECRETS \
  --quiet

URL=$(gcloud run services describe $SERVICE --region $REGION --format='value(status.url)')

echo "== Every minute: send the queued messages"
ACTION=create
gcloud scheduler jobs describe kf-bridge-sweep --location $REGION >/dev/null 2>&1 && ACTION=update
gcloud scheduler jobs $ACTION http kf-bridge-sweep --location $REGION --schedule '* * * * *' \
  --uri "$URL/sweep" --http-method POST --attempt-deadline 60s \
  --oidc-service-account-email $SA --oidc-token-audience kf-whatsapp-bridge --quiet >/dev/null
echo
echo "================ DONE ================"
echo "Bridge URL      : $URL"
echo "Health check    : $URL/health"
echo "Meta webhook URL: $URL/webhook"
echo "Share KF Ledger (Editor) with: $SA"
