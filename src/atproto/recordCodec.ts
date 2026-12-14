import {
  FILE_COLLECTION_NSID, FOLDER_COLLECTION_NSID, INLINE_TEXT_MAX_BYTES,
  type AtprotoBlobRef, type SyncedItemMeta, type VaultFileRecord, type VaultFolderRecord
} from "../types";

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

export async function encodeFileToRecord({
  path, bytes, mtime, isConfig = false, uploadBlob, existingMeta
}: {
  path: string;
  bytes: Uint8Array;
  mtime: number;
  isConfig?: boolean;
  uploadBlob: (data: Uint8Array, mimeType: string) => Promise<AtprotoBlobRef>;
  existingMeta?: SyncedItemMeta;
}): Promise<{ rkey: string; record: VaultFileRecord; contentHash: string; blobCid?: string }> {
  path = normalizeVaultPath(path);
  const [contentHash, rkey] = await Promise.all([sha256Hex(bytes), filePathToRkey(path)]);
  const mimeType = guessMimeType(path);
  const size = bytes.byteLength;
  const common = {
    $type: FILE_COLLECTION_NSID, path, mimeType, contentHash, size,
    mtime: Math.trunc(mtime), isConfig, updatedAt: new Date().toISOString()
  } as const;
  const text = size <= INLINE_TEXT_MAX_BYTES ? decodeText(path, bytes) : undefined;
  if (text !== undefined) {
    return { rkey, contentHash, record: { ...common, encoding: "utf-8", text } };
  }
  const blob: AtprotoBlobRef = existingMeta?.contentHash === contentHash && existingMeta.blobCid
    ? { $type: "blob", ref: { $link: existingMeta.blobCid }, mimeType, size }
    : await uploadBlob(bytes, mimeType);
  return { rkey, contentHash, blobCid: blob.ref.$link, record: { ...common, encoding: "blob", blob } };
}

export async function decodeRecordToBytes(
  record: VaultFileRecord, fetchBlob: (cid: string) => Promise<ArrayBuffer>
): Promise<ArrayBuffer> {
  if (record.encoding === "utf-8") return utf8.encode(record.text ?? "").buffer;
  if (record.encoding !== "blob") throw new Error(`Unknown encoding for ${record.path}`);
  const cid = record.blob?.ref?.$link;
  if (!cid) throw new Error(`Missing blob CID for ${record.path}`);
  return fetchBlob(cid);
}

export function buildFolderRecord(path: string, isConfig = false): VaultFolderRecord {
  return {
    $type: FOLDER_COLLECTION_NSID, path: normalizeVaultPath(path),
    isConfig, updatedAt: new Date().toISOString()
  };
}
