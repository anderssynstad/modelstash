// Modelstash web UI. Text from the Hub or from disk only ever reaches the page as text nodes.

const $ = (id) => document.getElementById(id);

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (value === true) el.setAttribute(key, "");
    else if (value !== false && value != null) el.setAttribute(key, value);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

// Like replaceChildren, but a part that was switched off with && is left out instead of shown as "false".
function fill(el, ...children) {
  el.replaceChildren(...children.flat().filter((c) => c != null && c !== false));
}

async function api(path, options = {}) {
  if (options.body) {
    options = { ...options, body: JSON.stringify(options.body), headers: { "Content-Type": "application/json" } };
  }
  const response = await fetch(path, options);
  if (response.status === 204) return null;
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = data && data.detail;
    const text = Array.isArray(detail) ? detail.map((d) => d.msg).join("; ") : detail;
    throw Object.assign(new Error(text || `Request failed (${response.status})`), { status: response.status });
  }
  // A login page from the reverse proxy arrives as HTML with status 200.
  if (data === null) throw new Error("Unexpected response. Reload the page.");
  return data;
}

const UNITS = ["B", "kB", "MB", "GB", "TB"];
function fmtSize(n) {
  let i = 0;
  while (n >= 1000 && i < UNITS.length - 1) {
    n /= 1000;
    i++;
  }
  return `${i ? n.toFixed(1) : Math.round(n)} ${UNITS[i]}`;
}

const compact = new Intl.NumberFormat("en", { notation: "compact" });

function fmtDate(date) {
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function fmtAgo(time) {
  const minutes = Math.floor((Date.now() / 1000 - time) / 60);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  return minutes < 2880 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1440)} days ago`;
}

function fmtLeft(seconds) {
  if (seconds < 90) return `${Math.ceil(seconds)} s left`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min left`;
  return `${(seconds / 3600).toFixed(1)} h left`;
}

function countFiles(n) {
  return `${n} ${n === 1 ? "file" : "files"}`;
}

function sum(items, key) {
  return items.reduce((total, item) => total + item[key], 0);
}

// One dialog for every "are you sure": resolves true when the confirm button is used.
function confirmDialog({ title, body, yes, no, danger = false }) {
  const dialog = $("confirm");
  $("confirm-title").textContent = title;
  $("confirm-body").replaceChildren(...[body].flat().filter((c) => c != null && c !== false));
  $("confirm-yes").textContent = yes;
  $("confirm-yes").className = danger ? "danger" : "primary";
  $("confirm-no").textContent = no;
  dialog.returnValue = "";
  dialog.showModal();
  (danger ? $("confirm-no") : $("confirm-yes")).focus();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "yes"), { once: true });
  });
}

// Icons are drawn here so that nothing is loaded from elsewhere.
const ICONS = {
  trash: ["M4 7h16", "M9 7V4h6v3", "M6 7l1 13h10l1-13", "M10 11v5", "M14 11v5"],
  copy: ["M9 9h11v11H9z", "M15 9V4H4v11h5"],
  info: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M12 11v5.5", "M12 7.5v.01"],
  check: ["M5 12.5l4.5 4.5L19 7.5"],
  pause: ["M8 5v14", "M16 5v14"],
  play: ["M7 5l12 7-12 7z"],
  cancel: ["M6 6l12 12", "M18 6L6 18"],
  retry: ["M20 12a8 8 0 1 1-2.6-5.9", "M20 4v5h-5"],
  up: ["M12 19V5", "M6 11l6-6 6 6"],
  down: ["M12 5v14", "M6 13l6 6 6-6"],
  log: ["M5 7h14", "M5 12h14", "M5 17h9"],
};

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ICONS[name]) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

// An icon alone says nothing to a screen reader or on hover, so every icon button carries its name.
function iconButton(name, label, onclick, extra = "") {
  return h("button", { type: "button", class: `icon-button ${extra}`.trim(), "aria-label": label, title: label, onclick }, icon(name));
}

function textButton(name, label, onclick) {
  return h("button", { type: "button", class: "text-button", onclick }, icon(name), label);
}

function copyButton(text) {
  const button = iconButton("copy", "Copy path", async () => {
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(text);
      else {
        // Browsers only offer the clipboard on HTTPS; over plain HTTP the old way still works.
        const area = h("textarea", { class: "visually-hidden" });
        area.value = text;
        document.body.append(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      button.replaceChildren(icon("check"));
      setTimeout(() => button.replaceChildren(icon("copy")), 1500);
    } catch {
      button.title = "Copying failed. Select the path by hand.";
    }
  });
  return button;
}

// ---------- Markdown ----------
// A small renderer for model cards. Everything becomes text nodes inside a fixed set of elements:
// HTML in the source is dropped, images are not loaded, and only http(s) links become links.

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };

function plainText(text) {
  return text
    .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name) => ENTITIES[name]);
}

function markdownLink(url, content, base) {
  let href = null;
  if (/^https?:\/\//i.test(url)) href = url;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith("#")) href = base + url.replace(/^\.?\//, "");
  return href ? h("a", { href, target: "_blank", rel: "noopener noreferrer" }, content) : h("span", {}, content);
}

// Links, images, emphasis and bare addresses in text that holds no code.
function spans(text, base) {
  const pattern =
    /!\[([^\]]*)\]\(([^)\s]+)[^)]*\)|\[([^\]]+)\]\(([^)\s]+)[^)]*\)|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~|\*([^*\s][^*]*?)\*|\b_([^_\s][^_]*?)_\b|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?])/g;
  const nodes = [];
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[2] !== undefined) nodes.push(markdownLink(m[2], `image: ${m[1] || m[2].split("/").pop()}`, base)); // images are named, not loaded
    else if (m[4] !== undefined) nodes.push(markdownLink(m[4], spans(m[3], base), base));
    else if (m[5] !== undefined || m[6] !== undefined) nodes.push(h("strong", {}, spans(m[5] ?? m[6], base)));
    else if (m[7] !== undefined) nodes.push(h("s", {}, spans(m[7], base)));
    else if (m[8] !== undefined || m[9] !== undefined) nodes.push(h("em", {}, spans(m[8] ?? m[9], base)));
    else nodes.push(markdownLink(m[10], m[10], base));
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function inline(text, base) {
  const nodes = [];
  let last = 0;
  // Code spans come first, so that nothing inside them is read as markup or as HTML.
  for (const m of text.matchAll(/(`+)([\s\S]*?)\1/g)) {
    nodes.push(...spans(plainText(text.slice(last, m.index)), base), h("code", {}, m[2].trim()));
    last = m.index + m[0].length;
  }
  nodes.push(...spans(plainText(text.slice(last)), base));
  return nodes;
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function blocks(lines, base) {
  const out = [];
  const paragraph = [];
  const flush = () => {
    const nodes = inline(paragraph.join("\n"), base);
    if (nodes.some((node) => typeof node !== "string" || node.trim())) out.push(h("p", {}, nodes));
    paragraph.length = 0;
  };
  const cells = (row) => row.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*(```+|~~~+)/);
    const heading = line.match(/^(#{1,6})\s+(.*?)\s*#*$/);
    const item = line.match(LIST_ITEM);
    if (fence) {
      flush();
      const body = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence[1]); i++) body.push(lines[i]);
      i++;
      out.push(h("pre", { class: "template" }, body.join("\n")));
    } else if (heading) {
      flush();
      out.push(h(`h${Math.min(heading[1].length + 1, 6)}`, {}, inline(heading[2], base)));
      i++;
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push(h("hr"));
      i++;
    } else if (/^\s*>/.test(line)) {
      flush();
      const quote = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*>\s?/, ""));
      const callout = quote[0].match(/^\[!(\w+)\]\s*(.*)$/);
      if (callout) quote[0] = `**${callout[1][0]}${callout[1].slice(1).toLowerCase()}** ${callout[2]}`;
      out.push(h("blockquote", {}, blocks(quote, base)));
    } else if (line.includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])) {
      flush();
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes("|"); i++) rows.push(cells(lines[i]));
      out.push(
        h(
          "div",
          { class: "md-table" },
          h(
            "table",
            { class: "metadata" },
            h("thead", {}, h("tr", {}, head.map((cell) => h("th", {}, inline(cell, base))))),
            h("tbody", {}, rows.map((row) => h("tr", {}, row.map((cell) => h("td", {}, inline(cell, base)))))),
          ),
        ),
      );
    } else if (item) {
      flush();
      const ordered = /\d/.test(item[2]);
      const indent = item[1].length;
      const items = [];
      while (i < lines.length) {
        const next = lines[i].match(LIST_ITEM);
        const depth = lines[i].match(/^\s*/)[0].length;
        if (next && depth <= indent + 1 && /\d/.test(next[2]) === ordered) items.push([next[3]]);
        else if (lines[i].trim() && depth > indent) items[items.length - 1].push(lines[i].slice(Math.min(indent + 2, depth)));
        else if (!lines[i].trim() && i + 1 < lines.length && lines[i + 1].trim() && lines[i + 1].match(/^\s*/)[0].length > indent) items[items.length - 1].push("");
        else break;
        i++;
      }
      out.push(h(ordered ? "ol" : "ul", {}, items.map((content) => h("li", {}, blocks(content, base)))));
    } else if (!line.trim()) {
      flush();
      i++;
    } else {
      paragraph.push(line);
      i++;
    }
  }
  flush();
  return out;
}

function renderMarkdown(source, base) {
  const text = source
    .replace(/\r\n?/g, "\n")
    .replace(/^---\n[\s\S]*?\n---\n/, "") // the settings block at the top of a model card
    .replace(/<!--[\s\S]*?-->/g, "");
  return blocks(text.split("\n"), base);
}

// ---------- Views, theme, storage status ----------

const VIEWS = ["explore", "download", "browse", "help"];
let currentView = null;
let sources = [];

function sourceById(id) {
  return sources.find((s) => s.id === id) || { id: "huggingface", name: "Hugging Face" };
}

function sourceLabel(source) {
  return source.name;
}

const searchSource = () => sourceById($("search-source").value);
const downloadSource = () => sourceById($("download-source").value);

// #explore and #browse are lists; with /<source>/<org>/<repo> added they are one model's page.
function route() {
  const parts = location.hash.slice(1).split("/");
  const view = VIEWS.includes(parts[0]) ? parts[0] : "explore";
  for (const name of VIEWS) $(`view-${name}`).hidden = name !== view;
  const arrived = view !== currentView;
  if (arrived) {
    currentView = view;
    window.scrollTo(0, 0);
  }
  for (const link of document.querySelectorAll("[data-view]")) {
    if (link.dataset.view === view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (view === "explore") {
    if (parts.length === 4) showModel(parts[1], `${parts[2]}/${parts[3]}`);
    else {
      showModel(null);
      if (!searched) runSearch();
    }
  }
  if (view === "download") pollJobs();
  if (view === "browse") {
    // Coming back from another tab, the model is read again: a download may have changed it.
    if (parts.length === 4) showStored(parts[1], `${parts[2]}/${parts[3]}`, arrived && $("browse-model").dataset.key === parts.slice(1).join("/"));
    else {
      showStored(null);
      loadModels();
    }
  }
}

$("theme-toggle").addEventListener("click", () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem("theme", root.dataset.theme);
});

let freeBytes = null;

function renderSources() {
  for (const id of ["search-source", "download-source"]) {
    $(id).replaceChildren(...sources.map((source) => h("option", { value: source.id }, sourceLabel(source))));
  }
}

async function refreshStatus() {
  let status;
  try {
    status = await api("/api/status");
  } catch (e) {
    status = { storage: { ok: false, error: e.message } };
  }
  const { storage } = status;
  $("banner").hidden = storage.ok;
  $("banner").textContent = storage.ok
    ? ""
    : `Model storage is unavailable (${storage.error}). Downloading and deleting are off until it is back.`;
  $("disk").hidden = !storage.ok;
  freeBytes = storage.ok ? storage.free : null;
  if (storage.ok) {
    $("disk-text").textContent = `${fmtSize(storage.total - storage.free)} of ${fmtSize(storage.total)} used`;
    $("disk-fill").style.width = `${(100 * (storage.total - storage.free)) / storage.total}%`;
  }
  if (status.sources && !sources.length) {
    sources = status.sources;
    renderSources();
    setResultsTitle();
  }
  if (page) renderSelection();
  if (stored) syncStored();
  showUpdates(status.updates || {});
}

// ---------- Explore: the result list ----------

// A pasted link or a bare "org/name" goes straight to that model's page.
const MODEL_LINK = /^(?:https?:\/\/)?(?:www\.)?(?:huggingface\.co|hf\.co)\/(?!datasets\/|spaces\/)([\w.-]+\/[\w.-]+)/;
const MODEL_ID = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;

let searched = false;
let lastQuery = "";
let listScroll = 0;
let results = [];
let resultSource = "";
// The column the shown rows are ordered by; null keeps the order the Hub returned.
let resultKey = null;
let resultDown = true;
// The columns that show what the Hub sorted by, largest or newest first.
const HUB_COLUMN = { downloads: "downloads", likes: "likes", last_modified: "modified" };

const OLD_FORMAT_HINT = "An older PyTorch format. Loading it can run code contained in the file.";
const QUANT_HINT = "A quantisation: the model stored with fewer bits per weight. The Help page explains the name.";
const TAG_HINTS = {
  // A label can be text the user typed; without a prototype, "constructor" finds no hint.
  __proto__: null,
  GGUF: "Holds GGUF files, the format of llama.cpp. You usually need just one quantisation.",
  Gated: "The publisher asks you to accept terms first. Needs an HF_TOKEN with access.",
  "In storage": "Already in storage, so it cannot be ticked again.",
  "Partly in storage": "Some of these files are already in storage. Ticking fetches the rest.",
  "vision projector": "The mmproj file. llama.cpp needs it beside the main GGUF file for image input.",
  drafter: "A small extra model (DFlash or MTP) that guesses tokens ahead for the main model to check. Optional: it speeds up generation where the software supports it.",
  safetensors: "The original weights as plain data, for Transformers, vLLM and similar software.",
  bin: OLD_FORMAT_HINT,
  pt: OLD_FORMAT_HINT,
  pth: OLD_FORMAT_HINT,
};

function tag(label) {
  return h("span", { class: "tag", title: TAG_HINTS[label] || (QUANT_FOLDER.test(label) ? QUANT_HINT : null) }, label);
}

function tagItems(m) {
  return h("span", { class: "meta-tags" }, m.gguf && tag("GGUF"), m.gated && tag("Gated"));
}

function setResultsTitle() {
  const source = searchSource().name;
  const sort = $("search-sort").selectedOptions[0].textContent;
  $("results-title").textContent = lastQuery
    ? `Models matching "${lastQuery}" on ${source}`
    : `${sort} models on ${source}`;
}

function resultOrder(a, b) {
  if (resultKey === "id" || resultKey === "pipeline") return (a[resultKey] || "").localeCompare(b[resultKey] || "");
  if (resultKey === "modified") return new Date(a.modified) - new Date(b.modified);
  return (a[resultKey] ?? 0) - (b[resultKey] ?? 0);
}

function renderResults() {
  for (const button of document.querySelectorAll("[data-result-sort]")) {
    const th = button.closest("th");
    if (button.dataset.resultSort === resultKey) th.setAttribute("aria-sort", resultDown ? "descending" : "ascending");
    else th.removeAttribute("aria-sort");
  }
  const direction = resultDown ? -1 : 1;
  const shown = resultKey ? [...results].sort((a, b) => direction * resultOrder(a, b)) : results;
  $("results").replaceChildren(
    ...shown.map((m) => {
      const href = `#explore/${resultSource}/${m.id}`;
      return h(
        "tr",
        {
          class: "model-row",
          // The whole row opens the model; the link inside is there for the keyboard and new tabs.
          onclick: (event) => {
            if (!event.target.closest("a")) location.hash = href;
          },
        },
        h("td", {}, h("a", { class: "mono result-id", href }, m.id)),
        h("td", {}, tagItems(m)),
        h("td", { class: "col-task" }, m.pipeline || ""),
        h("td", { class: "num" }, m.downloads != null ? compact.format(m.downloads) : ""),
        h("td", { class: "num" }, m.likes != null ? compact.format(m.likes) : ""),
        h("td", { class: "col-date" }, m.modified ? fmtDate(new Date(m.modified)) : ""),
      );
    }),
  );
}

async function runSearch() {
  searched = true;
  lastQuery = $("search-q").value.trim();
  setResultsTitle();
  const source = searchSource().id;
  const sort = $("search-sort").value;
  results = [];
  resultSource = source;
  resultKey = HUB_COLUMN[sort] || null;
  resultDown = true;
  const list = $("results");
  const note = (text, error) => h("tr", {}, h("td", { colspan: "6", class: error ? "note error" : "note" }, text));
  list.replaceChildren(note("Searching…"));
  try {
    const models = await api(`/api/explore/search?${new URLSearchParams({ source, q: lastQuery, sort })}`);
    if (!models.length) {
      list.replaceChildren(note("No models found. Try fewer or different words."));
      return;
    }
    results = models;
    renderResults();
  } catch (e) {
    list.replaceChildren(note(e.message, true));
  }
}

// The headers reorder the rows already shown; the menu beside the search box asks the Hub for another list.
for (const button of document.querySelectorAll("[data-result-sort]")) {
  button.addEventListener("click", () => {
    if (!results.length) return;
    if (resultKey === button.dataset.resultSort) resultDown = !resultDown;
    else {
      resultKey = button.dataset.resultSort;
      resultDown = resultKey !== "id" && resultKey !== "pipeline"; // biggest and newest first
    }
    renderResults();
  });
}

$("search-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = $("search-q").value.trim();
  const link = text.match(MODEL_LINK);
  const id = link ? link[1] : MODEL_ID.test(text) ? text : null;
  if (id) {
    location.hash = `#explore/${searchSource().id}/${id}`;
    return;
  }
  runSearch();
  if (location.hash.split("/").length > 1) location.hash = "#explore";
});
$("search-sort").addEventListener("change", () => {
  runSearch();
  if (location.hash.split("/").length > 1) location.hash = "#explore";
});

// ---------- Explore: one model's page ----------

// Wildcard characters in a real file name must not act as wildcards.
function globEscape(text) {
  return text.replace(/[[\]*?]/g, "[$&]");
}

// The rule the server applies to "Only files matching": text without wildcards names one file
// if it is a full path, otherwise it matches every path that contains it.
function fileMatcher(text, files) {
  const paths = new Set(files.map((f) => f.path));
  const tests = text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      if (!/[*?[]/.test(p)) return paths.has(p) ? (path) => path === p : (path) => path.includes(p);
      const pattern = p.replace(/[.+^${}()|\\[\]]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
      const re = new RegExp(`^${pattern}$`, "s");
      return (path) => re.test(path);
    });
  return (path) => tests.some((test) => test(path));
}

// A trailing -mtp is part of the name: that file is the quantisation with a draft head built in.
const QUANT_NAME = "(?:UD-)?(?:(?:I|PT?|T)?Q\\d+(?:_[A-Z0-9]+)*|(?:NV|MX)FP\\d+(?:_[A-Z0-9]+)*|BF16|F16|F32)(?:-MTP)?";
const QUANT_FILE = new RegExp(`(?:^|[-._])(${QUANT_NAME})(?:-\\d{5}-of-\\d{5})?\\.gguf$`, "i");
const QUANT_FOLDER = new RegExp(`^${QUANT_NAME}$`, "i");
const SHARD = /-\d{5}-of-\d{5}(?=\.[^.]+$)/;
// Files that go beside a model instead of being one, told by the names their publishers give them:
// a projector says mmproj somewhere, a drafter starts with dflash or mtp.
const PROJECTOR = /(?:^|[-._])mmproj(?:[-._]|$)/i;
const DRAFTER = /^(?:dflash|mtp[-._])/i;
const COMPANIONS = ["vision projector", "drafter"];

function companion(name) {
  return PROJECTOR.test(name) ? "vision projector" : DRAFTER.test(name) ? "drafter" : null;
}

let page = null; // the open model: { source, model, files, quants, tree, selection }

// Quantisations are read from the file names: one row per GGUF file (or per split file, or per
// folder named after a quantisation). Everything else stays in the file list.
function splitQuants(files) {
  const rows = new Map();
  const rest = [];
  for (const file of files) {
    const parts = file.path.split("/");
    const name = parts[parts.length - 1];
    let key = null;
    let label = null;
    if (parts.length === 1 && !companion(name)) {
      const match = name.match(QUANT_FILE);
      if (match) [key, label] = [name.replace(SHARD, ""), match[1]];
    } else if (parts.length === 2 && QUANT_FOLDER.test(parts[0]) && name.endsWith(".gguf") && !companion(name)) {
      [key, label] = [`${parts[0]}/`, parts[0]];
    }
    if (key == null) {
      rest.push(file);
      continue;
    }
    if (!rows.has(key)) rows.set(key, { key, label, files: [], size: 0 });
    rows.get(key).files.push(file);
    rows.get(key).size += file.size;
  }
  const quants = [...rows.values()].sort((a, b) => a.size - b.size);
  // Two different models in one repo can share a quantisation name; then the file name tells them apart.
  const shared = new Set(quants.filter((row) => quants.some((other) => other !== row && other.label === row.label)));
  for (const row of shared) row.label = row.key.replace(/\.gguf$/, "");
  return { quants, rest };
}

function foldShards(node) {
  const groups = new Map();
  for (const item of node.items) {
    if (!SHARD.test(item.name)) continue;
    const name = item.name.replace(SHARD, "-*");
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(item);
  }
  for (const folder of node.folders.values()) foldShards(folder);
  // The parts of a split file are shown as one line that opens, like a folder.
  for (const [name, items] of groups) {
    if (items.length < 2) continue;
    node.items = node.items.filter((item) => !items.includes(item));
    node.folders.set(name, { name, folders: new Map(), items, files: items.map((item) => item.file) });
  }
}

function buildTree(files) {
  const root = { name: "", folders: new Map(), items: [], files: [] };
  for (const file of files) {
    const parts = file.path.split("/");
    let node = root;
    node.files.push(file);
    for (const part of parts.slice(0, -1)) {
      if (!node.folders.has(part)) node.folders.set(part, { name: `${part}/`, folders: new Map(), items: [], files: [] });
      node = node.folders.get(part);
      node.files.push(file);
    }
    node.items.push({ file, name: parts[parts.length - 1] });
  }
  foldShards(root);
  return root;
}

// A tick box stands for one file or for many (a quantisation, a folder, the whole model).
function tick(files, label) {
  const input = h("input", { type: "checkbox", class: "tick", "aria-label": label });
  input.covers = files; // not "files": that name is taken on input elements and rejects a plain list
  return input;
}

function setTick(input, on) {
  for (const file of input.covers) {
    if (file.stored) continue;
    if (on) page.selection.add(file.path);
    else page.selection.delete(file.path);
  }
  pickMessage(null);
  syncTicks();
}

function syncTicks() {
  for (const input of $("explore-model").querySelectorAll("input.tick")) {
    const open = input.covers.filter((f) => !f.stored);
    const on = open.filter((f) => page.selection.has(f.path)).length;
    input.disabled = open.length === 0;
    input.checked = on > 0 && on === open.length;
    input.indeterminate = on > 0 && on < open.length;
    const row = input.closest(".row");
    if (row) row.classList.toggle("picked", input.checked);
  }
  renderSelection();
}

function storedTag(files) {
  const stored = files.filter((f) => f.stored).length;
  if (!stored) return null;
  return tag(stored === files.length ? "In storage" : "Partly in storage");
}

function fileRow(file, name) {
  return h(
    "li",
    {},
    h(
      "label",
      { class: "row" },
      tick([file], file.path),
      h("span", { class: "mono name" }, name, companion(name) && h("span", { class: "note" }, ` ${companion(name)}`)),
      h(
        "span",
        { class: "mid" },
        storedTag([file]),
        /\.md$/i.test(name) &&
          iconButton("log", `Read ${name}`, (event) => {
            event.preventDefault(); // reading a file must not tick it
            showText(page.source, page.model.id, file.path);
          }),
      ),
      h("span", { class: "size" }, fmtSize(file.size)),
    ),
  );
}

function treeRows(node, matches, filtering) {
  const folders = [...node.folders.values()]
    .map((folder) => ({ folder, shown: folder.files.filter((f) => matches(f.path)) }))
    .filter(({ shown }) => shown.length)
    .map(({ folder, shown }) =>
      h(
        "li",
        {},
        h(
          "details",
          { open: filtering },
          h(
            "summary",
            { class: "row" },
            tick(shown, folder.name),
            h("span", { class: "mono name" }, folder.name),
            h("span", { class: "mid note" }, storedTag(shown), countFiles(shown.length)),
            h("span", { class: "size" }, fmtSize(sum(shown, "size"))),
          ),
          h("ul", { class: "nested" }, treeRows(folder, matches, filtering)),
        ),
      ),
    );
  return [...folders, ...node.items.filter(({ file }) => matches(file.path)).map(({ file, name }) => fileRow(file, name))];
}

function renderLists() {
  const text = $("pick-filter").value.trim();
  const matches = text ? fileMatcher(text, page.files) : () => true;
  const hasQuants = page.quants.length > 0;
  const quants = page.quants.filter((q) => q.files.some((f) => matches(f.path)));
  const largest = Math.max(...page.quants.map((q) => q.size), 1);
  const rows = quants.map((q) => {
    const row = h(
      "label",
      { class: "row" },
      tick(q.files, q.label),
      h("span", { class: "mono name" }, h("strong", {}, q.label), q.files.length > 1 && h("span", { class: "note" }, ` ${q.files.length} parts`), " ", storedTag(q.files)),
      h("span", { class: "mid" }, h("div", { class: "bar" }, h("div", {}))),
      h("span", { class: "size" }, fmtSize(q.size)),
    );
    row.querySelector(".bar > div").style.width = `${(100 * q.size) / largest}%`;
    return row;
  });
  $("pick-title").textContent = hasQuants ? "Quantisations" : "Files";
  $("pick-help").hidden = !hasQuants;
  $("pick-quants").hidden = !hasQuants;
  $("pick-files-head").hidden = !hasQuants;
  fill(
    $("pick-quants"),
    h("div", { class: "row row-head" }, h("span", {}), h("span", {}, "Quantisation"), h("span", {}), h("span", { class: "size" }, "Size")),
    rows,
    !rows.length && h("p", { class: "note" }, "No quantisation matches."),
  );
  const tree = treeRows(page.tree, matches, Boolean(text));
  const whole =
    !hasQuants &&
    !text &&
    h(
      "label",
      { class: "row" },
      tick(page.files, "Whole model"),
      h("span", { class: "name" }, h("strong", {}, "Whole model")),
      h("span", { class: "mid note" }, countFiles(page.files.length)),
      h("span", { class: "size" }, fmtSize(sum(page.files, "size"))),
    );
  fill(
    $("pick-files"),
    whole,
    tree.length > 0 && h("ul", {}, tree),
    !tree.length && h("p", { class: "note" }, hasQuants ? "No other file matches." : "No file matches. Matching is case-sensitive."),
  );
  syncTicks();
}

function fact(name, value) {
  return h("div", {}, h("dt", {}, name), h("dd", {}, value));
}

function fmtCount(n) {
  return n >= 1e9 ? `${(n / 1e9).toFixed(1)} billion` : `${Math.round(n / 1e6)} million`;
}

// What the Hub states about a model as data, as one sheet; the rest is in its README.
function factList(source, m) {
  const facts = [
    m.pipeline && ["Task", m.pipeline],
    m.base_models.length && ["Base model", m.base_models.map((id, i) => [i > 0 && ", ", h("a", { href: `#explore/${source}/${id}` }, id)])],
    m.license && ["License", m.license],
    m.parameters && ["Parameters", fmtCount(m.parameters)],
    m.context_length && ["Context length", `${m.context_length.toLocaleString("en")} tokens`],
    m.architecture && ["Architecture", m.architecture],
    m.library && ["Library", m.library],
    m.downloads != null && ["Downloads", compact.format(m.downloads)],
    m.likes != null && ["Likes", compact.format(m.likes)],
    m.modified && ["Updated", fmtDate(new Date(m.modified))],
  ].filter(Boolean);
  return h("dl", { class: "facts" }, facts.map(([name, value]) => fact(name, [value].flat(2))));
}

function textUrl(source, id, path) {
  return `/api/explore/text?${new URLSearchParams({ source, repo_id: id, path })}`;
}

async function loadReadme(source, id) {
  const box = $("readme-body");
  try {
    const file = await api(textUrl(source, id, "README.md"));
    if (page && page.model.id === id) box.replaceChildren(...renderMarkdown(file.text, `https://huggingface.co/${id}/blob/main/`));
  } catch (e) {
    box.replaceChildren(h("p", { class: "note error" }, e.message));
  }
}

// Any other Markdown file in the list opens in a dialog.
async function showText(source, id, path) {
  const body = $("metadata-body");
  $("metadata-title").textContent = path;
  body.replaceChildren(h("p", { class: "note" }, "Fetching the file…"));
  $("metadata").showModal();
  try {
    const file = await api(textUrl(source, id, path));
    body.replaceChildren(h("div", { class: "md" }, renderMarkdown(file.text, `https://huggingface.co/${id}/blob/main/`)));
  } catch (e) {
    body.replaceChildren(h("p", { class: "note error" }, e.message));
  }
}

function pickMessage(content, isError = false) {
  const box = $("pick-message");
  box.hidden = content == null;
  box.className = isError ? "message error" : "message ok";
  box.replaceChildren(...(content == null ? [] : [content].flat()));
}

// What is ticked, named the way it was ticked: a whole quantisation or folder is one line.
function renderSelection() {
  const picked = page.files.filter((f) => page.selection.has(f.path));
  const units = [
    ...page.quants.map((q) => ({ label: q.label, files: q.files })),
    ...[...page.tree.folders.values()].map((folder) => ({ label: folder.name, files: folder.files })),
    ...page.tree.items.map(({ file }) => ({ label: file.path, files: [file] })),
  ];
  const lines = [];
  const open = page.files.filter((f) => !f.stored);
  const whole = picked.length > 1 && picked.length === open.length;
  if (whole) lines.push({ label: "Whole model", note: `${countFiles(picked.length)}, `, files: picked });
  for (const unit of whole ? [] : units) {
    const free = unit.files.filter((f) => !f.stored);
    const on = free.filter((f) => page.selection.has(f.path));
    if (on.length && on.length === free.length) lines.push({ label: unit.label, note: on.length > 1 ? `${on.length} files, ` : "", files: on });
    else for (const file of on) lines.push({ label: file.path, note: "", files: [file] });
  }
  $("pick-list").replaceChildren(
    ...(lines.length
      ? lines.map((line) =>
          h(
            "li",
            { class: "file" },
            h("span", { class: "mono file-path" }, line.label),
            h("span", { class: "file-size" }, `${line.note}${fmtSize(sum(line.files, "size"))}`),
            iconButton("cancel", `Remove ${line.label}`, () => {
              for (const file of line.files) page.selection.delete(file.path);
              pickMessage(null);
              syncTicks();
            }),
          ),
        )
      : [h("li", { class: "note" }, "Tick the files you want on the left.")]),
  );
  const total = sum(picked, "size");
  $("pick-total").textContent = picked.length ? `${picked.length} ${picked.length === 1 ? "file" : "files"}, ${fmtSize(total)}` : "Nothing yet";
  $("pick-free").textContent = freeBytes == null ? "Unknown" : fmtSize(freeBytes);
  const short = freeBytes != null && total > freeBytes;
  $("pick-after").textContent = freeBytes == null ? "Unknown" : short ? `${fmtSize(total - freeBytes)} too little` : fmtSize(freeBytes - total);
  $("pick-after").className = short ? "error" : "";
  $("pick-add").disabled = !picked.length;
}

async function addSelection() {
  const picked = page.files.filter((f) => page.selection.has(f.path));
  // Every file ticked means the whole model; otherwise the exact paths are sent.
  const include = picked.length === page.files.length ? [] : picked.map((f) => globEscape(f.path));
  try {
    const body = { source: page.source, repo_id: page.model.id, include, size: sum(picked, "size") };
    await api("/api/downloads", { method: "POST", body });
    pickMessage(["Added to the queue. ", h("a", { href: "#download" }, "Open the queue")]);
  } catch (e) {
    pickMessage(e.message, true);
  }
}

async function showModel(source, id) {
  const box = $("explore-model");
  if (source == null) {
    if (!box.hidden) {
      box.hidden = true;
      $("explore-list").hidden = false;
      window.scrollTo(0, listScroll);
    }
    page = null;
    return;
  }
  const key = `${source}/${id}`;
  if (!box.hidden && box.dataset.key === key) return;
  if (box.hidden) listScroll = window.scrollY;
  page = null;
  box.dataset.key = key;
  box.hidden = false;
  $("explore-list").hidden = true;
  window.scrollTo(0, 0);
  const crumb = h("p", { class: "crumb" }, h("a", { href: "#explore" }, lastQuery ? `Back to the results for "${lastQuery}"` : "Back to the list of models"));
  box.replaceChildren(crumb, h("h1", { class: "mono" }, id), h("p", { class: "note" }, "Loading files…"));
  let model;
  let local;
  try {
    model = await api(`/api/explore/model?${new URLSearchParams({ source, repo_id: id })}`);
    // The folder carries the Hub's own spelling of the id, so storage is asked once that is known.
    const [org, repo] = model.id.split("/");
    local = await api(modelUrl({ source, org, repo })).catch(() => null); // without storage nothing is marked as stored
  } catch (e) {
    if (box.dataset.key === key) box.replaceChildren(crumb, h("h1", { class: "mono" }, id), h("p", { class: "note error" }, e.message));
    return;
  }
  if (box.dataset.key !== key || box.hidden) return;

  const storedSizes = new Map(local ? local.files.map((f) => [f.path, f.size]) : []);
  const files = model.files.map((f) => ({ ...f, stored: storedSizes.get(f.path) === f.size }));
  const { quants, rest } = splitQuants(files);
  page = { source, model, files, quants, tree: buildTree(rest), selection: new Set() };
  const readme = files.find((f) => f.path === "README.md");
  // A plain model is usually wanted whole; a GGUF repo holds many alternatives, so nothing is ticked.
  if (!quants.length && !model.gguf) for (const file of files) if (!file.stored) page.selection.add(file.path);

  const tickAll = () => {
    // With a filter typed in, this ticks what the filter shows.
    const text = $("pick-filter").value.trim();
    const matches = text ? fileMatcher(text, page.files) : () => true;
    for (const file of page.files) if (!file.stored && matches(file.path)) page.selection.add(file.path);
    pickMessage(null);
    syncTicks();
  };
  const clearAll = () => {
    page.selection.clear();
    pickMessage(null);
    syncTicks();
  };
  const readmePanel =
    readme &&
    h(
      "details",
      {
        class: "readme",
        open: localStorage.getItem("readme") !== "closed",
        ontoggle: (event) => localStorage.setItem("readme", event.target.open ? "open" : "closed"),
      },
      h("summary", { class: "head-row" }, h("h2", {}, "README"), h("span", { class: "note" }, fmtSize(readme.size))),
      h("div", { class: "panel md", id: "readme-body" }, h("p", { class: "note" }, "Fetching the README…")),
    );
  const about = [h("div", { class: "head-row" }, h("h2", {}, "About")), h("div", { class: "panel about" }, factList(source, model))];
  fill(
    box,
    crumb,
    h(
      "div",
      { class: "model-head" },
      h("h1", { class: "mono" }, model.id, tagItems(model)),
      h("a", { href: `https://huggingface.co/${model.id}`, target: "_blank", rel: "noopener noreferrer" }, "Model card on Hugging Face"),
    ),
    model.gated && h("p", { class: "note" }, "Gated model: request access on Hugging Face and set HF_TOKEN before downloading."),
    // Left: the README and the lists. Right: a rail with the facts and the selection, which the
    // README cannot push around when it opens or closes.
    h(
      "div",
      { class: "pick" },
      h(
        "div",
        { class: "pick-lists" },
        readmePanel,
        h(
          "div",
          { class: "head-row" },
          h("h2", { id: "pick-title" }),
          h("a", { class: "note", id: "pick-help", href: "#help" }, "What do these names mean?"),
          h("input", {
            type: "search",
            id: "pick-filter",
            placeholder: "Filter files, for example Q4_K_M",
            "aria-label": "Filter files",
            autocomplete: "off",
            spellcheck: "false",
            oninput: renderLists,
          }),
        ),
        h("div", { class: "panel rows", id: "pick-quants" }),
        h("div", { class: "head-row", id: "pick-files-head" }, h("h2", {}, "Other files")),
        h("div", { class: "panel rows", id: "pick-files" }),
      ),
      h(
        "div",
        { class: "pick-rail" },
        about,
        // Only the selection follows the page down; the About box scrolls away.
        h(
        "aside",
        { class: "pick-side" },
        h(
          "div",
          { class: "head-row" },
          h("h2", {}, "Selection"),
          h(
            "div",
            { class: "actions" },
            h("button", { type: "button", class: "quiet", onclick: tickAll }, "Select all"),
            h("button", { type: "button", class: "quiet", onclick: clearAll }, "Clear"),
          ),
        ),
        h(
          "div",
          { class: "panel selection" },
          h("ul", { class: "files", id: "pick-list" }),
          h(
            "dl",
            {},
            h("dt", { class: "strong" }, "Total"),
            h("dd", { class: "strong", id: "pick-total" }),
            h("dt", {}, "Free on storage now"),
            h("dd", { id: "pick-free" }),
            h("dt", {}, "Free afterwards"),
            h("dd", { id: "pick-after" }),
          ),
          h("button", { type: "button", class: "primary", id: "pick-add", onclick: addSelection }, "Add to queue"),
          h("div", { class: "message", id: "pick-message", hidden: true }),
          h("p", { class: "note" }, "Every file is checked against the Hub's checksum after the download."),
        ),
        ),
      ),
    ),
  );
  renderLists();
  if (readme) loadReadme(source, model.id);
}

$("explore-model").addEventListener("change", (event) => {
  const input = event.target;
  if (input instanceof HTMLInputElement && input.classList.contains("tick")) setTick(input, input.checked);
});

// ---------- Download ----------

function showMessage(content, isError = false) {
  const box = $("download-message");
  box.hidden = content == null;
  box.className = isError ? "message error" : "message";
  box.replaceChildren(...(content == null ? [] : [content].flat()));
}

$("download-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const source = downloadSource().id;
  const repoId = $("download-repo").value.trim();
  const include = $("download-include")
    .value.split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  showMessage("Checking the files…");
  try {
    const query = new URLSearchParams({ source, repo_id: repoId });
    for (const pattern of include) query.append("include", pattern);
    const m = await api(`/api/explore/model?${query}`);
    if (!m.files.length) {
      showMessage("No files match. Matching is case-sensitive; the Explore tab lists the file names.", true);
      return;
    }
    showMessage(null);
    const listed = m.files.slice(0, 12);
    const approved = await confirmDialog({
      title: `Download ${m.id}?`,
      body: [
        h("p", {}, `${m.files.length} files, ${fmtSize(m.size)} in total.`),
        freeBytes != null &&
          (m.size > freeBytes
            ? h("p", { class: "note error" }, `This is more than the ${fmtSize(freeBytes)} free on storage.`)
            : h("p", { class: "note" }, `Storage has ${fmtSize(freeBytes)} free.`)),
        h(
          "ul",
          { class: "files" },
          listed.map((f) => h("li", { class: "file" }, h("span", { class: "mono file-path" }, f.path), h("span", { class: "file-size" }, fmtSize(f.size)))),
          m.files.length > listed.length && h("li", { class: "note" }, `and ${m.files.length - listed.length} more`),
        ),
      ],
      yes: "Add to queue",
      no: "Cancel",
    });
    if (!approved) return;
    // m.id is the Hub's own spelling, so the folder name does not depend on how the id was typed.
    await api("/api/downloads", { method: "POST", body: { source, repo_id: m.id, include, size: m.size } });
    showMessage(`Added ${m.id} to the queue.`);
    await pollJobs();
  } catch (e) {
    showMessage(e.message, true);
  }
});

const FINISHED = ["done", "failed", "cancelled"];

let jobs = [];
let heroJob = null; // id of the download shown in the top panel
let heroState = null;
let consoleSeq = 0;
let polling = false;
const lineEls = new Map();

// What a download is fetching, in a few words: the quantisations if the selection names them,
// otherwise the patterns as typed.
function jobLabels(job) {
  if (!job.include.length) return ["all files"];
  const units = storedUnits(job.include.map((path) => ({ path, size: 0 })));
  const labels = units.filter((u) => u.kind === "quantisation").map((u) => u.label);
  labels.push(...COMPANIONS.filter((kind) => units.some((u) => u.kind === kind)));
  if (!labels.length) return job.include.length > 3 ? [`${job.include.length} selected files`] : job.include;
  const others = sum(units.filter((u) => u.kind !== "quantisation" && !COMPANIONS.includes(u.kind)).map((u) => ({ n: u.files.length })), "n");
  if (others) labels.push(`${others} other ${others === 1 ? "file" : "files"}`);
  return labels;
}

function labelTags(job) {
  return jobLabels(job).map(tag);
}

async function jobAction(job, action) {
  try {
    if (action === "remove") await api(`/api/downloads/${job.id}`, { method: "DELETE" });
    else if (action === "retry") {
      await api("/api/downloads", { method: "POST", body: { source: job.source, repo_id: job.repo_id, include: job.include, size: job.expected } });
    } else await api(`/api/downloads/${job.id}/${action}`, { method: "POST" });
    showMessage(null);
  } catch (e) {
    showMessage(e.message, true);
  }
  await pollJobs();
}

async function showLog(job) {
  const body = $("metadata-body");
  $("metadata-title").textContent = job.repo_id;
  body.replaceChildren(h("p", { class: "note" }, "Reading the log…"));
  $("metadata").showModal();
  try {
    const lines = await api(`/api/downloads/${job.id}/log?after=0`);
    body.replaceChildren(h("pre", { class: "template" }, lines.map((line) => `${new Date(line.time * 1000).toLocaleTimeString()}  ${line.text}\n`)));
  } catch (e) {
    body.replaceChildren(h("p", { class: "note error" }, e.message));
  }
}

// A terminal redraws its progress bar in place; one line under the log does the same.
function liveLine(job, word) {
  if (!job.total) return "Fetching the file list…";
  const ratio = Math.min(job.done / job.total, 1);
  const filled = Math.round(ratio * 24);
  const parts = [word, `${String(Math.round(ratio * 100)).padStart(3)}%`, "█".repeat(filled) + "░".repeat(24 - filled), `${fmtSize(job.done)} / ${fmtSize(job.total)}`];
  if (job.state === "running" && job.speed > 0) parts.push(`${fmtSize(job.speed)}/s`, fmtLeft((job.total - job.done) / job.speed));
  return parts.join("  ");
}

function renderHero(job) {
  $("download-idle").hidden = Boolean(job);
  $("download-hero").hidden = !job;
  $("hero-actions").hidden = !job;
  if (!job) {
    heroJob = heroState = null;
    $("download-state").textContent = "Nothing is downloading";
    return;
  }
  if (heroJob !== job.id) {
    heroJob = job.id;
    heroState = null;
    consoleSeq = 0;
    $("console").replaceChildren();
    $("hero-name").textContent = job.repo_id;
    $("hero-labels").replaceChildren(...labelTags(job));
  }
  const paused = job.state === "paused";
  if (heroState !== job.state) {
    heroState = job.state;
    $("hero-actions").replaceChildren(
      textButton(paused ? "play" : "pause", paused ? "Resume" : "Pause", () => jobAction(job, paused ? "resume" : "pause")),
      textButton("cancel", "Cancel", () => jobAction(job, "cancel")),
    );
  }
  const word = paused ? "Paused" : job.phase === "verifying" ? "Verifying checksums" : "Downloading";
  $("download-state").textContent = word;
  for (const step of $("hero-steps").children) step.classList.toggle("current", step.dataset.step === job.phase);
  const progress = $("hero-progress");
  if (job.total) progress.value = job.done / job.total;
  else progress.removeAttribute("value");
  $("hero-percent").textContent = job.total ? `${Math.round((100 * job.done) / job.total)}%` : "";
  $("hero-done").textContent = job.total ? `${fmtSize(job.done)} of ${fmtSize(job.total)}` : "Fetching the file list…";
  $("hero-speed").textContent = paused ? "Paused" : job.speed > 0 ? `${fmtSize(job.speed)}/s` : "…";
  $("hero-left").textContent = !paused && job.speed > 0 ? fmtLeft((job.total - job.done) / job.speed) : "…";
  $("hero-files").textContent = job.files_total ? `${job.files_done} of ${job.files_total}` : "…";
  $("console-live").textContent = liveLine(job, word);
}

function lineActions(job) {
  if (job.state === "queued") {
    return [
      iconButton("up", "Move up", () => jobAction(job, "up")),
      iconButton("down", "Move down", () => jobAction(job, "down")),
      iconButton("cancel", "Remove from the queue", () => jobAction(job, "cancel")),
    ];
  }
  return [
    iconButton("log", "Show the log", () => showLog(job)),
    job.state !== "done" && iconButton("retry", "Try again", () => jobAction(job, "retry")),
    iconButton("trash", "Remove from list", () => jobAction(job, "remove"), "danger"),
  ];
}

function updateLine(job) {
  if (!lineEls.has(job.id)) {
    const parts = { main: h("span", { class: "line-main" }), side: h("span", { class: "line-side" }), actions: h("span", { class: "icon-row" }) };
    const el = h("li", { class: "line", "data-id": job.id }, parts.main, parts.side, parts.actions);
    el.parts = parts;
    lineEls.set(job.id, el);
  }
  const el = lineEls.get(job.id);
  if (el.dataset.state === job.state) return el;
  el.dataset.state = job.state;
  const name = h("span", { class: "mono" }, h("strong", {}, job.repo_id));
  if (job.state === "queued") {
    el.parts.main.replaceChildren(name, h("span", { class: "labels" }, labelTags(job)));
    el.parts.side.textContent = job.expected ? fmtSize(job.expected) : "";
    el.parts.side.className = "line-side";
  } else {
    const note =
      job.state === "done" ? `${job.files_total} files, ${fmtSize(job.total)}, checksums match` : job.state === "failed" ? job.error || "Failed" : "Cancelled";
    const time = job.finished ? new Date(job.finished * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
    el.parts.main.replaceChildren(name, h("span", { class: "note clamp", title: note }, note));
    el.parts.side.textContent = `${{ done: "Finished", failed: "Failed", cancelled: "Cancelled" }[job.state]} ${time}`.trim();
    el.parts.side.className = `line-side ${job.state}`;
  }
  el.parts.actions.replaceChildren(...lineActions(job).filter(Boolean));
  return el;
}

function fillList(list, wanted) {
  const els = wanted.map(updateLine);
  const current = [...list.children].map((el) => el.dataset.id);
  // Re-attaching nodes cancels a click in progress, so only do it when the order really changed.
  if (wanted.map((j) => String(j.id)).join() !== current.join()) list.replaceChildren(...els);
}

function renderQueue() {
  renderHero(jobs.find((j) => j.state === "running" || j.state === "paused"));
  for (const id of [...lineEls.keys()]) if (!jobs.some((j) => j.id === id)) lineEls.delete(id);
  const waiting = jobs.filter((j) => j.state === "queued"); // the server lists them in queue order
  const finished = jobs.filter((j) => FINISHED.includes(j.state)).sort((a, b) => b.finished - a.finished);
  fillList($("waiting"), waiting);
  fillList($("finished"), finished);
  const expected = sum(waiting, "expected");
  $("waiting-total").textContent = waiting.length ? `${waiting.length} waiting${expected ? `, ${fmtSize(expected)}` : ""}` : "";
  $("waiting-empty").hidden = waiting.length > 0;
  $("finished-empty").hidden = finished.length > 0;
  $("queue-clear").hidden = !finished.length;
}

$("queue-clear").addEventListener("click", async () => {
  await Promise.allSettled(
    jobs.filter((j) => FINISHED.includes(j.state)).map((j) => api(`/api/downloads/${j.id}`, { method: "DELETE" })),
  );
  await pollJobs();
});

async function pollLog() {
  const id = heroJob;
  if (id == null) return;
  let lines;
  try {
    lines = await api(`/api/downloads/${id}/log?after=${consoleSeq}`);
  } catch {
    return;
  }
  if (id !== heroJob) return;
  const fresh = lines.filter((line) => line.seq > consoleSeq);
  if (!fresh.length) return;
  const box = $("console");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.append(...fresh.map((line) => `${new Date(line.time * 1000).toLocaleTimeString()}  ${line.text}\n`));
  consoleSeq = fresh[fresh.length - 1].seq;
  if (atBottom) box.scrollTop = box.scrollHeight;
}

async function pollJobs() {
  if (polling) return;
  polling = true;
  try {
    jobs = await api("/api/downloads");
    renderQueue();
    await pollLog();
  } catch {
    // The storage banner already reports an unreachable server.
  } finally {
    polling = false;
  }
}

// ---------- Browse: the list ----------

let models = [];
let sortKey = "id";
let sortDown = false;

function modelUrl(m) {
  return `/api/models/${m.source}/${encodeURIComponent(m.org)}/${encodeURIComponent(m.repo)}`;
}

// What a person would call the things in a model folder: a quantisation, the weights, the small files.
function storedUnits(files) {
  const units = new Map();
  const small = [];
  for (const file of files) {
    const parts = file.path.split("/");
    const name = parts[parts.length - 1];
    const quant = name.match(QUANT_FILE);
    let unit;
    if (companion(name)) unit = [file.path, name, companion(name)];
    else if (parts.length === 2 && QUANT_FOLDER.test(parts[0]) && name.endsWith(".gguf")) unit = [`${parts[0]}/`, parts[0], "quantisation"];
    else if (parts.length === 1 && quant) unit = [name.replace(SHARD, ""), quant[1], "quantisation"];
    else if (SHARD.test(name)) unit = [file.path.replace(SHARD, "-*"), file.path.replace(SHARD, "-*"), "weights"];
    else if (file.size >= 1e8) unit = [file.path, file.path, "weights"];
    else {
      small.push(file);
      continue;
    }
    const [key, label, kind] = unit;
    if (!units.has(key)) units.set(key, { name: key, label, kind, files: [], size: 0 });
    units.get(key).files.push(file);
    units.get(key).size += file.size;
  }
  const list = [...units.values()].sort((a, b) => b.size - a.size);
  if (small.length) {
    const name = `${small.length} small ${small.length === 1 ? "file" : "files"}`;
    list.push({ name, label: name, kind: "", files: small, size: sum(small, "size") });
  }
  return list;
}

// The labels on a row: which quantisations are stored, or the format of the weights.
function storedLabels(units) {
  const labels = units.filter((u) => u.kind === "quantisation").map((u) => u.label);
  labels.push(...COMPANIONS.filter((kind) => units.some((u) => u.kind === kind)));
  for (const unit of units) {
    const format = unit.files[0].path.split(".").pop();
    if (unit.kind === "weights" && !labels.includes(format)) labels.push(format);
  }
  return labels;
}

async function deleteModel(m) {
  const approved = await confirmDialog({
    title: `Delete ${m.id}?`,
    body: h("p", {}, `This removes ${fmtSize(m.size)} from storage and cannot be undone.`),
    yes: "Delete model",
    no: "Keep model",
    danger: true,
  });
  if (!approved) return false;
  await api(modelUrl(m), { method: "DELETE" });
  refreshStatus();
  return true;
}

// A small mark; what it means is in the tooltip and, for screen readers, in hidden text.
function stateDot(state, text) {
  return h("span", { class: "state", title: text }, h("span", { class: `dot ${state}`, "aria-hidden": "true" }), h("span", { class: "visually-hidden" }, ` (${text})`));
}

function listMark(upstream) {
  if (!upstream || upstream.error || !(upstream.changed || upstream.gone)) return null;
  const text = [upstream.changed && `${countFiles(upstream.changed)} changed upstream`, upstream.gone && `${countFiles(upstream.gone)} no longer upstream`]
    .filter(Boolean)
    .join(", ");
  return stateDot(upstream.changed ? "changed" : "gone", `${text}, checked ${fmtAgo(upstream.checked)}`);
}

let checking = false;
let checkingTimer = null;

// The mark on the Browse tab. While the server is checking, it is asked again soon, and the list is read anew when it is done.
function showUpdates({ checking: busy = false, changed = 0 }) {
  const text = `${changed} stored ${changed === 1 ? "model has" : "models have"} upstream changes`;
  $("updates-mark").hidden = !changed;
  $("updates-mark").title = text;
  $("updates-mark-text").textContent = ` (${text})`;
  $("browse-check").disabled = busy;
  $("browse-check").textContent = busy ? "Checking…" : "Check for updates";
  clearTimeout(checkingTimer);
  if (busy) checkingTimer = setTimeout(refreshStatus, 1500);
  else if (checking && !$("view-browse").hidden && !$("browse-list").hidden) loadModels(false);
  checking = busy;
}

function renderModels() {
  const needle = $("browse-filter").value.trim().toLowerCase();
  const direction = sortDown ? -1 : 1;
  const shown = models
    .filter((m) => m.id.toLowerCase().includes(needle))
    .sort((a, b) => direction * (sortKey === "id" ? a.id.localeCompare(b.id) : a[sortKey] - b[sortKey]));
  for (const button of document.querySelectorAll("[data-sort]")) {
    const th = button.closest("th");
    if (button.dataset.sort === sortKey) th.setAttribute("aria-sort", sortDown ? "descending" : "ascending");
    else th.removeAttribute("aria-sort");
  }
  const summary = $("browse-summary");
  summary.className = "note";
  summary.textContent = models.length ? `${shown.length} of ${models.length} models, ${fmtSize(sum(shown, "size"))}` : "";
  const body = $("models");
  if (!shown.length) {
    const text = models.length
      ? `No model name contains "${needle}".`
      : "No models stored yet. Pick one on the Explore tab.";
    body.replaceChildren(h("tr", {}, h("td", { colspan: "6", class: "note" }, text)));
    return;
  }
  const largest = Math.max(...models.map((m) => m.size), 1);
  body.replaceChildren(
    ...shown.map((m) => {
      const href = `#browse/${m.source}/${m.id}`;
      const row = h(
        "tr",
        {
          class: "model-row",
          // The whole row opens the model; the link inside is there for the keyboard and new tabs.
          onclick: (event) => {
            if (!event.target.closest("a, button")) location.hash = href;
          },
        },
        h(
          "td",
          {},
          h("a", { class: "mono result-id", href }, m.id),
          listMark(m.upstream),
          h("div", { class: "labels" }, storedLabels(storedUnits(m.files)).map(tag)),
        ),
        h("td", { class: "col-source" }, sourceLabel(sourceById(m.source))),
        h("td", { class: "col-size" }, fmtSize(m.size), h("div", { class: "bar size-bar" }, h("div", {}))),
        h("td", { class: "col-files" }, String(m.files.length)),
        h("td", { class: "col-date" }, fmtDate(new Date(m.modified * 1000))),
        h(
          "td",
          { class: "col-actions" },
          iconButton("trash", `Delete ${m.id}`, async () => {
            try {
              if (await deleteModel(m)) await loadModels();
            } catch (e) {
              summary.textContent = e.message;
              summary.className = "note error";
            }
          }, "danger"),
        ),
      );
      row.querySelector(".size-bar > div").style.width = `${(100 * m.size) / largest}%`;
      return row;
    }),
  );
}

// follow: a model the server has no answer for yet is being checked, so the status is asked for at once.
async function loadModels(follow = true) {
  try {
    models = await api("/api/models");
    renderModels();
    if (follow && models.some((m) => !m.upstream)) refreshStatus();
  } catch (e) {
    $("models").replaceChildren(h("tr", {}, h("td", { colspan: "6", class: "note error" }, e.message)));
  }
}

$("browse-filter").addEventListener("input", renderModels);
$("browse-refresh").addEventListener("click", loadModels);
$("browse-check").addEventListener("click", async () => {
  try {
    await api("/api/updates/check", { method: "POST" });
  } catch (e) {
    $("browse-summary").textContent = e.message;
    $("browse-summary").className = "note error";
  }
  refreshStatus();
});
for (const button of document.querySelectorAll("[data-sort]")) {
  button.addEventListener("click", () => {
    if (sortKey === button.dataset.sort) sortDown = !sortDown;
    else {
      sortKey = button.dataset.sort;
      sortDown = sortKey !== "id"; // biggest and newest first
    }
    renderModels();
  });
}

// ---------- Browse: one stored model ----------

let stored = null; // the open model: { model, units, selection (unit names) }

function metadataValue(value) {
  if (value !== null && typeof value === "object") {
    const more = value.count > value.sample.length ? ", …" : "";
    return `${value.count} × ${value.of}: ${value.sample.map((v) => JSON.stringify(v)).join(", ")}${more}`;
  }
  const text = String(value);
  return text.length > 600 ? `${text.slice(0, 600)} … (${text.length} characters)` : text;
}

async function showMetadata(m, path) {
  const body = $("metadata-body");
  $("metadata-title").textContent = path;
  body.replaceChildren(h("p", { class: "note" }, "Reading the file…"));
  $("metadata").showModal();
  let data;
  try {
    data = await api(`${modelUrl(m)}/gguf?${new URLSearchParams({ path })}`);
  } catch (e) {
    body.replaceChildren(h("p", { class: "note error" }, e.message));
    return;
  }
  // Templates are shown in full, as text: they are what decides how prompts reach the model.
  const isTemplate = (entry) => entry.key.startsWith("tokenizer.chat_template");
  const templates = data.metadata.filter(isTemplate);
  const content = [
    h("p", { class: "note" }, `GGUF version ${data.version}, ${data.tensors} tensors, ${data.metadata.length} metadata entries, read from the stored file.`),
    templates.length
      ? templates.map((entry) => [
          h("h3", { class: "mono" }, entry.key),
          h("pre", { class: "template" }, typeof entry.value === "string" ? entry.value : metadataValue(entry.value)),
        ])
      : h("p", {}, "This file has no chat template."),
    h(
      "table",
      { class: "metadata" },
      h(
        "tbody",
        {},
        data.metadata
          .filter((entry) => !isTemplate(entry))
          .map((entry) => h("tr", {}, h("th", { class: "mono" }, entry.key), h("td", {}, metadataValue(entry.value)))),
      ),
    ),
  ];
  body.replaceChildren(...content.flat(2));
}

// The path a program is pointed at: the file, the first part of a split file, or the folder of split weights.
function unitPath(model, unit) {
  return unit.kind === "weights" && unit.files.length > 1 ? model.path : `${model.path}/${unit.files[0].path}`;
}

function unitButtons(model, unit) {
  if (!unit.kind) return [];
  const first = unit.files[0].path;
  return [
    first.endsWith(".gguf") && iconButton("info", `Metadata of ${first}`, () => showMetadata(model, first)),
    copyButton(unitPath(model, unit)),
  ];
}

// Pointing at a block in the bar marks its line in the lists, and the other way round.
function linkHover(el, unit) {
  const partners = () => [...$("browse-model").querySelectorAll("[data-unit]")].filter((p) => p.dataset.unit === unit.name);
  el.dataset.unit = unit.name;
  el.addEventListener("mouseenter", () => partners().forEach((p) => p.classList.add("hl")));
  el.addEventListener("mouseleave", () => partners().forEach((p) => p.classList.remove("hl")));
  return el;
}

function unitTick(unit) {
  const input = h("input", { type: "checkbox", class: "tick", "aria-label": unit.name });
  input.addEventListener("change", () => {
    if (input.checked) stored.selection.add(unit.name);
    else stored.selection.delete(unit.name);
    syncStored();
  });
  return input;
}

function syncStored() {
  const { model, units, selection } = stored;
  for (const el of $("browse-model").querySelectorAll("[data-unit]")) {
    const on = selection.has(el.dataset.unit);
    el.classList.toggle(el.classList.contains("block") ? "going" : "picked", on);
    const input = el.querySelector("input.tick");
    if (input) input.checked = on;
  }
  const picked = units.filter((u) => selection.has(u.name));
  const frees = sum(picked, "size");
  $("stored-list").replaceChildren(
    ...(picked.length
      ? picked.map((unit) =>
          h(
            "li",
            { class: "file" },
            h("span", { class: "mono file-path" }, unit.kind === "quantisation" ? unit.label : unit.name),
            h("span", { class: "file-size" }, fmtSize(unit.size)),
            iconButton("cancel", `Remove ${unit.name}`, () => {
              selection.delete(unit.name);
              syncStored();
            }),
          ),
        )
      : [h("li", { class: "note" }, "Tick the files you want to delete.")]),
  );
  $("stored-frees").textContent = fmtSize(frees);
  $("stored-left").textContent = fmtSize(model.size - frees);
  $("stored-after").textContent = freeBytes == null ? "Unknown" : fmtSize(freeBytes + frees);
  $("stored-delete").disabled = !picked.length;
}

async function deleteSelected() {
  const { model, units, selection } = stored;
  const picked = units.filter((u) => selection.has(u.name));
  const files = picked.flatMap((u) => u.files);
  const approved = await confirmDialog({
    title: `Delete ${files.length} ${files.length === 1 ? "file" : "files"} of ${model.id}?`,
    body: [
      h("p", {}, `This removes ${fmtSize(sum(files, "size"))} from storage and cannot be undone.`),
      h("ul", { class: "files" }, picked.map((u) => h("li", { class: "file" }, h("span", { class: "mono file-path" }, u.name), h("span", { class: "file-size" }, fmtSize(u.size))))),
    ],
    yes: "Delete files",
    no: "Keep files",
    danger: true,
  });
  if (!approved) return;
  try {
    await api(`${modelUrl(model)}/delete-files`, { method: "POST", body: { paths: files.map((f) => f.path) } });
  } catch (e) {
    storedMessage(e.message);
    return;
  }
  refreshStatus();
  if (files.length === model.files.length) location.hash = "#browse";
  else showStored(model.source, model.id, true);
}

function storedMessage(text) {
  const box = $("stored-message");
  box.hidden = text == null;
  box.textContent = text || "";
}

async function loadTemplates(model) {
  const box = $("stored-templates");
  let groups;
  try {
    groups = await api(`${modelUrl(model)}/chat-templates`);
  } catch (e) {
    box.replaceChildren(h("p", { class: "note error" }, e.message));
    return;
  }
  if (!stored || stored.model.id !== model.id) return;
  const count = groups.reduce((n, g) => n + g.files.length, 0);
  if (!count) {
    $("stored-template-head").hidden = box.hidden = true;
    return;
  }
  const show = (group) =>
    group.template != null && h("details", {}, h("summary", {}, "Show the template"), h("pre", { class: "template" }, group.template));
  const describe = (group) =>
    group.error ? `could not be read (${group.error})` : group.template == null ? "no chat template" : `${group.template.length} characters`;
  if (groups.length === 1) {
    const [group] = groups;
    const subject = count === 1 ? "The GGUF file" : `All ${count} GGUF files`;
    const verdict = group.error
      ? `${subject} could not be read (${group.error}).`
      : group.template == null
        ? `${subject} ${count === 1 ? "has" : "have"} no chat template.`
        : count === 1
          ? `The GGUF file carries a chat template of ${group.template.length} characters.`
          : `All ${count} GGUF files carry the same chat template (${group.template.length} characters).`;
    box.replaceChildren(...[h("p", {}, h("strong", {}, verdict)), show(group)].filter(Boolean));
    return;
  }
  box.replaceChildren(
    h("p", { class: "warn" }, h("strong", {}, `The chat template differs between the files: ${groups.length} versions.`)),
    h("p", { class: "note" }, "Files of one model normally share a template. Read the versions before using these files."),
    ...groups.map((group) =>
      h(
        "div",
        { class: "template-group" },
        h("p", {}, h("span", { class: "mono" }, group.files.join(", ")), h("span", { class: "note" }, ` ${describe(group)}`)),
        show(group),
      ),
    ),
  );
}

// ---------- Browse: what changed upstream ----------

const UPSTREAM_STATES = {
  changed: ["Changed upstream", "The file upstream differs from the stored one."],
  gone: ["No longer upstream", "Removed or renamed upstream. The stored copy is untouched."],
  unknown: ["No download record", "Not downloaded by Modelstash, so the version is not known."],
};
const UPSTREAM_ORDER = ["changed", "gone", "unknown"];

function upstreamMessage(content, isError = false) {
  const box = $("upstream-message");
  box.hidden = false;
  box.className = isError ? "message error" : "message ok";
  box.replaceChildren(...[content].flat());
}

async function queueUpdate(model, files) {
  // Always the exact paths: an empty list would mean the whole model, every quantisation of it.
  const body = { source: model.source, repo_id: model.id, include: files.map((f) => globEscape(f.path)), size: sum(files, "size") };
  try {
    await api("/api/downloads", { method: "POST", body });
    upstreamMessage(["Added to the queue. ", h("a", { href: "#download" }, "Open the queue")]);
  } catch (e) {
    upstreamMessage(e.message, true);
  }
}

// Marks the rows, and fills the box in the side rail with what the marks stand for.
function renderUpstream(model, answer) {
  const found = new Map(answer.files.map((f) => [f.path, f]));
  const lines = { changed: [], gone: [], unknown: [] };
  for (const unit of stored.units) {
    const by = { changed: [], gone: [], unknown: [] };
    for (const file of unit.files) {
      const state = found.get(file.path);
      if (state) by[state.state].push(state);
      // Only a file with a row of its own, inside a folded group, has a place for a mark.
      if (file.mark) fill(file.mark, state && stateDot(state.state, UPSTREAM_STATES[state.state][0]));
    }
    const states = UPSTREAM_ORDER.filter((s) => by[s].length);
    const text = states
      .map((s) => (unit.files.length === 1 ? UPSTREAM_STATES[s].join(". ") : `${countFiles(by[s].length)}: ${UPSTREAM_STATES[s][0].toLowerCase()}`))
      .join(", ");
    fill(unit.mark, states.length > 0 && stateDot(states[0], text));
    const label = unit.kind === "quantisation" ? unit.label : unit.name;
    fill(
      unit.slot,
      by.changed.length > 0 &&
        iconButton("retry", `Update ${label} (${fmtSize(sum(by.changed, "size"))})`, (event) => {
          event.preventDefault(); // updating must not tick the row or unfold it
          queueUpdate(model, by.changed);
        }),
    );
    for (const s of states) {
      // A quantisation or the weights are one line however many parts they have; small files are named.
      if (unit.kind) lines[s].push({ unit, label, files: by[s] });
      else for (const file of by[s]) lines[s].push({ unit, label: file.path, files: [file] });
    }
  }
  const line = ({ unit, label, files }) => {
    const dates = files.map((f) => f.date).filter(Boolean).sort();
    const titles = [...new Set(files.map((f) => f.title).filter(Boolean))];
    return linkHover(
      h(
        "li",
        { title: titles.join("\n") || null },
        h("span", { class: "mono line-name" }, label, files.length > 1 && h("span", { class: "note" }, ` ${countFiles(files.length)}`)),
        dates.length > 0 && h("span", { class: "note" }, fmtDate(new Date(dates.at(-1)))),
        files[0].size != null && h("span", { class: "line-size" }, fmtSize(sum(files, "size"))),
      ),
      unit,
    );
  };
  const group = (s) =>
    lines[s].length > 0 &&
    h("section", { class: "group" }, h("h3", {}, h("span", { class: `dot ${s}`, "aria-hidden": "true" }), UPSTREAM_STATES[s][0]), h("ul", { class: "lines" }, lines[s].map(line)));

  const changed = answer.files.filter((f) => f.state === "changed");
  const unknown = answer.files.filter((f) => f.state === "unknown").length;
  const compared = model.files.length - unknown;
  const commits = answer.commits.length + answer.more_commits;
  const size = sum(changed, "size");
  const short = freeBytes != null && size > freeBytes;
  const source = sourceLabel(sourceById(model.source));
  fill(
    $("upstream-box"),
    !lines.changed.length &&
      !lines.gone.length &&
      compared > 0 &&
      h(
        "p",
        { class: "verdict" },
        icon("check"),
        h("strong", {}, "Up to date"),
        h("span", { class: "note" }, unknown ? `${countFiles(compared)} ${compared === 1 ? "matches" : "match"} ${source}` : compared === 1 ? `The file matches ${source}` : `All ${compared} files match ${source}`),
      ),
    UPSTREAM_ORDER.map(group),
    unknown > 0 && h("p", { class: "note" }, UPSTREAM_STATES.unknown[1]),
    commits > 0 &&
      h(
        "details",
        {},
        h("summary", {}, `${commits} ${commits === 1 ? "commit" : "commits"} since your last download`),
        h(
          "ul",
          { class: "commits" },
          answer.commits.map((c) => h("li", {}, h("span", { class: "date" }, fmtDate(new Date(c.date))), h("span", {}, c.title), h("code", {}, c.id))),
        ),
        answer.more_commits > 0 && h("p", { class: "note" }, `and ${answer.more_commits} older`),
      ),
    changed.length > 0 && h("button", { type: "button", class: "primary", onclick: () => queueUpdate(model, changed) }, `Update ${countFiles(changed.length)} · ${fmtSize(size)}`),
    changed.length > 0 &&
      h(
        "p",
        { class: short ? "note error" : "note" },
        `A stored file is replaced once its new version has finished downloading. Needs ${fmtSize(size)} free meanwhile${short ? `, and only ${fmtSize(freeBytes)} is free` : ""}.`,
      ),
    h("div", { class: "message", id: "upstream-message", hidden: true }),
  );
}

async function loadUpstream(model, refresh = false) {
  const current = () => stored && stored.model === model;
  const again = iconButton("retry", "Check again", () => loadUpstream(model, true));
  $("upstream-status").replaceChildren(h("span", { class: "note" }, "Checking…"));
  let answer;
  try {
    answer = await api(`${modelUrl(model)}/upstream${refresh ? "?refresh=true" : ""}`);
  } catch (e) {
    if (!current()) return;
    $("upstream-status").replaceChildren(again);
    $("upstream-box").replaceChildren(h("p", { class: "note error" }, e.message));
    return;
  }
  if (!current()) return;
  $("upstream-status").replaceChildren(h("span", { class: "note" }, `Checked ${fmtAgo(answer.checked)}`), again);
  renderUpstream(model, answer);
  refreshStatus(); // this answer may have changed the mark on the Browse tab
}

async function showStored(source, id, reload = false) {
  const box = $("browse-model");
  if (source == null) {
    box.hidden = true;
    $("browse-list").hidden = false;
    stored = null;
    return;
  }
  const key = `${source}/${id}`;
  if (!reload && !box.hidden && box.dataset.key === key) return;
  stored = null;
  box.dataset.key = key;
  box.hidden = false;
  $("browse-list").hidden = true;
  const crumb = h("p", { class: "crumb" }, h("a", { href: "#browse" }, "Back to the stored models"));
  const explore = h("a", { href: `#explore/${source}/${id}` }, "Get more files from this model");
  if (!reload) box.replaceChildren(crumb, h("h1", { class: "mono" }, id), h("p", { class: "note" }, "Reading storage…"));
  let model = null;
  try {
    const [org, repo] = id.split("/");
    model = await api(modelUrl({ source, org, repo }));
  } catch (e) {
    // A model that is not stored is no error: the page then offers to fetch it.
    if (e.status !== 404) {
      if (box.dataset.key === key) box.replaceChildren(crumb, h("h1", { class: "mono" }, id), h("p", { class: "note error" }, e.message));
      return;
    }
  }
  if (box.dataset.key !== key || box.hidden) return;
  if (!model) {
    box.replaceChildren(crumb, h("h1", { class: "mono" }, id), h("p", {}, "This model is not in storage. ", explore));
    return;
  }
  const units = storedUnits(model.files);
  stored = { model, units, selection: new Set() };
  const quants = units.filter((u) => u.kind === "quantisation");
  const rest = units.filter((u) => u.kind !== "quantisation");
  const largest = Math.max(...units.map((u) => u.size), 1);

  const bar = h(
    "div",
    { class: "stack", role: "img", "aria-label": "Sizes of the items in this model" },
    units.map((unit) => {
      const share = (100 * unit.size) / Math.max(model.size, 1);
      const name = unit.kind === "quantisation" ? unit.label : unit.name;
      const block = linkHover(h("div", { class: "block", title: `${unit.name}: ${fmtSize(unit.size)}, ${Math.round(share)}% of this model` }, share >= 14 && `${name} ${fmtSize(unit.size)}`), unit);
      block.style.width = `${share}%`;
      return block;
    }),
  );

  const row = (unit, name, middle) =>
    linkHover(
      h(
        unit.files.length > 1 && unit.kind !== "quantisation" ? "summary" : "label",
        { class: "row" },
        unitTick(unit),
        h("span", { class: "mono name" }, name, " ", (unit.mark = h("span", {}))),
        h("span", { class: "mid" }, middle, h("span", { class: "icon-row" }, (unit.slot = h("span", { class: "update-slot" })), unitButtons(model, unit))),
        h("span", { class: "size" }, fmtSize(unit.size)),
      ),
      unit,
    );
  const quantRows = quants.map((unit) => {
    const el = row(unit, [h("strong", {}, unit.label), unit.files.length > 1 && h("span", { class: "note" }, ` ${unit.files.length} parts`)], h("div", { class: "bar" }, h("div", {})));
    el.querySelector(".bar > div").style.width = `${(100 * unit.size) / largest}%`;
    return el;
  });
  const restRows = rest.map((unit) => {
    const el = row(unit, [unit.name, unit.kind && h("span", { class: "note" }, ` ${unit.kind}`)], unit.files.length > 1 && unit.kind && h("span", { class: "note" }, countFiles(unit.files.length)));
    if (el.tagName !== "SUMMARY") return h("li", {}, el);
    // Several files on one line: it opens to show them.
    const parts = unit.files.map((f) => h("li", {}, h("div", { class: "row plain" }, h("span", {}), h("span", { class: "mono name" }, f.path, " ", (f.mark = h("span", {}))), h("span", {}), h("span", { class: "size" }, fmtSize(f.size)))));
    return h("li", {}, h("details", {}, el, h("ul", { class: "nested" }, parts)));
  });

  fill(
    box,
    crumb,
    h(
      "div",
      { class: "model-head" },
      h("h1", { class: "mono" }, model.id),
      explore,
    ),
    // The same two columns as the Explore details page, each a heading row over a box.
    h(
      "div",
      { class: "pick" },
      h(
        "div",
        { class: "pick-lists" },
        h("div", { class: "head-row" }, h("h2", {}, "Where the space goes")),
        h(
          "div",
          { class: "panel space" },
          bar,
          h("ul", { class: "legend" }, h("li", {}, h("span", { class: "swatch" }), "Kept"), h("li", {}, h("span", { class: "swatch going" }), "Ticked for deletion")),
        ),
        quants.length > 0 && [
          h("div", { class: "head-row" }, h("h2", {}, "Quantisations"), h("a", { class: "note", href: "#help" }, "What do these names mean?")),
          h(
            "div",
            { class: "panel rows" },
            h("div", { class: "row row-head" }, h("span", {}), h("span", {}, "Quantisation"), h("span", {}), h("span", { class: "size" }, "Size")),
            quantRows,
          ),
        ],
        rest.length > 0 && [h("div", { class: "head-row" }, h("h2", {}, quants.length ? "Other files" : "Files")), h("div", { class: "panel rows" }, h("ul", {}, restRows))],
        h("div", { class: "head-row", id: "stored-template-head" }, h("h2", {}, "Chat template")),
        h("div", { class: "panel", id: "stored-templates" }, h("p", { class: "note" }, "Reading the GGUF files…")),
      ),
      h(
        "div",
        { class: "pick-rail" },
        h("div", { class: "head-row" }, h("h2", {}, "About")),
        h(
          "div",
          { class: "panel about" },
          h(
            "dl",
            { class: "facts" },
            fact("Source", sourceLabel(sourceById(model.source))),
            fact("Size", `${fmtSize(model.size)} in ${countFiles(model.files.length)}`),
            fact("Updated", fmtDate(new Date(model.modified * 1000))),
            fact("Path", h("span", { class: "model-path" }, h("code", {}, model.path), copyButton(model.path))),
          ),
        ),
        h("div", { class: "head-row" }, h("h2", {}, "Upstream"), h("div", { class: "actions", id: "upstream-status" })),
        h("div", { class: "panel upstream", id: "upstream-box" }, h("p", { class: "note" }, `Asking ${sourceLabel(sourceById(model.source))} what has changed…`)),
        h(
        "aside",
        { class: "pick-side" },
        h("div", { class: "head-row" }, h("h2", {}, "Selection")),
        h(
          "div",
          { class: "panel selection" },
          h("ul", { class: "files", id: "stored-list" }),
          h(
            "dl",
            {},
            h("dt", { class: "strong" }, "Frees"),
            h("dd", { class: "strong", id: "stored-frees" }),
            h("dt", {}, "This model afterwards"),
            h("dd", { id: "stored-left" }),
            h("dt", {}, "Free on storage afterwards"),
            h("dd", { id: "stored-after" }),
          ),
          h("button", { type: "button", class: "danger", id: "stored-delete", onclick: deleteSelected }, "Delete selected files"),
          h("div", { class: "message error", id: "stored-message", hidden: true }),
          h("p", { class: "note" }, "Deleting removes the files from storage and cannot be undone."),
          h(
            "div",
            { class: "whole-delete" },
            textButton("trash", `Delete the whole model (${fmtSize(model.size)})`, async () => {
              try {
                if (await deleteModel(model)) location.hash = "#browse";
              } catch (e) {
                storedMessage(e.message);
              }
            }),
          ),
        ),
        ),
      ),
    ),
  );
  syncStored();
  loadTemplates(model);
  loadUpstream(model);
}

// The Help page's own menu scrolls within the page; the address is already used for the tabs.
for (const button of document.querySelectorAll("[data-jump]")) {
  button.addEventListener("click", () => $(button.dataset.jump).scrollIntoView());
}

// ---------- Start ----------

window.addEventListener("hashchange", route);
refreshStatus();
route();
setInterval(refreshStatus, 15000);
setInterval(() => {
  if (!document.hidden && !$("view-download").hidden) pollJobs();
}, 1500);
