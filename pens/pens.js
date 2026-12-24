/*
 * The pen catalog: a read-only viewer over data.json, laid out by schema.json.
 * On localhost it also loads admin.js, which adds editing if the studio server
 * (tools/studio.py) is answering.
 */

export const KINDS = ["pens", "inks", "nibs"];
export const $ = (selector, root = document) => root.querySelector(selector);

/** Build an element. Text always goes in as text, never as HTML. */
export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "style") node.style.cssText = value;
    else if (key === "value") node.value = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

// --------------------------------------------------------------------- data

export const store = { schema: null, pens: [], inks: [], nibs: [] };

export async function load() {
  const get = async (file) => {
    // Not "no-cache": the local server revalidates by modified time in whole
    // seconds, so a second save within the same second would look unchanged.
    const response = await fetch(file, { cache: "no-store" });
    if (!response.ok) throw new Error(`${file}: ${response.status}`);
    return response.json();
  };
  const [schema, data] = await Promise.all([get("schema.json"), get("data.json")]);
  Object.assign(store, { schema }, data);
}

export const byId = (kind, id) => store[kind].find((record) => record.id === id);
export const field = (kind, key) => store.schema[kind].fields.find((f) => f.key === key);
export const label = (kind, record) =>
  store.schema[kind].title.map((key) => record[key]).filter(Boolean).join(" ") || "Untitled";

export const currentInking = (pen) => (pen.inkings || []).find((entry) => !entry.emptied);
export const nibsOf = (pen) => (pen.nibs || []).map((id) => byId("nibs", id)).filter(Boolean);
export const installedNib = (pen) => (pen.nib ? byId("nibs", pen.nib) : undefined);
export const usedUp = (ink) => (ink.status || []).includes("Used up");
const pensWithNib = (nib) => store.pens.filter((pen) => (pen.nibs || []).includes(nib.id));
const pensHolding = (ink) => store.pens.filter((pen) => currentInking(pen)?.ink === ink.id);

export const isBlank = (value) =>
  value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length);

/** Options from the schema, then any others already used in the catalog. */
export function optionsFor(kind, f) {
  const options = [...(f.options || [])];
  const used = new Set(store[kind].flatMap((record) => record[f.key] ?? []));
  const extra = [...used].filter((value) => value && !options.includes(value));
  return [...options, ...extra.sort(collator.compare)];
}

// --------------------------------------------------------------------- hues

/** OKLCH, because equal steps in it look equal, unlike HSL. */
function oklch(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    C: Math.hypot(A, B),
    H: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360,
  };
}

export function hueFromColor(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex || "")) return undefined;
  const { L, C, H } = oklch(hex);
  if (C < 0.035) return "Black / gray";
  if (H >= 325 || H < 15) return L < 0.48 ? (H >= 325 ? "Purple" : "Red") : "Pink";
  if (H < 42) return L < 0.4 && H >= 30 ? "Brown" : L > 0.75 ? "Pink" : "Red";
  if (H < 75) return L < 0.58 || C < 0.08 ? "Brown" : "Orange";
  if (H < 112) return L < 0.58 ? (H < 100 ? "Brown" : "Green") : "Yellow";
  if (H < 165) return "Green";
  if (H < 220) return "Teal";
  if (H < 285) return "Blue";
  return "Purple";
}

export const hueOf = (ink) => ink.hue || hueFromColor(ink.color);

// ------------------------------------------------------------- list controls

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const byLabel = (kind) => (a, b) => collator.compare(label(kind, a), label(kind, b));

const QUICK = {
  pens: [
    ["all", "All", () => true],
    ["inked", "Inked", (pen) => Boolean(currentInking(pen))],
    ["empty", "Empty", (pen) => !currentInking(pen)],
  ],
  inks: [
    ["all", "All", () => true],
    ["bottles", "Bottles", (ink) => !usedUp(ink) && (ink.have || []).includes("Bottle")],
    ["samples", "Samples", (ink) => !usedUp(ink) && (ink.have || []).includes("Sample")],
    ["loaded", "In a pen", (ink) => pensHolding(ink).length > 0],
    ["gone", "Used up", usedUp],
  ],
  nibs: [
    ["all", "All", () => true],
    ["installed", "Installed", (nib) => store.pens.some((pen) => pen.nib === nib.id)],
    ["spare", "Spare", (nib) => !store.pens.some((pen) => pen.nib === nib.id)],
  ],
};

export const state = { tab: "pens", q: "", quick: "all", sort: "", filters: {}, open: null };

/** Filterable fields of a tab. Pens can also be filtered by their nibs. */
function filterFields(tab) {
  const own = store.schema[tab].fields
    .filter((f) => f.filter)
    .map((f) => ({ id: f.key, kind: tab, f, values: (r) => [r[f.key] ?? []].flat() }));
  if (tab !== "pens") return own;
  const viaNib = store.schema.nibs.fields
    .filter((f) => f.filter)
    .map((f) => ({
      id: `nib.${f.key}`,
      kind: "nibs",
      f,
      name: f.label.toLowerCase().startsWith("nib") ? f.label : `Nib ${f.label.toLowerCase()}`,
      values: (pen) => nibsOf(pen).flatMap((nib) => nib[f.key] ?? []),
    }));
  return [...own, ...viaNib];
}

function sorts(tab) {
  const list = [];
  if (tab === "inks") list.push(["hue", "By hue", null]);
  list.push(["name", "Name", byLabel(tab)]);
  if (tab === "pens") {
    const filled = (pen) => currentInking(pen)?.filled || "";
    list.push(["inked", "Recently inked", (a, b) => filled(b).localeCompare(filled(a))]);
    list.push(["acquired", "Newest", (a, b) => (b.acquired || "").localeCompare(a.acquired || "")]);
  }
  // Every scale sorts from either end; unrated records always go last.
  const scale = (f, read) => {
    for (const [dir, end] of [[1, f.low], [-1, f.high]]) {
      list.push([
        `${f.key}.${dir}`,
        `${f.label}: ${end} first`,
        (a, b) => {
          const [x, y] = [read(a), read(b)];
          if (x === undefined || y === undefined) return (x === undefined) - (y === undefined);
          return dir * (x - y);
        },
      ]);
    }
  };
  const scales = (kind) => store.schema[kind].fields.filter((f) => f.type === "scale");
  scales(tab).forEach((f) => scale(f, (record) => record[f.key]));
  if (tab === "pens") scales("nibs").forEach((f) => scale(f, (pen) => installedNib(pen)?.[f.key]));
  return list;
}

function searchText(tab, record) {
  const text = (kind, r) =>
    store.schema[kind].fields.map((f) => [r[f.key] ?? []].flat().join(" ")).join(" ");
  const parts = [text(tab, record)];
  if (tab === "pens") {
    parts.push(...nibsOf(record).map((nib) => text("nibs", nib)));
    const ink = byId("inks", currentInking(record)?.ink);
    if (ink) parts.push(label("inks", ink));
  }
  if (tab === "inks") parts.push(hueOf(record) || "");
  if (tab === "nibs") parts.push(...pensWithNib(record).map((pen) => label("pens", pen)));
  return parts.join(" ").toLowerCase();
}

// ------------------------------------------------------------------- render

// Absolute, because a relative url() in a CSS variable resolves against the
// stylesheet that uses it.
export const photoUrl = (photo) => new URL(`photos/${encodeURIComponent(photo.file)}`, document.baseURI).href;
const formatDate = (iso) =>
  new Date(`${iso}T00:00`).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

export const dot = (ink) =>
  h("span", { class: "dot", style: ink?.color ? `background:${ink.color}` : null, "aria-hidden": "true" });

function chip(text, count, pressed, onclick) {
  return h("button", { type: "button", class: "chip", "aria-pressed": String(pressed), onclick }, text, h("small", {}, String(count)));
}

function visible() {
  const { tab } = state;
  const test = QUICK[tab].find(([id]) => id === state.quick)[2];
  const words = state.q.toLowerCase().split(/\s+/).filter(Boolean);
  const active = filterFields(tab).filter((x) => state.filters[x.id]?.size);
  return store[tab].filter((record) => {
    if (!test(record)) return false;
    if (!active.every((x) => x.values(record).some((v) => state.filters[x.id].has(String(v))))) return false;
    if (!words.length) return true;
    const text = searchText(tab, record);
    return words.every((word) => text.includes(word));
  });
}

function renderControls() {
  const { tab } = state;
  document.title = `${tab[0].toUpperCase()}${tab.slice(1)} · Lexical Unit`;
  document.body.dataset.tab = tab;
  $("h1").textContent = tab[0].toUpperCase() + tab.slice(1);
  document.querySelectorAll(".tabs a").forEach((a) => {
    if (a.dataset.tab === tab) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  if ($(".search input").value.trim() !== state.q) $(".search input").value = state.q;

  $(".quick").replaceChildren(
    ...QUICK[tab].map(([id, text, test]) =>
      chip(text, store[tab].filter(test).length, state.quick === id, () => {
        state.quick = id;
        render();
      }),
    ),
  );

  const options = sorts(tab);
  if (!options.some(([id]) => id === state.sort)) state.sort = options[0][0];
  $(".sort").replaceChildren(...options.map(([id, text]) => h("option", { value: id }, text)));
  $(".sort").value = state.sort;

  const groups = filterFields(tab).flatMap((x) => {
    const counts = new Map();
    for (const record of store[tab])
      for (const v of new Set(x.values(record).map(String))) counts.set(v, (counts.get(v) || 0) + 1);
    if (!counts.size) return [];
    const order = x.f.type === "scale"
      ? Array.from({ length: x.f.steps }, (_, i) => String(i + 1))
      : optionsFor(x.kind, x.f);
    const selected = (state.filters[x.id] ??= new Set());
    const name = (v) =>
      x.f.type !== "scale" ? v : v === "1" ? `1 ${x.f.low}` : v === String(x.f.steps) ? `${v} ${x.f.high}` : v;
    return h("div", { class: "filter-group", role: "group", "aria-label": x.name || x.f.label },
      h("span", { class: "filter-name" }, x.name || x.f.label),
      h("div", { class: "filter-chips" },
        order.filter((v) => counts.has(v)).map((v) =>
          chip(name(v), counts.get(v), selected.has(v), () => {
            if (!selected.delete(v)) selected.add(v);
            render();
          }),
        ),
      ),
    );
  });
  const active = Object.values(state.filters).reduce((sum, set) => sum + set.size, 0);
  $(".filters").replaceChildren(
    ...(groups.length ? groups : [h("p", {}, "Filters appear here once records have details to filter by.")]),
    active ? h("button", { type: "button", class: "text-button", onclick: clearFilters }, "Clear filters") : "",
  );
  $(".filter-toggle").textContent = active ? `Filters (${active})` : "Filters";
}

function clearFilters() {
  Object.assign(state, { q: "", quick: "all", filters: {} });
  render();
}

function cardArt(tab, record) {
  const [cover] = record.photos || [];
  if (cover) {
    const url = photoUrl(cover);
    const img = h("img", { alt: "", src: url, loading: "lazy", decoding: "async", onload: (e) => e.target.classList.add("is-loaded") });
    return h("span", { class: "art", style: `--art:url("${url}")` }, img);
  }
  if (tab === "inks" && record.color) return h("span", { class: "art", style: `background:${record.color}` });
  if (tab === "nibs") return h("span", { class: "art nib-art" }, h("b", {}, record.size || "?"));
  return h("span", { class: "art" }, h("span", { class: "no-art" }, "no photo yet"));
}

function cardLines(tab, record) {
  if (tab === "pens") {
    const nib = installedNib(record);
    const inking = currentInking(record);
    const ink = inking && byId("inks", inking.ink);
    return [
      record.finish && h("span", { class: "card-meta" }, record.finish),
      nib && h("span", { class: "card-meta" }, label("nibs", nib)),
      h("span", { class: "card-meta card-ink" }, ink ? [dot(ink), label("inks", ink)] : "Not inked"),
    ];
  }
  if (tab === "inks") {
    const holding = pensHolding(record);
    return [
      h("span", { class: "card-meta" }, (record.have || []).join(" + "), usedUp(record) && h("span", { class: "badge" }, "used up")),
      holding.length > 0 && h("span", { class: "card-meta" }, `In ${holding.map((pen) => label("pens", pen)).join(", ")}`),
    ];
  }
  const pens = pensWithNib(record);
  return [
    record.flex && h("span", { class: "card-meta" }, record.flex),
    h("span", { class: "card-meta" }, pens.map((pen) => label("pens", pen)).join(", ") || "No pen"),
  ];
}

function card(tab, record, index) {
  return h("li", { class: tab === "inks" && usedUp(record) ? "card is-gone" : "card", style: `--i:${index}` },
    h("button", { type: "button", class: "card-hit", "data-id": record.id, onclick: () => openSheet(tab, record.id) },
      cardArt(tab, record),
      h("span", { class: "card-text" },
        h("span", { class: "card-title" }, label(tab, record)),
        cardLines(tab, record),
      ),
    ),
  );
}

let shown = [];

export function render() {
  const { tab } = state;
  renderControls();
  const records = visible().sort(byLabel(tab));
  const nodes = [];
  if (state.sort === "hue") {
    const lightness = (ink) => (ink.color ? oklch(ink.color).L : 0);
    shown = [];
    for (const hue of [...field("inks", "hue").options, undefined]) {
      const group = records.filter((ink) => hueOf(ink) === hue).sort((a, b) => lightness(b) - lightness(a));
      if (!group.length) continue;
      nodes.push(h("li", { class: "divider" }, `${hue || "No color yet"} · ${group.length}`));
      for (const ink of group) nodes.push(card(tab, ink, shown.push(ink) - 1));
    }
  } else {
    shown = records.sort(sorts(tab).find(([id]) => id === state.sort)[2]);
    nodes.push(...shown.map((record, index) => card(tab, record, index)));
  }
  $(".items").replaceChildren(...nodes);

  const total = store[tab].length;
  $(".stats").textContent = !total ? "" : shown.length === total ? `${total} ${tab}` : `Showing ${shown.length} of ${total}`;
  $(".empty").hidden = shown.length > 0;
  $(".empty").replaceChildren(
    h("p", {}, total ? "Nothing matches those filters." : `No ${tab} yet.`),
    total ? h("button", { type: "button", onclick: clearFilters }, "Clear filters") : "",
  );
  syncUrl();
  hooks.rendered?.();
}

// ------------------------------------------------------------- detail sheet

/** admin.js fills these in to add its buttons. */
export const hooks = { rendered: null, sheetActions: null, editInking: null };

const link = (kind, record, ...text) =>
  h("button", { type: "button", class: "text-button", onclick: () => openSheet(kind, record.id) }, ...text);

function scaleView(f, value) {
  return h("div", { class: "scale", role: "img", "aria-label": `${f.label}: ${value} of ${f.steps}, from ${f.low} to ${f.high}` },
    h("span", {}, f.low),
    h("span", { class: "scale-track" }, Array.from({ length: f.steps }, (_, i) => h("i", { class: i + 1 === value ? "on" : null }))),
    h("span", {}, f.high),
  );
}

function fieldValue(record, f) {
  const value = f.type === "hue" ? hueOf(record) : record[f.key];
  if (isBlank(value)) return null;
  if (f.type === "scale") return scaleView(f, value);
  if (f.type === "date") return formatDate(value);
  if (f.type === "color") return h("span", { class: "card-ink" }, dot(record), value);
  return [value].flat().join(", ");
}

/** A definition list of the fields that have a value. */
function facts(kind, record, skip = []) {
  const rows = store.schema[kind].fields
    .filter((f) => !skip.includes(f.key) && f.type !== "longtext")
    .map((f) => [f.label, fieldValue(record, f)])
    .filter(([, value]) => value !== null);
  return h("dl", { class: "facts" }, rows.map(([name, value]) => [h("dt", {}, name), h("dd", {}, value)]));
}

const notes = (kind, record) =>
  store.schema[kind].fields
    .filter((f) => f.type === "longtext" && record[f.key])
    .map((f) => h("p", { class: "notes" }, record[f.key]));

const section = (title, ...body) => h("section", {}, h("h3", { class: "group-label" }, title), ...body);

function penSections(pen) {
  const inking = currentInking(pen);
  const nibs = nibsOf(pen).sort((a, b) => (b.id === pen.nib) - (a.id === pen.nib));
  const history = [...(pen.inkings || [])].reverse();
  return [
    section("Ink",
      inking
        ? h("p", { class: "now-inked" }, dot(byId("inks", inking.ink)), link("inks", { id: inking.ink }, label("inks", byId("inks", inking.ink) || {})), h("span", { class: "dim" }, `since ${formatDate(inking.filled)}`))
        : h("p", { class: "dim" }, "Not inked"),
      history.length > (inking ? 1 : 0) &&
        h("ul", { class: "history" }, history.filter((entry) => entry !== inking).map((entry) => {
          const ink = byId("inks", entry.ink);
          const nib = entry.nib && byId("nibs", entry.nib);
          return h("li", {}, dot(ink), h("span", {}, label("inks", ink || {}), nib && h("span", { class: "dim" }, ` · ${label("nibs", nib)}`)),
            h("span", { class: "dim" }, `${formatDate(entry.filled)} to ${formatDate(entry.emptied)}`),
            hooks.editInking && h("button", { type: "button", class: "text-button", onclick: () => hooks.editInking(pen, entry) }, "Edit"));
        })),
    ),
    section(nibs.length > 1 ? "Nibs" : "Nib",
      nibs.length
        ? nibs.map((nib) => h("div", { class: "nib-block" },
            h("p", {}, link("nibs", nib, label("nibs", nib)), nibs.length > 1 && nib.id === pen.nib && h("span", { class: "badge" }, "installed")),
            facts("nibs", nib, store.schema.nibs.title)))
        : h("p", { class: "dim" }, "No nib recorded"),
    ),
  ];
}

function inkSections(ink) {
  const uses = store.pens.flatMap((pen) => (pen.inkings || []).filter((e) => e.ink === ink.id).map((entry) => ({ pen, entry })));
  uses.sort((a, b) => b.entry.filled.localeCompare(a.entry.filled));
  return uses.length > 0 && section("Pens it has been in",
    h("ul", { class: "history" }, uses.map(({ pen, entry }) =>
      h("li", {}, link("pens", pen, label("pens", pen)), h("span", { class: "dim" }, entry.emptied ? `${formatDate(entry.filled)} to ${formatDate(entry.emptied)}` : "in it now")))));
}

function nibSections(nib) {
  const pens = pensWithNib(nib);
  return pens.length > 0 && section("Fits",
    h("ul", { class: "history" }, pens.map((pen) =>
      h("li", {}, link("pens", pen, label("pens", pen)), pen.nib === nib.id && h("span", { class: "badge" }, "installed")))));
}

function gallery(kind, record) {
  const photos = record.photos || [];
  if (!photos.length) {
    if (kind === "inks" && record.color) return h("div", { class: "sheet-art", style: `background:${record.color}` });
    return h("div", { class: "sheet-art" }, h("span", { class: "no-art" }, kind === "nibs" ? record.size || "?" : "no photo yet"));
  }
  const main = h("img", {});
  const caption = h("p", { class: "sheet-caption" });
  const stage = h("a", { class: "sheet-stage", target: "_blank", rel: "noopener", title: "Open full size" }, main);
  const thumbs = photos.map((photo, i) =>
    h("button", { type: "button", "aria-label": photo.caption || `Photo ${i + 1}`, onclick: () => show(i) }, h("img", { alt: "", src: photoUrl(photo) })));
  let at = 0;
  const show = (i) => {
    at = (i + photos.length) % photos.length;
    main.src = stage.href = photoUrl(photos[at]);
    main.alt = photos[at].caption || `${label(kind, record)}, photo ${at + 1}`;
    caption.textContent = photos[at].caption || "";
    thumbs.forEach((thumb, j) => thumb.setAttribute("aria-current", String(j === at)));
  };
  show(0);
  const node = h("div", { class: "sheet-art" }, stage, caption, photos.length > 1 && h("div", { class: "thumbs" }, thumbs));
  node.step = (delta) => show(at + delta);
  return node;
}

export function openSheet(kind, id) {
  const record = byId(kind, id);
  if (!record) return;
  state.open = { kind, id };
  const sheet = $(".sheet");
  const sections = { pens: penSections, inks: inkSections, nibs: nibSections }[kind](record);
  const art = gallery(kind, record);
  sheet.replaceChildren(
    art,
    h("div", { class: "sheet-body" },
      h("h2", { id: "sheet-title" }, label(kind, record)),
      facts(kind, record, store.schema[kind].title),
      notes(kind, record),
      sections || "",
      hooks.sheetActions ? h("div", { class: "sheet-actions" }, hooks.sheetActions(kind, record)) : "",
    ),
    h("button", { type: "button", class: "icon-button detail-close", "aria-label": "Close", onclick: () => sheet.close() }, "×"),
  );
  sheet.onkeydown = (event) => {
    if (event.key === "ArrowLeft") art.step?.(-1);
    if (event.key === "ArrowRight") art.step?.(1);
  };
  if (!sheet.open) sheet.showModal();
  $(".sheet-body", sheet).scrollTop = 0;
  syncUrl();
}

// ---------------------------------------------------------------------- url

function syncUrl() {
  const params = new URLSearchParams({ tab: state.tab });
  if (state.q) params.set("q", state.q);
  if (state.quick !== "all") params.set("show", state.quick);
  if (state.sort && state.sort !== sorts(state.tab)[0][0]) params.set("sort", state.sort);
  for (const [id, set] of Object.entries(state.filters)) for (const v of set) params.append(`f.${id}`, v);
  const hash = state.open ? `#${state.open.kind}/${state.open.id}` : "";
  history.replaceState(null, "", `?${params}${hash}`);
}

function readUrl() {
  const params = new URLSearchParams(location.search);
  const tab = params.get("tab");
  state.tab = KINDS.includes(tab) ? tab : "pens";
  state.q = params.get("q") || "";
  const quick = params.get("show");
  state.quick = QUICK[state.tab].some(([id]) => id === quick) ? quick : "all";
  state.sort = params.get("sort") || "";
  const known = new Set(filterFields(state.tab).map((x) => x.id));
  for (const [key, value] of params)
    if (key.startsWith("f.") && known.has(key.slice(2))) (state.filters[key.slice(2)] ??= new Set()).add(value);
}

// -------------------------------------------------------------------- start

function wire() {
  const input = $(".search input");
  input.addEventListener("input", () => {
    state.q = input.value.trim();
    render();
  });
  $(".sort").addEventListener("change", (event) => {
    state.sort = event.target.value;
    render();
  });
  $(".filter-toggle").addEventListener("click", (event) => {
    const panel = $(".filters");
    panel.hidden = !panel.hidden;
    event.currentTarget.setAttribute("aria-expanded", String(!panel.hidden));
  });
  $(".tabs").addEventListener("click", (event) => {
    const a = event.target.closest("a");
    if (!a || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    Object.assign(state, { tab: a.dataset.tab, q: "", quick: "all", sort: "", filters: {} });
    render();
  });
  const sheet = $(".sheet");
  sheet.addEventListener("click", (event) => {
    if (event.target === sheet) sheet.close();
  });
  sheet.addEventListener("close", () => {
    const id = state.open?.id;
    state.open = null;
    syncUrl();
    if (id) $(`.card-hit[data-id="${id}"]`)?.focus();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "/" && !event.target.closest("input, textarea, select, dialog")) {
      event.preventDefault();
      input.focus();
    }
  });
}

async function start() {
  try {
    await load();
  } catch (error) {
    $(".empty").hidden = false;
    $(".empty").textContent = `Could not load the catalog (${error.message}).`;
    return;
  }
  const [kind, id] = decodeURIComponent(location.hash.slice(1)).split("/");
  readUrl();
  wire();
  if (["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
    const probe = await fetch("/api/pens/status").catch(() => null);
    if (probe?.ok) await import("./admin.js");
  }
  render();
  if (KINDS.includes(kind)) openSheet(kind, id);
}

start();
