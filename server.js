const express = require('express');
const multer = require('multer');
const { exiftool } = require('exiftool-vendored');
const tzLookup = require('@photostructure/tz-lookup');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { pipeline } = require('stream/promises');
const execFileAsync = promisify(execFile);

const app = express();
const PORT = process.env.PORT || 3000;
// Time zone used when no GPS is given
const DEFAULT_TZ = process.env.DEFAULT_TZ || 'Europe/Dublin';

const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 1024 * 1024 * 1024 } // 1 GB
});

app.use(express.static(path.join(__dirname, 'public')));

// released = the day the phone went on sale (videos can't be older than this)
const IPHONE_PROFILES = {
  'iPhone 17 Pro':     { model: 'iPhone 17 Pro',     released: '2025-09-19' },
  'iPhone 16 Pro':     { model: 'iPhone 16 Pro',     released: '2024-09-20' },
  'iPhone 15 Pro':     { model: 'iPhone 15 Pro',     released: '2023-09-22' },
  'iPhone 14 Pro':     { model: 'iPhone 14 Pro',     released: '2022-09-16' },
  'iPhone 12 Pro':     { model: 'iPhone 12 Pro',     released: '2020-10-23' },
  'iPhone 12 Pro Max': { model: 'iPhone 12 Pro Max', released: '2020-11-13' },
};

// iOS releases (version, release date). The video gets the newest version
// that had been out for at least IOS_UPDATE_LAG_DAYS before the video date.
const IOS_RELEASES = [
  ['14.1', '2020-10-20'], ['14.2', '2020-11-05'], ['14.2.1', '2020-11-19'], ['14.3', '2020-12-14'], ['14.4', '2021-01-26'],
  ['14.4.1', '2021-03-08'], ['14.4.2', '2021-03-26'], ['14.5', '2021-04-26'], ['14.5.1', '2021-05-03'],
  ['14.6', '2021-05-24'], ['14.7', '2021-07-19'], ['14.7.1', '2021-07-26'], ['14.8', '2021-09-13'],
  ['15.0', '2021-09-20'], ['15.0.1', '2021-10-01'], ['15.0.2', '2021-10-11'], ['15.1', '2021-10-25'],
  ['15.1.1', '2021-11-17'], ['15.2', '2021-12-13'], ['15.2.1', '2022-01-12'], ['15.3', '2022-01-26'],
  ['15.3.1', '2022-02-10'], ['15.4', '2022-03-14'], ['15.4.1', '2022-03-31'], ['15.5', '2022-05-16'],
  ['15.6', '2022-07-20'], ['15.6.1', '2022-08-17'], ['16.0', '2022-09-12'], ['16.0.2', '2022-09-22'],
  ['16.0.3', '2022-10-10'], ['16.1', '2022-10-24'], ['16.1.1', '2022-11-09'], ['16.1.2', '2022-11-30'],
  ['16.2', '2022-12-13'], ['16.3', '2023-01-23'], ['16.3.1', '2023-02-13'], ['16.4', '2023-03-27'],
  ['16.4.1', '2023-04-07'], ['16.5', '2023-05-18'], ['16.5.1', '2023-06-21'], ['16.6', '2023-07-24'],
  ['16.6.1', '2023-09-07'], ['17.0', '2023-09-18'], ['17.0.2', '2023-09-21'], ['17.0.3', '2023-10-04'],
  ['17.1', '2023-10-25'], ['17.1.1', '2023-11-07'], ['17.1.2', '2023-11-30'], ['17.2', '2023-12-11'],
  ['17.2.1', '2023-12-19'], ['17.3', '2024-01-22'], ['17.3.1', '2024-02-08'], ['17.4', '2024-03-05'],
  ['17.4.1', '2024-03-21'], ['17.5', '2024-05-13'], ['17.5.1', '2024-05-20'], ['17.6', '2024-07-29'],
  ['17.6.1', '2024-08-07'], ['18.0', '2024-09-16'], ['18.0.1', '2024-10-03'], ['18.1', '2024-10-28'],
  ['18.1.1', '2024-11-19'], ['18.2', '2024-12-11'], ['18.2.1', '2025-01-06'], ['18.3', '2025-01-27'],
  ['18.3.1', '2025-02-10'], ['18.3.2', '2025-03-11'], ['18.4', '2025-03-31'], ['18.4.1', '2025-04-16'],
  ['18.5', '2025-05-12'], ['18.6', '2025-07-29'], ['18.6.2', '2025-08-20'], ['26.0', '2025-09-15'],
  ['26.0.1', '2025-09-29'], ['26.1', '2025-11-03'], ['26.2', '2025-12-12'], ['26.2.1', '2026-01-26'],
  ['26.3', '2026-02-11'], ['26.3.1', '2026-03-04'], ['26.4', '2026-03-24'], ['26.4.1', '2026-04-08'],
  ['26.4.2', '2026-04-22'], ['26.5', '2026-05-11'], ['26.6', '2026-07-27'], ['26.7.1', '2026-09-28'],
].map(([v, d]) => [v, Date.parse(d + 'T00:00:00Z')]);
const IOS_UPDATE_LAG_DAYS = 7;

// Picks the iOS version for a video date (wall-clock ms) and phone
function iosFor(wallMs, profile) {
  const cutoff = wallMs - IOS_UPDATE_LAG_DAYS * 86400000;
  const released = Date.parse(profile.released + 'T00:00:00Z');
  let pick = null;
  for (const [v, d] of IOS_RELEASES) {
    if (d <= cutoff) pick = v;
  }
  // Brand-new phones ship with the version that was current on launch day
  if (!pick || released > cutoff) {
    for (const [v, d] of IOS_RELEASES) if (d <= released) pick = v;
  }
  return pick;
}

// Only MOV and MP4 can hold Apple's video tags (raw H.264 and AVI can't)
const FORMAT_MAP = {
  mov: { ffFormat: 'mov', mime: 'video/quicktime', ext: '.mov' },
  mp4: { ffFormat: 'mp4', mime: 'video/mp4',       ext: '.mp4' },
};

function tmpFile(ext) {
  return path.join(os.tmpdir(), `work_${crypto.randomUUID()}${ext}`);
}

function cleanup(...files) {
  for (const f of files) {
    try { if (f && fs.existsSync(f)) fs.unlinkSync(f); } catch {}
  }
}

// Codec of the first video stream (h264, hevc, ...)
async function videoCodec(file) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', file,
  ]);
  return stdout.trim();
}

// ---- "does this look like a real iPhone video?" checks ----
// The app never re-encodes, so these can't be fixed here. They're shown as warnings.

const IPHONE_SIZES = [[1280, 720], [1920, 1080], [3840, 2160]];
const IPHONE_FPS = [24, 25, 30, 60, 120, 240];

function fpsOf(s) {
  for (const key of ['avg_frame_rate', 'r_frame_rate']) {
    const m = /^(\d+)\/(\d+)$/.exec(s[key] || '');
    if (m && +m[2] > 0 && +m[1] > 0) return +m[1] / +m[2];
  }
  return 0;
}

async function probeInfo(file) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', file,
  ], { maxBuffer: 16 * 1024 * 1024 });
  const j = JSON.parse(stdout);
  const streams = j.streams || [];
  const v = streams.find(s => s.codec_type === 'video') || {};
  const a = streams.find(s => s.codec_type === 'audio');
  const vBit = parseInt(v.bit_rate, 10) || parseInt((j.format || {}).bit_rate, 10) || 0;
  return {
    codec: v.codec_name || '',
    width: v.width || 0,
    height: v.height || 0,
    fps: fpsOf(v),
    bitrate: vBit,
    audio: a ? { codec: a.codec_name, rate: parseInt(a.sample_rate, 10) || 0 } : null,
  };
}

function videoWarnings(info) {
  const out = [];
  const big = Math.max(info.width, info.height);
  const small = Math.min(info.width, info.height);
  if (!IPHONE_SIZES.some(([w, h]) => w === big && h === small)) {
    out.push(`Size is ${small}×${big}. iPhones record 720×1280, 1080×1920 or 2160×3840, so this size gives it away.`);
  }
  if (info.fps && !IPHONE_FPS.some(f => Math.abs(f - info.fps) < 0.6)) {
    out.push(`Frame rate is ${info.fps.toFixed(2)} fps. iPhones record 24, 25, 30 or 60 fps.`);
  }
  if (info.bitrate && big && small) {
    const pixels = (big * small) / (1920 * 1080);
    const fpsFactor = Math.max(1, (info.fps || 30) / 30);
    const minMbps = (info.codec === 'hevc' ? 4 : 8) * pixels * fpsFactor;
    const mbps = info.bitrate / 1e6;
    if (mbps < minMbps) {
      const typical = info.codec === 'hevc' ? 'about 8–10' : 'about 15–17';
      out.push(`Quality is low: ${mbps.toFixed(1)} Mbps. A real iPhone ${info.codec === 'hevc' ? 'HEVC' : 'H.264'} 1080p video is ${typical} Mbps, so it looks re-compressed.`);
    }
  }
  if (!info.audio) {
    out.push('No sound track. iPhone videos always have sound (even if it is quiet).');
  } else {
    if (info.audio.codec !== 'aac') out.push(`Sound is ${String(info.audio.codec).toUpperCase()}. iPhones record AAC sound.`);
    if (info.audio.rate && info.audio.rate !== 44100 && info.audio.rate !== 48000) {
      out.push(`Sound sample rate is ${info.audio.rate} Hz. iPhones use 44100 or 48000 Hz.`);
    }
  }
  return out;
}

// ---- remove FFmpeg's fingerprints inside the file ----
// FFmpeg writes "FFMP" as the vendor of the video track and leaves the codec name
// blank. iPhones leave the vendor blank and name the codec "H.264" or "HEVC".
// Only a few bytes change, in place, so the picture and sound are untouched.
const BOX_CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
const VIDEO_ENTRY_NAMES = { avc1: 'H.264', avc3: 'H.264', hvc1: 'HEVC', hev1: 'HEVC' };
const AUDIO_ENTRIES = new Set(['mp4a']);

const APPLE_DATA_HANDLER = 'Core Media Data Handler';
const HANDLER_PATH = new Set(['moov', 'trak', 'mdia', 'minf']);

// Rebuilds the index (moov) with Apple's data handler name. Returns null if nothing changed.
function renameDataHandlers(moovBuf) {
  let changed = false;
  const rebuild = (buf, s, e, type) => {
    const parts = [];
    let o = s;
    while (o + 8 <= e) {
      const sz = buf.readUInt32BE(o);
      const t = buf.toString('latin1', o + 4, o + 8);
      if (sz < 8 || o + sz > e) return null;          // 64-bit or odd boxes: leave the file alone
      if (HANDLER_PATH.has(t)) {
        const inner = rebuild(buf, o + 8, o + sz, t);
        if (!inner) return null;
        const head = Buffer.alloc(8);
        head.writeUInt32BE(8 + inner.length, 0);
        head.write(t, 4, 'latin1');
        parts.push(head, inner);
      } else if (t === 'hdlr' && type === 'minf' && sz >= 33 &&
                 buf.toString('latin1', o + 12, o + 16) === 'dhlr' &&
                 buf.toString('latin1', o + 33, o + 33 + buf[o + 32]) !== APPLE_DATA_HANDLER) {
        // hdlr: size, type, version/flags, component type, subtype, maker, flags, mask, Pascal name
        const fixed = buf.subarray(o + 8, o + 32);
        const name = Buffer.from(APPLE_DATA_HANDLER, 'latin1');
        const box = Buffer.alloc(8 + 24 + 1 + name.length);
        box.writeUInt32BE(box.length, 0);
        box.write('hdlr', 4, 'latin1');
        fixed.copy(box, 8);
        box[32] = name.length;
        name.copy(box, 33);
        parts.push(box);
        changed = true;
      } else {
        parts.push(buf.subarray(o, o + sz));
      }
      o += sz;
    }
    return Buffer.concat(parts);
  };
  const out = rebuild(moovBuf, 0, moovBuf.length, null);
  return out && changed ? out : null;
}

// Top-level boxes of a file: [{ type, off, sz }]
async function topBoxes(fh, size) {
  const hdr = Buffer.alloc(16);
  const boxes = [];
  let off = 0;
  while (off + 8 <= size) {
    await fh.read(hdr, 0, 16, off);
    let sz = hdr.readUInt32BE(0);
    const type = hdr.toString('latin1', 4, 8);
    if (sz === 1) sz = Number(hdr.readBigUInt64BE(8));
    else if (sz === 0) sz = size - off;
    if (sz < 8 || off + sz > size) return null;
    boxes.push({ type, off, sz });
    off += sz;
  }
  return off === size ? boxes : null;
}

// Blank FFmpeg's vendor mark and name the codec like an iPhone (same size, in the buffer)
function patchSampleEntries(buf) {
  const patchStsd = (s, e) => {
    if (s + 8 > e) return;
    const count = buf.readUInt32BE(s + 4);
    let o = s + 8;
    for (let i = 0; i < count && o + 8 <= e; i++) {
      const esz = buf.readUInt32BE(o);
      if (esz < 8 || o + esz > e) return;
      const type = buf.toString('latin1', o + 4, o + 8);
      if (VIDEO_ENTRY_NAMES[type] && esz >= 86) {
        buf.fill(0, o + 20, o + 24);              // vendor: blank
        const name = VIDEO_ENTRY_NAMES[type];
        buf.fill(0, o + 50, o + 82);              // codec name (32-byte Pascal string)
        buf[o + 50] = name.length;
        buf.write(name, o + 51, 'latin1');
      } else if (AUDIO_ENTRIES.has(type) && esz >= 36) {
        buf.fill(0, o + 20, o + 24);              // vendor: blank
      }
      o += esz;
    }
  };
  walkBoxes(buf, (type, s, e) => { if (type === 'stsd') patchStsd(s, e); });
}

// Calls fn(type, contentStart, end) for every box inside moov/trak/mdia/minf/stbl
function walkBoxes(buf, fn) {
  const walk = (s, e) => {
    let o = s;
    while (o + 8 <= e) {
      let sz = buf.readUInt32BE(o);
      const type = buf.toString('latin1', o + 4, o + 8);
      let h = 8;
      if (sz === 1) { sz = Number(buf.readBigUInt64BE(o + 8)); h = 16; }
      else if (sz === 0) sz = e - o;
      if (sz < 8 || o + sz > e) return;
      if (BOX_CONTAINERS.has(type)) walk(o + h, o + sz);
      else fn(type, o + h, o + sz);
      o += sz;
    }
  };
  walk(0, buf.length);
}

// Moves every chunk offset by `delta` (the sound/picture data moved in the file)
function shiftChunkOffsets(buf, delta) {
  let ok = true;
  walkBoxes(buf, (type, s, e) => {
    if (type !== 'stco' && type !== 'co64') return;
    const n = buf.readUInt32BE(s + 4);
    const step = type === 'stco' ? 4 : 8;
    if (s + 8 + n * step > e) { ok = false; return; }
    for (let i = 0; i < n; i++) {
      const p = s + 8 + i * step;
      if (type === 'stco') {
        const v = buf.readUInt32BE(p) + delta;
        if (v < 0 || v > 0xFFFFFFFF) { ok = false; return; }
        buf.writeUInt32BE(v, p);
      } else {
        buf.writeBigUInt64BE(BigInt(Number(buf.readBigUInt64BE(p)) + delta), p);
      }
    }
  });
  return ok;
}

// Last step: lay the file out like an iPhone does — ftyp, wide, mdat, moov — with
// Apple's vendor, codec and handler names. ExifTool moves moov to the front, so it's
// put back at the end here. Only box headers and the index change; the picture and
// sound bytes are copied exactly. Returns the path of the finished file.
async function finishFile(src, dst, isMov) {
  const fh = await fs.promises.open(src, 'r+');
  let plan = null;
  try {
    const size = (await fh.stat()).size;
    const boxes = await topBoxes(fh, size);
    if (!boxes) return src;
    const pick = t => boxes.filter(b => b.type === t);
    const [ftyp] = pick('ftyp'), [moov] = pick('moov'), [mdat] = pick('mdat');
    const simple = boxes.every(b => ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(b.type));
    if (!ftyp || !moov || !mdat || pick('mdat').length !== 1 || pick('moov').length !== 1 ||
        boxes[0] !== ftyp || moov.sz > 64 * 1024 * 1024) return src;

    const buf = Buffer.alloc(moov.sz);
    await fh.read(buf, 0, moov.sz, moov.off);
    patchSampleEntries(buf);

    const head = Buffer.alloc(ftyp.sz);
    await fh.read(head, 0, ftyp.sz, 0);
    const wide = Buffer.from([0, 0, 0, 8, 0x77, 0x69, 0x64, 0x65]); // 'wide'
    const newMdatOff = ftyp.sz + (isMov ? 8 : 0);

    if (simple && shiftChunkOffsets(buf, newMdatOff - mdat.off)) {
      plan = { head, wide: isMov ? wide : null, mdat, moov: renameDataHandlers(buf) || buf };
    } else {
      // Unusual file: keep the layout, just fix the names in place (offsets don't change)
      const again = Buffer.alloc(moov.sz);
      await fh.read(again, 0, moov.sz, moov.off);
      patchSampleEntries(again);
      await fh.write(again, 0, again.length, moov.off);
      return src;
    }
  } finally {
    await fh.close();
  }

  const out = await fs.promises.open(dst, 'w');
  try {
    await out.write(plan.head);
    if (plan.wide) await out.write(plan.wide);
  } finally {
    await out.close();
  }
  await pipeline(
    fs.createReadStream(src, { start: plan.mdat.off, end: plan.mdat.off + plan.mdat.sz - 1 }),
    fs.createWriteStream(dst, { flags: 'a' }),
  );
  await fs.promises.appendFile(dst, plan.moov);
  return dst;
}

// ---- time zone helpers ----
// "Wall" times are the clock time at the video's location, stored as if UTC.

// "2026-07-04 14:30" -> wall ms, or null
function parseWall(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s || '').trim());
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  return Number.isFinite(ms) ? ms : null;
}

// UTC offset in minutes for a time zone at a real moment
function offsetMinutes(tz, instantMs) {
  const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' })
    .formatToParts(new Date(instantMs))
    .find(p => p.type === 'timeZoneName');
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(part ? part.value : '');
  if (!m) return 0;
  const v = (+m[2]) * 60 + (+m[3]);
  return m[1] === '-' ? -v : v;
}

// Offset for a local clock time (handles summer time)
function wallOffset(tz, wallMs) {
  const first = offsetMinutes(tz, wallMs);
  return offsetMinutes(tz, wallMs - first * 60000);
}

// Apple writes the offset without a colon in videos: -0400
function fmtOffsetApple(min) {
  const sign = min < 0 ? '-' : '+';
  const a = Math.abs(min);
  return `${sign}${String(Math.floor(a / 60)).padStart(2, '0')}${String(a % 60).padStart(2, '0')}`;
}

function zoneFor(lat, lon) {
  if (lat !== null && lon !== null) {
    try { return tzLookup(lat, lon); } catch {}
  }
  return DEFAULT_TZ;
}

function validCoord(v, limit) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
}

const pad = n => String(n).padStart(2, '0');
// ms -> "YYYY:MM:DD HH:MM:SS"
function exifDate(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}:${pad(d.getUTCMonth() + 1)}:${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
// ms -> "YYYY-MM-DDTHH:MM:SS"
function isoDate(ms) {
  return exifDate(ms).replace(/^(\d{4}):(\d{2}):(\d{2}) /, '$1-$2-$3T');
}

// Apple's location string: +40.7128-074.0060+010.123/
function iso6709(lat, lon, alt) {
  const sgn = n => (n < 0 ? '-' : '+');
  const la = `${sgn(lat)}${Math.abs(lat).toFixed(4).padStart(7, '0')}`;
  const lo = `${sgn(lon)}${Math.abs(lon).toFixed(4).padStart(8, '0')}`;
  const al = `${sgn(alt)}${Math.abs(alt).toFixed(3).padStart(7, '0')}`;
  return `${la}${lo}${al}/`;
}

// Open /diag on your phone to see what the server has installed
app.get('/diag', async (req, res) => {
  const out = { node: process.version, docker: fs.existsSync('/.dockerenv') };
  try { out.ffmpeg = (await execFileAsync('ffmpeg', ['-version'])).stdout.split('\n')[0]; }
  catch (e) { out.ffmpeg = 'missing: ' + e.message; }
  try { out.ffprobe = (await execFileAsync('ffprobe', ['-version'])).stdout.split('\n')[0]; }
  catch (e) { out.ffprobe = 'missing: ' + e.message; }
  try { out.exiftool = await exiftool.version(); } catch { out.exiftool = 'error'; }
  res.json(out);
});

app.post('/process', upload.single('video'), async (req, res) => {
  const inputPath = req.file?.path;
  if (!inputPath) return res.status(400).json({ error: 'No video uploaded.' });

  const { model, alt, filename, date, format } = req.body;
  const profile = IPHONE_PROFILES[model];
  if (!profile) {
    cleanup(inputPath);
    return res.status(400).json({ error: 'Invalid iPhone model.' });
  }

  const fmt = FORMAT_MAP[format] || FORMAT_MAP.mov;
  const workPath = tmpFile(fmt.ext);
  const donePath = tmpFile(fmt.ext);
  let finalPath = workPath;
  // iPhone-style capital extension (IMG_1234.MOV) when asked
  const outExt = req.body.upperExt === '1' ? fmt.ext.toUpperCase() : fmt.ext;
  const outputName = (filename || 'output').replace(/[^a-zA-Z0-9_\-]/g, '_') + outExt;

  try {
    // Location + time zone
    const latN = validCoord(req.body.lat, 90);
    const lonN = validCoord(req.body.lon, 180);
    const hasGPS = latN !== null && lonN !== null;
    const tz = zoneFor(hasGPS ? latN : null, hasGPS ? lonN : null);

    // The time you enter is the clock time at the video's location. Blank = now there.
    const nowWall = Date.now() + offsetMinutes(tz, Date.now()) * 60000;
    const baseWall = parseWall(date) ?? nowWall;
    // Batch mode sends exact times (seconds already picked), so videos stay in order
    const secOffset = req.body.exactTime === '1' ? 0 : Math.floor(Math.random() * 59) + 1;
    const wall = baseWall + secOffset * 1000;

    if (wall < Date.parse(profile.released + 'T00:00:00Z')) {
      cleanup(inputPath);
      return res.status(400).json({ error: `The ${profile.model} came out on ${profile.released}. Pick a date after that.` });
    }
    if (wall > nowWall + 60000) {
      cleanup(inputPath);
      return res.status(400).json({ error: 'That time is in the future at this location. Pick an earlier time.' });
    }

    const offMin = wallOffset(tz, wall);
    const utc = wall - offMin * 60000;
    const software = iosFor(wall, profile);

    // Step 1: copy the video and sound into a clean file with no metadata.
    // -c copy = the picture and sound are not re-encoded, so quality stays exactly the same.
    const info = await probeInfo(inputPath).catch(() => null);
    const codec = info ? info.codec : '';
    if (!codec) throw new Error('No video found in this file.');
    // iPhones only record H.264 or HEVC; anything else would need re-encoding
    if (codec !== 'h264' && codec !== 'hevc') {
      throw new Error(`This video is ${codec.toUpperCase()}. iPhones only record H.264 or HEVC, so it can't be tagged without changing the picture.`);
    }
    const ffArgs = [
      '-y', '-i', inputPath,
      '-map', '0:v:0', '-map', '0:a?',
      '-c', 'copy',
      '-map_metadata', '-1', '-map_chapters', '-1',
      '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact',
      '-metadata:s:v', 'handler_name=Core Media Video',
      '-metadata:s:a', 'handler_name=Core Media Audio',
      // iPhones use a 600 time scale for the movie and the video track (FFmpeg uses 1000)
      '-movie_timescale', '600', '-video_track_timescale', '600',
    ];
    // HEVC needs the hvc1 tag or Apple's Photos app won't play it
    if (codec === 'hevc') ffArgs.push('-tag:v', 'hvc1');
    ffArgs.push('-f', fmt.ffFormat, workPath);
    await execFileAsync('ffmpeg', ffArgs, { timeout: 600000, maxBuffer: 16 * 1024 * 1024 });

    // Step 2: write Apple's QuickTime tags
    const utcText = exifDate(utc);
    const tags = {
      'Keys:Make': 'Apple',
      'Keys:Model': profile.model,
      'Keys:Software': software,
      'Keys:CreationDate': `${isoDate(wall)}${fmtOffsetApple(offMin)}`,
      // A new ID every time, so no two videos share one
      'Keys:ContentIdentifier': crypto.randomUUID().toUpperCase(),
      // These are stored in UTC inside the file
      'QuickTime:CreateDate': utcText,
      'QuickTime:ModifyDate': utcText,
      'QuickTime:TrackCreateDate': utcText,
      'QuickTime:TrackModifyDate': utcText,
      'QuickTime:MediaCreateDate': utcText,
      'QuickTime:MediaModifyDate': utcText,
    };

    if (hasGPS) {
      // Move a few metres (3–20 m) from the entered point, like real GPS readings
      const dist = 3 + Math.random() * 17;
      const ang = Math.random() * 2 * Math.PI;
      const gLat = latN + (dist * Math.cos(ang)) / 111320;
      const gLon = lonN + (dist * Math.sin(ang)) / (111320 * Math.cos(latN * Math.PI / 180));
      const altIn = parseFloat(alt);
      const altN = (Number.isFinite(altIn) ? altIn : 10) + (Math.random() * 3 - 1.5);
      tags['Keys:GPSCoordinates'] = iso6709(gLat, gLon, altN);
      tags['Keys:LocationAccuracyHorizontal'] = (3.5 + Math.random() * 11).toFixed(6);
    }

    await exiftool.write(workPath, tags, ['-overwrite_original', '-n']);

    // Step 3: iPhone file layout and names (no re-encoding, picture and sound bytes unchanged)
    finalPath = await finishFile(workPath, donePath, fmt.ffFormat === 'mov');

    // Things that still give the video away (shown on the page, not fixed: no re-encoding)
    const warnings = videoWarnings(info);
    res.setHeader('X-Tagger-Warnings', encodeURIComponent(JSON.stringify(warnings)));
    res.setHeader('Access-Control-Expose-Headers', 'X-Tagger-Warnings, Content-Disposition');
    res.setHeader('Content-Disposition', `attachment; filename="${outputName}"`);
    res.setHeader('Content-Type', fmt.mime);
    // 'close' fires on success and when the phone disconnects, so temp files never pile up
    res.on('close', () => cleanup(inputPath, workPath, donePath));
    const stream = fs.createReadStream(finalPath);
    stream.on('error', () => res.destroy());
    stream.pipe(res);

  } catch (err) {
    cleanup(inputPath, workPath, donePath);
    console.error(err);
    // ffmpeg errors are long; show only the last useful line
    const lines = String(err.message || 'Processing failed').trim().split('\n').filter(Boolean);
    res.status(500).json({ error: lines.length > 3 ? 'Could not process this video: ' + lines[lines.length - 1] : lines.join(' ') });
  }
});

// =====================================================================
// ---- BATCH MODE ----
// Step 1: the page checks each video on the phone (length, light, own date).
// Step 2: /plan gives every video a time, file name and GPS spot.
// Step 3: the page sends each video to /process with those values.
// =====================================================================

const BUCKETS = ['morning', 'day', 'evening', 'night'];
const HOUR = 3600000;
const DAY = 86400000;

// Part of the day from a clock hour (for videos that already have a time)
function bucketForHour(h) {
  if (h < 5) return 'night';
  if (h < 11) return 'morning';
  if (h < 17) return 'day';
  if (h < 20) return 'evening';
  return 'night';
}

// Sunrise, solar noon and sunset (as clock times at the location) for a day
function sunTimes(lat, lon, dayWall, tz) {
  const rad = Math.PI / 180;
  const jDate = (dayWall + 12 * HOUR) / DAY + 2440587.5;
  const n = Math.round(jDate - 2451545.0);
  const jStar = n - lon / 360;
  const M = ((357.5291 + 0.98560028 * jStar) % 360 + 360) % 360;
  const C = 1.9148 * Math.sin(M * rad) + 0.02 * Math.sin(2 * M * rad) + 0.0003 * Math.sin(3 * M * rad);
  const L = (M + C + 180 + 102.9372) % 360;
  const jTransit = 2451545.0 + jStar + 0.0053 * Math.sin(M * rad) - 0.0069 * Math.sin(2 * L * rad);
  const sinD = Math.sin(L * rad) * Math.sin(23.4397 * rad);
  const cosD = Math.cos(Math.asin(sinD));
  const cosW = (Math.sin(-0.833 * rad) - Math.sin(lat * rad) * sinD) / (Math.cos(lat * rad) * cosD);
  const toWall = j => {
    const inst = (j - 2440587.5) * DAY;
    return inst + offsetMinutes(tz, inst) * 60000;
  };
  const noon = toWall(jTransit);
  if (cosW <= -1 || cosW >= 1) return { noon, rise: null, set: null }; // sun never sets / rises
  const w = Math.acos(cosW) / rad;
  return { noon, rise: toWall(jTransit - w / 360), set: toWall(jTransit + w / 360) };
}

// Part of the day for a clock time, using that day's real sunrise/sunset
function bucketBySun(wall, sun) {
  if (!sun.rise) return bucketForHour(new Date(wall).getUTCHours());
  if (wall < sun.rise - 0.5 * HOUR) return 'night';
  if (wall < sun.rise + 3 * HOUR) return 'morning';
  if (wall < sun.set - 1.5 * HOUR) return 'day';
  if (wall < sun.set + 0.75 * HOUR) return 'evening';
  return 'night';
}

// Clock-time window for each part of the day, based on the real sun that day
function windowFor(bucket, sun, dayWall) {
  const at = h => dayWall + h * HOUR;
  let w;
  if (!sun.rise) {
    w = { morning: [at(8), at(10.5)], day: [at(11), at(15.5)], evening: [at(17.5), at(19.5)], night: [at(21), at(23.5)] }[bucket];
  } else {
    const { rise, set, noon } = sun;
    if (bucket === 'morning') w = [Math.max(rise + 0.6 * HOUR, at(6)), Math.min(rise + 3 * HOUR, noon - 0.5 * HOUR)];
    else if (bucket === 'day') w = [Math.max(noon - 2.5 * HOUR, rise + 2.5 * HOUR), Math.min(noon + 3.5 * HOUR, set - 2 * HOUR)];
    else if (bucket === 'evening') w = [set - 1.25 * HOUR, set + 0.25 * HOUR];
    else w = [Math.max(set + 1.25 * HOUR, at(19)), at(23.6)];
  }
  let [s, e] = w;
  if (e - s < 20 * 60000) { // window too small (far north, winter) — use 30 min around the middle
    const mid = Math.min((s + e) / 2, at(23.6));
    s = mid - 15 * 60000;
    e = mid + 15 * 60000;
  }
  return [s, e];
}

// Random point up to `radius` metres away (spread evenly over the circle)
function nearbyPoint(lat, lon, radius) {
  const r = radius * Math.sqrt(Math.random());
  const a = Math.random() * 2 * Math.PI;
  return [lat + (r * Math.cos(a)) / 111320, lon + (r * Math.sin(a)) / (111320 * Math.cos(lat * Math.PI / 180))];
}

function wallText(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function planBatch(b) {
  const profile = IPHONE_PROFILES[b.model];
  if (!profile) throw new Error('Invalid iPhone model.');
  const lat = validCoord(b.lat, 90);
  const lon = validCoord(b.lon, 180);
  if (lat === null || lon === null) throw new Error('Pick a location first (choose a state/city, or type latitude and longitude).');
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) throw new Error('Add some videos first.');
  if (items.length > 50) throw new Error('Up to 50 videos at a time.');

  const tz = zoneFor(lat, lon);
  const nowWall = Date.now() + offsetMinutes(tz, Date.now()) * 60000;
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(b.date || '').trim());
  const chosenDay = dm ? Date.UTC(+dm[1], +dm[2] - 1, +dm[3]) : null;
  const yesterday = Math.floor(nowWall / DAY) * DAY - DAY;
  const useOwn = b.useOwn !== false;

  const out = items.map((it, i) => ({
    i, it,
    bucket: BUCKETS.includes(it.bucket) ? it.bucket : 'day',
    duration: Math.max(0, Number(it.duration) || 0) * 1000,
    // the video's own date is used unless you changed its part of the day
    own: useOwn && !it.changed,
  }));

  // 1) Videos with their own time: that time (against the real sun) decides the part of the day.
  //    No date chosen = keep the video's real date and time exactly.
  //    Date chosen = a new time in the same part of that day (so the light still matches).
  for (const o of out) {
    if (!o.own) continue;
    // Own local time if the video has one, otherwise its UTC time moved to the location's clock
    let own = parseWall(o.it.ownWall);
    const ownUtc = Number(o.it.ownUtc);
    if (own === null && Number.isFinite(ownUtc) && ownUtc > 0) own = ownUtc + offsetMinutes(tz, ownUtc) * 60000;
    if (own === null) continue;
    o.bucket = bucketBySun(own, sunTimes(lat, lon, Math.floor(own / DAY) * DAY, tz));
    o.sortKey = own % DAY;
    if (chosenDay === null) {
      o.wall = Math.round(own / 1000) * 1000;
      o.timeSource = 'video';
    }
  }

  // 2) The rest get times inside their part of the day, in order.
  //    Each video starts after the one before has finished, plus a short break.
  const day = chosenDay ?? yesterday;
  const sun = sunTimes(lat, lon, day, tz);
  for (const bucket of BUCKETS) {
    const group = out
      .filter(o => o.wall === undefined && o.bucket === bucket)
      .sort((a, c) => (a.sortKey ?? DAY + a.i) - (c.sortKey ?? DAY + c.i));
    if (!group.length) continue;
    const [ws, we] = windowFor(bucket, sun, day);
    const gaps = group.map((_, k) => (k === 0 ? 0 : group[k - 1].duration + (40 + Math.random() * 320) * 1000)); // 40 s – 6 min
    const run = gaps.reduce((a, c) => a + c, 0);
    let t = ws + Math.random() * Math.max(0, we - ws - run);
    for (let k = 0; k < group.length; k++) {
      t += gaps[k];
      group[k].wall = Math.round(t / 1000) * 1000;
      group[k].timeSource = 'auto';
    }
  }

  // Checks
  const released = Date.parse(profile.released + 'T00:00:00Z');
  if (out.some(o => o.wall < released)) {
    throw new Error(`The ${profile.model} came out on ${profile.released}. Pick a date after that.`);
  }
  if (out.some(o => o.wall + o.duration > nowWall - 60000)) {
    throw new Error('Some times would be in the future at that location. Pick an earlier date (or leave it blank for yesterday).');
  }

  // 3) File names in time order: IMG_1234, IMG_1235... (now and then one is skipped, like a deleted clip)
  let num = parseInt(b.startNum, 10);
  if (!(num >= 1 && num <= 9999)) num = 1000 + Math.floor(Math.random() * 7500);
  [...out].sort((a, c) => a.wall - c.wall).forEach(o => {
    o.filename = 'IMG_' + String(num).padStart(4, '0');
    num += Math.random() < 0.15 ? 2 : 1;
    if (num > 9999) num = 1;
  });

  // 4) GPS near the chosen spot
  const spread = Math.min(Math.max(parseFloat(b.spread) || 30, 5), 5000);
  const altIn = parseFloat(b.alt);
  const altBase = Number.isFinite(altIn) ? altIn : 10;

  return {
    tz,
    sun: sun.rise ? { sunrise: wallText(sun.rise).slice(11, 16), sunset: wallText(sun.set).slice(11, 16) } : null,
    items: out.map(o => {
      const [pLat, pLon] = nearbyPoint(lat, lon, spread);
      return {
        bucket: o.bucket,
        timeSource: o.timeSource,
        date: wallText(o.wall),
        filename: o.filename,
        lat: pLat.toFixed(6),
        lon: pLon.toFixed(6),
        alt: (altBase + Math.random() * 4 - 2).toFixed(3),
      };
    }),
  };
}

app.post('/plan', express.json({ limit: '1mb' }), (req, res) => {
  try {
    res.json(planBatch(req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Big uploads: show a clear message instead of a crash page
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Video is too big (max 1 GB).' });
  next(err);
});

process.on('SIGTERM', () => {
  exiftool.end().finally(() => process.exit(0));
});
app.listen(PORT, () => console.log(`iPhone Meta Tagger running on port ${PORT}`));
