# Aethlo sign-in: quick and dirty setup

One script does everything in `manual.md` that you actually need: SES, the Cognito pool, the `admins` group, your admin account, `.env.local`, the SST deploy, and the new URLs in `src/lambdaBackendUrls.ts`.

## Before you start

- The latest main of the repo (all patches applied).
- AWS CLI v2, recent enough to have `aws login` (update it if `aws login help` fails).
- Your AWS console user can deploy with SST and use `cognito-idp`, `sesv2` and `iam:CreateServiceLinkedRole`.
- Node 20+.

## Run it

Sign in with your AWS console account. A browser opens; pick the region `ap-southeast-1` if asked.

```bash
aws login
```

Then, from the repo root:

```bash
ADMIN_EMAIL=you@cmu.ac.th bash quickstart.sh
```

If you skip `aws login`, the script runs it for you. To use a named profile, run `aws login --profile myprofile` and add `AWS_PROFILE=myprofile` in front of the script.

The sign-in lasts up to 12 hours. SST can't read an `aws login` session by itself, so the script adds a small bridge profile (`default-aethlo`, or `<profile>-aethlo`) to `~/.aws/config` that hands SST fresh credentials. To deploy again later by hand, use the same bridge profile:

```bash
. ./.env.local
AWS_PROFILE=default-aethlo COGNITO_USER_POOL_ID="$VITE_USER_POOL_ID" COGNITO_CLIENT_ID="$VITE_USER_POOL_CLIENT_ID" npx sst deploy --stage staging
```

The script finds the pool by its name, `aethlo-users`, in AWS. Re-running it from any folder reuses that pool and never makes a second one. If it finds two, it stops and tells you which ones to clean up.

AWS emails you a verification link. Click it and the script carries on by itself. When it says **Done**, run `npm run dev` and sign in as that email. You get the code by email, and the settings icon (Manage Users, Project backups) shows because you're in `admins`. The app opens in Thai; switch with the globe button. For how to use the app, see the user manual ((i) button in the top bar, or `docs/user-manual.md`).

Optional overrides: `AWS_REGION` (default `ap-southeast-1`), `SENDER` (FROM address, default your admin email), `STAGE` (SST stage, default `staging`; use `STAGE=production` for the real one).

If the app builds on Amplify Hosting, add `VITE_USER_POOL_ID` and `VITE_USER_POOL_CLIENT_ID` to its environment variables. The script prints both values at the end.

## The dirty part

- **SES stays in its sandbox.** Codes only reach verified addresses. Adding someone in Manage Users sends them an SES verification link; they can sign in once they click it. To drop this step, request SES production access (manual.md, section 1b).
- No deletion protection, no custom password policy (no one uses passwords anyway).
- Old chats from before sign-in are hidden. Manual section 11c shows how to give them to one user, if you care.

## How long a sign-in lasts

- **30 minutes idle:** with no clicks, keys, touches or scrolling in any Aethlo tab, the app warns for one minute, then signs out.
- **8 hours at most:** from the moment the code was entered, however active. The refresh token lasts 8 hours (Cognito's default was 30 days, which is why people stayed signed in) and ID/access tokens 15 minutes. The Lambdas also refuse tokens from a sign-in older than 8 hours.
- **Log out** revokes the refresh token, and signs out every open tab of that browser. Turning a user off in Manage Users signs them out everywhere within 15 minutes.

`quickstart.sh` sets the token lifetimes. For a pool that is already set up, run only this, then redeploy the backend and rebuild the web app:

```bash
. ./.env.local
USER_POOL_ID="$VITE_USER_POOL_ID" CLIENT_ID="$VITE_USER_POOL_CLIENT_ID" AWS_PROFILE=default-aethlo bash docs/session-limits.sh
```

To change the limits, edit `IDLE_TIMEOUT_MS` and `MAX_SESSION_MS` in `src/components/sign-in/session-policy.ts`, `RefreshTokenValidity` in `docs/session-limits.sh`, and `SESSION_MAX_HOURS` (default 8) for the Lambdas, together. Cognito won't go below 1 hour for the refresh token.

## If something fails

- `ExpiredToken` or `AccessDenied` right after `aws login`: old access keys in `~/.aws/credentials` for the same profile win over the login. Delete them, or use a named profile.
- Session expired (after 12 hours): run `aws login` again.

## Undo

```bash
. ./.env.local
aws cognito-idp delete-user-pool --user-pool-id "$VITE_USER_POOL_ID" --region ap-southeast-1
```


## Add to SES list (only while SES is in its sandbox)
Manage Users does this for you: adding a user creates their SES email identity, so AWS emails them a verification link, and their row shows "Waiting for email verification" until they click it (with a "Resend link" button). Removing a user removes their identity (never the sender's). By hand, if you ever need it:
```bash
aws sesv2 create-email-identity --email-identity them@example.com --region ap-southeast-1 --profile default-aethlo
```
- Users need to click the verification link before codes can reach them.

## List users in SES list
```bash
aws sesv2 list-email-identities --region ap-southeast-1 --profile default-aethlo
```

## Intro videos (public S3 bucket)

The deploy also makes a public-read bucket, `IntroVideos`, for the two intro videos the sign-in page plays before anyone signs in. Keep nothing else in it: anyone can read it. It allows streaming (Range requests) and CORS from www.aethlo.site, aethlo.site and localhost:5173.

1. Deploy (the same command as above; use your stage) and note two outputs at the end, `introVideoBucket` and `introVideoBaseUrl`:

   ```bash
   . ./.env.local
   AWS_PROFILE=default-aethlo COGNITO_USER_POOL_ID="$VITE_USER_POOL_ID" COGNITO_CLIENT_ID="$VITE_USER_POOL_CLIENT_ID" npx sst deploy --stage staging
   ```

2. Upload the videos (from the folder that holds them) under `intro/`:

   ```bash
   BUCKET=<introVideoBucket from the deploy>
   for l in en th; do
     aws s3 cp "aethlo-intro-$l.mp4" "s3://$BUCKET/intro/aethlo-intro-$l.mp4" \
       --content-type video/mp4 --cache-control "public, max-age=86400" \
       --region ap-southeast-1 --profile default-aethlo
   done
   ```

3. Check that anyone can stream them. Both should print `HTTP/1.1 206 Partial Content`:

   ```bash
   BASE=<introVideoBaseUrl from the deploy>
   for l in en th; do curl -sI -H "Range: bytes=0-1" "$BASE/intro/aethlo-intro-$l.mp4" | head -1; done
   ```

4. Give the web app the base URL: `quickstart.sh` writes `VITE_INTRO_VIDEO_BASE_URL=<introVideoBaseUrl>` into `.env.local` for you (add it by hand if you deploy without the script). Add it to the Amplify Hosting environment variables for builds too. Until it is set, the sign-in page shows no video button.

To replace a video later, upload it again with the same name. Browsers may keep the old one for up to a day (the cache setting above).

