import { FromPgn } from "@canboat/canboatjs";
import { describe, expect, it } from "vitest";
import { DeviceBus, DIGITAL_SWITCH, parseYdwgLine, profiles, type BusConfig } from "./index.js";

const hex = (bytes: number[]) => bytes.map(b => b.toString(16).padStart(2, "0")).join(" ").toUpperCase();
const frames = (lines: string[]) => lines.map(line => parseYdwgLine(line)!);

function star(changes: Partial<(typeof profiles)[string]["template"]> = {}) {
  const device = { ...structuredClone(profiles[DIGITAL_SWITCH]!.template), ...changes };
  const saved: BusConfig[] = [];
  const bus = new DeviceBus({ scenario: "normal", devices: [device] }, config => { saved.push(config); return true; }, 0);
  const vreg = (data: number[], { dst = device.src, src = 14 } = {}) =>
    bus.receive({ pgn: 61184, src, dst, data, line: "" }, 100);
  const values = () => (saved.at(-1)?.devices[0] ?? device).values;
  return { device, bus, vreg, values };
}

describe("Safiery STAR-Power as a VE.Can digital switching device", () => {
  it("broadcasts 0xDF07 status and 0xDF08 control for all 12 channels at its period, priority 7", () => {
    const { device, bus } = star();
    const sent = frames(bus.tick(0));
    expect(sent).toHaveLength(24);
    expect(sent.every(f => f.pgn === 61184 && f.dst === 255 && f.prio === 7 && f.src === device.src)).toBe(true);
    expect(hex(sent[0]!.data)).toBe("66 99 07 DF 00 00 00 00");
    // A 30 A channel has no PWM; a 10 A channel reports its dimming level.
    expect(hex(sent[12]!.data)).toBe("66 99 08 DF 00 FF 02 00");
    expect(hex(sent[18]!.data)).toBe("66 99 08 DF 06 64 02 00");
    expect(bus.tick(1000)).toEqual([]);
    expect(bus.tick(5000)).toHaveLength(24);
  });

  it("answers register requests by broadcast and NACKs only addressed requests it can't serve", () => {
    const { device, vreg } = star();
    expect(frames(vreg([0x66, 0x99, 0x01, 0x00, 0x02, 0xdf, 0xff, 0xff])).map(f => hex(f.data)))
      .toEqual(["66 99 02 DF 0C 00 00 00"]);
    const mode = frames(vreg([0x66, 0x99, 0x01, 0x00, 0x06, 0xdf, 0xff, 0xff]));
    expect(mode.map(f => hex(f.data.slice(4)))[0]).toBe("00 01 FF 03");
    expect(mode.map(f => hex(f.data.slice(4)))[6]).toBe("06 02 FF 07");
    const page = frames(vreg([0x66, 0x99, 0x01, 0x00, 0x00, 0xdf, 0x00, 0xff]));
    expect(page).toHaveLength(2 + 5 * 12);
    expect(hex(page[0]!.data)).toBe("66 99 01 DF 00 00 10 00");

    const [nack] = frames(vreg([0x66, 0x99, 0x01, 0x00, 0x02, 0x01, 0xff, 0xff]));
    expect(nack).toMatchObject({ dst: 14, src: device.src });
    expect(hex(nack!.data)).toBe("66 99 02 00 02 01 00 80");
    expect(vreg([0x66, 0x99, 0x01, 0x00, 0x02, 0x01, 0xff, 0xff], { dst: 255 })).toEqual([]);
    expect(vreg([0x66, 0x99, 0x01, 0x00, 0x02, 0xdf, 0xff, 0xff], { dst: device.src + 1 })).toEqual([]);
    expect(vreg([0x27, 0x99, 0x01, 0x00, 0x02, 0xdf, 0xff, 0xff])).toEqual([]);
  });

  it("switches and dims channels on an addressed 0xDF08 write, saves them and confirms by broadcast", () => {
    const { device, vreg, values } = star();
    const on = frames(vreg([0x66, 0x99, 0x08, 0xdf, 0x00, 0xff, 0x01, 0x00]));
    expect(values().ch1).toBe(1);
    expect(on.map(f => [f.dst, hex(f.data)])).toEqual([
      [255, "66 99 07 DF 00 09 00 00"], [255, "66 99 08 DF 00 FF 01 00"],
    ]);
    // PWM is ignored on the 30 A on/off channels.
    vreg([0x66, 0x99, 0x08, 0xdf, 0x01, 0x28, 0x01, 0x00]);
    expect(values()).toMatchObject({ ch2: 1 });
    expect(values().dim2).toBeUndefined();
    const dimmed = frames(vreg([0x66, 0x99, 0x08, 0xdf, 0x07, 0x28, 0x00, 0x00]));
    expect(values()).toMatchObject({ ch8: 0, dim8: 40 });
    expect(hex(dimmed[1]!.data)).toBe("66 99 08 DF 07 28 02 00");

    expect(vreg([0x66, 0x99, 0x08, 0xdf, 0x00, 0xff, 0x02, 0x00], { dst: 255 })).toEqual([]);
    const [bad] = frames(vreg([0x66, 0x99, 0x08, 0xdf, 0x0c, 0xff, 0x01, 0x00]));
    expect(hex(bad!.data)).toBe("66 99 02 00 08 DF 00 82");
    expect(device.values.ch1).toBe(0);
  });

  it("sends saved channel names as 130060 custom names keyed by channel index", () => {
    const { bus } = star({ channelLabels: { ch2: "Fridge", ch9: "Galley" } });
    const parser = new FromPgn({ returnNulls: false, useCamel: true, resolveEnums: false, format: -1 });
    const labels = bus.discover(130060, 255).map(line => parser.parseString(line) as { fields: Record<string, unknown> } | undefined)
      .filter(Boolean).map(m => m!.fields);
    expect(labels).toEqual([
      { hardwareChannelId: 1, pgn: 61184, parameterFieldNumber: 0, label: "Fridge" },
      { hardwareChannelId: 8, pgn: 61184, parameterFieldNumber: 0, label: "Galley" },
    ]);
  });
});
