// ─── Thermal BLE printing (Marklife P15 / P12 / P7 / M60 and compatibles) ───────
//
// Plain-JS port of the protocol layer from thermoprint
// (https://github.com/tomLadder/thermoprint, MIT licence, © tomLadder).
// Speaks Web Bluetooth directly — Chrome / Edge on desktop or Android.
//
// Pipeline: label content laid out natively at the thermal label's size and
// 8 dots/mm (203 dpi), no resampling → rotate 90° CW (the print head spans the
// label height) → threshold/dither → 1bpp → protocol commands → BLE with
// credit-based flow control.

const THERMAL_DOTS_PER_MM = 8;
const THERMAL_LS_KEY = 'gfl.thermal.settings';

const THERMAL_UUID = (s) => `0000${s}-0000-1000-8000-00805f9b34fb`;

const THERMAL_SIZES_NARROW = [
  [22, 12], [22, 14], [26, 15], [30, 12], [30, 14], [30, 15],
  [40, 12], [40, 14], [40, 15], [50, 15],
];

const THERMAL_PROFILES = [
  {
    id: 'p15', name: 'Marklife P15 / P7 (and clones)', protocol: 'l11',
    packetSize: 95, packetDelayMs: 30, densityCommand: 'thickness',
    namePrefixes: ['P15', 'P15R', 'P15S', 'P7', 'iSPACE_LP15', 'OUT_LPC', 'M1', 'LP15', 'S15', 'S12', 'P1s', 'LPC74'],
    paperTypes: ['gap'],
    gapSizes: THERMAL_SIZES_NARROW, continuousSizes: [],
    defaultSize: [40, 12],
  },
  {
    id: 'p12', name: 'Marklife P12 / P11 / LP90', protocol: 'l11',
    packetSize: 90, packetDelayMs: 30, densityCommand: 'density',
    namePrefixes: ['P12', 'LP90', 'P11'],
    paperTypes: ['gap', 'continuous'],
    gapSizes: THERMAL_SIZES_NARROW,
    continuousSizes: [[22, 12], [22, 14], [26, 15], [30, 12], [30, 14], [30, 15], [40, 12], [40, 15], [50, 15]],
    defaultSize: [40, 12],
  },
  {
    id: 'm60', name: 'Marklife M60 / X2', protocol: 'x2',
    packetSize: 237, packetDelayMs: 1, densityCommand: 'density',
    namePrefixes: ['M60', 'X2'],
    paperTypes: ['gap', 'continuous'],
    gapSizes: [[20, 10], [30, 15], [40, 12], [40, 20], [40, 30], [50, 30], [50, 40]],
    continuousSizes: [[30, 15], [40, 20], [40, 30], [50, 30], [50, 40]],
    defaultSize: [40, 12],
  },
];

const THERMAL_SERVICE = THERMAL_UUID('ff00');
const THERMAL_CHAR_RX = THERMAL_UUID('ff01'); // notifications: status / results
const THERMAL_CHAR_TX = THERMAL_UUID('ff02'); // write-without-response: commands + data
const THERMAL_CHAR_CX = THERMAL_UUID('ff03'); // notifications: flow-control credits / MTU

function thermalProfileByName(name) {
  for (const p of THERMAL_PROFILES) {
    if (p.namePrefixes.some(prefix => name.startsWith(prefix))) return p;
  }
  return null;
}
function thermalProfileById(id) {
  return THERMAL_PROFILES.find(p => p.id === id) || THERMAL_PROFILES[0];
}

// ─── Protocol command builders ──────────────────────────────────────────────

const L11 = {
  build(bitmap, { density, densityCommand, paperType }) {
    const cmds = [];
    if (density != null) {
      cmds.push(densityCommand === 'thickness'
        ? [0x10, 0xFF, 0x10, 0x00, density & 0xFF]
        : [0x1F, 0x70, 0x02, density & 0xFF]);
    }
    cmds.push(new Array(15).fill(0));            // wake-up
    cmds.push([0x10, 0xFF, 0xF1, 0x02]);         // enable print engine
    const pre = cmds.map(c => Uint8Array.from(c));

    const { data, bytesPerRow, height } = bitmap;
    const bulk = [
      Uint8Array.from([0x1D, 0x76, 0x30, 0x00,
        bytesPerRow & 0xFF, (bytesPerRow >> 8) & 0xFF,
        height & 0xFF, (height >> 8) & 0xFF]),
      data,
      Uint8Array.from(paperType === 'gap' ? [0x1D, 0x0C] : [0x1B, 0x4A, 100]),
      Uint8Array.from([0x10, 0xFF, 0xF1, 0x45]),  // stop
    ];
    return { preamble: thermalConcat(pre), bulk: thermalConcat(bulk) };
  },
};

const X2 = {
  async build(bitmap, { density, paperType }) {
    const pre = [];
    if (paperType === 'gap') pre.push([0x1F, 0x80, 0x02, 0x20]);
    if (density != null) pre.push([0x1F, 0x70, 0x02, ({ 1: 3, 2: 8, 3: 14 })[density] ?? 8]);
    pre.push(new Array(6).fill(0));
    pre.push([0x1F, 0xC0, 0x01, 0x00]);
    pre.push(paperType === 'gap' ? [0x1F, 0x11, 0x51] : [0x1B, 0x4A, 100, 0x00, 0x00]);

    const { data, bytesPerRow, height } = bitmap;
    const z = await thermalZlib(data);
    const header = Uint8Array.from([
      0x1F, 0x10,
      (bytesPerRow >> 8) & 0xFF, bytesPerRow & 0xFF,
      (height >> 8) & 0xFF, height & 0xFF,
      (z.length >>> 24) & 0xFF, (z.length >> 16) & 0xFF, (z.length >> 8) & 0xFF, z.length & 0xFF,
    ]);
    const bulk = [
      header, z,
      Uint8Array.from(paperType === 'gap' ? [0x1F, 0x12, 0x20, 0x00] : [0x1F, 0x12, 0x00, 0x00]),
      Uint8Array.from([0x1F, 0xC0, 0x01, 0x01]),
      Uint8Array.from(paperType === 'gap' ? [0x1F, 0x11, 0x50] : [0x1F, 0x11, 0x00]),
    ];
    return { preamble: thermalConcat(pre.map(c => Uint8Array.from(c))), bulk: thermalConcat(bulk) };
  },
};

// zlib (RFC 1950) via the browser's CompressionStream — "deflate" is the zlib format.
async function thermalZlib(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function thermalConcat(parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// Responses arrive on RX/CX: success, credit grant, MTU, status.
const THERMAL_STATUS = { 1: 'Out of paper', 2: 'Cover open', 3: 'Overheating', 4: 'Low battery', 5: 'Cover closed' };
function thermalParse(d) {
  if (!d.length) return null;
  const a = d[0];
  if (a === 0xAA || a === 0x4F || a === 0x4B) return { type: 'success' };
  if (d.length < 2) return null;
  if (a === 0x01) return { type: 'credit', value: d[1] };
  if (a === 0x02 && d.length >= 3) return { type: 'mtu', value: (d[2] << 8) | d[1] };
  if (a === 0xFF) return { type: 'status', value: THERMAL_STATUS[d[1]] || `Status 0x${d[1].toString(16)}` };
  return null;
}

// ─── Connection + flow control ──────────────────────────────────────────────

class ThermalPrinter {
  constructor(device, profile) {
    this.device = device;
    this.profile = profile;
    this.credits = 0;
    this.lastCreditAt = Date.now();
    this.packetSize = profile.packetSize;
    this.waiters = [];
    this.onStatus = null;
    this.onDisconnect = null;
    this.rxRaw = [];
  }

  static async request() {
    if (!navigator.bluetooth) {
      throw new Error('Web Bluetooth is not available. Use Chrome or Edge (desktop or Android), served over https.');
    }
    const filters = [...new Set(THERMAL_PROFILES.flatMap(p => p.namePrefixes))].map(namePrefix => ({ namePrefix }));
    return navigator.bluetooth.requestDevice({ filters, optionalServices: [THERMAL_SERVICE] });
  }

  async connect() {
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService(THERMAL_SERVICE);
    this.tx = await svc.getCharacteristic(THERMAL_CHAR_TX);
    this.rx = await svc.getCharacteristic(THERMAL_CHAR_RX);
    try { this.cx = await svc.getCharacteristic(THERMAL_CHAR_CX); } catch { this.cx = null; }

    this.device.addEventListener('gattserverdisconnected', () => {
      this.connected = false;
      this.resolveWaiters('disconnected');
      this.onDisconnect?.();
    });

    this.rx.addEventListener('characteristicvaluechanged', e => this.handle(new Uint8Array(e.target.value.buffer)));
    await this.rx.startNotifications();
    if (this.cx) {
      this.cx.addEventListener('characteristicvaluechanged', e => this.handle(new Uint8Array(e.target.value.buffer), true));
      await this.cx.startNotifications();
      await this.waitFor(() => this.credits > 0, 3000);   // printer grants initial credits
    } else {
      this.credits = 1 << 30; // no flow-control channel: pace by delay only
    }
    this.connected = true;
  }

  handle(data, isCx = false) {
    const r = thermalParse(data);
    if (r?.type === 'credit' && isCx) {
      this.credits += r.value;
      this.lastCreditAt = Date.now();
      return;
    }
    if (r?.type === 'mtu' && isCx) {
      if (r.value > 3) this.packetSize = Math.min(r.value - 3, this.profile.packetSize);
      return;
    }
    if (r?.type === 'status') this.onStatus?.(r.value);
    if (r) this.resolveWaiters(r.type);
    else if (!isCx) this.rxRaw.push(data);
  }

  resolveWaiters(type) {
    this.waiters = this.waiters.filter(w => {
      if (w.types.includes(type)) { w.resolve(type); return false; }
      return true;
    });
  }

  waitForResponse(types, timeoutMs) {
    return new Promise((resolve, reject) => {
      const w = { types, resolve: (t) => { clearTimeout(timer); resolve(t); } };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(x => x !== w);
        reject(new Error('Timed out waiting for the printer'));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  waitFor(pred, timeoutMs) {
    return new Promise(resolve => {
      const t0 = Date.now();
      const tick = () => (pred() || Date.now() - t0 > timeoutMs) ? resolve() : setTimeout(tick, 20);
      tick();
    });
  }

  // One packet per tick, only when the printer has granted a credit — this
  // matches the official app's pacing; faster sending stalls the printer.
  async send(data, onProgress) {
    const tick = Math.max(1, this.profile.packetDelayMs || 30);
    let offset = 0;
    this.lastCreditAt = Date.now();
    while (offset < data.length) {
      if (!this.connected) throw new Error('Printer disconnected');
      if (this.credits <= 0 && Date.now() - this.lastCreditAt >= 1000) {
        this.credits = 1;               // starvation recovery
        this.lastCreditAt = Date.now();
      }
      if (this.credits > 0) {
        const chunk = data.subarray(offset, offset + this.packetSize);
        await this.tx.writeValueWithoutResponse(chunk);
        this.credits--;
        offset += chunk.length;
        onProgress?.(offset, data.length);
        if (offset >= data.length) break;
      }
      await new Promise(r => setTimeout(r, tick));
    }
  }

  async printBitmap(bitmap, opts, onProgress) {
    const p = this.profile;
    const settings = { density: opts.density, densityCommand: p.densityCommand, paperType: opts.paperType };
    const job = p.protocol === 'x2' ? await X2.build(bitmap, settings) : L11.build(bitmap, settings);

    await this.send(job.preamble);
    await this.waitFor(() => this.credits >= 3, 1000);
    const result = this.waitForResponse(['success', 'disconnected'], 30000);
    await this.send(job.bulk, onProgress);
    await result;
  }

  async getBattery() {
    this.rxRaw = [];
    await this.send(Uint8Array.from([0x10, 0xFF, 0x50, 0xF1]));
    await this.waitFor(() => this.rxRaw.length > 0, 2000);
    const d = this.rxRaw.shift();
    if (!d) return null;
    const v = d.length >= 2 ? d[1] : d[0];
    return v >= 0 && v <= 100 ? v : null;
  }

  disconnect() {
    this.connected = false;
    try { this.device.gatt.disconnect(); } catch {}
  }
}

// ─── Image: GFL canvas → 1bpp bitmap for the thermal head ───────────────────

// Lay the label out natively for the thermal label at exactly 8 dots/mm —
// no resampling, so text and line art stay as crisp as the head allows.
async function thermalRenderNative(content, s) {
  const [lw, lh] = s.size;
  const W = Math.round(lw * THERMAL_DOTS_PER_MM);
  const H = Math.round(lh * THERMAL_DOTS_PER_MM);
  const m = Math.max(0, Math.min(s.marginMm, lh / 2 - 1));
  const cw = lw - 2 * m, ch = lh - 2 * m;

  const src = document.createElement('canvas');
  await renderLabel(src, { widthMm: cw, heightMm: ch, scale: THERMAL_DOTS_PER_MM, content: { ...content, showMargins: false } });

  const flat = document.createElement('canvas');
  flat.width = W; flat.height = H;
  const ctx = flat.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, W, H);
  const d = THERMAL_DOTS_PER_MM;
  // 1:1 pixel copy of the content area (renderLabel adds Brother margins around it).
  ctx.drawImage(src, Math.round(LABEL_MARGIN_LEFT * d), Math.round(LABEL_MARGIN_TOP * d),
    Math.round(cw * d), Math.round(ch * d),
    Math.round(m * d), Math.round(m * d), Math.round(cw * d), Math.round(ch * d));
  return flat;
}

// Fallback for queue items saved without their content: resample the Brother canvas.
function thermalResampleCanvas(srcCanvas, s) {
  const [lw, lh] = s.size;
  const W = Math.round(lw * THERMAL_DOTS_PER_MM), H = Math.round(lh * THERMAL_DOTS_PER_MM);
  const scale = srcCanvas.width / LABEL_WIDTH_MM;
  const cw = LABEL_WIDTH_MM - LABEL_MARGIN_LEFT - LABEL_MARGIN_RIGHT;
  const ch = srcCanvas.height / scale - LABEL_MARGIN_TOP * 2;
  const m = Math.max(0, s.marginMm);
  const k = Math.min((lw - 2 * m) / cw, (lh - 2 * m) / ch);
  const dw = cw * k * THERMAL_DOTS_PER_MM, dh = ch * k * THERMAL_DOTS_PER_MM;
  const flat = document.createElement('canvas');
  flat.width = W; flat.height = H;
  const ctx = flat.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, W, H);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(srcCanvas, LABEL_MARGIN_LEFT * scale, LABEL_MARGIN_TOP * scale, cw * scale, ch * scale,
    (W - dw) / 2, (H - dh) / 2, dw, dh);
  return flat;
}

// Label-oriented canvas → rotated 1bpp bitmap for the print head.
function thermalToBitmap(flat, s) {
  const W = flat.width, H = flat.height;
  const rot = document.createElement('canvas');
  rot.width = H; rot.height = W;
  const rctx = rot.getContext('2d');
  rctx.translate(H, 0);
  rctx.rotate(Math.PI / 2);
  rctx.drawImage(flat, 0, 0);

  const px = rctx.getImageData(0, 0, rot.width, rot.height).data;
  const w = rot.width, h = rot.height;
  const gray = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const a = px[i * 4 + 3] / 255;
    gray[i] = (px[i * 4] * 0.299 + px[i * 4 + 1] * 0.587 + px[i * 4 + 2] * 0.114) * a + 255 * (1 - a);
  }
  const black = s.dither ? thermalDither(gray, w, h) : gray.map(v => (v < s.threshold ? 1 : 0));

  const bytesPerRow = Math.ceil(w / 8);
  const data = new Uint8Array(bytesPerRow * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (black[y * w + x]) data[y * bytesPerRow + (x >> 3)] |= 0x80 >> (x & 7);
  return { data, width: w, height: h, bytesPerRow };
}

function thermalDither(g, w, h) {
  const p = new Float32Array(g), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const ltr = y % 2 === 0, step = ltr ? 1 : -1;
    for (let x = ltr ? 0 : w - 1; ltr ? x < w : x >= 0; x += step) {
      const i = y * w + x, o = p[i], n = o >= 128 ? 255 : 0, e = o - n;
      out[i] = n === 0 ? 1 : 0;
      const f = x + step, b = x - step, fOk = f >= 0 && f < w, bOk = b >= 0 && b < w;
      if (fOk) p[i + step] += e * 7 / 16;
      if (y + 1 < h) {
        if (bOk) p[(y + 1) * w + b] += e * 3 / 16;
        p[(y + 1) * w + x] += e * 5 / 16;
        if (fOk) p[(y + 1) * w + f] += e / 16;
      }
    }
  }
  return out;
}

// ─── UI ─────────────────────────────────────────────────────────────────────

let thermalPrinter = null;

function thermalSettings() {
  const sizeVal = document.getElementById('thermalSize').value.split('x').map(Number);
  return {
    model: document.getElementById('thermalModel').value,
    size: sizeVal,
    paperType: document.getElementById('thermalPaper').value,
    density: parseInt(document.getElementById('thermalDensity').value, 10),
    marginMm: parseFloat(document.getElementById('thermalMargin').value) || 0,
    dither: document.getElementById('thermalDither').checked,
    threshold: parseInt(document.getElementById('thermalWeight').value, 10) || 140,
  };
}

function thermalSaveSettings() {
  try { localStorage.setItem(THERMAL_LS_KEY, JSON.stringify(thermalSettings())); } catch {}
}

function thermalLoadSettings() {
  try { return JSON.parse(localStorage.getItem(THERMAL_LS_KEY)) || {}; } catch { return {}; }
}

function thermalPopulateSizes(keep) {
  const p = thermalProfileById(document.getElementById('thermalModel').value);
  const paperSel = document.getElementById('thermalPaper');
  const prevPaper = keep?.paperType || paperSel.value;
  paperSel.innerHTML = p.paperTypes.map(t =>
    `<option value="${t}">${t === 'gap' ? 'Die-cut (gap)' : 'Continuous'}</option>`).join('');
  paperSel.value = p.paperTypes.includes(prevPaper) ? prevPaper : p.paperTypes[0];

  const sizes = paperSel.value === 'gap' ? p.gapSizes : p.continuousSizes;
  const sizeSel = document.getElementById('thermalSize');
  const prev = keep?.size ? keep.size.join('x') : sizeSel.value;
  sizeSel.innerHTML = sizes.map(([w, h]) => `<option value="${w}x${h}">${w} × ${h} mm</option>`).join('');
  const values = sizes.map(s => s.join('x'));
  sizeSel.value = values.includes(prev) ? prev
    : values.includes(p.defaultSize.join('x')) ? p.defaultSize.join('x') : values[0];
}

function thermalSetStatus(text, state) {
  document.getElementById('thermalStatusLabel').textContent = text;
  document.getElementById('thermalDot').className = 'status-dot' + (state ? ' ' + state : '');
  document.getElementById('thermalDisconnectBtn').hidden = !thermalPrinter;
}

async function thermalUpdatePreview() {
  const box = document.getElementById('thermalPreview');
  if (!box || document.getElementById('outBodyThermal').hidden) return;
  try {
    const st = thermalSettings();
    const flat = await thermalRenderNative(buildLabelContent(), st);
    const bitmap = thermalToBitmap(flat, st);
    // Show exactly what the head will burn: un-rotate the 1bpp bitmap.
    const c = document.createElement('canvas');
    c.width = flat.width; c.height = flat.height;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(c.width, c.height);
    for (let y = 0; y < bitmap.height; y++)
      for (let x = 0; x < bitmap.width; x++) {
        const on = bitmap.data[y * bitmap.bytesPerRow + (x >> 3)] & (0x80 >> (x & 7));
        const i = ((bitmap.width - 1 - x) * c.width + y) * 4;   // bitmap (x,y) → label (y, W-1-x)
        const v = on ? 20 : 255;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255;
      }
    ctx.putImageData(img, 0, 0);
    box.innerHTML = '';
    box.appendChild(c);
    const info = document.getElementById('thermalPreviewInfo');
    if (info) info.textContent = `${st.size[0]} × ${st.size[1]} mm · ${c.width} × ${c.height} dots · laid out natively, no resampling`;
  } catch (e) {
    console.warn('[thermal] preview failed', e);
  }
}

async function thermalConnect() {
  const device = await ThermalPrinter.request();
  const detected = thermalProfileByName(device.name || '');
  if (detected) {
    document.getElementById('thermalModel').value = detected.id;
    thermalPopulateSizes();
  }
  const profile = detected || thermalProfileById(document.getElementById('thermalModel').value);
  const p = new ThermalPrinter(device, profile);
  thermalSetStatus(`Connecting to ${device.name || 'printer'}…`, 'waiting');
  await p.connect();
  p.onStatus = (s) => thermalSetStatus(`${device.name}: ${s}`, 'waiting');
  p.onDisconnect = () => { thermalPrinter = null; thermalSetStatus('Disconnected', 'offline'); };
  thermalPrinter = p;
  let batt = null;
  try { batt = await p.getBattery(); } catch {}
  thermalSetStatus(`${device.name} connected${batt != null ? ` · battery ${batt}%` : ''}`, 'online');
}

async function printViaThermal() {
  const btn = document.getElementById('printThermalBtn');
  const s = thermalSettings();
  try {
    if (!thermalPrinter?.connected) {
      setButtonState(btn, 'Connecting…', true);
      await thermalConnect();
    }

    const useQueue = printQueue.length > 0;
    const jobs = [];   // label-oriented canvases at 8 dots/mm
    if (useQueue) {
      for (const item of printQueue) {
        jobs.push(item.content ? await thermalRenderNative(item.content, s) : thermalResampleCanvas(item.canvas, s));
      }
    } else {
      const count = isBatch() ? getLengths().length : 1;
      const saved = batchIndex;
      for (let i = 0; i < count; i++) {
        setButtonState(btn, count > 1 ? `Rendering ${i + 1} / ${count}…` : 'Rendering…', true);
        batchIndex = i;
        jobs.push(await thermalRenderNative(buildLabelContent(), s));
      }
      batchIndex = saved;
    }

    const n = jobs.length;
    for (let i = 0; i < n; i++) {
      const bitmap = thermalToBitmap(jobs[i], s);
      await thermalPrinter.printBitmap(bitmap, s, (sent, total) => {
        const pct = Math.round(sent / total * 100);
        setButtonState(btn, n > 1 ? `Printing ${i + 1} / ${n} · ${pct}%` : `Printing… ${pct}%`, true);
      });
    }

    setButtonState(btn, n > 1 ? `✓ Printed ${n} labels!` : '✓ Printed!', true);
    if (useQueue && shouldClearQueueAfterPrint()) clearPrintQueue();
    setTimeout(() => { btn.disabled = false; updatePrintBtnLabel(); }, 2500);
  } catch (e) {
    if (e.name !== 'NotFoundError') {      // NotFoundError = user closed the picker
      alert(`Thermal print error: ${e.message}`);
      if (thermalPrinter && !thermalPrinter.connected) thermalPrinter = null;
      thermalSetStatus(thermalPrinter ? 'Connected' : 'Not connected', thermalPrinter ? 'online' : 'offline');
    }
    btn.disabled = false;
    updatePrintBtnLabel();
  }
}

// When the main Height changes, pick the thermal label with that height
// (keeping the current length if possible). Leaves the choice alone if none match.
function thermalMatchHeight(h) {
  const sel = document.getElementById('thermalSize');
  if (!sel || !sel.options.length) return;
  const opts = [...sel.options].map(o => o.value.split('x').map(Number));
  const cur = sel.value.split('x').map(Number);
  if (cur[1] === h) return;
  const same = opts.filter(([, oh]) => oh === h);
  if (!same.length) return;
  const pick = same.reduce((b, o) => Math.abs(o[0] - cur[0]) < Math.abs(b[0] - cur[0]) ? o : b);
  sel.value = pick.join('x');
  thermalSaveSettings();
  thermalUpdatePreview();
}

function initThermal() {
  const modelSel = document.getElementById('thermalModel');
  if (!modelSel) return;
  modelSel.innerHTML = THERMAL_PROFILES.map(p => `<option value="${p.id}">${p.name}</option>`).join('');

  const saved = thermalLoadSettings();
  if (saved.model) modelSel.value = saved.model;
  thermalPopulateSizes(saved);
  if (saved.density) document.getElementById('thermalDensity').value = String(saved.density);
  if (saved.marginMm != null) document.getElementById('thermalMargin').value = String(saved.marginMm);
  if (saved.threshold) document.getElementById('thermalWeight').value = String(saved.threshold);
  if (saved.dither != null) document.getElementById('thermalDither').checked = saved.dither;

  const onChange = () => { thermalSaveSettings(); thermalUpdatePreview(); };
  modelSel.addEventListener('change', () => { thermalPopulateSizes(); onChange(); });
  document.getElementById('thermalPaper').addEventListener('change', () => { thermalPopulateSizes(); onChange(); });
  ['thermalSize', 'thermalDensity', 'thermalMargin', 'thermalWeight', 'thermalDither']
    .forEach(id => document.getElementById(id).addEventListener('change', onChange));

  document.getElementById('printThermalBtn').addEventListener('click', printViaThermal);
  document.getElementById('thermalDisconnectBtn').addEventListener('click', () => {
    thermalPrinter?.disconnect();
    thermalPrinter = null;
    thermalSetStatus('Not connected', 'offline');
  });

  if (!navigator.bluetooth) {
    thermalSetStatus('Web Bluetooth unavailable — use Chrome or Edge', 'offline');
  } else {
    thermalSetStatus('Not connected', '');
  }

  // Keep the thermal preview in sync with the main label preview.
  const canvas = document.getElementById('labelCanvas');
  let t;
  new MutationObserver(() => { clearTimeout(t); t = setTimeout(thermalUpdatePreview, 150); })
    .observe(canvas, { attributes: true });
  const origRender = window.render;
  if (typeof origRender === 'function') {
    window.render = async function () {
      await origRender.apply(this, arguments);
      clearTimeout(t); t = setTimeout(thermalUpdatePreview, 150);
    };
  }
}
