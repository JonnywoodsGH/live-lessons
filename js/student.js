// Student page: sign in with the school Google account, enter the code, then either
//  • live: follow the teacher's slides and answer questions as they open, or
//  • student-paced: work through the lesson on your own.
import { configured, onUser, signIn, logOut, watch, read, r, set, update, onDisconnect, serverTimestamp, isTeacher } from "./fb.js";
import { SCHOOL_DOMAIN } from "./config.js";
import { $, esc, isCodeLike, cloudHtml, boardHtml, fmtSecs, normS } from "./ui.js";
import { deckView } from "./deckview.js";
import { startNotes, stopNotes, setNotesTitle, setSlide, setReview, notesButton, paintDock, toggleNotes, sendNotesAtEnd, endedNotesHtml, wireEnded } from "./notes.js";
import { startAway, stopAway, awayText } from "./away.js";
import { TYPE_NAME, letters, fillParts, blankMarks, splitFill } from "./qtypes.js";
import { curCp, cpAcceptsAnswers, cpLeft, fmtLeft, RAG, scWords } from "./checkpoint.js";

const app = $("#app");
const CONF = [[1, "Guessing"], [2, "Not sure"], [3, "Fairly sure"], [4, "Certain"]];
let user = null, code = null, S = null, NOW = null, offset = 0;
let unsub = [], voteSubs = {}, MY = {}, KEYS = {}, keyLoading = {}, pick = {}, sending = {};
let PROG = null, selfPos = 0, selfStep = 0, selfPack = {};

const params = new URLSearchParams(location.search);
// "Student view" for the teacher (projector corner / big screen): shows what devices show, read-only,
// doesn't count as a student and follows whichever live lesson the teacher is running.
const PREVIEW = params.get("preview") === "1";
if (PREVIEW) document.body.classList.add("preview");
const saved = () => { try { return sessionStorage.getItem("ll_code"); } catch (e) { return null; } };
const remember = (c) => { try { c ? sessionStorage.setItem("ll_code", c) : sessionStorage.removeItem("ll_code"); } catch (e) {} };

function screen(html) { mounted = false; app.innerHTML = `<div class="center"><div class="card stack">${html}</div></div>`; }

// live layout: the deck frame stays mounted (re-creating it would reload it), the rest is repainted
let mounted = false, deck = null, deckLesson = null, deckLoading = null;
function paint(mainHtml, showDeck, below = "") {
  if (!mounted || !document.getElementById("main")) {
    app.innerHTML = `<div id="hdr"></div><div class="s-main"><div id="main"></div><div id="deckHost" class="hidden"></div><div id="below"></div></div><div id="notesDock"></div>`;
    mounted = true; deck = null; deckLesson = null; deckLoading = null;
    paintDock();
  }
  $("#hdr").innerHTML = header();
  $("#deckHost").classList.toggle("hidden", !showDeck);
  // slides use the whole screen; questions and messages stay in a readable column
  const wide = showDeck || /class="s-slide"/.test(mainHtml);
  app.querySelector(".s-main").classList.toggle("wide", wide);
  // keep the cursor where it was if the screen repaints while a student is typing (blanks, one word)
  const a = document.activeElement, f = a && a.tagName === "INPUT" && a.form && a.form.dataset.vk ? { vk: a.form.dataset.vk, n: a.name, at: a.selectionStart } : null;
  $("#main").innerHTML = mainHtml;
  $("#below").innerHTML = below;
  if (f) {
    const el = [...app.querySelectorAll(`form[data-vk] input[name="${f.n}"]`)].find((x) => x.form.dataset.vk === f.vk);
    if (el) { el.focus(); try { el.setSelectionRange(f.at, f.at); } catch (e) {} }
  }
}
/** ⛶ in the header: the whole student page goes full screen (laptops, Android, iPad — not iPhone).
 *  It stays full screen through slide changes and questions, with the header and notes still there. */
const fsCan = () => !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
const fsOn = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
function toggleFullscreen() {
  if (fsOn()) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  else { const r = (app.requestFullscreen || app.webkitRequestFullscreen).call(app); if (r && r.catch) r.catch(() => {}); }
}
["fullscreenchange", "webkitfullscreenchange"].forEach((ev) => document.addEventListener(ev, () => { const b = document.getElementById("fsBtn"); if (b) b.classList.toggle("on", fsOn()); }));
async function ensureDeck(lessonId) {
  if (deck && deckLesson === lessonId) return deck;
  if (deckLoading && deckLesson === lessonId) return deckLoading;
  deckLesson = lessonId;
  deckLoading = read(`shells/${lessonId}`).then((shell) => {
    if (deckLesson !== lessonId || !document.getElementById("deckHost")) return null;
    if (deck) deck.destroy();
    deck = deckView($("#deckHost"), shell || {});
    return deck;
  });
  return deckLoading;
}

if (!configured) {
  screen(`<h2>Not set up yet</h2><p class="muted">Your teacher still needs to add the Firebase settings to <code>js/config.js</code>.</p>`);
} else {
  onUser((u) => {
    user = u;
    stopAll();
    if (!u) return showSignIn();
    if (PREVIEW) {
      if (!isTeacher(u)) return screen(`<h2>Student view</h2><p class="muted">Only the teacher account can open this view.</p>`);
      let following = null;
      return void watch("teacher/current", (c) => {
        if (c === following) return;
        following = c;
        c ? join(c) : screen(`<h2>Student view</h2><p class="muted">No live lesson running — this view follows the next one you start.</p>`);
      });
    }
    const c = (params.get("c") || saved() || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    c ? join(c) : showCode();
  });
}

function showSignIn(msg) {
  screen(`
    <div class="kicker">Live lesson</div>
    <h2>Sign in to join</h2>
    <p class="muted">${[].concat(SCHOOL_DOMAIN).includes("*") ? "Sign in with your Google account." : `Use your school Google account${/yourschool/.test(String(SCHOOL_DOMAIN)) ? "" : ` (${[].concat(SCHOOL_DOMAIN).map((d) => `<b>@${esc(d)}</b>`).join(" or ")})`}.`}</p>
    ${msg ? `<div class="banner bad">${esc(msg)}</div>` : ""}
    <button class="btn primary" id="go" style="width:100%">Sign in with Google</button>`);
  $("#go").onclick = async () => { try { await signIn(); } catch (e) { showSignIn(e.message || String(e)); } };
}

function showCode(msg) {
  stopAll(); remember(null);
  screen(`
    <div class="kicker">Live lesson</div>
    <h2>Enter the code on the board</h2>
    ${msg ? `<div class="banner bad">${esc(msg)}</div>` : ""}
    <input id="code" class="code-input" type="text" maxlength="4" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="····">
    <button class="btn primary" id="go" style="width:100%">Join</button>
    <p class="small muted">👀 During a live lesson your teacher can see if you leave this page (switch tab or app).</p>
    <p class="small muted">Signed in as ${esc(user.email)} · <a href="#" id="out">not you?</a></p>
    ${isTeacher(user) ? `<p class="small"><a href="teacher.html">Open the teacher page →</a></p>` : ""}`);
  const inp = $("#code");
  inp.focus();
  const go = () => { const c = inp.value.toUpperCase().replace(/[^A-Z0-9]/g, ""); if (c.length === 4) join(c); };
  inp.onkeydown = (e) => { if (e.key === "Enter") go(); };
  inp.oninput = () => { if (inp.value.replace(/\s/g, "").length === 4) go(); };
  $("#go").onclick = go;
  $("#out").onclick = (e) => { e.preventDefault(); logOut(); };
}

function stopAll() {
  unsub.forEach((f) => f()); unsub = [];
  Object.values(voteSubs).forEach((f) => f()); voteSubs = {};
  S = NOW = PROG = null; MY = {}; KEYS = {}; keyLoading = {}; pick = {}; sending = {}; selfPack = {};
  stopNotes(); notesOn = false;
  stopAway(); awayOn = false;
}
let awayOn = false;
function nudge(secs) {
  document.querySelectorAll(".away-nudge").forEach((x) => x.remove());
  const d = document.createElement("div");
  d.className = "away-nudge";
  d.innerHTML = `<b>You left the lesson for ${awayText(secs)}.</b><span>Your teacher can see this.</span><button class="btn small" type="button">OK</button>`;
  d.querySelector("button").onclick = () => d.remove();
  document.body.appendChild(d);
  setTimeout(() => d.remove(), 10000);
}
/** A name for the current slide, for notes: the deck slide's heading (if students can read it yet). */
function slideTitle() {
  if (!S) return "";
  if (S.qs && S.qs.title) return S.qs.title;
  if (NOW && NOW.pos === S.pos && NOW.html) {
    const t = document.createElement("template"); t.innerHTML = NOW.html;
    const h = t.content.querySelector("h1, h2, .title");
    const txt = h ? h.textContent.replace(/\s+/g, " ").trim() : "";
    if (txt && !/^[x0\W\s]+$/.test(txt)) return txt.slice(0, 120);   // not a scrambled (not yet shown) build
  }
  if (S.qs) return S.qs.type === "word" ? "One-word question" : "Question";
  return "";
}
function followSlide() { if (notesOn && S && S.mode !== "self") { setSlide(S.pos, slideTitle()); setReview(S.review); } }
// notes: live lessons only, not for the teacher's "Student view"
let notesOn = false;
app.addEventListener("click", (e) => { if (e.target.closest("#notesBtn")) toggleNotes(); if (e.target.closest("#fsBtn")) toggleFullscreen(); });

async function join(c) {
  stopAll();
  screen(`<p class="muted">Joining ${esc(c)}…</p>`);
  let lessonId;
  try { lessonId = await read(`sessions/${c}/lessonId`); }
  catch (e) {
    if (/permission/i.test(e.message || e.code || "")) return showSignIn(`${user.email} can't join. Sign in with your school account.`);
    return showCode("Couldn't connect — check the Wi-Fi and try again.");
  }
  if (!lessonId) return showCode(`No lesson with the code ${c}.`);
  code = c;
  if (!PREVIEW) {
    remember(c);
    const name = user.displayName || user.email.split("@")[0];
    set(r(`roster/${user.uid}`), { n: name, e: user.email }).catch(() => {});
    const presRef = r(`presence/${c}/${user.uid}`);
    unsub.push(watch(".info/connected", (on) => {
      if (!on) return;
      onDisconnect(presRef).remove().then(() => set(presRef, { n: name, t: serverTimestamp() })).catch(() => {});
    }));
  }
  unsub.push(watch(".info/serverTimeOffset", (v) => (offset = +v || 0)));
  unsub.push(watch(`sessions/${c}`, (v) => {
    const first = !S;
    S = normS(v);
    if (S && !PREVIEW && S.mode !== "self" && !notesOn) { notesOn = true; startNotes(c, user, S.lessonTitle, S.sessionId); }
    if (S && notesOn) setNotesTitle(S.lessonTitle);
    followSlide();
    if (S && !PREVIEW && S.mode !== "self" && S.active && !awayOn) { awayOn = true; startAway(c, user.uid, nudge, () => Date.now() + offset); }
    if (S && awayOn && !S.active) { stopAway(); awayOn = false; }
    if (!S) return showCode("This lesson was removed.");
    if (S.mode === "self") { if (first) startSelf(); else renderSelf(); return; }
    syncVotes(S.qs ? S.qs.ids : []); loadKeys(); render();
  }, () => showCode("Lost access to this lesson.")));
  unsub.push(watch(`now/${c}`, (v) => { NOW = v; followSlide(); if (S && S.mode !== "self") render(); }));
}

/* ---------------- my answers + keys ---------------- */
function syncVotes(ids) {
  Object.keys(voteSubs).forEach((vk) => { if (!ids.includes(vk)) { voteSubs[vk](); delete voteSubs[vk]; } });
  ids.forEach((vk) => {
    if (voteSubs[vk]) return;
    voteSubs[vk] = watch(`votes/${code}/${vk}/${user.uid}`, (v) => { MY[vk] = v; loadKeys(); rerender(); });
  });
}
// live lessons: never while the question is still open — feedback comes when time is up (or on the reveal)
const canSeeKey = (vk) => MY[vk] && (S.mode === "self" || (S.reveal && S.reveal[vk]) || (S.feedback === "instant" && !(S.open && S.open[vk])));
function loadKeys() {
  if (!S) return;
  Object.keys(voteSubs).forEach((vk) => {
    if (KEYS[vk] || keyLoading[vk] || !canSeeKey(vk)) return;
    keyLoading[vk] = true;
    read(`keys/${code}/${vk}`).then((k) => { k = k || {}; if (k.acc && !Array.isArray(k.acc)) k.acc = Object.values(k.acc); if (k.bl) k.bl = (Array.isArray(k.bl) ? k.bl : Object.values(k.bl)).map((b) => (Array.isArray(b) ? b : Object.values(b || {}))); KEYS[vk] = k; rerender(); }).catch(() => {}).finally(() => (keyLoading[vk] = false));
  });
}
const rerender = () => (S && S.mode === "self" ? renderSelf() : render());

async function submit(vk, payload) {
  if (sending[vk]) return;
  sending[vk] = true; rerender();
  try {
    await set(r(`votes/${code}/${vk}/${user.uid}`), { ...payload, t: serverTimestamp() });
  } catch (e) {
    toast(/permission/i.test(e.message || e.code || "") ? "Too late — this question has closed." : "Not sent — check the Wi-Fi and try again.");
  }
  sending[vk] = false; rerender();
}
function toast(msg) { const d = document.createElement("div"); d.className = "toast"; d.textContent = msg; document.body.appendChild(d); setTimeout(() => d.remove(), 3000); }

/* ---------------- header ---------------- */
function header() {
  const me = S && S.scores && S.scores[user.uid];
  const left = liveLeft();
  return `<div class="s-top">
    <span class="title">${esc(S ? S.lessonTitle : "")}</span><span class="spacer"></span>
    ${left != null ? `<span class="pill timer-pill ${left <= 5 ? "warn" : ""}" id="tleft">⏱ ${fmtSecs(left)}</span>` : ""}
    ${PREVIEW ? `<span class="pill">Student view</span>` : me && S.points !== false ? `<span class="pill score">★ ${me.p} · #${me.r}</span>` : ""}
    ${S && S.active && notesOn ? notesButton() : ""}
    ${S && S.active && !PREVIEW && fsCan() ? `<button class="pill fs-pill ${fsOn() ? "on" : ""}" id="fsBtn" type="button" title="Full screen">⛶</button>` : ""}
    ${S && S.active && S.mode !== "self" ? `<span class="pill live">Live</span>` : ""}
    <span class="pill">${esc(code)}</span>
  </div>`;
}
function liveLeft() {
  if (!S || S.mode === "self" || !S.qs || !S.open || S.timer === false || !S.qs.openedAt) return null;
  return Math.max(0, Math.ceil((S.qs.openedAt + (S.qs.time || 30) * 1000 - Date.now() - offset) / 1000));
}
setInterval(() => {
  const el = document.getElementById("tleft"), left = liveLeft();
  if (el && left != null) { el.textContent = "⏱ " + fmtSecs(left); el.classList.toggle("warn", left <= 5); }
  cpTick();
}, 500);

/* ---------------- question rendering (live + self) ---------------- */
function itemState(vk, open) {
  const mine = MY[vk] || null, key = canSeeKey(vk) ? KEYS[vk] : null;
  const rev = S.reveal && S.reveal[vk];
  const correct = key && key.c ? key.c : rev && rev !== "*" ? rev : null;
  return {
    open, mine, correct, explain: key ? key.x : "", why: key && key.w, accept: key && key.acc, blanks: key && key.bl, sending: !!sending[vk],
    canChange: S.mode !== "self" && open,
  };
}

function optionsHtml(vk, it, st, compact) {
  const keys = Object.keys(it.options || {});
  const chosen = (st.mine && st.mine.a) || (pick[vk] && pick[vk].a);
  const can = st.open && (!st.mine || st.canChange) && !st.sending;
  return `<div class="s-opts ${compact ? "compact" : ""}">${keys.map((k) => {
    let cls = chosen === k ? "sel" : "";
    if (st.correct && st.mine) cls = k === st.correct ? "correct" : st.mine.a === k ? "wrong" : "";
    return `<button class="s-opt ${cls}" data-vk="${esc(vk)}" data-opt="${esc(k)}" ${can ? "" : "disabled"}><span class="l">${esc(k)}</span><span class="${isCodeLike(it.options[k]) ? "mono" : ""}">${esc(it.options[k])}</span></button>`;
  }).join("")}</div>`;
}

function feedbackHtml(st, it) {
  if (!st.mine) return st.open ? "" : `<div class="fb muted">No answer</div>`;
  if (!st.correct) return `<div class="fb muted">${st.sending ? "Sending…" : st.canChange ? "Sent — you can change it until time's up" : "Answer sent ✓"}</div>`;
  const ok = st.mine.a === st.correct;
  const why = !ok && st.why && st.why[st.mine.a] ? st.why[st.mine.a] : "";
  return `<div class="fb ${ok ? "ok" : "bad"}">${ok ? "✓ Correct" : `✗ The answer is ${esc(st.correct)}${it.options && it.options[st.correct] ? " · " + esc(it.options[st.correct]) : ""}`}${why ? `<span>Why not ${esc(st.mine.a)}: ${esc(why)}</span>` : ""}${st.explain ? `<span>${esc(st.explain)}</span>` : ""}</div>`;
}

function mcqHtml(vk, it, open) {
  const st = itemState(vk, open);
  const conf = it.confidence && st.open && !st.mine && pick[vk] && pick[vk].a;
  return `<div class="s-item ${it.card ? "is-card" : ""}">
    <div class="s-prompt ${it.mono ? "mono" : ""}">${it.card ? `<span class="card-l">${esc(it.card)}</span>` : ""}${esc(it.prompt)}</div>
    ${it.code ? `<div class="code">${esc(it.code)}</div>` : ""}
    ${it.fig ? `<div class="small muted">Look at the diagram on the board.</div>` : ""}
    ${optionsHtml(vk, it, st, !!it.card)}
    ${conf ? `<div><div class="small muted" style="margin:.3rem 0">How sure are you?</div><div class="conf">${CONF.map(([n, t]) => `<button data-conf="${n}" data-vk="${esc(vk)}">${t}</button>`).join("")}</div></div>` : ""}
    ${feedbackHtml(st, it)}
  </div>`;
}

function wordHtml(vk, it, open) {
  const st = itemState(vk, open);
  const can = st.open && (!st.mine || st.canChange);
  const words = (S.cloud && S.cloud[vk]) || [];
  const showCloud = st.mine || !st.open;
  const acc = st.accept || null;
  const okWord = st.mine && acc && acc.map((a) => a.toLowerCase()).includes(String(st.mine.w).toLowerCase());
  return `<div class="s-item">
    <div class="s-prompt">${esc(it.prompt)}</div>
    ${can ? `<form class="wform" data-vk="${esc(vk)}"><input type="text" name="w" maxlength="30" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="One word" value="${esc(pick[vk] && pick[vk].w != null ? pick[vk].w : st.mine ? st.mine.w : "")}"><button class="btn accent" ${st.sending ? "disabled" : ""}>${st.mine ? "Change" : "Send"}</button></form>` : ""}
    ${st.mine ? `<div class="fb ${acc ? (okWord ? "ok" : "bad") : "muted"}">You wrote <b>${esc(st.mine.w)}</b>${acc ? (okWord ? " ✓" : ` · expected: ${esc(acc.join(" / "))}`) : ""}</div>` : ""}
    ${showCloud ? cloudHtml(words, { mine: st.mine && st.mine.w, accept: acc }) : `<p class="small muted">Everyone's words appear here after you send yours.</p>`}
  </div>`;
}

/* more than one answer: tick every right option, then Send (can change until time's up) */
function multiHtml(vk, it, open) {
  const st = itemState(vk, open);
  const keys = Object.keys(it.options || {});
  const can = st.open && (!st.mine || st.canChange) && !st.sending;
  const chosen = pick[vk] && pick[vk].m != null ? pick[vk].m : st.mine ? letters(st.mine.a) : "";
  const right = st.correct ? letters(st.correct) : "";
  const changed = st.mine && letters(st.mine.a) !== chosen;
  const opts = keys.map((k) => {
    const on = chosen.includes(k);
    let cls = on ? "sel" : "";
    if (right && st.mine) { const mine = letters(st.mine.a).includes(k); cls = right.includes(k) ? (mine ? "correct" : "missed") : mine ? "wrong" : ""; }
    return `<button class="s-opt multi ${cls}" data-vk="${esc(vk)}" data-tick="${esc(k)}" ${can ? "" : "disabled"} aria-pressed="${on}"><span class="l">${esc(k)}</span><span class="${isCodeLike(it.options[k]) ? "mono" : ""}">${esc(it.options[k])}</span><span class="tick">${on ? "✓" : ""}</span></button>`;
  }).join("");
  let fb = "";
  if (!st.mine) fb = st.open ? "" : `<div class="fb muted">No answer</div>`;
  else if (!right) fb = `<div class="fb muted">${st.sending ? "Sending…" : changed ? "Not sent yet — press Send" : st.canChange ? "Sent — you can change it until time's up" : "Answer sent ✓"}</div>`;
  else {
    const ok = letters(st.mine.a) === right;
    const whys = letters(st.mine.a).split("").filter((k) => !right.includes(k) && st.why && st.why[k]).map((k) => `<span>Why not ${esc(k)}: ${esc(st.why[k])}</span>`).join("");
    const missed = right.split("").filter((k) => !letters(st.mine.a).includes(k));
    fb = `<div class="fb ${ok ? "ok" : "bad"}">${ok ? "✓ All correct" : `✗ The right answers are ${esc(right.split("").join(" and "))}${missed.length ? ` · you missed ${esc(missed.join(", "))}` : ""}`}${whys}${st.explain ? `<span>${esc(st.explain)}</span>` : ""}</div>`;
  }
  return `<div class="s-item">
    <div class="s-prompt ${it.mono ? "mono" : ""}">${esc(it.prompt)}</div>
    <div class="small muted">Tick every answer you think is right.</div>
    <div class="s-opts">${opts}</div>
    ${can ? `<button class="btn accent s-send" data-send="${esc(vk)}" ${chosen && (!st.mine || changed) ? "" : "disabled"}>${st.mine ? "Change my answer" : "Send"}</button>` : ""}
    ${fb}
  </div>`;
}

/* select the right tile: a grid of tiles, tap one */
function tileHtml(vk, it, open) {
  const st = itemState(vk, open);
  const keys = Object.keys(it.options || {});
  const chosen = (st.mine && st.mine.a) || (pick[vk] && pick[vk].a);
  const can = st.open && (!st.mine || st.canChange) && !st.sending;
  return `<div class="s-item">
    <div class="s-prompt">${esc(it.prompt)}</div>
    <div class="s-tiles n${keys.length}">${keys.map((k) => {
      let cls = chosen === k ? "sel" : "";
      if (st.correct && st.mine) cls = k === st.correct ? "correct" : st.mine.a === k ? "wrong" : "dim";
      return `<button class="s-tile ${cls}" data-vk="${esc(vk)}" data-opt="${esc(k)}" ${can ? "" : "disabled"}><span class="${isCodeLike(it.options[k]) ? "mono" : ""}">${esc(it.options[k])}</span><span class="l">${esc(k)}</span></button>`;
    }).join("")}</div>
    ${feedbackHtml(st, it)}
  </div>`;
}

/* fill in the blanks: the sentence with a box for each blank */
function fillHtml(vk, it, open) {
  const st = itemState(vk, open);
  const parts = fillParts(it.prompt), nb = Math.max(1, it.nb || parts.length - 1);
  const can = st.open && (!st.mine || st.canChange) && !st.sending;
  const mine = st.mine ? splitFill(st.mine.f) : [];
  const draft = (pick[vk] && pick[vk].f) || mine;
  const marks = st.mine && st.blanks ? blankMarks(st.blanks, st.mine.f) : null;
  const sent = parts.map((t, i) => {
    if (i >= parts.length - 1) return esc(t);
    const cls = marks ? (marks[i] ? "ok" : "bad") : "";
    const box = can
      ? `<input class="blank-in" name="b${i}" data-i="${i}" maxlength="40" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Blank ${i + 1}" value="${esc(draft[i] || "")}" style="--ch:${Math.max(6, (draft[i] || "").length + 2)}">`
      : `<span class="blank-out ${cls}">${esc(mine[i] || "…")}</span>`;
    return esc(t) + box;
  }).join("");
  let fb = "";
  if (!st.mine) fb = st.open ? "" : `<div class="fb muted">No answer</div>`;
  else if (!marks) fb = `<div class="fb muted">${st.sending ? "Sending…" : st.canChange ? "Sent — you can change it until time's up" : "Answer sent ✓"}</div>`;
  else {
    const ok = marks.every(Boolean);
    const fix = marks.map((m, i) => (m ? "" : `<span>Blank ${i + 1}: ${esc(st.blanks[i].join(" / "))}</span>`)).join("");
    fb = `<div class="fb ${ok ? "ok" : "bad"}">${ok ? "✓ All correct" : `✗ ${marks.filter(Boolean).length} of ${marks.length} right`}${fix}${st.explain ? `<span>${esc(st.explain)}</span>` : ""}</div>`;
  }
  return `<div class="s-item">
    <form class="fform" data-vk="${esc(vk)}" data-nb="${nb}">
      <div class="s-prompt s-fill">${sent}</div>
      ${can ? `<button class="btn accent" ${st.sending ? "disabled" : ""}>${st.mine ? "Change my answer" : "Send"}</button>` : ""}
    </form>
    ${fb}
  </div>`;
}

function itemHtml(vk, it, open) {
  if (it.type === "word") return wordHtml(vk, it, open);
  if (it.type === "fill") return fillHtml(vk, it, open);
  if (it.type === "multi") return multiHtml(vk, it, open);
  if (it.type === "tile") return tileHtml(vk, it, open);
  return mcqHtml(vk, it, open);
}

function questionsHtml(type, round, ids, items, openFn, title) {
  const done = ids.filter((vk) => MY[vk]).length;
  const kicker = type === "set" ? `Quick check · ${done}/${ids.length} answered` : TYPE_NAME[type] || TYPE_NAME.mcq;
  return `<div class="stack s-q">
    <div class="kicker">${kicker}${round > 1 ? " · round " + round : ""}</div>
    ${title && type === "set" ? `<h1>${esc(title)}</h1>` : ""}
    ${ids.map((vk) => { const it = items[vk]; if (!it) return ""; return itemHtml(vk, it, openFn(vk)); }).join("")}
  </div>`;
}

function currentItems() { return S.mode === "self" ? S.items || {} : (S.qs && S.qs.items) || {}; }
function wire() {
  if (PREVIEW) return; // looking only
  app.querySelectorAll(".s-opt[data-vk][data-opt], .s-tile[data-vk]").forEach((b) => (b.onclick = () => {
    const vk = b.dataset.vk, it = currentItems()[vk];
    pick[vk] = { a: b.dataset.opt };
    if (it && it.confidence && !MY[vk]) return rerender();
    submit(vk, { a: b.dataset.opt });
  }));
  app.querySelectorAll("[data-conf]").forEach((b) => (b.onclick = () => submit(b.dataset.vk, { a: pick[b.dataset.vk].a, c: +b.dataset.conf })));
  app.querySelectorAll("[data-tick]").forEach((b) => (b.onclick = () => {
    const vk = b.dataset.vk, k = b.dataset.tick;
    const cur = pick[vk] && pick[vk].m != null ? pick[vk].m : MY[vk] ? letters(MY[vk].a) : "";
    pick[vk] = { m: letters(cur.includes(k) ? cur.replace(k, "") : cur + k) };
    rerender();
  }));
  app.querySelectorAll("[data-send]").forEach((b) => (b.onclick = () => {
    const vk = b.dataset.send, m = pick[vk] && pick[vk].m;
    if (m) submit(vk, { a: m });
  }));
  app.querySelectorAll("form.fform").forEach((f) => {
    const vk = f.dataset.vk;
    f.querySelectorAll(".blank-in").forEach((inp) => (inp.oninput = () => {
      inp.style.setProperty("--ch", Math.max(6, inp.value.length + 2));
      pick[vk] = { f: [...f.querySelectorAll(".blank-in")].map((x) => x.value) };
    }));
    f.onsubmit = (e) => {
      e.preventDefault();
      const vals = [...f.querySelectorAll(".blank-in")].map((x) => x.value.replace(/\|/g, "/").replace(/\s+/g, " ").trim().slice(0, 40));
      if (!vals.some(Boolean)) return toast("Fill in at least one blank.");
      submit(vk, { f: vals.join("|") });
    };
  });
  app.querySelectorAll("form.wform input[name=w]").forEach((inp) => (inp.oninput = () => (pick[inp.form.dataset.vk] = { w: inp.value })));
  app.querySelectorAll("form.wform").forEach((f) => (f.onsubmit = (e) => {
    e.preventDefault();
    const w = (f.w.value || "").trim().split(/\s+/)[0].slice(0, 30);
    if (w) submit(f.dataset.vk, { w });
  }));
}

/* ---------------- live ---------------- */
function render() {
  if (!S || S.mode === "self") return;
  const me = S.scores && S.scores[user.uid];
  if (!S.active) {
    if (notesOn) { toggleNotes(false); sendNotesAtEnd(() => S && !S.active && render()); }
    paint(`<div class="card stack" style="text-align:center"><h2>The lesson has ended</h2>${me && S.points !== false ? `<p>You scored <b>${me.p}</b> points · #${me.r}</p>` : ""}<p class="muted">Thanks for taking part.</p>${notesOn ? endedNotesHtml() : ""}<button class="btn" id="again">Join another lesson</button></div>`, false);
    $("#again").onclick = () => showCode();
    wireEnded();
    return;
  }
  const cp = curCp(S);
  if (cp && !PREVIEW && cpAcceptsAnswers(cp, offset)) { renderCp(cp); return; }
  if (S.board) {
    paint(`<div class="card stack"><div class="kicker">Leaderboard</div>${boardHtml(S.top)}${me ? `<p class="banner info">You: #${me.r} · ${me.p} points</p>` : ""}</div>`, false);
    return;
  }
  const foot = `<p class="small muted" style="text-align:center;margin-top:.6rem">Slide ${S.pos + 1} of ${S.total} · this page follows your teacher's screen · your teacher can see if you leave it</p>`;
  if (S.qs) {
    const qs = S.qs;
    const html = questionsHtml(qs.type, qs.round || 1, qs.ids, qs.items || {}, (vk) => !!(S.open && S.open[vk]), qs.title);
    const waiting = S.feedback !== "instant" && !S.open && qs.ids.some((vk) => MY[vk] && !KEYS[vk] && !(S.reveal && S.reveal[vk]));
    paint(html + (waiting ? `<div class="banner info">Time's up — the answers come up on the board.</div>` : ""), false);
    wire();
    return;
  }
  if (S.kind === "html") {
    const ready = NOW && NOW.pos === S.pos && NOW.html != null;
    paint(ready ? "" : `<div class="card"><p class="muted">Waiting for the slide…</p></div>`, ready, ready ? foot : "");
    if (ready) {
      const n = NOW, now = Date.now() + offset, ago = {};
      Object.entries(n.ts || {}).forEach(([k, at]) => { if (typeof at === "number") ago[k] = Math.max(0, now - at); });
      ensureDeck(n.deck).then((v) => v && v.show(n.html, n.step || 0, n.rev, ago));
    }
    return;
  }
  const img = NOW && NOW.pos === S.pos ? NOW.img : null;
  paint(`${img ? `<img class="s-slide" src="${img}" alt="Slide ${S.pos + 1}">` : `<div class="card"><p class="muted">Waiting for the slide…</p></div>`}${foot}`, false);
}

/* ---------------- SC checkpoint ---------------- */
// While a checkpoint is open it takes over the screen: rate yourself R / A / G against the success criterion and
// (usually) write one sentence in your own words. Sent once; the wall on the projector shows everyone's.
let cpW = { id: null, v: undefined, off: null }, cpPick = null, cpSending = false, cpAuto = false, cpShown = null;
function watchMyCp(cp) {
  if (cpW.id === cp.id) return;
  if (cpW.off) cpW.off();
  cpPick = null; cpSending = false; cpAuto = false;
  cpW = { id: cp.id, v: undefined, off: watch(`cpvotes/${code}/${cp.id}/${user.uid}`, (v) => { cpW.v = v; render(); }, () => { cpW.v = null; }) };
}
function renderCp(cp) {
  watchMyCp(cp);
  cpShown = cp.id;
  if (cpW.v) {
    const k = RAG[cpW.v.g] || RAG.A;
    paint(`<div class="card stack cp-s" style="text-align:center"><div class="cp-sdisc">✓</div><h2>Sent</h2>
      <p>You chose <b style="color:${k.col}">${k.name}</b>. Look at the board — we'll go through everyone's together.</p>
      <div class="cp-ssc">${esc(cp.sc)}</div></div>`, false);
    return;
  }
  const f = document.getElementById("cpForm");
  if (f && f.dataset.id === cp.id && mounted) { $("#hdr").innerHTML = header(); return; }
  const withText = cp.mode !== "rag";
  const words = withText ? scWords(cp.sc) : [];
  paint(`<form class="card stack cp-s" id="cpForm" data-id="${esc(cp.id)}" autocomplete="off">
    <div class="row"><div class="kicker">SC checkpoint${+cp.round > 1 ? " · re-vote" : ""}</div><span class="spacer"></span><span class="pill cp-stime" id="cptime"></span></div>
    <div class="cp-ssc">${esc(cp.sc)}</div>
    <div><b>How well can you do this now?</b><div class="cp-rag">${["R", "A", "G"].map((k) => `<button type="button" class="cp-rb ${cpPick === k ? "on" : ""}" data-g="${k}" style="--c:${RAG[k].col}"><i></i><span><b>${RAG[k].name}</b><small>${RAG[k].say}</small></span></button>`).join("")}</div></div>
    ${withText ? `<label class="cp-slab" for="cpText">In your own words — use the words from the success criterion</label>
      <textarea id="cpText" maxlength="400" rows="3" placeholder="I can … because …"></textarea>
      ${words.length ? `<div class="cp-schips">${words.map((w) => `<button type="button" data-w="${esc(w)}">+ ${esc(w)}</button>`).join("")}</div>` : ""}` : ""}
    <div class="row"><span class="small muted" id="cpMsg"></span><span class="spacer"></span><button class="btn accent" id="cpSend" type="submit" disabled>Send</button></div>
  </form>`, false);
  const form = $("#cpForm"), t = $("#cpText");
  const ready = () => { $("#cpSend").disabled = cpSending || !cpPick || (withText && (!t || t.value.trim().length < 3)); };
  form.querySelectorAll(".cp-rb").forEach((b) => (b.onclick = () => { cpPick = b.dataset.g; form.querySelectorAll(".cp-rb").forEach((x) => x.classList.toggle("on", x === b)); ready(); }));
  if (t) t.oninput = ready;
  form.querySelectorAll("[data-w]").forEach((b) => (b.onclick = () => { t.value = (t.value && !/\s$/.test(t.value) ? t.value + " " : t.value) + b.dataset.w + " "; t.focus(); ready(); }));
  form.onsubmit = (e) => { e.preventDefault(); sendCp(cp); };
  cpTick();
}
async function sendCp(cp) {
  if (cpSending || !cpPick || (cpW.v)) return;
  const t = document.getElementById("cpText");
  cpSending = true;
  const btn = document.getElementById("cpSend"); if (btn) btn.disabled = true;
  const payload = { g: cpPick, t: serverTimestamp() };
  if (cp.mode !== "rag") payload.s = (t ? t.value : "").trim().slice(0, 400);
  try {
    await set(r(`cpvotes/${code}/${cp.id}/${user.uid}`), payload);
  } catch (e) {
    cpSending = false;
    const m = document.getElementById("cpMsg");
    if (m) m.textContent = /permission/i.test(e.message || e.code || "") ? "Time's up — show your answer on your whiteboard." : "Not sent — check the Wi-Fi and press Send again.";
    if (btn) btn.disabled = false;
  }
}
/** Every half second: the checkpoint countdown, auto-send at 0, and back to the slides once it has closed. */
function cpTick() {
  if (!S || S.mode === "self") return;
  const cp = curCp(S);
  const showing = cpShown && document.querySelector(".cp-s");
  if (showing && !(cp && cp.id === cpShown && cpAcceptsAnswers(cp, offset))) { cpShown = null; render(); return; }
  if (!cp || cp.id !== cpShown) return;
  const el = document.getElementById("cptime"); if (!el) return;
  const left = cpLeft(cp, offset);
  el.textContent = left == null ? "" : left > 0 ? "⏱ " + fmtLeft(left) : "Time!";
  el.classList.toggle("warn", left != null && left < 15000);
  if (left != null && left <= 0 && !cpAuto && !cpW.v) {
    cpAuto = true;
    const t = document.getElementById("cpText");
    if (cpPick && (cp.mode === "rag" || (t && t.value.trim().length >= 3))) sendCp(cp);
    else { const m = document.getElementById("cpMsg"); if (m) m.textContent = "Time's up — send now, or show your whiteboard."; }
  }
}

/* ---------------- student-paced ---------------- */
const listOf = (x) => (Array.isArray(x) ? x : Object.values(x || {}));
const selfOrder = () => listOf(S.order);
const qidsOf = (it) => (it && it.q ? listOf(it.q.ids) : []);

async function startSelf() {
  PROG = (await read(`progress/${code}/${user.uid}`).catch(() => null)) || {};
  selfPos = Math.min(PROG.pos || 0, Math.max(0, (S.total || 1) - 1));
  selfStep = PROG.step || 0;
  if (PROG.done) selfPos = selfOrder().length;
  const sp = +params.get("s");   // "Open this slide" link from the notes email
  if (sp > 0 && params.get("c") && params.get("c").toUpperCase() === code && !startSelf.jumped) {
    startSelf.jumped = true; selfPos = Math.min(sp - 1, selfOrder().length - 1); selfStep = 0;
  }
  renderSelf();
}
function slideData(i) {
  if (selfPack[i] === undefined) selfPack[i] = read(`selfpack/${code}/${i}`).catch(() => null);
  return selfPack[i];
}
function saveProgress(extra = {}) {
  const base = `progress/${code}/${user.uid}`;
  update(r("/"), { [`${base}/pos`]: Math.min(selfPos, selfOrder().length - 1), [`${base}/step`]: selfStep, [`${base}/t`]: serverTimestamp(), ...extra }).catch(() => {});
}
function markSeen(ids) {
  const seen = (PROG.seen = PROG.seen || {});
  const u = {};
  ids.forEach((vk) => { if (!seen[vk]) { u[`progress/${code}/${user.uid}/seen/${vk}`] = serverTimestamp(); seen[vk] = true; } });
  if (Object.keys(u).length) update(r("/"), u).catch(() => {});
}

function renderSelf() {
  if (!S || S.mode !== "self" || !PROG) return;
  const order = selfOrder();
  if (!S.active) {
    paint(`<div class="card stack" style="text-align:center"><h2>This assignment is closed</h2><p class="muted">Ask your teacher if you need more time.</p><button class="btn" id="again">Join another lesson</button></div>`, false);
    $("#again").onclick = () => showCode();
    return;
  }
  if (selfPos >= order.length) return renderSelfDone();
  const it = order[selfPos];
  const qids = qidsOf(it);
  syncVotes(qids); loadKeys();
  if (qids.length) markSeen(qids);
  const allDone = qids.every((vk) => MY[vk]);
  const max = it.t === "html" && !it.q ? it.max || 0 : 0;
  const last = selfPos === order.length - 1 && selfStep >= max;
  const nav = `<div class="row selfnav"><button class="btn" id="sPrev" ${selfPos === 0 && selfStep === 0 ? "disabled" : ""}>◀ Back</button><span class="spacer"></span>
    <span class="small muted">${selfPos + 1} / ${order.length}</span><span class="spacer"></span>
    <button class="btn primary" id="sNext" ${allDone ? "" : "disabled"}>${last ? "Finish" : "Next ▶"}</button></div>`;
  const qsHtml = qids.length
    ? questionsHtml(it.q.type, 1, qids, S.items || {}, (vk) => !MY[vk], it.q.title) + (!allDone ? `<p class="small muted">Answer ${qids.length > 1 ? "all of these" : "this"} to carry on.</p>` : "")
    : "";

  if (it.t === "html") {
    paint("", true, qsHtml + nav);
    slideData(selfPos).then((html) => {
      if (html == null) return;
      ensureDeck(S.shell || S.lessonId).then((v) => {
        if (!v) return;
        if (!it.q) return v.show(html, Math.min(selfStep, it.max || 0), null);
        // question slide: the answers on the slide appear once this student has answered
        const rev = {};
        qids.forEach((vk, j) => { const k = KEYS[vk]; if (k && k.rev) rev["s" + (j + 1)] = k.rev; });
        v.show(html, allDone ? it.max || 0 : 0, rev);
      });
    });
  } else if (it.t === "img") {
    paint("", false, `<div id="selfImg"></div>` + qsHtml + nav);
    slideData(selfPos).then((src) => { const el = $("#selfImg"); if (el && src) el.innerHTML = `<img class="s-slide" src="${src}" alt="">`; });
  } else {
    paint(qsHtml || "", false, nav);
  }
  wire();
  $("#sPrev").onclick = () => selfMove(-1);
  $("#sNext").onclick = () => selfMove(1);
}

function selfMove(d) {
  const order = selfOrder();
  const it = order[selfPos];
  const max = it && it.t === "html" && !it.q ? it.max || 0 : 0;
  if (d > 0) {
    if (selfStep < max) selfStep++;
    else if (selfPos < order.length - 1) { selfPos++; selfStep = 0; }
    else { PROG.done = true; selfPos = order.length; saveProgress({ [`progress/${code}/${user.uid}/done`]: true }); return renderSelfDone(); }
  } else {
    if (selfPos >= order.length) selfPos = order.length - 1;
    if (selfStep > 0) selfStep--;
    else if (selfPos > 0) { selfPos--; const p = order[selfPos]; selfStep = p && p.t === "html" && !p.q ? p.max || 0 : 0; }
  }
  saveProgress();
  renderSelf();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function renderSelfDone() {
  const me = S.scores && S.scores[user.uid];
  paint(`<div class="card stack" style="text-align:center"><div class="kicker">Finished</div><h2>Well done!</h2>
    ${me && S.points !== false ? `<p>You scored <b>${me.p}</b> points · #${me.r}</p>` : ""}
    <p class="muted">Your answers have been saved for your teacher.</p>
    <button class="btn" id="review">Look back through the lesson</button></div>`, false);
  $("#review").onclick = () => { selfPos = 0; selfStep = 0; renderSelf(); };
}
