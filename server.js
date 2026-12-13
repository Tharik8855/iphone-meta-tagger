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
    const codec = await videoCodec(inputPath).catch(() => '');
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

    res.setHeader('Content-Disposition', `attachment; filename="${outputName}"`);
    res.setHeader('Content-Type', fmt.mime);
    // 'close' fires on success and when the phone disconnects, so temp files never pile up
    res.on('close', () => cleanup(inputPath, workPath));
    const stream = fs.createReadStream(workPath);
    stream.on('error', () => res.destroy());
    stream.pipe(res);

  } catch (err) {
    cleanup(inputPath, workPath);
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
