/* Expense Anomaly Auditor - website. Plain JavaScript, no libraries.
   Every value that comes from a user's CSV is inserted with textContent (never as markup). */
(() => {
  "use strict";

  const API = (new URLSearchParams(location.search).get("api") || "").replace(/\/$/, "");
  const LIMIT = 1000;
  const SVG = "http://www.w3.org/2000/svg";
  const NONE = "";
  const ROLE_LABELS = {
    amount: "Amount", date: "Date", category: "Category", merchant: "Merchant",
    card: "Card or customer ID", txn_id: "Transaction ID", label: "Fraud label (evaluation only)",
  };
  const VIEWS = {
    upload: ["Upload a file", "Start with a CSV of your transactions. The tool learns what is normal in your file."],
    transactions: ["Transactions", "Review the transactions that look unusual, most unusual first."],
    analytics: ["Analytics", "How the scores are spread and where the flags fall."],
    groups: ["Behaviour groups", "The kinds of behaviour the model found in your file."],
    cleaning: ["Data cleaning", "What was removed or filled in before scoring."],
    check: ["Check one transaction", "Test a single transaction against this file."],
    about: ["How it works", "From a CSV file to a ranked list, in five steps."],
  };
  const EXPORT_COLS = ["rank", "source_row", "date", "amount", "category", "merchant", "card", "anomaly_score", "risk_percentile", "reason"];

  const $ = (id) => document.getElementById(id);
  const state = {
    file: null, detected: null, required: [], run: null, flagged: [], total: 0,
    sort: { key: "anomaly_score", dir: -1 }, query: "", selected: new Set(), ctrl: null, timer: null, view: "upload",
  };

  /* ---------- small helpers ---------- */
  function el(tag, props = {}, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "text") node.textContent = v;
      else if (k === "class") node.className = v;
      else node.setAttribute(k, v);
    }
    for (const kid of kids) node.append(kid);
    return node;
  }
  function svgEl(tag, attrs = {}, text) {
    const node = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  const fmt = (n, d = 2) => Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtInt = (n) => Number(n).toLocaleString();
  const clear = (node) => node.replaceChildren();

  async function call(path, options = {}) {
    let res;
    try {
      res = await fetch(API + path, options);
    } catch (err) {
      if (err.name === "AbortError") throw err;
      throw new Error("Cannot reach the server. Check that it is running, then try again.");
    }
    if (!res.ok) {
      let detail = res.statusText;
      try {
        const body = await res.json();
        detail = typeof body.detail === "string" ? body.detail
          : Array.isArray(body.detail) ? body.detail.map((d) => d.msg).join("; ") : detail;
      } catch (_) { /* keep statusText */ }
      const err = new Error(detail);
      err.status = res.status;
      throw err;
    }
    return res;
  }
  function banner(message) {
    const b = $("banner");
    b.textContent = message || "";
    b.hidden = !message;
  }

  /* ---------- navigation ---------- */
  function showView(name) {
    state.view = name;
    for (const key of Object.keys(VIEWS)) $(`view-${key}`).hidden = key !== name;
    document.querySelectorAll(".nav-item").forEach((b) => {
      if (b.dataset.view === name) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
    $("view-title").textContent = VIEWS[name][0];
    $("view-sub").textContent = VIEWS[name][1];
    document.title = `${VIEWS[name][0]} - Expense Anomaly Auditor`;
  }
  function setResultsAvailable(on) {
    document.querySelectorAll('[data-needs="results"]').forEach((b) => { b.disabled = !on; });
    if (!on) $("nav-count").hidden = true;
  }

  /* ---------- 1. upload ---------- */
  async function onFile(file) {
    banner("");
    if (!file) return;
    if (!/\.csv$/i.test(file.name)) { banner("Choose a .csv file."); return; }
    state.file = file;
    state.run = null;
    setResultsAvailable(false);
    showView("upload");
    $("drop-title").textContent = `${file.name} (${(file.size / 1024 / 1024).toFixed(1)} MB)`;
    $("step-columns").hidden = false;
    $("run").disabled = true;
    $("run-status").textContent = "Reading the file...";
    const form = new FormData();
    form.append("file", file);
    try {
      const data = await (await call("/columns/detect", { method: "POST", body: form })).json();
      state.detected = data.detected;
      state.required = data.required_roles;
      buildMapping(data);
      buildPreview(data);
      updateRunButton();
    } catch (err) {
      $("step-columns").hidden = true;
      $("drop-title").textContent = "Drop a CSV file here, or click to choose one";
      banner(err.message);
    }
  }

  function buildMapping(data) {
    const box = $("mapping");
    clear(box);
    for (const role of [...data.required_roles, ...data.optional_roles]) {
      const required = data.required_roles.includes(role);
      const select = el("select", { id: `map-${role}`, "data-role": role });
      select.append(el("option", { value: NONE, text: required ? "Choose a column..." : "(none)" }));
      for (const col of data.columns) select.append(el("option", { value: col, text: col }));
      select.value = data.detected[role] ?? NONE;
      select.addEventListener("change", updateRunButton);
      box.append(el("label", { for: `map-${role}` }, `${ROLE_LABELS[role] || role}${required ? " *" : ""}`, select));
    }
  }
  function buildPreview(data) {
    $("preview-summary").textContent = `File preview (${fmtInt(data.total_rows)} rows)`;
    const table = $("preview-table");
    clear(table);
    const head = el("tr");
    for (const c of data.columns) head.append(el("th", { text: c }));
    table.append(el("thead", {}, head));
    const body = el("tbody");
    for (const row of data.preview.slice(0, 5)) {
      const tr = el("tr");
      for (const c of data.columns) tr.append(el("td", { text: row[c] == null ? "" : String(row[c]) }));
      body.append(tr);
    }
    table.append(body);
  }
  function chosen() {
    const out = {};
    document.querySelectorAll("#mapping select").forEach((s) => { out[s.dataset.role] = s.value; });
    return out;
  }
  function updateRunButton() {
    const c = chosen();
    const missing = state.required.filter((r) => !c[r]).map((r) => ROLE_LABELS[r].toLowerCase());
    $("run").disabled = missing.length > 0;
    $("run-status").textContent = missing.length ? `Choose which column holds the ${missing.join(" and the ")} to continue.` : "";
  }
  function overrides() {
    const changes = {};
    for (const [role, value] of Object.entries(chosen())) {
      const v = value === NONE ? null : value;
      if (v !== (state.detected[role] ?? null)) changes[role] = v;
    }
    return Object.keys(changes).length ? changes : null;
  }

  /* ---------- 2. run ---------- */
  async function run() {
    banner("");
    $("run").disabled = true;
    $("run-status").textContent = "Learning what is normal in your file. Large files can take a minute...";
    const form = new FormData();
    form.append("file", state.file);
    form.append("flag_rate", String($("rate").value / 100));
    form.append("limit", String(LIMIT));
    const ov = overrides();
    if (ov) form.append("columns", JSON.stringify(ov));
    try {
      const data = await (await call("/score", { method: "POST", body: form })).json();
      state.selected.clear();
      state.query = "";
      $("table-search").value = "";
      showResults(data);
      setResultsAvailable(true);
      showView("transactions");
      $("main").focus({ preventScroll: true });
      window.scrollTo(0, 0);
    } catch (err) {
      banner(err.message);
    } finally {
      $("run-status").textContent = "";
      updateRunButton();
    }
  }

  /* ---------- 3. results ---------- */
  function showResults(data) {
    state.run = data.run_id;
    state.flagged = data.rows.filter((r) => r.flagged);
    state.total = data.flagged_count;
    $("rate").value = Math.round(data.flag_rate * 100);
    $("rate-out").textContent = `${$("rate").value}%`;
    const s = data.summary;
    const used = s.transactions_used;

    $("kpi-analysed").textContent = fmtInt(used);
    $("kpi-analysed-chip").textContent = s.cleaning && s.cleaning.rows_in > used ? `${fmtInt(s.cleaning.rows_in - used)} removed in cleaning` : "";
    $("kpi-flagged").textContent = fmtInt(data.flagged_count);
    $("kpi-flagged-chip").textContent = `${fmt((data.flagged_count / used) * 100, 1)}% of all transactions`;
    const amount = state.flagged.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    $("kpi-amount").textContent = fmt(amount, 0);
    $("kpi-amount-chip").textContent = state.flagged.length < data.flagged_count ? `Top ${fmtInt(state.flagged.length)} flags shown` : "All flagged transactions";
    $("kpi-groups").textContent = String(s.clusters);
    $("kpi-groups-chip").textContent = `Separation ${fmt(s.silhouette, 2)}`;
    const nav = $("nav-count");
    nav.textContent = fmtInt(data.flagged_count);
    nav.hidden = false;

    drawTable();
    renderCharts(data);
    renderGroups(s);
    renderCleaning(s, data.columns);
    const rate = data.flag_rate;
    $("dl-flagged").href = `${API}/runs/${state.run}/report.csv?flag_rate=${rate}&flagged_only=true`;
    $("dl-all").href = `${API}/runs/${state.run}/report.csv?flag_rate=${rate}&flagged_only=false`;
    $("single-out").hidden = true;
  }

  /* ---------- the transactions table ---------- */
  function initial(r) {
    const name = String(r.merchant || r.category || "?");
    const m = name.match(/[A-Za-z0-9]/);
    return m ? m[0].toUpperCase() : "?";
  }
  function hue(r) {
    const name = String(r.merchant || r.category || "");
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
    return h % 8;
  }
  function when(v) {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return [String(v ?? ""), ""];
    return [d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }),
      d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })];
  }
  function riskOf(r) {
    const p = Number(r.risk_percentile);
    return p >= 99 ? ["High", "high"] : p >= 97 ? ["Elevated", "elevated"] : ["Review", "review"];
  }
  const COLS = [
    { key: "merchant", label: "Merchant", text: true,
      cell: (r) => el("td", {}, el("div", { class: "who" },
        el("span", { class: `avatar av${hue(r)}`, "aria-hidden": "true", text: initial(r) }),
        el("div", {}, el("strong", { text: String(r.merchant || r.category || "Unknown") }),
          el("span", { class: "sub", text: r.merchant ? String(r.category || "") : "" })))) },
    { key: "date", label: "Transaction date", text: true,
      cell: (r) => { const [d, t] = when(r.date); return el("td", {}, el("span", { class: "two-line" }, d, el("small", { text: t }))); } },
    { key: "card", label: "Card", text: true,
      cell: (r) => el("td", { class: "nowrap", text: r.card ? `···· ${String(r.card).slice(-4)}` : "" }) },
    { key: "amount", label: "Amount", num: true, cell: (r) => el("td", { class: "num", text: r.amount == null ? "" : fmt(r.amount) }) },
    { key: "anomaly_score", label: "Risk", text: false,
      cell: (r) => { const [label, cls] = riskOf(r);
        return el("td", {}, el("span", { class: "two-line" }, el("span", { class: `risk ${cls}`, text: label }),
          el("small", { text: `Score ${fmt(r.anomaly_score, 1)}` }))); } },
    { key: "reason", label: "Why it was flagged", text: true, cell: (r) => el("td", { class: "reason", text: r.reason || "" }) },
  ];

  function visibleRows() {
    const q = state.query.trim().toLowerCase();
    let rows = state.flagged;
    if (q) rows = rows.filter((r) => [r.merchant, r.category, r.reason, r.card].some((v) => String(v ?? "").toLowerCase().includes(q)));
    const { key, dir } = state.sort;
    return [...rows].sort((a, b) => {
      const x = a[key], y = b[key];
      if (x == null) return 1;
      if (y == null) return -1;
      return (typeof x === "number" ? x - y : String(x).localeCompare(String(y))) * dir;
    });
  }

  function drawTable() {
    const table = $("flag-table");
    const rows = visibleRows();
    clear(table);
    $("no-match").hidden = rows.length > 0 || !state.query;

    const head = el("tr");
    const all = el("input", { type: "checkbox", "aria-label": "Select all shown transactions" });
    const shown = rows.filter((r) => state.selected.has(r.source_row)).length;
    all.checked = rows.length > 0 && shown === rows.length;
    all.indeterminate = shown > 0 && shown < rows.length;
    all.addEventListener("change", () => {
      for (const r of rows) all.checked ? state.selected.add(r.source_row) : state.selected.delete(r.source_row);
      drawTable();
    });
    head.append(el("th", { class: "sel", scope: "col" }, all));
    for (const c of COLS) {
      const active = state.sort.key === c.key;
      const btn = el("button", { type: "button", text: c.label + (active ? (state.sort.dir > 0 ? " ▲" : " ▼") : "") });
      btn.addEventListener("click", () => {
        state.sort = { key: c.key, dir: active ? -state.sort.dir : (c.text ? 1 : -1) };
        drawTable();
      });
      head.append(el("th", { scope: "col", class: c.num ? "num" : "", "aria-sort": active ? (state.sort.dir > 0 ? "ascending" : "descending") : "none" }, btn));
    }
    table.append(el("thead", {}, head));

    const body = el("tbody");
    for (const r of rows) {
      const tr = el("tr", { class: state.selected.has(r.source_row) ? "selected" : "" });
      const box = el("input", { type: "checkbox", "aria-label": `Select transaction ${r.rank}` });
      box.checked = state.selected.has(r.source_row);
      box.addEventListener("change", () => {
        box.checked ? state.selected.add(r.source_row) : state.selected.delete(r.source_row);
        drawTable();
      });
      tr.append(el("td", { class: "sel" }, box));
      for (const c of COLS) tr.append(c.cell(r));
      body.append(tr);
    }
    table.append(body);

    const shownNote = state.flagged.length < state.total
      ? `Showing the ${fmtInt(state.flagged.length)} most unusual of ${fmtInt(state.total)} flagged. Download the report for the rest.`
      : `${fmtInt(state.total)} flagged, most unusual first.`;
    $("table-caption").textContent = state.query ? `${fmtInt(rows.length)} of ${fmtInt(state.flagged.length)} match. ${shownNote}` : shownNote;
    const n = state.selected.size;
    $("export-selected").disabled = n === 0;
    $("export-selected").textContent = n ? `Export selected (${fmtInt(n)})` : "Export selected";
  }

  /* CSV built in the browser for the rows a reviewer ticked. Cells starting with = + - @ are neutralised so a
     spreadsheet will not run them as formulas. */
  function csvCell(v) {
    let s = v == null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s))) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  function exportSelected() {
    const rows = state.flagged.filter((r) => state.selected.has(r.source_row));
    const lines = [EXPORT_COLS.join(",")].concat(rows.map((r) => EXPORT_COLS.map((c) => csvCell(r[c])).join(",")));
    const url = URL.createObjectURL(new Blob([lines.join("\r\n") + "\r\n"], { type: "text/csv" }));
    const a = el("a", { href: url, download: "selected_transactions.csv" });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ---------- groups and cleaning ---------- */
  function renderGroups(s) {
    const table = $("group-table");
    clear(table);
    const cols = [["cluster", "Group"], ["transactions", "Transactions"], ["share", "Share"], ["median_amount", "Median amount"],
      ["top_category", "Top category"], ["night_share", "Night share"], ["rare_pattern", "Rare pattern"]];
    const head = el("tr");
    for (const [, l] of cols) head.append(el("th", { scope: "col", text: l }));
    table.append(el("thead", {}, head));
    const body = el("tbody");
    for (const row of s.cluster_profile) {
      const tr = el("tr");
      for (const [k] of cols) {
        let v = row[k];
        if (k === "share" || k === "night_share") v = v == null ? "" : `${fmt(v * 100, 1)}%`;
        else if (k === "median_amount") v = v == null ? "" : fmt(v);
        else if (k === "rare_pattern") v = v ? "Yes" : "No";
        tr.append(el("td", { text: v == null ? "" : String(v) }));
      }
      body.append(tr);
    }
    table.append(body);
    $("features").textContent = `Signals used: ${s.features.join(", ")}.`;
  }
  function renderCleaning(s, used) {
    const rep = s.cleaning || {};
    const list = $("cleaning-list");
    clear(list);
    const lines = [`${fmtInt(rep.rows_in || 0)} rows in, ${fmtInt(rep.rows_out || 0)} used.`];
    for (const [reason, n] of Object.entries(rep.removed || {})) if (n) lines.push(`Removed ${fmtInt(n)} for: ${reason}.`);
    for (const note of rep.notes || []) lines.push(note);
    for (const l of lines) list.append(el("li", { text: l }));
    $("columns-used").textContent = "Columns used: " + Object.entries(used).map(([r, c]) => `${r} = ${c}`).join(", ") + ".";
  }

  /* ---------- charts (hand-made SVG) ---------- */
  function barChart(host, title, labels, values, { width = 520, horizontal = false, threshold = null, xLabels = null, caption = "" } = {}) {
    clear(host);
    host.append(el("figcaption", { text: title }));
    if (!values.length) { host.append(el("p", { class: "muted", text: "Nothing to show." })); return; }
    const W = width, H = horizontal ? 30 + values.length * 26 : Math.round(width / 2);
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": title });
    const max = Math.max(...values, 1);
    if (horizontal) {
      const left = 130, right = 40, rowH = 26;
      values.forEach((v, i) => {
        const w = (W - left - right) * (v / max);
        const y = 10 + i * rowH;
        svg.append(svgEl("text", { x: left - 6, y: y + 15, "text-anchor": "end", class: "tick" }, labels[i].length > 20 ? labels[i].slice(0, 19) + "…" : labels[i]));
        svg.append(svgEl("rect", { x: left, y, width: Math.max(w, 1), height: 18, rx: 3, class: "bar-rect strong" }));
        svg.append(svgEl("text", { x: left + w + 4, y: y + 14, class: "tick" }, String(v)));
      });
    } else {
      const l = 36, r = 8, t = 14, b = 34;
      const bw = (W - l - r) / values.length;
      svg.append(svgEl("line", { x1: l, y1: H - b, x2: W - r, y2: H - b, class: "axis" }));
      svg.append(svgEl("text", { x: l - 4, y: t + 4, "text-anchor": "end", class: "tick" }, fmtInt(max)));
      svg.append(svgEl("text", { x: l - 4, y: H - b, "text-anchor": "end", class: "tick" }, "0"));
      const every = Math.ceil(values.length / 6);
      values.forEach((v, i) => {
        const h = (H - t - b) * (v / max);
        const x = l + i * bw;
        const strong = threshold !== null && labels[i] >= threshold;
        svg.append(svgEl("rect", { x: x + 1, y: H - b - h, width: Math.max(bw - 2, 1), height: h, class: strong ? "bar-rect strong" : "bar-rect" }));
        if (xLabels && i % every === 0) svg.append(svgEl("text", { x: x + bw / 2, y: H - b + 14, "text-anchor": "middle", class: "tick" }, xLabels[i]));
      });
      if (threshold !== null) {
        const lo = labels[0], hi = labels[labels.length - 1] + (labels[1] - labels[0]);
        const x = l + ((threshold - lo) / (hi - lo)) * (W - l - r);
        if (x >= l && x <= W - r) svg.append(svgEl("line", { x1: x, y1: t, x2: x, y2: H - b, class: "thresh" }));
      }
    }
    host.append(svg);
    if (caption) host.append(el("p", { class: "muted small", text: caption }));
  }
  function renderCharts(data) {
    const c = data.charts;
    const h = c.score_histogram;
    const starts = h.bin_edges.slice(0, -1);
    const flagged = data.rows.filter((r) => r.flagged).map((r) => r.anomaly_score);
    const threshold = flagged.length ? Math.min(...flagged) : null;
    barChart($("chart-hist"), "How unusual are the transactions?", starts, h.counts,
      { width: 900, threshold, xLabels: starts.map((v) => fmt(v, 1)),
        caption: "Score, higher means more unusual. Dark bars and the dashed line show what is flagged. The last bar includes everything above it." });
    const cats = c.flagged_by_category;
    barChart($("chart-cat"), "Flagged by category", cats.map((x) => String(x.category)), cats.map((x) => x.flagged), { horizontal: true });
    const months = c.flagged_by_month;
    barChart($("chart-month"), "Flagged per month", months.map((x) => x.month), months.map((x) => x.flagged),
      { xLabels: months.map((x) => String(x.month)) });
  }

  /* ---------- sensitivity slider ---------- */
  function onSlider() {
    $("rate-out").textContent = `${$("rate").value}%`;
    clearTimeout(state.timer);
    state.timer = setTimeout(refetch, 300);
  }
  async function refetch() {
    if (!state.run) return;
    if (state.ctrl) state.ctrl.abort();
    state.ctrl = new AbortController();
    const rate = $("rate").value / 100;
    try {
      const data = await (await call(`/runs/${state.run}?flag_rate=${rate}&limit=${LIMIT}`, { signal: state.ctrl.signal })).json();
      const keep = new Set(data.rows.map((r) => r.source_row));
      for (const id of [...state.selected]) if (!keep.has(id)) state.selected.delete(id);
      showResults(data);
      banner("");
    } catch (err) {
      if (err.name === "AbortError") return;
      banner(err.status === 404 ? "This result has expired. Upload the file again to re-run it." : err.message);
    }
  }

  /* ---------- one transaction ---------- */
  async function checkOne(e) {
    e.preventDefault();
    const out = $("single-out");
    const amount = parseFloat($("s-amount").value);
    const date = $("s-date").value;
    if (!(amount > 0) || !date) {
      out.className = "notice error"; out.textContent = "Enter an amount above zero and a date."; out.hidden = false; return;
    }
    const body = { run_id: state.run, amount, date: `${date}T12:00:00` };
    for (const [key, id] of [["category", "s-category"], ["merchant", "s-merchant"], ["card", "s-card"]]) {
      const v = $(id).value.trim();
      if (v) body[key] = v;
    }
    try {
      const r = await (await call("/score/transaction", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      })).json();
      out.className = "notice " + (r.would_be_flagged ? "error" : "ok");
      out.textContent = `${r.would_be_flagged ? "Would be flagged" : "Looks normal"}. More unusual than ${fmt(r.risk_percentile, 1)}% of the file's transactions. ${r.would_be_flagged && r.reason ? r.reason : ""}`;
    } catch (err) {
      out.className = "notice error";
      out.textContent = err.status === 404 ? "This result has expired. Upload the file again." : err.message;
    }
    out.hidden = false;
  }

  /* ---------- start ---------- */
  async function init() {
    document.querySelectorAll(".nav-item").forEach((b) => b.addEventListener("click", () => { if (!b.disabled) showView(b.dataset.view); }));
    $("s-date").value = new Date().toISOString().slice(0, 10);
    const input = $("file");
    input.addEventListener("change", () => onFile(input.files[0]));
    const drop = $("drop");
    for (const ev of ["dragenter", "dragover"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); });
    for (const ev of ["dragleave", "drop"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); });
    drop.addEventListener("drop", (e) => onFile(e.dataTransfer.files[0]));
    $("run").addEventListener("click", run);
    $("rate").addEventListener("input", onSlider);
    $("single").addEventListener("submit", checkOne);
    $("export-selected").addEventListener("click", exportSelected);
    $("table-search").addEventListener("input", (e) => { state.query = e.target.value; drawTable(); });
    document.addEventListener("keydown", (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
      if (e.key === "/" && !typing && state.run) { e.preventDefault(); showView("transactions"); $("table-search").focus(); }
    });
    showView("upload");
    try { await call("/health"); } catch (err) { banner(err.message); }
  }
  init();
})();