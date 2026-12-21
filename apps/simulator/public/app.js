import { buildHelm } from "./helm.js";

const byId = (id) => document.getElementById(id);
const rack = byId("devices");
const scenario = byId("scenario");
const editor = byId("editor");
const form = byId("form");
const profile = byId("profile");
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
let updateHelm;
let library;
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

function illustration(role, gallery = false) {
  const views = state?.artwork?.[role] ?? [];
  if (views.includes("front")) {
    const image = element("img", undefined, "instrument");
    image.alt = "";
    image.src = `/art/${role}/front.svg`;
    if (!gallery || views.length === 1) return image;
    const group = element("div");
    const controls = element("div", undefined, "view-picker");
    for (const view of views) {
      const button = element("button", view[0].toUpperCase() + view.slice(1));
      button.setAttribute("aria-pressed", String(view === "front"));
      button.addEventListener("click", () => {
        image.src = `/art/${role}/${view}.svg`;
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
  use.setAttribute("href", `#${role}`);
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
  const group = state.profiles[role].instanceGroup;
  return group.charAt(0).toUpperCase() + group.slice(1);
}

function choices(role, key) {
  if (role === "switch") return switchStates;
  if (role === "tank" && key === "fluid") return fluids;
}

function deviceCard(device, index) {
  const { role, modelId, src, instance, online, periodMs, values } = device;
  const card = element("li", undefined, online ? "panel" : "panel offline");
  const head = element("div", undefined, "device-head");
  const title = element("div");
  title.append(element("h3", modelId), element("p", `${roleName(role)} · SRC ${src} · Instance ${instance}`, "device-meta"));
  const can = state.profiles[role].engineCan;
  if (can) title.append(element("p", `${can.PROTOCOLS} · ${can.ENGINE_CAN_SPEED} kbit/s`, "device-meta"));

  function action(key, label, className) {
    const button = element("button", label, className);
    button.type = "button";
    button.dataset.action = key;
    button.dataset.index = index;
    button.setAttribute("aria-label", `${key === "power" ? "Power" : label} ${modelId}, source ${src}`);
    return button;
  }

  const power = action("power", online ? "Online" : "Offline", "power");
  power.setAttribute("role", "switch");
  power.setAttribute("aria-checked", String(online));
  head.append(illustration(role === "environment" ? "multisensor" : role), title, power);

  const readings = element("dl", undefined, role === "switch" ? "readings channels" : "readings");
  const live = online && role !== "switch" && state.config.scenario === "fluctuating";
  readings.setAttribute("aria-label", live ? "Live readings" : "Manual readings");
  for (const [key, field] of Object.entries(state.profiles[role].fields)) {
    const cell = element("div");
    const value = values[key];
    const label = role === "tank" && key === "fluid" ? "Fluid" : field.label;
    const unavailable = role === "switch" && value === 3;
    const reading = element("dd", unavailable ? "N/A" : choices(role, key)?.[value] ?? value);
    if (live && !choices(role, key)) {
      reading.dataset.src = src;
      reading.dataset.field = key;
      reading.title = `Manual reading: ${value}`;
    }
    if (unavailable) reading.title = switchStates[value];
    if (role === "switch") reading.dataset.state = value;
    cell.append(element("dt", label), reading);
    readings.append(cell);
  }
  const foot = element("div", undefined, "device-foot");
  const actions = element("div", undefined, "actions");
  actions.append(action("edit", "Edit"), action("duplicate", "Duplicate"), action("remove", "Remove", "danger"));
  foot.append(element("span", `Every ${periodMs} ms`, "rate"), actions);
  card.append(head, readings, foot);
  return card;
}

function renderLiveReadings() {
  updateHelm(state.liveReadings);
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
    row.append(timestamp, element("td", src), element("td", pgn));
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
    (target?.querySelector(`[data-action="${action}"]`) ?? byId("add")).focus({ preventScroll: true });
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
    paused = false;
    byId("pause").textContent = "Pause";
    byId("pause").setAttribute("aria-pressed", "false");
    if (!saving) feedback("Active boat changed on another client");
  }
  renderTraffic(next.recent);

  // Keep an open picker bound to the revision the user saw.
  if (!saving && CSS.supports("selector(select:open)") && scenario.matches(":open")) return;
  const firstLoad = !state;
  const changed = next.revision !== state?.revision;
  state = next;
  if (!changed) return renderLiveReadings();
  if (firstLoad && library) renderLibrary();

  const { devices } = state.config;
  const active = state.boats.find(boat => boat.id === state.activeBoat);
  byId("boat-name").textContent = byId("destination").textContent = active.name;
  renderBoats();
  updateHelm = buildHelm(byId("helm"), state, device => openEditor("edit", device));
  byId("online").textContent = `${devices.filter((d) => d.online).length} / ${devices.length}`;
  byId("total").textContent = devices.length;
  byId("revision").textContent = `Revision ${state.revision}`;
  byId("empty").hidden = devices.length > 0;
  byId("empty").textContent = "This boat is empty. Browse the device library to add your first instrument.";
  byId("add").disabled = false;
  if (!scenario.options.length) options(scenario, Object.entries(state.scenarios));
  if (scenario.value !== state.config.scenario) scenario.value = state.config.scenario;
  scenario.disabled = false;
  const manual = scenario.value === "normal";
  byId("overlay").classList.toggle("active", !manual);
  const overlay = byId("overlay");
  if (scenario.value === "bus-silent") {
    overlay.textContent = "Scenario active. The bus is silent. Instrument settings below are saved baselines.";
  } else if (!devices.some(d => d.online)) {
    overlay.textContent = devices.length ? "Power on an instrument to see live readings." : "";
  } else if (manual) {
    overlay.textContent = "Online devices transmit the readings shown on their cards.";
  } else if (scenario.value === "fluctuating") {
    overlay.textContent = "Live readings fluctuate around the saved settings.";
  } else {
    overlay.textContent = "Scenario active. The dashboard shows transmitted values. Instrument cards show saved settings.";
  }

  const focus = document.activeElement;
  rack.replaceChildren(...devices.map(deviceCard));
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
    updateHelm?.({});
    if (!state) byId("empty").textContent = "Simulator unavailable. Reconnecting…";
  } finally {
    clearTimeout(timeout);
    if (polling === request) polling = undefined;
  }
}

function busy(value) {
  saving = value;
  byId("add").disabled = scenario.disabled = value;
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
    if (editor.open) closeEditor();
    if (boatEditor.open) boatEditor.close();
    render(next);
    if (boat && boat.action !== "rename" && boat.action !== "delete") location.hash = "simulator";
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

function instanceLimit(role) {
  return role === "tank" ? 13 : 252;
}

function allocate(template) {
  const devices = state.config.devices;
  const { role, manufacturerCode } = template;
  const sources = new Set(devices.map((d) => d.src));
  const group = state.profiles[role].instanceGroup;
  const instances = new Set(devices.filter((d) => state.profiles[d.role].instanceGroup === group).map((d) => d.instance));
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

function showFields(template) {
  message("problem");
  fields.replaceChildren();
  draft.dirty = false;
  byId("controls").scrollTop = 0;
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
  const can = state.profiles[device.role].engineCan;
  if (can) {
    fields.append(element("h3", "Simulated engine gateway"),
      element("p", `PROTOCOLS=${can.PROTOCOLS} · ENGINE_CAN_SPEED=${can.ENGINE_CAN_SPEED} (kbit/s)`, "hint"),
      element("p", "At zero RPM the gateway reports zero fuel rate and load.", "hint"));
  }
  const readings = element("div", undefined, "inputs");
  fields.append(element("h3", state.config.scenario === "fluctuating" ? "Baseline readings" : "Manual readings"), readings);
  for (const [key, spec] of Object.entries(state.profiles[device.role].fields)) {
    const list = choices(device.role, key);
    field(readings, list === fluids ? "Fluid" : spec.label, `reading.${key}`, device.values[key], list ?? spec);
  }
  if (state.config.scenario !== "normal") {
    fields.append(element("p", "The active scenario may override these readings on the bus.", "hint active"));
  }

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
  field(identity, "Instance", "instance", device.instance, { min: 0, max: instanceLimit(device.role) });
  fields.append(element("p", "Model and serial: 1–32 printable ASCII characters each.", "hint"));
}

function openEditor(mode, original, selectedRole) {
  const titles = { edit: "Save changes", add: "Add device", duplicate: "Duplicate device", remove: "Remove device" };
  draft = { mode, original, title: titles[mode], opener: document.activeElement, boat: state.activeBoat };
  message("notice");
  byId("kind").textContent = original ? `${roleName(original.role)} · Source ${original.src}` : "New instrument";
  byId("editor-title").textContent = mode === "edit" ? `Edit ${original.modelId}` : titles[mode];
  byId("save").textContent = titles[mode];
  byId("save").classList.toggle("danger", mode === "remove");
  byId("choose").hidden = mode !== "add";
  if (mode === "add") {
    options(profile, Object.entries(state.profiles)
      .filter(([role]) => role !== "environment")
      .map(([role, { template }]) => [role, `${roleName(role)} · ${template.modelId}`]));
    if (selectedRole) profile.value = selectedRole;
    byId("kind").textContent = `Adding to ${byId("boat-name").textContent}`;
  }
  showFields(original ?? state.profiles[profile.value].template);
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
    const duplicate = devices.some((d) => d.src === device.src ||
      (state.profiles[d.role].instanceGroup === state.profiles[device.role].instanceGroup && d.instance === device.instance) ||
      (d.manufacturerCode === device.manufacturerCode && d.uniqueNumber === device.uniqueNumber));
    if (duplicate) throw new Error("Source address, manufacturer + unique number, and instance within this device type must each be unique.");
    devices.splice(index, 0, device);
    save({ ...state.config, devices }, mode === "edit" ? "Changes saved" : "Device added");
  } catch (error) {
    message("problem", error.message);
  }
});

byId("add").addEventListener("click", () => openEditor("add"));
byId("cancel").addEventListener("click", discard);
editor.addEventListener("cancel", (event) => {
  event.preventDefault();
  discard();
});
fields.addEventListener("input", () => { draft.dirty = true; });
profile.addEventListener("change", () => {
  if (draft.dirty && !confirm("Discard unsaved changes and switch profiles?")) {
    profile.value = draft.device.role;
    return;
  }
  showFields(state.profiles[profile.value].template);
});
rack.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button || saving) return;
  const { action, index } = button.dataset;
  const device = state.config.devices[index];
  if (action === "power") {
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
    const { version, channel, revision, library } = await response.json();
    installed.textContent = `Version ${version} · ${channel}${revision ? ` · ${revision.slice(0, 7)}` : ""}`;
    link.textContent = library.slice(0, 7);
    link.href = `https://github.com/privatecay/device-library/commit/${library}`;
  } catch {
    installed.textContent = "Build details unavailable";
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

async function loadLibrary() {
  const catalog = byId("catalog");
  catalog.textContent = "Loading library…";
  try {
    const response = await fetch("/library.json");
    if (!response.ok) throw new Error();
    const { manufacturers } = await response.json();
    library = Object.entries(manufacturers).flatMap(([make, models]) =>
      Object.entries(models).map(([model, entry]) => ({ make, model, ...entry })));
    options(byId("make"), [["", "All manufacturers"], ...Object.keys(manufacturers).map(make => [make, make])]);
    const tags = new Set(library.flatMap(item => item.functions));
    options(byId("function"), [["", "All functions"], ...[...tags].sort().map(tag => [tag, tag])]);
    renderLibrary();
  } catch {
    catalog.textContent = "Device library unavailable. Reload to retry.";
  }
}

function renderLibrary() {
  if (!library) return;
  const query = byId("search").value.trim().toLowerCase();
  const make = byId("make").value;
  const tag = byId("function").value;
  const cards = [];
  for (const item of library) {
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
    const add = element("button", "＋ Add to boat", "install");
    add.setAttribute("aria-label", `Add ${item.make} ${item.model} to boat`);
    add.disabled = !state?.profiles[item.profile];
    add.addEventListener("click", () => openEditor("add", undefined, item.profile));
    card.append(illustration(item.profile, true), element("p", item.make, "eyebrow"), element("h3", item.model),
      element("p", item.description, "description"), tags,
      element("p", item.protocols.join(" · "), "protocol"),
      element("p", `Simulated PGNs: ${item.simulatedPGNs.join(", ")}`, "pgns"), add);
    cards.push(card);
  }
  byId("catalog").replaceChildren(...(cards.length ? cards : [element("p", "No matches. Try a different search or filter.")]));
}

for (const id of ["make", "function", "search"]) byId(id).addEventListener("input", renderLibrary);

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
