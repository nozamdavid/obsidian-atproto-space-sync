import {
  META_COLLECTION_NSID,
  type E2eeKeyCache,
  type VaultE2eeMetaRecord
} from "../types";
import { base64UrlDecode, base64UrlEncode } from "./dpop";

export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const VERIFIER_PLAINTEXT = "atproto-space-sync:e2ee:v1";

const utf8Encode = new TextEncoder();
const utf8Decode = new TextDecoder("utf-8", { fatal: true });

export interface VaultCryptoKeys {
  encKey: CryptoKey;
  rkeyKey: CryptoKey;
  encKeyRaw: Uint8Array;
  rkeyKeyRaw: Uint8Array;
  spaceUri: string;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

async function importSubkeys(
  encKeyRaw: Uint8Array,
  rkeyKeyRaw: Uint8Array,
  spaceUri: string
): Promise<VaultCryptoKeys> {
  const subtle = globalThis.crypto.subtle;
  const [encKey, rkeyKey] = await Promise.all([
    subtle.importKey(
      "raw",
      toArrayBuffer(encKeyRaw),
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    ),
    subtle.importKey(
      "raw",
      toArrayBuffer(rkeyKeyRaw),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    )
  ]);

  return {
    encKey,
    rkeyKey,
    encKeyRaw: new Uint8Array(encKeyRaw),
    rkeyKeyRaw: new Uint8Array(rkeyKeyRaw),
    spaceUri
  };
}

export async function deriveVaultKeys(
  passphrase: string,
  saltB64: string,
  spaceUri: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<VaultCryptoKeys> {
  if (!passphrase) {
    throw new Error("E2EE passphrase cannot be empty.");
  }
  const subtle = globalThis.crypto.subtle;
  const saltBytes = base64UrlDecode(saltB64);
  if (saltBytes.byteLength < 8) {
    throw new Error("Invalid E2EE salt.");
  }

  const baseKey = await subtle.importKey(
    "raw",
    toArrayBuffer(utf8Encode.encode(passphrase)),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const masterBits = await subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: toArrayBuffer(saltBytes),
      iterations
    },
    baseKey,
    256
  );

  const hkdfKey = await subtle.importKey("raw", masterBits, "HKDF", false, [
    "deriveBits"
  ]);

  const [encBits, rkeyBits] = await Promise.all([
    subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: toArrayBuffer(saltBytes),
        info: toArrayBuffer(
          utf8Encode.encode(`atproto-space-sync:enc:v1:${spaceUri}`)
        )
      },
      hkdfKey,
      256
    ),
    subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: toArrayBuffer(saltBytes),
        info: toArrayBuffer(
          utf8Encode.encode(`atproto-space-sync:rkey:v1:${spaceUri}`)
        )
      },
      hkdfKey,
      256
    )
  ]);

  return importSubkeys(
    new Uint8Array(encBits),
    new Uint8Array(rkeyBits),
    spaceUri
  );
}

export function exportVaultKeysToCache(keys: VaultCryptoKeys): E2eeKeyCache {
  return {
    encKeyB64: base64UrlEncode(keys.encKeyRaw),
    rkeyKeyB64: base64UrlEncode(keys.rkeyKeyRaw),
    spaceUri: keys.spaceUri
  };
}

export async function importCachedVaultKeys(
  cache: E2eeKeyCache
): Promise<VaultCryptoKeys> {
  const encKeyRaw = base64UrlDecode(cache.encKeyB64);
  const rkeyKeyRaw = base64UrlDecode(cache.rkeyKeyB64);
  if (encKeyRaw.byteLength !== 32 || rkeyKeyRaw.byteLength !== 32) {
    throw new Error("Corrupted cached E2EE key material.");
  }
  return importSubkeys(encKeyRaw, rkeyKeyRaw, cache.spaceUri);
}

export async function encryptBytes(
  keys: VaultCryptoKeys,
  plaintext: Uint8Array,
  aad: string
): Promise<Uint8Array> {
  const iv = randomBytes(IV_BYTES);
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(utf8Encode.encode(aad))
    },
    keys.encKey,
    toArrayBuffer(plaintext)
  );
  const ctBytes = new Uint8Array(ciphertext);
  const out = new Uint8Array(IV_BYTES + ctBytes.byteLength);
  out.set(iv, 0);
  out.set(ctBytes, IV_BYTES);
  return out;
}

export async function decryptBytes(
  keys: VaultCryptoKeys,
  envelope: Uint8Array,
  aad: string
): Promise<Uint8Array> {
  if (envelope.byteLength < IV_BYTES + 16) {
    throw new Error("Encrypted payload is truncated or corrupted.");
  }
  const iv = envelope.slice(0, IV_BYTES);
  const ct = envelope.slice(IV_BYTES);
  const plaintext = await globalThis.crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(utf8Encode.encode(aad))
    },
    keys.encKey,
    toArrayBuffer(ct)
  );
  return new Uint8Array(plaintext);
}

export async function encryptEnvelopeB64(
  keys: VaultCryptoKeys,
  plaintext: Uint8Array,
  aad: string
): Promise<string> {
  return base64UrlEncode(await encryptBytes(keys, plaintext, aad));
}

export async function decryptEnvelopeB64(
  keys: VaultCryptoKeys,
  envelopeB64: string,
  aad: string
): Promise<Uint8Array> {
  return decryptBytes(keys, base64UrlDecode(envelopeB64), aad);
}

export async function hmacHex(
  keys: VaultCryptoKeys,
  input: string
): Promise<string> {
  const sig = await globalThis.crypto.subtle.sign(
    "HMAC",
    keys.rkeyKey,
    toArrayBuffer(utf8Encode.encode(input))
  );
  return Array.from(new Uint8Array(sig), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

export async function encryptedFilePathToRkey(
  keys: VaultCryptoKeys,
  normalizedPath: string
): Promise<string> {
  const mac = await hmacHex(keys, `file:${normalizedPath}`);
  return `fe-${mac.slice(0, 32)}`;
}

export async function encryptedFolderPathToRkey(
  keys: VaultCryptoKeys,
  normalizedPath: string
): Promise<string> {
  const mac = await hmacHex(keys, `folder:${normalizedPath}`);
  return `de-${mac.slice(0, 32)}`;
}

export async function encryptedContentHash(
  keys: VaultCryptoKeys,
  plaintextSha256Hex: string
): Promise<string> {
  return hmacHex(keys, `hash:${plaintextSha256Hex}`);
}

export async function createE2eeMetaRecord(
  passphrase: string,
  spaceUri: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<{ meta: VaultE2eeMetaRecord; keys: VaultCryptoKeys }> {
  const salt = base64UrlEncode(randomBytes(SALT_BYTES));
  const keys = await deriveVaultKeys(passphrase, salt, spaceUri, iterations);
  const iv = randomBytes(IV_BYTES);
  const ct = await globalThis.crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(utf8Encode.encode(spaceUri))
    },
    keys.encKey,
    toArrayBuffer(utf8Encode.encode(VERIFIER_PLAINTEXT))
  );

  const meta: VaultE2eeMetaRecord = {
    $type: META_COLLECTION_NSID,
    version: 1,
    kdf: "PBKDF2-SHA256",
    iterations,
    salt,
    verifier: {
      iv: base64UrlEncode(iv),
      ct: base64UrlEncode(new Uint8Array(ct))
    },
    updatedAt: new Date().toISOString()
  };

  return { meta, keys };
}

export async function unlockWithE2eeMeta(
  passphrase: string,
  meta: VaultE2eeMetaRecord,
  spaceUri: string
): Promise<VaultCryptoKeys> {
  const keys = await deriveVaultKeys(
    passphrase,
    meta.salt,
    spaceUri,
    meta.iterations
  );
  const valid = await verifyVaultKeys(keys, meta, spaceUri);
  if (!valid) {
    throw new Error("Incorrect E2EE passphrase.");
  }
  return keys;
}

export async function verifyVaultKeys(
  keys: VaultCryptoKeys,
  meta: VaultE2eeMetaRecord,
  spaceUri: string
): Promise<boolean> {
  try {
    const iv = base64UrlDecode(meta.verifier.iv);
    const ct = base64UrlDecode(meta.verifier.ct);
    const pt = await globalThis.crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(utf8Encode.encode(spaceUri))
      },
      keys.encKey,
      toArrayBuffer(ct)
    );
    return utf8Decode.decode(pt) === VERIFIER_PLAINTEXT;
  } catch {
    return false;
  }
}
