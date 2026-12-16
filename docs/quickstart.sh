#!/usr/bin/env bash
# Aethlo sign-in: quick and dirty setup, in one go.
# Run from the repo root, after the patches are applied:
#
#   ADMIN_EMAIL=you@cmu.ac.th bash quickstart.sh
#
# It verifies your email in SES, creates the Cognito pool, client, `admins`
# group and your admin account, writes .env.local, deploys the backend with
# SST and puts the new Function URLs in src/lambdaBackendUrls.ts.
# Safe to re-run from anywhere: it finds the pool by name (aethlo-users) in
# AWS and reuses it, so it never makes a second one.
#
# AWS credentials come from `aws login` (CLI v2 browser sign-in). If you are
# not signed in yet, the script runs `aws login` for you. Use AWS_PROFILE to
# pick a profile other than "default".
set -euo pipefail

# Work from the repo root (the folder with sst.config.ts), wherever the script
# lives (e.g. docs/) and wherever it is run from.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
while [ ! -f "$ROOT/sst.config.ts" ] && [ "$ROOT" != / ]; do ROOT="$(dirname "$ROOT")"; done
[ -f "$ROOT/sst.config.ts" ] || { echo "Can't find the repo root (no sst.config.ts above the script)." >&2; exit 1; }
cd "$ROOT"
POOL_NAME=aethlo-users

: "${ADMIN_EMAIL:?Set ADMIN_EMAIL, e.g. ADMIN_EMAIL=you@cmu.ac.th bash quickstart.sh}"
export AWS_REGION="${AWS_REGION:-ap-southeast-1}"
SENDER="${SENDER:-$ADMIN_EMAIL}"     # the address the codes come from
STAGE="${STAGE:-staging}"         # SST stage to deploy
aws() { command aws --region "$AWS_REGION" "$@"; }

# 0. Credentials from `aws login`. SST's deploy engine (Pulumi) can't read
# `aws login` sessions directly, so we add a bridge profile that asks the CLI
# for fresh credentials each time (credential_process), and use it everywhere.
LOGIN_PROFILE="${AWS_PROFILE:-default}"
unset AWS_PROFILE AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
if ! aws sts get-caller-identity --profile "$LOGIN_PROFILE" >/dev/null 2>&1; then
  aws login --profile "$LOGIN_PROFILE"
fi
BRIDGE_PROFILE="${LOGIN_PROFILE}-aethlo"
command aws configure set credential_process \
  "aws configure export-credentials --profile $LOGIN_PROFILE --format process" --profile "$BRIDGE_PROFILE"
command aws configure set region "$AWS_REGION" --profile "$BRIDGE_PROFILE"
export AWS_PROFILE="$BRIDGE_PROFILE"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
echo "Using AWS account $ACCOUNT_ID (signed in via aws login, profile $LOGIN_PROFILE)"

# 1. SES: verify the sender (and the admin, since SES starts in its sandbox).
for addr in $(printf '%s\n%s\n' "$SENDER" "$ADMIN_EMAIL" | sort -u); do
  aws sesv2 get-email-identity --email-identity "$addr" >/dev/null 2>&1 \
    || aws sesv2 create-email-identity --email-identity "$addr" >/dev/null
  echo "Waiting for you to click the AWS verification link sent to $addr ..."
  until [ "$(aws sesv2 get-email-identity --email-identity "$addr" \
      --query VerifiedForSendingStatus --output text)" = "True" ]; do sleep 10; done
done

# 2. Cognito pool, web client, admins group, admin user. Every step looks in
# AWS first and only creates what is missing.
POOL_IDS=$(aws cognito-idp list-user-pools --max-results 60 \
  --query "UserPools[?Name=='$POOL_NAME'].Id" --output text)
set -- $POOL_IDS
if [ $# -gt 1 ]; then
  echo "There are $# pools named $POOL_NAME in $AWS_REGION: $*" >&2
  echo "Keep one and delete the others, then run this again:" >&2
  echo "  aws cognito-idp delete-user-pool --region $AWS_REGION --user-pool-id <id-to-delete>" >&2
  exit 1
elif [ $# -eq 1 ]; then
  USER_POOL_ID=$1
  echo "Reusing pool $USER_POOL_ID"
else
  USER_POOL_ID=$(aws cognito-idp create-user-pool --query UserPool.Id --output text --cli-input-json "{
    \"PoolName\": \"$POOL_NAME\",
    \"UserPoolTier\": \"ESSENTIALS\",
    \"UsernameAttributes\": [\"email\"],
    \"UsernameConfiguration\": { \"CaseSensitive\": false },
    \"AutoVerifiedAttributes\": [\"email\"],
    \"AdminCreateUserConfig\": { \"AllowAdminCreateUserOnly\": true },
    \"MfaConfiguration\": \"OFF\",
    \"Policies\": { \"SignInPolicy\": { \"AllowedFirstAuthFactors\": [\"PASSWORD\", \"EMAIL_OTP\"] } },
    \"EmailConfiguration\": {
      \"EmailSendingAccount\": \"DEVELOPER\",
      \"SourceArn\": \"arn:aws:ses:$AWS_REGION:$ACCOUNT_ID:identity/$SENDER\",
      \"From\": \"Aethlo <$SENDER>\"
    },
    \"AccountRecoverySetting\": { \"RecoveryMechanisms\": [{ \"Name\": \"admin_only\", \"Priority\": 1 }] }
  }")
  echo "Created pool $USER_POOL_ID"
fi

CLIENT_ID=$(aws cognito-idp list-user-pool-clients --user-pool-id "$USER_POOL_ID" --max-results 60 \
  --query "UserPoolClients[?ClientName=='aethlo-web'] | [0].ClientId" --output text)
if [ -z "$CLIENT_ID" ] || [ "$CLIENT_ID" = None ]; then
  CLIENT_ID=$(aws cognito-idp create-user-pool-client --user-pool-id "$USER_POOL_ID" \
    --client-name aethlo-web --no-generate-secret \
    --explicit-auth-flows ALLOW_USER_AUTH ALLOW_REFRESH_TOKEN_AUTH \
    --prevent-user-existence-errors LEGACY \
    --query UserPoolClient.ClientId --output text)
  echo "Created client $CLIENT_ID"
fi
# Sign-in lifetime: tokens 15 minutes, a sign-in renewable for 8 hours at most
# (Cognito's default is 30 days). Also fixes clients made by older versions.
USER_POOL_ID="$USER_POOL_ID" CLIENT_ID="$CLIENT_ID" bash docs/session-limits.sh

aws cognito-idp get-group --user-pool-id "$USER_POOL_ID" --group-name admins >/dev/null 2>&1 \
  || aws cognito-idp create-group --user-pool-id "$USER_POOL_ID" --group-name admins >/dev/null
aws cognito-idp admin-get-user --user-pool-id "$USER_POOL_ID" --username "$ADMIN_EMAIL" >/dev/null 2>&1 \
  || aws cognito-idp admin-create-user --user-pool-id "$USER_POOL_ID" --username "$ADMIN_EMAIL" \
       --user-attributes Name=email,Value="$ADMIN_EMAIL" Name=email_verified,Value=true \
       --message-action SUPPRESS >/dev/null
aws cognito-idp admin-add-user-to-group --user-pool-id "$USER_POOL_ID" \
  --username "$ADMIN_EMAIL" --group-name admins
echo "Pool $USER_POOL_ID, client $CLIENT_ID, admin $ADMIN_EMAIL"

# 3. Web app config (.env.local), keeping any other lines already there.
touch .env.local
grep -v '^VITE_USER_POOL_' .env.local > .env.local.tmp || true
printf 'VITE_USER_POOL_ID=%s\nVITE_USER_POOL_CLIENT_ID=%s\n' "$USER_POOL_ID" "$CLIENT_ID" >> .env.local.tmp
mv .env.local.tmp .env.local

# 4. Backend: deploy, then copy the three Function URLs into the app.
npm install
# The patched sst.config.ts defines a UserAdmin function. Without it the deploy
# "works" but Manage Users has no backend, so stop early.
grep -q '"UserAdmin"' sst.config.ts || {
  echo "sst.config.ts has no UserAdmin function: apply the patches (or copy sst.config.ts from aethlo-signin/) first." >&2
  exit 1
}
COGNITO_USER_POOL_ID="$USER_POOL_ID" COGNITO_CLIENT_ID="$CLIENT_ID" \
  npx sst deploy --stage "$STAGE" 2>&1 | tee .sst-deploy.log
# Take the URLs from the deploy's printed outputs (SST 4 doesn't always write
# .sst/outputs.json).
node -e '
  const fs = require("fs");
  const log = fs.readFileSync(".sst-deploy.log", "utf8").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const f = "src/lambdaBackendUrls.ts";
  let s = fs.readFileSync(f, "utf8");
  const missing = [];
  for (const [key, out] of [["kgReasoningHandler", "api"], ["chatHistory", "chatHistory"], ["userAdmin", "userAdmin"]]) {
    const m = log.match(new RegExp("^\\s*" + out + ":\\s*(https://\\S+)", "m"));
    if (!m) { missing.push(out); continue; }
    s = s.replace(new RegExp(key + ": \x27[^\x27]*\x27"), key + ": \x27" + m[1] + "\x27");
  }
  fs.writeFileSync(f, s);
  if (missing.length) { console.error("No URL found in the deploy output for: " + missing.join(", ")); process.exit(1); }
  console.log("Updated src/lambdaBackendUrls.ts");
'
# The intro-video bucket's public URL, for the sign-in page's video button.
VIDEO_BASE=$(sed 's/\x1b\[[0-9;]*[A-Za-z]//g' .sst-deploy.log | sed -n 's/^[[:space:]]*introVideoBaseUrl:[[:space:]]*\(https:[^[:space:]]*\).*/\1/p' | tail -1)
if [ -n "$VIDEO_BASE" ]; then
  grep -v '^VITE_INTRO_VIDEO_BASE_URL=' .env.local > .env.local.tmp || true
  printf 'VITE_INTRO_VIDEO_BASE_URL=%s\n' "$VIDEO_BASE" >> .env.local.tmp
  mv .env.local.tmp .env.local
fi

cat <<EOF

Done. Pool: $USER_POOL_ID   Client: $CLIENT_ID
- Run the app with: npm run dev   then sign in as $ADMIN_EMAIL.
- If the app is built on Amplify Hosting, add these two environment variables there too:
    VITE_USER_POOL_ID=$USER_POOL_ID
    VITE_USER_POOL_CLIENT_ID=$CLIENT_ID
    VITE_INTRO_VIDEO_BASE_URL=${VIDEO_BASE:-<introVideoBaseUrl from the deploy>}
- Upload the intro videos: docs/quickstart.md, "Intro videos".
EOF
