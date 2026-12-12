'use strict';
/*
 * Label Camera (web). Stamps a photo with a label and saves it as a new JPEG.
 *
 * Safeguards (kept from the Android version):
 *  - The saved JPEG is re-encoded from a canvas, so it carries no EXIF GPS or
 *    camera date. Typed values exist only as visible text on the stamp.
 *  - In Live GPS mode, a photo picked from the gallery that was not just taken
 *    gets a band saying it was stamped later, so an old photo can't pass as new.
 */

const LATE_BADGE = 'STAMPED LATER – photo time not verified';
const BRAND = 'Label Camera';
const MAX_SIDE = 4096;          // keeps phones from running out of memory
const FRESH_MS = 3 * 60 * 1000; // a file newer than this counts as "just taken"

const LS = { presets: 'lc.presets', active: 'lc.active', style: 'lc.style' };
const DEFAULT_STYLE = { size: 'M', pos: 'bottom', date: 'full', clock: '12', liveTitle: '', map: 'on', flag: 'IN' };
// Stamps must not claim to come from another camera app.
const BLOCKED = /gps\s*map\s*cam|captured\s+by|geo\s*tag\s*cam|timestamp\s*cam/i;
const clean = t => (BLOCKED.test(String(t || '')) ? '' : String(t || '').trim());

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
  const wdLong = dt.toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
  const date = style.date === 'full' ? `${wdLong}, ${pad(p.d)}/${pad(p.mo)}/${p.y}`
    : style.date === 'dmy' ? `${pad(p.d)}/${pad(p.mo)}/${p.y}`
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
  const flag = style.flag === 'IN' ? 'IN' : null;
  if (preset) {
    const lines = [];
    let coords = null;
    const address = clean(preset.address);
    if (address) lines.push(address);
    if (preset.lat !== '' && preset.lon !== '' && preset.lat != null && preset.lon != null) {
      coords = { lat: Number(preset.lat), lon: Number(preset.lon) };
      lines.push(coordLine(coords.lat, coords.lon));
    }
    if (preset.useNow) {
      const n = nowParts();
      lines.push(formatWhen(n.parts, n.offset));
    } else {
      const [y, mo, d] = preset.date.split('-').map(Number);
      const [h, mi] = preset.time.split(':').map(Number);
      lines.push(formatWhen({ y, mo, d, h, mi }, parseOffset(preset.offset) ?? 0));
    }
    const note = clean(preset.note);
    if (note) lines.push(note);
    return { badge: null, title: clean(preset.place) || 'Place', lines, coords, flag };
  }
  const lines = [];
  let coords = null;
  if (gps.fix) {
    coords = { lat: gps.fix.lat, lon: gps.fix.lon };
    lines.push(coordLine(gps.fix.lat, gps.fix.lon));
    if (gps.fix.acc != null) lines.push(`Accuracy \u00B1${Math.round(gps.fix.acc)} m (device browser)`);
  } else {
    lines.push('Location unavailable');
  }
  const n = nowParts();
  lines.push(formatWhen(n.parts, n.offset));
  return { badge: opts.late ? LATE_BADGE : null, title: clean(style.liveTitle) || 'Live location', lines, coords, flag };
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

/* ---- map thumbnail (OpenStreetMap tiles, credited on the map) ---- */

const MAP_ZOOM = 16, MAP_PX = 384;
const mapCache = new Map();

function loadTile(z, x, y) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const t = setTimeout(() => { img.src = ''; rej(new Error('timeout')); }, 8000);
    img.onload = () => { clearTimeout(t); res(img); };
    img.onerror = () => { clearTimeout(t); rej(new Error('tile')); };
    img.src = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
  });
}

function drawPin(ctx, x, y, s) { // tip of the pin at (x, y)
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = '#D92D20'; ctx.strokeStyle = '#FFFFFF'; ctx.lineWidth = s * 0.08;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.bezierCurveTo(-s * 0.15, -s * 0.45, -s * 0.5, -s * 0.6, -s * 0.5, -s * 0.95);
  ctx.arc(0, -s * 0.95, s * 0.5, Math.PI, 0);
  ctx.bezierCurveTo(s * 0.5, -s * 0.6, s * 0.15, -s * 0.45, 0, 0);
  ctx.closePath(); ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#7A0F0A';
  ctx.beginPath(); ctx.arc(0, -s * 0.95, s * 0.18, 0, 2 * Math.PI); ctx.fill();
  ctx.restore();
}

async function buildMap(lat, lon) {
  const n = 2 ** MAP_ZOOM, S = MAP_PX;
  const latR = Math.max(-85, Math.min(85, lat)) * Math.PI / 180;
  const px = (lon + 180) / 360 * n * 256;
  const py = (1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2 * n * 256;
  const x0 = px - S / 2, y0 = py - S / 2;
  const c = document.createElement('canvas'); c.width = S; c.height = S;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#DDE3EA'; ctx.fillRect(0, 0, S, S);
  const jobs = [];
  for (let tx = Math.floor(x0 / 256); tx <= Math.floor((x0 + S - 1) / 256); tx++) {
    for (let ty = Math.floor(y0 / 256); ty <= Math.floor((y0 + S - 1) / 256); ty++) {
      if (ty < 0 || ty >= n) continue;
      jobs.push(loadTile(MAP_ZOOM, ((tx % n) + n) % n, ty).then(img => ctx.drawImage(img, tx * 256 - x0, ty * 256 - y0)));
    }
  }
  await Promise.all(jobs);
  drawPin(ctx, S / 2, S / 2, 46);
  ctx.font = `600 15px ${SANS}`;
  const credit = '\u00A9 OpenStreetMap';
  const cw = ctx.measureText(credit).width;
  ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.fillRect(S - cw - 12, S - 24, cw + 12, 24);
  ctx.fillStyle = '#333'; ctx.fillText(credit, S - cw - 6, S - 7);
  return c;
}

/** Map canvas for the point, or null when offline / tiles unavailable. Cached. */
function loadMap(coords) {
  if (!coords || style.map === 'off') return Promise.resolve(null);
  const key = coords.lat.toFixed(5) + ',' + coords.lon.toFixed(5);
  if (!mapCache.has(key)) {
    const job = buildMap(coords.lat, coords.lon).catch(() => null);
    mapCache.set(key, job);
    job.then(m => { if (!m) mapCache.delete(key); });
  }
  return mapCache.get(key);
}

/* ---- flag ---- */

function drawIndiaFlag(ctx, x, y, w, h) {
  const s = h / 3;
  ctx.save();
  ctx.fillStyle = '#FF9933'; ctx.fillRect(x, y, w, s);
  ctx.fillStyle = '#FFFFFF'; ctx.fillRect(x, y + s, w, s);
  ctx.fillStyle = '#138808'; ctx.fillRect(x, y + 2 * s, w, s);
  const cx = x + w / 2, cy = y + 1.5 * s, r = s * 0.42;
  ctx.strokeStyle = '#000080';
  ctx.lineWidth = Math.max(1, r * 0.14);
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI); ctx.stroke();
  ctx.lineWidth = Math.max(0.6, r * 0.06);
  ctx.beginPath();
  for (let i = 0; i < 24; i++) {
    const a = i * Math.PI / 12;
    ctx.moveTo(cx, cy); ctx.lineTo(cx + r * Math.cos(a), cy + r * Math.sin(a));
  }
  ctx.stroke();
  ctx.strokeStyle = 'rgba(0,0,0,0.25)'; ctx.lineWidth = Math.max(1, h * 0.03);
  ctx.strokeRect(x, y, w, h);
  ctx.restore();
}

/* ---- app icon (matches icon.svg) ---- */

function drawAppIcon(ctx, x, y, s) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s / 512, s / 512);
  roundRect(ctx, 0, 0, 512, 512, 112);
  ctx.fillStyle = '#1E3A8A';
  ctx.fill();
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 28;
  ctx.lineJoin = 'round';
  roundRect(ctx, 96, 150, 320, 230, 40);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(190, 150); ctx.lineTo(214, 110); ctx.lineTo(298, 110); ctx.lineTo(322, 150);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(256, 262, 62, 0, 2 * Math.PI);
  ctx.stroke();
  roundRect(ctx, 96, 392, 320, 44, 12);
  ctx.fillStyle = '#F59E0B';
  ctx.fill();
  ctx.restore();
}

/* ---- the stamp ---- */

function drawStamp(ctx, W, H, label, mapImg) {
  const k = Math.min(W, H) / 1080 * ({ S: 0.8, M: 1, L: 1.2 }[style.size] || 1);
  const margin = 20 * k, padX = 22 * k, padY = 18 * k, panelGap = 14 * k;
  const titleF = 54 * k, bodyF = 34 * k, badgeF = 24 * k, brandF = 21 * k;
  const totalW = W - 2 * margin;
  const mapS = mapImg ? Math.round(Math.min(270 * k, totalW * 0.27)) : 0;
  const cardX = margin + (mapS ? mapS + panelGap : 0);
  const cardW = totalW - (mapS ? mapS + panelGap : 0);
  const innerW = cardW - 2 * padX;
  const flagH = titleF * 0.68, flagW = flagH * 1.5, flagGap = 14 * k;

  ctx.font = `500 ${brandF}px ${SANS}`;
  const brandW = ctx.measureText(BRAND).width;
  const pillH = Math.round(brandF * 2.1);
  const iconS = Math.round(pillH * 0.72);
  const pillPadX = 10 * k, pillGap = 8 * k, pillOff = 6 * k;
  const pillW = pillPadX + iconS + pillGap + brandW + pillPadX;

  ctx.font = `500 ${titleF}px ${SANS}`;
  const titleMax = innerW - (label.flag ? flagW + flagGap : 0);
  const titleLines = wrap(ctx, label.title, titleMax, 2);
  ctx.font = `400 ${bodyF}px ${SANS}`;
  const bodyLines = label.lines.flatMap(l => wrap(ctx, l, innerW, 2));

  const badgeH = label.badge ? badgeF * 1.4 + padY * 0.6 : 0;
  const titleLH = titleF * 1.18, bodyLH = bodyF * 1.28;
  const textH = titleLines.length * titleLH + 4 * k + bodyLines.length * bodyLH;
  const cardH = Math.max(badgeH + padY + textH + padY, mapS);
  const cardY = style.pos === 'top' ? margin + pillH + pillOff : H - margin - cardH;
  const r = 12 * k;

  ctx.save();
  ctx.textBaseline = 'alphabetic';

  // Top-right Label Camera pill tab
  const pillX = cardX + cardW - pillW;
  const pillY = cardY - pillH - pillOff;
  roundRect(ctx, pillX, pillY, pillW, pillH, 8 * k);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.58)';
  ctx.fill();
  drawAppIcon(ctx, pillX + pillPadX, pillY + (pillH - iconS) / 2, iconS);
  ctx.fillStyle = '#FFFFFF';
  ctx.font = `500 ${brandF}px ${SANS}`;
  ctx.fillText(BRAND, pillX + pillPadX + iconS + pillGap, pillY + pillH / 2 + brandF * 0.35);

  // Separate square map card on the left
  if (mapS) {
    const mx = margin, my = cardY + (cardH - mapS) / 2;
    ctx.save();
    roundRect(ctx, mx, my, mapS, mapS, r); ctx.clip();
    ctx.drawImage(mapImg, mx, my, mapS, mapS);
    ctx.restore();
  }

  // Separate dark translucent info card on the right
  roundRect(ctx, cardX, cardY, cardW, cardH, r);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.58)';
  ctx.fill();

  // Optional badge notice drawn at the top of the card in amber text
  // with a thin amber rule under it (e.g. LATE_BADGE in Live GPS mode).
  if (label.badge) {
    const mid = cardY + padY * 0.55 + badgeH / 2;
    ctx.fillStyle = '#FBBF24';
    ctx.font = `700 ${badgeF}px ${MONO}`;
    const t = wrap(ctx, label.badge, innerW, 1)[0];
    ctx.fillText(t, cardX + padX, mid + badgeF * 0.36);
    ctx.fillStyle = 'rgba(251,191,36,0.55)';
    ctx.fillRect(cardX + padX, cardY + padY * 0.55 + badgeH + 2 * k, innerW, Math.max(1, 2 * k));
  }

  const tx = cardX + padX;
  const contentTop = cardY + badgeH + padY;
  const contentH = cardH - badgeH - 2 * padY;
  let cy = contentTop + (contentH - textH) / 2;
  ctx.fillStyle = '#FFFFFF';
  ctx.font = `500 ${titleF}px ${SANS}`;
  titleLines.forEach((l, i) => {
    cy += titleLH;
    const base = cy - titleF * 0.24;
    ctx.fillText(l, tx, base);
    if (label.flag && i === titleLines.length - 1) {
      const fx = tx + ctx.measureText(l).width + flagGap;
      drawIndiaFlag(ctx, fx, base - titleF * 0.68, flagW, flagH);
      ctx.fillStyle = '#FFFFFF';
    }
  });
  cy += 4 * k;
  ctx.font = `400 ${bodyF}px ${SANS}`;
  ctx.fillStyle = 'rgba(255,255,255,0.95)';
  for (const l of bodyLines) { cy += bodyLH; ctx.fillText(l, tx, cy - bodyF * 0.28); }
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
  const map = await loadMap(label.coords);
  drawStamp(ctx, W, H, label, map);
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
    el.textContent = `Stamps "${p.place}"${p.useNow ? ' with the current time' : ` dated ${p.date} ${p.time}`}.`;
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
  if ([p.place, p.address, p.note].some(t => BLOCKED.test(t))) return { error: 'The stamp can\u2019t name another camera app (e.g. "GPS Map Camera" or "Captured by…").' };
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

let previewToken = 0;
function drawEditorPreview() {
  const token = ++previewToken;
  const c = $('#editorPreview'), ctx = c.getContext('2d');
  const label = buildLabel(readForm(false).preset);
  const render = map => {
    const g = ctx.createLinearGradient(0, 0, c.width, c.height);
    g.addColorStop(0, '#5A7BB5'); g.addColorStop(0.55, '#7D9A6B'); g.addColorStop(1, '#3E5A3A');
    ctx.fillStyle = g; ctx.fillRect(0, 0, c.width, c.height);
    drawStamp(ctx, c.width, c.height, label, map);
  };
  render(null);
  loadMap(label.coords).then(m => { if (m && token === previewToken) render(m); });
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

  const styleFields = { '#sSize': 'size', '#sPos': 'pos', '#sDate': 'date', '#sClock': 'clock', '#sLiveTitle': 'liveTitle', '#sMap': 'map', '#sFlag': 'flag' };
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
