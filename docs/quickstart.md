# Aethlo sign-in: quick and dirty setup

One script does everything in `manual.md` that you actually need: SES, the Cognito pool, the `admins` group, your admin account, `.env.local`, the SST deploy, and the new URLs in `src/lambdaBackendUrls.ts`.

## Before you start

- The three patches are applied to the repo.
- AWS CLI v2 (recent) is signed in to the account with `npx sst deploy` rights, plus `cognito-idp`, `sesv2` and `iam:CreateServiceLinkedRole`.
- Node 20+.

## Run it

From the repo root:

```bash
ADMIN_EMAIL=you@cmu.ac.th bash quickstart.sh
```

AWS emails you a verification link. Click it and the script carries on by itself. When it says **Done**, run `npm run dev` and sign in as that email. You get the code by email, and the settings icon (Manage Users) shows because you're in `admins`.

Optional overrides: `AWS_REGION` (default `ap-southeast-1`), `SENDER` (FROM address, default your admin email), `STAGE` (SST stage, default `staging`; use `STAGE=production` for the real one).

If the app builds on Amplify Hosting, add `VITE_USER_POOL_ID` and `VITE_USER_POOL_CLIENT_ID` to its environment variables. The script prints both values at the end.

## The dirty part

- **SES stays in its sandbox.** Codes only reach verified addresses. Before someone you add in Manage Users can sign in, verify their email too: `aws sesv2 create-email-identity --email-identity them@cmu.ac.th --region ap-southeast-1`. They click the link AWS sends. To drop this step, request SES production access (manual.md, section 1b).
- No deletion protection, default token lifetimes, no custom password policy (no one uses passwords anyway).
- Old chats from before sign-in are hidden. Manual section 11c shows how to give them to one user, if you care.

## Undo

```bash
. ./.aethlo-pool.env
aws cognito-idp delete-user-pool --user-pool-id "$USER_POOL_ID" --region ap-southeast-1
```
