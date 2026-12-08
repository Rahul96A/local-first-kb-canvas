/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Override the WebSocket sync base URL (default: same origin + /sync via the Vite proxy). */
  readonly VITE_SYNC_URL?: string
  /** Override the HTTP base URL used for the token endpoint (default: same origin). */
  readonly VITE_HTTP_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
