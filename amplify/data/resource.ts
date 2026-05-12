import { type ClientSchema, a, defineData } from "@aws-amplify/backend";

// Define your data schema here
const schema = a.schema({
  // Add your models here
});

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: "apiKey",
    apiKeyAuthorizationMode: {
      expiresInDays: 30,
    },
  },
});
