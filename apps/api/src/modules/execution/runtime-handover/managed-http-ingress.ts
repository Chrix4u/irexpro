import type { Request, Response, NextFunction } from 'express';
import type { Server } from 'node:http';

type HttpApplication = {
  listen(port: number, host: string): Promise<unknown>;
  getHttpServer(): Pick<Server, 'address' | 'close' | 'closeIdleConnections'>;
};
/** Starting a private listener requires this exact fresh registered runtime
 * to already own an account or the global control role. No writes or authority
 * acquisition; a warm unassigned worker is not permitted to listen. */
export async function hasManagedIngressAuthority(
  db: { query(sql: string, params: unknown[]): Promise<unknown> },
  identity: { instanceId: string; sourceSha: string },
): Promise<boolean> {
  const result = await db.query(
    `SELECT EXISTS(
    SELECT 1 FROM trading.account_runtime_workers w
      WHERE w.instance_id=$1 AND w.source_sha=$2 AND w.state='READ_READY'
      AND w.heartbeat_at BETWEEN statement_timestamp()-interval '30 seconds' AND statement_timestamp()
      AND (EXISTS(SELECT 1 FROM trading.account_runtime_ownership o WHERE o.owner_instance=w.instance_id AND o.owner_source_sha=w.source_sha AND o.phase IN ('ACTIVE','PREPARED') AND o.lifecycle_work_id IS NULL)
        OR EXISTS(SELECT 1 FROM trading.account_runtime_control_plane c WHERE c.owner_instance=w.instance_id AND c.owner_source_sha=w.source_sha))
  ) AS result`,
    [identity.instanceId, identity.sourceSha],
  );
  return Array.isArray(result) && result.length === 1 && result[0].result === true;
}
const HOST = '127.0.0.1';
/** Private loopback listener admission and one-way drain. This is not the
 * public reverse-proxy cutover, nor a replacement for durable account work
 * claims. In particular an aborted response is uncertain: it must not be
 * treated as proof the controller/DB/provider call finished. */
export class ManagedHttpIngress {
  private state: 'NEW' | 'OPENING' | 'OPEN' | 'DRAINING' | 'DRAINED' | 'FAILED' = 'NEW';
  private active = 0;
  private uncertainAborts = 0;
  private drained?: () => void;
  constructor(
    private readonly app: HttpApplication,
    private readonly hasAuthority: () => Promise<boolean>,
    private readonly drainRealtime: () => Promise<void>,
    private readonly drainTimeoutMs = 30000,
  ) {}
  get accepting() {
    return this.state === 'OPEN';
  }
  readonly middleware = (_req: Request, res: Response, next: NextFunction) => {
    if (!this.accepting) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(503).json({ message: 'Runtime ingress unavailable' });
      return;
    }
    this.active += 1;
    let finished = false;
    const complete = (uncertain: boolean) => {
      if (finished) return;
      finished = true;
      if (uncertain) this.uncertainAborts += 1;
      this.active -= 1;
      if (this.active === 0) this.drained?.();
    };
    res.once('finish', () => complete(false));
    res.once('close', () => complete(!res.writableFinished));
    next();
  };
  async open(port: number): Promise<{ host: string; port: number }> {
    if (
      this.state !== 'NEW' ||
      !Number.isSafeInteger(port) ||
      port < 0 ||
      port > 65535 ||
      (port > 0 && port < 1024)
    )
      throw Error('Managed ingress open refused');
    this.state = 'OPENING';
    try {
      if (!(await this.hasAuthority())) throw Error('Managed ingress owner unavailable');
    } catch (error) {
      this.state = 'NEW';
      throw error;
    }
    try {
      await this.app.listen(port, HOST);
      const address = this.app.getHttpServer().address();
      if (
        !address ||
        typeof address === 'string' ||
        address.address !== HOST ||
        !Number.isSafeInteger(address.port) ||
        address.port < 1024 ||
        address.port > 65535 ||
        (port !== 0 && port !== address.port)
      )
        throw Error('Managed ingress bound identity unavailable');
      this.state = 'OPEN';
      return { host: HOST, port: address.port };
    } catch (error) {
      this.state = 'FAILED';
      throw error;
    }
  }
  async drain(): Promise<void> {
    if (this.state !== 'OPEN') throw Error('Managed ingress drain refused');
    this.state = 'DRAINING';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const server = this.app.getHttpServer();
    try {
      const close = new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      server.closeIdleConnections?.();
      const active =
        this.active === 0
          ? Promise.resolve()
          : new Promise<void>((resolve) => (this.drained = resolve));
      const finish = Promise.all([close, active, Promise.resolve().then(this.drainRealtime)]);
      await Promise.race([
        finish,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(Error('Managed ingress drain unconfirmed')),
            this.drainTimeoutMs,
          );
        }),
      ]);
      if (this.active !== 0 || this.uncertainAborts !== 0)
        throw Error('Managed ingress request outcome unconfirmed');
      this.state = 'DRAINED';
    } catch (error) {
      this.state = 'FAILED';
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      this.drained = undefined;
    }
  }
  assertRetirable(): void {
    if (this.state !== 'NEW' && this.state !== 'DRAINED')
      throw Error('Managed ingress retirement refused');
  }
}
