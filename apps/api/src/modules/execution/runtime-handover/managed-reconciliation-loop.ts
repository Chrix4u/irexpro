/** Process-local periodic runner for the non-BullMQ managed reconciliation
 * cycle. Exactly one lifecycle per instance. The runtime composition starts
 * it explicitly after initialization and awaits stop before teardown. This
 * loop is not an ownership lease or evidence of protection readiness:
 * account admission and provider readback remain independent durable checks. */
export class ManagedReconciliationLoop {
  private state: 'NEW' | 'RUNNING' | 'STOPPING' | 'STOPPED' = 'NEW';
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;

  constructor(
    private readonly cycle: () => Promise<unknown>,
    private readonly intervalMs: number,
    private readonly onError: () => void = () => {},
    private readonly minimumDelayMs?: number,
    private readonly initialDelayMs = 0,
  ) {
    if (
      !Number.isSafeInteger(intervalMs) ||
      intervalMs < 1 ||
      intervalMs > 2_147_483_647 ||
      !Number.isSafeInteger(initialDelayMs) ||
      initialDelayMs < 0 ||
      initialDelayMs > intervalMs ||
      (minimumDelayMs !== undefined &&
        (!Number.isSafeInteger(minimumDelayMs) ||
          minimumDelayMs < 1 ||
          minimumDelayMs > intervalMs))
    )
      throw new Error('Invalid managed reconciliation interval');
  }

  start(): void {
    if (this.state !== 'NEW')
      throw new Error('Managed reconciliation loop already started or stopped');
    this.state = 'RUNNING';
    this.schedule(this.initialDelayMs);
  }

  async stop(): Promise<void> {
    if (this.state === 'STOPPED') return;
    this.state = 'STOPPING';
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    await this.inFlight;
    this.state = 'STOPPED';
  }

  private schedule(delay: number): void {
    if (this.state !== 'RUNNING') return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.state !== 'RUNNING') return;
      const startedAt = Date.now();
      const execution = Promise.resolve().then(() => this.cycle());
      this.inFlight = execution
        .then(
          () => undefined,
          () => {
            try {
              this.onError();
            } catch {
              // Error reporting cannot restart or break the owning cycle.
            }
          },
        )
        .finally(() => {
          this.inFlight = undefined;
          this.schedule(
            this.minimumDelayMs === undefined
              ? this.intervalMs
              : Math.max(this.minimumDelayMs, this.intervalMs - (Date.now() - startedAt)),
          );
        });
    }, delay);
  }
}
