import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdaptiveSyncScheduler } from "../../src/sync/scheduler";

describe("AdaptiveSyncScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("backs off exponentially when quiet and snaps back to min delay on activity", async () => {
    let active = false;
    const onPoll = vi.fn(async () => active);

    const scheduler = new AdaptiveSyncScheduler({
      getMinDelayMs: () => 10_000,
      getMaxDelayMs: () => 60_000,
      isEnabled: () => true,
      onPoll
    });

    scheduler.start();
    expect(scheduler.getCurrentDelayMs()).toBe(10_000);

    // 1st quiet poll after 10s -> doubles to 20s
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onPoll).toHaveBeenCalledTimes(1);
    expect(scheduler.getCurrentDelayMs()).toBe(20_000);

    // 2nd quiet poll after 20s -> doubles to 40s
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onPoll).toHaveBeenCalledTimes(2);
    expect(scheduler.getCurrentDelayMs()).toBe(40_000);

    // 3rd quiet poll after 40s -> capped at 60s
    await vi.advanceTimersByTimeAsync(40_000);
    expect(onPoll).toHaveBeenCalledTimes(3);
    expect(scheduler.getCurrentDelayMs()).toBe(60_000);

    // Local/remote activity snaps delay straight back to 10s
    scheduler.notifyActivity();
    expect(scheduler.getCurrentDelayMs()).toBe(10_000);

    // Next active poll keeps delay at 10s
    active = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onPoll).toHaveBeenCalledTimes(4);
    expect(scheduler.getCurrentDelayMs()).toBe(10_000);

    scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
  });
});
