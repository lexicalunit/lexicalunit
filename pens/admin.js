/*
 * Editing for the pen catalog. pens.js loads this only on localhost, and only
 * if tools/studio.py answers, so it never runs on the deployed site.
 */
import {
  $, h, store, state, hooks, load, render, openSheet, byId, field, label, photoUrl,
  optionsFor, isBlank, hueFromColor, currentInking, nibsOf, usedUp,
} from "./pens.js";

const one = (kind) => store.schema[kind].one;
const clone = (value) => structuredClone(value);

async function api(method, path, body) {
  const raw = body instanceof Blob;
  const response = await fetch(`/api/pens/${path}`, {
    method,
    headers: body && !raw ? { "Content-Type": "application/json" } : {},
    body: raw ? body : body && JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `${method} ${path} failed`);
  return payload;
}

async function save(kind, record) {
  const path = record.id ? `${kind}/${record.id}` : kind;
  const name = [label(kind, record), record.finish].filter(Boolean).join(" ");
  const { record: saved } = await api(record.id ? "PUT" : "POST", path, { record, name });
  await refresh();
  return saved;
}

async function refresh() {
  await load();
  render();
  if (state.open && byId(state.open.kind, state.open.id)) openSheet(state.open.kind, state.open.id);
  updateBar();
}

const today = () => {
  const now = new Date();
  return new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};

const button = (text, onclick, cls = "") => h("button", { type: "button", class: `button ${cls}`, onclick }, text);

// ------------------------------------------------------------------ dialogs

/**
 * A modal form. onSave returns the value the promise resolves with, or throws
 * to keep the form open with the message shown. Cancelling resolves undefined.
 */
function formDialog({ title, body, saveText = "Save", onSave, onCancel, onDelete, isDirty = () => false }) {
  return new Promise((resolve) => {
    const message = h("p", { class: "form-error", role: "alert" });
    const submit = h("button", { type: "submit", class: "button primary" }, saveText);
    let result;
    const run = async (work) => {
      submit.disabled = true;
      message.textContent = "";
      try {
        result = await work();
        dialog.close();
      } catch (error) {
        message.textContent = error.message;
      } finally {
        submit.disabled = false;
      }
    };
    const cancel = () => {
      if (isDirty() && !confirm("Discard your changes?")) return;
      onCancel?.();
      dialog.close();
    };
    const form = h("form", {
        class: "form",
        onsubmit: (event) => {
          event.preventDefault();
          run(onSave);
        },
      },
      h("h2", {}, title),
      h("div", { class: "form-body" }, body),
      h("div", { class: "form-foot" }, message,
        onDelete && button("Delete", () => run(onDelete), "danger"),
        h("span", { class: "spacer" }), button("Cancel", cancel), submit),
    );
    const dialog = h("dialog", { class: "form-dialog" }, form);
    dialog.addEventListener("cancel", (event) => {
      // Closing the file picker also fires a cancel event, which bubbles here.
      if (event.target !== dialog) return;
      event.preventDefault();
      cancel();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(result);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

// ------------------------------------------------------------------- inputs

let serial = 0;

function wrap(f, control, group = false) {
  const text = [f.label, f.required && h("span", { class: "dim" }, " (required)")];
  return group
    ? h("fieldset", { class: `field type-${f.type}` }, h("legend", {}, text), control)
    : h("label", { class: `field type-${f.type}` }, h("span", {}, text), control);
}

/** Inputs write straight into `draft`, and blank values remove the key. */
function input(kind, f, draft) {
  const set = (value) => {
    if (isBlank(value)) delete draft[f.key];
    else draft[f.key] = value;
  };
  const value = draft[f.key];

  if (f.type === "longtext") {
    return wrap(f, h("textarea", { rows: 4, value: value ?? "", oninput: (e) => set(e.target.value.trim()) }));
  }
  if (f.type === "date") {
    return wrap(f, h("input", { type: "date", value: value ?? "", oninput: (e) => set(e.target.value) }));
  }
  if (f.type === "scale") {
    // Dots rather than a slider, so "not rated" is a state of its own.
    const dots = Array.from({ length: f.steps }, (_, i) =>
      h("button", {
        type: "button",
        "aria-label": `${i + 1} of ${f.steps}`,
        onclick: () => {
          set(draft[f.key] === i + 1 ? null : i + 1);
          paint();
        },
      }));
    const paint = () => dots.forEach((d, i) => d.setAttribute("aria-pressed", String(draft[f.key] === i + 1)));
    paint();
    return wrap(f, h("div", { class: "scale-input" }, h("span", {}, f.low), dots, h("span", {}, f.high)), true);
  }
  if (f.type === "flags") {
    const boxes = optionsFor(kind, f).map((option) =>
      h("label", { class: "check" },
        h("input", {
          type: "checkbox",
          checked: (value || []).includes(option),
          onchange: (e) => {
            const rest = (draft[f.key] || []).filter((v) => v !== option);
            set(e.target.checked ? [...rest, option] : rest);
          },
        }), option));
    return wrap(f, h("div", { class: "checks" }, boxes), true);
  }
  // Text, and choices: a suggestion list that accepts anything typed.
  const id = `options-${++serial}`;
  const choices = f.type === "choice" && optionsFor(kind, f);
  return wrap(f, h("span", {},
    h("input", {
      type: "text", value: value ?? "", autocomplete: "off",
      placeholder: f.hint || (choices ? "Pick or type" : ""),
      list: choices ? id : null, oninput: (e) => set(e.target.value.trim()),
    }),
    choices && h("datalist", { id }, choices.map((option) => h("option", { value: option }))),
  ));
}

// ------------------------------------------------------------------- photos

function photoEditor(kind, draft, uploads, onChange) {
  const strip = h("div", { class: "photo-strip" });
  const note = h("p", { class: "dim" });
  const photos = () => (draft.photos ??= []);

  const paint = () => {
    strip.replaceChildren(...photos().map((photo, i) => {
      const move = (delta) => {
        const [moved] = photos().splice(i, 1);
        photos().splice(i + delta, 0, moved);
        paint();
        onChange?.();
      };
      return h("figure", {},
        h("img", { src: photoUrl(photo), alt: "" }),
        i === 0 && h("span", { class: "badge" }, "cover"),
        h("input", {
          type: "text", placeholder: "Caption", "aria-label": `Caption for photo ${i + 1}`, value: photo.caption || "",
          oninput: (e) => {
            photo.caption = e.target.value.trim();
            if (!photo.caption) delete photo.caption;
          },
        }),
        h("div", { class: "photo-tools" },
          h("button", { type: "button", "aria-label": "Move earlier", disabled: i === 0, onclick: () => move(-1) }, "‹"),
          h("button", { type: "button", "aria-label": "Move later", disabled: i === photos().length - 1, onclick: () => move(1) }, "›"),
          h("button", {
            type: "button", "aria-label": "Remove photo",
            onclick: () => {
              photos().splice(i, 1);
              paint();
              onChange?.();
            },
          }, "×")));
    }));
  };

  const add = async (files) => {
    const errors = [];
    uploads.pending += 1;
    try {
      for (const [i, file] of files.entries()) {
        note.textContent = `Adding photo ${i + 1} of ${files.length}…`;
        try {
          const name = encodeURIComponent(label(kind, draft));
          const { file: stored } = await api("POST", `photos?name=${name}`, file);
          uploads.added.push(stored);
          // The form may have been cancelled while this was in flight.
          if (uploads.cancelled) discard(uploads);
          photos().push({ file: stored });
          paint();
          onChange?.();
        } catch (error) {
          errors.push(`${file.name || "Pasted image"}: ${error.message}`);
        }
      }
    } finally {
      uploads.pending -= 1;
      note.textContent = errors.join(" ");
    }
  };

  const picker = h("input", {
    type: "file", accept: "image/*,.heic,.heif", multiple: true,
    onchange: (e) => {
      add([...e.target.files]);
      e.target.value = "";
    },
  });
  const zone = h("label", {
      class: "drop",
      ondragover: (e) => {
        e.preventDefault();
        zone.classList.add("over");
      },
      ondragleave: () => zone.classList.remove("over"),
      ondrop: (e) => {
        e.preventDefault();
        zone.classList.remove("over");
        add([...e.dataTransfer.files]);
      },
    }, picker, "Drop photos here, paste, or click to choose");
  paint();
  const node = h("fieldset", { class: "field wide" }, h("legend", {}, "Photos"), strip, zone, note);
  node.paste = (event) => {
    const files = [...event.clipboardData.files];
    if (!files.length) return;
    event.preventDefault();
    add(files);
  };
  return node;
}

function discard(uploads) {
  uploads.cancelled = true;
  for (const file of uploads.added.splice(0)) api("DELETE", `photos/${file}`).catch(() => {});
}

// ---------------------------------------------------------------- ink color

const toHex = (rgb) => `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;

async function pixels(photo, size) {
  const img = new Image();
  img.src = photoUrl(photo);
  await img.decode();
  const scale = Math.min(1, size / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = h("canvas", { width: Math.round(img.naturalWidth * scale), height: Math.round(img.naturalHeight * scale) });
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(img, 0, 0, canvas.width, canvas.height);
  return { canvas, context };
}

/** Guess the ink: the average of the pixels least like the paper around them. */
async function suggestColor(photo) {
  const { canvas, context } = await pixels(photo, 120);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  const all = [];
  for (let i = 0; i < data.length; i += 4) all.push([data[i], data[i + 1], data[i + 2]]);
  const light = (p) => p[0] * 0.3 + p[1] * 0.59 + p[2] * 0.11;
  const mean = (list) => [0, 1, 2].map((c) => list.reduce((sum, p) => sum + p[c], 0) / list.length);
  all.sort((a, b) => light(b) - light(a));
  const paper = mean(all.slice(0, Math.ceil(all.length * 0.1)));
  const distance = (p) => Math.hypot(...p.map((c, i) => c - paper[i]));
  all.sort((a, b) => distance(b) - distance(a));
  return toHex(mean(all.slice(0, Math.ceil(all.length * 0.15))));
}

function colorEditor(draft) {
  const f = field("inks", "color");
  const hueField = field("inks", "hue");
  const swatch = h("input", { type: "color", "aria-label": "Ink color" });
  const status = h("span", { class: "dim" });
  const hue = h("select", {
    onchange: () => {
      if (hue.value) draft.hue = hue.value;
      else delete draft.hue;
    },
  });
  const pick = h("div", { class: "color-pick" });

  const paint = () => {
    swatch.value = draft.color || "#808080";
    status.textContent = draft.color || "Not set";
    clear.hidden = !draft.color;
    const auto = hueFromColor(draft.color);
    hue.replaceChildren(
      h("option", { value: "" }, auto ? `Automatic (${auto})` : "Automatic"),
      ...hueField.options.map((option) => h("option", { value: option }, option)));
    hue.value = draft.hue || "";
  };
  const set = (color) => {
    if (color) draft.color = color;
    else delete draft.color;
    paint();
  };
  const clear = h("button", { type: "button", class: "text-button", onclick: () => set(null) }, "Clear");
  swatch.addEventListener("input", () => set(swatch.value));

  let shownFile;
  const photosChanged = async () => {
    const photo = draft.photos?.[0];
    if (photo?.file === shownFile) return;
    shownFile = photo?.file;
    pick.replaceChildren();
    if (!photo) return;
    const { canvas, context } = await pixels(photo, 700);
    if (photo.file !== shownFile) return;
    canvas.addEventListener("click", (event) => {
      const box = canvas.getBoundingClientRect();
      const x = Math.floor(((event.clientX - box.left) / box.width) * canvas.width);
      const y = Math.floor(((event.clientY - box.top) / box.height) * canvas.height);
      // Average a small patch so paper grain does not decide the color.
      const { data } = context.getImageData(Math.max(0, x - 3), Math.max(0, y - 3), 7, 7);
      const sum = [0, 0, 0];
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (!data[i + 3]) continue; // outside the photo
        sum.forEach((_, c) => (sum[c] += data[i + c]));
        count += 1;
      }
      set(toHex(sum.map((c) => c / count)));
    });
    pick.replaceChildren(h("p", { class: "dim" }, "Click the swatch to pick its color:"), canvas);
    if (!draft.color) {
      const color = await suggestColor(photo);
      if (!draft.color && photo.file === shownFile) set(color);
    }
  };

  paint();
  photosChanged();
  const node = h("fieldset", { class: "field wide" }, h("legend", {}, f.label),
    h("div", { class: "color-row" }, swatch, status, clear, h("label", {}, `${hueField.label} `, hue)), pick);
  return { node, photosChanged };
}

// ------------------------------------------------------------- nibs of a pen

function nibEditor(draft) {
  draft.nibs ??= [];
  const list = h("div", { class: "nib-list" });
  const group = `installed-${++serial}`;
  const attach = (id) => {
    if (!draft.nibs.includes(id)) draft.nibs.push(id);
    draft.nib ||= id;
    paint();
  };
  const paint = () => {
    const spare = store.nibs.filter((nib) => !draft.nibs.includes(nib.id));
    const rows = nibsOf(draft).map((nib) =>
      h("div", { class: "nib-row" },
        h("label", { class: "check" },
          h("input", { type: "radio", name: group, checked: draft.nib === nib.id, onchange: () => (draft.nib = nib.id) }),
          label("nibs", nib)),
        h("button", {
          type: "button", class: "text-button",
          onclick: async () => {
            await editRecord("nibs", nib);
            // It may have been deleted from its own form.
            draft.nibs = draft.nibs.filter((id) => byId("nibs", id));
            if (!byId("nibs", draft.nib)) draft.nib = null;
            for (const entry of draft.inkings || []) if (!byId("nibs", entry.nib)) entry.nib = null;
            paint();
          },
        }, "Edit"),
        h("button", {
          type: "button", class: "text-button",
          onclick: () => {
            draft.nibs = draft.nibs.filter((id) => id !== nib.id);
            if (draft.nib === nib.id) draft.nib = null;
            paint();
          },
        }, "Remove")));
    list.replaceChildren(
      ...rows,
      rows.length > 1 ? h("p", { class: "dim" }, "The selected nib is the one installed.") : "",
      h("div", { class: "nib-row" },
        button("New nib", async () => {
          const nib = await editRecord("nibs");
          if (nib) attach(nib.id);
        }),
        spare.length > 0 && h("select", { "aria-label": "Add an existing nib", onchange: (e) => attach(e.target.value) },
          h("option", { value: "" }, "Add an existing nib…"),
          spare.map((nib) => {
            const home = store.pens.find((pen) => pen.nib === nib.id);
            return h("option", { value: nib.id }, home ? `${label("nibs", nib)} (in ${label("pens", home)})` : label("nibs", nib));
          }))));
  };
  paint();
  return h("fieldset", { class: "field wide" }, h("legend", {}, "Nibs"), list);
}

// ------------------------------------------------------------- record editor

/** Resolves with the saved record, or undefined if cancelled or deleted. */
async function editRecord(kind, record) {
  const draft = clone(record || {});
  const uploads = { added: [], pending: 0, cancelled: false };
  const color = kind === "inks" && colorEditor(draft);
  const photos = photoEditor(kind, draft, uploads, color ? color.photosChanged : null);
  const plain = store.schema[kind].fields.filter((f) => !["color", "hue", "longtext"].includes(f.type));
  const long = store.schema[kind].fields.filter((f) => f.type === "longtext");
  const body = h("div", { class: "fields" },
    plain.map((f) => input(kind, f, draft)),
    kind === "pens" && nibEditor(draft),
    photos,
    color && color.node,
    long.map((f) => input(kind, f, draft)),
  );
  body.addEventListener("paste", photos.paste);
  const before = JSON.stringify(draft);

  return formDialog({
    title: record ? `Edit ${label(kind, record)}` : `Add ${one(kind) === "ink" ? "an" : "a"} ${one(kind)}`,
    body,
    isDirty: () => uploads.pending > 0 || JSON.stringify(draft) !== before,
    onCancel: () => discard(uploads),
    onSave: async () => {
      const missing = store.schema[kind].fields.filter((f) => f.required && isBlank(draft[f.key]));
      if (missing.length) throw new Error(`Fill in: ${missing.map((f) => f.label).join(", ")}`);
      if (uploads.pending) throw new Error("Photos are still being added.");
      const saved = await save(kind, draft);
      // Photos added and then removed before saving belong to nothing.
      const kept = new Set((saved.photos || []).map((photo) => photo.file));
      uploads.added = uploads.added.filter((file) => !kept.has(file));
      discard(uploads);
      return saved;
    },
    onDelete: record && (async () => {
      if (!confirm(`Delete ${label(kind, record)}? Its photos go to the Trash.`)) throw new Error("");
      await api("DELETE", `${kind}/${record.id}`);
      discard(uploads);
      if (state.open?.id === record.id && state.open.kind === kind) $(".sheet").close();
      await refresh();
    }),
  });
}

// ----------------------------------------------------------------- inking up

/** Fill a pen, or correct an earlier entry of its history. */
function inkDialog(pen, entry) {
  const current = currentInking(pen);
  const inks = [...store.inks].sort((a, b) => label("inks", a).localeCompare(label("inks", b)));
  const draft = entry ? clone(entry) : { ink: "", nib: pen.nib || null, filled: today(), emptied: null };
  const inkSelect = h("select", { onchange: (e) => (draft.ink = e.target.value) });
  const paintInks = () => {
    inkSelect.replaceChildren(h("option", { value: "" }, "Choose an ink"), ...inks.map((ink) =>
      h("option", { value: ink.id }, `${label("inks", ink)}${usedUp(ink) ? " (used up)" : ""}`)));
    inkSelect.value = draft.ink;
  };
  paintInks();
  const nibSelect = h("select", { onchange: (e) => (draft.nib = e.target.value || null) },
    h("option", { value: "" }, "Not recorded"), nibsOf(pen).map((nib) => h("option", { value: nib.id }, label("nibs", nib))));
  nibSelect.value = draft.nib || "";
  const row = (text, control) => h("label", { class: "field" }, h("span", {}, text), control);

  return formDialog({
    title: entry ? "Edit inking" : `Ink up ${label("pens", pen)}`,
    body: h("div", { class: "fields" },
      h("div", { class: "field wide" }, row("Ink", inkSelect), !entry && button("New ink", async () => {
        const ink = await editRecord("inks");
        if (!ink) return;
        inks.push(ink);
        draft.ink = ink.id;
        paintInks();
      })),
      row("Nib", nibSelect),
      row("Filled", h("input", { type: "date", value: draft.filled, oninput: (e) => (draft.filled = e.target.value) })),
      entry && row("Emptied", h("input", { type: "date", value: draft.emptied || "", oninput: (e) => (draft.emptied = e.target.value || null) })),
      !entry && current && h("p", { class: "dim wide" }, `This ends the ${label("inks", byId("inks", current.ink) || {})} fill on the same date.`),
    ),
    onSave: async () => {
      if (!draft.ink) throw new Error("Choose an ink.");
      const next = clone(byId("pens", pen.id));
      next.inkings ??= [];
      if (entry) {
        const index = next.inkings.findIndex((other) => JSON.stringify(other) === JSON.stringify(entry));
        if (index < 0) throw new Error("That entry has changed. Close this and try again.");
        next.inkings[index] = draft;
      } else {
        const open = currentInking(next);
        if (open) open.emptied = draft.filled;
        next.inkings.push(draft);
        // Filling it with a different nib means that nib is now installed.
        if (draft.nib) next.nib = draft.nib;
      }
      return save("pens", next);
    },
    onDelete: entry && (async () => {
      const next = clone(byId("pens", pen.id));
      next.inkings = next.inkings.filter((other) => JSON.stringify(other) !== JSON.stringify(entry));
      return save("pens", next);
    }),
  });
}

async function emptyPen(pen) {
  const next = clone(pen);
  currentInking(next).emptied = today();
  await save("pens", next);
}

async function toggleUsedUp(ink) {
  const next = clone(ink);
  if (usedUp(ink)) delete next.status;
  else next.status = ["Used up"];
  await save("inks", next);
}

const report = (work) => async () => {
  try {
    await work();
  } catch (error) {
    alert(error.message);
  }
};

// -------------------------------------------------------------------- hooks

hooks.editInking = inkDialog;

hooks.sheetActions = (kind, record) => {
  const inking = kind === "pens" && currentInking(record);
  return [
    kind === "pens" && button(inking ? "Change ink" : "Ink up", () => inkDialog(record), "primary"),
    inking && button("Mark empty", report(() => emptyPen(record))),
    inking && button("Edit fill", () => inkDialog(record, inking)),
    kind === "inks" && button(usedUp(record) ? "Back in stock" : "Mark used up", report(() => toggleUsedUp(record))),
    button("Edit", () => editRecord(kind, record), kind === "pens" ? "" : "primary"),
  ];
};

const addButton = button("", async () => {
  const kind = state.tab;
  const saved = await editRecord(kind);
  if (saved) openSheet(kind, saved.id);
}, "primary add");
$(".toolbar").append(addButton);
hooks.rendered = () => (addButton.textContent = `Add ${one(state.tab)}`);

// --------------------------------------------------------------- commit bar

const barText = h("span", { "aria-live": "polite" });
const commitMessage = h("input", { type: "text", placeholder: "Update pens", "aria-label": "Commit message" });
const commitButton = button("Commit", report(async () => {
  await api("POST", "commit", { message: commitMessage.value });
  commitMessage.value = "";
  await updateBar();
}));
document.body.append(h("div", { class: "commit-bar" }, barText, commitMessage, commitButton));

async function updateBar() {
  try {
    const { changes, branch } = await api("GET", "status");
    barText.textContent = changes.length ? `${changes.length} uncommitted ${changes.length === 1 ? "file" : "files"} on ${branch}` : `Everything is committed on ${branch}`;
    commitMessage.hidden = commitButton.hidden = !changes.length;
  } catch (error) {
    barText.textContent = `The studio is not answering: ${error.message}`;
  }
}
updateBar();
