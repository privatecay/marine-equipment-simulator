import net from "node:net";
import { once } from "node:events";
import { parseYdwgLine } from "./codec.js";

export interface GatewayFrame {
  pgn: number;
  src: number;
  dst: number;
  data: number[];
  line: string;
}

export interface VirtualBus {
  discover(pgn: 60928 | 126996 | 126998 | 130060, dst: number): string[];
  command(bank: number, changes: Record<number, number>): string[];
  /** Any other client frame, after it has been recorded as a violation. */
  receive?(frame: GatewayFrame): string[];
}

export interface GatewayOptions {
  /** Every RAW line on the network: sent by the virtual devices, or written by a TCP client. */
  onLine?(line: string, origin: "device" | "client"): void;
}

/** A virtual YDWG-02 server only. Never opens an outbound connection or a CAN interface. */
export async function startGateway(port: number, bus: VirtualBus, host = "0.0.0.0", { onLine }: GatewayOptions = {}) {
  const sockets = new Set<net.Socket>();
  const violations: Array<{ pgn: number; line: string; timestamp: string }> = [];
  const recent: Array<{ time: string; src: number; pgn: number }> = [];
  function send(lines: string[], targets: Iterable<net.Socket> = sockets) {
    if (!lines.length) return;
    for (const line of lines) {
      onLine?.(line, "device");
      const parsed = parseYdwgLine(line);
      if (parsed) recent.unshift({ time: new Date().toISOString(), src: parsed.src, pgn: parsed.pgn });
      if (recent.length > 32) recent.pop();
    }
    const payload = lines.join("\r\n") + "\r\n";
    for (const socket of targets) {
      if (socket.writableLength > 256 * 1024) socket.destroy();
      else if (!socket.destroyed) socket.write(payload);
    }
  }

  function receive(line: string, socket: net.Socket) {
    const frame = parseYdwgLine(line);
    if (!frame) return;
    onLine?.(line, "client");
    const { pgn, src, dst, data } = frame;
    if (pgn === 59904 && data.length >= 3) {
      const requested = data[0]! | (data[1]! << 8) | (data[2]! << 16);
      if (requested === 60928 || requested === 126996 || requested === 126998 || requested === 130060) {
        send(bus.discover(requested, dst), [socket]);
      }
    } else if (pgn === 127502 && data.length >= 2) {
      const changes: Record<number, number> = {};
      for (let i = 0; i < 28; i++) {
        const cmd = ((data[1 + (i >> 2)] ?? 0xff) >> ((i % 4) * 2)) & 3;
        if (cmd < 2) changes[i + 1] = cmd;
      }
      send(bus.command(data[0]!, changes));
    } else {
      violations.push({ pgn, line, timestamp: new Date().toISOString() });
      if (violations.length > 100) violations.shift();
      if (bus.receive) send(bus.receive({ pgn, src, dst, data, line }));
    }
  }

  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    send(bus.discover(60928, 255), [socket]);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", chunk => {
      const parts = (buffer + chunk).split("\n");
      buffer = parts.pop()!;
      if (buffer.length > 512) return socket.destroy();
      for (const line of parts) {
        if (line.length > 512) return socket.destroy();
        if (line.trim()) receive(line.trim(), socket);
      }
    });
  });
  server.listen(port, host);
  await once(server, "listening");
  return {
    port: (server.address() as net.AddressInfo).port,
    get clients() { return sockets.size; },
    recent, violations, send,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
