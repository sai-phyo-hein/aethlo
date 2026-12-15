/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Cognito user pool id, e.g. ap-southeast-1_AbCdEf123 (manual.md, section 2). */
  readonly VITE_USER_POOL_ID: string;
  /** Cognito app client id (manual.md, section 4). */
  readonly VITE_USER_POOL_CLIENT_ID: string;
  /**
   * Public base URL of the intro-video bucket (sst output introVideoBaseUrl),
   * e.g. https://xxx.s3.ap-southeast-1.amazonaws.com. Unset: no video button.
   */
  readonly VITE_INTRO_VIDEO_BASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
