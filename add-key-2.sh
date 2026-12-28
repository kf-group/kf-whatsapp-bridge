#!/usr/bin/env bash
# Save the second Meta app's App Secret without showing it, then redeploy and set that app's webhook.
#   CHAT_AUD=... ES_CONFIG_ID=... CONNECT_NUMBER=... bash add-key-2.sh
set -euo pipefail
cd "$(dirname "$0")"
K=
until [[ $K =~ ^[0-9a-f]{32}$ ]]; do
  read -rsp 'PASTE THE APP SECRET HERE, THEN PRESS ENTER (it stays hidden): ' K
  echo
  K=$(printf %s "$K" | tr -d '[:space:]')
  [[ $K =~ ^[0-9a-f]{32}$ ]] || echo "That is not an App Secret (32 letters and digits). Copy it again."
done
printf %s "$K" | gcloud secrets versions add APP_SECRET_2 --project kf-whatsapp-bridge --data-file=-
unset K
echo "KEY SAVED. Now updating, about 3 minutes."
bash deploy.sh </dev/null
bash connect-meta.sh 2
