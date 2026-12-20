"use strict";
/* Teleprompter – gemeinsame Basis für Mac-App und iPhone-Web-App.
   Daten: localStorage (Skripte mit updatedAt + deleted-Tombstones, damit später ein Sync zusammenführen kann). */

const $ = (id) => document.getElementById(id);
const STORE_KEY = "tpScripts";
const SETTINGS_KEY = "tpSettings";
const NATIVE = window.TP_NATIVE || null; // von der Mac-App eingespeist (PIN, QR, Fernbedienungs-Adresse)
const IS_TOUCH = matchMedia("(pointer: coarse)").matches;
const WPM = 130; // Sprechtempo für Dauer-Schätzung

/* ---------------- Daten ---------------- */

let scripts = loadJSON(STORE_KEY, null);
if (!scripts) {
  scripts = [{
    id: "beispiel", updatedAt: 1, title: "Beispiel: So funktioniert's", // feste ID: kein Doppel nach dem Sync
    text: "Willkommen beim Teleprompter.\n\n[Kurz lächeln, dann los]\n\nMit der Leertaste startest und pausierst du. Pfeil hoch und runter ändern das Tempo, Plus und Minus die Schriftgröße.\n\nIm Sprachmodus läuft der Text automatisch mit, während du sprichst. Probier es aus: Lies diesen Absatz einfach laut vor.\n\nMit „Spiegeln“ drehst du den Text für ein Teleprompter-Glas um. Viel Erfolg bei der Aufnahme!",
  }];
  saveScripts();
}
const settings = Object.assign({
  speed: 70, font: innerWidth < 700 ? 40 : 64, width: 82, markerPct: 8, mirrorH: false, mirrorV: false, camMode: "pip", lastId: null,
}, loadJSON(SETTINGS_KEY, {}));

function loadJSON(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; } catch { return fallback; }
}
function saveScripts(fromSync = false) { localStorage.setItem(STORE_KEY, JSON.stringify(scripts)); if (!fromSync && window.__tpSyncSchedule) window.__tpSyncSchedule(); }
function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function live() { return scripts.filter((s) => !s.deleted).sort((a, b) => b.updatedAt - a.updatedAt); }
function byId(id) { return scripts.find((s) => s.id === id && !s.deleted); }
function wordCount(t) { return (t.replace(/\[[^\]]*\]/g, " ").match(/\S+/g) || []).length; }
function fmtDur(sec) { sec = Math.max(0, Math.round(sec)); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`; }
function esc(s) { return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

/* ---------------- Ansichten ---------------- */

let current = null; // geöffnetes Skript
function show(view) {
  for (const v of ["library", "editor", "prompter"]) $(v).classList.toggle("hidden", v !== view);
  Remote.sendState();
}

function renderLibrary() {
  const list = live();
  $("scriptList").innerHTML = list.map((s) => {
    const words = wordCount(s.text);
    const first = s.text.trim().split("\n").find((l) => l.trim()) || "Leer";
    return `<li data-id="${s.id}"><div class="info"><div class="t">${esc(s.title || "Ohne Titel")}</div>
      <div class="p">${esc(first)}</div><div class="m">${words} Wörter · ca. ${fmtDur(words / WPM * 60)} min</div></div>
      <button class="primary go" data-play="${s.id}" title="Direkt starten">▶</button></li>`;
  }).join("");
  $("emptyHint").classList.toggle("hidden", list.length > 0);
  show("library");
}

$("scriptList").addEventListener("click", (e) => {
  const play = e.target.closest("[data-play]");
  const li = e.target.closest("li");
  if (play) openPrompter(byId(play.dataset.play));
  else if (li) openEditor(byId(li.dataset.id));
});
$("newScriptBtn").onclick = () => {
  const s = { id: uid(), title: "", text: "", updatedAt: Date.now() };
  scripts.push(s); saveScripts(); openEditor(s);
  $("titleInput").focus();
};

function openEditor(s) {
  if (!s) return;
  current = s;
  $("titleInput").value = s.title;
  $("textInput").value = s.text;
  updateStats();
  show("editor");
}
function updateStats() {
  const w = wordCount($("textInput").value);
  $("stats").textContent = `${w} Wörter · ca. ${fmtDur(w / WPM * 60)} min`;
}
function storeEdits() {
  if (!current) return;
  const t = $("titleInput").value, x = $("textInput").value;
  if (t !== current.title || x !== current.text) {
    current.title = t; current.text = x; current.updatedAt = Date.now(); saveScripts();
  }
}
$("titleInput").oninput = storeEdits;
$("textInput").oninput = () => { storeEdits(); updateStats(); };
$("backBtn").onclick = () => {
  storeEdits();
  if (current && !current.title.trim() && !current.text.trim()) { current.deleted = true; current.updatedAt = Date.now(); saveScripts(); }
  renderLibrary();
};
$("deleteBtn").onclick = () => {
  if (!current || !confirm(`„${current.title || "Ohne Titel"}“ löschen?`)) return;
  current.deleted = true; current.text = ""; current.updatedAt = Date.now(); saveScripts(); renderLibrary();
};
$("startBtn").onclick = () => { storeEdits(); openPrompter(current); };

/* ---------------- Prompter ---------------- */

const P = {
  pos: 0, playing: false, words: [], cur: 0, endPos: 1, last: 0, voice: false, counting: false,
};
const scroller = $("scroller"), stage = $("stage");

function buildText(text) {
  P.words = [];
  const paras = text.replace(/\r/g, "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  let html = "";
  for (const para of paras) {
    let out = "";
    for (const part of para.split(/(\[[^\]]*\])/)) {
      if (!part) continue;
      if (/^\[.*\]$/.test(part)) { out += `<span class="cue">${esc(part)}</span> `; continue; }
      for (const tok of part.split(/(\s+)/)) {
        if (!tok) continue;
        if (/^\s+$/.test(tok)) { out += tok.includes("\n") ? "<br>" : " "; continue; }
        const i = P.words.length;
        P.words.push({ norm: norm(tok) });
        out += `<span class="w" data-i="${i}">${esc(tok)}</span>`;
      }
    }
    html += `<p>${out}</p>`;
  }
  scroller.innerHTML = html + `<div class="end">— Ende —</div>`;
  scroller.querySelectorAll(".w").forEach((el) => { P.words[+el.dataset.i].el = el; });
}

function norm(w) {
  return w.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ß/g, "ss").replace(/[^\p{L}\p{N}]/gu, "");
}

function openPrompter(s) {
  if (!s) return;
  current = s;
  settings.lastId = s.id; saveSettings();
  buildText(s.text || "(Kein Text)");
  P.pos = 0; P.cur = 0; P.playing = false;
  applySettings();
  show("prompter");
  requestAnimationFrame(() => { measure(); render(); });
  wakeControls();
  WakeLock.on();
}

function applySettings() {
  scroller.style.fontSize = settings.font + "px";
  scroller.style.width = settings.width + "vw";
  stage.classList.toggle("mirror-h", settings.mirrorH);
  stage.classList.toggle("mirror-v", settings.mirrorV);
  $("mirrorHBtn").classList.toggle("on", settings.mirrorH);
  $("mirrorVBtn").classList.toggle("on", settings.mirrorV);
  $("speedRange").value = settings.speed; $("speedVal").textContent = settings.speed;
  $("fontRange").value = settings.font; $("fontVal").textContent = settings.font;
  $("marker").style.top = settings.markerPct + "%";
  $("markerRange").value = settings.markerPct; $("markerVal").textContent = settings.markerPct + "%";
  $("widthRange").value = settings.width; $("widthVal").textContent = settings.width + "%";
  $("camModeBtn").textContent = settings.camMode === "pip" ? "▣ Hintergrund" : "▢ Klein";
  measure();
}

function markerY() { return $("marker").offsetTop; }
function measure() {
  const endEl = scroller.querySelector(".end");
  P.endPos = Math.max(1, endEl ? endEl.offsetTop : scroller.scrollHeight);
}

function render() {
  P.pos = Math.min(Math.max(P.pos, 0), P.endPos);
  scroller.style.transform = `translate(-50%, ${markerY() - P.pos}px)`;
  $("progress").firstElementChild.style.width = (P.pos / P.endPos * 100).toFixed(2) + "%";
  const remain = (P.endPos - P.pos) / settings.speed;
  $("timeInfo").textContent = P.voice ? "Sprachmodus" : `noch ${fmtDur(remain)}`;
  $("playBtn").textContent = P.playing ? "❚❚" : "▶";
}

function loop(t) {
  const dt = P.last ? Math.min(0.1, (t - P.last) / 1000) : 0;
  P.last = t;
  if (!$("prompter").classList.contains("hidden")) {
    if (P.voice) {
      const w = P.words[Math.min(P.cur, P.words.length - 1)];
      if (w) {
        const target = w.el.offsetTop;
        P.pos += (target - P.pos) * Math.min(1, dt * 3.5);
      }
      render();
    } else if (P.playing) {
      P.pos += settings.speed * dt;
      if (P.pos >= P.endPos) { P.playing = false; wakeControls(); Remote.sendState(); }
      render();
    }
  }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

function togglePlay(force) {
  if (P.counting) return;
  if (P.voice) { setVoice(false); return; }
  const want = force ?? !P.playing;
  if (want && P.pos >= P.endPos) P.pos = 0;
  if (want && P.pos < 2) {
    countdown(() => { P.playing = true; render(); wakeControls(); Remote.sendState(); });
    return;
  }
  P.playing = want; render(); wakeControls(); Remote.sendState();
}

function countdown(done) {
  P.counting = true;
  const el = $("countdown");
  let n = 3;
  el.classList.remove("hidden"); el.textContent = n;
  const iv = setInterval(() => {
    n--;
    if (n <= 0) { clearInterval(iv); el.classList.add("hidden"); P.counting = false; done(); }
    else el.textContent = n;
  }, 800);
}

function changeSpeed(d) { settings.speed = Math.min(400, Math.max(10, settings.speed + d)); saveSettings(); applySettings(); render(); toast(`Tempo ${settings.speed}`); Remote.sendState(); }
function changeFont(d) { const ratio = P.pos / P.endPos; settings.font = Math.min(140, Math.max(24, settings.font + d)); saveSettings(); applySettings(); P.pos = ratio * P.endPos; render(); Remote.sendState(); }
function jump(px) { P.pos += px; if (P.voice) syncCurToPos(); render(); }
function restart() { P.pos = 0; P.cur = 0; markWords(); P.playing = false; render(); Remote.sendState(); }
function closePrompter() { P.playing = false; setVoice(false); Camera.off(); WakeLock.off(); renderLibrary(); }

/* Display bleibt im Prompter an (iPhone/Safari) */
const WakeLock = {
  lock: null, want: false,
  async on() { this.want = true; try { if (navigator.wakeLock && !this.lock) { this.lock = await navigator.wakeLock.request("screen"); this.lock.onrelease = () => { this.lock = null; }; } } catch {} },
  off() { this.want = false; if (this.lock) this.lock.release(); this.lock = null; },
};
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && WakeLock.want) WakeLock.on(); });

$("playBtn").onclick = () => togglePlay();
$("restartBtn").onclick = restart;
$("closeBtn").onclick = closePrompter;
$("speedRange").oninput = (e) => { settings.speed = +e.target.value; saveSettings(); applySettings(); render(); };
$("fontRange").oninput = (e) => { const r = P.pos / P.endPos; settings.font = +e.target.value; saveSettings(); applySettings(); P.pos = r * P.endPos; render(); };
$("widthRange").oninput = (e) => { const r = P.pos / P.endPos; settings.width = +e.target.value; saveSettings(); applySettings(); P.pos = r * P.endPos; render(); };
$("markerRange").oninput = (e) => { settings.markerPct = +e.target.value; saveSettings(); applySettings(); render(); };
$("mirrorHBtn").onclick = () => { settings.mirrorH = !settings.mirrorH; saveSettings(); applySettings(); };
$("mirrorVBtn").onclick = () => { settings.mirrorV = !settings.mirrorV; saveSettings(); applySettings(); };
addEventListener("resize", () => { const r = P.pos / P.endPos; measure(); P.pos = r * P.endPos; render(); });

/* Bedienelemente blenden sich beim Abspielen aus */
let fadeTimer = 0;
function wakeControls() {
  $("controls").classList.remove("faded");
  clearTimeout(fadeTimer);
  if (P.playing || P.voice) fadeTimer = setTimeout(() => $("controls").classList.add("faded"), 2500);
}
$("prompter").addEventListener("mousemove", wakeControls);

/* Ziehen = manuell scrollen, kurzes Tippen = Start/Pause */
let drag = null;
stage.addEventListener("pointerdown", (e) => { drag = { y: e.clientY, moved: false }; stage.setPointerCapture(e.pointerId); });
stage.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const dy = e.clientY - drag.y;
  if (Math.abs(dy) > 6) drag.moved = true;
  if (drag.moved) { jump(settings.mirrorV ? dy : -dy); drag.y = e.clientY; }
});
stage.addEventListener("pointerup", () => {
  if (drag && !drag.moved) { if ($("controls").classList.contains("faded")) wakeControls(); else togglePlay(); }
  drag = null;
});
stage.addEventListener("wheel", (e) => { e.preventDefault(); jump(e.deltaY); }, { passive: false });

addEventListener("keydown", (e) => {
  if ($("prompter").classList.contains("hidden") || e.metaKey || e.ctrlKey) return;
  if (e.target.tagName === "SELECT" || (e.target.tagName === "INPUT" && e.target.type !== "range")) return;
  const k = e.key;
  const map = {
    " ": () => togglePlay(), ArrowUp: () => changeSpeed(10), ArrowDown: () => changeSpeed(-10),
    "+": () => changeFont(4), "=": () => changeFont(4), "-": () => changeFont(-4),
    ArrowLeft: () => jump(-settings.font * 2), ArrowRight: () => jump(settings.font * 2),
    PageUp: () => jump(-innerHeight * 0.5), PageDown: () => jump(innerHeight * 0.5),
    Home: restart, Escape: closePrompter, m: () => $("mirrorHBtn").click(), s: () => $("voiceBtn").click(),
  };
  if (map[k]) { e.preventDefault(); map[k](); wakeControls(); }
});

let toastTimer = 0;
function toast(msg, html = false, ms = 1600) {
  const t = $("toast");
  if (html) t.innerHTML = msg; else t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => t.classList.add("hidden"), ms);
}

/* ---------------- Sprachsteuerung ---------------- */

const Speech = {
  native: !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.speech),
  rec: null, active: false,
  available() { return this.native || !!(window.SpeechRecognition || window.webkitSpeechRecognition); },
  start(onText, onError) {
    this.active = true;
    if (this.native) {
      window.__tpSpeech = onText;
      window.__tpSpeechStatus = (m) => setVoiceBadge(m);
      window.__tpSpeechError = (m) => { this.active = false; onError(m); };
      window.webkit.messageHandlers.speech.postMessage({ cmd: "start", lang: "de-DE" });
      return;
    }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const run = () => {
      const r = new SR();
      r.lang = "de-DE"; r.continuous = true; r.interimResults = true;
      r.onresult = (e) => {
        let txt = "";
        for (let i = 0; i < e.results.length; i++) txt += " " + e.results[i][0].transcript;
        onText(txt);
      };
      r.onerror = (e) => {
        if (e.error === "not-allowed" || e.error === "service-not-allowed") { this.active = false; onError("Mikrofon/Spracherkennung nicht erlaubt."); }
      };
      r.onend = () => { if (this.active) setTimeout(() => this.active && run(), 150); };
      r.onstart = () => setVoiceBadge("hört zu");
      this.rec = r;
      try { r.start(); } catch (err) { onError("Spracherkennung startet nicht: " + err.message); }
    };
    run();
  },
  stop() {
    this.active = false;
    if (this.native) window.webkit.messageHandlers.speech.postMessage({ cmd: "stop" });
    else if (this.rec) { try { this.rec.abort(); } catch {} this.rec = null; }
  },
};

function similar(a, b) {
  if (a === b) return true;
  if (a.length >= 5 && b.length >= 5 && a.slice(0, 5) === b.slice(0, 5)) return true;
  if (a.length >= 4 && b.length >= 4 && Math.abs(a.length - b.length) <= 1) {
    let diff = 0;
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) diff++;
    return diff <= 1;
  }
  return false;
}

/* Findet die Stelle im Skript, an der die zuletzt gesprochenen Wörter enden. */
function setVoiceBadge(status, heard = "") {
  $("voiceBadge").textContent = "🎙 " + status + (heard ? " · „" + heard + "“" : "");
}

function followSpeech(text) {
  setVoiceBadge("hört zu", text.trim().split(/\s+/).slice(-4).join(" "));
  const spoken = text.split(/\s+/).map(norm).filter(Boolean).slice(-8);
  if (!spoken.length || !P.words.length) return;
  let best = -1, bestScore = 0;
  const from = Math.max(0, P.cur - 2), to = Math.min(P.words.length - 1, P.cur + 45);
  for (let j = from; j <= to; j++) {
    let s = 0;
    for (let t = 0; t < Math.min(spoken.length, 5); t++) {
      const w = P.words[j - t];
      if (!w) break;
      if (similar(spoken[spoken.length - 1 - t], w.norm)) s += w.norm.length > 3 ? 1.5 : 1;
      else if (t === 0) { s = 0; break; }
    }
    s -= Math.max(0, j - P.cur) * 0.03;
    if (s > bestScore) { bestScore = s; best = j; }
  }
  const near = best >= 0 && best - P.cur <= 4;
  if (best >= 0 && (bestScore >= 2.4 || (near && bestScore >= 0.9))) {
    const next = Math.max(P.cur, best + 1);
    if (next !== P.cur) { P.cur = Math.min(next, P.words.length); markWords(); Remote.sendState(); }
  }
}

function markWords() {
  for (let i = 0; i < P.words.length; i++) {
    const el = P.words[i].el;
    el.classList.toggle("past", i < P.cur);
    el.classList.toggle("now", i === P.cur);
  }
}
function syncCurToPos() {
  let i = P.words.findIndex((w) => w.el.offsetTop >= P.pos - 2);
  P.cur = i < 0 ? P.words.length : i; markWords();
}

function setVoice(on) {
  if (on === P.voice) return;
  if (on && !Speech.available()) { toast("Spracherkennung ist hier nicht verfügbar.", false, 3000); return; }
  P.voice = on;
  $("voiceBtn").classList.toggle("on", on);
  $("voiceBadge").classList.toggle("hidden", !on);
  scroller.classList.toggle("voice", on);
  if (on) {
    P.playing = false;
    syncCurToPos();
    setVoiceBadge("startet …");
    Speech.start(followSpeech, (msg) => { toast(msg, false, 4000); setVoice(false); });
  } else {
    Speech.stop();
  }
  render(); wakeControls(); Remote.sendState();
}
$("voiceBtn").onclick = () => setVoice(!P.voice);

/* ---------------- Kamera & Aufnahme ---------------- */

const Camera = {
  stream: null, recorder: null, chunks: [], startedAt: 0, timer: 0, mime: "",
  async on() {
    if (!navigator.mediaDevices?.getUserMedia) { toast("Kamera ist hier nicht verfügbar.", false, 3000); return; }
    const size = { width: { ideal: 1920 }, height: { ideal: 1080 } };
    const want = (camId, micId) => ({
      video: camId ? { deviceId: { exact: camId }, ...size } : { facingMode: "user", ...size },
      audio: micId ? { deviceId: { exact: micId } } : true,
    });
    try {
      try { this.stream = await navigator.mediaDevices.getUserMedia(want(settings.camId, settings.micId)); }
      catch (e) {
        // Gespeichertes Gerät nicht angeschlossen → Standardgeräte
        if (!settings.camId && !settings.micId) throw e;
        this.stream = await navigator.mediaDevices.getUserMedia(want(null, null));
        toast("Gewählte Kamera/Mikrofon nicht gefunden – nutze Standard.", false, 3000);
      }
    } catch (err) { toast("Kein Kamerazugriff: " + err.message, false, 4000); return; }
    this.attach();
    $("camBtn").classList.add("on");
    $("camModeBtn").classList.remove("hidden");
    await this.listDevices();
    return true;
  },
  // Gerätenamen gibt es erst nach der Erlaubnis – deshalb nach dem Einschalten füllen.
  async listDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const devs = await navigator.mediaDevices.enumerateDevices();
    const curCam = this.stream?.getVideoTracks()[0]?.getSettings().deviceId;
    const curMic = this.stream?.getAudioTracks()[0]?.getSettings().deviceId;
    const fill = (sel, kind, cur, icon, fallback) => {
      const list = devs.filter((d) => d.kind === kind);
      sel.innerHTML = list.map((d, i) => `<option value="${esc(d.deviceId)}">${icon} ${esc(d.label || fallback + " " + (i + 1))}</option>`).join("");
      if (cur) sel.value = cur;
      sel.classList.toggle("hidden", !this.stream || list.length === 0);
    };
    fill($("camSelect"), "videoinput", curCam, "🎥", "Kamera");
    fill($("micSelect"), "audioinput", curMic, "🎤", "Mikrofon");
  },
  async switchTo(kind, id) {
    if (this.recorder && this.recorder.state === "recording") return;
    if (kind === "cam") settings.camId = id; else settings.micId = id;
    saveSettings();
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    await this.on();
  },
  attach() {
    const pip = settings.camMode === "pip";
    $("camPip").classList.toggle("hidden", !pip);
    $("camBg").classList.toggle("hidden", pip);
    $("camPip").srcObject = pip ? this.stream : null;
    $("camBg").srcObject = pip ? null : this.stream;
  },
  off() {
    if (this.recorder && this.recorder.state !== "inactive") this.recorder.stop();
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    for (const id of ["camPip", "camBg"]) { $(id).srcObject = null; $(id).classList.add("hidden"); }
    $("camBtn").classList.remove("on");
    $("camModeBtn").classList.add("hidden");
    $("camSelect").classList.add("hidden");
    $("micSelect").classList.add("hidden");
  },
  async record() {
    if (this.recorder && this.recorder.state === "recording") { this.recorder.stop(); return; }
    if (!this.stream && !(await this.on())) return; // Kamera bei Bedarf einschalten
    if (!window.MediaRecorder) { toast("Aufnehmen wird hier nicht unterstützt.", false, 3000); return; }
    const types = ["video/mp4;codecs=avc1,mp4a", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"];
    this.mime = types.find((t) => MediaRecorder.isTypeSupported(t)) || "";
    this.chunks = [];
    this.recorder = new MediaRecorder(this.stream, this.mime ? { mimeType: this.mime } : undefined);
    this.recorder.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data); };
    this.recorder.onstop = () => this.finish();
    this.recorder.start(1000);
    this.startedAt = Date.now();
    $("recBtn").classList.add("on"); $("recBtn").textContent = "■ Stopp";
    $("camSelect").disabled = $("micSelect").disabled = true; // während der Aufnahme nicht umschalten
    $("recBadge").classList.remove("hidden");
    this.timer = setInterval(() => { $("recTime").textContent = fmtDur((Date.now() - this.startedAt) / 1000); }, 500);
    Remote.sendState();
  },
  finish() {
    clearInterval(this.timer);
    $("recBtn").classList.remove("on"); $("recBtn").textContent = "● Aufnehmen";
    $("camSelect").disabled = $("micSelect").disabled = false;
    $("recBadge").classList.add("hidden");
    const type = this.recorder.mimeType || this.mime || "video/webm";
    const ext = type.includes("mp4") ? "mp4" : "webm";
    const blob = new Blob(this.chunks, { type });
    const d = new Date(), p = (n) => String(n).padStart(2, "0");
    const name = `Teleprompter-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.${ext}`;
    const file = new File([blob], name, { type });
    Remote.sendState();
    if (IS_TOUCH && navigator.canShare && navigator.canShare({ files: [file] })) {
      // Teilen braucht ein frisches Antippen – daher eigener Knopf.
      toast(`Aufnahme fertig (${fmtDur((Date.now() - this.startedAt) / 1000)}). <button class="primary" id="saveVid">Video sichern</button>`, true, 0);
      $("saveVid").onclick = async () => {
        try { await navigator.share({ files: [file] }); $("toast").classList.add("hidden"); } catch (e) { if (e.name !== "AbortError") toast("Teilen fehlgeschlagen: " + e.message, false, 3000); }
      };
      return;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    toast(NATIVE ? `Gespeichert in „Filme/Teleprompter“: ${name}` : `Video heruntergeladen: ${name}`, false, 4000);
  },
};
$("camBtn").onclick = () => (Camera.stream ? Camera.off() : Camera.on());
$("camModeBtn").onclick = () => { settings.camMode = settings.camMode === "pip" ? "bg" : "pip"; saveSettings(); applySettings(); Camera.attach(); };
$("recBtn").onclick = () => Camera.record();
$("camSelect").onchange = (e) => Camera.switchTo("cam", e.target.value);
$("micSelect").onchange = (e) => Camera.switchTo("mic", e.target.value);
navigator.mediaDevices?.addEventListener?.("devicechange", () => { if (Camera.stream) Camera.listDevices(); });

/* ---------------- Fernbedienung (nur Mac-App, Relais über lokalen Server) ---------------- */

const Remote = {
  ws: null, clients: 0, stateTimer: 0,
  init() {
    if (!NATIVE) return;
    $("remoteInfoBtn").classList.remove("hidden");
    $("remoteInfoBtn").onclick = () => {
      $("remoteQr").src = NATIVE.qr; $("remoteUrl").textContent = NATIVE.remoteURL; $("remotePin").textContent = NATIVE.pin;
      $("remoteClients").textContent = this.clients ? `${this.clients} Fernbedienung(en) verbunden ✓` : "Noch keine Fernbedienung verbunden.";
      $("remoteDialog").showModal();
    };
    this.connect();
  },
  connect() {
    const ws = new WebSocket(`ws://${location.hostname}:${NATIVE.wsPort}`);
    ws.onopen = () => { ws.send(JSON.stringify({ type: "hello", role: "prompter", pin: NATIVE.pin })); this.sendState(); };
    ws.onmessage = (e) => { try { this.handle(JSON.parse(e.data)); } catch {} };
    ws.onclose = () => { this.ws = null; setTimeout(() => this.connect(), 2000); };
    this.ws = ws;
  },
  handle(m) {
    if (m.type === "clients") { this.clients = m.remotes; $("remoteClients").textContent = this.clients ? `${this.clients} Fernbedienung(en) verbunden ✓` : "Noch keine Fernbedienung verbunden."; if (m.remotes) this.sendState(); return; }
    if (m.type === "hello-remote") { this.sendState(); return; }
    if (m.type !== "cmd") return;
    const inPrompter = !$("prompter").classList.contains("hidden");
    if (m.cmd === "open") { openPrompter(byId(m.id)); return; }
    if (!inPrompter) { if (m.cmd === "toggle" && settings.lastId && byId(settings.lastId)) openPrompter(byId(settings.lastId)); return; }
    const acts = {
      toggle: () => togglePlay(), faster: () => changeSpeed(10), slower: () => changeSpeed(-10),
      back: () => jump(-settings.font * 3), fwd: () => jump(settings.font * 3), restart, close: closePrompter,
      fontUp: () => changeFont(4), fontDown: () => changeFont(-4), voice: () => setVoice(!P.voice),
      rec: () => Camera.record(),
    };
    if (acts[m.cmd]) { acts[m.cmd](); wakeControls(); }
  },
  sendState() {
    if (!this.ws || this.ws.readyState !== 1) return;
    clearTimeout(this.stateTimer);
    this.stateTimer = setTimeout(() => {
      const inPrompter = !$("prompter").classList.contains("hidden");
      this.ws.send(JSON.stringify({
        type: "state", inPrompter, playing: P.playing, voice: P.voice, speed: settings.speed, font: settings.font,
        title: current?.title || "", progress: P.endPos ? P.pos / P.endPos : 0,
        recording: !!(Camera.recorder && Camera.recorder.state === "recording"),
        scripts: live().map((s) => ({ id: s.id, title: s.title || "Ohne Titel" })),
      }));
    }, 120);
  },
};

/* ---------------- Sync über privates GitHub-Repo (wie To-Do-App) ---------------- */

const Sync = {
  FILE: "scripts.json", CFG: "tpSyncConfig", META: "tpSyncMeta",
  cfg: loadJSON("tpSyncConfig", null), meta: loadJSON("tpSyncMeta", {}),
  busy: false, queued: false, error: "", timer: 0,

  b64(str) { let bin = ""; new TextEncoder().encode(str).forEach((b) => { bin += String.fromCharCode(b); }); return btoa(bin); },
  unb64(b) { const bin = atob(b.replace(/\s/g, "")); return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))); },
  err(msg, extra = {}) { return Object.assign(new Error(msg), extra); },
  httpMsg(st) {
    return st === 401 ? "Das Token wurde abgelehnt (ungültig oder abgelaufen)."
      : st === 403 ? "GitHub verweigert den Zugriff (Token-Rechte oder Limit)."
      : st === 404 ? "Repository nicht gefunden oder das Token hat keinen Zugriff darauf." : `GitHub-Fehler ${st}.`;
  },
  async gh(cfg, path, method = "GET", body) {
    try {
      return await fetch(`https://api.github.com/repos/${cfg.repo}${path}${method === "GET" ? (path.includes("?") ? "&" : "?") + "_=" + Date.now() : ""}`, {
        method, cache: "no-store",
        headers: Object.assign({ Authorization: `Bearer ${cfg.token}`, Accept: "application/vnd.github+json" }, body ? { "Content-Type": "application/json" } : {}),
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch { throw this.err("Keine Verbindung zu GitHub.", { offline: true }); }
  },
  async fetchRemote(cfg) {
    const res = await this.gh(cfg, `/contents/${this.FILE}`);
    if (res.status === 404) {
      const repo = await this.gh(cfg, "");
      if (!repo.ok) throw this.err(this.httpMsg(repo.status));
      return null; // Datei gibt es noch nicht
    }
    if (!res.ok) throw this.err(this.httpMsg(res.status));
    const json = await res.json();
    const data = JSON.parse(this.unb64(json.content));
    return { sha: json.sha, scripts: Array.isArray(data.scripts) ? data.scripts : [] };
  },
  async push(cfg, list, sha) {
    const body = { message: "Sync", content: this.b64(JSON.stringify({ version: 1, scripts: list })) };
    if (sha) body.sha = sha;
    const res = await this.gh(cfg, `/contents/${this.FILE}`, "PUT", body);
    if (res.status === 409 || res.status === 422) throw this.err("Konflikt", { conflict: true });
    if (!res.ok) throw this.err(this.httpMsg(res.status));
  },
  // Pro Skript gewinnt die neueste Änderung; Löschungen bleiben 60 Tage als Markierung.
  merge(a, b) {
    const m = new Map();
    for (const t of a.concat(b)) {
      const cur = m.get(t.id);
      if (!cur) { m.set(t.id, t); continue; }
      const d = (t.updatedAt || 0) - (cur.updatedAt || 0);
      if (d > 0 || (d === 0 && JSON.stringify(t) > JSON.stringify(cur))) m.set(t.id, t);
    }
    return [...m.values()].filter((t) => !(t.deleted && Date.now() - t.updatedAt > 60 * 86400000));
  },
  canon(list) { return JSON.stringify([...list].sort((x, y) => (x.id < y.id ? -1 : 1))); },
  // Während getippt wird, nichts unter den Fingern austauschen.
  busyUser() { const a = document.activeElement; return !$("editor").classList.contains("hidden") && (a === $("textInput") || a === $("titleInput")); },

  schedule(ms = 1500) { if (!this.cfg) return; clearTimeout(this.timer); this.timer = setTimeout(() => this.run(), ms); },
  async run() {
    if (!this.cfg) return;
    if (this.busy) { this.queued = true; return; }
    if (this.busyUser()) { this.schedule(3000); return; }
    this.busy = true; this.error = ""; this.render();
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const remote = await this.fetchRemote(this.cfg);
        if (this.busyUser()) { this.queued = true; return; }
        const merged = this.merge(scripts, remote ? remote.scripts : []);
        if (this.canon(merged) !== this.canon(scripts)) this.apply(merged);
        if (remote && this.canon(remote.scripts) === this.canon(merged)) break;
        try { await this.push(this.cfg, merged, remote && remote.sha); break; }
        catch (e) { if (!e.conflict || attempt === 2) throw e; }
      }
      this.meta.lastSync = Date.now();
      localStorage.setItem(this.META, JSON.stringify(this.meta));
    } catch (e) {
      this.error = e.message || "Sync fehlgeschlagen.";
    } finally {
      this.busy = false; this.render();
      if (this.queued) { this.queued = false; this.schedule(); }
    }
  },
  apply(merged) {
    scripts = merged;
    saveScripts(true);
    if (current) current = scripts.find((x) => x.id === current.id) || current;
    if (!$("library").classList.contains("hidden")) renderLibrary();
    else if (!$("editor").classList.contains("hidden") && current) {
      if (current.deleted) renderLibrary();
      else { $("titleInput").value = current.title; $("textInput").value = current.text; updateStats(); }
    }
  },
  ago(ms) {
    const sec = Math.round((Date.now() - ms) / 1000);
    if (sec < 45) return "gerade eben";
    const min = Math.round(sec / 60);
    if (min < 90) return `vor ${min} Min`;
    const h = Math.round(min / 60);
    return h < 36 ? `vor ${h} Std` : `vor ${Math.round(h / 24)} Tagen`;
  },
  render() {
    const b = $("syncBtn");
    let state = "off", text = "Sync einrichten", line = "";
    if (this.cfg) {
      if (this.busy) { state = "busy"; text = "Gleiche ab …"; }
      else if (this.error) { state = "error"; text = "Sync-Problem"; }
      else { state = "ok"; text = this.meta.lastSync ? `Sync · ${this.ago(this.meta.lastSync)}` : "Sync verbunden"; }
      line = `Verbunden mit ${this.cfg.repo}. ` + (this.error || (this.meta.lastSync ? `Zuletzt abgeglichen: ${this.ago(this.meta.lastSync)}.` : "Noch nicht abgeglichen."));
    }
    b.dataset.state = state; b.textContent = text;
    $("syncStatusLine").textContent = line;
    $("syncStatusLine").classList.toggle("is-error", !!(this.cfg && this.error));
    const on = !!this.cfg;
    $("syncSetup").classList.toggle("hidden", on);
    $("syncConnectBtn").classList.toggle("hidden", on);
    for (const id of ["syncNowBtn", "syncCopyBtn", "syncDisconnectBtn"]) $(id).classList.toggle("hidden", !on);
  },
  msg(t, isErr = false) { const m = $("syncMessage"); m.textContent = t; m.classList.toggle("hidden", !t); m.classList.toggle("is-error", isErr); },
  parse(raw) {
    const t = raw.trim(), i = t.indexOf(":");
    if (i < 1) return null;
    const repo = t.slice(0, i).trim(), token = t.slice(i + 1).trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || token.length < 20 || /\s/.test(token)) return null;
    return { repo, token };
  },
  async connect() {
    const cfg = this.parse($("syncCode").value);
    if (!cfg) { this.msg("Das passt nicht: erwartet wird benutzername/teleprompter-data:Token (ohne Leerzeichen).", true); return; }
    $("syncConnectBtn").disabled = true; this.msg("Prüfe Zugang …");
    try {
      await this.fetchRemote(cfg);
      this.cfg = cfg; localStorage.setItem(this.CFG, JSON.stringify(cfg));
      $("syncCode").value = ""; this.msg(""); this.render();
      await this.run();
      this.msg(this.error || "Verbunden. Die Skripte sind jetzt abgeglichen.", !!this.error);
    } catch (e) { this.msg(e.message || "Verbinden fehlgeschlagen.", true); }
    finally { $("syncConnectBtn").disabled = false; }
  },
  disconnect() {
    if (!confirm("Sync auf diesem Gerät trennen? Die Skripte hier bleiben erhalten.")) return;
    this.cfg = null; this.meta = {}; this.error = "";
    localStorage.removeItem(this.CFG); localStorage.removeItem(this.META);
    this.msg("Getrennt. Die Skripte auf diesem Gerät bleiben erhalten."); this.render();
  },
  async copy() {
    const code = `${this.cfg.repo}:${this.cfg.token}`;
    try { await navigator.clipboard.writeText(code); this.msg("Sync-Code kopiert – auf dem anderen Gerät einfügen. Nicht weitergeben!"); }
    catch { $("syncSetup").classList.remove("hidden"); $("syncCode").value = code; $("syncCode").select(); this.msg("Code markiert – mit ⌘C kopieren."); }
  },
  init() {
    window.__tpSyncSchedule = () => this.schedule();
    $("syncBtn").onclick = () => { this.msg(""); this.render(); $("syncDialog").showModal(); };
    $("syncConnectBtn").onclick = () => this.connect();
    $("syncNowBtn").onclick = () => this.run();
    $("syncDisconnectBtn").onclick = () => this.disconnect();
    $("syncCopyBtn").onclick = () => this.copy();
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") this.schedule(300); });
    setInterval(() => { if ($("prompter").classList.contains("hidden")) this.schedule(0); }, 60000);
    setInterval(() => { if (this.cfg && !this.busy) this.render(); }, 30000);
    this.render();
    this.schedule(500);
  },
};

/* ---------------- Start ---------------- */
Sync.init();
Remote.init();
setInterval(() => { if (P.playing || P.voice) Remote.sendState(); }, 800); // Fortschritt für die Fernbedienung
renderLibrary();
