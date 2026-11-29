/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  /** Set only by the E2E build so the test hook ships without shipping it to users. */
  readonly VITE_E2E?: string;
}
