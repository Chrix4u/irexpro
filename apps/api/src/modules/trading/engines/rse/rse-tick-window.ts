/**
 * RSE tick window — bounded, event-driven tick accumulation per instrument.
 *
 * A fixed-capacity chronological (bid, ask, ts) ring. No allocation after
 * construction; pushes are O(1). Stale-feed detection is explicit: an old
 * tick NEVER drives a decision (§13 stale-feed detection).
 */
export interface Tick {
  bid: number;
  ask: number;
  tsMs: number;
}

export class RseTickWindow {
  private readonly bids: Float64Array;
  private readonly asks: Float64Array;
  private readonly ts: Float64Array;
  private count = 0;
  private next = 0;

  constructor(
    readonly capacity: number,
    /** Ticks older than this are stale (ms). */
    private readonly maxAgeMs: number,
  ) {
    this.bids = new Float64Array(capacity);
    this.asks = new Float64Array(capacity);
    this.ts = new Float64Array(capacity);
  }

  get size(): number {
    return this.count;
  }

  push(bid: number, ask: number, tsMs: number): void {
    if (!Number.isFinite(bid) || !Number.isFinite(ask) || ask < bid) {
      return; // malformed/crossed quote never enters the window
    }
    const slot = this.next;
    this.bids[slot] = bid;
    this.asks[slot] = ask;
    this.ts[slot] = tsMs;
    this.next = (this.next + 1) % this.capacity;
    if (this.count < this.capacity) this.count += 1;
  }

  latest(): Tick | null {
    if (this.count === 0) return null;
    const idx = (this.next - 1 + this.capacity) % this.capacity;
    return { bid: this.bids[idx], ask: this.asks[idx], tsMs: this.ts[idx] };
  }

  /** Chronological snapshot (oldest first). */
  snapshot(): Tick[] {
    const out: Tick[] = [];
    const start = this.count === this.capacity ? this.next : 0;
    for (let i = 0; i < this.count; i += 1) {
      const idx = (start + i) % this.capacity;
      out.push({ bid: this.bids[idx], ask: this.asks[idx], tsMs: this.ts[idx] });
    }
    return out;
  }

  /** Stale-feed detection: no fresh-enough tick within maxAgeMs of `nowMs`. */
  isStale(nowMs: number): boolean {
    const latest = this.latest();
    if (!latest) return true;
    return nowMs - latest.tsMs > this.maxAgeMs;
  }

  /** Ticks within the last `windowMs` (chronological). */
  recent(nowMs: number, windowMs: number): Tick[] {
    return this.snapshot().filter((t) => nowMs - t.tsMs <= windowMs);
  }
}
