import type {
  OrderRuntimeOperationService,
  RuntimeWorkClaim,
} from '../../execution/runtime-handover/order-runtime-operation.service';

type StreamSocket = {
  readonly readyState: number;
  close(): void;
  addEventListener(type: 'close', listener: () => void): void;
};

/** A long-lived explicit account work pin. A socket which is merely closing
 * is not drained. The supervisor must stop and await the old stream before
 * transferring this account. No timeout grants the candidate ownership. */
export class ManagedPaperStreamLifetime {
  private state: 'IDLE' | 'STARTING' | 'RUNNING' | 'STOPPING' = 'IDLE';
  private claim?: RuntimeWorkClaim;
  private stopProvider?: () => Promise<void> | void;
  private startup?: Promise<void>;
  private stopping?: Promise<void>;
  private stopRequested = false;
  private readonly sockets = new Map<StreamSocket, Promise<void>>();
  private readonly tasks = new Set<Promise<unknown>>();

  constructor(private readonly operations: OrderRuntimeOperationService) {}

  get acceptsCallbacks(): boolean {
    return this.state === 'RUNNING';
  }

  get hasPendingSockets(): boolean {
    for (const socket of this.sockets.keys()) {
      if (socket.readyState === 3) this.sockets.delete(socket);
    }
    return this.sockets.size > 0;
  }

  trackSocket(socket: StreamSocket): void {
    if (!this.acceptsCallbacks) throw new Error('Managed PAPER stream is not running');
    this.sockets.set(
      socket,
      new Promise<void>((resolve) => {
        socket.addEventListener('close', () => {
          this.sockets.delete(socket);
          resolve();
        });
        if (socket.readyState === 3) resolve();
      }),
    );
  }

  trackTask<T>(task: Promise<T>): Promise<T> {
    this.tasks.add(task);
    void task.then(
      () => this.tasks.delete(task),
      () => this.tasks.delete(task),
    );
    return task;
  }

  async start(
    connectionId: string,
    userId: string,
    generation: number,
    startProvider: () => Promise<void> | void,
    stopProvider: () => Promise<void> | void,
  ): Promise<void> {
    if (this.state !== 'IDLE' || this.stopping)
      throw new Error('Managed PAPER stream already started');
    if (!Number.isSafeInteger(generation) || generation < 1)
      throw new Error('Managed PAPER stream generation unavailable');
    this.stopRequested = false;
    this.state = 'STARTING';
    this.stopProvider = stopProvider;
    this.startup = (async () => {
      try {
        this.claim = await this.operations.beginAccountWork(connectionId, generation);
        await this.operations.requirePaperStreamBinding(this.claim, userId);
      } catch (error) {
        if (this.claim) await this.operations.finishAccountWork(this.claim);
        this.claim = undefined;
        this.state = 'IDLE';
        throw error;
      }
      if (this.stopRequested) return;
      this.state = 'RUNNING';
      // A failed initialization after a socket opens still needs a real drain.
      try {
        await startProvider();
      } catch (error) {
        await this.drain();
        throw error;
      }
    })();
    await this.startup;
  }

  private async drain(): Promise<void> {
    this.state = 'STOPPING';
    await this.stopProvider?.();
    // Stop provider timers first. Old recycled sockets also remain tracked.
    for (const socket of this.sockets.keys()) {
      if (socket.readyState < 2) socket.close();
    }
    // readyState=CLOSED is independent proof of actual completion even when
    // a particular implementation has not delivered its close callback yet.
    for (const socket of this.sockets.keys()) {
      if (socket.readyState === 3) this.sockets.delete(socket);
    }
    await Promise.all([...this.sockets.values()]);
    await Promise.allSettled([...this.tasks]);
    if (this.claim) await this.operations.finishAccountWork(this.claim);
    this.claim = undefined;
    this.state = 'IDLE';
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopRequested = true;
    if (this.state === 'RUNNING') this.state = 'STOPPING';
    this.stopping = (async () => {
      try {
        await this.startup;
      } catch {
        // Failed start either drained or is held; never release on an error.
        if (this.state === 'IDLE') return;
        throw new Error('Managed PAPER stream initialization is held');
      }
      if (this.state !== 'IDLE') await this.drain();
    })();
    try {
      await this.stopping;
    } finally {
      this.stopping = undefined;
    }
  }
}
