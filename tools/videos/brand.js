// Brands a Help video: the PetroMath icon and a running timer ("0:12 / 4:41") in a small dark pill in the bottom-right
// corner (desktop) or top-right corner (phone videos), burned into the video so it also shows full screen and when the
// video is shared on WhatsApp. Owner asked for both (2026-11-29): viewers couldn't tell whether a video was playing.
//   node brand.js                    every public/videos/*.mp4 not branded yet
//   node brand.js shift-closing.mp4  just these files (force)
//   node brand.js --sample <file> <seconds> <out.png>   one frame, for review
// record.js brands each video right after making it. A branded file carries the comment petromath-brand-v1.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const ffmpeg = require('ffmpeg-static');

const PUBLIC = path.join(__dirname, '..', '..', 'public', 'videos');
const ICON = path.join(__dirname, '..', '..', 'public', 'images', 'app-icons', 'icon-512.png');
const MARK = 'petromath-brand-v1';
// ffmpeg filter paths: forward slashes, and the drive colon escaped.
const FONT = (process.env.BRAND_FONT || 'C:/Windows/Fonts/segoeuib.ttf').replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1\\:');

function info(file) {
  let out = '';
  try { execFileSync(ffmpeg, ['-i', file], { stdio: 'pipe' }); } catch (e) { out = String(e.stderr); }
  const d = out.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const s = out.match(/Video:.*?(\d{3,4})x(\d{3,4})/);
  return {
    secs: d ? (+d[1]) * 3600 + (+d[2]) * 60 + parseFloat(d[3]) : 0,
    w: s ? +s[1] : 1280, h: s ? +s[2] : 720,
    branded: out.includes(MARK),
  };
}
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// The filter graph: icon + timer inside a rounded-looking dark pill.
function graph({ w, h, secs }) {
  const phone = h > w;
  const k = phone ? 1.25 : 1; // phone videos are 720 wide but shown small: draw a little larger
  const icon = Math.round(34 * k);
  const fs_ = Math.round(21 * k);
  const pw = Math.round(176 * k);
  const ph = Math.round(46 * k);
  const m = Math.round(14 * k);
  const x = w - pw - m;
  const y = phone ? m : h - ph - m; // phone: top edge (over the header, clear of the caption bar at the bottom)
  const total = mmss(secs).replace(/:/g, '\\:');
  const now = '%{eif\\:trunc(t/60)\\:d}\\:%{eif\\:mod(trunc(t)\\,60)\\:d\\:2}';
  return [
    `[1:v]scale=${icon}:${icon}[ic]`,
    `[0:v]drawbox=x=${x}:y=${y}:w=${pw}:h=${ph}:color=0x0f172a@0.78:t=fill[bg]`,
    `[bg][ic]overlay=${x + Math.round(6 * k)}:${y + Math.round((ph - icon) / 2)}[lg]`,
    `[lg]drawtext=fontfile='${FONT}':text='${now} / ${total}':fontcolor=white:fontsize=${fs_}:x=${x + icon + Math.round(14 * k)}:y=${y + Math.round((ph - fs_) / 2) - Math.round(2 * k)}[v]`,
  ].join(';');
}

function brand(file) {
  const i = info(file);
  if (!i.secs) throw new Error(`Can't read ${file}`);
  const tmp = `${file}.brand.mp4`;
  execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-i', file, '-i', ICON, '-filter_complex', graph(i), '-map', '[v]', '-map', '0:a?',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '24', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-c:a', 'copy',
    '-metadata', `comment=${MARK}`, '-movflags', '+faststart', tmp]);
  fs.renameSync(tmp, file);
  return i;
}

function sample(file, at, out) {
  const i = info(file);
  execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-ss', String(at), '-i', file, '-i', ICON, '-filter_complex',
    graph(i).replace('[0:v]drawbox', `[0:v]setpts=PTS+${at}/TB,drawbox`), '-map', '[v]', '-frames:v', '1', out]);
}

module.exports = { brand, info };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--sample') { sample(path.resolve(PUBLIC, args[1]), +args[2], args[3]); console.log('sample', args[3]); return; }
  const files = args.length ? args : fs.readdirSync(PUBLIC).filter((f) => f.endsWith('.mp4'));
  for (const f of files) {
    const file = path.join(PUBLIC, f);
    if (!args.length && info(file).branded) { console.log(`skip ${f} (already branded)`); continue; }
    const kb0 = Math.round(fs.statSync(file).size / 1024);
    brand(file);
    console.log(`branded ${f}: ${kb0} -> ${Math.round(fs.statSync(file).size / 1024)} KB`);
  }
}
