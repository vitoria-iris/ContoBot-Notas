export interface ReadLaneLimits {
  /** How long one read may take. */
  readonly timeoutMs: number;
  /** Reads at the same time. */
  readonly concurrency: number;
  /** How long to wait for a place. */
  readonly maxWaitMs: number;
  /** How many may wait. Above it the answer comes at once. */
  readonly maxWaiting: number;
  /** The part of the places and of the line that one owner may hold. */
  readonly perOwner: {
    readonly concurrency: number;
    readonly maxWaiting: number;
  };
}

interface Waiting {
  readonly owner: string;
  readonly proceed: () => void;
}

/**
 * A line of work with few places, shared between owners. A free place goes to the owner that holds the
 * fewest and, between equals, to the one served longest ago: an owner with a lot to do never makes the
 * others wait for all of it.
 */
export class ReadLane {
  private readonly running = new Map<string, number>();
  private total = 0;
  /** When each owner that is still here last got a place, as a count of the places given. */
  private readonly served = new Map<string, number>();
  private given = 0;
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
    const { maxWaiting, perOwner, maxWaitMs } = this.limits;
    const own = this.waiting.filter((w) => w.owner === owner).length;
    if (this.waiting.length >= maxWaiting || own >= perOwner.maxWaiting)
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
        this.forgetIfGone(owner);
        resolve(null);
      }, maxWaitMs);
      this.waiting.push(entry);
    });
  }

  private hasPlaceFor(owner: string): boolean {
    const { concurrency, perOwner } = this.limits;
    return (
      this.total < concurrency &&
      (this.running.get(owner) ?? 0) < perOwner.concurrency
    );
  }

  private take(owner: string): () => void {
    this.total++;
    this.served.set(owner, ++this.given);
    this.running.set(owner, (this.running.get(owner) ?? 0) + 1);
    return () => {
      this.total--;
      const left = (this.running.get(owner) ?? 1) - 1;
      if (left > 0) this.running.set(owner, left);
      else this.running.delete(owner);
      this.forgetIfGone(owner);
      this.next();
    };
  }

  /** The first in line of the owner whose turn it is, if there is a place for it. */
  private next(): void {
    let entry: Waiting | undefined;
    for (const candidate of this.waiting)
      if (!entry || this.comesBefore(candidate.owner, entry.owner))
        entry = candidate;
    if (!entry || !this.hasPlaceFor(entry.owner)) return;
    this.waiting.splice(this.waiting.indexOf(entry), 1);
    entry.proceed();
  }

  private comesBefore(a: string, b: string): boolean {
    const held = (this.running.get(a) ?? 0) - (this.running.get(b) ?? 0);
    if (held !== 0) return held < 0;
    return (this.served.get(a) ?? 0) < (this.served.get(b) ?? 0);
  }

  private forgetIfGone(owner: string): void {
    if (
      !this.running.has(owner) &&
      !this.waiting.some((w) => w.owner === owner)
    )
      this.served.delete(owner);
  }
}
