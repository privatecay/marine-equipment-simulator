# Marine Equipment Simulator

Marine Equipment Simulator lets you recreate your boat’s NMEA 2000 network without
plugging in any hardware. Choose the gear you have on board from the
[Marine Equipment Library](https://github.com/privatecay/marine-equipment-library) and install it
on a virtual boat. The simulator saves each boat’s devices and settings so you can
pick up where you left off.

Your virtual instruments can stream sample readings like depth, water
temperature and battery voltage over your local Ethernet or Wi-Fi network.
Use the simulator as a data source for [Signal K](https://signalk.org/) to test
your apps and dashboards from shore.

## Get started

For a server, NAS or Raspberry Pi, use the [standalone Docker installation](deploy/README.md).
The image includes the simulator, engine, and an offline Marine Equipment Library snapshot.
Use **About & updates** in the footer to see the running build, active catalog
and bundled simulation profile revisions.
**Check for updates** is optional: it asks GitHub for the latest stable release,
caches successful results for an hour and never installs anything.

To run from source, use Node 24 and pnpm 12.26.0 to run `pnpm install --frozen-lockfile`
and `pnpm dev:simulator`. Open [the simulator](http://127.0.0.1:8080).
The Yacht Devices RAW stream listens on TCP `127.0.0.1:2223`. Stop any other simulator using those ports first. After installation, the simulator and catalog work offline.
See [the Docker setup](deploy/README.md) for Signal K.

By default only this computer can connect and nothing is advertised.

## Discover the simulator in Conn on iPhone

For a NAS, follow [Linux Docker and Bonjour](deploy/README.md#bonjour-on-a-linux-nas).
From source, stop the previous instance and run this from the repository root
with Node 24 and pnpm 12.26.0. Replace `192.168.1.42` with the computer's
primary IPv4 address on your **trusted lab network**. Reuse your existing
`SIM_DATA_DIR` if you already have boats; this example starts a new lab outside
the checkout.

```sh
pnpm install --frozen-lockfile
SIM_DATA_DIR="$HOME/.local/share/marine-equipment-simulator" \
  SIM_RAW_HOST=192.168.1.42 SIM_BONJOUR=on pnpm dev:simulator
```

Leave `SIM_HOST` unset: it changes the bind address for **both** services.
`SIM_RAW_HOST` changes only RAW TCP (`2223`); the manager stays at
http://127.0.0.1:8080. Omit `SIM_BONJOUR=on` for manual LAN access only.
Stop and restart without either network setting to return to loopback.

Connect the iPhone to the same LAN, allow Conn Local Network access and
choose **Marine Equipment Simulator** as a simulated source. Set
`SIM_BONJOUR_NAME="Workshop Simulator"` to distinguish installations. If multicast
is blocked, enter the lab's LAN address and TCP port `2223` manually.
Use a DHCP reservation and allow local mDNS (UDP `5353`) and TCP `2223`.

The service `_ydwg-raw._tcp.local.` points to a stable `equip-sim-….local`
hostname with TXT `v=1`, `source=simulated`, and `id=<UUID>` from
`lab-id.txt` in the data directory. Preserve it across upgrades; omit it when
copying boats to a different lab. The ID identifies the installation, not the
active boat. Boat names aren't broadcast.

Keep a separate lab Wi-Fi/VLAN and Conn configuration for ongoing testing.
RAW accepts unauthenticated simulated switch commands. Never bridge it to
physical gateways, a live Signal K installation or the internet. Before
going aboard, disconnect the lab and verify the live source before relying
on readings or controls. Bonjour metadata is not authentication.

## Build a boat

1. The boat menu at the top of **Simulator** shows the active boat. Choose
   another saved boat there to switch to it. **Manage** → **Clone boat** starts
   with a copy of the active boat, and **New boat** starts empty. Switching,
   cloning and creating all take effect immediately, including for other users
   and TCP clients connected to the same simulator. **Manage** also renames or
   deletes the active boat.
2. In **Simulator**, choose **Add from Library**. The library also lists
   **Catalog only** equipment for reference. Open **Specifications** to browse
   its details, or select **Simulatable only** to hide it. Filter by manufacturer or
   function, or search for a model or PGN. **Add to boat** adds the model right
   away with its default readings, and you stay in the library to add more.
   Each copy gets its own source address, instance, serial and unique number.
   Choose **Configure** in the confirmation to open the new instrument.
3. Select an instrument in the list to open its page. Readings are grouped
   under the PGN that carries them, with its instance and rate. **Identity and
   labels** lists the PGNs a client must request: address claim (60928),
   product information (126996), configuration information (126998) and, for
   switch banks, channel labels (130060). **Instruments** or the browser's back
   button returns to the list, where the power switches also work.
   Like a live bus, measurements fluctuate gently around the saved readings,
   and the page shows what is being sent; switches and settings stay exactly
   as set. **NMEA 2000** in the sidebar decodes everything on the network,
   including commands written by TCP clients. Each message is broken into one
   row per field, under its source address, manufacturer, model, installer
   label and PGN. **Latest values** shows the most recent message of each kind
   with its repeat interval; **Message log** shows them in order. Type words to
   match anything, or narrow with `src:`, `pgn:`, `mfg:`, `model:`, `name:` and
   `field:` (commas mean either, as in `src:65,66`). You can also select a
   source, manufacturer, PGN or field name in the table to filter by it.
   Unavailable (NA) fields are hidden unless you ask for them. Each
   instrument's page has the same table under **Network messages**, limited
   to what that source sends and what is addressed to it, such as a client's
   switch command.
4. On an instrument's page, **Edit** changes its readings, power, timing,
   identity and labels. **Duplicate** adds a copy and opens it. **Remove**,
   here or on its row in the instrument list, takes it off the boat straight
   away, without asking first. Every device has an optional **Installer label**,
   sent as 126998 Installation Description #1 when requested and whenever it
   changes. Switch banks also take a label per channel, sent as a 130060
   Label for that indicator of the bank's 127501 every 5 s, on request and when
   changed. Labels are 1–70 (installer) or 1–32 (channel) printable ASCII
   characters and are saved, exported and imported with the boat.
5. Toggle instruments on or off in the list. To stage a situation, change the
   instruments as it would: lower a battery's voltage, stop the engine, switch
   channels, or power everything off for a silent bus. Switch channels are
   numbered; the simulator does not assume what is wired to them unless you
   label them. Each boat saves its own settings, not the momentary
   fluctuations. Boats saved with a scenario load without it.
6. **Manage** → **Export boat** downloads just the active boat as versioned JSON.
   Review model names and serial numbers before sharing. **Import boat** saves a
   new boat; enter a different name if the original already exists.

All boats are stored on the simulator host in `apps/simulator/data/devices.json`
by default, or in `SIM_DATA_DIR`. Existing single configurations appear as
**My Boat**. Back up the data directory before upgrading: after the first save,
older versions cannot read the multi-boat file. Restore the backup to roll back.
Do not expose the manager or RAW stream to the public internet.

## Marine Equipment Library updates

On startup and every six hours the simulator checks the public
[Marine Equipment Library feed](https://privatecay.github.io/marine-equipment-library/lab-catalog.json)
in the background. **Refresh library** checks immediately. Only the simulator
host contacts Pages; it sends no boat data. Catalog descriptions, specifications
and approved illustrations can update without a new Docker image.

The last validated snapshot (`lab-catalog.json` in the data directory) remains
available offline. A missing or invalid cache falls back to the bundled catalog.
Set `SIM_CATALOG_SYNC=off` to disable automatic and manual catalog downloads.
`SIM_CATALOG_SYNC=bundled` also ignores an earlier download, so the Library shows
exactly what this build ships. Use it when the build's simulations are newer
than the published feed, for example while testing an unreleased library.
This is independent of checking for new application releases.

Only the installed engine can simulate devices. A model needs a supported
profile ID, matching simulation definition and the same simulated PGNs.
New or incompatible profiles are **Catalog only** until the engine supports
them. Refreshing never changes boat settings or executes downloaded code.

### Message replay

Library models observed on a real boat (CZone COI, Simrad NAC-2, NSX 3012UW and
Precision-9, Fusion MS-RA770, Airmar DST810 and Yacht Devices YDEG-04) carry
their message list in the library's `simulation.json`. One generic player sends
it: each message at its observed interval, priority and framing (single frame,
fast packet or ISO transport BAM). There is no per-model encoder.

- A unit with several nodes claims consecutive source addresses and unique
  numbers, and answers 60928, 126996 and 126998 for each.
- Only the readings on the instrument page change what is sent. Measurements
  fluctuate gently; settings and switches stay as set. Proprietary status,
  routes, satellites and media text replay as fixed content.
- A switch bank such as the COI accepts 127502 for its instance and reports the
  new 127501 state. Its proprietary status doesn't follow the channels unless
  [CZone switching](#czone-switching-experimental) is on. Commands are never
  replayed on a timer.
- The device period only slows replay: 1000 keeps the observed rates, 2000
  doubles every interval.

The COI and DST810 report the Model IDs `C1 (80-911-0120-00)` and `DST XXX`.
Boats saved with the earlier Control 1 and DST810 listings upgrade when loaded,
keeping channel states and names. The COI reports outputs 13–16 as unavailable
until they are set, and its first twelve are only on or off.

Banks and sensors get the next free instance. A unit that sends 127501, such as
the NAC-2, takes a switch bank number too. The YDEG-04 and the COI report battery
voltage on 127508 with their engine and switch bank instances, as observed, so
on a boat whose shunt also uses that instance, give one of them another.

### Victron charger simulation

Use **Add from Library** and choose Victron Energy. These are simulated
GX gateway measurements, not native transmissions or hardware controls.
The SmartSolar MPPT 100/30 and Orion XS 12/12-50A send output and input
voltage/current on PGN 127508, with PGN 127506 identifying the DC type.
The Smart IP43 12/30 (3) sends one 127508 per bank with a shared 30 A budget.
No battery temperature, state of charge or proprietary messages are invented.

**First instance** reserves consecutive battery/DC instances. With the default
shunts at 0 and 1, adding the MPPT next uses 2 for the charging output and 3
for the PV input. The Orion uses the same output-first order. The IP43 uses
bank order. Each virtual device has one source address. The default 1500 ms
period is a lab setting, not a measured GX transmission rate.

### Safiery STAR-Power digital switching

Add the STAR-Power from the library. Channels 1–6 are 30 A on/off; channels 7–12
are 10 A and dimmable (0–100 %). Name channels and set their state in **Edit**.

Safiery publishes no message list. Venus OS 3.70 supports the STAR range natively
over VE.Can, and Victron's *VE.Can registers* document (v24, page 0xDF) defines how
such switching devices talk to it, so the simulator follows that:

- Victron registers (VREGs) on PGN 61184 with header `66 99`, priority 7: 0xDF07
  channel status and 0xDF08 on/off and dimming for each channel, broadcast every
  5 s, on change and on request. 0xDF00–0xDF02, 0xDF05 and 0xDF06 are answered on
  request (VREQ 0x0001). The 30 A channels are Toggle type; the 10 A channels are
  Dimming type.
- An addressed 0xDF08 write from a client switches or dims a channel and is
  confirmed by broadcast. Addressed requests it can't serve get a NACK (0x0002).
- Named channels go out as PGN 130060 custom names (parameter field 0).

Assumed, because no source says: channel indexes start at 0, the 5 s status
period, the channel index as the label's hardware channel ID, and the
manufacturer (2046) and product (1224) codes in 60928 and 126996. No 127501
switch bank is sent, so clients that only read standard switch banks won't see
the channels.

### CZone switching (experimental)

Set `SIM_CZONE=standard` or `SIM_CZONE=proprietary` to let RAW clients switch
CZone circuits on the switch bank at instance 0 (the CZone COI) with
BEP's proprietary PGN 65280. The simulator reports circuit status on PGN 65284
every second and on every change. It is off by default.

| Mode | Accepts | Reports |
|---|---|---|
| `standard` | 65280 and 127502 | 65284 and 127501 |
| `proprietary` | 65280 only | 65284 only; CZone channels read as unavailable in 127501 |

Only on (`F1`, `40`) and off (`F2`, `40`) are supported; dimming is not.
A command is `1CFF00ss 27 99 <circuit ID> 00 00 <sender> <operation> 08`,
sent as two frames. Each circuit is mapped to a switch channel, which holds its
state. A mapped output reads off rather than unavailable, and the bank's fixed
65284 replay is replaced by this status. Toggling that channel in the simulator acts like a keypad press: it
reports status without a command frame. The built-in circuits are:

| Circuit | Circuit ID | Status module | Bit | Channel |
|---|---|---|---|---|
| Cabin Battery | `0x12` | `0x1A` | 0 | 1 |
| Anchor Light | `0x13` | `0x1A` | 1 | 2 |
| Stereo | `0x18` | `0x1A` | 8 | 3 |
| Aquarium | `0x14` | `0x1A` | 5 | 4 |
| Cabin | `0x15` | `0x1A` | 7 | 5 |
| Bilge Pump | `0x16` | `0x1C` | 0 | 7 |
| Chartplotter | `0x17` | `0x1C` | 2 | 10 |
| Nav Lights | `0x10` | `0x1A` | 4 | 13 |
| Cockpit | `0x11` | `0x1C` | 14 | 14 |

The status modules and other status bits come from captured traffic in
[signalk-czone](https://github.com/mattsmitchell/signalk-czone) (commit
`e4facaa`, MIT), as do the bits for Nav Lights and Cockpit, which use the
captured Bimini and Deck slots. The other bits, the circuit IDs and the
channels are invented, with the anchor light on 2 and the bilge pump on 7. The manager shows each name
under its channel on the CZone switch bank. To use your own
circuits, set `SIM_CZONE_CONFIG` to a JSON file in the data directory, for
example `/data/czone.json`. Use the same fields as `CZONE_SEED` in
`packages/nmea-sim/src/czone.ts`.

The protocol has not been verified on a real boat. These timings and values
are assumptions, each a field in the file:

- **`sequenceKey`:** a command's frames are matched by source, circuit ID and sender.
- **`sequenceTimeoutMs`:** an incomplete command is dropped after 1 s.
- **`statusPeriodMs` and `reportOnChange`:** status is sent every second and on every change.
- **`statusByte`:** status byte 3 is `0x1F`.
- **`modes`:** which PGNs each mode accepts and reports.
- **`labelPeriodMs`:** circuit names are sent as standard Label (130060) frames
  every 5 s, and to anyone sending an ISO Request for 130060. Each label names its
  circuit's indicator in 127501: instance field 1 is the bank, and parameter field
  N + 1 is channel N. Plotters show CZone names, but how CZone actually sends
  them is unknown. A channel label saved in the simulator replaces the circuit
  name. In `proprietary` mode the CZone channels aren't in 127501, so they
  aren't labelled.

Replace them with captures from a boat when you have them.

65280 is not one of the PGNs the RAW gateway forwards, so each frame is
recorded as a violation and logged as expected for CZone testing. Malformed or
out-of-order frames are logged and ignored. Use this on a lab network only,
never on a real CAN bus.

## Development

The simulator is one package, `@privatecay/marine-equipment-simulator`, with two entry points:

- `@privatecay/marine-equipment-simulator` is the reusable TypeScript engine from
  `packages/nmea-sim`: device bus, codecs and RAW TCP gateway, using CANboatJS.
- `@privatecay/marine-equipment-simulator/server` exposes `startSimulator` from
  `apps/simulator`, which also holds the UI.

Importing either one opens no sockets. `pnpm build` compiles both;
`pnpm build:engine` compiles only the engine for projects that embed it. The
[Marine Equipment Library](https://github.com/privatecay/marine-equipment-library) pin is in `package.json`.
For new equipment, follow the library's
[equipment checklist](https://github.com/privatecay/marine-equipment-library/blob/main/EQUIPMENT_SPEC.md).
The pin provides simulation definitions and the offline fallback. Approved front
views appear on instruments, with alternate views in the library where available.
The bundled sprite remains the fallback. Catalog-only devices stay off the bus.

[Marine Equipment Library update](.github/workflows/library.yml) updates that build-time
pin separately from live catalog sync. It checks every six hours
and on manual dispatch. Once the library's Pages workflow succeeds on its
current `main`, it opens or refreshes one review PR. Follow the compatibility
run linked there before merging. This requires GitHub Actions to be allowed
to create pull requests in the lab repo; no cross-repo write token is needed.
To update manually, run `pnpm library:update` for the latest commit on the
library's `main`, or pass a full commit SHA. Commit `package.json` with
`pnpm-lock.yaml`.
Register new roles in `profiles.ts` and add any missing message encoders
and tests. The engine tests check the PGNs emitted for every simulated profile.
The RAW gateway records client frames other than ISO requests and 127502 as
violations. An embedding bus can implement the optional `receive` hook to
process them anyway, for example to emulate proprietary commands.

Run `pnpm test` for engine and discovery tests. For browser and server tests, run
`pnpm exec playwright install chromium webkit` then `pnpm test:e2e`.

## Publishing

[Publish simulator](.github/workflows/publish.yml) runs the same checks as a
pull request, including a disposable Docker/Signal K integration test. Successful
pushes to `main` publish `ghcr.io/privatecay/marine-equipment-simulator:edge` for
Linux AMD64 and ARM64. After the first push, set the GHCR package visibility
to **Public** and confirm anonymous pulls work; repository visibility alone
does not grant access to the image.

For a stable release, set a new `X.Y.Z` in `package.json`, merge to main, then
push a `vX.Y.Z` tag on that commit. The workflow rejects mismatched or reused versions, publishes
`:X.Y.Z` and `:latest`, and creates a GitHub release with generated notes,
Compose file, optional Bonjour override and updater. Protect release tags and never move them. First
publish `edge` and configure package visibility before advertising the installer.
For a local two-platform build without publishing:
`pnpm release:simulator ghcr.io/privatecay/marine-equipment-simulator edge --check`.
