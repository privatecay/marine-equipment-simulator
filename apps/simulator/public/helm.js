const ns = "http://www.w3.org/2000/svg";

function svg(tag, attributes, text) {
  const node = document.createElementNS(ns, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name, size = 20) {
  const node = svg("svg", { class: "icon", width: size, height: size, "aria-hidden": true });
  node.append(svg("use", { href: `#${name}-icon` }));
  return node;
}

// A 270° sweep, with zero at the lower left.
function point(radius, fraction) {
  const angle = (fraction - 0.5) * 1.5 * Math.PI;
  return [200 + radius * Math.sin(angle), 200 - radius * Math.cos(angle)];
}

function arc(radius, start, end, width, color) {
  const d = `M${point(radius, start)} A${radius} ${radius} 0 ${end - start > 2 / 3 ? 1 : 0} 1 ${point(radius, end)}`;
  return svg("path", { d, fill: "none", stroke: color, "stroke-width": width, pathLength: 1 });
}

function dial(button, metric) {
  const face = svg("svg", { viewBox: "0 0 400 342", class: "dial", "aria-hidden": true });
  const rpm = metric.key === "rpm";
  const fill = arc(158, 0, 1, 24, "var(--aqua)");
  face.append(arc(179, 0, rpm ? .8 : 1, 8, "var(--aqua)"));
  if (rpm) face.append(arc(179, .8, .87, 8, "#ffbd4a"), arc(179, .87, 1, 8, "#ff6254"));
  face.append(arc(158, 0, 1, 24, "var(--track)"), fill);
  const divisions = rpm ? 3 : 4;
  for (let i = 0; i <= divisions * 5; i++) {
    const major = i % 5 === 0;
    const fraction = i / (divisions * 5);
    const [x1, y1] = point(171, fraction);
    const [x2, y2] = point(major ? 140 : 157, fraction);
    face.append(svg("line", { x1, y1, x2, y2, stroke: major ? "#dcebf3" : "#dcebf3aa", "stroke-width": major ? 3 : 2 }));
    if (major) {
      const [x, y] = point(116, fraction);
      face.append(svg("text", { x, y: y + 5, class: "tick" }, Math.round(fraction * metric.max)));
    }
  }
  const symbol = icon(metric.icon, 36);
  symbol.setAttribute("x", 182);
  symbol.setAttribute("y", 108);
  const value = svg("text", { x: 200, y: 219, class: "dial-number" });
  face.append(symbol, value, svg("text", { x: 200, y: 253, class: "dial-label" },
    rpm ? "Engine RPM" : `${metric.title} · ${metric.unit}`));
  button.append(face);
  return (reading, text) => {
    value.textContent = text;
    fill.setAttribute("stroke-dasharray", `${Math.min(1, Math.max(0, reading / metric.max))} 1`);
  };
}

function tile(button, metric) {
  const label = document.createElement("span");
  label.append(icon(metric.icon, 17), metric.title);
  const line = document.createElement("span");
  const number = document.createElement("strong");
  const unit = document.createElement("small");
  unit.textContent = metric.unit;
  line.append(number, unit);
  const source = document.createElement("small");
  source.textContent = metric.device.modelId;
  const bar = svg("svg", { class: "bar", viewBox: "0 0 10 100", preserveAspectRatio: "none", "aria-hidden": true });
  const level = svg("rect", { width: 10, height: 100, fill: "currentColor" });
  bar.append(level);
  button.append(label, line, source, bar);
  return (reading, text) => {
    number.textContent = text;
    level.setAttribute("y", 100 - Math.min(100, Math.max(0, reading / metric.max * 100)));
  };
}

// Display units and dial ranges only; the editor and device profiles retain their native units.
const metrics = [
  ["rpm", "Engine RPM", "prop", "rpm", 4500, 0],
  ["depth", "Depth", "depth", "ft", 60, 1, m => m / 0.3048],
  ["oil", "Oil temperature", "temp", "°F", 300, 1, c => c * 1.8 + 32],
  ["speed", "Speed over ground", "boat", "kt", 30, 1, null, "navigation"],
  ["voltage", "Engine voltage", "battery", "V", 18, 2, null, "s270"],
  ["distance", "Waypoint distance", "waypoint", "nm", 20, 2],
  ["bearing", "Waypoint bearing", "bearing", "°T", 360, 0],
  ["voltage", "Battery voltage", "battery", "V", 18, 2, null, "battery"],
  ["speed", "Speed through water", "boat", "kt", 30, 1, null, "multisensor"],
  ["wind", "Wind speed", "bearing", "m/s", 40, 1],
  ["level", "Tank level", "depth", "%", 100, 1],
  ["temperature", "Temperature", "temp", "°F", 160, 1, c => c * 1.8 + 32],
  ["course", "Course over ground", "bearing", "°T", 360, 0],
  ["angle", "Wind angle", "bearing", "°", 360, 0],
  ["fuelRate", "Fuel rate", "dial", "L/h", 65, 1],
  ["load", "Engine load", "dial", "%", 100, 0],
  ["channels", "Circuits on", "pulse", "on", 14, 0, null, "switch"],
];

export function buildHelm(container, state, edit) {
  const instruments = [];
  container.replaceChildren();
  const devices = state.config.devices.filter(d => d.online).sort((a, b) => a.instance - b.instance);
  for (const [key, title, icon, unit, range, digits, convert, role] of metrics) {
    const device = devices.find(d => (!role || d.role === role) && (key === "channels" || key in d.values));
    if (!device) continue;
    const max = key === "rpm" ? state.profiles[device.role].fields.rpm.max : range;
    const button = document.createElement("button");
    const main = !instruments.length;
    button.className = main ? "gauge" : "tile";
    button.title = `Edit ${device.modelId} · Source ${device.src}`;
    button.addEventListener("click", () => edit(device));
    const draw = (main ? dial : tile)(button, { device, key, title, icon, unit, max });
    instruments.push(samples => {
      const values = samples[device.src];
      const raw = key === "channels" && values ? Object.values(values).filter(v => v === 1).length : values?.[key];
      const value = raw == null ? null : convert ? convert(raw) : raw;
      const text = value == null ? "—" : value.toFixed(digits);
      button.classList.toggle("no-signal", value == null);
      button.setAttribute("aria-label", `${title}: ${text} ${unit}. ${button.title}`);
      draw(value ?? 0, text);
    });
    container.append(button);
    if (instruments.length === 7) break;
  }
  container.dataset.count = instruments.length;
  return samples => instruments.forEach(update => update(samples));
}
