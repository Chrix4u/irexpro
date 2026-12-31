import { EventEmitter } from 'node:events';
import { chmodSync, lstatSync, realpathSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import type { RuntimeWorkerIdentity } from './account-runtime-worker-directory';
import { ManagedWorkerClient } from './managed-worker-client';
import type { WorkerControlResponse } from './managed-worker-control';

const MAX_FRAME = 8192;
const MAX_CONNECTIONS = 4;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;

/** This channel is for a dedicated trusted OS service user, NOT a public API.
 * The private directory and all ancestors must be stable against another UID.
 * A root-owned sticky temporary ancestor is safe for disposable rehearsals. */
export function validateManagedControlDirectory(path: string): string {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(path) || realpathSync(path) !== path)
    throw Error('Managed control directory refused');
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700)
    throw Error('Managed control directory refused');
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const p = lstatSync(parent);
    if (
      !p.isDirectory() ||
      (p.uid !== 0 && p.uid !== uid) ||
      ((p.mode & 0o022) !== 0 && !(p.uid === 0 && (p.mode & 0o1000) !== 0))
    )
      throw Error('Managed control ancestor refused');
    if (dirname(parent) === parent) break;
  }
  return path;
}
function controlPath(directory: string, identity: RuntimeWorkerIdentity) {
  if (!UUID.test(identity.instanceId) || !SHA.test(identity.sourceSha))
    throw Error('Managed control identity refused');
  const path = join(validateManagedControlDirectory(directory), identity.instanceId + '.sock');
  if (Buffer.byteLength(path) > 103) throw Error('Managed control path refused');
  return path;
}
function frame(value: unknown): string {
  const text = JSON.stringify(value);
  if (!text || Buffer.byteLength(text) > MAX_FRAME) throw Error('Managed control frame refused');
  return text + '\n';
}
function receiveFrames(socket: Socket, received: (message: unknown) => void) {
  let pending = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    if (pending.length > MAX_FRAME + 1) return socket.destroy();
    const newline = pending.indexOf(10);
    if (newline < 0) return;
    // Exactly one request or reply per transmission, no pipelining. The
    // requester must wait for its bound reply before sending another command.
    if (newline !== pending.length - 1) return socket.destroy();
    const line = pending.subarray(0, newline);
    pending = Buffer.alloc(0);
    try {
      received(JSON.parse(line.toString('utf8')));
    } catch {
      socket.destroy();
    }
  });
}

/** Reconnect to the *same* process after supervisor loss. Neither a lost
 * receipt nor a disconnection kills an owner or repeats any command. The
 * existing control handler retains its one-shot request IDs and serial lane.
 * Reconnection does not authorize mutation; the operator must reconcile
 * uncertain DB/provider evidence before issuing a new request. */
export class ManagedWorkerSocket {
  readonly path: string;
  private server?: Server;
  private readonly connections = new Set<Socket>();
  private closing = false;
  constructor(
    private readonly directory: string,
    private readonly identity: RuntimeWorkerIdentity,
    private readonly handle: (command: Record<string, unknown>) => Promise<WorkerControlResponse>,
  ) {
    this.path = controlPath(directory, identity);
  }
  async listen() {
    if (this.server || this.closing) throw Error('Managed socket start refused');
    validateManagedControlDirectory(this.directory);
    try {
      lstatSync(this.path);
      throw Error('Managed control socket already exists');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.path, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    // Directory mode already protects the bind window. Failure is closed,
    // never unlink an existing path or substitute a new process identity.
    server.on('error', () => {
      void this.close().catch(() => undefined);
    });
    try {
      chmodSync(this.path, 0o600);
      verifySocket(this.path);
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  private accept(socket: Socket) {
    if (this.closing || this.connections.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    this.connections.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => this.connections.delete(socket));
    let busy = false;
    socket.write(frame({ event: 'READ_READY', ...this.identity }));
    receiveFrames(socket, (message) => {
      if (busy || !message || typeof message !== 'object' || Array.isArray(message)) {
        socket.destroy();
        return;
      }
      busy = true;
      void this.handle(message as Record<string, unknown>)
        .then((reply) => {
          busy = false;
          if (reply.ok && reply.result.retired === true) {
            if (!socket.destroyed)
              socket.end(frame(reply), () => {
                void this.close();
              });
            else void this.close();
          } else if (!socket.destroyed) socket.write(frame(reply));
        })
        .catch(() => {
          socket.destroy();
        });
    });
  }
  async close() {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    this.closing = true;
    for (const socket of this.connections) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}
function verifySocket(path: string) {
  const stat = lstatSync(path);
  if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600)
    throw Error('Managed control socket refused');
}
class SocketControlTransport extends EventEmitter {
  readonly pid = undefined;
  private socket: Socket;
  constructor(path: string) {
    super();
    this.socket = createConnection(path);
    this.socket.on('close', () => this.emit('disconnect'));
    this.socket.on('error', (error) => this.emit('error', error));
    receiveFrames(this.socket, (message) => this.emit('message', message));
  }
  get connected() {
    return !this.socket.destroyed && !this.socket.connecting;
  }
  send(message: object, callback: (error: Error | null) => void) {
    return this.socket.write(frame(message), (error) => callback(error ?? null));
  }
  disconnect() {
    this.socket.destroy();
  }
}
export function connectManagedWorkerSocket(directory: string, identity: RuntimeWorkerIdentity) {
  const path = controlPath(directory, identity);
  verifySocket(path);
  const transport = new SocketControlTransport(path);
  const client = new ManagedWorkerClient(identity, transport, 60000);
  return { client, disconnect: () => transport.disconnect() };
}
