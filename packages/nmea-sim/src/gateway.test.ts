import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { defaultConfig, DeviceBus, parseYdwgLine, startGateway } from "./index.js";

it("replies to fragmented directed discovery and broadcasts confirmations to both TCP clients", async () => {
  const config = defaultConfig();
  config.devices = config.devices.filter(d => d.role === "switch" || d.src === 21);
  const bus = new DeviceBus(config, () => true);
  const gateway = await startGateway(0, bus, "127.0.0.1");
  function connect() {
    const socket = createConnection(gateway.port, "127.0.0.1");
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    return {
      socket,
      async next() { return parseYdwgLine((await lines.next()).value)!; },
    };
  }
  const first = connect();
  const second = connect();
  try {
    await Promise.all([first, second].map(async client => {
      await once(client.socket, "connect");
      expect(await client.next()).toMatchObject({ src: 43, pgn: 60928 });
      expect(await client.next()).toMatchObject({ src: 21, pgn: 60928 });
    }));
    expect(gateway.clients).toBe(2);
    first.socket.write("18EA15");
    first.socket.write("0E 00 EE 00\r\n19F2140E 00 FF FF FF FF FF FF FF\r\n");
    expect(await first.next()).toMatchObject({ src: 21, pgn: 60928 });
    first.socket.write("0DF20E0E 00 FC FF FF FF FF FF FF\r\n");
    for (const client of [first, second]) {
      const reply = await client.next();
      expect(reply).toMatchObject({ pgn: 127501, src: 43 });
      expect(reply.data[1]! & 3).toBe(0);
    }
    expect(gateway.violations).toMatchObject([{ pgn: 127508 }]);
  } finally {
    first.socket.destroy();
    second.socket.destroy();
    await gateway.close();
  }
});
