'use strict';
/*
 * Label Camera (web). Stamps a photo with a label and saves it as a new JPEG.
 *
 * Safeguards (kept from the Android version):
 *  - A preset stamp always carries the amber MANUALLY ENTERED band. No setting hides it.
 *  - The saved JPEG is re-encoded from a canvas, so it carries no EXIF GPS or
 *    camera date. Typed values exist only as visible text on the stamp.
 *  - In Live GPS mode, a photo picked from the gallery that was not just taken
 *    gets a band saying it was stamped later, so an old photo can't pass as new.
 */

const BADGE = 'MANUALLY ENTERED – not GPS/clock verified';
const LATE_BADGE = 'STAMPED LATER – photo time not verified';
const BRAND = 'LABEL CAM';
const MAX_SIDE = 4096;          // keeps phones from running out of memory
const FRESH_MS = 3 * 60 * 1000; // a file newer than this counts as "just taken"

const LS = { presets: 'lc.presets', active: 'lc.active', style: 'lc.style' };
const DEFAULT_STYLE = { size: 'M', pos: 'bottom', date: 'long', clock: '12', liveTitle: '' };

const $ = sel => document.querySelector(sel);
const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const pad = n => String(n).padStart(2, '0');
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

let presets = Array.isArray(load(LS.presets, [])) ? load(LS.presets, []) : [];
let activeId = load(LS.active, 'live');
let style = { ...DEFAULT_STYLE, ...load(LS.style, {}) };
let gps = { state: 'off', fix: null, watch: null };

/* ---------------- time and coordinates ---------------- */

/** "+05:30" / "-4" / "5:30" -> minutes, or null when invalid. */
function parseOffset(text) {
  const m = String(text || '').trim().replace(/^(GMT|UTC)\s*/i, '').match(/^([+-]?)(\d{1,2})(?::?(\d{2}))?$/);
  if (!m) return null;
  const h = +m[2], mi = +(m[3] || 0);
  if (mi > 59) return null;
  const total = (m[1] === '-' ? -1 : 1) * (h * 60 + mi);
  return total >= -12 * 60 && total <= 14 * 60 ? total : null;
}
function formatOffset(min) {
  const sign = min < 0 ? '-' : '+', a = Math.abs(min);
  return `GMT ${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
function parseCoord(text, limit) {
  const t = String(text || '').trim();
  if (!t) return { empty: true };
  const v = Number(t.replace(',', '.'));
  return Number.isFinite(v) && Math.abs(v) <= limit ? { value: v } : { error: true };
}

/** Wall-clock parts -> "Sat, 12 Dec 2026 12:21 PM GMT +05:30" (per style). */
function formatWhen(p, offsetMin) {
  const dt = new Date(Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi));
  const wd = dt.toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });
  const mon = dt.toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
  const date = style.date === 'dmy' ? `${pad(p.d)}/${pad(p.mo)}/${p.y}`
    : style.date === 'iso' ? `${p.y}-${pad(p.mo)}-${pad(p.d)}`
    : `${wd}, ${pad(p.d)} ${mon} ${p.y}`;
  const time = style.clock === '24' ? `${pad(p.h)}:${pad(p.mi)}`
    : `${(p.h % 12) || 12}:${pad(p.mi)} ${p.h < 12 ? 'AM' : 'PM'}`;
  return `${date}  ${time}  ${formatOffset(offsetMin)}`;
}
function nowParts() {
  const d = new Date();
  return { parts: { y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate(), h: d.getHours(), mi: d.getMinutes() },
           offset: -d.getTimezoneOffset() };
}
const coordLine = (lat, lon) => `Lat ${lat.toFixed(6)}°  Long ${lon.toFixed(6)}°`;

/* ---------------- label content ---------------- */

/** What to print for the active mode. `opts.late` marks a gallery photo in Live mode. */
function buildLabel(preset, opts = {}) {
  if (preset) {
    const lines = [];
    if (preset.address) lines.push(preset.address);
    if (preset.lat !== '' && preset.lon !== '' && preset.lat != null && preset.lon != null) {
      lines.push(coordLine(Number(preset.lat), Number(preset.lon)));
    }
    if (preset.useNow) {
      const n = nowParts();
      lines.push(formatWhen(n.parts, n.offset));
    } else {
      const [y, mo, d] = preset.date.split('-').map(Number);
      const [h, mi] = preset.time.split(':').map(Number);
      lines.push(formatWhen({ y, mo, d, h, mi }, parseOffset(preset.offset) ?? 0));
    }
    if (preset.note) lines.push(preset.note);
    return { badge: BADGE, title: preset.place, lines };
  }
  const lines = [];
  if (gps.fix) {
    lines.push(coordLine(gps.fix.lat, gps.fix.lon));
    if (gps.fix.acc != null) lines.push(`Accuracy ±${Math.round(gps.fix.acc)} m (device browser)`);
  } else {
    lines.push('Location unavailable');
  }
  const n = nowParts();
  lines.push(formatWhen(n.parts, n.offset));
  return { badge: opts.late ? LATE_BADGE : null, title: style.liveTitle.trim() || 'Live location', lines };
}

/* ---------------- drawing ---------------- */

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) { ctx.roundRect(x, y, w, h, r); return; }
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
/** Wraps text to maxW, at most maxLines lines; the last line ends with an ellipsis if cut. */
function wrap(ctx, text, maxW, maxLines) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const out = [];
  let line = '';
  for (const w of words) {
    const t = line ? line + ' ' + w : w;
    if (ctx.measureText(t).width <= maxW || !line) { line = t; continue; }
    out.push(line); line = w;
    if (out.length === maxLines) break;
  }
  if (out.length < maxLines && line) out.push(line);
  else if (line && out.length === maxLines) {
    let last = out[maxLines - 1] + '…';
    while (ctx.measureText(last).width > maxW && last.length > 1) last = last.slice(0, -2) + '…';
    out[maxLines - 1] = last;
  }
  return out.map(l => {
    if (ctx.measureText(l).width <= maxW) return l;
    let s = l; while (ctx.measureText(s + '…').width > maxW && s.length > 1) s = s.slice(0, -1);
    return s + '…';
  });
}

const SANS = 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
const MONO = 'ui-monospace, "Roboto Mono", Menlo, Consolas, monospace';

function drawStamp(ctx, W, H, label) {
  const k = Math.min(W, H) / 1080 * ({ S: 0.8, M: 1, L: 1.25 }[style.size] || 1);
  const margin = 22 * k, padX = 26 * k, padY = 20 * k;
  const titleF = 44 * k, bodyF = 30 * k, badgeF = 24 * k, brandF = 20 * k;
  const boxW = W - 2 * margin, innerW = boxW - 2 * padX;

  ctx.font = `700 ${brandF}px ${MONO}`;
  const brandW = ctx.measureText(BRAND).width;

  ctx.font = `700 ${titleF}px ${SANS}`;
  const titleLines = wrap(ctx, label.title, innerW - brandW - 16 * k, 2);
  ctx.font = `400 ${bodyF}px ${SANS}`;
  const bodyLines = label.lines.flatMap(l => wrap(ctx, l, innerW, 2));

  const badgeH = label.badge ? badgeF * 1.9 : 0;
  const titleLH = titleF * 1.22, bodyLH = bodyF * 1.38;
  const boxH = badgeH + padY + titleLines.length * titleLH + 6 * k + bodyLines.length * bodyLH + padY;
  const x = margin, y = style.pos === 'top' ? margin : H - margin - boxH;
  const r = 18 * k;

  ctx.save();
  ctx.textBaseline = 'alphabetic';
  roundRect(ctx, x, y, boxW, boxH, r);
  ctx.fillStyle = 'rgba(8, 14, 32, 0.62)';
  ctx.fill();

  let cy = y;
  if (label.badge) {
    ctx.save();
    roundRect(ctx, x, y, boxW, boxH, r); ctx.clip();
    ctx.fillStyle = '#F59E0B';
    ctx.fillRect(x, y, boxW, badgeH);
    ctx.fillStyle = '#111111';
    ctx.font = `700 ${badgeF}px ${MONO}`;
    const t = wrap(ctx, label.badge, innerW, 1)[0];
    ctx.fillText(t, x + padX, y + badgeH / 2 + badgeF * 0.36);
    ctx.restore();
    cy += badgeH;
  }
  cy += padY;

  ctx.fillStyle = 'rgba(255,255,255,0.75)';
  ctx.font = `700 ${brandF}px ${MONO}`;
  ctx.fillText(BRAND, x + boxW - padX - brandW, cy + brandF);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = `700 ${titleF}px ${SANS}`;
  for (const l of titleLines) { cy += titleLH; ctx.fillText(l, x + padX, cy - titleF * 0.22); }
  cy += 6 * k;
  ctx.font = `400 ${bodyF}px ${SANS}`;
  ctx.fillStyle = 'rgba(255,255,255,0.93)';
  for (const l of bodyLines) { cy += bodyLH; ctx.fillText(l, x + padX, cy - bodyF * 0.32); }
  ctx.restore();
}

/* ---------------- photo processing ---------------- */

async function decode(file) {
  try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch {
    return await new Promise((res, rej) => {
      const img = new Image(); const url = URL.createObjectURL(file);
      img.onload = () => { URL.revokeObjectURL(url); res(img); };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('This file is not an image the browser can open.')); };
      img.src = url;
    });
  }
}

async function stampFile(file, fromCamera) {
  const src = await decode(file);
  const sw = src.width, sh = src.height;
  const scale = Math.min(1, MAX_SIDE / Math.max(sw, sh));
  const W = Math.round(sw * scale), H = Math.round(sh * scale);
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(src, 0, 0, W, H);
  if (src.close) src.close();

  const preset = activePreset();
  const late = !preset && !(fromCamera && Date.now() - file.lastModified < FRESH_MS);
  const label = buildLabel(preset, { late });
  drawStamp(ctx, W, H, label);
  const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.92));
  if (!blob) throw new Error('Could not create the image (out of memory?).');
  return { blob, name: fileName(label) };
}

function fileName(label) {
  const n = nowParts().parts;
  const slug = label.title.normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 40) || 'photo';
  return `LabelCam_${slug}_${n.y}${pad(n.mo)}${pad(n.d)}_${pad(n.h)}${pad(n.mi)}${pad(new Date().getSeconds())}.jpg`;
}

async function handleFiles(files, fromCamera) {
  const list = [...files].filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name));
  if (!list.length) return;
  for (const file of list) {
    const holder = document.createElement('div');
    holder.className = 'result';
    holder.innerHTML = '<div class="busy">Stamping…</div>';
    $('#results').prepend(holder);
    try {
      const { blob, name } = await stampFile(file, fromCamera);
      showResult(holder, blob, name);
    } catch (e) {
      holder.innerHTML = '';
      const p = document.createElement('div'); p.className = 'busy error';
      p.textContent = e.message || 'Could not stamp this photo.';
      holder.append(p);
    }
  }
}

function showResult(holder, blob, name) {
  const url = URL.createObjectURL(blob);
  holder.innerHTML = '';
  const img = document.createElement('img'); img.src = url; img.alt = 'Stamped photo';
  const row = document.createElement('div'); row.className = 'row';
  const dl = document.createElement('a'); dl.href = url; dl.download = name;
  dl.className = 'btnlike primary'; dl.textContent = '⬇ Save';
  row.append(dl);
  const file = new File([blob], name, { type: 'image/jpeg' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    const sh = document.createElement('button'); sh.type = 'button'; sh.className = 'secondary'; sh.textContent = 'Share';
    sh.onclick = () => navigator.share({ files: [file] }).catch(() => {});
    row.append(sh);
  }
  const rm = document.createElement('button'); rm.type = 'button'; rm.className = 'danger'; rm.textContent = 'Remove';
  rm.onclick = () => { URL.revokeObjectURL(url); holder.remove(); };
  row.append(rm);
  holder.append(img, row);
}

/* ---------------- in-page camera (computers) ---------------- */

// Phones: the file input with `capture` opens the phone's own camera app, which is
// the best camera. Computers ignore `capture` and show a file picker, so there
// the webcam is shown in the page instead.
const isPhone = () => matchMedia('(pointer: coarse)').matches;
let cam = { stream: null, facing: 'environment' };

function stopCamera() {
  if (cam.stream) cam.stream.getTracks().forEach(t => t.stop());
  cam.stream = null;
  $('#camVideo').srcObject = null;
}

async function startCamera() {
  stopCamera();
  $('#camError').textContent = '';
  $('#btnShutter').disabled = true;
  try {
    cam.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: cam.facing, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false
    });
    $('#camVideo').srcObject = cam.stream;
    $('#btnShutter').disabled = false;
  } catch (e) {
    $('#camError').textContent = e && e.name === 'NotAllowedError'
      ? 'Camera permission was refused. Allow it in the browser’s address bar, or use "Choose from gallery".'
      : 'No camera found on this device. Use "Choose from gallery" instead.';
  }
}

function takePhoto() {
  if (isPhone() || !navigator.mediaDevices?.getUserMedia || !window.isSecureContext) {
    $('#camInput').click();
    return;
  }
  $('#dlgCamera').showModal();
  startCamera();
}

async function shutter() {
  const v = $('#camVideo');
  if (!cam.stream || !v.videoWidth) return;
  const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.95));
  $('#dlgCamera').close();
  if (blob) handleFiles([new File([blob], 'camera.jpg', { type: 'image/jpeg', lastModified: Date.now() })], true);
}

/* ---------------- GPS (Live mode) ---------------- */

function startGps() {
  if (gps.watch != null) return;
  if (!('geolocation' in navigator)) { gps.state = 'unsupported'; renderModeInfo(); return; }
  if (!window.isSecureContext) { gps.state = 'insecure'; renderModeInfo(); return; }
  gps.state = 'waiting'; renderModeInfo();
  gps.watch = navigator.geolocation.watchPosition(
    p => { gps.fix = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }; gps.state = 'ok'; renderModeInfo(); },
    err => { gps.state = err.code === 1 ? 'denied' : 'error'; renderModeInfo(); },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 }
  );
}
function stopGps() {
  if (gps.watch != null) navigator.geolocation.clearWatch(gps.watch);
  gps = { state: 'off', fix: null, watch: null };
}

/* ---------------- mode UI ---------------- */

const activePreset = () => (activeId === 'live' ? null : presets.find(p => p.id === activeId) || null);

function renderModes() {
  if (activeId !== 'live' && !presets.some(p => p.id === activeId)) { activeId = 'live'; save(LS.active, activeId); }
  const sel = $('#modeSelect');
  sel.innerHTML = '';
  sel.append(new Option('Live GPS (this device, now)', 'live'));
  for (const p of [...presets].sort((a, b) => a.name.localeCompare(b.name))) sel.append(new Option(`Preset: ${p.name}`, p.id));
  sel.value = activeId;
  if (activeId === 'live') startGps(); else stopGps();
  renderModeInfo();
}

function renderModeInfo() {
  const el = $('#modeInfo');
  const p = activePreset();
  if (p) {
    el.textContent = `Stamps "${p.place}"${p.useNow ? ' with the current time' : ` dated ${p.date} ${p.time}`}, marked MANUALLY ENTERED.`;
    return;
  }
  el.textContent = {
    off: '', waiting: 'Getting your location…',
    ok: gps.fix ? `Location ready (±${Math.round(gps.fix.acc)} m).` : '',
    denied: 'Location permission was refused. Photos will say "Location unavailable".',
    error: 'Location not available right now. Photos will say "Location unavailable".',
    unsupported: 'This browser has no location support.',
    insecure: 'Location needs the site to be opened over https.'
  }[gps.state] || '';
}

/* ---------------- presets dialog ---------------- */

function renderPresetList() {
  const ul = $('#presetList');
  ul.innerHTML = '';
  if (!presets.length) {
    const li = document.createElement('li'); li.className = 'empty';
    li.textContent = 'No presets yet. Tap "New preset" to save a place, date and time.';
    ul.append(li); return;
  }
  for (const p of [...presets].sort((a, b) => a.name.localeCompare(b.name))) {
    const li = document.createElement('li');
    const name = document.createElement('div'); name.className = 'pname'; name.textContent = p.name;
    if (p.id === activeId) { const t = document.createElement('span'); t.className = 'tag'; t.textContent = 'IN USE'; name.append(t); }
    const meta = document.createElement('div'); meta.className = 'pmeta';
    meta.textContent = [p.place, p.useNow ? 'current time' : `${p.date} ${p.time} ${formatOffset(parseOffset(p.offset) ?? 0)}`].join(' · ');
    const row = document.createElement('div'); row.className = 'row';
    const mk = (txt, cls, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = cls; b.textContent = txt; b.onclick = fn; row.append(b); };
    mk('Use', 'primary', () => { setActive(p.id); $('#dlgPresets').close(); });
    mk('Edit', 'secondary', () => openEditor(p));
    mk('Duplicate', 'secondary', () => { presets.push({ ...p, id: uid(), name: (p.name + ' copy').slice(0, 40) }); persist(); });
    mk('Delete', 'danger', () => {
      if (!confirm(`Delete preset "${p.name}"?`)) return;
      presets = presets.filter(x => x.id !== p.id); persist();
    });
    li.append(name, meta, row);
    ul.append(li);
  }
}

function persist() { save(LS.presets, presets); renderPresetList(); renderModes(); }
function setActive(id) { activeId = id; save(LS.active, id); renderModes(); renderPresetList(); }

/* ---------------- preset editor ---------------- */

let editing = null;

function openEditor(p) {
  editing = p ? p.id : null;
  const n = nowParts();
  const v = p || { name: '', place: '', address: '', lat: '', lon: '', useNow: false,
    date: `${n.parts.y}-${pad(n.parts.mo)}-${pad(n.parts.d)}`, time: `${pad(n.parts.h)}:${pad(n.parts.mi)}`,
    offset: formatOffset(n.offset).replace('GMT ', ''), note: '' };
  $('#editorTitle').textContent = p ? 'Edit preset' : 'New preset';
  $('#fName').value = v.name; $('#fPlace').value = v.place; $('#fAddress').value = v.address;
  $('#fLat').value = v.lat ?? ''; $('#fLon').value = v.lon ?? ''; $('#fUseNow').checked = !!v.useNow;
  $('#fDate').value = v.date; $('#fTime').value = v.time; $('#fOffset').value = v.offset; $('#fNote').value = v.note || '';
  $('#editorError').textContent = '';
  syncWhen(); drawEditorPreview();
  $('#dlgEditor').showModal();
}

/** Reads the form. Returns { preset } or { error }. Partial values are allowed for the preview. */
function readForm(strict) {
  const g = id => $(id).value.trim();
  const lat = parseCoord(g('#fLat'), 90), lon = parseCoord(g('#fLon'), 180);
  const off = parseOffset(g('#fOffset'));
  const useNow = $('#fUseNow').checked;
  const p = {
    id: editing || uid(), name: g('#fName'), place: g('#fPlace'), address: g('#fAddress'),
    lat: lat.value ?? '', lon: lon.value ?? '', useNow,
    date: g('#fDate'), time: g('#fTime'), offset: g('#fOffset'), note: g('#fNote')
  };
  if (!strict) {
    if (!p.date) p.date = '2026-01-01';
    if (!p.time) p.time = '00:00';
    if (off == null) p.offset = '+00:00';
    if (!p.place) p.place = 'Place name';
    return { preset: p };
  }
  if (!p.name) return { error: 'Give the preset a name.' };
  if (!p.place) return { error: 'Type the place for the stamp title.' };
  if (lat.error) return { error: 'Latitude must be a number between -90 and 90.' };
  if (lon.error) return { error: 'Longitude must be a number between -180 and 180.' };
  if (lat.empty !== lon.empty) return { error: 'Fill in both latitude and longitude, or leave both empty.' };
  if (!useNow) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date)) return { error: 'Pick a date, or tick "Use the current date and time".' };
    if (!/^\d{2}:\d{2}$/.test(p.time)) return { error: 'Pick a time.' };
    if (off == null) return { error: 'GMT offset should look like +05:30 (between -12:00 and +14:00).' };
  }
  return { preset: p };
}

function syncWhen() { $('#fixedWhen').style.display = $('#fUseNow').checked ? 'none' : ''; }

function drawEditorPreview() {
  const c = $('#editorPreview'), ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, c.width, c.height);
  g.addColorStop(0, '#5A7BB5'); g.addColorStop(0.55, '#7D9A6B'); g.addColorStop(1, '#3E5A3A');
  ctx.fillStyle = g; ctx.fillRect(0, 0, c.width, c.height);
  drawStamp(ctx, c.width, c.height, buildLabel(readForm(false).preset));
}

/* ---------------- backup / restore ---------------- */

function exportPresets() {
  const blob = new Blob([JSON.stringify({ app: 'label-camera-web', version: 1, presets }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = 'label-camera-presets.json';
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

async function importPresets(file) {
  try {
    const data = JSON.parse(await file.text());
    const list = Array.isArray(data) ? data : data.presets;
    if (!Array.isArray(list)) throw new Error();
    const str = (v, n) => String(v ?? '').slice(0, n);
    let added = 0;
    for (const raw of list) {
      if (!raw || !raw.name || !raw.place) continue;
      presets.push({
        id: uid(), name: str(raw.name, 40), place: str(raw.place, 80), address: str(raw.address, 200),
        lat: parseCoord(raw.lat, 90).value ?? '', lon: parseCoord(raw.lon, 180).value ?? '',
        useNow: !!raw.useNow,
        date: /^\d{4}-\d{2}-\d{2}$/.test(raw.date) ? raw.date : '2026-01-01',
        time: /^\d{2}:\d{2}$/.test(raw.time) ? raw.time : '00:00',
        offset: parseOffset(raw.offset) != null ? str(raw.offset, 6) : '+00:00',
        note: str(raw.note, 80)
      });
      added++;
    }
    persist();
    alert(added ? `Restored ${added} preset${added > 1 ? 's' : ''}.` : 'No presets found in that file.');
  } catch {
    alert('That file is not a Label Camera presets backup.');
  }
}

/* ---------------- wiring ---------------- */

function init() {
  document.querySelectorAll('dialog [data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));

  $('#modeSelect').addEventListener('change', e => setActive(e.target.value));
  $('#btnPresets').addEventListener('click', () => { renderPresetList(); $('#dlgPresets').showModal(); });
  $('#btnNewPreset').addEventListener('click', () => openEditor(null));
  $('#btnExport').addEventListener('click', exportPresets);
  $('#importInput').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importPresets(f); });

  $('#btnCamera').addEventListener('click', takePhoto);
  $('#btnShutter').addEventListener('click', shutter);
  $('#btnSwitchCam').addEventListener('click', () => { cam.facing = cam.facing === 'environment' ? 'user' : 'environment'; startCamera(); });
  // `close` fires asynchronously: skip it if the camera was reopened meanwhile.
  $('#dlgCamera').addEventListener('close', () => { if (!$('#dlgCamera').open) stopCamera(); });
  $('#camInput').addEventListener('change', e => { const f = e.target.files; handleFiles(f, true).finally(() => { e.target.value = ''; }); });
  $('#galInput').addEventListener('change', e => { const f = e.target.files; handleFiles(f, false).finally(() => { e.target.value = ''; }); });

  const form = $('#editorForm');
  form.addEventListener('input', () => { syncWhen(); drawEditorPreview(); });
  form.addEventListener('submit', e => {
    e.preventDefault();
    const r = readForm(true);
    if (r.error) { $('#editorError').textContent = r.error; return; }
    const i = presets.findIndex(p => p.id === r.preset.id);
    if (i >= 0) presets[i] = r.preset; else presets.push(r.preset);
    persist();
    $('#dlgEditor').close();
    if (!editing) setActive(r.preset.id);
  });

  const styleFields = { '#sSize': 'size', '#sPos': 'pos', '#sDate': 'date', '#sClock': 'clock', '#sLiveTitle': 'liveTitle' };
  for (const [sel, key] of Object.entries(styleFields)) {
    $(sel).value = style[key];
    $(sel).addEventListener('input', e => { style[key] = e.target.value; save(LS.style, style); });
  }
  $('#btnStyle').addEventListener('click', () => $('#dlgStyle').showModal());

  renderModes();

  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

if (typeof document !== 'undefined') init();
