export interface ReadLaneLimits {
  /** How long one read may take. */
  readonly timeoutMs: number;
  /** Reads at the same time. */
  readonly concurrency: number;
  /** How long to wait for a place. */
  readonly maxWaitMs: number;
  /** How many may wait. Above it the answer comes at once. No limit when absent. */
  readonly maxWaiting?: number;
  /** The part of the places and of the line that one owner may hold. */
  readonly perOwner?: {
    readonly concurrency: number;
    readonly maxWaiting: number;
  };
}

interface Waiting {
  readonly owner: string;
  readonly proceed: () => void;
}

/** A line of work with few places, shared between owners. First come, first served, within the share of each. */
export class ReadLane {
  private readonly running = new Map<string, number>();
  private total = 0;
  private waiting: Waiting[] = [];

  constructor(private readonly limits: ReadLaneLimits) {}

  get timeoutMs(): number {
    return this.limits.timeoutMs;
  }

  /**
   * Waits for a place and returns how to give it back. `null` when there is none: at once if the line,
   * or the owner's part of it, is full; after `maxWaitMs` otherwise.
   */
  enter(owner: string): Promise<(() => void) | null> {
    if (this.hasPlaceFor(owner)) return Promise.resolve(this.take(owner));
    const { maxWaiting = Infinity, perOwner, maxWaitMs } = this.limits;
    const own = this.waiting.filter((w) => w.owner === owner).length;
    if (
      this.waiting.length >= maxWaiting ||
      own >= (perOwner?.maxWaiting ?? Infinity)
    )
      return Promise.resolve(null);
    return new Promise((resolve) => {
      const entry: Waiting = {
        owner,
        proceed: () => {
          clearTimeout(timer);
          resolve(this.take(owner));
        },
      };
      const timer = setTimeout(() => {
        this.waiting = this.waiting.filter((w) => w !== entry);
        resolve(null);
      }, maxWaitMs);
      this.waiting.push(entry);
    });
  }

  private hasPlaceFor(owner: string): boolean {
    const { concurrency, perOwner } = this.limits;
    return (
      this.total < concurrency &&
      (this.running.get(owner) ?? 0) < (perOwner?.concurrency ?? Infinity)
    );
  }

  private take(owner: string): () => void {
    this.total++;
    this.running.set(owner, (this.running.get(owner) ?? 0) + 1);
    return () => {
      this.total--;
      const left = (this.running.get(owner) ?? 1) - 1;
      if (left > 0) this.running.set(owner, left);
      else this.running.delete(owner);
      this.next();
    };
  }

  /** The first in line whose owner still has a place left. */
  private next(): void {
    const index = this.waiting.findIndex((w) => this.hasPlaceFor(w.owner));
    if (index < 0) return;
    const [entry] = this.waiting.splice(index, 1);
    entry.proceed();
  }
}
