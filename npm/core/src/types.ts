// The `window.pilely` runtime declaration — the payload of this package.
// This is a typed description of the auth runtime loaded from
// `https://<apex>/~/client.js` (SPA standard §0). It is served centrally so
// a fix to the sign-in dance reaches every neoApp without a rebuild; the
// declaration below never reimplements any of it, it only types it.

/** Claims carried by the current token, read locally — no round trip. */
export interface PilelyClaims {
  /** the user's id — identity (handles are mutable, ids are not) */
  sub?: string;
  /** display handle, may be stale within the token's life */
  handle?: string;
  /** the app this token is scoped to */
  pile_id?: string;
  /** epoch SECONDS */
  exp?: number;
  /** the host this token may be used at */
  aud?: string;
}

/** Identity derived from the current token's claims. */
export interface PilelyUser {
  id: string | null;
  handle: string | null;
  app: string | null;
}

/**
 * The runtime object `client.js` assigns to `window.pilely`. Null when
 * signed out — INCLUDING on a public app's anonymous token, which is what
 * makes `user() === null` the reliable sign-in test on either an app that
 * mints anonymous tokens or a private app that never does (denied reads and
 * writes come back as uniform 404s on both, never 401s — never gate UI on a
 * status).
 */
export interface PilelyClient {
  /** Resolves once a sign-in callback (if any) has been consumed. */
  ready: Promise<boolean>;
  /** True on an app host (`<label>.pilely.app` / custom domain); false on the
   *  apex AND on loopback, so local dev takes the meta-tag path. */
  isAppOrigin(): boolean;
  apexOrigin(): string;
  /** Where the browser PAGES live — login, mint-authorize, logout. API calls never use this. */
  authOrigin(): string;
  user(): PilelyUser | null;
  claims(): PilelyClaims | null;
  token(): string | null;
  /** Data call carrying the token (cross-origin too); silently re-mints on 401. */
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  /** The app id declared by `<meta name="pilely-app">`, if any. */
  appId(): string | null;
  /** Start the sign-in dance. Navigates away.
   *
   *  The argument is a mint TARGET, not an app id: the runtime defaults to
   *  `location.host` on an app origin and falls back to the declared
   *  `<meta name="pilely-app">` id only off one. Pass a target to override. */
  signIn(target?: string): Promise<void>;
  signOut(): void;
  takeReturnPath(): string | null;
}

declare global {
  interface Window {
    pilely?: PilelyClient;
  }

  /** The one build-time variable this scope reads. Declared the way
   *  `vite/client` declares `ImportMetaEnv`, so the two merge cleanly in an
   *  app that loads both; outside Vite `import.meta.env` is absent at
   *  runtime and the read is guarded (see `isMockMode`). */
  interface ImportMetaEnv {
    readonly VITE_PILELY_MOCK?: string;
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }
}

/** The five managed services this scope has typed clients for. */
export type PilelyService =
  | "simple-db"
  | "simple-db-v3"
  | "simple-group"
  | "simple-email"
  | "simple-limiter";
