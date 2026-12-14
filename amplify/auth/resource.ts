import { defineAuth } from '@aws-amplify/backend';

/**
 * Define and configure your auth resource
 * @see https://docs.amplify.aws/gen2/build-a-backend/auth
 *
 * Passwordless: people sign in with a one-time code sent to their email.
 * Email codes need the user pool to send email through Amazon SES.
 * Only predefined users: turn off self sign-up (adminCreateUserConfig.allowAdminCreateUserOnly)
 * and create each user yourself.
 */
export const auth = defineAuth({
  loginWith: {
    email: {
      otpLogin: true,
    },
  },
});
