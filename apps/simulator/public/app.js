const byId = (id) => document.getElementById(id);
const rack = byId("devices");
const expanded = new Set();
const scenario = byId("scenario");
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
let paused = false;
let feedbackTimer;
let library;
let libraryRevision;
let libraryRequest = 0;
let boatDraft;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

// WebKit resolves gradient references in external <use> symbols against the
// page. Keep our bundled sprite and its paint definitions in the same document.
async function loadArtwork() {
  const response = await fetch("/instruments.svg");
  if (!response.ok) throw new Error("Instrument artwork unavailable");
  const sprite = new DOMParser().parseFromString(await response.text(), "image/svg+xml");
  document.querySelector(".symbols").append(...sprite.querySelectorAll("svg > defs, svg > symbol"));
}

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
  if (item && item.make !== "Generic") {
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

function feedback(text) {
  clearTimeout(feedbackTimer);
  byId("feedback").textContent = text;
  feedbackTimer = setTimeout(() => { byId("feedback").textContent = ""; }, 2800);
}

function roleName(role) {
  if (state.profiles[role].dcChannels) return "GX charger";
  const group = state.profiles[role].instanceGroup;
  return group.charAt(0).toUpperCase() + group.slice(1);
}

const onOff = ["Off", "On"];
const isChannel = key => /^ch\d+$/.test(key);

function choices(role, key) {
  if (role === "switch") return switchStates;
  if (isChannel(key) && state.profiles[role].fields[key]?.max === 1) return onOff;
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
  return [
    ...uses.map(use => use.pgn !== 127501 || !only ? use
      : { ...use, fields: use.fields.filter(key => !circuits.includes(key)), note: "CZone circuits are only in 65284" }),
    ...(czone.reports.includes(65284) ? [{
      pgn: 65284, name: state.pgnNames[65284], fields: circuits, schedule: "czone", note: "CZone circuit on/off bits",
    }] : []),
  ];
}

function schedule(use, device) {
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
  return String(device[key]);
}

function deviceRow(device, index) {
  const { role, modelId, src, instance, online, periodMs, values } = device;
  const row = element("li", undefined, online ? "device" : "device offline");
  const head = element("div", undefined, "device-head");
  const details = element("div", undefined, "device-details");
  details.id = `details-${src}`;
  details.hidden = !expanded.has(src);

  function action(key, label, className) {
    const button = element("button", label, className);
    button.type = "button";
    button.dataset.action = key;
    button.dataset.index = index;
    const verb = key === "power" ? "Power" : label;
    button.setAttribute("aria-label", `${verb ? `${verb} ` : ""}${modelId}, source ${src}`);
    return button;
  }

  const heading = element("h3");
  const toggle = action("toggle", "", "device-toggle");
  toggle.setAttribute("aria-expanded", String(!details.hidden));
  toggle.setAttribute("aria-controls", details.id);
  const count = instanceCount(role);
  const instances = count === 1 ? `Instance ${instance}` : `Instances ${instance}–${instance + count - 1}`;
  toggle.append(illustration(role === "environment" ? "multisensor" : role),
    element("span", modelId, "device-name"), element("span", `SRC ${src} · ${instances}`, "device-meta"));
  heading.append(toggle);
  const power = action("power", online ? "Online" : "Offline", "power");
  power.setAttribute("role", "switch");
  power.setAttribute("aria-checked", String(online));
  head.append(heading, power);

  const live = online && role !== "switch" && state.config.scenario === "fluctuating";
  const groups = element("div", undefined, "pgn-groups");
  const shown = new Set();
  const uses = pgnUses(device);
  for (const use of uses.filter(use => use.schedule === "device" || use.schedule === "czone")) {
    const group = element("section", undefined, "pgn");
    group.setAttribute("aria-label", `PGN ${use.pgn} ${use.name}`);
    group.append(pgnHeading(use, device));
    const keys = use.fields.filter(key => !shown.has(key));
    if (use.fields.length && !keys.length) {
      group.append(element("p", `Also carries ${describeFields(role, use.fields)}`, "pgn-carries"));
    }
    if (keys.length) {
      const readings = element("dl", undefined, keys.some(isChannel) ? "readings channels" : "readings");
      readings.setAttribute("aria-label", live ? "Live readings" : "Manual readings");
      for (const key of keys) {
        shown.add(key);
        const cell = element("div");
        const value = values[key];
        const unavailable = role === "switch" && value === 3;
        const reading = element("dd", unavailable ? "N/A" : choices(role, key)?.[value] ?? value);
        if (live && !choices(role, key)) {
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
  actions.append(action("edit", "Edit"), action("duplicate", "Duplicate"), action("remove", "Remove", "danger"));
  const can = state.profiles[role].engineCan;
  const info = [roleName(role), `Every ${periodMs} ms`];
  if (can) info.push(can.PROTOCOLS, `${can.ENGINE_CAN_SPEED} kbit/s`);
  foot.append(element("span", info.join(" · "), "rate"), actions);
  details.append(groups, foot);
  row.append(head, details);
  return row;
}

function renderLiveReadings() {
  if (state.config.scenario !== "fluctuating") return;
  for (const cell of rack.querySelectorAll("dd[data-field]")) {
    const { src, field } = cell.dataset;
    const value = String(state.liveReadings[src]?.[field] ?? "—");
    if (cell.textContent !== value) cell.textContent = value;
  }
}

function renderTraffic(recent) {
  if (paused || !byId("network").open) return;
  byId("quiet").hidden = recent.length > 0;
  byId("recent").replaceChildren(...recent.map(({ time, src, pgn }) => {
    const row = element("tr");
    const timestamp = element("td", time.includes("T") ? time.slice(11, 23) : time);
    timestamp.title = time;
    const device = state.config.devices.find(d => d.src === src);
    const source = element("td", src);
    if (device) source.title = device.modelId;
    const number = element("td", pgn);
    const name = state.pgnNames[pgn];
    if (name) number.append(element("span", name, "pgn-name"));
    const use = device && pgnUses(device).find(u => u.pgn === pgn);
    const carries = use ? describeFields(device.role, use.fields) || use.note || "" : "";
    row.append(timestamp, source, number, element("td", carries, "carries"));
    return row;
  }));
}

function restoreFocus(previous) {
  if (document.activeElement !== document.body && document.activeElement !== editor) return;
  if (previous.isConnected) {
    previous.focus({ preventScroll: true });
  } else if (previous.dataset.action) {
    const { index, action } = previous.dataset;
    const target = rack.children[Math.min(Number(index), rack.children.length - 1)];
    const match = target?.querySelector(`[data-action="${action}"]`);
    (match?.closest("[hidden]") ? target.querySelector(".device-toggle") : match ?? byId("add")).focus({ preventScroll: true });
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
    expanded.clear();
    paused = false;
    byId("pause").textContent = "Pause";
    byId("pause").setAttribute("aria-pressed", "false");
    if (!saving) feedback("Active boat changed on another client");
  }
  renderTraffic(next.recent);

  // Keep an open picker bound to the revision the user saw.
  if (!saving && CSS.supports("selector(select:open)") && scenario.matches(":open")) return;
  const firstLoad = !state;
  const catalogChanged = next.catalog.revision !== state?.catalog.revision;
  const changed = next.revision !== state?.revision || catalogChanged;
  if (catalogChanged || next.catalog.checkedAt !== state?.catalog.checkedAt) showCatalogStatus(next.catalog);
  state = next;
  if (library && catalogChanged && libraryRevision !== state.catalog.revision) void loadLibrary();
  if (!changed) return renderLiveReadings();
  if (firstLoad && library) renderLibrary();

  const { devices } = state.config;
  for (const src of expanded) {
    if (!devices.some(device => device.src === src)) expanded.delete(src);
  }
  const active = state.boats.find(boat => boat.id === state.activeBoat);
  byId("boat-name").textContent = byId("destination").textContent = active.name;
  renderBoats();
  byId("online").textContent = devices.filter((d) => d.online).length;
  byId("total").textContent = devices.length;
  byId("revision").textContent = `Revision ${state.revision}`;
  byId("empty").hidden = devices.length > 0;
  byId("empty").textContent = "No instruments yet. Choose Add from Library to get started.";
  if (!scenario.options.length) options(scenario, Object.entries(state.scenarios));
  if (scenario.value !== state.config.scenario) scenario.value = state.config.scenario;
  scenario.disabled = false;
  const overlay = byId("overlay");
  if (scenario.value === "bus-silent") {
    overlay.textContent = "Scenario active. The bus is silent. Instrument settings below are saved baselines.";
  } else if (!devices.some(d => d.online)) {
    overlay.textContent = devices.length ? "Power on an instrument to see live readings." : "";
  } else if (scenario.value === "normal") {
    overlay.textContent = "";
  } else if (scenario.value === "fluctuating") {
    overlay.textContent = "Live readings fluctuate around the saved settings.";
  } else {
    overlay.textContent = "Scenario active. Instruments show saved settings; transmitted values may differ.";
  }

  const focus = document.activeElement;
  rack.replaceChildren(...devices.map(deviceRow));
  renderLiveReadings();
  if (focus.dataset.action) restoreFocus(focus);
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
  scenario.disabled = value;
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
    const added = draft?.mode === "add";
    if (draft?.mode === "edit" && expanded.delete(draft.original.src)) expanded.add(draft.savedSrc);
    if (editor.open) closeEditor();
    if (boatEditor.open) boatEditor.close();
    render(next);
    if (added || (boat && boat.action !== "rename" && boat.action !== "delete")) location.hash = "simulator";
    feedback(success);
  } catch (error) {
    scenario.value = state.config.scenario;
    message(editor.open ? "problem" : boatEditor.open ? "boat-error" : "notice", request.signal.aborted
      ? "No save confirmation. Check the connection and review the latest settings."
      : error.message);
    refresh = true;
  } finally {
    clearTimeout(timeout);
    busy(false);
    restoreFocus(refresh ? focus : opener);
    if (refresh) poll();
  }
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
  const group = state.profiles[role].instanceGroup;
  const starts = new Set();
  for (const d of devices) {
    if (state.profiles[d.role].instanceGroup !== group) continue;
    const end = d.instance + instanceCount(d.role);
    for (let i = d.instance - instanceCount(role) + 1; i < end; i++) starts.add(i);
  }
  return starts;
}

function allocate(template) {
  const devices = state.config.devices;
  const { role, manufacturerCode } = template;
  const sources = new Set(devices.map((d) => d.src));
  const group = state.profiles[role].instanceGroup;
  const instances = reservedStarts(devices, role);
  const numbers = new Set(devices.filter((d) => d.manufacturerCode === manufacturerCode).map((d) => d.uniqueNumber));
  const device = { ...template };
  device.src = free(device.src, 0, 251, sources, "source address");
  device.instance = free(device.instance, 0, instanceLimit(role), instances, `${group} instance`);
  device.uniqueNumber = free(device.uniqueNumber, 1, 2097151, numbers, "device identity");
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
  options(status, Object.entries(choices(device.role, key)));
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
  if (draft.mode === "remove") {
    fields.append(element("p", `Remove ${template.modelId} (source ${template.src}) and its readings from the network?`));
    return;
  }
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
      element("p", "At zero RPM the gateway reports zero fuel rate and load.", "hint"));
  }
  if (state.profiles[device.role].pgns.some(use => use.pgn === 61184)) {
    fields.append(element("h3", "Simulated VE.Can digital switching"),
      element("p", "Channels report and accept Victron's digital switching registers (0xDF07 status, 0xDF08 on/off and dimming) " +
        "on PGN 61184, as Venus OS uses for STAR controllers. Safiery doesn't publish its messages: channel numbering from 0, " +
        "the status period and the label layout are assumptions. No 127501 switch bank is sent.", "hint"));
  }
  fields.append(element("h3", state.config.scenario === "fluctuating" ? "Baseline readings" : "Manual readings"));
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
  if (state.config.scenario !== "normal") {
    fields.append(element("p", "The active scenario may override these readings on the bus.", "hint active"));
  }

  const labels = element("div", undefined, "inputs");
  fields.append(element("h3", "Installer label"), labels);
  textField(labels, "Installer label", "label", device.label, state.labelLimits.label, "Not set");
  fields.append(element("p", "Sent in PGN 126998 as Installation Description #1, when asked and whenever you change it.", "hint"));

  const timing = element("div", undefined, "inputs");
  fields.append(element("h3", "Transmission"), timing);
  field(timing, "Period (ms)", "periodMs", device.periodMs, { min: 100, max: 60000 });
  field(timing, "Power", "online", Number(device.online), ["Offline", "Online"]);

  const identity = element("div", undefined, "inputs");
  fields.append(element("h3", "Device identity"), identity);
  field(identity, "Model ID", "modelId", device.modelId);
  field(identity, "Serial code", "serialCode", device.serialCode);
  field(identity, "Manufacturer code", "manufacturerCode", device.manufacturerCode, { min: 1, max: 2046 });
  field(identity, "Unique number", "uniqueNumber", device.uniqueNumber, { min: 1, max: 2097151 });
  field(identity, "Source address", "src", device.src, { min: 0, max: 251 });
  field(identity, dcChannels ? "First instance" : "Instance", "instance", device.instance, { min: 0, max: instanceLimit(device.role) });
  fields.append(element("p", "Model and serial: 1–32 printable ASCII characters each.", "hint"));
}

function openEditor(mode, original) {
  const titles = { edit: "Save changes", add: "Add to boat", duplicate: "Duplicate device", remove: "Remove device" };
  draft = { mode, original, title: titles[mode], opener: document.activeElement, boat: state.activeBoat };
  message("notice");
  byId("kind").textContent = mode === "add" ? `Adding to ${byId("boat-name").textContent}`
    : `${roleName(original.role)} · Source ${original.src}`;
  byId("editor-title").textContent = mode === "add" ? original.modelId
    : mode === "edit" ? `Edit ${original.modelId}` : titles[mode];
  byId("save").textContent = titles[mode];
  byId("save").classList.toggle("danger", mode === "remove");
  showFields(original);
  editor.showModal();
  if (mode === "remove") byId("cancel").focus();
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
  if (mode === "edit" || mode === "remove") {
    const snapshot = JSON.stringify(original);
    index = devices.findIndex((device) => JSON.stringify(device) === snapshot);
    if (index < 0) {
      message("problem", "This device changed or was removed elsewhere. Your draft is still here. Copy any changes you need, then cancel and reopen the device.");
      return;
    }
    devices.splice(index, 1);
    if (mode === "remove") {
      save({ ...state.config, devices }, "Device removed");
      return;
    }
  }
  try {
    const device = readDevice();
    const duplicate = reservedStarts(devices, device.role).has(device.instance) ||
      devices.some((d) => d.src === device.src ||
        (d.manufacturerCode === device.manufacturerCode && d.uniqueNumber === device.uniqueNumber));
    if (duplicate) throw new Error("Source address, manufacturer + unique number, and instance within this device type must each be unique.");
    devices.splice(index, 0, device);
    draft.savedSrc = device.src;
    save({ ...state.config, devices }, mode === "edit" ? "Changes saved" : "Device added");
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
rack.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button || saving) return;
  const { action, index } = button.dataset;
  const device = state.config.devices[index];
  if (action === "toggle") {
    const details = byId(button.getAttribute("aria-controls"));
    details.hidden = !details.hidden;
    button.setAttribute("aria-expanded", String(!details.hidden));
    if (details.hidden) expanded.delete(device.src);
    else expanded.add(device.src);
  } else if (action === "power") {
    const devices = [...state.config.devices];
    devices[index] = { ...device, online: !device.online };
    save({ ...state.config, devices }, device.online ? "Device powered off" : "Device powered on");
  } else {
    openEditor(action, device);
  }
});
scenario.addEventListener("change", () => {
  save({ ...state.config, scenario: scenario.value }, "Scenario updated");
});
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
    link.href = `https://github.com/privatecay/device-library/commit/${catalog.revision}`;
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
byId("traffic").addEventListener("click", () => {
  byId("network").showModal();
  if (state) renderTraffic(state.recent);
});
byId("pause").addEventListener("click", (event) => {
  paused = !paused;
  event.currentTarget.textContent = paused ? "Resume" : "Pause";
  event.currentTarget.setAttribute("aria-pressed", String(paused));
  if (state) renderTraffic(state.recent);
});
window.addEventListener("beforeunload", (event) => {
  if (!draft?.dirty && !saving) return;
  event.preventDefault();
  event.returnValue = true;
});

function showPage() {
  const page = ["#library", "#boats"].includes(location.hash) ? location.hash : "#simulator";
  for (const link of document.querySelectorAll("nav a")) {
    const selected = page === link.hash;
    byId(link.hash.slice(1)).hidden = !selected;
    if (selected) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (page === "#library" && !library) loadLibrary();
  window.scrollTo(0, 0);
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
    if (!library) catalog.textContent = "Device library unavailable. Reload to retry.";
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
  byId("spec-link").href = `https://privatecay.github.io/device-library/devices/${item.profile}/`;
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
      add.addEventListener("click", () => openEditor("add", state.profiles[item.profile].template));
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

function renderBoats() {
  const cards = state.boats.map(({ name, id }) => {
    const active = id === state.activeBoat;
    const card = element("article", undefined, active ? "panel boat active" : "panel boat");
    const title = element("div");
    const count = state.config.devices.length;
    title.append(element("h3", name), element("p", active
      ? `Active · ${count} instrument${count === 1 ? "" : "s"} · ${state.scenarios[state.config.scenario]}`
      : "Saved", "hint"));
    const actions = element("div", undefined, "actions");
    if (active) actions.append(Object.assign(element("a", "View boat", "button primary"), { href: "#simulator" }));
    for (const action of active ? ["clone", "rename", "export", "delete"] : ["activate"]) {
      if (action === "delete" && state.boats.length === 1) continue;
      const button = element("button", action[0].toUpperCase() + action.slice(1), action === "delete" ? "danger" : "");
      button.dataset.boat = action;
      button.dataset.id = id;
      actions.append(button);
    }
    card.append(title, actions);
    return card;
  });
  byId("fleet").replaceChildren(...cards);
}

byId("boats").addEventListener("click", event => {
  const button = event.target.closest("[data-boat]");
  if (!button || !state || saving) return;
  const { boat: action, id } = button.dataset;
  const { name } = state.boats.find(b => b.id === state.activeBoat);
  if (action === "activate") {
    save(undefined, "Boat activated", { action, id });
    return;
  }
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
    message("boat-error", "Choose a Marine Instrument Lab boat JSON file (up to 256 KB).");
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

window.addEventListener("hashchange", showPage);
loadArtwork().catch(error => console.warn(error));
showPage();
poll();
setInterval(poll, 1500);
