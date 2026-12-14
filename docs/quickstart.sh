#!/usr/bin/env bash
# Aethlo sign-in: quick and dirty setup, in one go.
# Run from the repo root, after the patches are applied:
#
#   ADMIN_EMAIL=you@cmu.ac.th bash quickstart.sh
#
# It verifies your email in SES, creates the Cognito pool, client, `admins`
# group and your admin account, writes .env.local, deploys the backend with
# SST and puts the new Function URLs in src/lambdaBackendUrls.ts.
# Safe to re-run: the pool ids are kept in .aethlo-pool.env.
set -euo pipefail

: "${ADMIN_EMAIL:?Set ADMIN_EMAIL, e.g. ADMIN_EMAIL=you@cmu.ac.th bash quickstart.sh}"
export AWS_REGION="${AWS_REGION:-ap-southeast-1}"
SENDER="${SENDER:-$ADMIN_EMAIL}"     # the address the codes come from
STAGE="${STAGE:-staging}"         # SST stage to deploy
aws() { command aws --region "$AWS_REGION" "$@"; }
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

# 1. SES: verify the sender (and the admin, since SES starts in its sandbox).
for addr in $(printf '%s\n%s\n' "$SENDER" "$ADMIN_EMAIL" | sort -u); do
  aws sesv2 get-email-identity --email-identity "$addr" >/dev/null 2>&1 \
    || aws sesv2 create-email-identity --email-identity "$addr" >/dev/null
  echo "Waiting for you to click the AWS verification link sent to $addr ..."
  until [ "$(aws sesv2 get-email-identity --email-identity "$addr" \
      --query VerifiedForSendingStatus --output text)" = "True" ]; do sleep 10; done
done

# 2. Cognito pool, web client, admins group, admin user.
if [ -f .aethlo-pool.env ]; then
  . ./.aethlo-pool.env
  echo "Reusing pool $USER_POOL_ID"
else
  USER_POOL_ID=$(aws cognito-idp create-user-pool --query UserPool.Id --output text --cli-input-json "{
    \"PoolName\": \"aethlo-users\",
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
  CLIENT_ID=$(aws cognito-idp create-user-pool-client --user-pool-id "$USER_POOL_ID" \
    --client-name aethlo-web --no-generate-secret \
    --explicit-auth-flows ALLOW_USER_AUTH ALLOW_REFRESH_TOKEN_AUTH \
    --prevent-user-existence-errors LEGACY \
    --query UserPoolClient.ClientId --output text)
  aws cognito-idp create-group --user-pool-id "$USER_POOL_ID" --group-name admins >/dev/null
  aws cognito-idp admin-create-user --user-pool-id "$USER_POOL_ID" --username "$ADMIN_EMAIL" \
    --user-attributes Name=email,Value="$ADMIN_EMAIL" Name=email_verified,Value=true \
    --message-action SUPPRESS >/dev/null
  aws cognito-idp admin-add-user-to-group --user-pool-id "$USER_POOL_ID" \
    --username "$ADMIN_EMAIL" --group-name admins
  printf 'USER_POOL_ID=%s\nCLIENT_ID=%s\n' "$USER_POOL_ID" "$CLIENT_ID" > .aethlo-pool.env
  echo "Created pool $USER_POOL_ID, client $CLIENT_ID, admin $ADMIN_EMAIL"
fi

# 3. Web app config (.env.local), keeping any other lines already there.
touch .env.local
grep -v '^VITE_USER_POOL_' .env.local > .env.local.tmp || true
printf 'VITE_USER_POOL_ID=%s\nVITE_USER_POOL_CLIENT_ID=%s\n' "$USER_POOL_ID" "$CLIENT_ID" >> .env.local.tmp
mv .env.local.tmp .env.local

# 4. Backend: deploy, then copy the three Function URLs into the app.
npm install
COGNITO_USER_POOL_ID="$USER_POOL_ID" COGNITO_CLIENT_ID="$CLIENT_ID" npx sst deploy --stage "$STAGE"
node -e '
  const fs = require("fs");
  const o = JSON.parse(fs.readFileSync(".sst/outputs.json", "utf8"));
  const f = "src/lambdaBackendUrls.ts";
  let s = fs.readFileSync(f, "utf8");
  for (const [key, out] of [["kgReasoningHandler", "api"], ["chatHistory", "chatHistory"], ["userAdmin", "userAdmin"]]) {
    s = s.replace(new RegExp(key + ": \x27[^\x27]*\x27"), key + ": \x27" + o[out] + "\x27");
  }
  fs.writeFileSync(f, s);
'

cat <<EOF

Done. Pool: $USER_POOL_ID   Client: $CLIENT_ID
- Run the app with: npm run dev   then sign in as $ADMIN_EMAIL.
- If the app is built on Amplify Hosting, add these two environment variables there too:
    VITE_USER_POOL_ID=$USER_POOL_ID
    VITE_USER_POOL_CLIENT_ID=$CLIENT_ID
EOF
