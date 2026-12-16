#!/usr/bin/env bash
# Aethlo sign-in lifetime: sets the Cognito web app client's token lifetimes.
#
#   USER_POOL_ID=ap-southeast-1_xxx CLIENT_ID=xxx bash docs/session-limits.sh
#
# ID and access tokens last 15 minutes and the refresh token 8 hours, so a
# sign-in can't be renewed for longer than 8 hours (Cognito's default is 30
# days, which kept people signed in for a month). Token revocation stays on,
# so Log out kills the refresh token at once. quickstart.sh runs this for you.
#
# update-user-pool-client resets every setting it isn't given, so this sends
# the client's current settings back with only the lifetimes changed. Safe to
# re-run. Keep the 8 hours in step with MAX_SESSION_MS in
# src/components/sign-in/session-policy.ts and SESSION_MAX_HOURS in
# packages/kg-reasoning/auth.ts.
set -euo pipefail
: "${USER_POOL_ID:?Set USER_POOL_ID}"
: "${CLIENT_ID:?Set CLIENT_ID}"
export AWS_REGION="${AWS_REGION:-${USER_POOL_ID%%_*}}"

TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
aws cognito-idp describe-user-pool-client --region "$AWS_REGION" \
  --user-pool-id "$USER_POOL_ID" --client-id "$CLIENT_ID" \
  --query UserPoolClient --output json > "$TMP"
node -e '
  const fs = require("fs");
  const f = process.argv[1];
  const c = JSON.parse(fs.readFileSync(f, "utf8"));
  // Keep only what update-user-pool-client accepts: describe also returns
  // read-only fields (ClientSecret, CreationDate, ClientType, ...) it refuses.
  const allowed = ["UserPoolId", "ClientId", "ClientName", "RefreshTokenValidity", "AccessTokenValidity",
    "IdTokenValidity", "TokenValidityUnits", "ReadAttributes", "WriteAttributes", "ExplicitAuthFlows",
    "SupportedIdentityProviders", "CallbackURLs", "LogoutURLs", "DefaultRedirectURI", "AllowedOAuthFlows",
    "AllowedOAuthScopes", "AllowedOAuthFlowsUserPoolClient", "AnalyticsConfiguration",
    "PreventUserExistenceErrors", "EnableTokenRevocation", "EnablePropagateAdditionalUserContextData",
    "AuthSessionValidity", "RefreshTokenRotation"];
  for (const k of Object.keys(c)) if (!allowed.includes(k)) delete c[k];
  Object.assign(c, {
    AccessTokenValidity: 15,
    IdTokenValidity: 15,
    RefreshTokenValidity: 8,
    TokenValidityUnits: { AccessToken: "minutes", IdToken: "minutes", RefreshToken: "hours" },
    EnableTokenRevocation: true,
  });
  fs.writeFileSync(f, JSON.stringify(c));
' "$TMP"
aws cognito-idp update-user-pool-client --region "$AWS_REGION" --cli-input-json "file://$TMP" \
  --query 'UserPoolClient.[IdTokenValidity,TokenValidityUnits.IdToken,RefreshTokenValidity,TokenValidityUnits.RefreshToken]' \
  --output text | awk '{ print "Client '"$CLIENT_ID"': tokens last " $1 " " $2 ", a sign-in at most " $3 " " $4 }'
