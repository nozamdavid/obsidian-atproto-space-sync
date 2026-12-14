import {
  FILE_COLLECTION_NSID, FOLDER_COLLECTION_NSID, INLINE_TEXT_MAX_BYTES,
  type AtprotoBlobRef, type SyncedItemMeta, type VaultFileRecord, type VaultFolderRecord
} from "../types";
import {
  decryptBytes,
  decryptEnvelopeB64,
  encryptBytes,
  encryptEnvelopeB64,
  encryptedContentHash,
  encryptedFilePathToRkey,
  encryptedFolderPathToRkey,
  type VaultCryptoKeys
} from "./e2ee";

const utf8 = new TextEncoder();
// Treat a leading BOM as file content, so a round trip preserves the original bytes.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function normalizeVaultPath(path: string): string {
  return path.replace(/[\\/]+/g, "/").replace(/^\/|\/$/g, "");
}

export function sanitizeSpaceKey(vaultName: string): string {
  const name = vaultName.trim();
  const key = name.replace(/[^A-Za-z0-9._:~-]+/g, "-").slice(0, 512);
  return !/[A-Za-z0-9._:~-]/.test(name) || key === "." || key === ".." ? "obsidian-vault" : key;
}

export function buildSpaceUri(did: string, spaceType: string, skey: string): string {
  return `at:space/${did}/${spaceType}/${skey}`;
}

export function parseSpaceUri(uri: string): { spaceDid: string; spaceType: string; skey: string } | null {
  const parts = /^at:space\/(did:[a-z0-9]+:[A-Za-z0-9._:%-]+)\/([A-Za-z0-9.-]+)\/([A-Za-z0-9._:~-]{1,512})$/.exec(uri);
  if (!parts || parts[3] === "." || parts[3] === "..") return null;
  return { spaceDid: parts[1], spaceType: parts[2], skey: parts[3] };
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? utf8.encode(data) : data;
  const source = bytes instanceof Uint8Array && !(bytes.buffer instanceof ArrayBuffer)
    ? bytes.slice()
    : bytes as ArrayBuffer | Uint8Array<ArrayBuffer>;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", source);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export async function filePathToRkey(path: string): Promise<string> {
  return `f-${(await sha256Hex(normalizeVaultPath(path))).slice(0, 32)}`;
}

export async function folderPathToRkey(path: string): Promise<string> {
  return `d-${(await sha256Hex(normalizeVaultPath(path))).slice(0, 32)}`;
}

const textTypes = new Map(Object.entries({
  md: "text/markdown", canvas: "application/json", json: "application/json",
  txt: "text/plain", css: "text/css", js: "text/javascript", ts: "text/typescript",
  yml: "application/yaml", yaml: "application/yaml", csv: "text/csv", html: "text/html",
  xml: "application/xml", svg: "image/svg+xml"
}));

const binaryTypes = new Map(Object.entries({
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  pdf: "application/pdf", mp3: "audio/mpeg", mp4: "video/mp4", wav: "audio/wav",
  webm: "video/webm", zip: "application/zip"
}));

function extension(path: string): string {
  return /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? "";
}

export function guessMimeType(path: string): string {
  const ext = extension(path);
  return textTypes.get(ext) ?? binaryTypes.get(ext) ?? "application/octet-stream";
}

function decodeText(path: string, bytes: Uint8Array): string | undefined {
  if (!textTypes.has(extension(path)) || bytes.includes(0)) return undefined;
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

export function isTextFile(path: string, bytes: Uint8Array): boolean {
  return decodeText(path, bytes) !== undefined;
}

/**
 * Decodes small UTF-8 text files (≤ 64 KiB) for storing as `baseContent` in 3-way merges.
 */
export function extractInlineText(
  path: string,
  bytes: Uint8Array
): string | undefined {
  if (bytes.byteLength > INLINE_TEXT_MAX_BYTES) return undefined;
  return decodeText(path, bytes);
}

export async function encodeFileToRecord({
  path, bytes, mtime, isConfig = false, uploadBlob, existingMeta, e2ee, rkey: explicitRkey
}: {
  path: string;
  bytes: Uint8Array;
  mtime: number;
  isConfig?: boolean;
  uploadBlob: (data: Uint8Array, mimeType: string) => Promise<AtprotoBlobRef>;
  existingMeta?: SyncedItemMeta;
  e2ee?: VaultCryptoKeys;
  rkey?: string;
}): Promise<{ rkey: string; record: VaultFileRecord; contentHash: string; blobCid?: string; blobSize?: number }> {
  path = normalizeVaultPath(path);
  const contentHash = await sha256Hex(bytes);
  const mimeType = guessMimeType(path);
  const size = bytes.byteLength;
  const truncMtime = Math.trunc(mtime);
  const updatedAt = new Date().toISOString();

  if (e2ee) {
    const rkey = explicitRkey ?? (await encryptedFilePathToRkey(e2ee, path));
    const opaqueHash = await encryptedContentHash(e2ee, contentHash);
    const metaJson = utf8.encode(
      JSON.stringify({
        path,
        mimeType,
        contentHash,
        size,
        mtime: truncMtime,
        isConfig
      })
    );
    const encryptedMeta = await encryptEnvelopeB64(
      e2ee,
      metaJson,
      `${e2ee.spaceUri}:${rkey}:meta`
    );

    if (size <= INLINE_TEXT_MAX_BYTES) {
      const encryptedData = await encryptEnvelopeB64(
        e2ee,
        bytes,
        `${e2ee.spaceUri}:${rkey}:data`
      );
      return {
        rkey,
        contentHash,
        record: {
          $type: FILE_COLLECTION_NSID,
          path: "",
          encoding: "e2ee-inline",
          encryptedMeta,
          encryptedData,
          contentHash: opaqueHash,
          size: 0,
          mtime: 0,
          updatedAt
        }
      };
    }

    // Reuse existing encrypted blob when rkey (AAD) and contentHash are unchanged (e.g. TID rename!)
    const canReuseEncryptedBlob =
      existingMeta &&
      existingMeta.rkey === rkey &&
      existingMeta.contentHash === contentHash &&
      existingMeta.blobCid &&
      existingMeta.blobSize !== undefined;

    const blob: AtprotoBlobRef = canReuseEncryptedBlob
      ? {
          $type: "blob",
          ref: { $link: existingMeta.blobCid! },
          mimeType: "application/octet-stream",
          size: existingMeta.blobSize!
        }
      : await uploadBlob(
          await encryptBytes(e2ee, bytes, `${e2ee.spaceUri}:${rkey}:blob`),
          "application/octet-stream"
        );
    return {
      rkey,
      contentHash,
      blobCid: blob.ref.$link,
      blobSize: blob.size,
      record: {
        $type: FILE_COLLECTION_NSID,
        path: "",
        encoding: "e2ee-blob",
        encryptedMeta,
        blob,
        contentHash: opaqueHash,
        size: 0,
        mtime: 0,
        updatedAt
      }
    };
  }

  const rkey = explicitRkey ?? (await filePathToRkey(path));
  const common = {
    $type: FILE_COLLECTION_NSID, path, mimeType, contentHash, size,
    mtime: truncMtime, isConfig, updatedAt
  } as const;
  const text = size <= INLINE_TEXT_MAX_BYTES ? decodeText(path, bytes) : undefined;
  if (text !== undefined) {
    return { rkey, contentHash, record: { ...common, encoding: "utf-8", text } };
  }
  const blob: AtprotoBlobRef = existingMeta?.contentHash === contentHash && existingMeta.blobCid
    ? { $type: "blob", ref: { $link: existingMeta.blobCid }, mimeType, size: existingMeta.blobSize ?? size }
    : await uploadBlob(bytes, mimeType);
  return { rkey, contentHash, blobCid: blob.ref.$link, blobSize: blob.size, record: { ...common, encoding: "blob", blob } };
}

export function isEncryptedFileRecord(record: VaultFileRecord): boolean {
  return record.encoding === "e2ee-inline" || record.encoding === "e2ee-blob";
}

export function isEncryptedFolderRecord(record: VaultFolderRecord): boolean {
  return typeof record.encryptedMeta === "string" && record.encryptedMeta.length > 0;
}

export async function decodeFileRecordMeta(
  record: VaultFileRecord,
  rkey: string,
  e2ee?: VaultCryptoKeys
): Promise<VaultFileRecord> {
  if (!isEncryptedFileRecord(record)) {
    return record;
  }
  if (!e2ee) {
    throw new Error(
      "This ATProto Space contains end-to-end encrypted files. Unlock E2EE with your passphrase in Settings."
    );
  }
  if (!record.encryptedMeta) {
    throw new Error(`Missing encrypted metadata for record ${rkey}`);
  }
  const metaBytes = await decryptEnvelopeB64(
    e2ee,
    record.encryptedMeta,
    `${e2ee.spaceUri}:${rkey}:meta`
  );
  const meta = JSON.parse(decoder.decode(metaBytes)) as {
    path: string;
    mimeType?: string;
    contentHash: string;
    size: number;
    mtime: number;
    isConfig?: boolean;
  };
  return {
    ...record,
    path: normalizeVaultPath(meta.path),
    mimeType: meta.mimeType,
    contentHash: meta.contentHash,
    size: meta.size,
    mtime: meta.mtime,
    isConfig: meta.isConfig
  };
}

export async function decodeRecordToBytes(
  record: VaultFileRecord,
  fetchBlob: (cid: string) => Promise<ArrayBuffer>,
  options?: { rkey?: string; e2ee?: VaultCryptoKeys }
): Promise<ArrayBuffer> {
  if (record.encoding === "utf-8") return utf8.encode(record.text ?? "").buffer;
  if (record.encoding === "blob") {
    const cid = record.blob?.ref?.$link;
    if (!cid) throw new Error(`Missing blob CID for ${record.path}`);
    return fetchBlob(cid);
  }
  if (record.encoding === "e2ee-inline") {
    const e2ee = options?.e2ee;
    const rkey = options?.rkey;
    if (!e2ee || !rkey) {
      throw new Error("E2EE key and rkey are required to decrypt inline file.");
    }
    if (!record.encryptedData) {
      throw new Error(`Missing encryptedData for ${record.path || rkey}`);
    }
    const bytes = await decryptEnvelopeB64(
      e2ee,
      record.encryptedData,
      `${e2ee.spaceUri}:${rkey}:data`
    );
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }
  if (record.encoding === "e2ee-blob") {
    const e2ee = options?.e2ee;
    const rkey = options?.rkey;
    if (!e2ee || !rkey) {
      throw new Error("E2EE key and rkey are required to decrypt blob file.");
    }
    const cid = record.blob?.ref?.$link;
    if (!cid) throw new Error(`Missing blob CID for ${record.path || rkey}`);
    const ciphertext = new Uint8Array(await fetchBlob(cid));
    const bytes = await decryptBytes(
      e2ee,
      ciphertext,
      `${e2ee.spaceUri}:${rkey}:blob`
    );
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }
  throw new Error(`Unknown encoding for ${record.path}`);
}

export function buildFolderRecord(path: string, isConfig = false): VaultFolderRecord {
  return {
    $type: FOLDER_COLLECTION_NSID, path: normalizeVaultPath(path),
    isConfig, updatedAt: new Date().toISOString()
  };
}

export async function encodeFolderToRecord(
  path: string,
  isConfig = false,
  e2ee?: VaultCryptoKeys,
  explicitRkey?: string
): Promise<{ rkey: string; record: VaultFolderRecord }> {
  const normPath = normalizeVaultPath(path);
  if (!e2ee) {
    return {
      rkey: explicitRkey ?? (await folderPathToRkey(normPath)),
      record: buildFolderRecord(normPath, isConfig)
    };
  }
  const rkey = explicitRkey ?? (await encryptedFolderPathToRkey(e2ee, normPath));
  const encryptedMeta = await encryptEnvelopeB64(
    e2ee,
    utf8.encode(JSON.stringify({ path: normPath, isConfig })),
    `${e2ee.spaceUri}:${rkey}:folder`
  );
  return {
    rkey,
    record: {
      $type: FOLDER_COLLECTION_NSID,
      path: "",
      encryptedMeta,
      updatedAt: new Date().toISOString()
    }
  };
}

export async function decodeFolderRecordMeta(
  record: VaultFolderRecord,
  rkey: string,
  e2ee?: VaultCryptoKeys
): Promise<VaultFolderRecord> {
  if (!isEncryptedFolderRecord(record)) {
    return record;
  }
  if (!e2ee) {
    throw new Error(
      "This ATProto Space contains end-to-end encrypted folders. Unlock E2EE with your passphrase in Settings."
    );
  }
  const metaBytes = await decryptEnvelopeB64(
    e2ee,
    record.encryptedMeta!,
    `${e2ee.spaceUri}:${rkey}:folder`
  );
  const meta = JSON.parse(decoder.decode(metaBytes)) as {
    path: string;
    isConfig?: boolean;
  };
  return {
    ...record,
    path: normalizeVaultPath(meta.path),
    isConfig: meta.isConfig
  };
}
