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
  const COLS = [
    ["rank", "Rank", true], ["date", "Date", false], ["amount", "Amount", true], ["category", "Category", false],
    ["merchant", "Merchant", false], ["card", "Card", false], ["anomaly_score", "Score", true],
    ["risk_percentile", "Percentile", true], ["reason", "Why it was flagged", false],
  ];

  const $ = (id) => document.getElementById(id);
  const state = { file: null, detected: null, required: [], run: null, rows: [], sort: { key: "rank", dir: 1 }, ctrl: null, timer: null };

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
      throw new Error("Cannot reach the server. Is it running?");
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

  /* ---------- 1. upload ---------- */
  async function onFile(file) {
    banner("");
    if (!file) return;
    if (!/\.csv$/i.test(file.name)) { banner("Please choose a .csv file."); return; }
    state.file = file;
    $("drop-title").textContent = `${file.name} (${(file.size / 1024 / 1024).toFixed(1)} MB)`;
    $("results").hidden = true;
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
    const roles = [...data.required_roles, ...data.optional_roles];
    for (const role of roles) {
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
    const btn = $("run");
    btn.disabled = true;
    $("run-status").textContent = "Learning what is normal in your file. Large files can take a minute...";
    const form = new FormData();
    form.append("file", state.file);
    form.append("flag_rate", String($("rate").value / 100));
    form.append("limit", String(LIMIT));
    const ov = overrides();
    if (ov) form.append("columns", JSON.stringify(ov));
    try {
      const data = await (await call("/score", { method: "POST", body: form })).json();
      showResults(data);
      $("run-status").textContent = "Done.";
      $("results").hidden = false;
      $("results").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    } catch (err) {
      $("run-status").textContent = "";
      banner(err.message);
    } finally {
      updateRunButton();
    }
  }

  /* ---------- 3. results ---------- */
  function showResults(data) {
    state.run = data.run_id;
    state.rows = data.rows;
    $("rate").value = Math.round(data.flag_rate * 100);
    $("rate-out").textContent = `${$("rate").value}%`;
    const s = data.summary;
    const metrics = [
      ["Transactions analysed", fmtInt(s.transactions_used)],
      ["Flagged", fmtInt(data.flagged_count)],
      ["Behaviour groups", String(s.clusters)],
      ["Group separation", fmt(s.silhouette, 2)],
    ];
    const dl = $("metrics");
    clear(dl);
    for (const [k, v] of metrics) dl.append(el("div", {}, el("dt", { text: k }), el("dd", { text: v })));

    renderTable(data);
    renderCharts(data);
    renderGroups(s);
    renderCleaning(s, data.columns);
    const rate = data.flag_rate;
    $("dl-flagged").href = `${API}/runs/${state.run}/report.csv?flag_rate=${rate}&flagged_only=true`;
    $("dl-all").href = `${API}/runs/${state.run}/report.csv?flag_rate=${rate}&flagged_only=false`;
    $("single-out").hidden = true;
  }

  function renderTable(data) {
    const flagged = data.rows.filter((r) => r.flagged);
    state.flagged = flagged;
    $("table-caption").textContent = flagged.length < data.flagged_count
      ? `Showing the ${fmtInt(flagged.length)} most unusual of ${fmtInt(data.flagged_count)} flagged. Download the report for the rest.`
      : `${fmtInt(flagged.length)} flagged transactions, most unusual first. Click a column heading to sort.`;
    drawTable();
  }

  function drawTable() {
    const table = $("flag-table");
    clear(table);
    const { key, dir } = state.sort;
    const rows = [...state.flagged].sort((a, b) => {
      const x = a[key], y = b[key];
      if (x == null) return 1;
      if (y == null) return -1;
      return (typeof x === "number" ? x - y : String(x).localeCompare(String(y))) * dir;
    });
    const head = el("tr");
    for (const [k, label, num] of COLS) {
      const btn = el("button", { type: "button", text: label + (k === key ? (dir > 0 ? " ▲" : " ▼") : "") });
      btn.addEventListener("click", () => {
        state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : 1 };
        drawTable();
      });
      const th = el("th", { scope: "col", class: num ? "num" : "", "aria-sort": k === key ? (dir > 0 ? "ascending" : "descending") : "none" }, btn);
      head.append(th);
    }
    table.append(el("thead", {}, head));
    const body = el("tbody");
    for (const r of rows) {
      const tr = el("tr");
      for (const [k, , num] of COLS) {
        let v = r[k];
        if (k === "date" && v) v = String(v).replace("T", " ").slice(0, 16);
        else if (k === "amount" || k === "anomaly_score" || k === "risk_percentile") v = v == null ? "" : fmt(v);
        tr.append(el("td", { text: v == null ? "" : String(v), class: k === "reason" ? "reason" : num ? "num" : "" }));
      }
      body.append(tr);
    }
    table.append(body);
  }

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
        svg.append(svgEl("rect", { x: left, y, width: Math.max(w, 1), height: 18, class: "bar strong" }));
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
        svg.append(svgEl("rect", { x: x + 1, y: H - b - h, width: Math.max(bw - 2, 1), height: h, class: strong ? "bar strong" : "bar" }));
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
    const threshold = flagged.length && data.flagged_count <= data.rows.length ? Math.min(...flagged) : null;
    barChart($("chart-hist"), "How unusual are the transactions?", starts, h.counts,
      { width: 900, threshold, xLabels: starts.map((v) => fmt(v, 1)),
        caption: "Score (higher = more unusual). Dark bars and the dashed line show what is flagged. The far right bar includes everything above it." });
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
      showResults(data);
      banner("");
    } catch (err) {
      if (err.name === "AbortError") return;
      banner(err.status === 404 ? "This result has expired. Upload the file again to re-run it." : err.message);
    }
  }

  /* ---------- tabs ---------- */
  function setupTabs() {
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    const select = (tab, focus) => {
      for (const t of tabs) {
        const on = t === tab;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        $(t.getAttribute("aria-controls")).hidden = !on;
      }
      if (focus) tab.focus();
    };
    tabs.forEach((t, i) => {
      t.addEventListener("click", () => select(t, false));
      t.addEventListener("keydown", (e) => {
        const move = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
        if (move) { e.preventDefault(); select(tabs[(i + move + tabs.length) % tabs.length], true); }
        if (e.key === "Home") { e.preventDefault(); select(tabs[0], true); }
        if (e.key === "End") { e.preventDefault(); select(tabs[tabs.length - 1], true); }
      });
    });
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
    setupTabs();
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
    try { await call("/health"); } catch (err) { banner(err.message); }
  }
  init();
})();
