/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Cognito user pool id, e.g. ap-southeast-1_AbCdEf123 (manual.md, section 2). */
  readonly VITE_USER_POOL_ID: string;
  /** Cognito app client id (manual.md, section 4). */
  readonly VITE_USER_POOL_CLIENT_ID: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
