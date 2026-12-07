// SC checkpoint: at a key point in the lesson the teacher picks one of the lesson's success criteria and
// opens a short, timed checkpoint. Students rate themselves Red / Amber / Green against it and (by default)
// write one sentence in their own words. The projector shows a wall: who has sent while they write, then
// everyone's sentence with their name, grouped by RAG, so the class can go through them together.
// Sentences that miss the SC can be flagged "Revisit"; a quick RAG re-vote shows whether re-explaining helped.
//
// Data
//  sessions/{code}/cps/{id}  {sc, mode: 'rag+sentence'|'rag', dur, ext, round, parent, openedAt, status: open|revealed|closed,
//                             hide, wb: {R, A, G}, pos}      (students can read it: no answers in here)
//  sessions/{code}/cpNow     id of the current checkpoint;  sessions/{code}/cpWall  true = the wall is on the projector
//  cpvotes/{code}/{id}/{uid} {g: 'R'|'A'|'G', s: sentence, t}  each student writes their own, once, while open (see rules.js)
//  cpflags/{code}/{id}/{uid} 'revisit' | 'good'                teacher only
import { r, read, update, set, serverTimestamp } from "./fb.js";
import { esc } from "./ui.js";

export const CP_GRACE_MS = 20000;   // answers sent up to 20 s after the timer still count (shown as late)
export const RAG = {
  R: { name: "Red", say: "Not yet — I need help", col: "#d64545" },
  A: { name: "Amber", say: "Getting there — not sure yet", col: "#e8a317" },
  G: { name: "Green", say: "I’ve got it — I could explain it", col: "#1f9d55" },
};
const ORDER = ["R", "A", "G"];

/* ---------------- success criteria from the deck ---------------- */
/** The lesson's success criteria, read from the deck's Learning objectives slide
 *  ("Success criteria — by the end I can…" followed by one row per criterion). */
export function scFromDeckHtml(html) {
  if (!html) return [];
  const doc = new DOMParser().parseFromString(String(html), "text/html");
  const out = [];
  const clean = (t) => String(t || "").replace(/\s+/g, " ").replace(/^[\s✓✔•\-–*0-9.)]+/, "").trim();
  const heads = [...doc.querySelectorAll("p, h1, h2, h3, h4, h5, div, span, b, strong")]
    .filter((el) => /success criteria/i.test(el.textContent || "") && (el.textContent || "").length < 90);
  heads.forEach((h) => {
    // the rows usually follow the heading as its next sibling(s) (or the heading's parent's next sibling)
    let box = h.nextElementSibling;
    if (!box && h.parentElement) box = h.parentElement.nextElementSibling;
    for (let tries = 0; box && tries < 3; tries++, box = box.nextElementSibling) {
      let items = [...box.querySelectorAll("li, p")].map((x) => clean(x.textContent)).filter(Boolean);
      if (!items.length && box.children.length) items = [...box.children].map((x) => clean(x.textContent)).filter(Boolean);
      if (!items.length && /^(li|p)$/i.test(box.tagName)) items = [clean(box.textContent)].filter(Boolean);
      if (items.length) { items.forEach((t) => { if (t.length >= 6 && t.length <= 200 && !out.includes(t)) out.push(t); }); break; }
    }
  });
  return out.slice(0, 10);
}
const scCache = {};
export async function lessonSc(lesson) {
  if (!lesson) return [];
  if (scCache[lesson.id]) return scCache[lesson.id];
  let list = [];
  if (Array.isArray(lesson.sc) && lesson.sc.length) list = lesson.sc.slice();
  else if (lesson.kind === "html") { try { list = scFromDeckHtml(await read(`decks/${lesson.id}`)); } catch (e) { list = []; } }
  scCache[lesson.id] = list;
  return list;
}

/** Key words of a success criterion, offered to students as tap-to-add chips (nudges them towards SC wording). */
const STOP = new Set(("can able about after also and any are because been before being between both but by can't could does doing " +
  "each explain describe identify state give define compare calculate show understand know list outline suggest write draw complete " +
  "from have into its it's just make more most much must need needs only other our out over own same should some such than that the " +
  "their them then there these they this those through using use uses used very what when where which while who why will with would " +
  "your you many sort sorts part parts problem problems name names thing things correct correctly accurately clearly simple given different way ways work find choose justify").split(" "));
export function scWords(sc) {
  const out = [];
  String(sc || "").replace(/[“”"'’()[\],.;:!?]/g, " ").split(/\s+/).forEach((w) => {
    const acr = /^[A-Z0-9]{2,6}s?$/.test(w), l = w.toLowerCase().replace(/^i$/, "");
    if (!l || STOP.has(l) || (!acr && l.length < 4)) return;
    const k = acr ? w : l;
    if (!out.some((x) => x.toLowerCase() === k.toLowerCase())) out.push(k);
  });
  return out.slice(0, 6);
}

/* ---------------- state ---------------- */
export const curCp = (s) => (s && s.cpNow && s.cps && s.cps[s.cpNow] ? { id: s.cpNow, ...s.cps[s.cpNow] } : null);
export const hidden = (cp) => !!(cp && cp.hide);
/** ms left on the checkpoint timer (negative once it has run out); null before the server time arrives. */
export function cpLeft(cp, offset = 0) {
  if (!cp || typeof cp.openedAt !== "number") return null;
  return cp.openedAt + ((+cp.dur || 75) + (+cp.ext || 0)) * 1000 - (Date.now() + offset);
}
/** Students may still send (open, and within the grace period). */
export const cpAcceptsAnswers = (cp, offset = 0) => !!cp && cp.status === "open" && (cpLeft(cp, offset) ?? 1) > -CP_GRACE_MS;
/** The wall shows sentences once time is up or the teacher reveals them. */
export const cpRevealed = (cp, offset = 0) => !!cp && (cp.status !== "open" || (cpLeft(cp, offset) ?? 1) <= 0);
export const fmtLeft = (ms) => { const s = Math.max(0, Math.ceil((ms || 0) / 1000)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };

/** Counts for a checkpoint: device answers + whiteboard tallies. */
export function cpCounts(cp, votes) {
  const c = { R: 0, A: 0, G: 0 };
  Object.values(votes || {}).forEach((v) => { if (v && c[v.g] !== undefined) c[v.g]++; });
  const wb = (cp && cp.wb) || {};
  return { dev: { ...c }, wb: { R: +wb.R || 0, A: +wb.A || 0, G: +wb.G || 0 }, all: { R: c.R + (+wb.R || 0), A: c.A + (+wb.A || 0), G: c.G + (+wb.G || 0) } };
}

/* ---------------- teacher actions ---------------- */
/** opts: {sc, dur, mode, parent, hide} — opening a checkpoint closes any other open one and puts the wall on the projector. */
export async function startCp(code, s, opts) {
  const id = "cp" + Date.now().toString(36);
  const parent = opts.parent && s.cps && s.cps[opts.parent] ? opts.parent : null;
  const p = parent ? s.cps[parent] : null;
  const u = {};
  const S = `sessions/${code}`;
  // the previous checkpoint (open or revealed) is finished when a new one starts
  if (s.cpNow && s.cps && s.cps[s.cpNow] && s.cps[s.cpNow].status !== "closed") u[`${S}/cps/${s.cpNow}/status`] = "closed";
  u[`${S}/cps/${id}`] = {
    sc: p ? p.sc : String(opts.sc || "").trim().slice(0, 300), mode: opts.mode === "rag" ? "rag" : "rag+sentence",
    dur: Math.max(15, Math.min(600, +opts.dur || 75)), ext: 0, round: p ? (+p.round || 1) + 1 : 1, parent: parent || null,
    openedAt: serverTimestamp(), status: "open", hide: opts.hide != null ? !!opts.hide : !!(p && p.hide), wb: { R: 0, A: 0, G: 0 },
    pos: typeof s.pos === "number" ? s.pos : -1,
  };
  u[`${S}/cpNow`] = id;
  u[`${S}/cpWall`] = true;
  await update(r("/"), u);
  return id;
}
export async function extendCp(code, cp, secs = 15) {
  const left = cpLeft(cp) ?? 0;
  // a timer that has already run out restarts from now (+secs), not from where it ran out
  const ext = (+cp.ext || 0) + secs + (left < 0 ? Math.ceil(-left / 1000) : 0);
  await update(r(`sessions/${code}/cps/${cp.id}`), { ext, status: "open" });
}
export const revealCp = (code, cp) => update(r(`sessions/${code}/cps/${cp.id}`), { status: "revealed" });
export async function endCp(code, cp) {
  const u = {};
  u[`sessions/${code}/cps/${cp.id}/status`] = "closed";
  u[`sessions/${code}/cpWall`] = false;
  await update(r("/"), u);
}
export const setWall = (code, on) => set(r(`sessions/${code}/cpWall`), !!on);
export const setHide = (code, cp, on) => set(r(`sessions/${code}/cps/${cp.id}/hide`), !!on);
export const bumpWb = (code, cp, k, d) => set(r(`sessions/${code}/cps/${cp.id}/wb/${k}`), Math.max(0, ((cp.wb && +cp.wb[k]) || 0) + d));
export const flagCp = (code, id, uid, flag) => set(r(`cpflags/${code}/${id}/${uid}`), flag || null);
export const revote = (code, s, cp) => startCp(code, s, { parent: cp.id, mode: "rag", dur: 30 });

/* ---------------- the wall (projector + teacher page) ---------------- */
/**
 * o: {cp, votes, flags, roster, parentCp, parentVotes, offset, joined, focus, compact}
 * Returns HTML. Buttons carry data-cp="action" (+ data-k / data-d / data-uid); cards carry data-cpcard="uid".
 */
export function wallHtml(o) {
  const cp = o.cp, votes = o.votes || {}, flags = o.flags || {}, roster = o.roster || {};
  const name = (uid) => (roster[uid] && roster[uid].n) || "Student";
  const hide = hidden(cp), rev = cpRevealed(cp, o.offset), left = cpLeft(cp, o.offset);
  const counts = cpCounts(cp, votes), all = counts.all, n = all.R + all.A + all.G, dev = Object.keys(votes).length;
  const bar = (c) => { const t = c.R + c.A + c.G; return `<div class="cp-bar">${ORDER.map((k) => (c[k] ? `<span style="width:${(100 * c[k]) / t}%;background:${RAG[k].col}"></span>` : "")).join("")}</div>`; };
  let compare = "";
  if (o.parentCp) {
    const pc = cpCounts(o.parentCp, o.parentVotes).all, pt = pc.R + pc.A + pc.G;
    const pg = pt ? Math.round((100 * pc.G) / pt) : 0, ng = n ? Math.round((100 * all.G) / n) : 0;
    compare = `<div class="cp-compare"><b>Before:</b> ${pc.R} R · ${pc.A} A · ${pc.G} G (${pg}% green) → <b>now:</b> ${all.R} R · ${all.A} A · ${all.G} G (${ng}% green)</div>`;
  }
  const byRag = { R: [], A: [], G: [] };
  Object.entries(votes).forEach(([uid, v]) => { if (v && byRag[v.g]) byRag[v.g].push({ uid, v }); });
  ORDER.forEach((k) => byRag[k].sort((a, b) => (a.v.t || 0) - (b.v.t || 0)));
  const late = (v) => typeof v.t === "number" && typeof cp.openedAt === "number" && v.t > cp.openedAt + ((+cp.dur || 75) + (+cp.ext || 0)) * 1000;
  const dot = (k) => `<i class="cp-dot" style="background:${RAG[k].col}"></i>`;
  let body;
  if (!rev && cp.mode !== "rag") {
    body = `<div class="cp-wait"><div class="kicker">${dev} sent · sentences stay hidden until time is up</div>
      <div class="cp-chips">${hide ? "" : Object.keys(votes).map((uid) => `<span>✓ ${esc(name(uid))}</span>`).join("")}</div></div>`;
  } else if (cp.mode === "rag") {
    body = `<div class="cp-cols">${ORDER.map((k) => `<div><div class="cp-colh">${dot(k)}${RAG[k].name} · ${all[k]}</div>
      ${hide ? "" : `<div class="cp-chips">${byRag[k].map((x) => `<span>${esc(name(x.uid))}</span>`).join("")}</div>`}</div>`).join("")}</div>`;
  } else {
    body = `<div class="cp-cols">${ORDER.map((k) => `<div><div class="cp-colh">${dot(k)}${RAG[k].name} · ${byRag[k].length}${counts.wb[k] ? ` <span class="muted small">+ ${counts.wb[k]} on whiteboards</span>` : ""}</div>
      ${byRag[k].map((x) => { const f = flags[x.uid] || ""; return `<div class="cp-card ${k} ${f}" data-cpcard="${esc(x.uid)}">
        <div class="cp-who">${hide ? `<span class="muted">Student</span>` : esc(name(x.uid))}${f === "revisit" ? `<span class="cp-tag rv">Revisit</span>` : f === "good" ? `<span class="cp-tag gd">Good example</span>` : ""}${late(x.v) ? `<span class="cp-tag">late</span>` : ""}</div>
        <div class="cp-txt">${esc(x.v.s || "—")}</div></div>`; }).join("")}</div>`).join("")}</div>`;
  }
  const open = cp.status === "open" && (left == null || left > 0);
  const tools = `<div class="cp-tools">
    ${cp.status === "open" ? `<button class="btn" data-cp="extend">+15 s</button>` : ""}
    ${open && cp.mode !== "rag" ? `<button class="btn accent" data-cp="reveal">Reveal now</button>` : ""}
    ${!open ? `<button class="btn accent" data-cp="revote">Re-vote (RAG, 0:30)</button>` : ""}
    <button class="btn" data-cp="hide">${hide ? "Show names" : "Hide names"}</button>
    <span class="cp-wbl">Whiteboards</span>${ORDER.map((k) => `<span class="cp-wb">${dot(k)}<button class="btn ghost" data-cp="wb" data-k="${k}" data-d="-1" aria-label="${RAG[k].name} minus one">−</button><b>${counts.wb[k]}</b><button class="btn ghost" data-cp="wb" data-k="${k}" data-d="1" aria-label="${RAG[k].name} plus one">+</button></span>`).join("")}
    <span class="spacer"></span>
    ${cp.status !== "closed" ? `<button class="btn" data-cp="end">End checkpoint</button>` : ""}
    <button class="btn ghost" data-cp="close">Close wall <kbd>K</kbd></button></div>`;
  const clock = `<div class="cp-clock"><div class="cp-n ${!open ? "over" : left != null && left < 15000 ? "warn" : ""}" id="cpclock">${cp.status !== "open" ? "Done" : left == null ? "" : left > 0 ? fmtLeft(left) : "Time!"}</div><div class="cp-in">${dev}${o.joined ? " / " + o.joined : ""} sent</div></div>`;
  let focus = "";
  if (o.focus && votes[o.focus] && rev) {
    const v = votes[o.focus], f = flags[o.focus] || "";
    focus = `<div class="cp-focus" data-cp="unfocus"><div class="cp-fbox">
      <div class="row"><span class="cp-tag" style="background:${RAG[v.g].col};color:#fff">${RAG[v.g].name}</span><b style="font-size:1.25rem">${hide ? "Student" : esc(name(o.focus))}</b></div>
      <div class="cp-ftxt">${esc(v.s || "—")}</div>
      <p class="muted small">Ask the class: Who can build on this? Does it match the success criterion? What's missing?</p>
      <div class="row"><button class="btn ${f === "revisit" ? "on" : ""}" data-cp="flag" data-uid="${esc(o.focus)}" data-k="revisit">Revisit</button>
      <button class="btn ${f === "good" ? "on" : ""}" data-cp="flag" data-uid="${esc(o.focus)}" data-k="good">Good example</button>
      <button class="btn ghost" data-cp="flag" data-uid="${esc(o.focus)}" data-k="">Clear</button><span class="spacer"></span><button class="btn primary" data-cp="unfocus">Close</button></div></div></div>`;
  }
  return `<div class="cp-wall ${o.compact ? "compact" : ""}">
    <div class="cp-top"><div class="cp-sc"><div class="kicker">SC checkpoint${+cp.round > 1 ? " · re-vote" : ""}</div><div class="cp-sct">${esc(cp.sc)}</div>
      ${bar(all)}<div class="cp-legend">${ORDER.map((k) => `<span>${dot(k)}${RAG[k].name} ${all[k]}</span>`).join("")}<span class="muted">${dev} on devices${counts.wb.R + counts.wb.A + counts.wb.G ? ` · ${counts.wb.R + counts.wb.A + counts.wb.G} on whiteboards` : ""}</span></div>${compare}</div>
      ${clock}${o.qr ? `<div class="cp-qr">${o.qr}<div>Scan to join</div></div>` : ""}</div>
    <div class="cp-body">${body}</div>${tools}${focus}</div>`;
}
export function paintCpClock(cp, offset) {
  const el = document.getElementById("cpclock"); if (!el || !cp) return;
  const left = cpLeft(cp, offset), open = cp.status === "open" && (left == null || left > 0);
  el.textContent = cp.status !== "open" ? "Done" : left == null ? "" : left > 0 ? fmtLeft(left) : "Time!";
  el.className = "cp-n " + (!open ? "over" : left != null && left < 15000 ? "warn" : "");
}

/**
 * Wire the wall's buttons (projector + teacher page share this). ctx: {code, getS, getVotes, setFocus, redraw, toast}
 */
export function wireWall(root, ctx) {
  root.onclick = async (e) => {
    const card = e.target.closest("[data-cpcard]");
    const b = e.target.closest("[data-cp]");
    const s = ctx.getS(), cp = curCp(s);
    if (!cp) return;
    if (card && !b) { ctx.setFocus(card.dataset.cpcard); return ctx.redraw(); }
    if (!b) return;
    if (b.classList.contains("cp-focus") && e.target !== b) return;   // clicks inside the enlarged card
    const a = b.dataset.cp;
    try {
      if (a === "unfocus") { ctx.setFocus(null); return ctx.redraw(); }
      if (a === "extend") await extendCp(ctx.code, cp, 15);
      if (a === "reveal") await revealCp(ctx.code, cp);
      if (a === "revote") await revote(ctx.code, s, cp);
      if (a === "hide") await setHide(ctx.code, cp, !hidden(cp));
      if (a === "wb") await bumpWb(ctx.code, cp, b.dataset.k, +b.dataset.d);
      if (a === "end") await endCp(ctx.code, cp);
      if (a === "close") await setWall(ctx.code, false);
      if (a === "flag") { await flagCp(ctx.code, cp.id, b.dataset.uid, b.dataset.k); ctx.setFocus(null); ctx.redraw(); }
    } catch (err) { if (ctx.toast) ctx.toast(err.message || String(err)); }
  };
}

/* ---------------- start dialog (teacher page) ---------------- */
/** A modal to choose the SC, time and mode. Resolves when started (or closed). */
export async function startDialog(code, s, lesson, toast) {
  const list = await lessonSc(lesson);
  const box = document.createElement("div");
  box.className = "cp-setup";
  let dur = 75, mode = "rag+sentence";
  box.innerHTML = `<div class="card stack cp-sbox"><div class="row"><h2 style="margin:0">SC checkpoint</h2><span class="spacer"></span><button class="btn ghost" data-x aria-label="Close">✕</button></div>
    <div><div class="kicker">Which success criterion are you checking?</div><div class="cp-sclist">
      ${list.map((t, i) => `<label><input type="radio" name="cpsc" value="${esc(t)}" ${i === 0 ? "checked" : ""}><span>${esc(t)}</span></label>`).join("")}
      <label><input type="radio" name="cpsc" value="__own" ${list.length ? "" : "checked"}><input type="text" id="cpOwn" maxlength="300" placeholder="Type a success criterion, e.g. I can describe how an interrupt is handled"></label></div>
      ${list.length ? "" : `<p class="small muted">No success criteria found on this deck's Learning objectives slide, so type one.</p>`}</div>
    <div class="row" style="gap:1.2rem;align-items:flex-start">
      <div><div class="kicker">Time</div><div class="cp-seg" data-g="dur">${[[60, "1:00"], [75, "1:15"], [90, "1:30"], [120, "2:00"]].map(([v, t]) => `<button class="btn ${v === dur ? "on" : ""}" data-v="${v}">${t}</button>`).join("")}</div></div>
      <div><div class="kicker">Students answer with</div><div class="cp-seg" data-g="mode">${[["rag+sentence", "RAG + sentence"], ["rag", "RAG only"]].map(([v, t]) => `<button class="btn ${v === mode ? "on" : ""}" data-v="${v}">${t}</button>`).join("")}</div></div></div>
    <label class="chk"><input type="checkbox" id="cpHide"> Hide names on the wall (e.g. when the lesson is being recorded)</label>
    <button class="btn accent" id="cpGo" style="min-height:52px">Start checkpoint</button></div>`;
  document.body.appendChild(box);
  return new Promise((resolve) => {
    const done = (v) => { box.remove(); document.removeEventListener("keydown", esc_); resolve(v); };
    const esc_ = (e) => { if (e.key === "Escape") done(null); };
    document.addEventListener("keydown", esc_);
    box.querySelector("[data-x]").onclick = () => done(null);
    box.onclick = (e) => { if (e.target === box) done(null); };
    box.querySelector("#cpOwn").onfocus = () => { box.querySelector('input[value="__own"]').checked = true; };
    box.querySelectorAll(".cp-seg").forEach((g) => g.querySelectorAll("button").forEach((b) => (b.onclick = () => {
      if (g.dataset.g === "dur") dur = +b.dataset.v; else mode = b.dataset.v;
      g.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    })));
    box.querySelector("#cpGo").onclick = async (e) => {
      const pick = box.querySelector('input[name="cpsc"]:checked');
      const sc = pick && pick.value === "__own" ? box.querySelector("#cpOwn").value.trim() : pick ? pick.value : "";
      if (!sc) { if (toast) toast("Choose or type a success criterion."); return; }
      e.currentTarget.disabled = true;
      try { done(await startCp(code, s, { sc, dur, mode, hide: box.querySelector("#cpHide").checked })); }
      catch (err) { e.currentTarget.disabled = false; if (toast) toast(err.message || String(err)); }
    };
  });
}
