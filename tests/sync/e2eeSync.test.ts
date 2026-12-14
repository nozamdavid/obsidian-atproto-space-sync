import { describe, expect, it } from "vitest";
import { createE2eeMetaRecord } from "../../src/atproto/e2ee";
import { pull } from "../../src/sync/pull";
import { push } from "../../src/sync/push";
import {
  META_COLLECTION_NSID,
  SpaceRecordEntry,
  SpaceWriteOp,
  VaultSpaceRecord
} from "../../src/types";
import { createTestHarness } from "./testHelpers";

describe("E2EE push + pull sync integration", () => {
  it("pushes encrypted notes/folders from Device A and pulls/decrypts cleanly on Device B", async () => {
    const spaceUri =
      "at:space/did:plc:alice123/am.noz.obsidian-atproto-sync.vault/test-vault";
    const { meta, keys } = await createE2eeMetaRecord(
      "vault-passphrase-123",
      spaceUri,
      10_000
    );

    const remoteStore = new Map<string, SpaceRecordEntry<VaultSpaceRecord>>();
    const remoteMeta = {
      collection: META_COLLECTION_NSID,
      rkey: "e2ee",
      cid: "bafy-meta",
      value: meta
    };

    const wireRemoteSpace = (harness: ReturnType<typeof createTestHarness>) => {
      harness.ctx.space.ensureSpace = async () => spaceUri;
      harness.ctx.space.getLatestCommit = async () => ({
        ver: 1,
        repo: "did:plc:alice123",
        space: spaceUri,
        rev: "3mwcj3b6uak2f",
        data: "digest"
      });
      harness.ctx.space.listRepoOps = async () => null;
      harness.ctx.space.listRecords = (async () => [
        remoteMeta as unknown as SpaceRecordEntry<VaultSpaceRecord>,
        ...Array.from(remoteStore.values())
      ]) as typeof harness.ctx.space.listRecords;
      harness.ctx.space.applyWrites = async (writes: SpaceWriteOp[]) =>
        writes.map((w, idx) => {
          const cid = `bafy-cid-${idx}`;
          if (w.$type === "com.atproto.space.applyWrites#delete") {
            remoteStore.delete(`${w.collection}:${w.rkey}`);
            return {};
          }
          remoteStore.set(`${w.collection}:${w.rkey}`, {
            collection: w.collection,
            rkey: w.rkey!,
            cid,
            value: w.value as unknown as VaultSpaceRecord
          });
          return { cid };
        });
    };

    // Device A: E2EE enabled + unlocked
    const devA = createTestHarness({
      e2eeEnabled: true,
      spaceUri,
      operations: {
        Secret: "create",
        "Secret/Note.md": "create"
      }
    });
    devA.putLocalFolder("Secret");
    devA.putLocalFile("Secret/Note.md", "Top secret note body");
    wireRemoteSpace(devA);
    devA.ctx.e2eeKeys = keys;

    const pushed = await push(devA.ctx, { skipConfirmation: true });
    expect(pushed).toBe(true);
    expect(remoteStore.size).toBe(2);

    // Verify zero plaintext leaked to the remote Space
    const serializedRemote = JSON.stringify(Array.from(remoteStore.values()));
    expect(serializedRemote).not.toContain("Secret/Note.md");
    expect(serializedRemote).not.toContain("Top secret note body");

    // Device B: fresh empty vault with E2EE unlocked
    const devB = createTestHarness({
      e2eeEnabled: true,
      spaceUri
    });
    wireRemoteSpace(devB);
    devB.ctx.e2eeKeys = keys;

    const pulled = await pull(devB.ctx, { silenceNotices: true });
    expect(pulled).toBe(true);
    expect(devB.readLocalText("Secret/Note.md")).toBe("Top secret note body");
    expect(devB.folders.has("Secret")).toBe(true);

    // Device C: E2EE enabled but locked -> clear error
    const devC = createTestHarness({
      e2eeEnabled: true,
      spaceUri
    });
    wireRemoteSpace(devC);
    await expect(pull(devC.ctx, { silenceNotices: true })).rejects.toThrow(
      /locked/i
    );
  });
});
