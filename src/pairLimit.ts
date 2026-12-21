// The limit on wrong pairing codes, of the Macs and of the iPhones.

/**
 * The limit on wrong pairing codes: per source IP, and a ceiling for all
 * sources. A limited request must prove its code with a query before the relay
 * runs the pair update.
 */
export class PairLimit {
  private readonly failures = new Map<string, number[]>();
  private all: number[] = [];

  constructor(
    private readonly o: { perSource: number; total: number; windowMs: number; maxSources: number } = {
      perSource: 10,
      total: 100,
      windowMs: 15 * 60 * 1000,
      maxSources: 10_000,
    },
    private readonly nowMs: () => number = Date.now,
  ) {}

  private prune(): void {
    const start = this.nowMs() - this.o.windowMs;
    this.all = this.all.filter((t) => t > start);
    for (const [source, times] of this.failures) {
      const recent = times.filter((t) => t > start);
      if (recent.length === 0) this.failures.delete(source);
      else this.failures.set(source, recent);
    }
  }

  limited(source: string): boolean {
    this.prune();
    return (this.failures.get(source)?.length ?? 0) >= this.o.perSource || this.all.length >= this.o.total;
  }

  fail(source: string): void {
    this.prune();
    const now = this.nowMs();
    this.all.push(now);
    if (!this.failures.has(source) && this.failures.size >= this.o.maxSources) {
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
    const times = this.failures.get(source) ?? [];
    times.push(now);
    this.failures.set(source, times);
  }
}
