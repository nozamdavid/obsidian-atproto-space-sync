/**
 * Adaptive polling scheduler inspired by atvault:
 * Starts at `minDelayMs` (default 10s), doubles after each quiet check up to
 * `maxDelayMs` (default 60s), and snaps straight back to `minDelayMs` on any
 * local or remote activity.
 */

export interface AdaptiveSchedulerOptions {
  getMinDelayMs: () => number;
  getMaxDelayMs: () => number;
  isEnabled: () => boolean;
  /**
   * Executes one background poll tick.
   * Returns `true` if remote or local activity occurred (resets delay to min),
   * or `false` if the vault was quiet (doubles delay up to max).
   */
  onPoll: () => Promise<boolean>;
}

export class AdaptiveSyncScheduler {
  private timer: number | null = null;
  private running = false;
  private polling = false;
  private currentDelayMs: number;

  constructor(private readonly opts: AdaptiveSchedulerOptions) {
    this.currentDelayMs = this.clampedMin();
  }

  private clampedMin(): number {
    return Math.max(2_000, this.opts.getMinDelayMs());
  }

  private clampedMax(): number {
    return Math.max(this.clampedMin(), this.opts.getMaxDelayMs());
  }

  getCurrentDelayMs(): number {
    return this.currentDelayMs;
  }

  isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    if (!this.opts.isEnabled()) return;
    this.running = true;
    this.currentDelayMs = this.clampedMin();
    this.scheduleNext();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Call whenever a local edit or remote change is observed to immediately
   * drop the poll delay back to `minDelayMs`.
   */
  notifyActivity(): void {
    const minMs = this.clampedMin();
    const shouldReschedule = this.running && this.currentDelayMs > minMs;
    this.currentDelayMs = minMs;
    if (shouldReschedule && !this.polling) {
      if (this.timer !== null) {
        window.clearTimeout(this.timer);
        this.timer = null;
      }
      this.scheduleNext();
    }
  }

  refreshConfig(): void {
    if (!this.opts.isEnabled()) {
      this.stop();
      return;
    }
    this.currentDelayMs = Math.min(
      Math.max(this.currentDelayMs, this.clampedMin()),
      this.clampedMax()
    );
    if (!this.running) {
      this.start();
    }
  }

  private scheduleNext(): void {
    if (!this.running) return;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
    }
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, this.currentDelayMs);
  }

  async tick(): Promise<void> {
    if (!this.running || this.polling) return;
    if (!this.opts.isEnabled()) {
      this.stop();
      return;
    }
    this.polling = true;
    try {
      const hadActivity = await this.opts.onPoll();
      if (hadActivity) {
        this.currentDelayMs = this.clampedMin();
      } else {
        this.currentDelayMs = Math.min(
          this.currentDelayMs * 2,
          this.clampedMax()
        );
      }
    } catch {
      // Back off on transient network/auth errors rather than hammering the PDS.
      this.currentDelayMs = Math.min(
        this.currentDelayMs * 2,
        this.clampedMax()
      );
    } finally {
      this.polling = false;
      if (this.running) {
        this.scheduleNext();
      }
    }
  }
}
