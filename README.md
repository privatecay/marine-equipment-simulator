# Marine Instrument Lab

Marine Instrument Lab lets you recreate your boat’s NMEA 2000 network without
plugging in any hardware. Choose the gear you have on board from the
[Device Library](https://github.com/privatecay/device-library) and install it
on a virtual boat. The lab saves each boat’s devices and settings so you can
pick up where you left off.

Your virtual instruments can stream sample readings like depth, water
temperature and battery voltage over your local Ethernet or Wi-Fi network.
Use the lab as a data source for [Signal K](https://signalk.org/) to test
your apps and dashboards from shore.

## Get started

From the repository root, use Node 22+ and pnpm to run `pnpm install --frozen-lockfile`
and `pnpm dev:simulator`. Open [the simulator](http://127.0.0.1:8080).
The Yacht Devices RAW stream listens on TCP `127.0.0.1:2223`. Stop any other simulator using those ports first. After installation, the simulator and catalog work offline.
See [the Docker setup](deploy/README.md) for Signal K.

By default, only this computer can connect. To connect from other devices on
a trusted local network, set `SIM_HOST` to this computer’s LAN IP address
before starting the lab. Use that address in place of `127.0.0.1` for both
the simulator and the data stream.

## Build a boat

1. **My boats** → **Clone** starts with a copy of the active boat. **New boat**
   starts empty. Both activate the new boat immediately, including for other
   users and TCP clients connected to the same simulator.
2. **Device library** lists only models the lab can simulate. Filter by
   manufacturer or function, or search for a model or PGN. **Add to boat**
   opens the editor. Set the baseline readings,
   power, timing and identity, then choose **Add device**. Multiple copies of a
   model get independent identities and settings.
3. **Simulator** shows up to seven measurements from powered instruments,
   preferring the lowest instance for each measurement. Tap a reading to edit its
   source. The helm shows simulated samples, with depth in feet and temperature
   in °F. The editor uses metres and °C. A dash means no sample is available.
   Use the pulse button to see recent network traffic.
4. Toggle instruments on or off in the list or choose a scenario. Switch
   channels are numbered; the simulator does not assume what is wired to
   them. Channel scenarios affect switch instance 0. Each boat
   saves its own settings and scenario, not the momentary fluctuations. Activating
   a boat restarts its scenario clock. The gauge color bands are illustrative,
   not manufacturer operating limits.
5. **My boats** → **Export** downloads just the active boat as versioned JSON.
   Review model names and serial numbers before sharing. **Import** saves a new
   boat; enter a different name if the original already exists.

All boats are stored on the simulator host in `apps/simulator/data/devices.json`
by default, or in `SIM_DATA_DIR`. Existing single configurations appear as
**My Boat**. Back up the data directory before upgrading: after the first save,
older versions cannot read the multi-boat file. Restore the backup to roll back.
Do not expose the manager or RAW stream to the public internet.

## Development

The simulator UI and server are in `apps/simulator`. The reusable TypeScript
engine in `packages/nmea-sim` uses CANboatJS. Both packages pin a commit of
the public [device library](https://github.com/privatecay/device-library).
For new equipment, follow the library's
[equipment checklist](https://github.com/privatecay/device-library/blob/main/EQUIPMENT_SPEC.md).
The catalog, editable fields and artwork are loaded locally, not fetched at runtime.
To upgrade, change both package manifests to the same reviewed commit,
run `pnpm install`, then commit the lockfile with the manifest changes.
Register new roles in `profiles.ts` and add any missing message encoders
and tests. No personal boat configuration is needed.

Run `pnpm test` for engine tests. For browser and server tests, run
`pnpm exec playwright install chromium webkit` then `pnpm test:e2e`.
