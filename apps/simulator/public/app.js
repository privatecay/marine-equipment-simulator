const byId = (id) => document.getElementById(id);
const rack = byId("devices");
const page = byId("instrument-page");
const boatMenu = byId("boat-menu");
const editor = byId("editor");
const form = byId("form");
const fields = byId("fields");
const boatEditor = byId("boat-editor");
const boatForm = byId("boat-form");
const switchStates = ["Off", "On", "Error", "Unavailable"];
const fluids = ["Fuel", "Fresh water", "Waste"];

let state;
let draft;
let polling;
let saving = false;
let feedbackTimer;
let library;
let libraryRevision;
let libraryRequest = 0;
let boatDraft;
let shownSrc;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

// WebKit resolves gradient references in external <use> symbols against the
// page. Keep our bundled sprite and its paint definitions in the same document.
async function fetchArtwork() {
  const response = await fetch("/instruments.svg");
  if (!response.ok) throw new Error("Instrument artwork unavailable");
  const sprite = new DOMParser().parseFromString(await response.text(), "image/svg+xml");
  document.querySelector(".symbols").append(...sprite.querySelectorAll("svg > defs, svg > symbol"));
}

let artworkLoad;
const loadArtwork = () => artworkLoad ??= fetchArtwork().catch(error => console.warn(error));

function illustration(role, item) {
  const paths = item?.views ?? state?.artwork[role] ?? {};
  const views = Object.keys(paths);
  if (views.includes("front")) {
    const image = element("img", undefined, "instrument");
    image.alt = "";
    const url = view => `${paths[view]}?v=${item ? libraryRevision : state.catalog.revision}`;
    image.src = url("front");
    if (!item || views.length === 1) return image;
    const group = element("div");
    const controls = element("div", undefined, "view-picker");
    for (const view of views) {
      const button = element("button", view[0].toUpperCase() + view.slice(1));
      button.setAttribute("aria-pressed", String(view === "front"));
      button.addEventListener("click", () => {
        image.src = url(view);
        for (const option of controls.children) option.setAttribute("aria-pressed", String(option === button));
      });
      controls.append(button);
    }
    group.append(image, controls);
    return group;
  }
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 200 120");
  svg.setAttribute("class", "instrument");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  // A catalog model without an approved picture still has its drawn symbol, if the sprite has one.
  if (item && item.make !== "Generic" && !byId(item.profile)) {
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.classList.add("missing-art", "icon");
    use.setAttribute("href", "#library-icon");
  } else {
    use.setAttribute("href", `#${role}`);
  }
  svg.append(use);
  return svg;
}

function options(select, entries) {
  select.replaceChildren(...entries.map(([value, label]) => {
    const option = element("option", label);
    option.value = value;
    return option;
  }));
}

function message(id, text = "") {
  const box = byId(id);
  box.hidden = !text;
  box.textContent = text;
}

// A link gives the toast longer to stay up and lets it take clicks.
function feedback(text, link) {
  clearTimeout(feedbackTimer);
  const box = byId("feedback");
  box.replaceChildren(text);
  if (link) box.append(" ", link);
  feedbackTimer = setTimeout(() => box.replaceChildren(), link ? 6000 : 2800);
}

function roleName(role) {
  if (state.profiles[role].dcChannels) return "GX charger";
  const group = state.profiles[role].instanceGroup;
  return group.charAt(0).toUpperCase() + group.slice(1);
}

const onOff = ["Off", "On"];
const isChannel = key => /^ch\d+$/.test(key);

function choices(role, key) {
  const { nodes, fields: specs } = state.profiles[role];
  const spec = specs[key];
  // Outputs the unit may report as unavailable, e.g. the COI's 13–16.
  if (isChannel(key) && spec?.max === 3) return switchStates;
  if ((isChannel(key) || nodes) && spec?.min === 0 && spec.max === 1 && spec.step === 1) return onOff;
  if (role === "tank" && key === "fluid") return fluids;
}

const identityNames = {
  manufacturerCode: "Manufacturer code", uniqueNumber: "Unique number", modelId: "Model ID",
  serialCode: "Serial code", label: "Installer label", channelLabels: "Channel labels",
};

function fieldName(role, key) {
  if (role === "tank" && key === "fluid") return "Fluid";
  return state.profiles[role].fields[key]?.label ?? identityNames[key];
}

// The CZone bank's circuit for this channel, if CZone maps one onto it.
function czoneCircuit(device, key) {
  const czone = state.czone;
  if (!czone || device.role !== "switch" || device.instance !== czone.bankInstance) return;
  return czone.circuits.find(circuit => `ch${circuit.channel}` === key);
}

function hasChannelLabels(role) {
  return state.profiles[role].pgns.some(use => use.pgn === 130060);
}

// The name shown for a channel: the saved label, else the CZone circuit name.
function channelName(device, key) {
  return device.channelLabels?.[key] ?? czoneCircuit(device, key)?.name;
}

// Every PGN this device sends. The CZone bank also reports its circuits in 65284, and in
// proprietary mode only there.
function pgnUses(device) {
  const uses = state.profiles[device.role].pgns;
  const czone = state.czone;
  if (!czone || device.role !== "switch" || device.instance !== czone.bankInstance) return uses;
  const circuits = czone.circuits.map(circuit => `ch${circuit.channel}`);
  const only = !czone.reports.includes(127501);
  // The emulation's 65284 replaces the fixed one the unit otherwise replays.
  return [
    ...uses.filter(use => use.pgn !== 65284).map(use => use.pgn !== 127501 || !only ? use
      : { ...use, fields: use.fields.filter(key => !circuits.includes(key)), note: "CZone circuits are only in 65284" }),
    ...(czone.reports.includes(65284) ? [{
      pgn: 65284, name: state.pgnNames[65284], fields: circuits, schedule: "czone", note: "CZone circuit on/off bits",
    }] : []),
  ];
}

// Library devices with replay data claim one address per node.
function nodeCount(role) {
  return state.profiles[role].nodes?.length ?? 1;
}

// Mirrors deviceNodes() in the engine.
function deviceNodes(device) {
  const { nodes, template } = state.profiles[device.role];
  return (nodes ?? [undefined]).map((node, i) => ({
    src: device.src + i,
    uniqueNumber: device.uniqueNumber + i,
    modelId: !node || (i === 0 && device.modelId !== template.modelId) ? device.modelId : node.modelId,
  }));
}

function sourcesOf(src) {
  const device = state?.config.devices.find(d => d.src === src);
  return device ? deviceNodes(device).map(node => node.src) : [src];
}

function schedule(use, device) {
  // Replayed messages keep their observed intervals; a device period above 1000 ms stretches them.
  if (use.periodsMs) {
    const scale = Math.max(1, device.periodMs / 1000);
    return `Every ${use.periodsMs.map(period => Math.round(period * scale)).join(" and ")} ms`;
  }
  if (use.schedule === "device") return `Every ${device.periodMs} ms`;
  if (use.schedule === "czone") return `Every ${state.czone.statusPeriodMs} ms`;
  if (use.schedule === "labels") return `Every ${state.labelPeriodMs / 1000} s and on request`;
  return "On request";
}

function numbers(list) {
  const contiguous = list.every((n, i) => i === 0 || n === list[i - 1] + 1);
  return contiguous && list.length > 2 ? `${list[0]}–${list.at(-1)}` : list.join(", ");
}

// "Channels 1–12, dimming 7–12", or a list of fields by name.
function describeFields(role, keys) {
  const numbered = prefix => keys.map(key => new RegExp(`^${prefix}(\\d+)$`).exec(key)?.[1]).filter(Boolean).map(Number);
  const channels = numbered("ch");
  const dimming = numbered("dim");
  if (!channels.length || channels.length + dimming.length !== keys.length) return keys.map(key => fieldName(role, key)).join(", ");
  const text = `Channel${channels.length === 1 ? "" : "s"} ${numbers(channels)}`;
  return dimming.length ? `${text}, dimming ${numbers(dimming)}` : text;
}

function pgnHeading(use, device) {
  const head = element("p", undefined, "pgn-head");
  const meta = [schedule(use, device)];
  if (use.instanceOffset !== undefined) meta.unshift(`Instance ${device.instance + use.instanceOffset}`);
  if (use.node !== undefined && nodeCount(device.role) > 1) meta.unshift(`Source ${device.src + use.node}`);
  if (use.note) meta.push(use.note);
  head.append(element("span", `PGN ${use.pgn}`, "pgn-number"), element("span", use.name, "pgn-name"),
    element("span", meta.join(" · "), "pgn-meta"));
  return head;
}

// What a device's identity or label PGN currently says.
function identityValue(device, key) {
  if (key === "label") return device.label ?? "Not set";
  if (key === "channelLabels") {
    const reported = pgnUses(device).filter(use => use.schedule === "device").flatMap(use => use.fields);
    const named = Object.keys(state.profiles[device.role].fields)
      .filter(key => isChannel(key) && reported.includes(key) && channelName(device, key));
    return named.length ? `${named.length} channel${named.length === 1 ? "" : "s"} named` : "None set";
  }
  const nodes = deviceNodes(device);
  if (key === "modelId") {
    return nodes.length === 1 ? nodes[0].modelId : nodes.map(node => `${node.src}: ${node.modelId}`).join(" · ");
  }
  if (key === "uniqueNumber" && nodes.length > 1) return `${nodes[0].uniqueNumber}–${nodes.at(-1).uniqueNumber}`;
  return String(device[key]);
}

function action(device, index, key, label, className) {
  const button = element(key === "open" ? "a" : "button", label, className);
  if (key === "open") button.href = `#device/${device.src}`;
  else button.type = "button";
  button.dataset.action = key;
  button.dataset.index = index;
  const verb = key === "power" ? "Power" : label;
  button.setAttribute("aria-label", `${verb ? `${verb} ` : ""}${device.modelId}, source ${device.src}`);
  return button;
}

function powerSwitch(device, index) {
  const power = action(device, index, "power", device.online ? "Online" : "Offline", "power");
  power.setAttribute("role", "switch");
  power.setAttribute("aria-checked", String(device.online));
  return power;
}

function deviceMeta({ role, src, instance }) {
  const count = instanceCount(role);
  const sources = nodeCount(role) === 1 ? src : `${src}–${src + nodeCount(role) - 1}`;
  return `SRC ${sources} · ${count === 1 ? `Instance ${instance}` : `Instances ${instance}–${instance + count - 1}`}`;
}

function artwork(role) {
  return illustration(role === "environment" ? "multisensor" : role);
}

function deviceRow(device, index) {
  const row = element("li", undefined, device.online ? "device" : "device offline");
  const head = element("div", undefined, "device-head");
  const heading = element("h3");
  const link = action(device, index, "open", "", "device-link");
  link.append(artwork(device.role), element("span", device.modelId, "device-name"), element("span", deviceMeta(device), "device-meta"));
  heading.append(link);
  head.append(heading, powerSwitch(device, index), action(device, index, "remove", "Remove", "ghost danger"));
  row.append(head);
  return row;
}

// The instrument's own page: everything it sends, grouped by PGN, and what can be changed.
function devicePage(device, index) {
  const { role, modelId, src, online, periodMs, values } = device;
  const card = element("article", undefined, online ? "panel device-page" : "panel device-page offline");
  const head = element("div", undefined, "device-head");
  const title = element("div", undefined, "device-title");
  const heading = element("h2", modelId);
  heading.id = "instrument-title";
  heading.tabIndex = -1;
  title.append(element("p", roleName(role), "eyebrow"), heading, element("p", deviceMeta(device), "device-meta"));
  head.append(artwork(role), title, powerSwitch(device, index));

  const groups = element("div", undefined, "pgn-groups");
  const shown = new Set();
  const uses = pgnUses(device);
  for (const use of uses.filter(use => use.schedule === "device" || use.schedule === "czone")) {
    const group = element("section", undefined, "pgn");
    const from = use.node !== undefined && nodeCount(role) > 1 ? ` from source ${src + use.node}` : "";
    group.setAttribute("aria-label", `PGN ${use.pgn} ${use.name}${from}`);
    group.append(pgnHeading(use, device));
    const keys = use.fields.filter(key => !shown.has(key));
    if (use.fields.length && !keys.length) {
      group.append(element("p", `Also carries ${describeFields(role, use.fields)}`, "pgn-carries"));
    }
    if (keys.length) {
      const readings = element("dl", undefined, keys.some(isChannel) ? "readings channels" : "readings");
      const manual = !online || (role === "switch" && keys.some(isChannel));
      readings.setAttribute("aria-label", manual ? "Manual readings" : "Live readings");
      for (const key of keys) {
        shown.add(key);
        const cell = element("div");
        // A channel with a CZone circuit is a configured output, so unavailable is off there.
        const value = values[key] === 3 && czoneCircuit(device, key) ? 0 : values[key];
        const unavailable = isChannel(key) && value === 3;
        const reading = element("dd", unavailable ? "N/A" : choices(role, key)?.[value] ?? value);
        if (online && !choices(role, key)) {
          reading.dataset.src = src;
          reading.dataset.field = key;
          reading.title = `Manual reading: ${value}`;
        }
        if (unavailable) reading.title = switchStates[value];
        if (isChannel(key)) reading.dataset.state = value;
        const term = element("dt", fieldName(role, key));
        const name = channelName(device, key);
        if (name) term.append(element("span", name, "circuit-name"));
        cell.append(term, reading);
        readings.append(cell);
      }
      group.append(readings);
    }
    groups.append(group);
  }
  const identity = element("section", undefined, "pgn identity");
  identity.setAttribute("aria-label", "Identity and labels");
  identity.append(element("p", "Identity and labels", "pgn-title"));
  for (const use of uses.filter(use => use.schedule === "request" || use.schedule === "labels")) {
    const row = element("div", undefined, "identity-row");
    const facts = element("dl");
    for (const key of use.fields) {
      const cell = element("div");
      const value = identityValue(device, key);
      const kind = value === "Not set" || value === "None set" ? "unset" : key === "channelLabels" ? "summary" : undefined;
      cell.append(element("dt", identityNames[key]), element("dd", value, kind));
      facts.append(cell);
    }
    row.append(pgnHeading(use, device), facts);
    identity.append(row);
  }
  groups.append(identity);
  const foot = element("div", undefined, "device-foot");
  const actions = element("div", undefined, "actions");
  actions.append(...[["edit", "Edit"], ["duplicate", "Duplicate"], ["remove", "Remove", "danger"]]
    .map(([key, label, className]) => action(device, index, key, label, className)));
  const can = state.profiles[role].engineCan;
  const rate = !state.profiles[role].nodes ? `Every ${periodMs} ms`
    : periodMs > 1000 ? `Observed intervals × ${periodMs / 1000}` : "Observed message rates";
  const info = [roleName(role), rate];
  if (can) info.push(can.PROTOCOLS, `${can.ENGINE_CAN_SPEED} kbit/s`);
  foot.append(element("span", info.join(" · "), "rate"), actions);
  card.append(head, groups, foot);
  return card;
}

// "#device/65" opens that instrument within the simulator tab.
function route() {
  const match = /^#device\/(\d+)$/.exec(location.hash);
  if (match) return { page: "#simulator", src: Number(match[1]) };
  return { page: ["#library", "#network"].includes(location.hash) ? location.hash : "#simulator" };
}

// A route to an instrument that isn't on the active boat falls back to the list.
function renderInstrument() {
  const { src } = route();
  const index = src === undefined || !state ? -1 : state.config.devices.findIndex(d => d.src === src);
  if (state && src !== undefined && index < 0) {
    history.replaceState(null, "", "#simulator");
    if (!saving) feedback("That instrument is no longer on this boat");
    return showPage();
  }
  byId("rack").hidden = src !== undefined;
  byId("instrument").hidden = src === undefined;
  if (index >= 0) page.replaceChildren(devicePage(state.config.devices[index], index));
  else if (state) page.replaceChildren();
}

function renderLiveReadings() {
  for (const cell of page.querySelectorAll("dd[data-field]")) {
    const { src, field } = cell.dataset;
    const value = String(state.liveReadings[src]?.[field] ?? "—");
    if (cell.textContent !== value) cell.textContent = value;
  }
}

function restoreFocus(previous) {
  if (document.activeElement !== document.body && document.activeElement !== editor) return;
  if (previous.isConnected) {
    previous.focus({ preventScroll: true });
  } else if (previous.dataset.action) {
    const { index, action } = previous.dataset;
    const list = byId("instrument").hidden;
    const target = list ? rack.children[Math.min(Number(index), rack.children.length - 1)] : page;
    const match = target?.querySelector(`[data-action="${action}"]`) ?? target?.querySelector(".device-link");
    (match ?? byId("add")).focus({ preventScroll: true });
  } else if (previous.id === "instrument-title") {
    byId("instrument-title")?.focus({ preventScroll: true });
  }
}

function connection(connected) {
  const link = byId("link");
  const status = connected ? "Connected" : "Retrying";
  if (link.textContent !== status) link.textContent = status;
  link.classList.toggle("live", connected);
}

function render(next) {
  connection(true);
  byId("clients").textContent = next.clients;
  if (state && state.activeBoat !== next.activeBoat) {
    // Source addresses repeat across boats, so an open instrument belongs to the old boat.
    if (route().src !== undefined) history.replaceState(null, "", "#simulator");
    if (!saving) feedback("Active boat changed on another client");
  }

  const firstLoad = !state;
  const catalogChanged = next.catalog.revision !== state?.catalog.revision;
  const changed = next.revision !== state?.revision || catalogChanged;
  if (catalogChanged || next.catalog.checkedAt !== state?.catalog.checkedAt) showCatalogStatus(next.catalog);
  state = next;
  renderBoats();
  if (library && catalogChanged && libraryRevision !== state.catalog.revision) void loadLibrary();
  if (!changed) return renderLiveReadings();
  if (firstLoad && library) renderLibrary();

  const { devices } = state.config;
  byId("destination").textContent = boatName();
  byId("online").textContent = devices.filter((d) => d.online).length;
  byId("total").textContent = devices.length;
  byId("revision").textContent = `Revision ${state.revision}`;
  byId("empty").hidden = devices.length > 0;
  byId("empty").textContent = "No instruments yet. Choose Add from Library to get started.";
  byId("overlay").textContent = !devices.length ? ""
    : devices.some(d => d.online) ? "Live readings fluctuate gently around the saved readings. Switches stay as set."
    : "Power on an instrument to see live readings.";

  const focus = document.activeElement;
  rack.replaceChildren(...devices.map(deviceRow));
  renderInstrument();
  renderLiveReadings();
  if (focus.dataset.action || focus.id === "instrument-title") restoreFocus(focus);
}

// Only one request owns the UI at a time. An old GET must never undo a PUT.
async function poll() {
  if (saving || polling) return;
  const request = new AbortController();
  polling = request;
  const timeout = setTimeout(() => request.abort(), 6000);
  try {
    const response = await fetch("/api/state", { cache: "no-store", signal: request.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const next = await response.json();
    if (polling === request) render(next);
  } catch {
    if (polling !== request) return;
    connection(false);
    if (!state) byId("empty").textContent = "Simulator unavailable. Reconnecting…";
  } finally {
    clearTimeout(timeout);
    if (polling === request) polling = undefined;
  }
}

function busy(value) {
  saving = value;
  byId("controls").disabled = byId("cancel").disabled = byId("save").disabled = value;
  byId("boat-controls").disabled = byId("boat-cancel").disabled = byId("boat-save").disabled = value;
  document.querySelector("main").inert = value;
  if (draft) byId("save").textContent = value ? "Saving…" : draft.title;
}

async function save(config, success, boat) {
  if (saving) return;
  const focus = document.activeElement;
  const opener = draft?.opener ?? focus;
  polling?.abort();
  polling = undefined;
  busy(true);
  message("notice");
  message("problem");
  message("boat-error");
  const request = new AbortController();
  const timeout = setTimeout(() => request.abort(), 10000);
  let refresh = false;
  try {
    const response = await fetch("/api/state", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config, boat, revision: state.revision }),
      signal: request.signal,
    });
    const next = await response.json();
    if (!response.ok) {
      if (response.status === 409) {
        throw new Error("The network changed elsewhere. Review the latest settings before trying again.");
      }
      throw new Error(next.error || `Cannot save (HTTP ${response.status}).`);
    }
    const { mode, original, savedSrc } = draft ?? {};
    if (mode === "edit" && route().src === original.src) history.replaceState(null, "", `#device/${savedSrc}`);
    if (editor.open) closeEditor();
    if (boatEditor.open) boatEditor.close();
    render(next);
    if (mode === "duplicate") location.hash = `device/${savedSrc}`;
    if (success) feedback(success);
    return true;
  } catch (error) {
    const box = editor.open ? "problem" : boatEditor.open ? "boat-error" : "notice";
    message(box, request.signal.aborted
      ? "No save confirmation. Check the connection and review the latest settings."
      : error.message);
    if (box === "notice") byId("notice").scrollIntoView({ block: "nearest" });
    refresh = true;
    return false;
  } finally {
    clearTimeout(timeout);
    busy(false);
    restoreFocus(refresh ? focus : opener);
    if (refresh) poll();
  }
}

function boatName() {
  return state.boats.find(boat => boat.id === state.activeBoat).name;
}

// Library models go straight onto the boat with their template defaults; configure them on their page.
async function quickAdd(item) {
  if (saving) return;
  let device;
  try {
    device = allocate(state.profiles[item.profile].template);
  } catch (error) {
    return feedback(`Couldn’t add ${item.model}: ${error.message}`);
  }
  const boat = boatName();
  if (!await save({ ...state.config, devices: [...state.config.devices, device] })) return;
  const link = element("a", "Configure");
  link.href = `#device/${device.src}`;
  link.setAttribute("aria-label", `Configure ${device.modelId}, source ${device.src}`);
  feedback(`Added ${device.modelId} (source ${device.src}) to ${boat}.`, link);
}

// Start at the template's preferred address, wrapping at each protocol limit.
function free(start, min, max, used, name) {
  let candidate = start;
  while (used.has(candidate)) {
    candidate = candidate === max ? min : candidate + 1;
    if (candidate === start) throw new Error(`No free ${name} available.`);
  }
  return candidate;
}

function instanceCount(role) {
  return state.profiles[role].dcChannels?.length ?? 1;
}

function instanceLimit(role) {
  return role === "tank" ? 13 : 253 - instanceCount(role);
}

// A charger needs a contiguous block in the same instance space as shunts.
function reservedStarts(devices, role) {
  const groups = state.profiles[role].instanceGroups;
  const starts = new Set();
  for (const d of devices) {
    if (!state.profiles[d.role].instanceGroups.some(group => groups.includes(group))) continue;
    const end = d.instance + instanceCount(d.role);
    for (let i = d.instance - instanceCount(role) + 1; i < end; i++) starts.add(i);
  }
  return starts;
}

// Where a block of `count` addresses or identities would overlap one a device already claims.
function blockedStarts(devices, count, key) {
  const starts = new Set();
  for (const d of devices) {
    for (let i = d[key] - count + 1; i < d[key] + nodeCount(d.role); i++) starts.add(i);
  }
  return starts;
}

function takenStarts(devices, { role, manufacturerCode }) {
  const sameMaker = devices.filter(d => d.manufacturerCode === manufacturerCode);
  return {
    src: blockedStarts(devices, nodeCount(role), "src"),
    instance: reservedStarts(devices, role),
    uniqueNumber: blockedStarts(sameMaker, nodeCount(role), "uniqueNumber"),
  };
}

function allocate(template) {
  const devices = state.config.devices;
  const { role } = template;
  const count = nodeCount(role);
  const group = state.profiles[role].instanceGroup;
  const taken = takenStarts(devices, template);
  const device = { ...template };
  device.src = free(device.src, 0, 252 - count, taken.src, "source address");
  device.instance = free(device.instance, 0, instanceLimit(role), taken.instance, `${group} instance`);
  device.uniqueNumber = free(device.uniqueNumber, 1, 2097152 - count, taken.uniqueNumber, "device identity");
  const serials = new Set(devices.map((d) => d.serialCode));
  for (let i = 2; serials.has(device.serialCode); i++) {
    const suffix = `-${i}`;
    device.serialCode = template.serialCode.slice(0, 32 - suffix.length) + suffix;
  }
  return device;
}

function field(group, label, name, value, settings) {
  const wrapper = element("label", label);
  const input = element(Array.isArray(settings) ? "select" : "input");
  if (Array.isArray(settings)) {
    options(input, Object.entries(settings));
  } else if (settings) {
    input.type = "number";
    input.min = settings.min;
    input.max = settings.max;
    input.step = settings.step ?? 1;
  } else {
    input.maxLength = 32;
    input.pattern = "[ -~]{1,32}";
    input.title = "Use 1–32 printable ASCII characters.";
  }
  input.required = true;
  input.name = name;
  input.value = value;
  wrapper.append(input);
  group.append(wrapper);
}

// One switch channel: its editable name beside its state.
function channelRow(group, device, key, title) {
  const list = { ...choices(device.role, key) };
  if (list[3] && czoneCircuit(device, key)) list[3] = "Unavailable (CZone: off)";
  const row = element("div", undefined, "channel-row");
  const name = element("input");
  name.name = `channelLabel.${key}`;
  name.value = device.channelLabels?.[key] ?? "";
  name.maxLength = state.labelLimits.channelLabel;
  name.pattern = "[ -~]*";
  name.placeholder = czoneCircuit(device, key)?.name ?? "Unnamed";
  name.title = `Up to ${state.labelLimits.channelLabel} printable ASCII characters.`;
  name.setAttribute("aria-label", `${title} label`);
  const status = element("select");
  options(status, Object.entries(list));
  status.name = `reading.${key}`;
  status.value = device.values[key];
  status.required = true;
  status.setAttribute("aria-label", title);
  row.append(element("span", title, "channel-title"), name, status);
  group.append(row);
}

// An optional label; blank means none is sent.
function textField(group, label, name, value, maxLength, placeholder) {
  const wrapper = element("label", label);
  const input = element("input");
  input.name = name;
  input.value = value ?? "";
  input.maxLength = maxLength;
  input.placeholder = placeholder;
  input.pattern = "[ -~]*";
  input.title = `Up to ${maxLength} printable ASCII characters. Leave blank for none.`;
  wrapper.append(input);
  group.append(wrapper);
}

function showFields(template) {
  message("problem");
  fields.replaceChildren();
  draft.dirty = false;
  fields.scrollTop = 0;
  byId("save").disabled = false;
  try {
    draft.device = draft.mode === "edit" ? template : allocate(template);
  } catch (error) {
    byId("save").disabled = true;
    message("problem", error.message);
    return;
  }
  const device = draft.device;
  const { engineCan: can, dcChannels, totalCurrentLimit } = state.profiles[device.role];
  if (dcChannels) {
    const usage = totalCurrentLimit ? `The three banks share a ${totalCurrentLimit} A limit.`
      : "Output uses the first instance; input uses the next.";
    fields.append(element("h3", "Simulated GX gateway"), element("p", usage, "hint"));
  }
  if (can) {
    fields.append(element("h3", "Simulated engine gateway"),
      element("p", `PROTOCOLS=${can.PROTOCOLS} · ENGINE_CAN_SPEED=${can.ENGINE_CAN_SPEED} (kbit/s)`, "hint"),
      element("p", `At zero RPM the gateway reports zero ${
        state.profiles[device.role].fields.load ? "fuel rate and load" : "fuel rate"}.`, "hint"));
  }
  if (state.profiles[device.role].pgns.some(use => use.pgn === 61184)) {
    fields.append(element("h3", "Simulated VE.Can digital switching"),
      element("p", "Channels report and accept Victron's digital switching registers (0xDF07 status, 0xDF08 on/off and dimming) " +
        "on PGN 61184, as Venus OS uses for STAR controllers. Safiery doesn't publish its messages: channel numbering from 0, " +
        "the status period and the label layout are assumptions. No 127501 switch bank is sent.", "hint"));
  }
  const { nodes, switchBank } = state.profiles[device.role];
  if (nodes) {
    fields.append(element("h3", "Replayed from real hardware"),
      element("p", "Sends the messages observed from this model at their observed rates. Only the readings below change " +
        "what is sent; other content, including proprietary status, stays as observed.", "hint"));
  }
  if (switchBank) {
    const czone = state.czone && device.instance === state.czone.bankInstance;
    fields.append(element("p", `A client can switch channels with PGN 127502 to instance ${device.instance}. ` +
      (czone ? "CZone 65284 status follows the CZone circuits; other proprietary status doesn't follow the channels."
        : "Proprietary status messages don't follow the channels."), "hint"));
  }
  fields.append(element("h3", "Baseline readings"));
  const named = hasChannelLabels(device.role);
  if (named) {
    const czone = state.czone && device.instance === state.czone.bankInstance;
    fields.append(element("p", `Name each channel and set its state. Names are sent as PGN 130060 labels every ${
      state.labelPeriodMs / 1000} s and when asked.${czone ? " A blank name keeps the CZone circuit name shown in grey." : ""}`, "hint"));
  }
  const placed = new Set();
  for (const use of pgnUses(device).filter(use => use.schedule === "device" || use.schedule === "czone")) {
    const keys = use.fields.filter(key => !placed.has(key));
    if (!keys.length) continue;
    const rows = element("div", undefined, "channel-rows");
    const readings = element("div", undefined, "inputs");
    fields.append(element("h4", `PGN ${use.pgn} · ${use.name}`), rows, readings);
    for (const key of keys) {
      placed.add(key);
      const spec = state.profiles[device.role].fields[key];
      if (named && isChannel(key)) {
        channelRow(rows, device, key, spec.label);
        continue;
      }
      const list = choices(device.role, key);
      field(readings, list === fluids ? "Fluid" : spec.label, `reading.${key}`, device.values[key], list ?? spec);
    }
  }

  const labels = element("div", undefined, "inputs");
  fields.append(element("h3", "Installer label"), labels);
  textField(labels, "Installer label", "label", device.label, state.labelLimits.label, "Not set");
  fields.append(element("p", "Sent in PGN 126998 as Installation Description #1, when asked and whenever you change it.", "hint"));

  const timing = element("div", undefined, "inputs");
  fields.append(element("h3", "Transmission"), timing);
  // Replayed rates can only be slowed: 1000 keeps them, 2000 halves them.
  field(timing, nodes ? "Slow down (1000 = observed rates)" : "Period (ms)", "periodMs", device.periodMs,
    { min: nodes ? Math.min(1000, device.periodMs) : 100, max: 60000 });
  field(timing, "Power", "online", Number(device.online), ["Offline", "Online"]);

  const identity = element("div", undefined, "inputs");
  fields.append(element("h3", "Device identity"), identity);
  field(identity, "Model ID", "modelId", device.modelId);
  field(identity, "Serial code", "serialCode", device.serialCode);
  field(identity, "Manufacturer code", "manufacturerCode", device.manufacturerCode, { min: 1, max: 2046 });
  field(identity, "Unique number", "uniqueNumber", device.uniqueNumber, { min: 1, max: 2097151 });
  const count = nodeCount(device.role);
  field(identity, count > 1 ? "First source address" : "Source address", "src", device.src, { min: 0, max: 252 - count });
  field(identity, dcChannels ? "First instance" : "Instance", "instance", device.instance, { min: 0, max: instanceLimit(device.role) });
  fields.append(element("p", "Model and serial: 1–32 printable ASCII characters each.", "hint"));
  if (count > 1) {
    fields.append(element("p", `Claims ${count} consecutive source addresses and unique numbers. A new Model ID renames ` +
      "only the first address.", "hint"));
  }
}

function openEditor(mode, original) {
  const titles = { edit: "Save changes", duplicate: "Duplicate device" };
  draft = { mode, original, title: titles[mode], opener: document.activeElement, boat: state.activeBoat };
  message("notice");
  byId("kind").textContent = `${roleName(original.role)} · Source ${original.src}`;
  byId("editor-title").textContent = mode === "edit" ? `Edit ${original.modelId}` : titles[mode];
  byId("save").textContent = titles[mode];
  showFields(original);
  editor.showModal();
}

function closeEditor() {
  editor.close();
  draft = undefined;
}

function discard() {
  if (!saving && (!draft.dirty || confirm("Discard unsaved changes?"))) closeEditor();
}

function readDevice() {
  const data = new FormData(form);
  const device = { ...draft.device, values: {} };
  for (const key of ["modelId", "serialCode"]) {
    device[key] = data.get(key);
    if (!device[key].trim()) throw new Error("Model and serial cannot be blank.");
  }
  for (const key of ["manufacturerCode", "uniqueNumber", "src", "instance", "periodMs"]) {
    device[key] = Number(data.get(key));
  }
  device.online = data.get("online") === "1";
  for (const key of Object.keys(draft.device.values)) {
    device.values[key] = Number(data.get(`reading.${key}`));
  }
  delete device.label;
  delete device.channelLabels;
  const label = data.get("label").trim();
  if (label) device.label = label;
  if (hasChannelLabels(device.role)) {
    const labels = Object.fromEntries(Object.keys(device.values).filter(isChannel)
      .map(key => [key, data.get(`channelLabel.${key}`).trim()]).filter(([, value]) => value));
    if (Object.keys(labels).length) device.channelLabels = labels;
  }
  return device;
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (saving || byId("save").disabled) return;
  if (draft.boat !== state.activeBoat) {
    message("problem", "The active boat changed. Cancel and reopen this editor on the intended boat.");
    return;
  }
  const { mode, original } = draft;
  const devices = [...state.config.devices];
  let index = devices.length;
  // Preserve unrelated edits received by polling, but never replace a changed device.
  if (mode === "edit") {
    const snapshot = JSON.stringify(original);
    index = devices.findIndex((device) => JSON.stringify(device) === snapshot);
    if (index < 0) {
      message("problem", "This device changed or was removed elsewhere. Your draft is still here. Copy any changes you need, then cancel and reopen the device.");
      return;
    }
    devices.splice(index, 1);
  }
  try {
    const device = readDevice();
    const taken = takenStarts(devices, device);
    const duplicate = ["src", "instance", "uniqueNumber"].some(key => taken[key].has(device[key]));
    if (duplicate) throw new Error("Source address, manufacturer + unique number, and instance within this device type must each be unique.");
    devices.splice(index, 0, device);
    draft.savedSrc = device.src;
    save({ ...state.config, devices }, mode === "edit" ? "Changes saved" : "Device duplicated");
  } catch (error) {
    message("problem", error.message);
  }
});

byId("cancel").addEventListener("click", discard);
editor.addEventListener("cancel", (event) => {
  event.preventDefault();
  discard();
});
fields.addEventListener("input", () => { draft.dirty = true; });
function deviceAction(event) {
  const button = event.target.closest("button");
  if (!button || saving) return;
  const { action, index } = button.dataset;
  const device = state.config.devices[index];
  if (action === "power") {
    const devices = [...state.config.devices];
    devices[index] = { ...device, online: !device.online };
    save({ ...state.config, devices }, device.online ? "Device powered off" : "Device powered on");
  } else if (action === "remove") {
    const devices = state.config.devices.filter((_, i) => i !== Number(index));
    save({ ...state.config, devices }, `Removed ${device.modelId} (source ${device.src})`);
  } else {
    openEditor(action, device);
  }
}
rack.addEventListener("click", deviceAction);
page.addEventListener("click", deviceAction);
byId("open-about").addEventListener("click", async () => {
  byId("about").showModal();
  const installed = byId("installed");
  const link = byId("library-commit");
  installed.textContent = "Loading build details…";
  try {
    const response = await fetch("/api/version");
    if (!response.ok) throw new Error();
    const { version, channel, revision, library, catalog } = await response.json();
    installed.textContent = `Version ${version} · ${channel}${revision ? ` · ${revision.slice(0, 7)}` : ""}`;
    link.textContent = catalog.revision.slice(0, 7);
    link.href = `https://github.com/privatecay/marine-equipment-library/commit/${catalog.revision}`;
    byId("engine-library").textContent = `Bundled simulation profiles · ${library.slice(0, 7)}`;
  } catch {
    installed.textContent = "Build details unavailable";
    byId("engine-library").textContent = "";
    link.textContent = "—";
    link.removeAttribute("href");
  }
});
byId("check-updates").addEventListener("click", async () => {
  const button = byId("check-updates");
  const status = byId("release-status");
  button.disabled = true;
  status.textContent = "Checking GitHub…";
  try {
    const response = await fetch("/api/updates", { method: "POST", headers: { "X-Check-Updates": "1" } });
    if (!response.ok) throw new Error();
    const { latest, newer } = await response.json();
    status.textContent = !latest ? "No stable releases published yet."
      : newer ? `Version ${latest} is available. Update on the simulator host.`
      : `No newer stable release. Latest stable: ${latest}.`;
  } catch {
    status.textContent = "Couldn’t check GitHub. You can keep using the simulator offline.";
  } finally {
    button.disabled = false;
  }
});
window.addEventListener("beforeunload", (event) => {
  if (!draft?.dirty && !saving) return;
  event.preventDefault();
  event.returnValue = true;
});

function showPage() {
  const { page: current, src } = route();
  for (const link of document.querySelectorAll("nav a")) {
    const selected = current === link.hash;
    byId(link.hash.slice(1)).hidden = !selected;
    if (selected) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (current === "#library" && !library) loadLibrary();
  networkPage.show(current === "#network");
  instrumentTraffic.show(src !== undefined, src);
  pollNetwork();
  showBoatMenu(false);
  renderInstrument();
  if (route().src !== src) return;
  // Returning from an instrument puts focus, and the view, back on its row.
  const row = src === undefined && shownSrc !== undefined && current === "#simulator"
    && rack.querySelector(`a[href="#device/${shownSrc}"]`);
  shownSrc = src;
  if (row) return row.focus();
  window.scrollTo(0, 0);
  if (src !== undefined) byId("instrument-title")?.focus({ preventScroll: true });
}

function showCatalogStatus(status) {
  const source = { bundled: "Bundled", cached: "Cached", published: "Published" }[status.source];
  const detail = status.error || (!status.enabled ? "Sync off" : status.checkedAt
    ? `Checked ${new Date(status.checkedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "");
  byId("catalog-status").textContent = [source, status.revision.slice(0, 7), detail].filter(Boolean).join(" · ");
  byId("refresh-library").hidden = !status.enabled;
}

byId("refresh-library").addEventListener("click", async () => {
  const button = byId("refresh-library");
  button.disabled = true;
  button.textContent = "Refreshing…";
  try {
    const response = await fetch("/api/library/refresh", { method: "POST", headers: { "X-Refresh-Library": "1" } });
    const status = await response.json();
    if (!response.ok) throw new Error(status.error);
    showCatalogStatus(status);
    if (status.revision !== libraryRevision) await loadLibrary();
    else feedback("Library is up to date");
  } catch (error) {
    byId("catalog-status").textContent = error.message || "Refresh failed. Keeping the current library.";
  } finally {
    button.disabled = false;
    button.textContent = "Refresh library";
  }
});

async function loadLibrary() {
  const catalog = byId("catalog");
  const request = ++libraryRequest;
  if (!library) catalog.textContent = "Loading library…";
  await loadArtwork();
  try {
    const response = await fetch("/library.json");
    if (!response.ok) throw new Error();
    const { manufacturers, status } = await response.json();
    if (request !== libraryRequest) return;
    libraryRevision = status.revision;
    showCatalogStatus(status);
    library = Object.entries(manufacturers).flatMap(([make, models]) =>
      Object.entries(models).map(([model, entry]) => ({ make, model, ...entry })));
    function filter(id, label, values) {
      const select = byId(id);
      const previous = select.value;
      options(select, [["", label], ...values.sort().map(value => [value, value])]);
      if (values.includes(previous)) select.value = previous;
    }
    filter("make", "All manufacturers", Object.keys(manufacturers));
    filter("function", "All functions", [...new Set(library.flatMap(item => item.functions))]);
    renderLibrary();
  } catch {
    if (request !== libraryRequest) return;
    if (!library) catalog.textContent = "Library unavailable. Reload to retry.";
    else byId("catalog-status").textContent = "Couldn’t load the updated library. Reload to retry.";
  }
}

// Render structured specification data as text, never as downloaded markup.
function specFields(record) {
  const list = element("div", undefined, "spec-fields");
  for (const [key, value] of Object.entries(record)) {
    if (key === "sourceIds") continue;
    const name = Array.isArray(record) ? `Item ${Number(key) + 1}` :
      key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^nmea2000$/, "NMEA 2000").replace(/^./, c => c.toUpperCase());
    const group = value && typeof value === "object" && (!Array.isArray(value) || value.some(v => typeof v === "object"));
    const quantity = group && typeof value.value === "number" && typeof value.unit === "string" &&
      Object.keys(value).every(k => ["value", "unit", "operator", "conditions", "sourceIds"].includes(k));
    if (group && !quantity) {
      const details = element("details");
      details.append(element("summary", name), specFields(value));
      list.append(details);
    } else {
      const row = element("div", undefined, "spec-pair");
      const text = quantity ? `${value.operator ?? ""}${value.value} ${value.unit} ${value.conditions ?? ""}`.trim()
        : Array.isArray(value) ? value.join(", ") : String(value);
      row.append(element("span", name), element("span", text === "NA" ? "Not available" : text));
      list.append(row);
    }
  }
  return list;
}

function showSpecs(item) {
  byId("spec-make").textContent = item.make;
  byId("spec-title").textContent = item.model;
  byId("spec-link").href = `https://privatecay.github.io/marine-equipment-library/devices/${item.profile}/`;
  const content = byId("spec-content");
  content.replaceChildren(element("p", item.description, "hint"));
  if (item.specifications !== "NA") content.append(specFields(item.specifications));
  else content.append(element("p", "Detailed specifications are not available yet.", "hint"));
  content.scrollTop = 0;
  byId("specs").showModal();
}

function renderLibrary() {
  if (!library) return;
  const query = byId("search").value.trim().toLowerCase();
  const make = byId("make").value;
  const tag = byId("function").value;
  const simulatableOnly = byId("simulatable").checked;
  const cards = [];
  for (const item of library) {
    if (simulatableOnly && !item.simulatable) continue;
    if (make && item.make !== make || tag && !item.functions.includes(tag)) continue;
    const text = [item.make, item.model, item.description, ...item.functions, ...item.protocols, ...item.simulatedPGNs].join(" ");
    if (!text.toLowerCase().includes(query)) continue;
    const card = element("article", undefined, "panel product");
    const tags = element("div", undefined, "tags");
    for (const name of item.functions) {
      const filter = element("button", name);
      filter.addEventListener("click", () => {
        byId("function").value = name;
        renderLibrary();
        byId("function").focus();
      });
      tags.append(filter);
    }
    const specs = element("button", "Specifications");
    specs.setAttribute("aria-label", `Specifications for ${item.make} ${item.model}`);
    specs.addEventListener("click", () => showSpecs(item));
    const actions = element("div", undefined, "actions");
    actions.append(specs);
    card.append(illustration(item.profile, item), element("p", item.make, "eyebrow"), element("h3", item.model),
      element("p", item.description, "description"), tags,
      element("p", item.protocols.join(" · "), "protocol"));
    if (item.simulatable) {
      card.append(element("p", `Simulation available · PGNs: ${item.simulatedPGNs.join(", ")}`, "pgns available"));
      const add = element("button", "＋ Add to boat", "install");
      add.setAttribute("aria-label", `Add ${item.make} ${item.model} to boat`);
      add.disabled = !state?.profiles[item.profile];
      add.addEventListener("click", () => quickAdd(item));
      actions.append(add);
    } else {
      card.append(element("p", "Catalog only", "pgns"));
    }
    card.append(actions);
    cards.push(card);
  }
  byId("catalog-count").textContent = `${cards.length} of ${library.length} devices`;
  byId("catalog").replaceChildren(...(cards.length ? cards : [element("p", "No matches. Try a different search or filter.")]));
}

for (const id of ["make", "function", "search", "simulatable"]) byId(id).addEventListener("input", renderLibrary);

const boatActions = {
  create: "New boat", clone: "Clone boat", rename: "Rename boat", import: "Import boat", delete: "Delete boat",
};

// Rebuilding the options would close a picker that's open, so only do it when the boats change.
function renderBoats() {
  const select = byId("boat");
  const boats = state.boats.map(({ id, name }) => [id, name]);
  if (JSON.stringify(boats) !== JSON.stringify([...select.options].map(option => [option.value, option.textContent]))) {
    options(select, boats);
  }
  select.value = state.activeBoat;
  boatMenu.querySelector('[data-boat="delete"]').hidden = state.boats.length === 1;
}

function showBoatMenu(open) {
  boatMenu.hidden = !open;
  byId("boat-actions").setAttribute("aria-expanded", String(open));
}

byId("boat").addEventListener("change", event => {
  if (!state || saving) return;
  save(undefined, "Boat activated", { action: "activate", id: event.target.value });
});
byId("boat-actions").addEventListener("click", () => showBoatMenu(boatMenu.hidden));
document.addEventListener("click", event => {
  if (!boatMenu.hidden && !event.target.closest(".boat-picker")) showBoatMenu(false);
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || boatMenu.hidden) return;
  showBoatMenu(false);
  byId("boat-actions").focus();
});

boatMenu.addEventListener("click", event => {
  const button = event.target.closest("[data-boat]");
  if (!button || !state || saving) return;
  const action = button.dataset.boat;
  const name = boatName();
  // The dialog returns focus to whatever opened it, and the menu is about to close.
  showBoatMenu(false);
  byId("boat-actions").focus();
  if (action === "export") {
    const blob = new Blob([JSON.stringify({ version: 1, name, config: state.config }, null, 2)], { type: "application/json" });
    const download = element("a");
    download.href = URL.createObjectURL(blob);
    download.download = `${name.replace(/[/\\]/g, "-")}.boat.json`;
    download.click();
    setTimeout(() => URL.revokeObjectURL(download.href), 30000);
    return;
  }
  boatDraft = { action, active: state.activeBoat, revision: state.revision };
  const removing = action === "delete";
  boatForm.reset();
  message("boat-error");
  byId("boat-heading").textContent = boatActions[action];
  byId("boat-save").textContent = action === "create" ? "Create boat" : boatActions[action];
  byId("boat-save").classList.toggle("danger", removing);
  byId("boat-info").textContent = removing ? `Permanently remove ${name} and its instruments? Another saved boat will become active.`
    : action === "rename" ? "The instruments and settings will stay the same."
    : `The new boat will replace ${name} on the simulator. Your current boat will stay saved.`;
  byId("name-row").hidden = byId("name").disabled = removing;
  byId("name").value = action === "rename" ? name : action === "clone" ? `${name.slice(0, 55)} copy` : "";
  byId("file-row").hidden = action !== "import";
  byId("boat-file").required = action === "import";
  boatEditor.showModal();
  if (removing) byId("boat-cancel").focus();
  else if (action !== "import") byId("name").select();
});

byId("boat-file").addEventListener("change", async event => {
  const draft = boatDraft;
  const file = event.target.files[0];
  draft.config = undefined;
  message("boat-error");
  if (!file) return;
  try {
    if (file.size > 256 * 1024) throw new Error();
    const data = JSON.parse(await file.text());
    if (draft !== boatDraft || file !== event.target.files[0]) return;
    if (data.version !== 1 || typeof data.name !== "string" || !data.config) throw new Error();
    byId("name").value = data.name;
    draft.config = data.config;
  } catch {
    message("boat-error", "Choose a Marine Equipment Simulator boat JSON file (up to 256 KB).");
  }
});

byId("boat-cancel").addEventListener("click", () => boatEditor.close());
boatEditor.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
boatForm.addEventListener("submit", event => {
  event.preventDefault();
  const { action, config, active, revision } = boatDraft;
  if (active !== state.activeBoat || (action === "delete" && revision !== state.revision)) {
    return message("boat-error", "Boat settings changed elsewhere. Cancel and review the latest boats.");
  }
  if (action === "import" && !config) return message("boat-error", "Select a valid boat file first.");
  const name = action === "delete" ? undefined : byId("name").value.trim();
  save(undefined, action === "delete" ? "Boat deleted" : "Boat saved", { action, name, config });
});

// Decoded network traffic: one row per field, by who sent it and what it carries. The NMEA 2000 page
// shows everything; an instrument's page shows what it sends and what is addressed to it.
const network = { generation: undefined, seq: 0, log: [], latest: [], devices: new Map(), clients: 0, busy: false };
const NETWORK_LOG_LIMIT = 1000;
const NETWORK_RENDER_LIMIT = 150;
const filterKeys = {
  src: "src", source: "src", pgn: "pgn", mfg: "manufacturer", make: "manufacturer", manufacturer: "manufacturer",
  model: "model", name: "name", field: "field", value: "value",
};
const conversions = {
  K: value => `${(value - 273.15).toFixed(2)} °C`,
  rad: value => `${(value * 180 / Math.PI).toFixed(1)}°`,
  "m/s": value => `${(value * 3600 / 1852).toFixed(2)} kn`,
};

async function pollNetwork() {
  const { page: current, src } = route();
  if ((current !== "#network" && src === undefined) || network.busy) return;
  network.busy = true;
  try {
    const response = await fetch(`/api/network?since=${network.seq}`, { cache: "no-store" });
    // The page is served from disk, so it can be newer than a simulator started before an update.
    if (response.status === 404) throw new Error("Restart the simulator to decode network traffic. This page is newer than the running server.");
    if (!response.ok) throw new Error();
    const next = await response.json();
    // Another boat reuses source addresses, so its traffic starts a fresh log.
    if (next.generation !== network.generation) network.log = [];
    network.generation = next.generation;
    network.log = [...network.log, ...next.messages].slice(-NETWORK_LOG_LIMIT);
    network.seq = next.seq;
    network.latest = next.latest;
    network.devices = new Map(next.devices.map(device => [device.src, device]));
    network.clients = next.clients;
    renderNetwork();
  } catch (error) {
    const text = error.message.startsWith("Restart") ? error.message : "Network traffic unavailable. Retrying…";
    for (const panel of [networkPage, instrumentTraffic]) panel.problem(text);
  } finally {
    network.busy = false;
  }
}

function sender(message) {
  const device = message.origin === "device" ? network.devices.get(message.src) : undefined;
  return {
    manufacturer: device?.manufacturer ?? (message.origin === "client" ? "TCP client" : "Unknown"),
    model: device?.model ?? "",
    name: device?.name ?? "",
  };
}

function formatValue({ value, unit }) {
  if (value === null) return "Not available";
  return unit ? `${value} ${unit}` : String(value);
}

function matchesTerm(term, { message, who, field }) {
  const has = (text, option) => String(text).toLowerCase().includes(option);
  return term.options.some(option => {
    switch (term.key) {
      case "device": return message.src === option || message.dst === option;
      case "src": return /^\d+$/.test(option) ? message.src === Number(option) : has(who.model, option);
      case "pgn": return /^\d+$/.test(option) ? message.pgn === Number(option) : has(message.name, option);
      case "manufacturer": return term.exact ? who.manufacturer.toLowerCase() === option : has(who.manufacturer, option);
      case "model": return has(who.model, option);
      case "name": return has(who.name, option);
      case "field": return has(field.name, option);
      case "value": return has(formatValue(field), option);
      default: return [message.src, message.pgn, message.name, who.manufacturer, who.model, who.name, field.name, formatValue(field)]
        .some(text => has(text, option));
    }
  });
}

// Rebuilding the options would close a picker that's open, so only do it when they change.
function refreshOptions(select, label, entries) {
  const all = [["", label], ...entries];
  if (JSON.stringify(all) === JSON.stringify([...select.options].map(o => [o.value, o.textContent]))) return;
  const previous = select.value;
  options(select, all);
  select.value = entries.some(([value]) => value === previous) ? previous : "";
}

function sourceLabel(src) {
  const device = network.devices.get(src);
  if (!device) return String(src);
  // Some model IDs already start with the maker, e.g. "Airmar DST810".
  const maker = device.manufacturer.split(" ")[0];
  return `${src} · ${device.model.startsWith(maker) ? device.model : `${device.manufacturer} ${device.model}`}`;
}

/**
 * A filterable table of decoded messages. With `device`, it shows only messages from that source
 * or addressed to it, and drops the source and manufacturer pickers.
 */
function networkPanel({ actions: actionsSlot, body: bodySlot, summary, device = false }) {
  let source;
  let view = "latest";
  let frozen;
  const control = (tag, label, className) => {
    const node = element(tag, undefined, className);
    node.setAttribute("aria-label", label);
    return node;
  };

  const actions = element("div", undefined, "actions");
  const views = control("div", "View", "segmented");
  views.setAttribute("role", "group");
  for (const [value, label] of [["latest", "Latest values"], ["log", "Message log"]]) {
    const button = element("button", label);
    button.type = "button";
    button.dataset.view = value;
    button.setAttribute("aria-pressed", String(value === view));
    views.append(button);
  }
  const pause = element("button", "Pause", "pause");
  pause.type = "button";
  pause.setAttribute("aria-pressed", "false");
  actions.append(views, pause);

  const body = element("div", undefined, "network-panel");
  const tools = element("div", undefined, "panel library-tools");
  const filters = element("div", undefined, device ? "filters network-filters device" : "filters network-filters");
  const search = control("input", "Filter messages");
  search.type = "search";
  search.autocomplete = "off";
  search.placeholder = device ? "Filter: depth, pgn:128267, field:offset, src:14" : "Filter: depth, airmar, src:65, pgn:127508, field:voltage";
  const sourceSelect = control("select", "Source filter");
  const makeSelect = control("select", "Manufacturer filter");
  const pgnSelect = control("select", "PGN filter");
  const unavailable = element("input");
  unavailable.type = "checkbox";
  const unavailableLabel = element("label", undefined, "available-filter");
  unavailableLabel.append(unavailable, " Show unavailable fields");
  filters.append(search, ...(device ? [] : [sourceSelect, makeSelect]), pgnSelect, unavailableLabel);
  const status = element("div", undefined, "catalog-tools");
  const count = element("span", undefined, "network-count");
  const hint = element("span", device
    ? "Words match anything. Narrow with pgn:, field:, value: or src: (a sender), and use commas for either. Select a PGN or field below to filter by it."
    : "Words match anything. Narrow with src:, pgn:, mfg:, model:, name: or field:, and use commas for either, as in src:65,66. Select a source, manufacturer, PGN or field below to filter by it.", "hint");
  const clear = element("button", "Clear filters", "ghost network-clear");
  clear.type = "button";
  status.append(count, hint, clear);
  tools.append(filters, status);

  const log = control("div", "Network messages", "panel network-log");
  log.tabIndex = 0;
  log.setAttribute("role", "region");
  const table = element("table");
  const head = element("tr");
  const time = element("th", "Last seen");
  head.append(time, ...["Source", "Manufacturer", "Model", "Name", "PGN", "Field", "Value"].map(text => element("th", text)));
  const thead = element("thead");
  thead.append(head);
  const rows = element("tbody", undefined, "network-rows");
  table.append(thead, rows);
  const quiet = element("p", "Waiting for traffic…", "empty");
  log.append(table, quiet);
  body.append(tools, log);

  function terms() {
    const tokens = search.value.toLowerCase().match(/[a-z]+:"[^"]*"|"[^"]*"|\S+/g) ?? [];
    const list = tokens.map(token => {
      const match = /^([a-z]+):(.*)$/.exec(token);
      const key = match && filterKeys[match[1]];
      const text = (key ? match[2] : token).replaceAll('"', "");
      return { key: key ?? "any", options: key ? text.split(",").map(s => s.trim()).filter(Boolean) : [text] };
    }).filter(term => term.options.length && term.options[0]);
    if (device) list.push({ key: "device", options: sourcesOf(source) });
    if (!device && sourceSelect.value) list.push({ key: "src", options: [sourceSelect.value] });
    if (!device && makeSelect.value) list.push({ key: "manufacturer", options: [makeSelect.value.toLowerCase()], exact: true });
    if (pgnSelect.value) list.push({ key: "pgn", options: [pgnSelect.value] });
    return list;
  }

  function data() {
    const all = frozen ?? network;
    if (!device) return all;
    const sources = sourcesOf(source);
    const mine = message => sources.includes(message.src) || sources.includes(message.dst);
    return { log: all.log.filter(mine), latest: all.latest.filter(mine) };
  }

  // A cell's filter uses the panel's picker when it has one, or a search word when it doesn't.
  function narrow(key, value, select) {
    if (select && filters.contains(select)) {
      select.value = value;
    } else {
      search.value = `${search.value.trim()} ${key}:"${value.toLowerCase()}"`.trim();
    }
    render();
  }

  function filterButton(text, label, onClick) {
    const button = element("button", text, "cell-filter");
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.addEventListener("click", onClick);
    return button;
  }

  function cells({ message, who, fields }) {
    const span = cell => { cell.rowSpan = fields.length; return cell; };
    const when = element("td", message.time.slice(11, 23), "network-when");
    when.title = message.time;
    if (view === "latest") {
      const every = message.intervalMs === null ? "Sent once" : `Every ${(message.intervalMs / 1000).toFixed(1)} s`;
      when.append(element("span", `${every} · ×${message.count}`, "cell-meta"));
    }
    if (message.origin === "client") when.append(element("span", "From TCP client", "cell-meta badge"));
    const src = element("td");
    src.append(filterButton(String(message.src), `Filter by source ${message.src}`,
      () => narrow("src", String(message.src), sourceSelect)));
    const make = element("td");
    make.append(filterButton(who.manufacturer, `Filter by manufacturer ${who.manufacturer}`,
      () => narrow("mfg", who.manufacturer, makeSelect)));
    const pgn = element("td");
    pgn.append(filterButton(String(message.pgn), `Filter by PGN ${message.pgn}`,
      () => narrow("pgn", String(message.pgn), pgnSelect)),
      element("span", message.name, "cell-name"),
      element("span", `Priority ${message.prio} · ${message.dst === 255 ? "Broadcast" : `To ${message.dst}`}`, "cell-meta"));
    pgn.title = `CAN data: ${message.frames.join(" | ")}`;
    return [when, src, make, element("td", who.model || "—"), element("td", who.name || "—"), pgn].map(span);
  }

  function fieldCells(field) {
    const name = element("td");
    name.append(filterButton(field.name, `Filter by field ${field.name}`, () => narrow("field", field.name)));
    const value = element("td", formatValue(field), field.value === null ? "network-value unavailable" : "network-value");
    const convert = typeof field.value === "number" && conversions[field.unit];
    if (convert) value.append(element("span", convert(field.value), "cell-meta"));
    return [name, value];
  }

  function render() {
    if (!body.isConnected) return;
    const { log: messagesLog, latest } = data();
    if (!device) {
      refreshOptions(sourceSelect, "All sources", [...new Set([...network.devices.keys(), ...latest.map(m => m.src)])]
        .sort((a, b) => a - b).map(src => [String(src), sourceLabel(src)]));
      refreshOptions(makeSelect, "All manufacturers",
        [...new Set(latest.map(m => sender(m).manufacturer))].sort().map(make => [make, make]));
    }
    refreshOptions(pgnSelect, "All PGNs", [...new Map(latest.map(m => [m.pgn, m.name]))]
      .sort(([a], [b]) => a - b).map(([pgn, name]) => [String(pgn), `${pgn} · ${name}`]));
    summary?.(messagesLog, latest);
    time.textContent = view === "latest" ? "Last seen" : "Time (UTC)";

    const list = terms();
    const showUnavailable = unavailable.checked;
    const groups = [];
    let total = 0;
    for (const message of view === "latest" ? latest : messagesLog.toReversed()) {
      const who = sender(message);
      const fields = message.fields.filter(field => (showUnavailable || field.value !== null)
        && list.every(term => matchesTerm(term, { message, who, field })));
      if (!fields.length) continue;
      total++;
      if (groups.length < NETWORK_RENDER_LIMIT) groups.push({ message, who, fields });
    }
    const noun = view === "latest" ? "message" : "logged message";
    count.textContent = `${total} ${noun}${total === 1 ? "" : "s"}`
      + (total > groups.length ? ` · showing the ${view === "latest" ? "first" : "newest"} ${groups.length}` : "");
    clear.hidden = list.length === (device ? 1 : 0) && !showUnavailable;
    quiet.hidden = groups.length > 0;
    quiet.textContent = latest.length ? "No messages match these filters." : "Waiting for traffic…";
    rows.replaceChildren(...groups.flatMap(group => group.fields.map((field, i) => {
      const row = element("tr", undefined, i === 0 ? "group-start" : undefined);
      if (i === 0) row.append(...cells(group));
      row.append(...fieldCells(field));
      return row;
    })));
  }

  for (const input of [search, sourceSelect, makeSelect, pgnSelect, unavailable]) input.addEventListener("input", render);
  clear.addEventListener("click", () => {
    for (const input of [search, sourceSelect, makeSelect, pgnSelect]) input.value = "";
    unavailable.checked = false;
    render();
    search.focus();
  });
  views.addEventListener("click", event => {
    const button = event.target.closest("[data-view]");
    if (!button) return;
    view = button.dataset.view;
    for (const other of views.children) other.setAttribute("aria-pressed", String(other === button));
    render();
  });
  // Pausing keeps what's on screen; filters still apply to it.
  pause.addEventListener("click", () => {
    frozen = frozen ? undefined : { log: network.log, latest: network.latest };
    pause.textContent = frozen ? "Resume" : "Pause";
    pause.setAttribute("aria-pressed", String(Boolean(frozen)));
    render();
  });

  return {
    render,
    /** Only the visible panel is in the document, so its labels and buttons are unambiguous. */
    show(visible, src) {
      if (device && src !== source) {
        source = src;
        for (const input of [search, pgnSelect]) input.value = "";
        unavailable.checked = false;
        frozen = undefined;
        pause.textContent = "Pause";
        pause.setAttribute("aria-pressed", "false");
      }
      if (!visible) {
        actions.remove();
        body.remove();
        return;
      }
      if (!body.isConnected) {
        actionsSlot.append(actions);
        bodySlot.append(body);
      }
      render();
    },
    problem(text) {
      if (!body.isConnected) return;
      quiet.hidden = false;
      if (!network.latest.length) quiet.textContent = text;
      summary?.(undefined, undefined, text);
    },
  };
}

const networkPage = networkPanel({
  actions: byId("network-actions"),
  body: byId("network-panel"),
  summary(log, latest, problem) {
    if (problem) return void (byId("network-summary").textContent = problem);
    // Measure against the newest message so a host with a different clock still reports a rate.
    const newest = Date.parse(log.at(-1)?.time ?? 0);
    const recent = log.filter(m => newest - Date.parse(m.time) < 5000).length;
    const talking = new Set(latest.map(m => m.src)).size;
    byId("network-summary").textContent = `${talking} source${talking === 1 ? "" : "s"} sending ${latest.length} kinds of message · `
      + `about ${Math.round(recent / 5)} messages/s · ${network.clients} TCP client${network.clients === 1 ? "" : "s"}`;
  },
});

const instrumentTraffic = networkPanel({
  actions: byId("instrument-traffic-actions"),
  body: byId("instrument-traffic-panel"),
  device: true,
  summary(log, latest, problem) {
    const box = byId("instrument-traffic-summary");
    if (problem) return void (box.textContent = problem);
    const sources = sourcesOf(route().src);
    const sent = latest.filter(m => sources.includes(m.src)).length;
    const received = latest.length - sent;
    const from = sources.length === 1 ? `source ${sources[0]}` : `sources ${sources[0]}–${sources.at(-1)}`;
    box.textContent = `${sent} kind${sent === 1 ? "" : "s"} of message sent by ${from}`
      + (received ? ` · ${received} addressed to it` : "");
  },
});

function renderNetwork() {
  networkPage.render();
  instrumentTraffic.render();
}

window.addEventListener("hashchange", showPage);
loadArtwork();
showPage();
poll();
setInterval(poll, 1500);
setInterval(pollNetwork, 1000);
