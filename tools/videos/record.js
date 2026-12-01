// Records PetroMath's how-to videos on beta in a desktop browser window (ticket #471).
// Each video is a short script: captions, a mouse pointer, clicks and typing at a natural speed.
// Re-run after a screen changes.
//
//   node demo-location.js              (reset the DEMO location first; needs pm-tunnel beta db)
//   node record.js shift-closing       (one video)
//   node record.js --list
//
// Signs in as the DEMO manager (made-up data only). Writes out/<name>/ (raw frames) and
// ../../public/videos/<name>.mp4 + .jpg (what the Help page plays).
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const mysql = require('mysql2/promise');
const { chromium } = require('playwright');
const ffmpeg = require('ffmpeg-static');
const { makeSamples } = require('./samples');

const BASE = process.env.BASE_URL || 'https://beta.petromath.co.in';
const OUT = path.join(__dirname, 'out');
const PUBLIC = path.join(__dirname, '..', '..', 'public', 'videos');
const VIEW = { width: 1280, height: 720 };
const SCALE = 1.5; // captured at 1920x1080, saved at 1280x720: sharp text, small file

// Voiceover (node record.js --lang=ta sap-upload): captions are swapped for voice/<lang>.json. Writes
// <name>.<lang>.mp4 beside the English one. Each line is spoken by:
//  1. a hand-made clip in out/voice/<lang>/manual/ (voice-import.js: a paste on the ElevenLabs website, split), else
//  2. ElevenLabs "Mangai" (v4), the owner's pick 2026-11-11 (ELEVENLABS_API_KEY + ELEVENLABS_VOICE_ID in .env;
//     library voices need a paid plan via the API), else
//  3. Sarvam AI's Bulbul (SARVAM_API_KEY; bulbul:v3 "ishita"): a draft only, sounds like a Hindi speaker.
const LANG = (process.argv.find((a) => a.startsWith('--lang=')) || '').slice(7) || null;
const CAPTIONS_ONLY = process.argv.includes('--captions');
// Each language has its own native voice: ELEVENLABS_VOICE_ID_HI etc.; ELEVENLABS_VOICE_ID (Mangai) is Tamil's.
// Hindi default: library voice "Kanika" (H6QPv2pQZDcGqLwDTIJQ), a Hindi narrator.
// English (--lang=en): Mangai too. The owner found Kanika's English accent foreign, Mangai's South Indian English
// right (2026-11-28). English speaks the captions as they are (no voice/en.json) and writes <name>.mp4.
const VOICE_ID = (LANG && process.env[`ELEVENLABS_VOICE_ID_${LANG.toUpperCase()}`])
  || (LANG === 'hi' ? 'H6QPv2pQZDcGqLwDTIJQ' : process.env.ELEVENLABS_VOICE_ID);
const ELEVEN = !!(process.env.ELEVENLABS_API_KEY && VOICE_ID);
const VOICE = ELEVEN
  ? { provider: 'elevenlabs', voice: VOICE_ID, model: process.env.ELEVENLABS_MODEL || 'eleven_v4' }
  : { model: 'bulbul:v3', speaker: process.env.VOICE_SPEAKER || 'ishita', temperature: 0.8, pace: 1.1 };
const SCRIPT = LANG && LANG !== 'en' ? JSON.parse(fs.readFileSync(path.join(__dirname, 'voice', `${LANG}.json`), 'utf8')) : null;
const voiceFile = (speech) => path.join(OUT, 'voice', LANG,
  `${require('crypto').createHash('sha1').update(`${JSON.stringify(VOICE)}|${speech}`).digest('hex').slice(0, 16)}.mp3`);
const lineOf = (text) => {
  const line = LANG === 'en' ? text : SCRIPT[text];
  if (!line) throw new Error(`No ${LANG} line in voice/${LANG}.json for: ${JSON.stringify(text)}`);
  const l = typeof line === 'string' ? { said: line, speech: line } : { said: line.show, speech: line.say };
  // Sarvam said "PetroMath" as "petromaaat"; owner picked the spelling "Petromath" for it (2026-11-11).
  return ELEVEN ? l : { ...l, speech: l.speech.replace(/PetroMath/g, 'Petromath') };
};

// One line from the voice service, as mp3 bytes. Retries when rate-limited.
async function ttsBytes(speech) {
  for (let attempt = 1; ; attempt++) {
    const r = ELEVEN
      ? await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${VOICE.voice}?output_format=mp3_44100_128`, {
        method: 'POST',
        headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: speech, model_id: VOICE.model }),
      })
      : await fetch('https://api.sarvam.ai/text-to-speech', {
        method: 'POST',
        headers: { 'api-subscription-key': process.env.SARVAM_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: speech, language_code: `${LANG}-IN`, ...VOICE, output_audio_codec: 'mp3', speech_sample_rate: 24000 }),
      });
    if (r.status === 429 && attempt < 6) { await new Promise((res) => setTimeout(res, attempt * 10000)); continue; }
    if (!r.ok) throw new Error(`${ELEVEN ? 'ElevenLabs' : 'Sarvam'} ${r.status}: ${(await r.text()).slice(0, 300)}`);
    if (ELEVEN) return Buffer.from(await r.arrayBuffer());
    return Buffer.from((await r.json()).audios.join(''), 'base64');
  }
}

// Make every clip before recording (cached in out/voice/<lang>/): waiting for one mid-recording leaves dead air.
// Only the lines of the videos being recorded (voice/order.json) that have no hand-made clip.
async function makeVoice(videos) {
  const order = JSON.parse(fs.readFileSync(path.join(__dirname, 'voice', 'order.json'), 'utf8'));
  const lines = [...new Set(videos.flatMap((v) => {
    if (order[v]) return order[v];
    if (!SCRIPT) throw new Error(`No line order for ${v}: run record.js --captions ${v}, then voice-import.js order ${v}`);
    return Object.keys(SCRIPT).filter((k) => !k.startsWith('_'));
  }))];
  fs.mkdirSync(path.join(OUT, 'voice', LANG), { recursive: true });
  for (const text of lines) {
    const { said, speech } = lineOf(text);
    const f = voiceFile(speech);
    if (fs.existsSync(f) || fs.existsSync(manualFile(said))) continue;
    if (!ELEVEN && !process.env.SARVAM_API_KEY) throw new Error(`No clip for "${said}": set ELEVENLABS_* or SARVAM_API_KEY in .env`);
    // Trim the silence the voice leaves before and after the words, so steps follow on naturally.
    const raw = `${f}.raw.mp3`;
    fs.writeFileSync(raw, await ttsBytes(speech));
    const trim = 'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.05';
    execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-i', raw, '-af', `${trim},areverse,${trim},areverse`, '-ac', '1', '-b:a', '64k', f]);
    fs.unlinkSync(raw);
    console.log(`voice: ${speech}`);
  }
}

// A clip made by hand (e.g. pasted into the ElevenLabs website, then split per line) wins over the generated one:
// out/voice/<lang>/manual/<sha1 of the caption>.mp3, written by voice-import.js.
const manualFile = (said) => path.join(OUT, 'voice', LANG, 'manual',
  `${require('crypto').createHash('sha1').update(said).digest('hex').slice(0, 16)}.mp3`);

// The caption in the video's language, and its spoken clip.
function speak(text) {
  const { said, speech } = lineOf(text);
  const file = fs.existsSync(manualFile(said)) ? manualFile(said) : voiceFile(speech);
  // ffmpeg prints the clip length when asked to read it with no output (and exits 1).
  let info = '';
  try { execFileSync(ffmpeg, ['-i', file], { stdio: 'pipe' }); } catch (e) { info = String(e.stderr); }
  const m = info.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const dur = m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 3;
  return { said, file, dur };
}
// Phone videos (VIDEOS entry phone: true): an Android phone screen, saved 720 px wide.
const PHONE = {
  view: { width: 412, height: 860 }, scale: 2, outWidth: 720,
  ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
};

// Runs in every page: hides beta-only markers, draws the caption bar, the mouse pointer and the click ring.
// Caption text and pointer position survive page loads via sessionStorage.
function overlayScript(phone) {
  const store = {
    get(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { sessionStorage.setItem(k, v); } catch (e) { /* ignore */ } },
  };
  const css = `
    body { padding-bottom: 180px !important; } /* lets buttons at the end of a page scroll clear of the caption */
    #__vcap { position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%); max-width: 860px; z-index: 2147483647;
      background: rgba(15, 23, 42, 0.92); color: #fff; border-radius: 12px; padding: 12px 22px; pointer-events: none;
      font: 600 21px/1.35 system-ui, -apple-system, "Segoe UI", Roboto, "Nirmala UI", "Noto Sans Tamil", "Noto Sans Devanagari", sans-serif; text-align: center;
      box-shadow: 0 6px 24px rgba(0,0,0,.35); transition: opacity .25s; }
    #__vptr { position: fixed; left: 0; top: 0; width: 26px; height: 26px; z-index: 2147483647; pointer-events: none;
      transition: transform .55s cubic-bezier(.4,0,.2,1); }
    .__vring { position: fixed; width: 40px; height: 40px; margin: -20px 0 0 -20px; border-radius: 50%; pointer-events: none;
      z-index: 2147483646; background: rgba(250, 204, 21, 0.45); border: 3px solid rgba(234, 179, 8, 0.95); }
    #__vconfirm { position: fixed; inset: 0; z-index: 2147483645; background: rgba(0,0,0,.25); display: flex; justify-content: center; align-items: flex-start; }
    #__vconfirm > div { margin-top: 18px; width: 440px; background: #fff; border-radius: 10px; box-shadow: 0 10px 40px rgba(0,0,0,.35);
      padding: 20px 22px 16px; font: 14px/1.45 system-ui, "Segoe UI", sans-serif; color: #202124; }
    #__vconfirm .t { font-size: 13px; color: #5f6368; margin-bottom: 8px; }
    #__vconfirm .b { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
    #__vconfirm button { border-radius: 16px; padding: 6px 18px; font: 600 14px system-ui, "Segoe UI", sans-serif; border: 1px solid #dadce0; background: #fff; color: #1a73e8; }
    #__vconfirm button.ok { background: #1a73e8; color: #fff; border-color: #1a73e8; }
    #__vdoc { position: fixed; inset: 0; z-index: 2147483644; background: rgba(32,33,36,.82); display: flex; flex-direction: column; align-items: center; }
    #__vdoc .bar { color: #fff; font: 600 15px system-ui, "Segoe UI", sans-serif; padding: 10px 0 8px; }
    #__vdoc .page { width: min(620px, 94vw); height: min(600px, 78vh); overflow: hidden; background: #fff; box-shadow: 0 8px 30px rgba(0,0,0,.5); }
    #__vdoc img { width: 100%; display: block; transition: transform 5s ease-in-out; }
    #__vpick { position: fixed; inset: 0; z-index: 2147483643; background: rgba(0,0,0,.18); display: flex; justify-content: center; align-items: center;
      font: 13px "Segoe UI", system-ui, sans-serif; color: #1b1b1b; }
    #__vpick .win { width: 820px; height: 500px; background: #fff; border: 1px solid #b9b9b9; border-radius: 8px; box-shadow: 0 16px 48px rgba(0,0,0,.35);
      display: flex; flex-direction: column; overflow: hidden; }
    #__vpick .tb { height: 34px; display: flex; align-items: center; padding: 0 12px; background: #f3f3f3; font-size: 12px; }
    #__vpick .tb .x { margin-left: auto; letter-spacing: 18px; color: #555; }
    #__vpick .addr { display: flex; gap: 8px; padding: 8px 12px; border-bottom: 1px solid #e5e5e5; background: #f9f9f9; }
    #__vpick .addr .path { flex: 1; border: 1px solid #d4d4d4; border-radius: 4px; padding: 4px 8px; background: #fff; }
    #__vpick .addr .search { width: 200px; border: 1px solid #d4d4d4; border-radius: 4px; padding: 4px 8px; color: #888; background: #fff; }
    #__vpick .body { flex: 1; display: flex; min-height: 0; }
    #__vpick .nav { width: 170px; border-right: 1px solid #e5e5e5; padding: 8px 0; }
    #__vpick .nav div { padding: 5px 16px; }
    #__vpick .nav .on { background: #cce4f7; }
    #__vpick .list { flex: 1; padding: 4px 0; }
    #__vpick .hd, #__vpick .f { display: grid; grid-template-columns: 1fr 150px 120px 70px; padding: 5px 14px; }
    #__vpick .hd { color: #555; border-bottom: 1px solid #eee; font-size: 12px; }
    #__vpick .f .n::before { content: 'PDF'; display: inline-block; width: 26px; margin-right: 8px; font: 700 8px/14px sans-serif; text-align: center;
      color: #fff; background: #d93025; border-radius: 2px; vertical-align: 1px; }
    #__vpick .f.sel { background: #cce4f7; }
    #__vpick .ft { border-top: 1px solid #e5e5e5; padding: 10px 14px; display: flex; align-items: center; gap: 8px; background: #f9f9f9; }
    #__vpick .ft .name { flex: 1; border: 1px solid #d4d4d4; border-radius: 4px; padding: 5px 8px; background: #fff; min-height: 28px; }
    #__vpick .ft .type { width: 160px; border: 1px solid #d4d4d4; border-radius: 4px; padding: 5px 8px; background: #fff; }
    #__vpick .ft button { width: 90px; padding: 5px 0; border-radius: 4px; border: 1px solid #c4c4c4; background: #fff; font: 13px "Segoe UI", sans-serif; }
    #__vpick .ft button.open { background: #0067c0; color: #fff; border-color: #0067c0; }`;
  const POINTER = '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M4 2 L4 20 L9 15.5 L12.5 22.5 L15.5 21 L12 14 L19 14 Z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';

  // Beta-only markers hidden by CSS from the very first paint (the clean-up in ready() runs only after the
  // page has loaded, and the screencast can catch a frame before that): prod's sidebar header is yellow,
  // and the CANARY badge and "Development Environment" banner don't exist there.
  const early = document.createElement('style');
  early.textContent = `
    .sidebar-header.canary-instance { background: linear-gradient(135deg, #f4d03f 0%, #f7dc6f 100%) !important; }
    .sidebar-user span[style*="orange"] { display: none !important; }
    .alert-warning[style*="ff9800"] { display: none !important; }
    #loginInfoPassword { filter: blur(6px) !important; } /* never show a default password in a shared video */`
    + (phone ? `
    #__vptr { display: none !important; } /* fingers, not a mouse */
    #__vcap { font-size: 17px !important; max-width: 92vw !important; width: max-content; bottom: 18px !important; padding: 10px 14px !important; }` : "");
  if (document.documentElement) document.documentElement.appendChild(early);
  else {
    const mo = new MutationObserver(() => {
      if (document.documentElement) { document.documentElement.appendChild(early); mo.disconnect(); }
    });
    mo.observe(document, { childList: true });
  }

  function ready() {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    // Beta-only markers: the blue sidebar header (prod's is yellow), the "Development Environment" banner, the CANARY badge.
    document.querySelectorAll('.canary-instance').forEach((e) => e.classList.remove('canary-instance'));
    document.querySelectorAll('.alert').forEach((a) => { if (/Development Environment/.test(a.textContent)) a.remove(); });
    document.querySelectorAll('.sidebar-user span').forEach((s) => {
      if (s.textContent.trim() === 'CANARY') { if (s.previousElementSibling && s.previousElementSibling.tagName === 'BR') s.previousElementSibling.remove(); s.remove(); }
    });
    const ptr = document.createElement('div');
    ptr.id = '__vptr';
    ptr.innerHTML = POINTER;
    document.documentElement.appendChild(ptr);
    const [x, y] = (store.get('__vptr') || '640,400').split(',').map(Number);
    ptr.style.transition = 'none';
    ptr.style.transform = `translate(${x}px, ${y}px)`;
    window.__vSay(store.get('__vcap') || '');
    if (window.__vBarRefresh) window.__vBarRefresh(); // page title is known now
  }
  window.__vSay = (text) => {
    store.set('__vcap', text || '');
    let el = document.getElementById('__vcap');
    if (!el) { el = document.createElement('div'); el.id = '__vcap'; document.documentElement.appendChild(el); }
    el.textContent = text || '';
    el.style.opacity = text ? '1' : '0';
    el.style.visibility = store.get('__vcaphide') ? 'hidden' : '';
  };
  // While zoomed in (h.zoom) the caption would be magnified and cut off, so it is hidden until h.unzoom.
  window.__vCapHide = (on) => {
    store.set('__vcaphide', on ? '1' : '');
    const el = document.getElementById('__vcap');
    if (el) el.style.visibility = on ? 'hidden' : '';
  };
  window.__vMove = (x, y) => {
    store.set('__vptr', `${x},${y}`);
    const p = document.getElementById('__vptr');
    if (!p) return;
    p.style.transition = '';
    p.style.transform = `translate(${x}px, ${y}px)`;
  };
  window.__vRing = (x, y) => {
    const r = document.createElement('div');
    r.className = '__vring';
    r.style.left = `${x}px`;
    r.style.top = `${y}px`;
    document.documentElement.appendChild(r);
    r.animate([{ transform: 'scale(0.5)', opacity: 1 }, { transform: 'scale(1.6)', opacity: 0 }], { duration: 650 });
    setTimeout(() => r.remove(), 650);
  };
  // Look-alike of the browser's confirm box: a screencast can't capture the real one.
  window.__vConfirm = (msg, host, okOnly) => {
    const d = document.createElement('div');
    d.id = '__vconfirm';
    d.innerHTML = `<div><div class="t">${host} says</div><div>${msg}</div><div class="b">${okOnly ? '' : '<button>Cancel</button>'}<button class="ok">OK</button></div></div>`;
    document.documentElement.appendChild(d);
  };
  // Look-alike of the computer's "Open" file window (a screencast can't capture the real one).
  // files: [{ name, date, size }]
  window.__vPicker = (files) => {
    const d = document.createElement('div');
    d.id = '__vpick';
    const rows = files.map((f, i) => `<div class="f" data-i="${i}"><span class="n">${f.name}</span><span>${f.date}</span><span>PDF Document</span><span>${f.size}</span></div>`).join('');
    d.innerHTML = `<div class="win"><div class="tb">Open<span class="x">–▢✕</span></div>
      <div class="addr"><div class="path">This PC  ›  Downloads</div><div class="search">Search Downloads</div></div>
      <div class="body"><div class="nav"><div>Home</div><div>Desktop</div><div class="on">Downloads</div><div>Documents</div><div>Pictures</div><div>This PC</div></div>
      <div class="list"><div class="hd"><span>Name</span><span>Date modified</span><span>Type</span><span>Size</span></div>${rows}</div></div>
      <div class="ft"><span>File name:</span><div class="name"></div><div class="type">PDF files (*.pdf)</div><button class="open">Open</button><button>Cancel</button></div></div>`;
    document.documentElement.appendChild(d);
  };
  window.__vPickerSelect = (i) => {
    document.querySelectorAll('#__vpick .f').forEach((r) => r.classList.toggle('sel', r.dataset.i === String(i)));
    const r = document.querySelector(`#__vpick .f[data-i="${i}"] .n`);
    document.querySelector('#__vpick .name').textContent = r ? r.textContent : '';
  };
  // ── Look-alike browser (the screencast shows only the page, not the browser around it) ──
  // A toolbar with the address, shown while sessionStorage __vbar is 'desktop' or 'phone'. The page is pushed
  // down under it (body transform, so the page's own fixed bars move with it).
  const BAR_H = { desktop: 74, phone: 56 };
  const LOCK = '<svg viewBox="0 0 16 16" width="13" height="13"><path fill="#5f6368" d="M8 1a3 3 0 0 0-3 3v2H4a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1h-1V4a3 3 0 0 0-3-3zm-2 5V4a2 2 0 1 1 4 0v2H6z"/></svg>';
  const shownUrl = (mode) => {
    const host = location.host.replace(/^beta\./, '');
    const p = location.pathname === '/' ? '' : location.pathname;
    return mode === 'phone' ? host : host + p;
  };
  function barShow(mode) {
    if (!mode || !BAR_H[mode] || !document.documentElement) return;
    let css = document.getElementById('__vbarcss');
    if (!css) { css = document.createElement('style'); css.id = '__vbarcss'; document.documentElement.appendChild(css); }
    const H = BAR_H[mode];
    css.textContent = `
      body { transform: translateY(${H}px); min-height: calc(100vh - ${H}px); }
      #__vbar { position: fixed; left: 0; right: 0; top: 0; z-index: 2147483640; font: 14px system-ui, "Segoe UI", Roboto, sans-serif; color: #202124; }
      #__vbar .omni { flex: 1; display: flex; align-items: center; gap: 8px; background: #f1f3f4; color: #202124; white-space: nowrap; overflow: hidden; }
      #__vbar .omni .ph { color: #80868b; }
      #__vbar .omni .caret { display: inline-block; width: 1.5px; height: 1.1em; background: #1a73e8; margin-left: -6px; animation: __vblink 1s steps(1) infinite; }
      @keyframes __vblink { 50% { opacity: 0; } }
      #__vbar.d .tabs { height: 34px; background: #dee1e6; display: flex; align-items: flex-end; padding-left: 8px; }
      #__vbar.d .tab { height: 28px; width: 230px; background: #fff; border-radius: 8px 8px 0 0; display: flex; align-items: center; gap: 8px; padding: 0 12px; font-size: 12px; }
      #__vbar.d .tab img { width: 16px; height: 16px; border-radius: 3px; }
      #__vbar.d .tool { height: 40px; background: #fff; display: flex; align-items: center; gap: 16px; padding: 0 14px; border-bottom: 1px solid #dadce0; color: #5f6368; font-size: 17px; }
      #__vbar.d .omni { height: 30px; border-radius: 15px; padding: 0 14px; font-size: 14px; }
      #__vbar.p { height: 56px; background: #fff; display: flex; align-items: center; gap: 12px; padding: 0 12px; border-bottom: 1px solid #e0e0e0; color: #444; font-size: 20px; }
      #__vbar.p .omni { height: 40px; border-radius: 20px; padding: 0 14px; font-size: 15px; }
      #__vbar.p .n { width: 20px; height: 20px; border: 2px solid #444; border-radius: 4px; font: 700 11px/16px system-ui; text-align: center; }
      #__vnewtab { position: fixed; left: 0; right: 0; bottom: 0; top: ${H}px; background: #fff; z-index: 2147483639; }`;
    let bar = document.getElementById('__vbar');
    if (!bar) { bar = document.createElement('div'); bar.id = '__vbar'; document.documentElement.appendChild(bar); }
    const title = (document.title || 'New tab').replace(/^PetroMath:?\s*/, 'PetroMath ').trim() || 'PetroMath';
    const omni = `<div class="omni">${LOCK}<span class="u">${shownUrl(mode)}</span></div>`;
    bar.className = mode === 'phone' ? 'p' : 'd';
    bar.innerHTML = mode === 'phone'
      ? `<span>⌂</span>${omni}<span class="n">1</span><span>⋮</span>`
      : `<div class="tabs"><div class="tab"><img src="/images/app-icons/icon-192.png" alt="">${title}</div></div>
         <div class="tool"><span>←</span><span>→</span><span>↻</span>${omni}<span>⋮</span></div>`;
  }
  window.__vBarShow = (mode) => { store.set('__vbar', mode); barShow(mode); };
  window.__vBarHide = () => {
    store.set('__vbar', '');
    ['__vbar', '__vbarcss', '__vnewtab'].forEach((id) => { const e = document.getElementById(id); if (e) e.remove(); });
  };
  // A blank new tab with an empty address box; __vOmni types into it; __vGo reveals the page underneath.
  window.__vNewTab = () => {
    const d = document.createElement('div');
    d.id = '__vnewtab';
    document.documentElement.appendChild(d);
    const tab = document.querySelector('#__vbar .tab');
    if (tab) tab.innerHTML = 'New tab';
    window.__vOmni('');
  };
  window.__vOmni = (text) => {
    const u = document.querySelector('#__vbar .u');
    if (!u) return;
    u.innerHTML = text ? `${text}<span class="caret"></span>` : '<span class="caret"></span><span class="ph">Search or type web address</span>';
    const lock = document.querySelector('#__vbar .omni svg');
    if (lock) lock.style.display = 'none';
  };
  window.__vGo = () => {
    const n = document.getElementById('__vnewtab');
    if (n) n.remove();
    barShow(store.get('__vbar'));
  };
  // Android Chrome's "Install app" dialog.
  window.__vInstallDialog = () => {
    const d = document.createElement('div');
    d.id = '__vinst';
    d.style.cssText = 'position:fixed;inset:0;z-index:2147483645;background:rgba(0,0,0,.45);display:flex;align-items:flex-end;justify-content:center;font-family:system-ui,Roboto,sans-serif';
    d.innerHTML = `<div style="width:calc(100% - 32px);margin-bottom:24px;background:#fff;border-radius:28px;padding:24px 24px 18px;color:#1f1f1f">
      <div style="font-size:22px;margin-bottom:18px">Install app</div>
      <div style="display:flex;align-items:center;gap:14px"><img src="/images/app-icons/icon-192.png" style="width:48px;height:48px;border-radius:12px">
      <div><div style="font-size:16px;font-weight:600">PetroMath</div><div style="font-size:13px;color:#5f6368">petromath.co.in</div></div></div>
      <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:22px">
      <button class="no" style="border:0;background:none;color:#0b57d0;font:600 15px system-ui;padding:10px 14px">Cancel</button>
      <button class="ok" style="border:0;background:#0b57d0;color:#fff;border-radius:20px;font:600 15px system-ui;padding:10px 22px">Install</button></div></div>`;
    document.documentElement.appendChild(d);
  };
  // The phone's home screen with the new PetroMath icon, and the app's launch splash.
  window.__vHomeScreen = () => {
    const apps = [['Phone', 'bi-telephone-fill', '#1e8e3e'], ['Messages', 'bi-chat-dots-fill', '#1a73e8'], ['Camera', 'bi-camera-fill', '#5f6368'],
      ['Gallery', 'bi-images', '#e8710a'], ['Calendar', 'bi-calendar3', '#d93025'], ['Clock', 'bi-alarm-fill', '#3c4043'],
      ['Settings', 'bi-gear-fill', '#607d8b'], ['Browser', 'bi-globe2', '#1967d2']];
    const icon = ([n, i, c]) => `<div style="display:flex;flex-direction:column;align-items:center;gap:6px"><div style="width:58px;height:58px;border-radius:50%;background:${c};display:flex;align-items:center;justify-content:center;color:#fff;font-size:26px"><i class="bi ${i}"></i></div><span>${n}</span></div>`;
    const d = document.createElement('div');
    d.id = '__vhome';
    d.style.cssText = 'position:fixed;inset:0;z-index:2147483642;background:linear-gradient(165deg,#0f2a5c 0%,#145a6b 55%,#1d6b52 100%);color:#fff;font-family:system-ui,Roboto,sans-serif;display:flex;flex-direction:column';
    const now = new Date();
    const time = now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false });
    const day = now.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
    d.innerHTML = `<div style="display:flex;justify-content:space-between;padding:10px 18px;font-size:14px"><span>${time}</span><span>▲ ◢ ▮</span></div>
      <div style="padding:34px 26px 0;font-size:24px">${day}</div>
      <div style="flex:1"></div>
      <div style="display:grid;grid-template-columns:repeat(4,1fr);row-gap:22px;padding:0 14px;font-size:12px">
        ${apps.map(icon).join('')}
        <div class="pm" style="display:flex;flex-direction:column;align-items:center;gap:6px;animation:__vpop .5s ease-out"><img src="/images/app-icons/icon-192.png" style="width:58px;height:58px;border-radius:50%"><span>PetroMath</span></div>
      </div>
      <div style="margin:26px 18px 26px;height:48px;border-radius:24px;background:rgba(255,255,255,.85)"></div>
      <style>@keyframes __vpop { from { transform: scale(.2); opacity: 0 } to { transform: scale(1); opacity: 1 } }</style>`;
    document.documentElement.appendChild(d);
  };
  window.__vSplash = () => {
    const d = document.createElement('div');
    d.style.cssText = 'position:fixed;inset:0;z-index:2147483646;background:#212529;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;color:#fff;font:700 22px system-ui,Roboto,sans-serif';
    d.innerHTML = '<img src="/images/app-icons/icon-192.png" style="width:110px;height:110px;border-radius:26px">PetroMath';
    document.documentElement.appendChild(d);
  };
  window.__vBarRefresh = () => barShow(store.get('__vbar'));
  barShow(store.get('__vbar'));

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready); else ready();
}

function makeHelpers(page, t0) {
  const marks = { start: 0, cuts: [], voice: [], voiceEnd: 0, said: [] };
  const now = () => (Date.now() - t0) / 1000;
  const pause = (ms) => page.waitForTimeout(ms);
  const loc = (l) => (typeof l === 'string' ? page.locator(l).first() : l);
  let zoomed = 0; // current pinch zoom (0 = not zoomed)
  let cdpSession = null;
  const cdp = async () => (cdpSession ||= await page.context().newCDPSession(page));
  const h = {
    marks,
    pause,
    async go(url) { await page.goto(BASE + url, { waitUntil: 'networkidle' }); },
    async begin() { marks.start = now(); },
    async say(text, ms = 1800) {
      if (LANG && text) {
        // Voiceover: the screen keeps moving while she talks, as a person would demo it. Only the next line waits
        // for this one to finish (a short breath between lines), and the step pauses for part of the line.
        const clip = speak(text);
        const wait = marks.voiceEnd - now();
        if (wait > 0) await pause(Math.round(wait * 1000));
        await page.evaluate((t) => window.__vSay(t), clip.said);
        marks.voice.push({ t: now(), file: clip.file });
        marks.voiceEnd = now() + clip.dur + 0.35;
        await pause(Math.round(Math.max(Math.min(ms, clip.dur * 1000), clip.dur * 600)));
        return;
      }
      if (text) marks.said.push(text);
      await page.evaluate((t) => window.__vSay(t), text);
      if (ms) await pause(ms);
    },
    async show(l, ms = 500) {
      const el = loc(l);
      await el.evaluate((e) => e.scrollIntoView({ behavior: 'smooth', block: 'center' }));
      await pause(ms);
      return el;
    },
    // Glide the pointer to the element's centre.
    async point(l, ms = 650) {
      const el = await h.show(l, 350);
      const b = await el.boundingBox();
      const x = b.x + Math.min(b.width / 2, 60);
      const y = b.y + b.height / 2;
      await page.evaluate(([px, py]) => window.__vMove(px, py), [x, y]);
      await pause(ms);
      return { el, x, y };
    },
    // Zoom in on an element the way a touchpad pinch does: Chrome redraws the page bigger, so text stays sharp
    // (the screencast is only 1280x720, so cropping the video afterwards would look soft). The pinch keeps the
    // element where it is on screen and grows the page around it. at: 'left' anchors near the element's left
    // edge (a long field being typed into). The caption is hidden while zoomed. Don't click while zoomed:
    // h.tap zooms out first; h.type types without clicking.
    async zoom(l, opts = {}) {
      if (zoomed) await h.unzoom(0);
      const el = await h.show(l, 300);
      const b = await el.boundingBox();
      const vp = page.viewportSize(); // 1280x720, or the phone screen
      const z = opts.z || Math.max(1.4, Math.min(2, (vp.width * 0.8) / b.width, (vp.height * 0.6) / b.height));
      // A pinch keeps its point still and grows the page around it. To land the element's centre c at the
      // screen centre: p + (c - p) * z = size / 2  =>  p = (c * z - size / 2) / (z - 1), kept on screen.
      const toCentre = (c, size) => Math.min(size - 2, Math.max(2, (c * z - size / 2) / (z - 1)));
      const x = Math.round(opts.at === 'left' ? b.x + 40 : toCentre(b.x + b.width / 2, vp.width));
      const y = Math.round(toCentre(b.y + b.height / 2, vp.height));
      await page.evaluate(() => window.__vCapHide(true));
      await (await cdp()).send('Input.synthesizePinchGesture', { x, y, scaleFactor: z, relativeSpeed: 300 });
      zoomed = z;
      await pause(opts.ms ?? 500);
    },
    async unzoom(ms = 500) {
      if (!zoomed) return;
      // The pinch point is in the zoomed (visual) viewport's own coordinates: use its centre.
      const vv = await page.evaluate(() => ({ w: visualViewport.width, h: visualViewport.height, s: visualViewport.scale }));
      await (await cdp()).send('Input.synthesizePinchGesture', {
        x: Math.round(vv.w / 2), y: Math.round(vv.h / 2), scaleFactor: 1 / vv.s, relativeSpeed: 300,
      });
      zoomed = 0;
      await page.evaluate(() => window.__vCapHide(false));
      await pause(ms);
    },
    // Point at an element, zoom in on it for `ms`, then zoom back out (the caption shows before and after).
    async spot(l, ms = 2600, opts = {}) {
      await h.point(l, 300);
      await h.zoom(l, { ...opts, ms });
      await h.unzoom();
    },
    async tap(l, ms = 700, opts = {}) {
      if (zoomed && !opts.noClick) await h.unzoom(200);
      const { el, x, y } = await h.point(l);
      await page.evaluate(([px, py]) => window.__vRing(px, py), [x, y]);
      await pause(250);
      if (!opts.noClick) await el.click();
      await pause(ms);
    },
    async type(l, text, delay = 70) {
      const { el } = await h.point(l, 450);
      if (!zoomed) await el.click(); // a click while pinch-zoomed can land elsewhere; fill/press focus it anyway
      await el.fill(''); // clear first: Ctrl+A then typing can drop the first digit in a number box
      await el.pressSequentially(String(text), { delay });
      await pause(350);
    },
    async pick(l, label, ms = 700) {
      const { el, x, y } = await h.point(l, 450);
      await page.evaluate(([px, py]) => window.__vRing(px, py), [x, y]);
      await pause(250);
      await el.selectOption({ label });
      await pause(ms);
    },
    async scrollBy(px, ms = 1200) {
      await page.evaluate((y) => window.scrollBy({ top: y, behavior: 'smooth' }), px);
      await pause(ms);
    },
    async top(ms = 600) {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
      await pause(ms);
    },
    // Show the look-alike browser dialog and click its OK (a screencast can't capture the real one).
    async dialog(message, caption, okOnly = false) {
      await page.evaluate(([m, o]) => window.__vConfirm(m, location.host.replace(/^beta\./, ''), o), [message, okOnly]);
      if (caption) await h.say(caption, 1600); else await h.pause(1200);
      await h.tap('#__vconfirm button.ok', 300, { noClick: true });
      await page.evaluate(() => document.getElementById('__vconfirm').remove());
    },
    // Click something that opens the computer's file window, show the look-alike, pick the file, click Open.
    async choosePdf(trigger, file, caption) {
      const name = path.basename(file);
      const kb = `${Math.max(1, Math.round(fs.statSync(file).size / 1024))} KB`;
      const day = new Date(Date.now() + 5.5 * 3600e3);
      const stamp = (n) => { const x = new Date(day - n * 864e5); return `${String(x.getUTCDate()).padStart(2, '0')}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${x.getUTCFullYear()} 10:2${n}`; };
      const files = [
        { name: 'Bank_Statement_Oct.pdf', date: stamp(6), size: '84 KB' },
        { name, date: stamp(0), size: kb },
        { name: 'EB_Bill_Oct.pdf', date: stamp(9), size: '61 KB' },
        { name: 'GST_Return_Sep.pdf', date: stamp(12), size: '132 KB' },
      ];
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), h.tap(trigger, 0)]);
      await page.evaluate((f) => window.__vPicker(f), files);
      await h.say(caption, 900);
      const row = page.locator('#__vpick .f[data-i="1"]');
      await h.tap(row, 300, { noClick: true });
      await page.evaluate(() => window.__vPickerSelect(1));
      await h.pause(900);
      await h.tap('#__vpick button.open', 300, { noClick: true });
      await page.evaluate(() => document.getElementById('__vpick').remove());
      await chooser.setFiles(file);
    },
    // Show a document page (an image) as if opened, pan down it, then close it.
    async showDoc(png, title, captions) {
      const src = `data:image/png;base64,${fs.readFileSync(png).toString('base64')}`;
      await page.evaluate(([s, t]) => {
        const d = document.createElement('div');
        d.id = '__vdoc';
        d.innerHTML = `<div class="bar">${t}</div><div class="page"><img src="${s}"></div>`;
        document.documentElement.appendChild(d);
      }, [src, title]);
      await h.say(captions[0], 2600);
      await page.evaluate(() => {
        const img = document.querySelector('#__vdoc img');
        img.style.transform = `translateY(-${Math.max(0, img.offsetHeight - img.parentElement.clientHeight)}px)`;
      });
      await h.say(captions[1], 5400);
      await page.evaluate(() => document.getElementById('__vdoc').remove());
    },
    // Wait for slow server work, and cut most of the wait out of the video (keeps `keep` s either side).
    async skip(work, keep = 1.2) {
      const a = now();
      const r = await work;
      const b = now();
      // Never cut while a voice line is still playing: its audio would run over the next one.
      const from = Math.max(a + keep, marks.voiceEnd);
      if (b - keep / 2 - from > keep) marks.cuts.push([from, b - keep / 2]);
      return r;
    },
    // Show the look-alike browser toolbar on a blank new tab (the real page is already loaded underneath).
    async newTab(mode) {
      await page.evaluate((m) => { window.__vBarShow(m); window.__vNewTab(); }, mode);
    },
    // Type an address into the look-alike toolbar, then "press Enter" to reveal the page.
    async typeUrl(text) {
      const omni = page.locator('#__vbar .omni');
      await h.point(omni, 500);
      for (let i = 1; i <= text.length; i++) {
        await page.evaluate((t) => window.__vOmni(t), text.slice(0, i));
        await pause(85);
      }
      await pause(700);
      await page.evaluate(() => window.__vGo());
      await pause(900);
    },
    // Click a Next / tab button and wait for the draft to save.
    async next(paneSel, ms = 900) {
      await h.say('', 0); // the next tab brings its own caption
      await h.tap(page.locator(`${paneSel} button.btn-primary`, { hasText: 'Next' }), 0);
      await page.waitForLoadState('networkidle');
      await pause(ms);
    },
  };
  return h;
}

// Beta DB (through pm-tunnel), for figures the video needs to look right, e.g. how much cash to count.
async function betaDb() {
  if (Number(process.env.BETA_DB_PORT) === 33307) throw new Error('BETA_DB_PORT points at the prod tunnel.');
  return mysql.createConnection({
    host: process.env.BETA_DB_HOST, port: Number(process.env.BETA_DB_PORT), user: process.env.BETA_DB_USER,
    password: process.env.BETA_DB_PASSWORD, database: process.env.BETA_DB_NAME,
  });
}

// A believable cash bundle for an amount: mostly 500s, some 200s/100s/50s, the rest in small notes and coins.
function cashInNotes(amount) {
  const notes = { 500: 0, 200: 0, 100: 0, 50: 0, 20: 0, 10: 0, 5: 0, 2: 0, 1: 0 };
  let left = amount;
  for (const [n, share] of [[500, 0.72], [200, 0.12], [100, 0.09], [50, 0.04]]) {
    notes[n] = Math.floor((amount * share) / n);
    left -= notes[n] * n;
  }
  for (const n of [500, 200, 100, 50, 20, 10, 5, 2, 1]) { const c = Math.floor(left / n); notes[n] += c; left -= c * n; }
  return notes;
}

// DEMO bank_id by bank name (ids differ between databases).
// A real purchase invoice PDF the station already has in PetroMath (the owner chose real invoices for these
// videos). Copied from the beta DB into out/real/ at record time and never committed. kind: 'fuel' | 'lube'.
async function realInvoicePdf(kind) {
  const loc = process.env.REAL_SOURCE_LOC;
  const number = kind === 'fuel' ? process.env.REAL_FUEL_INVOICE : process.env.REAL_LUBE_INVOICE;
  const sql = kind === 'fuel'
    ? `SELECT d.file_name, d.file_data FROM t_document_store d JOIN t_tank_invoice t ON t.id = d.entity_id
        WHERE d.entity_type = 'TANK_INVOICE' AND d.location_code = ? AND t.invoice_number = ? ORDER BY d.doc_id DESC LIMIT 1`
    : `SELECT d.file_name, d.file_data FROM t_document_store d JOIN t_lubes_inv_hdr h ON h.lubes_hdr_id = d.entity_id
        WHERE d.entity_type = 'LUBE_INVOICE' AND d.location_code = ? AND h.location_code = ? AND h.invoice_number = ? ORDER BY d.doc_id DESC LIMIT 1`;
  const db = await betaDb();
  try {
    const [[row]] = await db.query(sql, kind === 'fuel' ? [loc, number] : [loc, loc, number]);
    if (!row) throw new Error(`No ${kind} invoice ${number} with a PDF at ${loc} on the beta DB`);
    const dir = path.join(OUT, 'real');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, row.file_name.replace(/[^\w.-]+/g, '_'));
    fs.writeFileSync(file, row.file_data);
    return { file, number };
  } finally { await db.end(); }
}

// Areas blurred on the real SERVO distributor invoice (fractions of page 1): supplier phone/GSTIN line,
// Bill To + Place of Supply (buyer address, customer ID, GSTIN, phone), order/salesman/vehicle details,
// bank details, IRN/Ack numbers, QR code.
const LUBE_INVOICE_BLUR = [[0.1978, 0.0653, 0.5934, 0.0186], [0.0242, 0.1166, 0.4868, 0.1678], [0.511, 0.1305, 0.1978, 0.0746],
  [0.2143, 0.5361, 0.2912, 0.0715], [0.0242, 0.6247, 0.5165, 0.0404], [0.756, 0.6076, 0.2154, 0.1461]];

// Page 1 of a PDF as a PNG with the given areas blurred (x, y, w, h as fractions of the page).
function blurredPage(pdf, areas, out) {
  const raw = out.replace(/\.png$/, '-raw');
  execFileSync(process.env.PDFTOPPM_PATH || 'pdftoppm', ['-png', '-r', '110', '-f', '1', '-l', '1', '-singlefile', pdf, raw]);
  const ihdr = fs.readFileSync(`${raw}.png`); // PNG width/height live at bytes 16-23
  const W = ihdr.readUInt32BE(16);
  const H = ihdr.readUInt32BE(20);
  const px = ([x, y, w, h]) => [x * W, y * H, w * W, h * H].map((v) => Math.round(v / 2) * 2);
  // Mosaic (shrink 10x, enlarge in blocks) then a light blur: unreadable at any size.
  const parts = areas.map((a, i) => {
    const [x, y, w, h] = px(a);
    return `[0:v]crop=${w}:${h}:${x}:${y},scale=${Math.max(2, Math.round(w / 10))}:${Math.max(2, Math.round(h / 10))},scale=${w}:${h}:flags=neighbor,boxblur=2:1[b${i}]`;
  });
  let chain = '[0:v]';
  const lays = areas.map((a, i) => { const [x, y] = px(a); const outL = i === areas.length - 1 ? '' : `[o${i}]`; const s = `${chain}[b${i}]overlay=${x}:${y}${outL}`; chain = `[o${i}]`; return s; });
  execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-i', `${raw}.png`, '-filter_complex', [...parts, ...lays].join(';'), out]);
  return out;
}

async function bankId(name) {
  const db = await betaDb();
  try {
    const [[row]] = await db.query("SELECT bank_id FROM m_bank WHERE location_code = 'DEMO' AND bank_name = ?", [name]);
    return row.bank_id;
  } finally { await db.end(); }
}

// Today in IST as yyyy-mm-dd (the shift date the page defaults to).
const todayIST = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

// Upload Transactions walkthrough, shared by the bank and SAP videos.
// v: { bankLabel, file, intro[], ledgers[] (one per statement line, in order), listUrl, listCaption }
async function uploadWalkthrough(h, page, v) {
  await h.go('/home');
  await h.begin();
  for (const line of v.intro) await h.say(line, 2400);
  await h.say('Open Daily Operations, then Upload Transactions.', 700);
  await h.tap('.sidebar a[href="/transaction-upload"]', 0);
  await page.waitForURL(/\/transaction-upload/);
  await page.waitForLoadState('networkidle');
  await h.pause(500);

  // Step 1
  await h.say('Step 1: choose the account this statement belongs to.', 500);
  await h.pick('#bank_id', v.bankLabel, 900);
  await h.say('Then choose the statement file (Excel or PDF).', 500);
  await h.tap('#transactionFile', 300, { noClick: true });
  await page.setInputFiles('#transactionFile', v.file);
  await h.pause(1400);
  await h.say('Click Next: Preview Transactions.', 500);
  await h.tap('#btnUpload', 0);
  await page.locator('#step2-summary').waitFor({ state: 'visible', timeout: 60000 });
  await page.waitForLoadState('networkidle');
  await h.pause(600);

  // Step 2
  await h.top(300);
  // Zooms (h.spot) hide the caption, so each caption is left on screen long enough to read first.
  await h.say('Step 2: PetroMath reads every line of the statement.', 2000);
  await h.spot('#step2-summary', 2200);
  await h.say('Lines already uploaded before are marked as duplicates and skipped.', 2400);
  await h.say('Choose a ledger for each line: who paid, or what the money was for.', 600);
  for (let i = 0; i < v.ledgers.length; i++) {
    const sel = page.locator(`.ledger-select[data-index="${i}"]`);
    await page.waitForFunction((n) => document.querySelector(`.ledger-select[data-index="${n}"]`)?.options.length > 1, i);
    if (i === 2) await h.say('The ledger list shows only what is allowed for this account.', 300);
    if (i === 4) await h.say(v.midCaption, 300);
    await h.pick(sel, v.ledgers[i], i < 3 ? 700 : 350);
  }
  await h.say('Next time, PetroMath suggests the ledger from what you chose before.', 2600);
  await h.say('When every line has a ledger, click Next.', 500);
  await h.tap('#btnProceedToStep3', 900);

  // Step 3
  await h.top(300);
  await h.say('Step 3: check the count and the account, then Save All Transactions.', 2400);
  await h.spot('#step3-summary', 2200);
  const save = page.locator('#btnFinalSave');
  await h.tap(save, 300, { noClick: true });
  await page.evaluate(() => {
    window.confirm = () => true;
    window.alert = (m) => { try { sessionStorage.setItem('__valert', m); } catch (e) { /* ignore */ } };
  });
  await h.dialog(`Save ${v.ledgers.length} transactions?`, 'Confirm with OK.');
  await Promise.all([page.waitForEvent('load', { timeout: 60000 }), save.click()]);
  await page.waitForLoadState('networkidle');
  const saved = await page.evaluate(() => sessionStorage.getItem('__valert'));
  if (!/^Success/.test(saved || '')) throw new Error(`Save did not succeed: ${saved}`);
  await h.dialog(saved, 'Saved.', true);

  // Where the lines are now
  await h.say(v.listCaption, 600);
  await h.go(v.listUrl);
  await h.pause(800);
  await h.point(page.locator('table tbody tr').first(), 2600);
  await h.say('From here they are used for reconciliation and the accounts.', 2600);
}

// The day the Day Close video continues and closes at MUE (must be MUE's latest day close; not the 15th or a month
// end, so the report shows the Top 3 credit customers) and the bank deposit line the video types back in.
const DAY_CLOSE = { day: '2026-11-09', bankType: 'To Bank CC246', bankAmount: 423880 };

// The month the accounting video books and reports on.
const ACCT_MONTH = { y: 2026, m: 1, label: 'January 2026' };
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Period → Month / Year, then the month and year (prefix: ge, ev, ca, gl as on the GL screens).
async function pickMonth(h, prefix, ms) {
  await h.pick(`#${prefix}Period`, 'Month / Year', 400);
  await h.pick(`#${prefix}Month`, MONTH_SHORT[ACCT_MONTH.m - 1], 400);
  await h.pick(`#${prefix}Year`, String(ACCT_MONTH.y), ms);
}

const weekAgoIST = () => new Date(Date.now() + 5.5 * 3600e3 - 7 * 864e5).toISOString().slice(0, 10);

// The made-up bunk whose onboarding link the getting-started video fills in (beta DB, reset before each recording).
const ONBOARD_VIDEO = { token: '6f1c2b7e-3d4a-4e5f-9a8b-7c6d5e4f3a21', name: 'SRI MURUGAN FUELS (DEMO)' };

const VIDEOS = {
  'bank-upload': {
    title: 'Upload a bank statement',
    async run(h, page) {
      await uploadWalkthrough(h, page, {
        bankLabel: 'IOB - IOB CA 1234',
        file: makeSamples().iob,
        intro: ['Upload your bank statement to bring every bank credit and debit into PetroMath.',
          'First download the statement from your internet banking as an Excel file.'],
        ledgers: ['CARD SWIPE', 'PAYTM', 'CASH', 'SRI LAKSHMI TRANSPORTS', 'IOCL-SOA (SAP-001234)',
          'KAVERI ROADWAYS', 'ELECTRICITY EXPENSES', 'BANK CHARGES'],
        midCaption: 'A payment to IOCL goes to your SAP account.',
        listCaption: 'The lines are now in Bank Transactions.',
        listUrl: `/bank-statement?tbankfromDate=${weekAgoIST()}&tbanktoDate=${todayIST()}&bank_id=${await bankId('IOB')}`,
      });
    },
  },

  'sap-upload': {
    title: 'Upload the oil company (SAP) statement',
    async run(h, page) {
      await uploadWalkthrough(h, page, {
        bankLabel: 'IOCL-SOA - SAP-001234',
        file: makeSamples().sap,
        intro: ['The oil company statement (SAP) is uploaded the same way as a bank statement.',
          'Download your account statement from the oil company portal as an Excel file.'],
        ledgers: ['PURCHASE INVOICE', 'IOB (IOB CA 1234)', 'FLEET CARD', 'IOCL LICENSE FEE RECOVERY', 'PURCHASE INVOICE'],
        midCaption: 'Product invoices go to Purchase Invoice.',
        listCaption: 'The lines are now in SAP Transactions.',
        listUrl: `/oil-company-statement?fromDate=${weekAgoIST()}&toDate=${todayIST()}&bank_id=${await bankId('IOCL-SOA')}`,
      });
    },
  },

  'customer-statement': {
    title: "Run a customer's credit statement",
    async run(h, page) {
      await h.go('/home');
      await h.begin();
      await h.say("The Customer Detailed Report is a credit customer's statement: every bill and payment.", 2800);
      await h.say('Open Reports, then Customer Detailed Report.', 600);
      await h.tap(page.locator('.sidebar .menu-section-title', { hasText: /reports/i }).first(), 700);
      await h.tap('.sidebar a[href="/reports"]', 0);
      await page.waitForURL(/\/reports$/);
      await page.waitForLoadState('networkidle');
      await h.pause(600);

      await h.say('Choose the period. Here, last month.', 400);
      await h.pick('#dateRange', 'Last Month', 600);
      await h.say('You can also pick This Month, a month and year, a financial year, or your own dates.', 2600);
      await h.say('Then choose the customer.', 400);
      await h.pick('#company_id', 'SRI LAKSHMI TRANSPORTS', 600);
      await h.say('Click Go.', 400);
      await h.tap('#goButton', 0);
      await page.waitForLoadState('networkidle');
      await h.pause(700);

      await h.say('The Period Summary: opening balance, bills, payments and closing balance.', 2600);
      await h.spot('.period-summary', 2800);
      await h.say('Below it, every bill: date, bill number, product, vehicle, quantity and amount.', 600);
      await h.point(page.locator('table.credit-stmt-table tbody tr').nth(2), 2600);
      await h.say('Payments appear as credits, and the balance runs line by line.', 600);
      await h.point(page.locator('table.credit-stmt-table tbody tr.stmt-credit').first(), 3000);
      await h.scrollBy(900, 1600);
      await h.say('The statement ends with the totals and the closing balance.', 2200);
      await h.spot('table.credit-stmt-table tr.stmt-balance-row >> nth=-1', 2600);

      await h.top(700);
      await h.say('To send it to the customer, click the green Download PDF button.', 600);
      const btn = page.locator('button[title="Download PDF"]');
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), h.tap(btn, 300)]);
      const dir = path.join(OUT, 'customer-statement-pdf');
      fs.mkdirSync(dir, { recursive: true });
      const pdf = path.join(dir, 'statement.pdf');
      await dl.saveAs(pdf);
      execFileSync(process.env.PDFTOPPM_PATH || 'pdftoppm', ['-png', '-r', '110', '-f', '1', '-l', '1', '-singlefile', pdf, path.join(dir, 'page1')]);
      await h.showDoc(path.join(dir, 'page1.png'), dl.suggestedFilename(), [
        'The PDF has your bunk name and address at the top.',
        'Share it on WhatsApp or print it. The blue Print button opens it ready to print.']);
      await h.say('PetroMath: every customer, every bill, accounted for.', 2400);
    },
  },

  'add-customer': {
    title: 'Add a credit customer, with opening balance and login',
    user: 'admin', // only Admins can add customers
    async run(h, page) {
      const NAME = 'MURUGAN TRAVELS';
      await h.go('/home');
      await h.begin();
      await h.say('Adding a credit customer: their details, what they owed from your old books, and a login.', 3000);
      await h.say('Customers are added by the owner (Admin). Open Setup, then Customers.', 600);
      await h.tap(page.locator('.sidebar .menu-section-title', { hasText: /^\s*setup\s*$/i }).first(), 700);
      await h.tap('.sidebar a[href="/credit-master"]', 0);
      await page.waitForURL(/\/credit-master/);
      await page.waitForLoadState('networkidle');
      await h.pause(600);

      await h.say('Every customer is listed with their opening balance and login.', 600);
      await h.point('#customers-master-table tbody tr >> nth=0', 2400);
      await h.say('Click Add Customer.', 400);
      await h.tap('#addCustomerBtn', 900);
      await page.locator('#addCustomerModal.show').waitFor();

      await h.say('Enter the company name, a short name for bills, and the phone number.', 400);
      await h.type('#addCustomerModal input[name=m_credit_name_0]', NAME);
      await h.type('#addCustomerModal input[name=m_credit_short_name_0]', 'MURUGAN TRAVELS', 50);
      await h.type('#addCustomerModal input[name=m_credit_phoneno_0]', '98400 66666');
      await h.say('The address, and the GST number if they need tax invoices.', 400);
      await h.type('#addCustomerModal textarea[name=m_credit_address_0]', 'BHAVANI ROAD, ERODE', 45);
      await h.say('Remittance Bank: the account they pay into.', 400);
      await h.pick('#addCustomerModal select[name=m_credit_remittance_bank_id_0]', 'IOB CA 1234', 400);
      await h.say('Their payments then appear under this customer when you upload that bank statement.', 2600);

      await h.say('Opening Balance: what they owed before their first bill in PetroMath.', 600);
      await h.point('#addCustomerModal input[name=ob_date]', 400);
      await h.say('"As on" is filled in: the day before you started on PetroMath.', 2400);
      await h.say('Enter the amount from your old ledger. Leave 0 for a brand-new customer.', 300);
      await h.type('#addCustomerModal input[name=ob_amount]', '18500');
      await h.pause(600);
      await h.say('Click Save Customer.', 400);
      await Promise.all([page.waitForNavigation(), h.tap(page.locator('#addCustomerModal button[type=submit]'), 0)]);
      await page.waitForLoadState('networkidle');
      await h.pause(600);
      await h.say('Saved.', 1400);

      await h.say('Search for the customer.', 300);
      await h.type('#searchInput', 'MURUGAN', 90);
      await h.pause(800);
      const row = page.locator('#customers-master-table tbody tr', { hasText: NAME }).first();
      await h.say('The opening balance is set, as on that date.', 1800);
      await h.spot(row.locator('td.ob-cell'), 2400, { z: 2 });
      await h.say('PetroMath also made a login, so the customer can see their own bills and statement.', 600);
      await h.point(row.locator('td', { has: page.locator('.show-login-btn') }), 2600);
      await h.say('To see the login details, click the key.', 400);
      await h.tap(row.locator('.show-login-btn'), 1200);
      await page.locator('#loginInfoModal.show').waitFor();
      await page.waitForLoadState('networkidle');
      await h.say('The username, and the password (hidden in this video).', 2000);
      await h.spot('#loginInfoUsername', 2200, { z: 2 });
      await h.say('Copy them and send them to the customer, for example on WhatsApp.', 2600);
      await h.say('Reset Password gives a new one if they forget it. You can also switch the login off here.', 400);
      await h.point('#resetPasswordBtn', 2600);
      await h.tap(page.locator('#loginInfoModal .modal-footer button.btn-secondary'), 900);
      await h.say("Add their vehicles with the truck button. They're ready for credit bills.", 600);
      await h.point(row.locator('a[title="Manage Vehicles"]'), 2600);
    },
  },

  'add-user': {
    title: 'Add staff logins: Admin, Manager and Cashier roles',
    user: 'admin', // Users is Admin+ only
    async run(h, page) {
      // demo-location.js deletes these two on reset (VIDEO_USERS).
      const MGR = 'SENTHIL KUMAR';
      const ATT = 'PANDIAN R';
      await h.go('/home');
      await h.begin();
      await h.say('Everyone who uses PetroMath gets their own login. What they can see depends on their role.', 3200);
      await h.say("Admin is the owner's role. PetroMath gives the owner this login.", 2800);
      await h.say('Manager: for the person who runs the bunk day to day.', 2400);
      await h.say('Cashier: for your cashiers and pump attendants.', 2400);
      await h.say('Each role has its own default menu and access.', 2400);
      await h.say('Want a role to see more, or less, at your bunk? Ask PetroMath, and we add or remove that access for the role.', 3600);

      await h.say('Open Setup, then Users.', 600);
      await h.tap(page.locator('.sidebar .menu-section-title', { hasText: /^\s*setup\s*$/i }).first(), 700);
      await h.tap('.sidebar a[href="/users"]', 0);
      await page.waitForURL(/\/users/);
      await page.waitForLoadState('networkidle');
      await h.pause(600);
      await h.say('Everyone at your bunk is listed, with their role.', 600);
      await h.point('#users-table tbody tr >> nth=0', 2400);

      // A Manager
      await h.say('Click Add User.', 400);
      await h.tap('button[data-target="#add-user-modal"]', 900);
      await page.locator('#add-user-modal.show').waitFor();
      await h.say('Type the full name, in capital letters.', 400);
      await h.type('#m_user_name_0', MGR);
      await h.say('The username is made for you, from the name and your bunk code.', 2200);
      await h.spot('#m_user_username_0', 2400, { z: 2 });
      await h.say('Every new login starts with the password shown here. Ask them to change it after they sign in.', 3000);
      await h.spot('#add-user-modal small.text-muted', 2600, { z: 2 });
      await h.say('Choose the role. Here, Manager.', 400);
      await h.pick('#m_user_role_0', 'Manager', 700);
      await h.say('Click Save.', 400);
      await Promise.all([page.waitForNavigation(), h.tap('#users-save', 0)]);
      await page.waitForLoadState('networkidle');
      await h.pause(600);
      await h.say('Saved.', 1400);
      await h.point(page.locator('#users-table tbody tr', { hasText: MGR }).first(), 2000);

      // An attendant: same way, Cashier role
      await h.say('An attendant is added the same way, with the Cashier role.', 400);
      await h.tap('button[data-target="#add-user-modal"]', 900);
      await page.locator('#add-user-modal.show').waitFor();
      await h.type('#m_user_name_0', ATT);
      await h.pick('#m_user_role_0', 'Cashier', 700);
      await Promise.all([page.waitForNavigation(), h.tap('#users-save', 0)]);
      await page.waitForLoadState('networkidle');
      await h.pause(500);
      const att = page.locator('#users-table tbody tr', { hasText: ATT }).first();
      await h.point(att, 600);
      await h.say("Cashiers and attendants show up in each shift's Attendance, so you can mark who worked.", 3200);

      // Someone leaves
      await h.say('When someone leaves, click Disable. They can no longer sign in, and their past entries stay.', 400);
      const disable = att.locator('button[title="Disable user"]');
      await h.point(disable, 2400);
      await h.dialog('Please confirm if you want to disable the user?', 'Confirm with OK.');
      await Promise.all([page.waitForNavigation(), disable.click()]);
      await page.waitForLoadState('networkidle');
      await h.pause(500);
      await h.say('Disabled users are kept under Disabled. Enable brings them back.', 400);
      await h.tap('a[href="/users?view=disabled"]', 0);
      await page.waitForURL(/view=disabled/);
      await page.waitForLoadState('networkidle');
      await h.point(page.locator('#disabled-users-table tbody tr', { hasText: ATT }).first(), 2600);
      await h.say('If someone forgets their password, reset it from Administration, then Password Reset.', 3200);
      await h.say('PetroMath: the right access for every person.', 2400);
    },
  },

  'fuel-invoice': {
    title: 'Upload a fuel (tanker) invoice PDF',
    async run(h, page) {
      const fuel = await realInvoicePdf('fuel');
      await h.go('/home');
      await h.begin();
      await h.say("When a tanker arrives, enter the oil company's invoice from its PDF. No typing.", 2800);
      await h.say('Open Transactions, then Purchase Invoice.', 600);
      await h.tap(page.locator('.sidebar .menu-section-title', { hasText: /transactions/i }).first(), 700);
      await h.tap('.sidebar a[href="/lubes-invoice-home"]', 0);
      await page.waitForURL(/lubes-invoice-home/);
      await page.waitForLoadState('networkidle');
      await h.pause(500);
      await h.say('Click New Purchase, then Fuel Invoice.', 500);
      await h.tap(page.getByRole('button', { name: 'New Purchase' }), 700);
      await h.tap(page.locator('.dropdown-menu a[href="/purchases/fuel-invoice/new"]'), 0);
      await page.waitForURL(/fuel-invoice\/new/);
      await page.waitForLoadState('networkidle');
      await h.pause(600);

      await h.say('Click Choose File and pick the invoice PDF you downloaded.', 400);
      await h.choosePdf('#fuelInvoicePdfUpload', fuel.file, 'Your Downloads folder: select the invoice PDF and click Open.');
      await h.say('PetroMath reads the invoice…', 0);
      await page.waitForFunction(() => /read successfully/i.test(document.getElementById('fuelParseStatus').textContent), null, { timeout: 60000 });
      await h.pause(800);

      await h.say('Everything is filled in from the PDF: invoice number, date, tanker number and total.', 600);
      await h.point('#fi_invoice_number', 1500);
      await h.point('#fi_truck_number', 1300);
      await h.spot('#fi_total_amount', 1800, { z: 2 });
      await h.say('And each product: quantity, rate, density and HSN code, with the VAT charges below.', 2800);
      await h.spot('#fi_lines_body tr >> nth=0', 2600);
      await h.say('The first time only, tell PetroMath which of your products each invoice product is.', 600);
      await h.pick(page.locator('#fi_lines_body .fi-product-id').nth(0), 'MS', 600);
      await h.pick(page.locator('#fi_lines_body .fi-product-id').nth(1), 'HSD', 600);
      await h.say('PetroMath remembers this, so next time it is picked for you.', 2400);
      await h.say('Check the figures against the paper invoice, then click Save Mapping.', 600);
      await Promise.all([page.waitForURL(/fuel-invoice\/\d+/, { timeout: 60000 }), h.tap(page.locator('button[onclick="fuelInvoiceSave()"]'), 0)]);
      await page.waitForLoadState('networkidle');
      await h.pause(700);
      await h.say('Saved. The PDF is kept with the invoice, so you can open it any time.', 2800);
      await h.say('Purchases, stock and accounts now include this tanker.', 2400);
    },
  },

  'lube-invoice': {
    title: 'Upload a lube purchase invoice PDF',
    async run(h, page) {
      const lube = await realInvoicePdf('lube');
      await h.go('/home');
      await h.begin();
      await h.say("Lube purchases are entered the same way: from the distributor's invoice PDF.", 2800);
      await h.say('Open Transactions, then Purchase Invoice.', 600);
      await h.tap(page.locator('.sidebar .menu-section-title', { hasText: /transactions/i }).first(), 700);
      await h.tap('.sidebar a[href="/lubes-invoice-home"]', 0);
      await page.waitForURL(/lubes-invoice-home/);
      await page.waitForLoadState('networkidle');
      await h.pause(500);
      await h.say('Click New Purchase, then Lube Invoice.', 500);
      await h.tap(page.getByRole('button', { name: 'New Purchase' }), 700);
      await h.tap(page.locator('.dropdown-menu a[href="/lubes-invoice/new"]'), 0);
      await page.waitForURL(/lubes-invoice\/new/);
      await page.waitForLoadState('networkidle');
      await h.pause(600);

      await page.evaluate(() => { window.confirm = () => true; }); // "replace the empty line?" on a new invoice
      await h.say('Click Fill from invoice PDF.', 400);
      await h.choosePdf('#pi-pdf-btn', lube.file, 'Select the invoice PDF and click Open.');
      await h.say('PetroMath reads the invoice…', 0);
      await page.waitForFunction(() => document.getElementById('invoice_number').value.length > 0, null, { timeout: 60000 });
      await page.waitForLoadState('networkidle');
      await h.pause(900);

      await h.say('The supplier, invoice number and date are filled in.', 600);
      await h.point('#supplier_id', 1400);
      await h.point('#invoice_number', 1400);
      await h.say('Every product line too: quantity, rate, discount and GST.', 2200);
      await h.spot(page.locator('.pi-src').first(), 2400);
      await h.say('Each line is linked to your product: Matched. Check any marked Suggested or Pick.', 2800);
      // The invoice it read, with the buyer's and supplier's private details blurred (owner's choice).
      const page1 = blurredPage(lube.file, LUBE_INVOICE_BLUR, path.join(OUT, 'real', 'lube-page1.png'));
      await h.showDoc(page1, 'The invoice PDF it read', [
        'Here is the invoice PDF. Private details are blurred in this video.',
        'Same products, quantities and amounts as the screen.']);
      await h.say('The figures from the PDF are locked, so they match the invoice exactly.', 2400);
      await h.scrollBy(500, 1200);
      await h.say('The total matches the invoice total.', 400);
      await h.point('#close-btn', 1600);
      await h.say('When it is right, click Save & Close Invoice.', 500);
      const closeBtn = page.locator('#close-btn');
      await page.waitForFunction(() => !document.getElementById('close-btn').disabled, null, { timeout: 30000 });
      await h.tap(closeBtn, 300, { noClick: true });
      await h.dialog('Close this invoice? Stock and accounts will use it, and it cannot be changed afterwards.', 'Confirm with OK.');
      await Promise.all([page.waitForURL(/lubes-invoice-home/, { timeout: 60000 }), closeBtn.click()]);
      await page.waitForLoadState('networkidle');
      await h.pause(700);
      await h.say('Saved. The stock of each product goes up, and the invoice PDF is attached.', 600);
      await h.point(page.locator('tr', { hasText: lube.number }).first(), 2800);
    },
  },

  'add-product': {
    title: 'Add a product (lube or other item) with opening stock',
    user: 'admin',
    async run(h, page) {
      const NAME = 'CHAIN LUBE SPRAY 150 ML';
      await h.go('/home');
      await h.begin();
      await h.say('Adding a product you sell: lubes, coolant, or any other item.', 2600);
      await h.say('Open Setup, then Products.', 600);
      await h.tap(page.locator('.sidebar .menu-section-title', { hasText: /^\s*setup\s*$/i }).first(), 700);
      await h.tap('.sidebar a[href="/products"]', 0);
      await page.waitForURL(/\/products/);
      await page.waitForLoadState('networkidle');
      await h.pause(600);

      await h.say('Every product is listed with its unit, price and opening stock.', 2600);
      await h.say('Click Add Product.', 400);
      await h.tap('#addProductBtn', 900);
      await page.locator('#addProductModal.show').waitFor();

      await h.say('Enter the product name as you want it on bills, with the pack size.', 400);
      await h.type('#addProductForm input[name=product_name]', NAME, 55);
      await h.say('The HSN code from the supplier invoice.', 400);
      await h.type('#addProductForm input[name=hsn_code]', '27101973');
      await h.say('The unit: NOS for packs and bottles, LIT for loose oil.', 400);
      await h.pick('#addProductForm select[name=unit]', 'NOS (pieces)', 600);
      await h.say('The selling price, with GST.', 400);
      await h.type('#addProductForm input[name=price]', '180');
      await h.say('The GST rate: half as CGST, half as SGST. 18% is 9 and 9.', 400);
      await h.type('#addProductForm input[name=cgst_percent]', '9');
      await h.type('#addProductForm input[name=sgst_percent]', '9');
      await h.say('Non-Fuel Product is ticked, so PetroMath tracks its stock.', 400);
      await h.point('#is_lube_product', 2200);
      await h.say('Click Add Product.', 400);
      await Promise.all([page.waitForEvent('load', { timeout: 30000 }), h.tap('#addProductModal button[type=submit]', 0)]);
      await page.waitForLoadState('networkidle');
      await h.pause(600);

      const row = page.locator('tr', { hasText: NAME }).first();
      await h.say('The product is added. Cashiers can now pick it in Lube Sales and Credit Sales.', 600);
      await h.point(row, 2600);
      await h.say('Its opening stock is not set yet. Click Set.', 400);
      await h.tap(row.locator('.opening-stock-btn'), 1000);
      await page.locator('#openingStockModal.show #osBody').waitFor({ state: 'visible', timeout: 30000 });
      await h.pause(500);
      await h.say('Opening stock: how many you have in hand when you start selling it in PetroMath.', 2400);
      await h.spot('#osDate', 2000, { z: 2 });
      await h.say('Enter the quantity from a physical count.', 300);
      await h.type('#osQty', '24');
      await h.type('#osNote', 'Physical count', 60);
      await h.say('Click Save.', 400);
      await Promise.all([page.waitForEvent('load', { timeout: 30000 }), h.tap('#osSaveBtn', 0)]);
      await page.waitForLoadState('networkidle');
      await h.pause(600);
      const row2 = page.locator('tr', { hasText: NAME }).first();
      await h.say('Opening stock is set. Purchases add to it, and every sale takes from it.', 2600);
      await h.spot(row2.locator('td', { has: page.locator('.opening-stock-btn') }), 2400, { z: 2 });
      await h.say('To change a price later, use the edit button on the product.', 600);
      await h.point(row2.locator('button.btn-primary').first(), 2400);
    },
  },

  // Sign in and tour the menu as the owner (Admin), at the beta training station: it has every Admin menu
  // (Accounting, Accounting Setup, Bank Reconciliation, Support Tickets). Run node training-login.js first.
  // First video on the Help page: after the demo, PetroMath sends a new bunk the onboarding link (/onboard/<token>,
  // public, saves as you type). The video fills one or two made-up rows in every tab, then says what happens next.
  // Its own onboarding record on the beta DB (ONBOARD_VIDEO) is emptied before each recording.
  'getting-started': {
    title: 'Getting started: fill in your bunk details',
    user: 'none', // the onboarding link needs no login
    async run(h, page) {
      const db = await betaDb();
      try {
        const [[old]] = await db.query('SELECT id FROM t_onboarding WHERE token = ?', [ONBOARD_VIDEO.token]);
        if (old) {
          for (const t of ['ro', 'employees', 'metered_products', 'tanks', 'nozzles', 'lubes', 'banks', 'digital', 'customers', 'suppliers']) {
            await db.query(`DELETE FROM t_onboarding_${t} WHERE onboarding_id = ?`, [old.id]);
          }
          await db.query("UPDATE t_onboarding SET status = 'pending', link_active = 'Y', location_name = ? WHERE id = ?", [ONBOARD_VIDEO.name, old.id]);
        } else {
          const [[admin]] = await db.query('SELECT Person_id FROM m_persons WHERE User_Name = ?', [process.env.DEMO_ADMIN_USER]);
          await db.query('INSERT INTO t_onboarding (token, location_name, created_by_person_id) VALUES (?, ?, ?)',
            [ONBOARD_VIDEO.token, ONBOARD_VIDEO.name, admin.Person_id]);
        }
      } finally { await db.end(); }

      // The form's fixed top bar covers the tab strip once the page has scrolled: back to the top first.
      const tab = async (id, caption, ms = 600) => {
        await h.say(caption, ms);
        await h.top(400);
        await h.tap(`a.nav-link[href="#tab-${id}"]`, 600);
      };
      // + Add Row, then the new (last) row of that section.
      const addRow = async (section) => {
        const rows = page.locator(`#tbody-${section} tr`);
        const n = await rows.count();
        await h.tap(`button[data-add-section="${section}"]`, 0);
        await page.waitForFunction(([s, c]) => document.querySelectorAll(`#tbody-${s} tr`).length > c, [section, n]);
        await h.pause(300);
        return rows.last();
      };
      const fill = async (row, field, text) => h.type(row.locator(`[data-field="${field}"]`), text, 45);
      const choose = async (row, field, label) => h.pick(row.locator(`[data-field="${field}"]`), label, 350);
      const saved = () => page.waitForFunction(() => /saved/i.test(document.getElementById('save-indicator')?.textContent || ''), null, { timeout: 15000 });

      await h.go(`/onboard/${ONBOARD_VIDEO.token}`); // hidden under a blank new tab until the address is typed
      // The look-alike browser bar pushes the page down, and the form's fixed top bar then covers the tab strip:
      // let the top bar scroll with the page so the tabs show.
      await page.addStyleTag({ content: '.top-bar { position: static !important; } .main-content { margin-top: 0 !important; }' });
      await h.newTab('desktop');
      await h.begin();
      await h.say("After your PetroMath demo, we send you a link to fill in your bunk's details. This is the first step.", 3400);
      await h.say('Open the link on your computer or phone.', 1200);
      await h.typeUrl(`petromath.co.in/onboard/${ONBOARD_VIDEO.token.slice(0, 8)}…`);
      await h.say('There is a tab for each part of your bunk.', 600);
      await h.point('.tab-nav-wrap', 2000);
      await h.say('What you type is saved on its own. You can stop, and come back to the same link any time.', 800);
      await h.spot('#save-indicator', 2400, { z: 2 });

      // RO Details
      await h.say("RO Details: your bunk's name as on the GST certificate, the owner's mobile number, oil company, GST number and address.", 600);
      await h.type('[data-field="ro_name"]', 'SRI MURUGAN FUELS', 45);
      await h.type('[data-field="owner_contact"]', '9876543210', 45);
      await h.pick('[data-field="ro_brand"]', 'IOCL', 350);
      await h.type('[data-field="gst_number"]', '33ABCDE1234F1Z5', 45);
      await h.type('[data-field="ro_address"]', 'SALEM MAIN ROAD, ERODE', 45);
      await saved();

      await tab('employees', 'Employees: everyone who works at the bunk, and their job. Their logins are made from this list.');
      let r = await addRow('employees');
      await fill(r, 'employee_name', 'SENTHIL KUMAR');
      await choose(r, 'designation', 'Manager');
      r = await addRow('employees');
      await fill(r, 'employee_name', 'KARTHIK R');
      await choose(r, 'designation', 'Cashier');
      await saved();

      await tab('metered-products', "Products: the fuels you sell from the nozzles, with today's selling price.");
      r = await addRow('metered-products');
      await fill(r, 'short_name', 'MS');
      await fill(r, 'selling_price', '100.80');
      r = await addRow('metered-products');
      await fill(r, 'short_name', 'HSD');
      await fill(r, 'selling_price', '92.40');
      await h.say('HSN code and GST are checked by PetroMath, so leave them if you are not sure.', 2600);
      await saved();

      await tab('tanks', 'Tanks: each tank, its capacity in litres, and its fuel.');
      r = await addRow('tanks');
      await fill(r, 'tank_name', 'TANK1');
      await fill(r, 'tank_capacity', '15000');
      await choose(r, 'product_short_name', 'MS');
      r = await addRow('tanks');
      await fill(r, 'tank_name', 'TANK2');
      await fill(r, 'tank_capacity', '20000');
      await choose(r, 'product_short_name', 'HSD');
      await saved();

      await tab('nozzles', 'Nozzles: each nozzle, the make of the pump, the tank it draws from, and the next stamping date.');
      r = await addRow('nozzles');
      await fill(r, 'nozzle_name', 'MS1');
      await fill(r, 'du_make', 'GILBARCO');
      await choose(r, 'tank_connected', 'TANK1');
      await h.point(r.locator('[data-field="next_stamping_date"]'), 300);
      await r.locator('[data-field="next_stamping_date"]').fill('2027-03-15');
      await r.locator('[data-field="next_stamping_date"]').dispatchEvent('input', { bubbles: true });
      await h.pause(600);
      await saved();

      await tab('lubes', 'Lubes and other items: the name with pack size, the unit and the selling price.');
      r = await addRow('lubes');
      await fill(r, 'product_name', 'SERVO 4T 20W40 1L');
      await choose(r, 'unit', 'Nos'); // a newly added row lists Litres / Nos / Kgs (onboarding-form.js)
      await fill(r, 'selling_price', '480');
      await saved();

      await tab('banks', 'Banks: every bank account the bunk uses.');
      r = await addRow('banks');
      await fill(r, 'bank_name', 'INDIAN OVERSEAS BANK');
      await fill(r, 'short_name', 'IOB');
      await fill(r, 'branch', 'ERODE MAIN');
      await fill(r, 'account_name', 'SRI MURUGAN FUELS');
      await fill(r, 'account_last4', '1234');
      await choose(r, 'account_type', 'Current');
      await saved();

      await tab('digital', 'Digital: the payment apps and cards you accept.');
      r = await addRow('digital');
      await fill(r, 'platform_name', 'PAYTM');
      r = await addRow('digital');
      await fill(r, 'platform_name', 'CARD SWIPE');
      await saved();

      await tab('customers', 'Customers: your credit customers, with their address, GST number and the bank they pay into.');
      r = await addRow('customers');
      await fill(r, 'customer_name', 'KAVERI ROADWAYS');
      await fill(r, 'address', 'PERUNDURAI ROAD, ERODE');
      await fill(r, 'remittance_bank', 'IOB');
      await choose(r, 'customer_type', 'Credit');
      await saved();

      await tab('suppliers', 'Suppliers: who you buy from, by the name on their invoice.');
      r = await addRow('suppliers');
      await fill(r, 'supplier_name', 'INDIAN OIL CORPORATION LTD');
      await fill(r, 'short_name', 'IOCL');
      await saved();

      await h.say('That is all. PetroMath checks your details and sets up your bunk.', 2800);
      await h.say("Then we send the owner the first login: the Admin username and password.", 2800);
      await h.say('Sign in with it. From then on, you add new staff, products and credit customers yourself, with opening stock and what each customer owes. The next videos show how.', 4400);
      await h.say('PetroMath: your bunk, set up from one link.', 2400);
    },
  },

  // Short tour (owner, 2026-11-29: going through every menu item overwhelmed new users): sign in, open and close one
  // menu section to show how the menu works, one line per section title, change your password, Help.
  intro: {
    title: 'A quick tour of PetroMath',
    user: 'none', // the video shows the sign-in
    async run(h, page) {
      const hl = (l, on) => l.evaluate((e, o) => {
        e.style.transition = 'background .2s';
        e.style.background = o ? 'rgba(255, 193, 7, .45)' : '';
        e.style.borderRadius = o ? '4px' : '';
      }, on);
      const sectionTitle = (re) => page.locator('.sidebar .menu-section-title', { hasText: re }).first();
      const isOpen = (href) => page.locator(`.sidebar a[href="${href}"]`).first().evaluate((e) => {
        const sub = e.closest('.menu-submenu');
        return !sub || (sub.style.maxHeight !== '' && sub.style.maxHeight !== '0px');
      });

      await h.go('/'); // the website, hidden under a blank new tab until the address is typed
      await h.newTab('desktop');
      await h.begin();
      await h.say('Welcome to PetroMath. A quick tour for the owner of the bunk.', 2800);
      await h.say('Open your browser and type petromath.co.in.', 1400);
      await h.zoom('#__vbar .omni', { at: 'left', z: 2, ms: 300 });
      await h.typeUrl('petromath.co.in');
      await h.unzoom();
      await h.say('This is the PetroMath website. Click Sign in at the top right.', 1400);
      await h.spot(page.locator('a[href="/login"]').first(), 1600, { z: 2 });
      await Promise.all([page.waitForURL(/\/login/), h.tap(page.locator('a[href="/login"]').first(), 0)]);
      await page.waitForLoadState('networkidle');
      await h.pause(500);
      await h.say('Sign in with the username and password PetroMath gave you.', 1400);
      await h.zoom(page.locator('form').filter({ has: page.locator('#username') }).first(), { ms: 300 });
      await h.type('#username', process.env.TRAINING_USER || 'TRAINING-OWNER', 90);
      await h.type('#pw', process.env.DEMO_PASSWORD, 70);
      await h.pause(600);
      await h.unzoom();
      await h.say('Click Login.', 400);
      await Promise.all([page.waitForURL(/\/home/, { timeout: 30000 }), h.tap('button[type=submit]', 0)]);
      await page.waitForLoadState('networkidle');
      await h.pause(800);

      await h.say('You land on Cashier Shift: every shift, with its sales and shortage or excess.', 600);
      await h.point(page.locator('table tbody tr').first(), 2600);
      await h.say('Your name and bunk are at the top left. Everything else is in this menu, in a few groups.', 600);
      await h.point('.sidebar-user', 2600);

      // How the menu works: the current page's group starts open; close it quietly, then open and close it on camera.
      const daily = sectionTitle(/daily operations/i);
      if (await isOpen('/home')) { await daily.click(); await h.pause(500); }
      await h.say('Click a group title to open it.', 300);
      await h.tap(daily, 900);
      if (!(await isOpen('/home'))) throw new Error('Daily Operations did not open');
      await h.say('It opens a list of screens. Click a screen to go to it.', 300);
      for (const href of ['/home', '/day-bill', '/cashflowhome']) {
        const link = page.locator(`.sidebar a[href="${href}"]`).first();
        await hl(link, true);
        await h.point(link, 700);
        await hl(link, false);
      }
      await h.say('Click the title again to close it.', 300);
      await h.tap(daily, 1200);

      // One line per group title, without opening it.
      for (const [re, caption] of [
        [/daily operations/i, 'Daily Operations: the work of every day: shifts, Day Close, and your bank and oil company statements.'],
        [/^\s*transactions\s*$/i, 'Transactions: money and stock that come in: customer payments, purchase invoices and tanker loads.'],
        [/^\s*reports\s*$/i, 'Reports: customer balances and statements, GST, sales and stock.'],
        [/^\s*setup\s*$/i, 'Setup: your staff, products, customers and bank accounts. Done once, changed when needed.'],
        [/^\s*accounting\s*$/i, 'Accounting: your books and your profit, every month.'],
        [/administration/i, 'Administration: support tickets, and passwords.'],
      ]) {
        const title = sectionTitle(re);
        if (!(await title.count())) continue;
        await hl(title, true);
        await h.say(caption, 0);
        await h.point(title, 2600);
        await hl(title, false);
      }

      // Change your own password: Administration → Password Reset lists your own name (Admins also see their staff).
      // The video stops before saving, so the training login keeps its password.
      // The user list shows the training bunk's real staff: keep it blurred from first paint until filtered.
      await page.context().addInitScript(() => {
        if (location.pathname !== '/password') return;
        document.addEventListener('DOMContentLoaded', () => {
          const s = document.createElement('style');
          s.id = '__vblur';
          s.textContent = '#username { filter: blur(6px); }';
          document.head.appendChild(s);
        });
      });
      await h.say('To change your password, open Administration, then Password Reset.', 300);
      await h.tap(sectionTitle(/administration/i), 700);
      await h.tap('.sidebar a[href="/password"]', 0);
      await page.waitForURL(/\/password/);
      await page.waitForLoadState('networkidle');
      await h.pause(600);
      // The training bunk's staff are real people: filter the list to the owner before it is seen up close.
      await h.say('Type your name to find it, and pick it in the list.', 300);
      await h.type('#userSearch', 'DEMO OWNER', 70);
      await h.pause(300);
      await page.evaluate(() => document.getElementById('__vblur')?.remove());
      await h.pause(300);
      const me = await page.locator('#username option').evaluateAll((os) => (os.find((o) => /DEMO OWNER/i.test(o.textContent)) || os.find((o) => o.value)).value);
      await h.point('#username', 500);
      await page.locator('#username').selectOption(me);
      await h.pause(900);
      await h.say('Type the new password twice, then click Reset Password. Sign in again with the new password.', 300);
      await h.type('#new-password', 'Bunk@2026', 80);
      await h.type('#confirm-password', 'Bunk@2026', 80);
      await h.point(page.locator('button[type=submit]', { hasText: 'Reset Password' }), 1600);
      await h.say('Change it the first time you sign in, and keep it to yourself. As the owner, you can reset your staff\'s passwords here too.', 3400);
      await page.locator('#new-password').fill('');
      await page.locator('#confirm-password').fill('');
      // This page has no top bar: back to the home page for the Help button.
      await Promise.all([page.waitForURL(/\/home|\/$/), h.tap(page.getByRole('link', { name: 'Back to Home' }).or(page.getByRole('button', { name: 'Back to Home' })).first(), 0)]);
      await page.waitForLoadState('networkidle');
      await h.pause(600);

      await h.say('Stuck? Click Help at the top for step-by-step videos like this one.', 300);
      // Help opens in the last language chosen (Tamil by default): show it in this video's language.
      await page.evaluate((l) => { try { localStorage.setItem('helpVideoLang', l); } catch (e) { /* ignore */ } }, LANG || 'en');
      await h.tap('a[href="/help"]', 0);
      await page.waitForURL(/\/help/);
      await page.waitForLoadState('networkidle');
      await h.pause(600);
      await h.point('.help-toc >> visible=true', 2800); // /help has a contents box per language; one shows
      await h.say('PetroMath: your whole bunk, in one place.', 2600);
    },
  },

  // Day Close and the Day-Close Report, at the beta training station (MUE) on DAY_CLOSE.day. Before recording, any
  // later MUE day close is reopened and deleted, and DAY_CLOSE.day is put back to DRAFT the way Reopen does
  // (cashflow-closing-dao reopenCashflow) with its typed bank deposit line removed. The video then adds the deposit,
  // closes the day, and generates the next day to show the locker balance carried forward as its Balance B/F.
  // The script is built around how the owner explains it to dealers (2026-11-15): Day Close = the office cash drawer
  // for 24 hours; Collection = sales collection, not the cashier's note count; grey rows come from the shifts;
  // cash deposited in the bank is OutFlow; Denominations = the cash left; the balance stays in the locker for tomorrow.
  'day-close': {
    title: 'Day Close and the Day-Close Report',
    user: 'training',
    async prepare() {
      const db = await betaDb();
      const reopen = async (id) => {
        await db.query("UPDATE t_cashflow_closing SET closing_status = 'DRAFT', updation_date = NOW() WHERE cashflow_id = ?", [id]);
        await db.query(`UPDATE t_receipts tr JOIN t_cashflow_transaction tct ON tct.source_table = 't_receipts' AND tct.source_id = tr.treceipt_id
                        SET tr.cashflow_date = NULL WHERE tct.cashflow_id = ?`, [id]);
        await db.query(`UPDATE t_employee_ledger el JOIN t_cashflow_transaction tct ON tct.source_table = 't_employee_ledger' AND tct.source_id = el.ledger_id
                        SET el.cashflow_date = NULL WHERE tct.cashflow_id = ?`, [id]);
      };
      try {
        const [later] = await db.query("SELECT cashflow_id, cashflow_date, closing_status FROM t_cashflow_closing WHERE location_code = 'MUE' AND cashflow_date > ? ORDER BY cashflow_date DESC", [DAY_CLOSE.day]);
        for (const l of later) {
          if (l.closing_status === 'CLOSED') await reopen(l.cashflow_id);
          await db.query('CALL delete_cashflow(?)', [l.cashflow_id]);
          console.log(`  deleted later day close ${l.cashflow_id}`);
        }
        const [[cf]] = await db.query("SELECT cashflow_id, closing_status FROM t_cashflow_closing WHERE location_code = 'MUE' AND cashflow_date = ?", [DAY_CLOSE.day]);
        if (!cf) throw new Error(`No MUE day close on ${DAY_CLOSE.day}`);
        if (cf.closing_status === 'CLOSED') await reopen(cf.cashflow_id);
        const [del] = await db.query("DELETE FROM t_cashflow_transaction WHERE cashflow_id = ? AND calc_flag = 'N' AND type = ?", [cf.cashflow_id, DAY_CLOSE.bankType]);
        console.log(`  day close ${cf.cashflow_id} (${DAY_CLOSE.day}) back to DRAFT; removed ${del.affectedRows} bank deposit line(s)`);
      } finally { await db.end(); }
    },
    async run(h, page) {
      const [y, m, d] = DAY_CLOSE.day.split('-');
      // An InFlow/OutFlow row filled in from the shifts (grey, read-only), by its type.
      const autoRow = (table, type) => page.locator(`#cashflow-${table}-table tr`, { has: page.locator('select[readonly] option', { hasText: type }) }).first();
      // The sidebar shows one group open at a time (tkt #482): open Day Close's group(s) first, then click it.
      const openDayClose = async () => {
        const link = page.locator('.sidebar a[href="/cashflowhome"]').first();
        const closed = await link.evaluate((a) => {
          const codes = [];
          for (let e = a.parentElement; e; e = e.parentElement) {
            if (e.classList.contains('menu-submenu') && (e.style.maxHeight === '' || e.style.maxHeight === '0px')) codes.unshift(e.id.replace('submenu-', ''));
          }
          return codes;
        });
        for (const code of closed) await h.tap(`.sidebar [onclick="toggleMenuSection('${code}')"]`, 700);
        await h.tap(link, 0);
        await page.waitForURL(/\/cashflowhome/);
        await page.waitForLoadState('networkidle');
      };
      await h.go('/home');
      await h.begin();
      await h.say("Day Close is your office accounts for one 24-hour day. Think of the cash drawer in your office: cash comes in, and cash goes out.", 4200);
      // Dealers' 24 hours differ (9 am to 9 am, 6 am to 6 am...): one example, and say it isn't fixed (owner, 2026-11-15).
      await h.say("Your bunk decides when its 24 hours start. For example, 14-Nov 9 am to 15-Nov 9 am. Your bunk may use a different time.", 5200);
      await h.say("Close it once a day, after all of the day's shifts are closed.", 2400);
      await h.say('Open Daily Operations, then Day Close.', 600);
      await openDayClose();
      await h.pause(500);
      await h.say('Each day you click Generate Day Close. PetroMath brings in the day\'s shifts.', 600);
      await h.point('.card.border-primary', 2800);
      await h.say(`Here ${d}-${MONTH_SHORT[Number(m) - 1]} is already generated (Draft). Click Continue Day Close.`, 400);
      const cont = page.locator('a', { hasText: 'Continue Day Close' });
      await h.tap(cont, 0, { noClick: true });
      await h.skip(Promise.all([page.waitForURL(/\/cashflow\?id=/, { timeout: 120000 }), cont.click()])
        .then(() => page.waitForLoadState('networkidle')));
      await h.pause(600);

      await h.say("At the top: the day's closed shifts.", 600);
      await h.point(page.locator('.card', { hasText: 'Cashier Shifts Contributing' }).first(), 2400);
      await h.say('InFlow, on the left: the cash that came into the drawer today.', 600);
      await h.point('#cashflow-credit-table', 2600);
      // Zooms (h.spot) hide the caption, so each caption is left on screen long enough to read first.
      await h.say("Balance B/F: the cash left in the locker at the end of yesterday, brought forward to today.", 2400);
      await h.spot(autoRow('credit', 'Balance B/F'), 2600);
      await h.say("Collection: the day's sales collection from the shifts. It is not the total of the notes the cashier counted.", 3000);
      await h.spot(autoRow('credit', 'Collection'), 2600);
      await h.say("A cashier's excess and the 2T oil sale come in here too.", 600);
      await h.point(autoRow('credit', 'Cashier A/C (+)'), 2800);
      await h.say('OutFlow, on the right: the cash that went out of the drawer. A cashier\'s shortage and the shift expenses come in here.', 600);
      await h.point('#cashflow-debit-table', 4200);
      await h.say('The grey rows are filled in from the shifts. To change one, correct the shift.', 600);
      await h.point(autoRow('debit', 'Expense'), 3600);

      await h.say('Now the most important part: cash you deposit in the bank goes in OutFlow.', 3400);
      await h.say('It is still your money, but it has left the office drawer. So it is cash going out.', 3600);
      await h.say('Click + and add the bank deposit.', 400);
      await h.tap('#debit-add-new', 700);
      const row = page.locator('#cashflow-debit-table tr:visible', { has: page.locator('select[id^="cashflow-debit-transaction-"]') }).first();
      await h.pick(row.locator('select[id^="cashflow-debit-transaction-"]'), DAY_CLOSE.bankType, 600);
      await h.type(row.locator('input[id^="cashflow-debit-remarks-"]'), 'BANK CHALLAN');
      await h.type(row.locator('input[id^="cashflow-debit-amt-"]'), String(DAY_CLOSE.bankAmount));
      await page.keyboard.press('Tab');
      await h.pause(600);
      await h.say('A row you add is white, with a cross at the end to delete it.', 2200);
      await h.point(row.locator('button.close'), 300);
      await h.spot(row, 2600);
      await h.say('InFlow minus OutFlow is the Difference: the cash that should be left in the locker tonight.', 2600);
      await h.spot('#cashflow-difference-total', 2600, { z: 1.8 });
      await h.say('Denominations: count the notes actually left, and enter how many of each. Here they were counted already: 33 rupees short.', 3200);
      await h.spot(page.locator('#denom-table tr').filter({ has: page.locator('#denominations_total') }), 2600, { z: 1.8 });

      await h.say('Click SAVE, then CLOSE.', 400);
      await h.tap(page.locator('.cashflow-actions button', { hasText: 'SAVE' }), 300);
      const idle = () => page.waitForFunction(() => !/block/.test((document.getElementById('ajax-loading') || {}).className || ''), null, { timeout: 120000 });
      await h.skip((async () => { await page.waitForLoadState('networkidle'); await idle(); })());
      await h.pause(1200);
      // Locations that ask who closed the day (tkt #496) show a name box next to CLOSE.
      const closerBox = page.locator('#cashflow-closed-by-name');
      const askName = await closerBox.isVisible().catch(() => false);
      if (askName) {
        await h.say('Type the name of the person closing the day.', 300);
        await h.type('#cashflow-closed-by-name', 'RAMESH', 120);
      }
      const close = page.locator('#cashflow-close');
      await h.tap(close, 300, { noClick: true });
      await page.evaluate(() => { window.confirm = () => true; });
      await h.dialog(askName ? 'Close the day as RAMESH?' : 'Please confirm if you want to freeze the closing?', 'Confirm with OK. A closed day can no longer be changed.');
      await h.skip(Promise.all([page.waitForURL(/\/reports-dsr/, { timeout: 120000 }), close.click()])
        .then(() => page.waitForLoadState('networkidle')));
      await h.pause(1500);

      // The Day-Close Report
      const sec = async (id, caption, ms = 3000) => {
        await h.say(caption, 0);
        await h.show(`#${id}`, ms);
      };
      await h.top(300);
      await h.say("Closing the day opens its Day-Close Report: the whole day's business on one page.", 3000);
      await h.say('It is ready for any day: pick the date and click Go. The green button downloads it as a PDF to share.', 600);
      await h.point('#fromClosingDate', 1600);
      await h.point('#goButton', 1200);
      await h.point('button.btn-success[onclick*="generatePDF"]', 1800);
      await sec('salesSummary-table-container', 'Sales in litres for each product: meter flow, testing, credit sales and the rest (cash and digital).', 4000);
      await sec('salesCollection-table-container', 'Sales in rupees: how much came as cash, digital and credit, and the total.', 3400);
      await sec('cashsale-table-container', 'Lubes and other items sold.');
      await sec('cardsale-table-container', 'Digital sales: Paytm, card and fleet card.');
      await sec('creditsale-table-container', 'Every credit bill of the day.');
      await sec('expense-table-container', 'The day\'s expenses.');
      await sec('shiftsummary-table-container', 'Each cashier shift: litres sold of each product, and its excess or shortage.', 3600);
      await sec('stockreceipt-table-container', 'Tanker loads received, with the invoice number and amount.', 3200);
      await sec('creditreceipt-table-container', 'Payments received from credit customers.', 2400);
      await sec('creditoutstanding-table-container', 'Credit customer balances: the top 3 customers who owe you the most, with the notional interest at 12% for the day.', 4800);
      await h.say('The last row, Total, is the balance of ALL your credit customers together: your money in the market.', 0);
      await h.point(page.locator('#creditoutstanding-table-container tr', { hasText: 'Total' }).last(), 4400);
      await h.say('On the 15th and on the last day of the month, every customer with a balance is listed.', 3400);
      await sec('product-price-table-container', "The day's selling prices.", 2400);
      await sec('monthlyofftake-table-container', 'Fuel bought (offtake) in kilolitres: this month, last month and the same month last year.', 3800);
      await sec('reading-table-container', 'Opening and closing meter readings of every nozzle, testing and sale.', 3600);
      await sec('cashflow-table-container', 'The Day Close you just closed: cash in and cash out.', 3200);
      await sec('denomresult-table-container', 'The cash balance against the notes counted: the day\'s cash excess or shortage.', 3600);
      await sec('banktransaction-table-container', "The day's bank and oil company (SAP) statement lines, once uploaded.", 3400);
      await sec('deadline-table-container', 'And what is due: renewals, rent and other deadlines.', 3000);
      await h.say('A snapshot of the whole day. Read it every morning.', 2600);

      // The next day: the locker balance is carried forward as its Balance B/F.
      await h.say('The next day, open Day Close again and click Generate Day Close.', 600);
      await openDayClose();
      await h.pause(500);
      const gen = page.locator('#cashflow button[type="submit"]');
      await h.tap(gen, 0, { noClick: true });
      await h.skip(Promise.all([page.waitForURL(/\/cashflow\?id=/, { timeout: 120000 }), gen.click()])
        .then(() => page.waitForLoadState('networkidle')));
      await h.pause(600);
      await h.say("Balance B/F: yesterday's Difference, the cash left in the locker, carried forward. Each day starts from what was left the day before.", 3400);
      await h.spot(autoRow('credit', 'Balance B/F'), 3000);
      await h.say('PetroMath: every day, closed and accounted for.', 2400);
    },
  },

  // Open PetroMath on an Android phone, install it as an app, and look around its home screen (the phone menu).
  // Chrome's install prompt can't fire in a recording, so the app's own install banner is fed a stand-in prompt
  // that shows a look-alike of Chrome's dialog. Same login as the intro (run node training-login.js first).
  'phone-app': {
    title: 'Install PetroMath on your phone',
    phone: true,
    user: 'none',
    async run(h, page) {
      await h.go('/');
      await h.newTab('phone');
      await h.begin();
      await h.say('PetroMath works on your phone too, and installs like an app.', 2600);
      await h.say('Open Chrome on your phone and type petromath.co.in.', 1400);
      await h.zoom('#__vbar .omni', { at: 'left', z: 1.8, ms: 300 });
      await h.typeUrl('petromath.co.in');
      await h.unzoom();
      await h.say('Tap Sign in.', 500);
      await Promise.all([page.waitForURL(/\/login/), h.tap(page.locator('a[href="/login"]:visible').first(), 0)]);
      await page.waitForLoadState('networkidle');
      await h.pause(500);
      await h.say('Sign in with your username and password.', 400);
      await h.type('#username', process.env.TRAINING_USER || 'TRAINING-OWNER', 90);
      await h.type('#pw', process.env.DEMO_PASSWORD, 70);
      await Promise.all([page.waitForURL(/\/m\b/, { timeout: 30000 }), h.tap('button[type=submit]', 0)]);
      await page.waitForLoadState('networkidle');
      await h.pause(700);

      const notNow = page.locator('button:visible', { hasText: /^\s*Not now\s*$/ }).first();
      if (await notNow.count()) {
        await h.say('PetroMath can sign you in with your fingerprint next time. Turn it on now, or later.', 3000);
        await h.tap(notNow, 600);
      }

      // Install: the app's own banner, with a stand-in for Chrome's install prompt
      await page.evaluate(() => {
        const e = new Event('beforeinstallprompt', { cancelable: true });
        e.prompt = () => window.__vInstallDialog();
        e.userChoice = new Promise((res) => { window.__vInstalled = res; });
        window.dispatchEvent(e);
      });
      await h.top(300);
      await h.say('Now install the app. Tap Install on the "Get the PetroMath app" banner.', 600);
      await h.point('#pwaHint', 1200);
      await h.tap('#pwaHintInstall', 900);
      await h.say('Chrome asks to confirm. Tap Install.', 600);
      await h.tap('#__vinst .ok', 400, { noClick: true });
      await page.evaluate(() => { document.getElementById('__vinst').remove(); window.__vInstalled({ outcome: 'accepted' }); });
      await h.pause(500);

      await page.evaluate(() => window.__vHomeScreen());
      await h.say('PetroMath is now on your home screen, like any other app.', 2800);
      await h.say('Tap it to open.', 400);
      await h.tap('#__vhome .pm', 300, { noClick: true });
      await page.evaluate(() => { window.__vBarHide(); window.__vSplash(); });
      await h.pause(1200);
      await page.goto(`${BASE}/app`, { waitUntil: 'networkidle' }); // the installed app starts at /app
      await h.pause(600);

      // The app's home screen is the phone menu
      await h.say('The app opens full screen, already signed in.', 2400);
      const hint = page.locator('#pwaHint:visible');
      await h.say('Your name and bunk are at the top.', 400);
      await h.point('.mhome-who', 1800);
      if (await hint.count()) await hint.evaluate((e) => { e.hidden = true; });
      await h.say('Every screen is a tile, grouped like the menu on a computer.', 400);
      await h.show(page.locator('.mhome-section').first(), 2600);
      await h.say('Tap "more" to see the rest of a section.', 400);
      await h.tap(page.locator('.mhome-section').first().locator('.mhome-more'), 1800);
      for (const re of [/^\s*transactions\s*$/i, /^\s*reports\s*$/i, /^\s*setup\s*$/i, /^\s*accounting\s*$/i]) {
        const sec = page.locator('.mhome-section', { has: page.locator('.mhome-section-title', { hasText: re }) }).first();
        if (!(await sec.count())) continue;
        const name = (await sec.locator('.mhome-section-title').textContent()).trim();
        await h.say(`${name.charAt(0)}${name.slice(1).toLowerCase()}.`, 0);
        await h.show(sec, 1800);
      }
      await h.top(500);
      await h.say('Or search for any screen by name.', 300);
      await h.type('#mhomeSearch', 'profit', 120);
      await h.pause(1800);
      await h.type('#mhomeSearch', 'bank', 120);
      await h.pause(1800);
      await page.locator('#mhomeSearch').fill('');
      await page.locator('#mhomeSearch').dispatchEvent('input');
      await h.say('Tap a tile to open it.', 400);
      await h.tap(page.locator('.mhome-tile', { hasText: 'Cashier Shift' }).first(), 0);
      await page.waitForLoadState('networkidle');
      await h.pause(1600);
      await h.say('PetroMath: your bunk, in your pocket.', 2600);
    },
  },

  'customer-phone': {
    title: 'Your customer sees their statement on their phone',
    phone: true,
    user: 'none', // the video shows the customer signing in
    async run(h, page) {
      const db = await betaDb();
      const [[cu]] = await db.query("SELECT User_Name FROM m_persons WHERE location_code = 'DEMO' AND Role = 'Customer' AND Person_Name = 'SRI LAKSHMI TRANSPORTS'");
      await db.end();
      await h.go('/login');
      await h.begin();
      await h.say('Your credit customers can see their own statement on their phone.', 2800);
      await h.say('They open petromath.co.in and sign in with the username and password you sent them.', 600);
      await h.type('#username', cu.User_Name, 110);
      await h.type('#pw', process.env.DEMO_PASSWORD, 90);
      await h.say('Tap Login.', 400);
      await Promise.all([page.waitForURL(/reports-indiv-customer/, { timeout: 30000 }), h.tap('button[type=submit]', 0)]);
      await page.waitForLoadState('networkidle');
      // The page opens on the current month; on the 1st there may be no bills yet, so load last month instead.
      if (!(await page.locator('h5:visible').count())) {
        await Promise.all([page.waitForNavigation({ timeout: 30000 }), page.evaluate(() => {
          const t = new Date(Date.now() + 5.5 * 3600e3);
          const from = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - 1, 1));
          document.getElementById('fromclosingDate').value = from.toISOString().slice(0, 10);
          document.getElementById('toclosingDate').value = t.toISOString().slice(0, 10);
          document.getElementById('goButton').click();
        })]);
        await page.waitForLoadState('networkidle');
      }
      await h.pause(800);

      await h.say('Their statement opens straight away, for the last few weeks.', 600);
      await h.point(page.locator('h5:visible').first(), 2000);
      await h.say('It starts with the opening balance.', 400);
      await h.point(page.locator(':text("Opening Balance"):visible').first(), 2000); // full phone width already: no zoom
      await h.scrollBy(380, 1200);
      await h.say('Every bill: date, bill number, product, litres and vehicle, with the balance after it.', 3200);
      const receipt = page.locator(':text("By Receipt No"):visible').first();
      if (await receipt.count()) {
        await h.say('Payments show in green and bring the balance down.', 400);
        await h.show(receipt, 2600);
      }
      await h.scrollBy(2400, 1600);
      await h.say('At the end, the closing balance: what they owe you today.', 2800);
      await h.top(900);

      await h.say('They can pick another period, for example last month, and tap Go.', 500);
      await h.pick('#dateRange', 'Last Month', 600);
      await Promise.all([page.waitForNavigation(), h.tap('#goButton', 0)]);
      await page.waitForLoadState('networkidle');
      await h.pause(800);

      await h.say('The green button downloads the statement as a PDF.', 500);
      const btn = page.locator('button[title="Download PDF"]');
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), h.tap(btn, 300)]);
      const dir = path.join(OUT, 'customer-phone-pdf');
      fs.mkdirSync(dir, { recursive: true });
      const pdf = path.join(dir, 'statement.pdf');
      await dl.saveAs(pdf);
      execFileSync(process.env.PDFTOPPM_PATH || 'pdftoppm', ['-png', '-r', '110', '-f', '1', '-l', '1', '-singlefile', pdf, path.join(dir, 'page1')]);
      await h.showDoc(path.join(dir, 'page1.png'), 'Statement PDF', [
        'Your bunk name on top, every bill and payment below.',
        'They can keep it, or forward it to their accounts person.']);

      await h.say('From the menu they can change their password.', 400);
      await h.tap('button.navbar-toggler', 1000);
      await h.show(page.locator('a.nav-link[href="/password/self"]'), 2400);
      await h.say('No more calls asking "how much do I owe?"', 2600);
    },
  },

  'paytm-recon': {
    title: 'Reconcile Paytm (digital reconciliation)',
    async run(h, page) {
      await h.go('/home');
      await h.begin();
      await h.say('Every day cashiers enter Paytm collections in the shift, and Paytm pays them into your bank.', 2800);
      await h.say('Reconciliation checks that every rupee collected was paid to you.', 2400);
      await h.say('Open Reports, then Digital Reconciliation.', 600);
      await h.tap(page.locator('.sidebar .menu-section-title', { hasText: /reports/i }).first(), 700);
      await h.tap('.sidebar a[href="/reports-digital-recon"]', 0);
      await page.waitForURL(/\/reports-digital-recon/);
      await page.waitForLoadState('networkidle');
      await h.pause(600);

      await h.say('Choose the period and the digital vendor: here, last month and PAYTM.', 400);
      await h.pick('#dateRange', 'Last Month', 500);
      await h.pick('#company_id', 'PAYTM', 500);
      await h.say('Click Go.', 400);
      await h.tap('#goButton', 0);
      await page.waitForLoadState('networkidle');
      await page.locator('#creditstmt-table-container table').waitFor({ timeout: 60000 });
      await h.pause(800);

      await h.say('Debits are the Paytm sales from your shifts. Credits are Paytm payments into your bank.', 600);
      await h.point('#creditstmt-table-container table tbody tr >> nth=0', 3000);
      await h.say("PetroMath matches them for you: each day's sales with the next day's payment.", 600);
      await h.scrollBy(500, 1400);
      await h.say('Lines with the same Match ID belong together.', 2600);
      await h.top(500);

      // The page alerts and reloads after a manual match: catch the message, show it after the reload.
      const catchAlert = () => page.evaluate(() => {
        try { sessionStorage.removeItem('__valert'); } catch (e) { /* ignore */ }
        window.alert = (m) => { try { sessionStorage.setItem('__valert', m); } catch (e) { /* ignore */ } };
      });
      const showAlert = async (caption) => {
        await page.waitForLoadState('networkidle');
        await page.locator('#creditstmt-table-container table').waitFor({ timeout: 60000 });
        const msg = await page.evaluate(() => sessionStorage.getItem('__valert'));
        if (!msg) throw new Error('Manual match showed no message');
        await h.dialog(msg, caption, true);
      };
      const unreconciled = async () => {
        if (!(await page.isChecked('#showUnreconciled'))) await h.tap('#showUnreconciled', 1000);
        return page.locator('#creditstmt-table-container table tbody tr:visible');
      };

      await h.say('Tick Show Only Unreconciled to see what is left.', 500);
      let rows = await unreconciled();
      await h.say('Two days were paid together in one payment, so they could not match one-to-one.', 3000);
      await h.say('Select the two sales and the payment.', 400);
      for (const i of [2, 3, 4]) await h.tap(rows.nth(i).locator('.row-select'), 450);
      await h.say('The difference is zero.', 1200);
      await h.spot('#selected-summary', 2000);
      await h.say('Click Manual Match.', 400);
      await catchAlert();
      await Promise.all([page.waitForEvent('load', { timeout: 60000 }), h.tap(page.getByRole('button', { name: /Manual Match/ }), 0)]);
      await showAlert('Matched.');

      rows = await unreconciled();
      await h.say('One payment came ₹47 short of the sale.', 2400);
      await h.say('Select the sale and the payment.', 400);
      for (const i of [0, 1]) await h.tap(rows.nth(i).locator('.row-select'), 450);
      await h.spot('#selected-summary', 2000);
      await h.say('Click Manual Match.', 400);
      await h.tap(page.getByRole('button', { name: /Manual Match/ }), 900);
      await page.locator('#differenceNotesModal.show').waitFor();
      await h.say('A difference needs a note: say why it is short.', 500);
      await h.type('#differenceNotes', 'Paytm refund of Rs 47 to a customer', 45);
      await h.say('Click Save & Match.', 400);
      await catchAlert();
      await Promise.all([page.waitForEvent('load', { timeout: 60000 }), h.tap('#saveDifferenceBtn', 0)]);
      await showAlert('Saved, with your note.');

      rows = await unreconciled();
      await h.say('Nothing left to reconcile for the month.', 2400);
      await h.tap('#showUnreconciled', 900);
      await h.say('Your manual matches keep their Match ID. The red ✕ next to it unmatches a group.', 3000);
      await h.spot(page.locator('#creditstmt-table-container button[title="Unmatch this group"]').first(), 2400, { z: 2 });
      await h.say('Do this every month, for every digital vendor.', 2400);
    },
  },

  'shift-closing': {
    title: 'Enter and close a shift',
    async run(h, page) {
      const day = todayIST();
      await h.go('/home');
      await h.begin();
      await h.say('This is the Cashier Shift screen. Every shift is listed here.', 2600);
      // Dealers read "shift" as the station's 24-hour day (demo 2026-11-11), so say what it means here.
      await h.say("In PetroMath, a shift is one cashier's duty: from taking the opening cash to handing over the cash. One 24-hour duty is one shift a day; if cashiers change, enter one shift per cashier.", 6500);
      await h.say('To start a new shift, click Add New.', 900);
      await h.tap(page.getByRole('button', { name: 'Add New' }), 0);
      await page.waitForURL(/\/new-closing/);
      await page.waitForLoadState('networkidle');
      await h.pause(600);

      // ── Closing ──
      await h.say('The shift has a tab for each part. Start with Closing.', 2400);
      await h.say('Choose the cashier for this shift.', 500);
      await h.pick('#cashierId', 'ARUN KUMAR');
      await h.say('The date is today. You can pick an earlier day if needed.', 500);
      await h.point('#cashierDate', 1600);
      await h.say('Enter the opening cash given to the cashier.', 500);
      await h.type('#cashGiven', '2000');
      await h.say("Today's selling rates are filled in from the last shift. Check them.", 2200);
      await h.spot('#gasoline-prices', 2400);
      await h.say('Click Next. PetroMath saves the shift as a draft.', 700);
      await h.next('#new_closing');

      // ── Attendance ──
      await h.say('Attendance: add everyone who worked this shift.', 800);
      await h.tap(page.locator('#new_attendance button', { hasText: 'Add' }).first(), 600);
      await h.pick('#attendance-personId-0', 'ARUN KUMAR', 400);
      await h.say('Choose the shift, then the in and out time.', 400);
      await h.pick('#attendance-shift-0', 'Morning', 300);
      await h.point('#attendance-INtime-0', 300);
      await page.fill('#attendance-INtime-0', `${day}T06:00`);
      await h.pause(500);
      await h.point('#attendance-OUTtime-0', 300);
      await page.fill('#attendance-OUTtime-0', `${day}T14:00`);
      await h.pause(700);
      await h.say('Click Add for each person.', 400);
      await h.tap(page.locator('#new_attendance button', { hasText: 'Add' }).first(), 500);
      await h.pick('#attendance-personId-1', 'SELVI M', 300);
      await h.pick('#attendance-shift-1', 'Morning', 300);
      await page.fill('#attendance-INtime-1', `${day}T06:00`);
      await page.fill('#attendance-OUTtime-1', `${day}T14:00`);
      await h.pause(800);
      await h.next('#new_attendance');

      // ── Reading ──
      await h.say('Reading: first choose the time the meter readings were taken.', 500);
      await h.pick('#closeReadingTime', '2:00 PM');
      await h.say('Click Add All Nozzles. Opening readings come from the last shift.', 600);
      await h.tap(page.getByRole('button', { name: 'Add All Nozzles' }), 1600);
      await h.say('Type the closing meter reading of each nozzle.', 500);
      const closing = { 'MS-1': '246155.700', 'MS-2': '188254.600', 'HSD-1': '414026.250', 'HSD-2': '299393.000', 'XP-1': '56386.700' };
      for (const [nozzle, reading] of Object.entries(closing)) {
        await h.type(`#f_${nozzle}pump_closing`, reading, 55);
        await page.keyboard.press('Tab');
        await h.pause(300);
        if (nozzle === 'MS-2') await h.say('Sale (litres) and Amount work themselves out.', 400);
      }
      await h.say('Enter testing litres, if any, so they are not counted as sale.', 500);
      await h.type('#f_MS-1pump_testing', '5');
      await page.keyboard.press('Tab');
      await h.spot(page.locator('tr', { has: page.locator('#f_MS-1pump_sale') }).first(), 2200);
      await h.next('#new_readings');

      // ── Lube Sales ──
      await h.say('Lube Sales: oils and other products sold for cash.', 600);
      await h.tap(page.getByRole('button', { name: 'Add Lube Sales' }), 500);
      await h.pick('#cash-sale-product-0', 'ENGINE OIL 4T 1 LTR', 400);
      await h.say('Pick the product and enter the quantity. The price comes from the product list.', 400);
      await h.type('#cash-sale-qty-0', '2');
      await page.keyboard.press('Tab');
      await h.pause(1200);
      await h.next('#new_cash_sales');

      // ── Credit Sales ──
      await h.say('Credit Sales: one entry for each credit bill.', 600);
      await h.tap(page.getByRole('button', { name: 'Add credits' }), 900);
      await h.say('Enter the product, bill number, company and vehicle.', 300);
      await h.pick('#credit-product-0', 'HSD', 300);
      await h.type('#credit-billno-0', '1201');
      await h.pick('#credit-creditparty-0', 'SRI LAKSHMI TRANSPORTS', 500);
      await h.tap(page.locator('#credit-vehicle-0 + .select2 .select2-selection'), 400);
      await page.locator('.select2-search__field').pressSequentially('1234', { delay: 90 });
      await h.pause(500);
      await page.keyboard.press('Enter');
      await h.pause(600);
      await h.say('Enter the quantity in litres. The amount is calculated.', 300);
      await h.type('#credit-qty-0', '120');
      await page.keyboard.press('Tab');
      await h.pause(800);
      await h.tap(page.locator('.modal.show').getByRole('button', { name: 'Save' }), 1200);
      await h.say('The bill is added to the list. Add the next bill the same way.', 2400);
      await h.next('#new_credit_sales');

      // ── Digital Sales ──
      await h.say('Digital Sales: UPI, card and fleet card payments.', 600);
      await h.tap(page.getByRole('button', { name: 'Add Digital Sales' }), 500);
      await h.pick('#digital-sales-vendor-0', 'PAYTM', 300);
      await h.type('#digital-sales-amt-0', '18450');
      await page.keyboard.press('Tab');
      await h.tap(page.getByRole('button', { name: 'Add Digital Sales' }), 500);
      await h.pick('#digital-sales-vendor-1', 'CARD SWIPE', 300);
      await h.type('#digital-sales-amt-1', '6200');
      await page.keyboard.press('Tab');
      await h.say('The total is shown below the list.', 1600);
      await h.next('#new_digital_sales');

      // ── Collections (optional tab) ──
      await h.say('Collections and Employee Advance are optional tabs: you see them only if they are switched on for your bunk.', 3200);
      await h.say('Collections: payments from credit customers received during the shift.', 500);
      await h.tap(page.getByRole('button', { name: 'Add Collection' }), 500);
      await h.say('Cash or digital, the customer and the amount.', 300);
      await h.point('#credit-receipts-type-0', 700);
      await h.pick('#credit-receipts-creditparty-0', 'KAVERI ROADWAYS', 400);
      await h.type('#credit-receipts-amt-0', '15000');
      await page.keyboard.press('Tab');
      await h.say("It is added to the shift's cash, and the customer's balance comes down.", 2600);
      await h.next('#new_credit_receipts');

      // ── Employee Advance (optional tab) ──
      await h.say('Employee Advance: cash given to staff from the shift: salary advance or salary paid.', 500);
      await h.tap(page.getByRole('button', { name: 'Add Advance' }), 500);
      await page.waitForLoadState('networkidle'); // the background autosave of the last tab can redraw this row
      await h.point('#employee-advance-type-0', 900);
      await h.pick('#employee-advance-employee-0', 'RAJESH P', 400);
      // The amount has been wiped once in a while (an autosave redraw just after typing): type it again if so.
      for (let i = 0; i < 3; i++) {
        await h.type('#employee-advance-amt-0', '500');
        await page.waitForLoadState('networkidle');
        await h.pause(400);
        if (await page.locator('#employee-advance-amt-0').inputValue() === '500') break;
        console.log('  employee advance amount was cleared; typing it again');
      }
      await page.keyboard.press('Tab');
      await h.say("It is taken out of the shift's cash and goes to the employee's ledger.", 2600);
      await h.next('#new_employee_advance');

      // ── Expenses ──
      await h.say('Expenses: money paid out of the cash during the shift.', 600);
      await h.tap(page.getByRole('button', { name: 'Add new expense' }), 500);
      await h.pick('#exp-expense-0', 'Tea', 400);
      await h.say('The usual amount is filled in. Change it if needed.', 1800);
      await h.next('#new_expenses');

      // ── Cash Count ──
      // The draft is saved by now, so the DB knows how much cash the shift should hand over.
      const closingId = await page.inputValue('#closing_hiddenId');
      const db = await betaDb();
      const [[{ x }]] = await db.query('SELECT calculate_exshortage(?) AS x', [closingId]);
      await db.end();
      const notes = cashInNotes(Math.max(0, Math.floor(-Number(x))));
      await h.say('Cash Count: count the cash being handed over.', 600);
      await h.say('Enter how many of each note and coin.', 300);
      for (const [n, cnt] of Object.entries(notes).sort((a, b) => b[0] - a[0])) {
        if (!cnt) continue;
        await h.type(`#denom-${n}-cnt`, String(cnt), 90);
        await page.keyboard.press('Tab');
        await h.pause(200);
      }
      // An autosave redraw can wipe a count just after it is typed (2026-11-30: the 500s, shortage Rs 2.5 L): retype.
      for (let round = 0; round < 3; round++) {
        await page.waitForLoadState('networkidle');
        await h.pause(300);
        let wiped = 0;
        for (const [n, cnt] of Object.entries(notes).sort((a, b) => b[0] - a[0])) {
          if (!cnt || await page.locator(`#denom-${n}-cnt`).inputValue() === String(cnt)) continue;
          wiped++;
          console.log(`  cash count for ${n} was cleared; typing it again`);
          await h.type(`#denom-${n}-cnt`, String(cnt), 90);
          await page.keyboard.press('Tab');
          await h.pause(200);
        }
        if (!wiped) break;
      }
      await h.say('The total is worked out for you.', 1200);
      await h.spot('#denominations_total', 1800, { z: 2 });
      await h.next('#new_denoms');
      // A bad take (a wiped entry) shows a big shortage: stop rather than make a video of it.
      {
        const db2 = await betaDb();
        const [[{ x: after }]] = await db2.query('SELECT calculate_exshortage(?) AS x', [closingId]);
        await db2.end();
        if (Math.abs(Number(after)) > 10) throw new Error(`Excess/shortage is ${after} after Cash Count: an entry was lost, record again`);
      }

      // ── Summary and Close ──
      await h.top(300);
      await h.say('Summary: the whole shift on one page. Check it before closing.', 2600);
      await h.say('Excess / Shortage compares the cash counted with what was due.', 2400);
      await h.spot('#excess_storage', 2400, { z: 2 });
      // Owner 2026-11-30: show that the working is there (a quick look is enough), and the Shift Summary PDF.
      await h.say('Click the figure to see how it was worked out.', 500);
      await h.tap(page.locator('a:has(#excess_storage)'), 0);
      await page.locator('#exShortBreakdownModalBody table').waitFor({ timeout: 30000 });
      await h.pause(500);
      await h.say('Sales and collections, less what did not come in as cash, against the cash counted.', 300);
      // Owner: scroll the popup so the working is seen down to the result.
      const scrollBreakdown = (to) => page.evaluate((y) => {
        const b = document.getElementById('exShortBreakdownModalBody');
        b.scrollTo({ top: y < 0 ? b.scrollHeight : y, behavior: 'smooth' });
      }, to);
      for (let i = 1; i <= 3; i++) {
        await page.evaluate((k) => {
          const b = document.getElementById('exShortBreakdownModalBody');
          b.scrollTo({ top: (b.scrollHeight - b.clientHeight) * k / 3, behavior: 'smooth' });
        }, i);
        await h.pause(1400);
      }
      await h.say('At the bottom: the cash counted, and the excess or shortage.', 3200);
      await scrollBreakdown(0);
      await h.pause(500);
      await h.tap('#exShortBreakdownModal .modal-footer .btn-secondary', 700);
      await h.scrollBy(420, 1400);
      await h.say('Sales, credit, digital, expenses and cash, all in one place.', 2200);
      await h.top(600);
      await h.say('To send the shift to the owner, click Download PDF.', 500);
      await h.tap('#shiftSummaryPdfLink', 300, { noClick: true }); // it opens a new tab: fetch the same PDF instead
      const sumDir = path.join(OUT, 'shift-summary-pdf');
      fs.mkdirSync(sumDir, { recursive: true });
      const sumPdf = path.join(sumDir, 'shift-summary.pdf');
      const res = await h.skip(page.request.get(`${BASE}/closing/${closingId}/summary-pdf`, { timeout: 120000 }));
      if (!res.ok()) throw new Error(`Shift Summary PDF: HTTP ${res.status()}`);
      fs.writeFileSync(sumPdf, await res.body());
      execFileSync(process.env.PDFTOPPM_PATH || 'pdftoppm', ['-png', '-r', '110', '-f', '1', '-l', '1', '-singlefile', sumPdf, path.join(sumDir, 'page1')]);
      await h.showDoc(path.join(sumDir, 'page1.png'), 'Shift Summary PDF', [
        'The Shift Summary: readings, sales, credit, digital, expenses and the excess or shortage, on one page.',
        'Share it on WhatsApp, or print it.']);
      await h.scrollBy(1320, 1400);
      await h.say('When everything is right, click CLOSE.', 600);
      const close = page.getByRole('button', { name: /CLOSE/ });
      await h.tap(close, 300, { noClick: true });
      await page.evaluate(() => window.__vConfirm('Please confirm if you want to freeze the closing?', location.host.replace(/^beta\./, '')));
      await h.say('Confirm with OK. A closed shift can no longer be edited.', 1600);
      await h.tap('#__vconfirm button.ok', 300, { noClick: true });
      await page.evaluate(() => { document.getElementById('__vconfirm').remove(); window.confirm = () => true; });
      await close.click();
      await page.waitForURL(/\/home/, { timeout: 30000 });
      await page.waitForLoadState('networkidle');
      await h.pause(600);
      await h.say('Done. The shift is listed as Closed, with its shortage or excess.', 2400);
      await h.spot(page.locator('tr', { hasText: 'ARUN KUMAR' }).first(), 2400);
      await h.say("Its closing readings become the next shift's opening readings.", 3000);
      await h.say('PetroMath: every shift, accounted for.', 2200);
    },
  },

  // Recorded at the beta training station (MUE, renamed by the beta refresh) for a full month of real-looking books.
  // Run node training-login.js first. ACCT_MONTH's accounting is deleted before recording, so it starts from nothing.
  // January 2026 (FY 25-26): the owner's choice of a typical month, net profit about Rs 2.1 L after stock adjustment.
  accounting: {
    title: 'Create the accounts and read the Profit & Loss',
    user: 'training',
    async prepare(request) {
      const { y, m } = ACCT_MONTH;
      const range = {
        from_date: new Date(Date.UTC(y, m - 1, 1)).toISOString().slice(0, 10),
        to_date: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10),
      };
      const r = await request.post(`${BASE}/gl/api/delete-accounting`, { data: { ...range, include_manual: 0, confirm: 'DELETE' } });
      const j = await r.json();
      if (!j.success) throw new Error(`Could not clear the month's accounting: ${j.error}`);
      console.log(`  cleared ${range.from_date}..${range.to_date}: ${j.headers} vouchers, ${j.events} events`);
    },
    async run(h, page) {
      await h.go('/home');
      await h.begin();
      await h.say('PetroMath writes your accounts from your daily work: shifts, bills, invoices and bank lines.', 3000);
      await h.say("Each month, the owner (Admin) runs two steps. Open Accounting, then GL Control.", 600);
      await h.tap(page.locator('.sidebar .menu-section-title', { hasText: /accounting/i }).first(), 700);
      await h.tap('.sidebar a[href="/gl/control"]', 0);
      await page.waitForURL(/\/gl\/control/);
      await page.waitForLoadState('networkidle');
      await h.pause(500);

      // Step 1: Generate Events
      await h.say('Step 1: Generate Events.', 500);
      await h.tap('#tab-generate', 600);
      await h.say(`Choose the month. Here, ${ACCT_MONTH.label}.`, 300);
      await pickMonth(h, 'ge', 900);
      await h.say('Click Generate Missing Events.', 300);
      await h.tap('#btnGenerate', 0);
      await page.locator('#geResult').waitFor({ state: 'visible', timeout: 120000 });
      await page.waitForLoadState('networkidle');
      await h.pause(400);
      await h.say("Every sale, receipt, invoice and bank line of the month is queued for the accounts.", 2600);
      await h.spot('#geResultBody', 2600);

      // The queue
      await h.say('Events Monitor shows the queue.', 300);
      await h.tap('#tab-events', 500);
      await pickMonth(h, 'ev', 500);
      await h.tap('#btnLoadEvents', 0);
      await page.locator('#eventsTableWrap').waitFor({ state: 'visible', timeout: 60000 });
      await h.pause(500);
      await h.say('All of them are waiting (Unprocessed).', 300);
      await h.point('#summaryCards', 2200);
      await h.say('The eye button shows the transaction behind any event.', 300);
      await h.tap(page.locator('#eventsBody .btn-src-detail').first(), 0);
      await page.waitForFunction(() => !/^Source Detail$/.test(document.getElementById('srcDetailTitle').textContent), null, { timeout: 30000 });
      await h.pause(2600);
      await h.tap('#sourceDetailModal .modal-footer button', 700);

      // Step 2: Create Accounting
      await h.say('Step 2: Create Accounting.', 500);
      await h.tap('#tab-accounting', 600);
      await pickMonth(h, 'ca', 700);
      await h.say('Click Run Create Accounting.', 300);
      await h.tap('#btnRunAccounting', 0);
      await page.locator('#caResultBody', { hasText: 'Done' }).waitFor({ timeout: 300000 });
      await page.waitForLoadState('networkidle');
      await h.pause(400);
      await h.say('Done: the vouchers are written. Dates with a shift still in draft are skipped until it is closed.', 600);
      await h.point('#caResultBody', 3400);

      // Profit & Loss
      await h.say('Now open Profit & Loss.', 500);
      await h.tap('.sidebar a[href="/gl/profit-loss"]', 0);
      await page.waitForURL(/\/gl\/profit-loss/);
      await page.waitForLoadState('networkidle');
      await h.pause(400);
      await h.say(`Choose ${ACCT_MONTH.label} and click View.`, 300);
      await pickMonth(h, 'gl', 500);
      await h.tap('form[action="/gl/profit-loss"] button[type=submit]', 0);
      await page.waitForLoadState('networkidle');
      await h.pause(600);
      await h.say('Total income, total expenses, and the net profit for the month.', 2200);
      await h.spot(page.locator('.card', { hasText: /Net (Profit|Loss)/ }).first(), 2800);
      await h.say('Income: fuel and lube sales, and the dealer margin.', 300);
      await h.point('#plIncomeTable', 2600);
      await h.say('Expenses: purchases, then salary, rent, bank charges and other costs.', 300);
      await h.point('#plExpenseTable', 1400);
      await h.scrollBy(260, 1200);
      const adj = page.locator('#plExpenseTable tr', { hasText: 'Stock Adjustment' });
      if (await adj.count()) {
        await h.say('Purchases are adjusted for stock: opening + purchases − closing, so you see what was actually sold.', 3200);
        await h.spot(adj.first(), 2600);
      }

      // Drill down: OTHERS
      await h.say('Every ledger opens to the entries behind it. Click OTHERS.', 300);
      await h.tap(page.locator('#plExpenseTable a', { hasText: /^OTHERS$/ }), 0);
      await page.waitForURL(/\/gl\/ledger\?/);
      await page.waitForLoadState('networkidle');
      await h.pause(500);
      await h.say('The Ledger Report: each entry with its date, voucher and description.', 300);
      await h.point('#ledgerTable tbody', 3000);
      await h.say('Here: two stamping fee payments from the bank statement.', 2600);
      await h.say('If an entry looks wrong, correct the tag on that bank line and run Create Accounting again.', 3000);

      // Drill down: GENERAL EXPENSES
      await h.say('Back to the Profit & Loss. Now GENERAL EXPENSES.', 300);
      await page.goBack({ waitUntil: 'networkidle' });
      await h.pause(500);
      await h.tap(page.locator('#plExpenseTable a', { hasText: /^GENERAL EXPENSES$/ }), 0);
      await page.waitForURL(/\/gl\/ledger\?/);
      await page.waitForLoadState('networkidle');
      await h.pause(500);
      await h.say('The day-to-day cash spends entered in the shift closing, each with its note.', 300);
      await h.point('#ledgerTable tbody tr:nth-child(3)', 2600);
      await h.scrollBy(320, 2400);
      await h.say('So every figure in your Profit & Loss can be checked, line by line.', 3000);
      await h.say('PetroMath: your books, straight from your daily work.', 2400);
    },
  },
};

// Screencast frames -> MP4. Chrome sends a frame only when the screen changes, so each frame is held until the next one.
function toMp4(dir, frames, mp4, marks, total, outWidth = VIEW.width) {
  // Remove the cut spans (h.skip): later frames move earlier, frames inside a cut get no time.
  const cuts = (marks.cuts || []).slice().sort((x, y) => x[0] - y[0]);
  const cutTime = (t) => {
    let shift = 0;
    for (const [a, b] of cuts) {
      if (t >= b) shift += b - a;
      else if (t > a) return a - shift;
    }
    return t - shift;
  };
  frames = frames.map((f) => ({ ...f, t: cutTime(f.t) }));
  total = cutTime(total);
  marks = { ...marks, start: cutTime(marks.start) };
  const list = [];
  frames.forEach((f, i) => {
    const next = i + 1 < frames.length ? frames[i + 1].t : total;
    list.push(`file '${f.file}'`, `duration ${Math.max(0.001, next - f.t).toFixed(3)}`);
  });
  list.push(`file '${frames[frames.length - 1].file}'`);
  fs.writeFileSync(path.join(dir, 'frames.txt'), list.join('\n'));
  const start = Math.max(0, marks.start - frames[0].t);
  const voice = (marks.voice || []).map((c) => ({ ...c, at: cutTime(c.t) - frames[0].t - start })).filter((c) => c.at >= 0);
  const silent = voice.length ? path.join(dir, 'silent.mp4') : mp4;
  execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'frames.txt'),
    '-vf', `fps=30,trim=start=${start.toFixed(3)},setpts=PTS-STARTPTS,scale=${outWidth}:-2:flags=lanczos,setsar=1`, '-r', '30',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '26', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', silent]);
  if (voice.length) {
    // Lay each spoken clip at the moment its caption appeared.
    const delays = voice.map((c, i) => `[${i + 1}:a]aresample=48000,adelay=${Math.round(c.at * 1000)}:all=1[a${i}]`);
    const mix = `${voice.map((c, i) => `[a${i}]`).join('')}amix=inputs=${voice.length}:normalize=0:dropout_transition=0[a]`;
    execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-i', silent, ...voice.flatMap((c) => ['-i', c.file]),
      '-filter_complex', [...delays, mix].join(';'), '-map', '0:v', '-map', '[a]',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', mp4]);
  }
  // Poster frame for the Help page (shown before playing).
  execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-ss', '6', '-i', mp4, '-frames:v', '1', '-vf', 'scale=640:-2',
    '-q:v', '4', mp4.replace(/\.mp4$/, '.jpg')]);
}

async function record(browser, name) {
  const v = VIDEOS[name];
  const view = v.phone ? PHONE.view : VIEW;
  const scale = v.phone ? PHONE.scale : SCALE;
  const ctxOpts = { viewport: view, deviceScaleFactor: scale, locale: 'en-IN', timezoneId: 'Asia/Kolkata', acceptDownloads: true,
    ...(v.phone ? { isMobile: true, hasTouch: true, userAgent: PHONE.ua } : {}) };

  // Sign in outside the recording, unless the video shows the sign-in itself (user: 'none').
  let state;
  if (v.user !== 'none') {
    const login = await browser.newContext(ctxOpts);
    const lp = await login.newPage();
    await lp.goto(`${BASE}/login`);
    const users = { admin: process.env.DEMO_ADMIN_USER, training: process.env.TRAINING_USER || 'TRAINING-OWNER' };
    await lp.fill('#username', users[v.user] || process.env.DEMO_USER);
    await lp.fill('#pw', process.env.DEMO_PASSWORD);
    await Promise.all([lp.waitForNavigation({ timeout: 90000 }), lp.click('button[type=submit]')]);
    if (lp.url().includes('/login')) {
      throw new Error(`Sign-in failed. Run node ${v.user === 'training' ? 'training-login.js' : 'demo-location.js'} first.`);
    }
    if (v.prepare) await v.prepare(login.request);
    state = await login.storageState();
    await login.close();
  }

  const ctx = await browser.newContext({ ...ctxOpts, ...(state ? { storageState: state } : {}) });
  await ctx.addInitScript(overlayScript, !!v.phone);
  const page = await ctx.newPage();
  page.on('dialog', async (d) => { console.log(`  ${d.type()}: ${d.message()}`); await d.accept(); });
  page.on('pageerror', (e) => console.log('  page error:', e.message));

  const dir = path.join(OUT, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const frames = [];
  const cdp = await ctx.newCDPSession(page);
  const t0 = Date.now();
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    const file = `f${String(frames.length).padStart(5, '0')}.jpg`;
    fs.writeFileSync(path.join(dir, file), Buffer.from(data, 'base64'));
    frames.push({ file, t: (Date.now() - t0) / 1000 });
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', {
    format: 'jpeg', quality: 90, maxWidth: view.width * scale, maxHeight: view.height * scale,
  });
  const h = makeHelpers(page, t0);
  let ok = false;
  try {
    await v.run(h, page);
    // Let the last voice line finish before the video ends.
    await h.pause(Math.max(500, Math.round((h.marks.voiceEnd - (Date.now() - t0) / 1000) * 1000) + 500));
    ok = true;
  } finally {
    const total = (Date.now() - t0) / 1000;
    await cdp.send('Page.stopScreencast').catch(() => {});
    if (!ok) await page.screenshot({ path: path.join(OUT, `${name}-failed.png`) }).catch(() => {});
    await ctx.close();
    // --captions: a dry run that only writes the captions in the order said (to write a voice script from).
    if (ok && CAPTIONS_ONLY) {
      fs.mkdirSync(path.join(OUT, 'captions'), { recursive: true });
      fs.writeFileSync(path.join(OUT, 'captions', `${name}.json`), JSON.stringify(h.marks.said, null, 2));
      console.log(`${name}: ${h.marks.said.length} captions`);
    } else if (ok && frames.length) {
      const mp4 = path.join(PUBLIC, LANG && LANG !== 'en' ? `${name}.${LANG}.mp4` : `${name}.mp4`);
      toMp4(dir, frames, mp4, h.marks, total, v.phone ? PHONE.outWidth : VIEW.width);
      require('./brand').brand(mp4); // PetroMath logo + running timer burned in (brand.js)
      const kb = Math.round(fs.statSync(mp4).size / 1024);
      console.log(`${name}: ${mp4} (${kb} KB, ${Math.round(total - h.marks.start)} s, ${frames.length} frames)`);
    }
  }
}

(async () => {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--lang=') && a !== '--captions');
  if (!args.length || args[0] === '--list') {
    Object.entries(VIDEOS).forEach(([k, v]) => console.log(`${k}  ${v.title}`));
    return;
  }
  for (const a of args) if (!VIDEOS[a]) throw new Error(`Unknown video: ${a}`);
  if (LANG) await makeVoice(args);
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(PUBLIC, { recursive: true });
  const browser = await chromium.launch();
  try {
    for (const a of args) await record(browser, a);
    // Title-card posters (thumbnails.js) replace the plain frame toMp4 wrote.
    if (!CAPTIONS_ONLY) await require('./thumbnails').makeThumbnails(browser, args);
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
