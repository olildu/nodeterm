/* Tracker. Data is window.TRACKER from data.js, re-read every few
   seconds so the page follows the work without a reload. State is in the hash. */
(function () {
  "use strict";

  var STATUS = {
    passed: { label: "Idle", icon: "pass", cls: "st-pass" },
    running: { label: "Working", icon: "running", cls: "st-diff", spin: true },
    checking: { label: "Usage limit", icon: "check", cls: "st-diff" },
    blocked: { label: "Needs you", icon: "error", cls: "st-error" },
    waiting: { label: "Stopped", icon: "manual", cls: "st-manual-only" }
  };
  var ORDER = ["blocked", "running", "checking", "passed", "waiting"];

  var D = window.TRACKER || { stages: [], log: [], groups: [] };
  var S = { v: "overview", g: "", q: "" };

  function $(sel) { return document.querySelector(sel); }
  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function icon(name, extra) {
    return '<svg class="ic' + (extra ? " " + extra : "") + '" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
  }
  function stMark(status, withLabel) {
    var m = STATUS[status] || STATUS.waiting;
    return '<span class="st ' + m.cls + '" title="' + esc(m.label) + '">' + icon(m.icon, m.spin ? "spin" : "") +
      (withLabel ? '<span class="st-label">' + esc(m.label) + "</span>" : '<span class="sr">' + esc(m.label) + "</span>") + "</span>";
  }

  function readHash() {
    var p = new URLSearchParams(location.hash.slice(1));
    S.v = p.get("v") === "log" ? "log" : p.get("v") === "screens" ? "screens" : "overview";
    S.g = p.get("g") || "";
    S.q = p.get("q") || "";
  }
  function writeHash(push) {
    var p = new URLSearchParams();
    p.set("v", S.v);
    if (S.g) p.set("g", S.g);
    if (S.q) p.set("q", S.q);
    var next = "#" + p.toString();
    if (next === location.hash) return;
    if (push) history.pushState(null, "", next); else history.replaceState(null, "", next);
  }

  function matches(text) {
    return !S.q || String(text).toLowerCase().indexOf(S.q.toLowerCase()) !== -1;
  }
  function stages() {
    return (D.stages || []).filter(function (s) {
      return (!S.g || s.group === S.g) && matches([s.id, s.name, s.group, s.model, s.note].join(" "));
    });
  }
  function countBy(list) {
    var by = {};
    list.forEach(function (s) { by[s.status] = (by[s.status] || 0) + 1; });
    return by;
  }

  function renderSide() {
    var all = D.stages || [];
    var views = [
      { v: "overview", label: "Agents", icon: "overview", n: all.length },
      { v: "log", label: "Activity", icon: "film", n: (D.log || []).length },
      { v: "screens", label: "Screens", icon: "running", n: (D.stages || []).length }
    ];
    $("#viewNav").innerHTML = views.map(function (x) {
      return '<li><button type="button" class="row-btn" data-view="' + x.v + '" aria-current="' + (S.v === x.v) + '">' +
        icon(x.icon) + '<span class="grow">' + x.label + '</span><span class="n mono">' + x.n + "</span></button></li>";
    }).join("");
    // The side nav is hidden at phone width; this row of view buttons replaces it there.
    $("#phoneViews").innerHTML = views.map(function (x) {
      return '<button type="button" data-view="' + x.v + '" aria-pressed="' + (S.v === x.v) + '">' + x.label + "</button>";
    }).join("");

    var rows = ['<li><button type="button" class="row-btn" data-group="" aria-current="' + (!S.g) +
      '"><span class="grow">All tabs</span><span class="n mono">' + all.length + "</span></button></li>"];
    (D.groups || []).forEach(function (g) {
      var mine = all.filter(function (s) { return s.group === g; });
      var by = countBy(mine);
      var flags = "";
      if (by.blocked) flags += '<span class="flag st-error">' + icon("error") + by.blocked + "</span>";
      if (by.running || by.checking) flags += '<span class="flag st-diff">' + icon("running") + ((by.running || 0) + (by.checking || 0)) + "</span>";
      var done = by.passed || 0;
      rows.push('<li><button type="button" class="row-btn" data-group="' + esc(g) + '" aria-current="' + (S.g === g) +
        '"><span class="grow">' + esc(g) + '</span><span class="flow-flags">' + flags +
        '</span><span class="n mono">' + done + "/" + mine.length + "</span></button></li>");
    });
    $("#groupList").innerHTML = rows.join("");
    // Top-bar tab picker: the same filter as the side list, reachable at phone width too.
    $("#tabSeg").innerHTML = $("#phoneTabs").innerHTML = ['<button type="button" data-group="" aria-pressed="' + (!S.g) + '">All</button>']
      .concat((D.groups || []).map(function (g) {
        return '<button type="button" data-group="' + esc(g) + '" aria-pressed="' + (S.g === g) + '">' + esc(g) + "</button>";
      })).join("");
    $("#groupTotal").textContent = (D.groups || []).length;
  }

  function stageRow(s) {
    return '<li><div class="srow stage is-' + esc(s.status) + '">' + stMark(s.status) +
      '<span class="name"><span class="mono">' + esc(s.id) + "</span>" + esc(s.name) + "</span>" +
      '<span class="model dim">' + esc(s.model || "") + "</span>" +
      '<span class="note">' + esc(s.note || "") + "</span></div></li>";
  }

  function renderOverview() {
    var all = D.stages || [];
    var by = countBy(all);
    var done = by.passed || 0;
    var pct = all.length ? Math.round((done / all.length) * 100) : 0;
    var nowCls = D.state === "blocked" ? " is-blocked" : D.state === "done" ? " is-done" : "";

    var counts = ORDER.map(function (k) {
      var n = by[k] || 0;
      return '<div class="count-btn"><span class="num">' + n + "</span>" + stMark(k, true) + "</div>";
    }).join("") + '<div class="count-btn"><span class="num">' + all.length +
      '</span><span class="st"><span class="st-label">All agents</span></span></div>';

    var list = stages();
    var groups = (D.groups || []).filter(function (g) { return list.some(function (s) { return s.group === g; }); });
    var sections = groups.map(function (g) {
      var mine = list.filter(function (s) { return s.group === g; });
      var gDone = mine.filter(function (s) { return s.status === "passed"; }).length;
      return '<section class="section"><div class="section-head"><h2>' + esc(g) + '</h2><span class="count">' +
        gDone + " of " + mine.length + '</span></div><div class="card"><ul class="rows">' +
        mine.map(stageRow).join("") + "</ul></div></section>";
    }).join("");
    if (!list.length) sections = '<section class="section"><div class="card"><p class="empty">No agent matches. Press Esc to clear.</p></div></section>';

    var facts = (D.facts || []).map(function (f) {
      return "<dt>" + esc(f[0]) + '</dt><dd class="' + (f[2] ? "mono" : "") + '">' + esc(f[1]) + "</dd>";
    });
    var half = Math.ceil(facts.length / 2);

    $("#main").innerHTML = '<div class="page">' +
      '<div class="ov-head"><div><p class="eyebrow">Overview</p><h1>' + esc(D.title) + '</h1><p class="lede">' + esc(D.lede) + "</p></div></div>" +
      '<div class="card now' + nowCls + '"><p class="eyebrow">' + esc(D.phase) + "</p><h2>" + esc(D.now) + "</h2><p>" + esc(D.next || "") +
      '</p><div class="meter" role="img" aria-label="' + done + " of " + all.length + ' agents idle"><i style="width:' + pct + '%"></i></div></div>' +
      '<div class="card counts c6">' + counts + "</div>" +
      '<div class="card builds"><div class="build"><h3>Tonight</h3><dl class="kv">' + facts.slice(0, half).join("") +
      '</dl></div><div class="build"><h3>The box</h3><dl class="kv">' + facts.slice(half).join("") + "</dl></div></div>" +
      sections + "</div>";
  }

  // ---- Screens: each agent's terminal as it is now, from screens.json (read only while viewed) ----
  var SCR = { data: null, timer: null, err: "" };
  function loadScreens() {
    fetch("screens.json?t=" + Date.now(), { credentials: "same-origin" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (j) { SCR.data = j; SCR.err = ""; if (S.v === "screens") renderScreens(); })
      .catch(function (e) { SCR.err = String(e.message || e); if (S.v === "screens") renderScreens(); });
  }
  function screensTimer(on) {
    if (on && !SCR.timer) { loadScreens(); SCR.timer = setInterval(function () { if (!document.hidden) loadScreens(); }, 3000); }
    if (!on && SCR.timer) { clearInterval(SCR.timer); SCR.timer = null; }
  }
  function renderScreens() {
    var list = (SCR.data && SCR.data.agents) || [];
    list = list.filter(function (a) { return (!S.g || a.group === S.g) && matches([a.title, a.tab, a.text].join(" ")); });
    var body = list.length ? list.map(function (a) {
      return '<section class="section"><div class="section-head"><h2>' + esc(a.title) + '</h2><span class="count">' +
        esc(a.tab) + " · " + esc(a.state) + '</span></div><div class="card screen-card"><pre class="screen">' +
        esc(a.text || "(empty)") + "</pre></div></section>";
    }).join("") : '<section class="section"><div class="card"><p class="empty">' +
      (SCR.err ? "Could not read the screens (" + esc(SCR.err) + ")." : SCR.data ? "No agent is on the box right now." : "Reading the screens…") +
      "</p></div></section>";
    $("#main").innerHTML = '<div class="page"><p class="eyebrow">Screens</p><h1>' + esc(S.g || "What each agent shows now") +
      '</h1><p class="lede">Each agent\'s terminal on the box, refreshed every 3 seconds while this view is open' +
      (SCR.data ? " · read " + esc(SCR.data.at) : "") + ".</p>" + body + "</div>";
  }

  function renderLog() {
    var rows = (D.log || []).slice().reverse().filter(function (e) {
      if (S.g) {
        var st = (D.stages || []).find(function (s) { return s.id === e.stage; });
        if (!st || st.group !== S.g) return false;
      }
      return matches([e.t, e.stage, e.text].join(" "));
    });
    var body = rows.length ? '<ul class="rows">' + rows.map(function (e) {
      return '<li><div class="logrow"><span class="mono dim">' + esc(e.t) + '</span><span class="tag">' + esc(e.stage || "box") +
        '</span><span class="what">' + esc(e.text) + "</span></div></li>";
    }).join("") + "</ul>" : '<p class="empty">Nothing recorded for this filter.</p>';
    $("#main").innerHTML = '<div class="page"><p class="eyebrow">Activity</p><h1>' + esc(S.g || "Everything done so far") +
      '</h1><p class="lede">Newest first. One line per action, written when the action finishes.</p>' +
      '<section class="section"><div class="card">' + body + "</div></section></div>";
  }

  function render() {
    renderSide();
    screensTimer(S.v === "screens");
    if (S.v === "log") renderLog(); else if (S.v === "screens") renderScreens(); else renderOverview();
    $("#updated").textContent = D.updated ? "Updated " + D.updated : "";
    $("#brandSub").textContent = D.box || "";
    document.title = (D.state === "blocked" ? "BLOCKED · " : "") + (D.title || "Tracker");
  }

  // ---- Interaction: one delegated click handler keyed on data-* ----
  document.addEventListener("click", function (ev) {
    var el = ev.target.closest("[data-view],[data-group]");
    if (!el) return;
    if (el.hasAttribute("data-view")) S.v = el.getAttribute("data-view");
    if (el.hasAttribute("data-group")) S.g = el.getAttribute("data-group");
    writeHash(true);
    render();
  });
  var search = $("#search");
  search.addEventListener("input", function () { S.q = search.value; writeHash(false); render(); });
  document.addEventListener("keydown", function (ev) {
    var typing = ev.target === search;
    if (ev.key === "/" && !typing) { ev.preventDefault(); search.focus(); return; }
    if (ev.key === "Escape") {
      if (typing && search.value) { search.value = ""; S.q = ""; } else { S.g = ""; S.q = ""; search.value = ""; search.blur(); }
      writeHash(false); render(); return;
    }
    if (typing) return;
    if (ev.key === "1") { S.v = "overview"; writeHash(true); render(); }
    if (ev.key === "2") { S.v = "log"; writeHash(true); render(); }
    if (ev.key === "3") { S.v = "screens"; writeHash(true); render(); }
  });
  window.addEventListener("popstate", function () { readHash(); search.value = S.q; render(); });

  // ---- Theme: system -> light -> dark, per viewer ----
  var theme = "system";
  try { theme = localStorage.getItem("qa-theme") || "system"; } catch (_) { /* storage blocked */ }
  function applyTheme() {
    if (theme === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", theme);
    var btn = $("#themeBtn");
    btn.setAttribute("aria-label", "Theme: " + theme);
    btn.innerHTML = icon(theme === "system" ? "auto" : theme === "light" ? "sun" : "moon");
  }
  $("#themeBtn").addEventListener("click", function () {
    theme = theme === "system" ? "light" : theme === "light" ? "dark" : "system";
    try { localStorage.setItem("qa-theme", theme); } catch (_) { /* storage blocked */ }
    applyTheme();
  });

  // ---- Live data: re-read data.js; render only when it changed ----
  function poll() {
    var tag = document.createElement("script");
    tag.src = "data.js?t=" + Date.now();
    tag.onload = function () {
      tag.remove();
      var next = window.TRACKER;
      if (next && next.updated !== D.updated) { D = next; render(); }
    };
    tag.onerror = function () { tag.remove(); };
    document.body.appendChild(tag);
  }

  readHash();
  search.value = S.q;
  applyTheme();
  render();
  setInterval(poll, 4000);
})();
