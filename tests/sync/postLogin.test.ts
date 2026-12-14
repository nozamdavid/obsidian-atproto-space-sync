import { describe, expect, it, vi } from "vitest";
import { createE2eeMetaRecord } from "../../src/atproto/e2ee";
import { handlePostSignIn } from "../../src/sync/helpers";
import {
  DEFAULT_SETTINGS,
  E2EE_META_RKEY,
  META_COLLECTION_NSID,
  PERSONAL_SPACE_POLICY_TYPE
} from "../../src/types";
import { createTestHarness } from "./testHelpers";

describe("post-sign-in E2EE detection, auto-pull, and defaults", () => {
  const spaceUri =
    "at:space/did:plc:alice123/am.noz.obsidian-atproto-sync.vault/test-vault";

  it("enables auto-push by default with a 10-second delay", () => {
    expect(DEFAULT_SETTINGS.autoPush).toBe(true);
    expect(DEFAULT_SETTINGS.autoPushDelaySeconds).toBe(10);
  });

  it("returns no-space without pulling when remote Space does not exist yet", async () => {
    const { ctx } = createTestHarness();
    ctx.space.getSpace = vi.fn().mockResolvedValue(null);
    const pullRemote = vi.fn().mockResolvedValue(undefined);
    const onNeedsUnlock = vi.fn();

    const result = await handlePostSignIn(ctx, { pullRemote, onNeedsUnlock });

    expect(result).toEqual({ status: "no-space" });
    expect(ctx.settings.e2eeEnabled).toBe(false);
    expect(pullRemote).not.toHaveBeenCalled();
    expect(onNeedsUnlock).not.toHaveBeenCalled();
  });

  it("auto-pulls immediately after login when remote Space exists and is not encrypted", async () => {
    const { ctx } = createTestHarness({ spaceUri: "" });
    ctx.space.getSpace = vi.fn().mockResolvedValue({
      space: spaceUri,
      policy: { $type: PERSONAL_SPACE_POLICY_TYPE }
    });
    ctx.space.getRecord = vi.fn().mockResolvedValue(null);

    const pullRemote = vi.fn().mockResolvedValue(undefined);
    const onNeedsUnlock = vi.fn();

    const result = await handlePostSignIn(ctx, { pullRemote, onNeedsUnlock });

    expect(result).toEqual({ status: "pulled", spaceUri });
    expect(ctx.settings.spaceUri).toBe(spaceUri);
    expect(ctx.settings.e2eeEnabled).toBe(false);
    expect(pullRemote).toHaveBeenCalledTimes(1);
    expect(onNeedsUnlock).not.toHaveBeenCalled();
  });

  it("enables E2EE and prompts to unlock when remote Space has an E2EE header", async () => {
    const { ctx } = createTestHarness({ e2eeEnabled: false });
    const { meta } = await createE2eeMetaRecord(
      "correct horse battery",
      spaceUri,
      10_000
    );
    ctx.space.getSpace = vi.fn().mockResolvedValue({
      space: spaceUri,
      policy: { $type: PERSONAL_SPACE_POLICY_TYPE }
    });
    ctx.space.getRecord = vi.fn().mockImplementation(async (col, rkey) => {
      if (col === META_COLLECTION_NSID && rkey === E2EE_META_RKEY) {
        return { uri: `${spaceUri}/${col}/${rkey}`, cid: "bafy-meta", value: meta };
      }
      return null;
    });
    ctx.e2eeKeys = null;

    const pullRemote = vi.fn().mockResolvedValue(undefined);
    const onNeedsUnlock = vi.fn();

    const result = await handlePostSignIn(ctx, { pullRemote, onNeedsUnlock });

    expect(result).toEqual({ status: "needs-unlock", spaceUri });
    expect(ctx.settings.e2eeEnabled).toBe(true);
    expect(ctx.settings.e2eeSalt).toBe(meta.salt);
    expect(ctx.settings.e2eeIterations).toBe(meta.iterations);
    expect(onNeedsUnlock).toHaveBeenCalledWith(spaceUri);
    expect(pullRemote).not.toHaveBeenCalled();
  });

  it("auto-pulls an encrypted remote Space directly when keys are already unlocked for it", async () => {
    const { ctx } = createTestHarness();
    const { meta, keys } = await createE2eeMetaRecord(
      "correct horse battery",
      spaceUri,
      10_000
    );
    ctx.space.getSpace = vi.fn().mockResolvedValue({
      space: spaceUri,
      policy: { $type: PERSONAL_SPACE_POLICY_TYPE }
    });
    ctx.space.getRecord = vi.fn().mockImplementation(async (col, rkey) => {
      if (col === META_COLLECTION_NSID && rkey === E2EE_META_RKEY) {
        return { uri: `${spaceUri}/${col}/${rkey}`, cid: "bafy-meta", value: meta };
      }
      return null;
    });
    ctx.e2eeKeys = keys;

    const pullRemote = vi.fn().mockResolvedValue(undefined);
    const onNeedsUnlock = vi.fn();

    const result = await handlePostSignIn(ctx, { pullRemote, onNeedsUnlock });

    expect(result).toEqual({ status: "pulled", spaceUri });
    expect(ctx.settings.e2eeEnabled).toBe(true);
    expect(onNeedsUnlock).not.toHaveBeenCalled();
    expect(pullRemote).toHaveBeenCalledTimes(1);
  });
});
