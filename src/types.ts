/**
 * Shared types, constants, and module contracts for ATProto Spaces Sync.
 */

export const SPACE_TYPE_NSID = "am.noz.obsidian-atproto-sync.vault";
export const FILE_COLLECTION_NSID = "am.noz.obsidian-atproto-sync.file";
export const FOLDER_COLLECTION_NSID = "am.noz.obsidian-atproto-sync.folder";
export const META_COLLECTION_NSID = "am.noz.obsidian-atproto-sync.meta";
export const E2EE_META_RKEY = "e2ee";
export const PERSONAL_SPACE_POLICY_TYPE = "com.atproto.personalspace.policy";

/** Inline UTF-8 threshold (64 KiB). Larger or binary files are stored as ATProto blobs. */
export const INLINE_TEXT_MAX_BYTES = 64 * 1024;

/** Default threshold (5 MiB) above which remote blob attachments are deferred until opened. */
export const DEFAULT_LAZY_ATTACHMENT_THRESHOLD_BYTES = 5 * 1024 * 1024;

/** Default adaptive polling bounds (seconds). */
export const DEFAULT_POLL_MIN_SECONDS = 10;
export const DEFAULT_POLL_MAX_SECONDS = 60;

/** Maximum number of writes per com.atproto.space.applyWrites transaction (PDS limit is 200). */
export const MAX_APPLY_WRITES_BATCH = 200;

/** Conservative serialized JSON byte cap per applyWrites request (PDS limit is 1,000,000 bytes). */
export const MAX_APPLY_WRITES_JSON_BYTES = 750_000;

export type AuthMode = "oauth" | "pds-session";
export type ConflictStrategy = "keep-both" | "keep-local" | "keep-remote";
export type LocalOperationType = "create" | "modify" | "delete";

export interface AtprotoBlobRef {
  $type: "blob";
  ref: {
    $link: string;
  };
  mimeType: string;
  size: number;
}

export interface VaultFileRecord {
  $type: typeof FILE_COLLECTION_NSID;
  path: string;
  encoding: "utf-8" | "blob" | "e2ee-inline" | "e2ee-blob";
  text?: string;
  blob?: AtprotoBlobRef;
  encryptedMeta?: string;
  encryptedData?: string;
  mimeType?: string;
  contentHash: string;
  size: number;
  mtime: number;
  isConfig?: boolean;
  updatedAt: string;
}

export interface VaultFolderRecord {
  $type: typeof FOLDER_COLLECTION_NSID;
  path: string;
  encryptedMeta?: string;
  isConfig?: boolean;
  updatedAt: string;
}

export interface VaultE2eeMetaRecord {
  $type: typeof META_COLLECTION_NSID;
  version: 1;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  salt: string;
  verifier: {
    iv: string;
    ct: string;
  };
  updatedAt: string;
}

export interface E2eeKeyCache {
  encKeyB64: string;
  rkeyKeyB64: string;
  spaceUri: string;
}

export type VaultSpaceRecord = VaultFileRecord | VaultFolderRecord;

export interface SpaceCommit {
  ver: number;
  repo: string;
  space: string;
  rev: string;
  data: string | { $bytes: string } | Uint8Array;
}

export interface SpaceRecordEntry<T = unknown> {
  collection: string;
  rkey: string;
  cid: string;
  value?: T;
}

export interface SpaceOpEntry<T = unknown> {
  rev: string;
  collection: string;
  rkey: string;
  cid: string | null;
  prev: string | null;
  value?: T;
}

export interface SpaceView {
  space: string;
  repoRev?: string;
  data?: string | { $bytes: string };
  spaceRev?: string;
}

export interface SpacePolicy {
  $type: string;
  [key: string]: unknown;
}

export interface SpaceInfo {
  space: string;
  policy: SpacePolicy;
}

export type SpaceWriteOp =
  | {
      $type: "com.atproto.space.applyWrites#create";
      collection: string;
      rkey?: string;
      value: Record<string, unknown>;
    }
  | {
      $type: "com.atproto.space.applyWrites#update";
      collection: string;
      rkey: string;
      value: Record<string, unknown>;
    }
  | {
      $type: "com.atproto.space.applyWrites#delete";
      collection: string;
      rkey: string;
    };

export interface SpaceWriteResult {
  $type?: string;
  uri?: string;
  cid?: string;
  validationStatus?: "valid" | "unknown";
}

export interface DpopKeyPairJwk {
  publicJwk: JsonWebKey;
  privateJwk: JsonWebKey;
}

export interface PendingOAuthState {
  state: string;
  codeVerifier: string;
  issuer: string;
  tokenEndpoint: string;
  pdsUrl: string;
  did: string;
  handle: string;
  redirectUri: string;
  clientId: string;
  createdAt: number;
}

export interface OAuthSession {
  accessToken: string;
  refreshToken: string;
  tokenType: "DPoP" | "Bearer";
  expiresAt: number;
  scope: string;
  issuer: string;
  tokenEndpoint: string;
  authServerDpopNonce?: string;
  pdsDpopNonce?: string;
}

export interface PdsSession {
  accessJwt: string;
  refreshJwt: string;
  expiresAt: number;
}

/** Local index entry for a synced file or folder in the ATProto Space. */
export interface SyncedItemMeta {
  path: string;
  kind: "file" | "folder";
  collection: string;
  rkey: string;
  cid: string;
  contentHash?: string;
  blobCid?: string;
  blobSize?: number;
  size?: number;
  mtime?: number;
  isConfig?: boolean;
  /** Last synced UTF-8 text body (≤ 64 KiB), kept as common ancestor for 3-way line merges. */
  baseContent?: string;
  /** True when a large remote attachment was intentionally deferred (not yet downloaded to disk). */
  deferred?: boolean;
}

export interface ConflictRecord {
  path: string;
  conflictCopyPath?: string;
  strategy: ConflictStrategy;
  localHash?: string;
  remoteHash?: string;
  detectedAt: number;
}

export interface PluginSettings {
  authMode: AuthMode;
  handle: string;
  did: string;
  pdsUrl: string;

  /** OAuth client metadata URL (or http://localhost loopback client_id) & redirect URI. */
  oauthClientId: string;
  oauthRedirectUri: string;
  dpopKeyPair?: DpopKeyPairJwk;
  pendingOAuth?: PendingOAuthState;
  oauthSession?: OAuthSession;

  /** Optional PDS session tokens when authMode === 'pds-session'. */
  pdsSession?: PdsSession;

  /** Space identification. */
  spaceType: string;
  spaceKey: string;
  spaceUri: string;

  /** Sync preferences. */
  autoPush: boolean;
  autoPushDelaySeconds: number;
  syncConfigFiles: boolean;
  conflictStrategy: ConflictStrategy;
  ignorePatterns: string[];

  /** Adaptive background polling & focus/blur sync. */
  adaptivePolling: boolean;
  pollMinSeconds: number;
  pollMaxSeconds: number;

  /** Deletion safety: only propagate deletes observed live in Obsidian. */
  observedDeletesOnly: boolean;

  /** Lazy attachment downloads for large remote blobs. */
  lazyAttachmentsEnabled: boolean;
  lazyAttachmentThresholdBytes: number;

  /** Optional client-side End-to-End Encryption (AES-256-GCM). */
  e2eeEnabled: boolean;
  e2eeRememberKey: boolean;
  e2eeSalt?: string;
  e2eeIterations?: number;
  e2eeKeyCache?: E2eeKeyCache;

  /** Onboarding state: avoid re-opening login modal on every restart after dismissal. */
  onboardingDismissed?: boolean;

  /** Persistent sync state. */
  operations: Record<string, LocalOperationType>;
  /** Maps a renamed local path -> permanent TID rkey so renames update in place instead of delete+create. */
  renamedRkeys: Record<string, string>;
  /** Maps rkey -> synced metadata for files (TID / legacy f-/fe-) and folders (TID / legacy d-/de-). */
  syncedIndex: Record<string, SyncedItemMeta>;
  /** Last synced space repo revision (TID) used as `since` in listRepoOps. */
  lastRepoRev: string;
  /** Last known commit data digest (base64/hex string if available). */
  lastCommitData: string;
  lastSyncedAt: number;
  recentConflicts: ConflictRecord[];
}

export const DEFAULT_HOSTED_OAUTH_CLIENT_ID =
  "https://atproto-sync-obsidian.wisp.place/oauth/client-metadata.json";
export const DEFAULT_HOSTED_OAUTH_REDIRECT_URI =
  "https://atproto-sync-obsidian.wisp.place/oauth/callback.html";
export const DEFAULT_OAUTH_REDIRECT_URI = DEFAULT_HOSTED_OAUTH_REDIRECT_URI;

export const DEFAULT_SETTINGS: PluginSettings = {
  authMode: "oauth",
  handle: "",
  did: "",
  pdsUrl: "https://bsky.social",
  oauthClientId: "",
  oauthRedirectUri: "",
  spaceType: SPACE_TYPE_NSID,
  spaceKey: "",
  spaceUri: "",
  autoPush: true,
  autoPushDelaySeconds: 10,
  syncConfigFiles: false,
  conflictStrategy: "keep-both",
  ignorePatterns: [".DS_Store", "Thumbs.db", ".trash/"],
  adaptivePolling: true,
  pollMinSeconds: DEFAULT_POLL_MIN_SECONDS,
  pollMaxSeconds: DEFAULT_POLL_MAX_SECONDS,
  observedDeletesOnly: true,
  lazyAttachmentsEnabled: true,
  lazyAttachmentThresholdBytes: DEFAULT_LAZY_ATTACHMENT_THRESHOLD_BYTES,
  e2eeEnabled: false,
  e2eeRememberKey: true,
  onboardingDismissed: false,
  operations: {},
  renamedRkeys: {},
  syncedIndex: {},
  lastRepoRev: "",
  lastCommitData: "",
  lastSyncedAt: 0,
  recentConflicts: []
};

export interface XrpcErrorBody {
  error?: string;
  message?: string;
}

export class AtprotoError extends Error {
  readonly status: number;
  readonly errorCode: string;
  readonly headers: Record<string, string>;

  constructor(
    message: string,
    status: number,
    errorCode = "UnknownError",
    headers: Record<string, string> = {}
  ) {
    super(message);
    this.name = "AtprotoError";
    this.status = status;
    this.errorCode = errorCode;
    this.headers = headers;
  }
}

export interface AuthTokenProvider {
  getPdsUrl(): string;
  getDid(): string;
  getSpaceUri(): string;
  isAuthenticated(): boolean;
  /**
   * Produces Authorization (and optional DPoP) headers for a PDS XRPC request.
   */
  getAuthHeaders(method: string, url: string): Promise<Record<string, string>>;
  /**
   * Called when the PDS responds with `use_dpop_nonce` or 401 token expiry.
   * Returns true if the caller should retry the request once.
   */
  handleAuthError(
    error: AtprotoError,
    method: string,
    url: string
  ): Promise<boolean>;
}

export interface AtprotoSpaceClientInterface {
  checkConnection(): Promise<boolean>;
  getSpace(spaceUri?: string): Promise<SpaceInfo | null>;
  createSpace(
    spaceType?: string,
    skey?: string,
    policy?: SpacePolicy
  ): Promise<string>;
  ensureSpace(spaceType?: string, skey?: string): Promise<string>;
  listSpaces(params?: {
    spaceDid?: string;
    spaceType?: string;
    limit?: number;
    cursor?: string;
  }): Promise<SpaceView[]>;
  getLatestCommit(spaceUri?: string): Promise<SpaceCommit | null>;
  listRepoOps(params: {
    spaceUri?: string;
    since?: string;
    limit?: number;
    excludeValues?: boolean;
  }): Promise<{ ops: SpaceOpEntry[]; commit: SpaceCommit } | null>;
  listRecords<T = VaultSpaceRecord>(params?: {
    spaceUri?: string;
    collection?: string;
    limit?: number;
    excludeValues?: boolean;
  }): Promise<SpaceRecordEntry<T>[]>;
  getRecord<T = VaultSpaceRecord>(
    collection: string,
    rkey: string,
    spaceUri?: string
  ): Promise<{ uri: string; cid: string; value: T } | null>;
  putRecord(
    collection: string,
    rkey: string,
    record: Record<string, unknown>,
    spaceUri?: string
  ): Promise<{ uri: string; cid: string }>;
  deleteRecord(
    collection: string,
    rkey: string,
    spaceUri?: string
  ): Promise<void>;
  applyWrites(
    writes: SpaceWriteOp[],
    spaceUri?: string
  ): Promise<SpaceWriteResult[]>;
  uploadBlob(
    data: ArrayBuffer | Uint8Array,
    mimeType: string
  ): Promise<AtprotoBlobRef>;
  getBlob(cid: string, spaceUri?: string): Promise<ArrayBuffer>;
  listBlobs(spaceUri?: string): Promise<string[]>;
}

export interface AtprotoAuthManagerInterface extends AuthTokenProvider {
  resolveIdentity(handleOrDid: string): Promise<{
    did: string;
    handle: string;
    pdsUrl: string;
  }>;
  buildSpaceScope(spaceType?: string): string;
  startOAuthFlow(params: {
    handleOrDid: string;
    clientId: string;
    redirectUri: string;
    spaceType?: string;
  }): Promise<{ authorizeUrl: string; pending: PendingOAuthState }>;
  completeOAuthCallback(params: {
    code: string;
    state: string;
    iss?: string;
  }): Promise<OAuthSession>;
  loginWithPdsPassword(params: {
    identifier: string;
    password: string;
    pdsUrl?: string;
  }): Promise<{ did: string; handle: string; pdsUrl: string; session: PdsSession }>;
  refreshIfNeeded(force?: boolean): Promise<boolean>;
  logout(): void;
}

