import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { type SocketEvent, SocketEventSchema } from "@pa/protocol";

export const MAX_UNIX_SOCKET_PATH_BYTES = 103;

export function assertValidSocketPath(socketPath: string): void {
  const byteLength = Buffer.byteLength(socketPath, "utf8");
  if (byteLength === 0) {
    throw new Error("Socket path must not be empty");
  }
  if (byteLength > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new Error(
      `Unix domain socket path exceeds macOS limit (${byteLength} > ${MAX_UNIX_SOCKET_PATH_BYTES} bytes): ${socketPath}`,
    );
  }
}

export function defaultSocketPath(prefix = "pa-sup"): string {
  const candidate = path.join("/tmp", `${prefix}-${process.pid}.sock`);
  assertValidSocketPath(candidate);
  return candidate;
}

async function isSocketActive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createConnection(socketPath);
    const cleanup = (active: boolean) => {
      probe.removeAllListeners();
      probe.destroy();
      resolve(active);
    };
    probe.once("connect", () => cleanup(true));
    probe.once("error", () => cleanup(false));
  });
}

async function cleanupStaleSocket(socketPath: string): Promise<void> {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(socketPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    throw err;
  }

  if (!stat.isSocket()) {
    throw new Error(`Refusing to remove non-socket file at ${socketPath}`);
  }

  const active = await isSocketActive(socketPath);
  if (active) {
    throw new Error(`Socket is already active at ${socketPath}`);
  }

  try {
    fs.unlinkSync(socketPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
  }
}

export class SocketBusServer {
  private readonly socketPath: string;
  private server: net.Server | null = null;
  private readonly clients = new Set<net.Socket>();
  private readonly eventListeners = new Set<(event: SocketEvent) => void>();

  constructor(socketPath: string) {
    assertValidSocketPath(socketPath);
    this.socketPath = socketPath;
  }

  get path(): string {
    return this.socketPath;
  }

  onEvent(listener: (event: SocketEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  async start(): Promise<void> {
    if (this.server) return;

    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true });
    await cleanupStaleSocket(this.socketPath);

    const server = net.createServer((socket) => {
      this.clients.add(socket);
      let buffer = "";

      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          if (line.length > 0) {
            try {
              const parsed = SocketEventSchema.parse(JSON.parse(line));
              for (const listener of this.eventListeners) {
                listener(parsed);
              }
            } catch {
              // Ignore malformed NDJSON frames from clients.
            }
          }
          newlineIndex = buffer.indexOf("\n");
        }
      });

      const removeClient = () => {
        this.clients.delete(socket);
      };
      socket.once("close", removeClient);
      socket.once("error", removeClient);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.socketPath);
    });

    this.server = server;
  }

  emit(event: SocketEvent): void {
    const validated = SocketEventSchema.parse(event);
    const payload = `${JSON.stringify(validated)}\n`;
    for (const client of this.clients) {
      if (!client.destroyed && client.writable) {
        client.write(payload);
      }
    }
  }

  async close(): Promise<void> {
    for (const client of this.clients) {
      client.destroy();
    }
    this.clients.clear();

    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }

    try {
      const stat = fs.lstatSync(this.socketPath);
      if (stat.isSocket()) {
        fs.unlinkSync(this.socketPath);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw err;
    }
  }
}

export class SocketBusClient {
  private readonly socketPath: string;
  private socket: net.Socket | null = null;
  private readonly eventListeners = new Set<(event: SocketEvent) => void>();
  private readonly errorListeners = new Set<(err: Error) => void>();

  constructor(socketPath: string) {
    assertValidSocketPath(socketPath);
    this.socketPath = socketPath;
  }

  onEvent(listener: (event: SocketEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onError(listener: (err: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;

    const socket = net.createConnection(this.socketPath);
    socket.setEncoding("utf8");

    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line.length > 0) {
          try {
            const event = SocketEventSchema.parse(JSON.parse(line));
            for (const listener of this.eventListeners) {
              listener(event);
            }
          } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            for (const listener of this.errorListeners) {
              listener(error);
            }
          }
        }
        newlineIndex = buffer.indexOf("\n");
      }
    });

    socket.on("error", (err) => {
      for (const listener of this.errorListeners) {
        listener(err);
      }
    });

    await new Promise<void>((resolve, reject) => {
      const onConnect = () => {
        socket.off("error", onError);
        resolve();
      };
      const onError = (err: Error) => {
        socket.off("connect", onConnect);
        reject(err);
      };
      socket.once("connect", onConnect);
      socket.once("error", onError);
    });

    this.socket = socket;
  }

  send(event: SocketEvent): void {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) {
      throw new Error("SocketBusClient is not connected");
    }
    const validated = SocketEventSchema.parse(event);
    this.socket.write(`${JSON.stringify(validated)}\n`);
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;

    await new Promise<void>((resolve) => {
      if (socket.destroyed) {
        resolve();
        return;
      }
      socket.once("close", () => resolve());
      socket.end();
      socket.destroy();
    });
  }
}
