const { app, BrowserWindow, ipcMain, dialog, desktopCapturer, session } = require('electron');
const path = require('path');
const fs   = require('fs');

function createWindow() {
  const win = new BrowserWindow({
    width: 900,
    height: 650,
    minWidth: 800,
    minHeight: 580,
    show: false,          // wait until maximized so there's no small-window flash
    frame: false,
    transparent: false,
    backgroundColor: '#0f0f13',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webviewTag: true,      // enables the <webview> in-app browser (Web Audio page)
      backgroundThrottling: false, // keep auto-duck (mic → lower music) reacting while minimized
    },
    icon: path.join(__dirname, 'endlessvoicevideo.ico'),
  });

  win.loadFile('index.html');

  // Let the in-app browser (Web Audio page) play media + read device labels so
  // it can route web audio out the VB-Cable via setSinkId. Grant the media/
  // audio-capture permissions the embedded pages ask for.
  const ALLOW_PERMS = new Set(['media', 'audioCapture', 'videoCapture', 'display-capture', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
    cb(ALLOW_PERMS.has(permission));
  });

  // Open filling the screen
  win.once('ready-to-show', () => { win.maximize(); win.show(); });

  // Auto-grant desktop audio+video capture for getDisplayMedia (no picker UI)
  // so "Record PC audio" works seamlessly. Captures the primary screen's audio.
  if (session.defaultSession.setDisplayMediaRequestHandler) {
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
      desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
        // Grant the first screen source WITH loopback audio
        callback({ video: sources[0], audio: 'loopback' });
      }).catch(() => callback({}));
    });
  }
}

ipcMain.on('window-minimize', (e) => {
  BrowserWindow.fromWebContents(e.sender).minimize();
});

ipcMain.on('window-maximize', (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  win.isMaximized() ? win.unmaximize() : win.maximize();
});

ipcMain.on('window-close', (e) => {
  BrowserWindow.fromWebContents(e.sender).close();
});

// ── Endless Desk: apply a remote peer's mouse/keyboard input ────────────────
// Coordinates arrive as 0-1 fractions of the remote screen (never pixels), so
// the two machines don't need matching resolutions or DPI scaling.
//
// Injecting real OS input needs a native module — nut.js (@nut-tree/nut-js) or
// robotjs — which isn't installed yet. Until it is, events are accepted and
// dropped: the session still works as view-only, which is the safe failure.
// Installing the module is all that's needed to light this up; the wiring on
// both sides is already done.
let _edkInput = null;
let _edkInputTried = false;
function getEdkInput() {
  if (_edkInputTried) return _edkInput;
  _edkInputTried = true;
  try {
    // eslint-disable-next-line global-require
    _edkInput = require('@nut-tree/nut-js');
  } catch (_) {
    _edkInput = null;   // view-only mode
  }
  return _edkInput;
}

ipcMain.on('edk-input', async (e, evt) => {
  const nut = getEdkInput();
  if (!nut || !evt) return;
  try {
    const { mouse, keyboard, Button, Point } = nut;
    const disp = require('electron').screen.getPrimaryDisplay().size;

    if (evt.t === 'move' || evt.t === 'down' || evt.t === 'up') {
      await mouse.setPosition(new Point(
        Math.round(evt.x * disp.width),
        Math.round(evt.y * disp.height),
      ));
    }
    const btn = evt.b === 2 ? Button.RIGHT : evt.b === 1 ? Button.MIDDLE : Button.LEFT;
    if (evt.t === 'down')  await mouse.pressButton(btn);
    if (evt.t === 'up')    await mouse.releaseButton(btn);
    if (evt.t === 'wheel') {
      if (evt.dy) await (evt.dy > 0 ? mouse.scrollDown(Math.abs(evt.dy)) : mouse.scrollUp(Math.abs(evt.dy)));
      if (evt.dx) await (evt.dx > 0 ? mouse.scrollRight(Math.abs(evt.dx)) : mouse.scrollLeft(Math.abs(evt.dx)));
    }
    if (evt.t === 'kdown' && evt.k && evt.k.length === 1) await keyboard.type(evt.k);
  } catch (_) { /* one bad event must never crash the main process */ }
});

// Which of the shareable apps are actually running right now? Returns a set of
// lowercased process names present, so the "Share PC Audio" overlay can mark
// which apps are live. Cheap `tasklist` snapshot; never throws.
ipcMain.handle('list-running-apps', async () => {
  return await new Promise((resolve) => {
    try {
      const cp = require('child_process');
      cp.execFile('tasklist', ['/fo', 'csv', '/nh'], { timeout: 4000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err || !stdout) { resolve([]); return; }
        const names = new Set();
        stdout.split(/\r?\n/).forEach(line => {
          const m = /^"([^"]+)"/.exec(line);
          if (m) names.add(m[1].toLowerCase());
        });
        resolve([...names]);
      });
    } catch (_) { resolve([]); }
  });
});

// Pick an image and return it as a compact data URI (self-contained icon)
ipcMain.handle('open-image-file', async () => {
  const result = await dialog.showOpenDialog({
    title: 'Select Icon Image',
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] }],
    properties: ['openFile'],
  });
  if (result.canceled) return null;
  const fp = result.filePaths[0];
  const ext = path.extname(fp).slice(1).toLowerCase();
  const mime = ext === 'jpg' ? 'jpeg' : ext;
  const data = fs.readFileSync(fp).toString('base64');
  return `data:image/${mime};base64,${data}`;
});

ipcMain.handle('open-audio-file', async () => {
  const result = await dialog.showOpenDialog({
    title: 'Select Audio File',
    filters: [{ name: 'Audio', extensions: ['mp3', 'wav', 'ogg', 'm4a', 'flac'] }],
    properties: ['openFile'],
  });
  if (result.canceled) return null;
  return result.filePaths[0];
});

// Save a recorded clip (ArrayBuffer) to the user's recordings folder, return its path
ipcMain.handle('save-recording', async (e, { buffer, ext }) => {
  const dir = path.join(app.getPath('userData'), 'recordings');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `rec_${Date.now()}.${ext || 'webm'}`);
  fs.writeFileSync(filePath, Buffer.from(buffer));
  return filePath;
});

// ── Screen Recorder ──────────────────────────────────────────
const SCREENREC_DIR = () => path.join(app.getPath('userData'), 'screen-recordings');

// List the monitors/screens available to capture (id + name + thumbnail)
ipcMain.handle('list-screens', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['screen'], thumbnailSize: { width: 320, height: 180 },
  });
  return sources.map(s => ({ id: s.id, name: s.name, thumb: s.thumbnail.toDataURL() }));
});

// Save a raw screen recording (webm buffer). Returns { filePath }.
ipcMain.handle('save-screenrec', async (e, { buffer, name }) => {
  const dir = SCREENREC_DIR();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const safe = (name || 'recording').replace(/[^a-z0-9 _\-]+/gi, '').trim().replace(/\s+/g, '_') || 'recording';
  let out = path.join(dir, safe + '.webm');
  if (fs.existsSync(out)) out = path.join(dir, safe + '_' + Date.now() + '.webm');
  fs.writeFileSync(out, Buffer.from(buffer));
  return { filePath: out };
});

// Edit a screen recording with ffmpeg.
// opts: { inPath, name, mode:'trim'|'cut'|'crop',
//         trimStart, trimEnd,        // trim = keep [start,end]
//         cutStart, cutEnd,          // cut  = remove [start,end], join the rest
//         crop:{x,y,w,h}|null }
ipcMain.handle('screenrec-edit', async (e, opts) => {
  const { spawn, execFile } = require('child_process');
  const ffmpeg = path.join(__dirname, 'assets', 'ffmpeg.exe');
  const dir = SCREENREC_DIR();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const safe = (opts.name || 'recording').replace(/[^a-z0-9 _\-]+/gi, '').trim().replace(/\s+/g, '_') || 'recording';
  // temp working files (preview edits) go to the OS temp dir, not the library
  let outPath;
  if (opts.temp) { outPath = path.join(app.getPath('temp'), `evv_edit_${Date.now()}.mp4`); }
  else { outPath = path.join(dir, safe + '_edited.mp4'); if (fs.existsSync(outPath)) outPath = path.join(dir, safe + '_' + Date.now() + '.mp4'); }

  // total duration of the source (for progress + cut math)
  let srcDur = 0;
  await new Promise(res => execFile(ffmpeg, ['-i', opts.inPath], (er, so, se) => {
    const m = (se || '').match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
    if (m) srcDur = (+m[1])*3600 + (+m[2])*60 + parseFloat(m[3]);
    res();
  }));

  const enc = ['-c:v','libx264','-preset','veryfast','-crf','20','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-movflags','+faststart'];
  const cropVf = (opts.crop && opts.crop.w > 10 && opts.crop.h > 10)
    ? `crop=${Math.round(opts.crop.w)}:${Math.round(opts.crop.h)}:${Math.round(opts.crop.x)}:${Math.round(opts.crop.y)},` : '';
  const evenVf = 'scale=trunc(iw/2)*2:trunc(ih/2)*2';

  let args, total;

  if (opts.mode === 'cut') {
    // Remove [cutStart, cutEnd]; keep [0,cutStart] + [cutEnd,end] and join them.
    const a = Math.max(0, +opts.cutStart || 0);
    const b = Math.min(srcDur || 1e9, +opts.cutEnd || 0);
    // build a select filter that passes time outside [a,b], then reset PTS to close the gap
    const vSel = `select='not(between(t,${a},${b}))',setpts=N/FRAME_RATE/TB,${cropVf}${evenVf}`;
    const aSel = `aselect='not(between(t,${a},${b}))',asetpts=N/SR/TB`;
    args = ['-y','-i',opts.inPath,'-vf',vSel,'-af',aSel,...enc,'-progress','pipe:1','-nostats',outPath];
    total = Math.max(0.1, (srcDur || 0) - (b - a));
  } else {
    // trim (or plain crop with full range): keep [ss, te]
    const ss = Math.max(0, +opts.trimStart || 0);
    const te = +opts.trimEnd || 0;
    args = ['-y'];
    if (ss > 0) args.push('-ss', ss.toFixed(3));
    args.push('-i', opts.inPath);
    if (te > ss) args.push('-t', (te - ss).toFixed(3));
    args.push('-vf', `${cropVf}${evenVf}`, ...enc, '-progress','pipe:1','-nostats', outPath);
    total = te > ss ? (te - ss) : (srcDur || 1);
  }

  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, args);
    let err = '';
    proc.stderr.on('data', d => { err += d; if (err.length > 8000) err = err.slice(-8000); });
    proc.stdout.on('data', d => {
      const m = d.toString().match(/out_time_ms=(\d+)/);
      if (m && total > 0) { const pct = Math.min(99, Math.round(((+m[1]/1e6)/total)*100)); try { e.sender.send('screenrec-progress', pct); } catch (_) {} }
    });
    proc.on('error', reject);
    proc.on('close', c => { if (c === 0) { try { e.sender.send('screenrec-progress', 100); } catch (_) {} resolve(); } else reject(new Error('ffmpeg: ' + err.trim().split('\n').slice(-3).join(' '))); });
  });
  return { filePath: outPath };
});

// List saved screen recordings (newest first)
ipcMain.handle('list-recordings', async () => {
  const dir = SCREENREC_DIR();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => /\.(webm|mp4)$/i.test(f))
    .map(f => { const fp = path.join(dir, f); const st = fs.statSync(fp); return { name: f, path: fp, size: st.size, mtime: st.mtimeMs }; })
    .sort((a, b) => b.mtime - a.mtime);
});

ipcMain.handle('delete-recording', async (e, filePath) => {
  try {
    // allow deleting library recordings + our temp working-edit files only
    const ok = filePath && fs.existsSync(filePath) &&
      (filePath.includes('screen-recordings') || /[\\/]evv_edit_\d+\.mp4$/i.test(filePath));
    if (ok) fs.unlinkSync(filePath);
    return true;
  } catch (_) { return false; }
});

// ── Text To Speech AI (FakeYou) ──────────────────────────────
// Uses node's built-in https so it works from the main process (no CORS).
function httpsJson(url, opts, bodyObj) {
  return new Promise((resolve, reject) => {
    const https = require('https');
    const u = new URL(url);
    const data = bodyObj ? JSON.stringify(bodyObj) : null;
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: (opts && opts.method) || 'GET',
      headers: Object.assign({ 'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 EndlessVoice',
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) }, (opts && opts.headers) || {}),
    }, res => {
      let buf = '';
      res.on('data', d => buf += d);
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (err) { reject(new Error('bad JSON from ' + url)); } });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(new Error('timeout')); });
    if (data) req.write(data);
    req.end();
  });
}

// Search Fish Audio's public voice library (no key needed to browse).
// Returns [{ token, title, lang }]. `query` filters by title.
ipcMain.handle('tts-voices', async (e, query) => {
  const q = (query || '').trim();
  const url = 'https://api.fish.audio/model?page_size=60&page_number=1&sort_by=task_count'
            + (q ? '&title=' + encodeURIComponent(q) : '');
  const j = await httpsJson(url, { headers: { 'Accept': 'application/json' } });
  if (!j || !j.items) throw new Error('Could not load voices');
  return j.items.map(m => ({ token: m._id, title: m.title || 'Voice', lang: (m.languages && m.languages[0]) || '' }));
});

// Generate speech via Fish Audio S2.1 Pro (free). Needs a free API key.
// Downloads the mp3 locally and returns its path.
ipcMain.handle('tts-generate', async (e, { text, voiceToken, apiKey, voiceTitle }) => {
  if (!apiKey) throw new Error('Add your free Fish Audio API key (fish.audio/app/api-keys)');
  try { e.sender.send('tts-progress', 20, 'started'); } catch (_) {}

  const dir = path.join(app.getPath('userData'), 'tts-clips');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  // Build a readable filename: "<voice> - <first few words>" (safe chars only)
  const clean = s => String(s || '').replace(/[^a-z0-9 ]+/gi, '').replace(/\s+/g, ' ').trim();
  const voicePart = clean(voiceTitle).slice(0, 24) || 'Voice';
  const words = clean(text).split(' ').filter(Boolean).slice(0, 5).join(' ');
  const wordPart = words ? ' - ' + words.slice(0, 40) : '';
  let base = (voicePart + wordPart).replace(/\s+/g, '_') || 'tts';
  // guarantee uniqueness so two clips never collide
  let outPath = path.join(dir, base + '.mp3');
  if (fs.existsSync(outPath)) outPath = path.join(dir, base + '_' + Date.now() + '.mp3');

  await new Promise((resolve, reject) => {
    const https = require('https');
    const payload = JSON.stringify({ text, reference_id: voiceToken, format: 'mp3' });
    const req = https.request({
      hostname: 'api.fish.audio', path: '/v1/tts', method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
        'model': 's2.1-pro-free',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, res => {
      if (res.statusCode !== 200) {
        let err = '';
        res.on('data', d => err += d);
        res.on('end', () => reject(new Error('Fish Audio error ' + res.statusCode + ': ' + err.slice(0, 200))));
        return;
      }
      const file = fs.createWriteStream(outPath);
      let got = 0;
      res.on('data', () => { got += 1; if (got % 15 === 0) { try { e.sender.send('tts-progress', Math.min(90, 30 + got), 'started'); } catch (_) {} } });
      res.pipe(file);
      file.on('finish', () => file.close(resolve));
      file.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(60000, () => req.destroy(new Error('timeout')));
    req.write(payload);
    req.end();
  });

  try { e.sender.send('tts-progress', 100, 'complete_success'); } catch (_) {}
  return { filePath: outPath };
});

// Voice dictation: transcribe a recorded audio blob (webm) to text via Groq's
// free OpenAI-compatible Whisper endpoint. Returns { text } or { error }.
ipcMain.handle('stt-transcribe', async (e, { buffer, apiKey }) => {
  const key = (apiKey || '').trim();
  if (!key) return { error: 'Add your free speech-to-text key first.' };
  const audio = Buffer.from(buffer);
  if (!audio.length) return { error: 'No audio captured — try again.' };

  // Build a multipart/form-data body by hand (no extra deps).
  const https = require('https');
  const boundary = '----EndlessSTT' + Date.now().toString(16);
  const CRLF = '\r\n';
  const parts = [];
  const field = (name, value) =>
    Buffer.from(`--${boundary}${CRLF}Content-Disposition: form-data; name="${name}"${CRLF}${CRLF}${value}${CRLF}`);
  parts.push(field('model', 'whisper-large-v3-turbo'));
  parts.push(field('response_format', 'text'));
  parts.push(field('temperature', '0'));
  // the audio file part
  parts.push(Buffer.from(
    `--${boundary}${CRLF}Content-Disposition: form-data; name="file"; filename="speech.webm"${CRLF}Content-Type: audio/webm${CRLF}${CRLF}`));
  parts.push(audio);
  parts.push(Buffer.from(CRLF + `--${boundary}--${CRLF}`));
  const body = Buffer.concat(parts);

  return await new Promise((resolve) => {
    const req = https.request({
      hostname: 'api.groq.com', path: '/openai/v1/audio/transcriptions', method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + key,
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': body.length,
      },
    }, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        if (res.statusCode === 200) {
          // response_format=text returns the raw transcript string
          resolve({ text: data.trim() });
        } else {
          let msg = 'Speech service error ' + res.statusCode;
          try { const j = JSON.parse(data); if (j.error && j.error.message) msg = j.error.message; } catch (_) {}
          if (res.statusCode === 401) msg = 'Invalid speech key — get a free one at console.groq.com/keys';
          resolve({ error: msg });
        }
      });
    });
    req.on('error', err => resolve({ error: err.message }));
    req.setTimeout(60000, () => req.destroy(new Error('timeout')));
    req.write(body);
    req.end();
  });
});

// Download YouTube audio using bundled yt-dlp.exe (no external API needed)
// Returns { title, thumbnail, filePath, duration } on success.
ipcMain.handle('yt-fetch', async (e, videoUrl) => {
  const { execFile } = require('child_process');
  const ytdlp = path.join(__dirname, 'assets', 'yt-dlp.exe');
  const outDir = path.join(app.getPath('userData'), 'yt-downloads');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  // Step 1: get video metadata (title, thumbnail, duration) without downloading
  const info = await new Promise((resolve, reject) => {
    execFile(ytdlp, [
      '--dump-json', '--no-playlist', '--no-warnings',
      videoUrl
    ], { timeout: 30000 }, (err, stdout, stderr) => {
      if (err) { reject(new Error(stderr.trim() || err.message)); return; }
      const line = stdout.split('\n').find(l => l.trim().startsWith('{'));
      if (!line) { reject(new Error('No info returned')); return; }
      try { resolve(JSON.parse(line)); }
      catch (_) { reject(new Error('JSON parse failed')); }
    });
  });

  const videoId   = info.id || ('yt_' + Date.now());
  const outPath   = path.join(outDir, videoId + '.m4a');

  // Step 2: download best audio as m4a (Chromium plays m4a natively — no ffmpeg needed)
  await new Promise((resolve, reject) => {
    execFile(ytdlp, [
      '-f', 'bestaudio[ext=m4a]/bestaudio',
      '--no-playlist', '--no-warnings',
      '-o', outPath,
      videoUrl
    ], { timeout: 120000 }, (err, stdout, stderr) => {
      if (err) { reject(new Error(stderr.trim() || err.message)); return; }
      resolve();
    });
  });

  // Duration as mm:ss string
  const dur = info.duration ? `${Math.floor(info.duration/60)}:${String(info.duration%60).padStart(2,'0')}` : '';

  return {
    title:     info.title     || 'Unknown',
    thumbnail: info.thumbnail || '',
    filePath:  outPath,
    duration:  dur,
  };
});

// ── Music Over Video: pick a video file, return its path ──────
ipcMain.handle('open-video-file', async () => {
  const result = await dialog.showOpenDialog({
    title: 'Select Video',
    filters: [{ name: 'Video', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v'] }],
    properties: ['openFile'],
  });
  if (result.canceled) return null;
  return result.filePaths[0];
});

// Video Editor "Add Video Or Pic" — accepts a video OR an image. Returns the
// file PATH (ffmpeg needs a real path for images too: -loop 1 -i pic) plus the
// detected kind so the renderer can treat images as stretchable slideshow clips.
ipcMain.handle('open-video-or-image-file', async () => {
  const IMG = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'];
  const VID = ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v'];
  const result = await dialog.showOpenDialog({
    title: 'Select Video or Picture',
    filters: [
      { name: 'Video or Picture', extensions: VID.concat(IMG) },
      { name: 'Video', extensions: VID },
      { name: 'Pictures', extensions: IMG },
    ],
    properties: ['openFile'],
  });
  if (result.canceled) return null;
  const fp = result.filePaths[0];
  const ext = path.extname(fp).slice(1).toLowerCase();
  return { path: fp, kind: IMG.includes(ext) ? 'image' : 'video' };
});

// ── Video Editor: render multi-clip timeline with ffmpeg ──────
// opts: {
//   videoClips:  [{ path, trimStart, clipDur }, ...]   (played in order)
//   transitions: [{ type, dur }, ...]                  (length = clips-1; type 'none' = hard cut)
//   audioClips:  [{ path, placeAt, trimStart, clipDur }, ...]  (overlaid music)
//   keepVideoAudio (bool), musicVolume (0..2),
//   height (720/1080/1440/2160), outName
// }
// Reports progress on 'mov-progress'. Returns { filePath }.
ipcMain.handle('mov-render', async (e, opts) => {
  const { spawn } = require('child_process');
  const ffmpeg = path.join(__dirname, 'assets', 'ffmpeg.exe');
  const outDir = path.join(app.getPath('userData'), 'video-editor');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const safeName = (opts.outName || 'video').replace(/[^a-z0-9_\-]+/gi, '_').slice(0, 60);
  const outPath  = path.join(outDir, `${safeName}_${Date.now()}.mp4`);

  const clips  = (opts.videoClips || []).map(c => ({
    path: c.path,
    isImage:   !!c.isImage,
    trimStart: c.isImage ? 0 : Math.max(0, +c.trimStart || 0),
    clipDur:   Math.max(0.1, +c.clipDur || 0.1),
    speed:     c.isImage ? 1 : Math.max(0.1, Math.min(4, +c.speed || 1)),
    fadeIn:    !!c.fadeIn,
    fadeOut:   !!c.fadeOut,
    mute:      (c.mute && c.mute.end > c.mute.start) ? { start: Math.max(0, +c.mute.start), end: Math.max(0, +c.mute.end) } : null,
  }));
  if (!clips.length) throw new Error('No video clips');
  const trans  = (opts.transitions || []).map(t => ({ type: t.type || 'none', dur: Math.max(0.1, +t.dur || 1) }));
  const aClips = (opts.audioClips || []).map(c => ({
    path: c.path,
    placeAt:   Math.max(0, +c.placeAt || 0),
    trimStart: Math.max(0, +c.trimStart || 0),
    clipDur:   Math.max(0.1, +c.clipDur || 0.1),
    fadeIn:    !!c.fadeIn,
    fadeOut:   !!c.fadeOut,
  }));
  const effects = (opts.effects || []).map(e => ({
    type: e.type || '',
    placeAt: Math.max(0, +e.placeAt || 0),
    dur:     Math.max(0.1, +e.dur || 0.1),
  }));
  const texts = (opts.texts || []).map(t => ({
    text: String(t.text == null ? '' : t.text),
    fontFile: t.fontFile || 'arial.ttf',
    size: Math.max(8, +t.size || 56),
    color: /^#[0-9a-f]{6}$/i.test(t.color) ? t.color : '#ffffff',
    outline: !!t.outline,
    neon: !!t.neon,
    anim: t.anim || 'none',
    xN: Math.max(0, Math.min(1, +t.xN || 0.5)),
    yN: Math.max(0, Math.min(1, +t.yN || 0.5)),
    placeAt: Math.max(0, +t.placeAt || 0),
    dur: Math.max(0.1, +t.dur || 0.1),
  }));
  // Shapes are pre-rasterized to PNGs by the renderer (shapesExport(), same
  // pattern as the Frame & Fill background) so circles/arrows are pixel-exact
  // with the preview instead of approximated with ffmpeg primitives.
  const shapes = (opts.shapes || [])
    .filter(s => s.pngPath && fs.existsSync(s.pngPath))
    .map(s => ({
      pngPath: s.pngPath,
      pngW: Math.max(1, +s.pngW || 1),
      pngH: Math.max(1, +s.pngH || 1),
      pad: Math.max(0, +s.pad || 0),
      anim: s.anim || 'none',
      xN: Math.max(0, Math.min(1, +s.xN || 0.35)),
      yN: Math.max(0, Math.min(1, +s.yN || 0.35)),
      wN: Math.max(0.02, Math.min(1, +s.wN || 0.3)),
      hN: Math.max(0.02, Math.min(1, +s.hN || 0.3)),
      placeAt: Math.max(0, +s.placeAt || 0),
      dur: Math.max(0.1, +s.dur || 0.1),
    }));
  // Vertical Text clips — same pre-rasterized-PNG treatment as shapes, since
  // ffmpeg's drawtext can't rotate. xN/yN here are the box's CENTER (matching
  // the preview's translate(-50%,-50%) anchor), unlike shapes' top-left anchor.
  const verticalTexts = (opts.verticalTexts || [])
    .filter(t => t.pngPath && fs.existsSync(t.pngPath))
    .map(t => ({
      pngPath: t.pngPath,
      pngW: Math.max(1, +t.pngW || 1),
      pngH: Math.max(1, +t.pngH || 1),
      anim: t.anim || 'none',
      xN: Math.max(0, Math.min(1, +t.xN || 0.5)),
      yN: Math.max(0, Math.min(1, +t.yN || 0.5)),
      placeAt: Math.max(0, +t.placeAt || 0),
      dur: Math.max(0.1, +t.dur || 0.1),
    }));
  const keepVid  = !!opts.keepVideoAudio;
  const musicVol = (opts.musicVolume == null) ? 1 : Math.max(0, Math.min(2, +opts.musicVolume));
  const res      = [720, 1080, 1440, 2160].includes(+opts.height) ? +opts.height : 1080;
  const vertical = !!opts.vertical;
  // Landscape 16:9 → res is the height; Vertical 9:16 → res is the width (long
  // side stays the chosen resolution). W = width, height = height of the canvas.
  const W      = vertical ? res : Math.round(res * 16 / 9 / 2) * 2;
  const height = vertical ? Math.round(res * 16 / 9 / 2) * 2 : res;
  const FPS = 30;

  // ── Frame & Fill: the video sits on a colored/gradient/neon panel. `boxW/boxH`
  //    are the video's rectangle as a fraction of the 16:9 frame; bgPath is a
  //    pre-rendered PNG of the panel (null when the video fully fills the frame).
  const fr = opts.frame || {};
  const frameOn = !!(fr && fr.bgPath && !fr.fullyFills);
  const boxWf = Math.max(0.05, Math.min(1, +fr.boxW || 1));
  const boxHf = Math.max(0.05, Math.min(1, +fr.boxH || 1));
  const panXf = Math.max(-0.5, Math.min(0.5, +fr.panX || 0));
  const panYf = Math.max(-0.5, Math.min(0.5, +fr.panY || 0));

  // Inputs: every video clip, then every audio clip. Picture clips are fed as a
  // looped still capped to their on-timeline length (-loop 1 -t dur) so they
  // become a video segment of exactly that duration.
  const args = ['-y'];
  clips.forEach(c => {
    if (c.isImage) args.push('-loop', '1', '-framerate', String(FPS), '-t', c.clipDur.toFixed(3), '-i', c.path);
    else           args.push('-i', c.path);
  });
  aClips.forEach(c => { args.push('-i', c.path); });
  const aBase = clips.length; // input index where audio clips begin
  // Frame background PNG (looped still), added LAST so audio indices don't shift.
  let bgInputIdx = -1;
  if (frameOn) { bgInputIdx = clips.length + aClips.length; args.push('-loop', '1', '-i', fr.bgPath); }
  // Shape overlay PNGs (looped stills), added after the frame bg so earlier
  // audio/frame indices never shift regardless of how many shapes exist.
  const shapeInputBase = clips.length + aClips.length + (frameOn ? 1 : 0);
  shapes.forEach(s => { args.push('-loop', '1', '-i', s.pngPath); });
  // Vertical-text overlay PNGs, added after the shape PNGs — same reasoning
  // (later inputs never shift earlier indices).
  const vtextInputBase = shapeInputBase + shapes.length;
  verticalTexts.forEach(t => { args.push('-loop', '1', '-i', t.pngPath); });

  // Probe which clips actually have an audio stream (so keep-video-audio
  // doesn't crash on silent clips — we synthesize silence for those).
  const { execFile } = require('child_process');
  async function hasAudio(p) {
    return new Promise(resolve => {
      execFile(ffmpeg, ['-i', p], (err, stdout, stderr) => {
        resolve(/Stream #\d+:\d+.*Audio:/.test(stderr || ''));
      });
    });
  }
  const clipHasAudio = [];
  for (const c of clips) clipHasAudio.push(c.isImage ? false : await hasAudio(c.path));

  const fc = []; // filter_complex parts

  // effective on-timeline length of a clip after speed change
  const effOf = c => c.clipDur / (c.speed || 1);
  // build an atempo chain (atempo only accepts 0.5..2, so chain for extremes)
  function atempoChain(sp) {
    if (sp === 1) return null;
    const parts = []; let r = sp;
    while (r > 2) { parts.push('atempo=2.0'); r /= 2; }
    while (r < 0.5) { parts.push('atempo=0.5'); r /= 0.5; }
    parts.push('atempo=' + r.toFixed(4));
    return parts.join(',');
  }

  // 1) Normalize each video clip: trim, (speed), scale to fill, fps, sar, pts reset.
  //    Every clip ends up as a full W×height frame so transitions/effects/text
  //    downstream stay identical whether or not a frame panel is used.
  if (frameOn) {
    // Video box in pixels (even), centered + panned within the W×height frame.
    let bw = Math.round(W * boxWf / 2) * 2;
    let bh = Math.round(height * boxHf / 2) * 2;
    bw = Math.max(2, Math.min(W, bw)); bh = Math.max(2, Math.min(height, bh));
    const ox = Math.round(((W - bw) / 2) + panXf * W);
    const oy = Math.round(((height - bh) / 2) + panYf * height);
    const bx = Math.max(0, Math.min(W - bw, ox));
    const by = Math.max(0, Math.min(height - bh, oy));

    // Scale the panel PNG to the frame once, then split a copy per clip.
    fc.push(`[${bgInputIdx}:v]scale=${W}:${height},setsar=1,fps=${FPS},format=yuv420p[bgbase]`);
    if (clips.length === 1) {
      fc.push(`[bgbase]null[bg0]`);
    } else {
      const outs = clips.map((_, i) => `[bg${i}]`).join('');
      fc.push(`[bgbase]split=${clips.length}${outs}`);
    }
    // Vertical mode turns the whole picture on its side (90° clockwise).
    const rotF = vertical ? 'transpose=1,' : '';
    clips.forEach((c, i) => {
      const speedF = (c.speed && c.speed !== 1) ? `setpts=PTS/${c.speed},` : '';
      // cover-fit the video into the box (crop overflow), then overlay onto the panel.
      fc.push(
        `[${i}:v]trim=start=${c.trimStart}:duration=${c.clipDur},setpts=PTS-STARTPTS,${speedF}${rotF}` +
        `scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},setsar=1,fps=${FPS},format=yuv420p[pic${i}]`
      );
      // shortest=1 → the overlay ends when the finite video ends (the panel PNG
      // is a -loop 1 infinite still; without this the render hangs at ~99%).
      fc.push(`[bg${i}][pic${i}]overlay=${bx}:${by}:shortest=1:format=auto,setpts=PTS-STARTPTS,fps=${FPS},format=yuv420p[v${i}]`);
    });
  } else if (vertical) {
    // Vertical: rotate the WHOLE picture 90° and show ALL of it — fit inside the
    // tall frame (no cropping), padding any leftover space with black. The
    // left/right of the original land at the top/bottom of the vertical video.
    clips.forEach((c, i) => {
      const speedF = (c.speed && c.speed !== 1) ? `setpts=PTS/${c.speed},` : '';
      fc.push(
        `[${i}:v]trim=start=${c.trimStart}:duration=${c.clipDur},setpts=PTS-STARTPTS,${speedF}transpose=1,` +
        `scale=${W}:${height}:force_original_aspect_ratio=decrease,` +
        `pad=${W}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${FPS},format=yuv420p[v${i}]`
      );
    });
  } else {
    // Landscape, no panel: video fills the whole 16:9 frame (cover), cropping overflow.
    clips.forEach((c, i) => {
      const speedF = (c.speed && c.speed !== 1) ? `setpts=PTS/${c.speed},` : '';
      fc.push(
        `[${i}:v]trim=start=${c.trimStart}:duration=${c.clipDur},setpts=PTS-STARTPTS,${speedF}` +
        `scale=${W}:${height}:force_original_aspect_ratio=increase,crop=${W}:${height},` +
        `setsar=1,fps=${FPS},format=yuv420p[v${i}]`
      );
    });
  }

  // 2) Normalize each clip's audio (for keep-video-audio path): trim → speed →
  //    mute region → fades. Everything after atempo is in TIMELINE seconds.
  clips.forEach((c, i) => {
    const ed = effOf(c);
    const tempo = atempoChain(c.speed);
    const parts = [];
    if (clipHasAudio[i]) {
      parts.push(`atrim=start=${c.trimStart}:duration=${c.clipDur}`, 'asetpts=PTS-STARTPTS');
      if (tempo) parts.push(tempo);
    } else {
      // silence of the effective (timeline) length
      // (built from anullsrc below)
    }
    // mute region (timeline seconds within the clip)
    if (c.mute) parts.push(`volume=enable='between(t,${c.mute.start.toFixed(3)},${c.mute.end.toFixed(3)})':volume=0`);
    // fades (1s at each edge, timeline seconds)
    if (c.fadeIn)  parts.push(`afade=t=in:st=0:d=1`);
    if (c.fadeOut) parts.push(`afade=t=out:st=${Math.max(0,ed-1).toFixed(3)}:d=1`);
    parts.push('aresample=48000');

    if (clipHasAudio[i]) {
      fc.push(`[${i}:a]${parts.join(',')}[va${i}]`);
    } else {
      const silParts = [`atrim=duration=${ed.toFixed(3)}`, 'asetpts=PTS-STARTPTS'].concat(parts.filter(p=>p.startsWith('volume')||p.startsWith('afade')||p.startsWith('aresample')));
      fc.push(`anullsrc=channel_layout=stereo:sample_rate=48000,${silParts.join(',')}[va${i}]`);
    }
  });

  // 3) Chain video with xfade where a transition is set, else concat hard cuts.
  //    We process left-to-right. "vacc" = accumulated video, with running duration.
  let vcur = 'v0';
  let acc = effOf(clips[0]); // running TIMELINE duration of accumulated video
  // audio accumulation parallel to video (for keepVid). Use acrossfade on transitions.
  let acur = 'va0';

  for (let i = 1; i < clips.length; i++) {
    const t = trans[i - 1] || { type: 'none', dur: 1 };
    const nextV = `v${i}`, nextA = `va${i}`;
    if (t.type && t.type !== 'none') {
      const off = Math.max(0, acc - t.dur);
      fc.push(`[${vcur}][${nextV}]xfade=transition=${t.type}:duration=${t.dur}:offset=${off}[vx${i}]`);
      vcur = `vx${i}`;
      acc = acc + effOf(clips[i]) - t.dur;
      fc.push(`[${acur}][${nextA}]acrossfade=d=${t.dur}[ax${i}]`);
      acur = `ax${i}`;
    } else {
      fc.push(`[${vcur}][${nextV}]concat=n=2:v=1:a=0[vx${i}]`);
      vcur = `vx${i}`;
      acc = acc + effOf(clips[i]);
      fc.push(`[${acur}][${nextA}]concat=n=2:v=0:a=1[ax${i}]`);
      acur = `ax${i}`;
    }
  }
  const totalTimeline = acc;

  // 3b) EFFECTS — chain time-gated video filters onto the composited stream.
  // Each filter uses enable='between(t,a,b)' so it only affects its window.
  let vlabel = vcur;
  let fxN = 0;
  function pushFx(filterStr) {
    const out = `fx${fxN++}`;
    fc.push(`[${vlabel}]${filterStr}[${out}]`);
    vlabel = out;
  }
  effects.forEach(e => {
    const a = e.placeAt.toFixed(3), b = (e.placeAt + e.dur).toFixed(3);
    const en = `enable='between(t,${a},${b})'`;
    // local time within the effect: (t-a); progress is (t-a)/dur
    const lt = `(t-${a})`;
    const dur = e.dur.toFixed(3);
    switch (e.type) {
      case 'flash':
        pushFx(`eq=brightness=0.9*max(0\\,1-${lt}/${dur}*1.4):${en}`); break;
      case 'strobe':
        pushFx(`eq=brightness='if(lt(mod(${lt}*12\\,2)\\,1)\\,0.8\\,0)':${en}`); break;
      case 'bright':
        pushFx(`eq=brightness=0.8*sin(${lt}/${dur}*PI):${en}`); break;
      case 'dark':
        pushFx(`eq=brightness=-0.6*sin(${lt}/${dur}*PI):${en}`); break;
      case 'sepia':
        pushFx(`colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131:0:${en}`); break;
      case 'grayscale':
        pushFx(`hue=s=0:${en}`); break;
      case 'invert':
        pushFx(`negate=${en}`); break;
      case 'glitch': {
        // 1) chromatic split: red right, light-blue left (RGB-split look)
        pushFx(`chromashift=crh=5:cbh=-5:${en}`);
        // 2) SLOWER bursty hue/contrast wobble (rate 8 → ~3 hard frames/sec)
        pushFx(`hue=h='if(lt(mod(${lt}*8\\,4)\\,1)\\,55\\,0)':s=1.35:${en}`);
        pushFx(`eq=contrast='1+0.3*if(lt(mod(${lt}*8\\,4)\\,1)\\,1\\,0)':${en}`);
        // 3) white / light-blue flash blips during bursts (slower)
        pushFx(`eq=brightness='0.25*if(lt(mod(${lt}*8\\,5)\\,1)\\,1\\,0)':${en}`);
        // 4) faint fuzz/grain
        pushFx(`noise=alls=12:allf=t+u:${en}`);
        // 5) faint VHS scanlines scrolling DOWN (darken every ~4px row, offset by t)
        pushFx(`geq=lum='lum(X,Y)*(1-0.16*lt(mod(Y+T*90\\,4)\\,2))':cb='cb(X,Y)':cr='cr(X,Y)':${en}`);
        // 6) faint constant shake (padded crop, gated to the window via expr)
        const sx = `2.5*sin(t*53)*between(t,${a},${b})`;
        const sy = `1.6*cos(t*67)*between(t,${a},${b})`;
        pushFx(`pad=iw+12:ih+12:6:6,crop=w=${W}:h=${height}:x='6+(${sx})':y='6+(${sy})'`);
        break;
      }
      case 'rgbsplit':
        pushFx(`chromashift=crh=8:cbh=-8:${en}`); break;
      case 'blurpulse':
        // sigma can't go negative (or ffmpeg aborts the whole filter graph),
        // so rectify the sine wave and floor it just above 0.
        pushFx(`gblur=sigma='0.01+6*abs(sin(${lt}/${dur}*PI))':${en}`); break;
      // Geometry effects: crop doesn't support 'enable', so we bake the time
      // window into the crop expressions (identity / zoom factor 1 outside [a,b]).
      // Time-varying ZOOM: scale up per-frame (eval=frame supports t), then
      // crop a fixed centered WxH window. crop w/h fixed at init = valid.
      case 'zoomin': {
        const z = `(1+0.6*${lt}/${dur}*between(t,${a},${b}))`;
        pushFx(`scale=w='${W}*${z}':h='${height}*${z}':eval=frame,crop=${W}:${height}`);
        break;
      }
      case 'zoomout': {
        const z = `(1+0.6*(1-${lt}/${dur})*between(t,${a},${b}))`;
        pushFx(`scale=w='${W}*${z}':h='${height}*${z}':eval=frame,crop=${W}:${height}`);
        break;
      }
      case 'punch': {
        const z = `(1+0.4*sin(${lt}/${dur}*PI)*between(t,${a},${b}))`;
        pushFx(`scale=w='${W}*${z}':h='${height}*${z}':eval=frame,crop=${W}:${height}`);
        break;
      }
      case 'shake': {
        // crop x/y support per-frame t; pad first so offset never goes OOB.
        const sx = `12*sin(t*60)*between(t,${a},${b})`;
        const sy = `12*cos(t*47)*between(t,${a},${b})`;
        pushFx(`pad=iw+24:ih+24:12:12,crop=w=${W}:h=${height}:x='12+(${sx})':y='12+(${sy})'`);
        break;
      }
      case 'spin':
        pushFx(`rotate=a='${lt}/${dur}*2*PI*between(t,${a},${b})':c=black:${en}`); break;
      // effects we approximate with a generic punch-in for export
      default: break;
    }
  });

  // 3c) TEXT overlays via drawtext (one per text clip, time-gated).
  // To avoid the fragile inline-text escaping (quotes/colons/apostrophes),
  // each text is written to a UTF-8 file and referenced via textfile=.
  function ffPath(p) {
    // forward slashes + escape the drive-letter colon for filtergraph parsing
    return p.replace(/\\/g, '/').replace(/:/g, '\\:');
  }
  const tmpTextFiles = [];
  texts.forEach((tx, ti) => {
    if (!tx.text.trim()) return;
    const a = tx.placeAt.toFixed(3), b = (tx.placeAt + tx.dur).toFixed(3);
    const fontsize = Math.round(tx.size * (height / 1080)); // scale to chosen res
    let x = `(w*${tx.xN.toFixed(4)}-text_w/2)`;
    let y = `(h*${tx.yN.toFixed(4)}-text_h/2)`;

    // Animation expressions (local time lt = t - placeAt; window = [a,b])
    const d = Math.min(0.6, tx.dur / 2).toFixed(3);  // anim length (s)
    const lt = `(t-${a})`;
    const tIn  = `clip(${lt}/${d},0,1)`;             // 0→1 over first d sec
    const tOut = `clip((${b}-t)/${d},0,1)`;          // 1→0 over last d sec
    const SX = Math.round(W * 0.06);                 // slide distance (px)
    const SY = Math.round(height * 0.05);
    let alpha = '1';
    switch (tx.anim) {
      case 'fadein':     alpha = tIn; break;
      case 'fadeout':    alpha = tOut; break;
      case 'fadeinout':  alpha = `min(${tIn},${tOut})`; break;
      case 'slideup':    alpha = tIn; y = `(${y}+(1-${tIn})*${SY})`; break;
      case 'slidedown':  alpha = tIn; y = `(${y}-(1-${tIn})*${SY})`; break;
      case 'slideleft':  alpha = tIn; x = `(${x}+(1-${tIn})*${SX})`; break;
      case 'slideright': alpha = tIn; x = `(${x}-(1-${tIn})*${SX})`; break;
      case 'pop':        alpha = tIn; break;  // scale not supported per-text; fade as fallback
      case 'radial':     alpha = tIn; break;  // approximate with fade in export
      default: break;
    }

    const txtFile = path.join(outDir, `txt_${Date.now()}_${ti}.txt`);
    fs.writeFileSync(txtFile, tx.text, 'utf8');
    tmpTextFiles.push(txtFile);
    const fontFull = path.join('C:', 'Windows', 'Fonts', tx.fontFile);
    const alphaPart = (tx.anim && tx.anim !== 'none') ? `:alpha='${alpha}'` : '';
    // x/y are quoted because animation expressions contain commas (clip(),min())
    const common = `fontfile='${ffPath(fontFull)}':textfile='${ffPath(txtFile)}':` +
                   `fontsize=${fontsize}:x='${x}':y='${y}':line_spacing=8${alphaPart}:enable='between(t,${a},${b})'`;
    if (tx.neon) {
      // Approximate neon: stacked colored halo passes (thick → thin) then a
      // bright white core on top, all in the chosen glow color.
      const gw = Math.max(4, Math.round(fontsize / 8));
      pushFx(`drawtext=${common}:fontcolor=${tx.color}@0.35:borderw=${gw*2}:bordercolor=${tx.color}@0.25`);
      pushFx(`drawtext=${common}:fontcolor=${tx.color}@0.8:borderw=${gw}:bordercolor=${tx.color}@0.6`);
      pushFx(`drawtext=${common}:fontcolor=white:borderw=${Math.max(2, Math.round(gw/2))}:bordercolor=${tx.color}`);
    } else {
      let dt = `drawtext=${common}:fontcolor=${tx.color}`;
      if (tx.outline) dt += `:borderw=${Math.max(2, Math.round(fontsize/16))}:bordercolor=black@0.9`;
      pushFx(dt);
    }
  });

  // 3d) SHAPE overlays — each shape was pre-rasterized to a PNG by the renderer
  // (pixel-identical to the preview), composited here with overlay=, time-gated
  // the same way as text/effects. Animation (fade/slide/pop/etc.) is baked into
  // per-frame x/y position expressions plus a per-pixel alpha multiply via geq
  // (overlay= itself has no alpha= parameter like drawtext does, and
  // colorchannelmixer's gains are fixed numbers, not time expressions — geq's
  // alpha_expr is the one filter here that both reads the source alpha and
  // accepts a time expression, using T for seconds instead of the usual t).
  shapes.forEach((sh, si) => {
    const a = sh.placeAt.toFixed(3), b = (sh.placeAt + sh.dur).toFixed(3);
    // top-left pixel position of the shape's own box (excluding the PNG's glow padding)
    const boxX = `(w*${sh.xN.toFixed(4)})`;
    const boxY = `(h*${sh.yN.toFixed(4)})`;
    let x = `(${boxX}-${sh.pad})`;
    let y = `(${boxY}-${sh.pad})`;

    const d = Math.min(0.6, sh.dur / 2).toFixed(3);
    // Two parallel copies of the same ramp, because the filters involved don't
    // agree on a time variable: geq (alpha) uses capital T, while overlay's
    // x/y and scale's w/h (both eval=frame) use lowercase t. Same math, just
    // spelled for whichever filter it lands in.
    const tInG  = `clip((T-${a})/${d}\\,0\\,1)`;         // for geq (alpha)
    const tOutG = `clip((${b}-T)/${d}\\,0\\,1)`;
    const tInP  = `clip((t-${a})/${d},0,1)`;             // for overlay/scale (position/size)
    const SX = Math.round(W * 0.06);
    const SY = Math.round(height * 0.05);
    let alpha = '1', scaleExpr = null;
    switch (sh.anim) {
      case 'fadein':     alpha = tInG; break;
      case 'fadeout':    alpha = tOutG; break;
      case 'fadeinout':  alpha = `min(${tInG}\\,${tOutG})`; break;
      case 'slideup':    alpha = tInG; y = `(${y}+(1-${tInP})*${SY})`; break;
      case 'slidedown':  alpha = tInG; y = `(${y}-(1-${tInP})*${SY})`; break;
      case 'slideleft':  alpha = tInG; x = `(${x}+(1-${tInP})*${SX})`; break;
      case 'slideright': alpha = tInG; x = `(${x}-(1-${tInP})*${SX})`; break;
      case 'pop':        alpha = tInG; scaleExpr = `(0.4+${tInP}*0.6)`; break;   // grows in, anchored at center
      case 'radial':     alpha = tInG; break;  // no clip-path primitive on overlay; approximate with fade
      default: break;
    }

    const idx = shapeInputBase + si;
    const en = `enable='between(t,${a},${b})'`;
    let branch = `[${idx}:v]format=rgba`;
    if (sh.anim && sh.anim !== 'none') {
      // geq's per-pixel expressions need commas escaped (filtergraph delimiter);
      // pass color/luma planes through unchanged, only touch the alpha plane.
      branch += `,geq=lum='p(X\\,Y)':cb='cb(X\\,Y)':cr='cr(X\\,Y)':a='alpha(X\\,Y)*(${alpha})'`;
    }
    if (scaleExpr) {
      // scale around the box's own center: grow/shrink the PNG, then re-center
      // the position offset so it expands from the middle rather than the corner.
      // (overlay=x:y expressions see the scaled frame's own size as overlay_w/overlay_h,
      // NOT iw/ih — iw/ih are only valid inside the scale= filter itself.)
      branch += `,scale=w='trunc(iw*${scaleExpr}/2)*2':h='trunc(ih*${scaleExpr}/2)*2':eval=frame`;
      x = `(${boxX}-${sh.pad}-(overlay_w-${sh.pngW})/2)`;
      y = `(${boxY}-${sh.pad}-(overlay_h-${sh.pngH})/2)`;
    }
    const prepped = `shpin${si}`;
    fc.push(`${branch}[${prepped}]`);
    // overlay= takes two inputs, so this is chained onto vlabel by hand
    // (pushFx only supports single-input filters).
    const out = `fx${fxN++}`;
    fc.push(`[${vlabel}][${prepped}]overlay=x='${x}':y='${y}':${en}[${out}]`);
    vlabel = out;
  });

  // 3e) VERTICAL TEXT overlays — same pre-rasterized-PNG + overlay= technique
  // as shapes above (rotation is already baked into the pixels), just
  // center-anchored (xN/yN = the box's center, matching the CSS preview's
  // translate(-50%,-50%)) instead of shapes' top-left anchor.
  verticalTexts.forEach((vt, vi) => {
    const a = vt.placeAt.toFixed(3), b = (vt.placeAt + vt.dur).toFixed(3);
    let x = `(w*${vt.xN.toFixed(4)}-${vt.pngW}/2)`;
    let y = `(h*${vt.yN.toFixed(4)}-${vt.pngH}/2)`;

    const d = Math.min(0.6, vt.dur / 2).toFixed(3);
    const tInG  = `clip((T-${a})/${d}\\,0\\,1)`;
    const tOutG = `clip((${b}-T)/${d}\\,0\\,1)`;
    const tInP  = `clip((t-${a})/${d},0,1)`;
    const SX = Math.round(W * 0.06);
    const SY = Math.round(height * 0.05);
    let alpha = '1';
    switch (vt.anim) {
      case 'fadein':     alpha = tInG; break;
      case 'fadeout':    alpha = tOutG; break;
      case 'fadeinout':  alpha = `min(${tInG}\\,${tOutG})`; break;
      case 'slideup':    alpha = tInG; y = `(${y}+(1-${tInP})*${SY})`; break;
      case 'slidedown':  alpha = tInG; y = `(${y}-(1-${tInP})*${SY})`; break;
      case 'slideleft':  alpha = tInG; x = `(${x}+(1-${tInP})*${SX})`; break;
      case 'slideright': alpha = tInG; x = `(${x}-(1-${tInP})*${SX})`; break;
      // pop/radial fall back to a plain fade here, same as text/shapes export
      // (no scale/clip-path primitive on overlay=).
      case 'pop':        alpha = tInG; break;
      case 'radial':     alpha = tInG; break;
      default: break;
    }

    const idx = vtextInputBase + vi;
    const en = `enable='between(t,${a},${b})'`;
    let branch = `[${idx}:v]format=rgba`;
    if (vt.anim && vt.anim !== 'none') {
      branch += `,geq=lum='p(X\\,Y)':cb='cb(X\\,Y)':cr='cr(X\\,Y)':a='alpha(X\\,Y)*(${alpha})'`;
    }
    const prepped = `vtin${vi}`;
    fc.push(`${branch}[${prepped}]`);
    const out = `fx${fxN++}`;
    fc.push(`[${vlabel}][${prepped}]overlay=x='${x}':y='${y}':${en}[${out}]`);
    vlabel = out;
  });

  fc.push(`[${vlabel}]format=yuv420p[vout]`);

  // 4) Build audio: base = video audio (if kept) else silence; then mix in music.
  const audioLabels = [];
  if (keepVid) {
    audioLabels.push(`[${acur}]`);
  }
  aClips.forEach((c, k) => {
    const idx = aBase + k;
    const delayMs = Math.round(c.placeAt * 1000);
    // Fade length: 1.5s, but never more than half the clip's own duration so
    // a short music clip doesn't get swallowed by the fade(s).
    const fadeLen = Math.min(1.5, c.clipDur / 2);
    let fadePart = '';
    if (c.fadeIn)  fadePart += `,afade=type=in:start_time=0:duration=${fadeLen.toFixed(3)}`;
    if (c.fadeOut) fadePart += `,afade=type=out:start_time=${(c.clipDur - fadeLen).toFixed(3)}:duration=${fadeLen.toFixed(3)}`;
    fc.push(
      `[${idx}:a]atrim=start=${c.trimStart}:duration=${c.clipDur},asetpts=PTS-STARTPTS,` +
      `volume=${musicVol}${fadePart},adelay=${delayMs}|${delayMs}[m${k}]`
    );
    audioLabels.push(`[m${k}]`);
  });

  let aoutLabel = null;
  if (audioLabels.length === 1) {
    // single source — but may need to be relabeled
    if (keepVid && aClips.length === 0) {
      aoutLabel = acur;
    } else {
      fc.push(`${audioLabels[0]}aresample=48000[aout]`);
      aoutLabel = 'aout';
    }
  } else if (audioLabels.length > 1) {
    fc.push(`${audioLabels.join('')}amix=inputs=${audioLabels.length}:duration=longest:normalize=0[aout]`);
    aoutLabel = 'aout';
  }

  args.push('-filter_complex', fc.join(';'));
  args.push('-map', '[vout]');
  if (aoutLabel) args.push('-map', `[${aoutLabel}]`);
  args.push('-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(FPS));
  if (aoutLabel) { args.push('-c:a', 'aac', '-b:a', '256k'); }
  args.push('-movflags', '+faststart');
  args.push('-progress', 'pipe:1', '-nostats');
  args.push(outPath);

  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, args);
    let errBuf = '';
    proc.stderr.on('data', d => { errBuf += d.toString(); if (errBuf.length > 12000) errBuf = errBuf.slice(-12000); });
    proc.stdout.on('data', d => {
      const tm = d.toString().match(/out_time_ms=(\d+)/);
      if (tm && totalTimeline > 0) {
        const cur = (+tm[1]) / 1e6;
        const pct = Math.max(0, Math.min(99, Math.round((cur / totalTimeline) * 100)));
        try { e.sender.send('mov-progress', pct); } catch (_) {}
      }
    });
    proc.on('error', reject);
    proc.on('close', code => {
      tmpTextFiles.forEach(f => { try { fs.unlinkSync(f); } catch (_) {} });
      if (frameOn && fr.bgPath) { try { fs.unlinkSync(fr.bgPath); } catch (_) {} }
      shapes.forEach(s => { try { fs.unlinkSync(s.pngPath); } catch (_) {} });
      verticalTexts.forEach(t => { try { fs.unlinkSync(t.pngPath); } catch (_) {} });
      if (code === 0) { try { e.sender.send('mov-progress', 100); } catch (_) {} resolve(); }
      else reject(new Error('ffmpeg failed: ' + errBuf.trim().split('\n').slice(-4).join(' ')));
    });
  });

  return { filePath: outPath };
});

// ── Music Editor: mix beat + vocal(+offset) + sfx into one MP3 ──
ipcMain.handle('studio-mix', async (e, opts) => {
  const { spawn } = require('child_process');
  const ffmpeg = path.join(__dirname, 'assets', 'ffmpeg.exe');
  const outDir = path.join(app.getPath('userData'), 'studio-tracks');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${(opts.outName||'track').replace(/[^a-z0-9_\-]+/gi,'_')}_${Date.now()}.mp3`);

  // collect inputs with their timeline offsets + volumes
  const items = [];
  if (opts.beat)  items.push({ path: opts.beat.path,  placeAt: 0,                  vol: opts.beat.vol  ?? 1 });
  if (opts.vocal) items.push({ path: opts.vocal.path, placeAt: opts.vocal.placeAt ?? 0, vol: opts.vocal.vol ?? 1 });
  (opts.sfx || []).forEach(s => items.push({ path: s.path, placeAt: s.placeAt ?? 0, vol: s.vol ?? 1 }));
  if (!items.length) throw new Error('Nothing to mix');

  const args = ['-y'];
  items.forEach(it => args.push('-i', it.path));
  const fc = [];
  const labels = [];
  items.forEach((it, i) => {
    const delayMs = Math.round(Math.max(0, it.placeAt) * 1000);
    fc.push(`[${i}:a]aresample=48000,volume=${(+it.vol).toFixed(2)},adelay=${delayMs}|${delayMs}[a${i}]`);
    labels.push(`[a${i}]`);
  });
  if (labels.length === 1) fc.push(`${labels[0]}anull[aout]`);
  else fc.push(`${labels.join('')}amix=inputs=${labels.length}:duration=longest:normalize=0[aout]`);

  args.push('-filter_complex', fc.join(';'), '-map', '[aout]', '-c:a', 'libmp3lame', '-b:a', '320k',
            '-progress', 'pipe:1', '-nostats', outPath);

  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, args);
    let err = '';
    proc.stderr.on('data', d => { err += d; if (err.length>8000) err = err.slice(-8000); });
    proc.stdout.on('data', d => {
      const m = d.toString().match(/out_time_ms=(\d+)/);
      if (m) { const pct = Math.min(99, Math.round((+m[1]/1e6) / 1 * 5)); try { e.sender.send('studio-progress', Math.min(99, pct)); } catch(_){} }
    });
    proc.on('error', reject);
    proc.on('close', c => { if (c===0){ try{e.sender.send('studio-progress',100);}catch(_){} resolve(); } else reject(new Error('ffmpeg: '+err.trim().split('\n').slice(-3).join(' '))); });
  });
  return { filePath: outPath };
});

// ── Music Remixer: mix N tracks (each with its own volume) into one MP3 ──
ipcMain.handle('remix-mix', async (e, opts) => {
  const { spawn } = require('child_process');
  const ffmpeg = path.join(__dirname, 'assets', 'ffmpeg.exe');
  const outDir = path.join(app.getPath('userData'), 'remixes');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${(opts.outName||'remix').replace(/[^a-z0-9_\-]+/gi,'_')}_${Date.now()}.mp3`);

  const tracks = (opts.tracks || []).filter(t => t && t.path);
  if (!tracks.length) throw new Error('No tracks to mix');

  const args = ['-y'];
  tracks.forEach(t => args.push('-i', t.path));
  const fc = [], labels = [];
  tracks.forEach((t, i) => {
    fc.push(`[${i}:a]aresample=48000,volume=${(t.vol==null?1:+t.vol).toFixed(2)}[a${i}]`);
    labels.push(`[a${i}]`);
  });
  if (labels.length === 1) fc.push(`${labels[0]}anull[aout]`);
  else fc.push(`${labels.join('')}amix=inputs=${labels.length}:duration=longest:normalize=0[aout]`);

  args.push('-filter_complex', fc.join(';'), '-map', '[aout]', '-c:a', 'libmp3lame', '-b:a', '320k',
            '-progress', 'pipe:1', '-nostats', outPath);

  // total duration for progress = longest input
  let totalDur = 0;
  const { execFile } = require('child_process');
  for (const t of tracks) {
    await new Promise(res => execFile(ffmpeg, ['-i', t.path], (err, so, se) => {
      const m = (se||'').match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
      if (m) totalDur = Math.max(totalDur, (+m[1])*3600+(+m[2])*60+parseFloat(m[3]));
      res();
    }));
  }

  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, args);
    let err = '';
    proc.stderr.on('data', d => { err += d; if (err.length>8000) err = err.slice(-8000); });
    proc.stdout.on('data', d => {
      const m = d.toString().match(/out_time_ms=(\d+)/);
      if (m && totalDur>0) { const pct=Math.min(99,Math.round(((+m[1]/1e6)/totalDur)*100)); try{e.sender.send('remix-progress',pct);}catch(_){} }
    });
    proc.on('error', reject);
    proc.on('close', c => { if(c===0){ try{e.sender.send('remix-progress',100);}catch(_){} resolve(); } else reject(new Error('ffmpeg: '+err.trim().split('\n').slice(-3).join(' '))); });
  });
  return { filePath: outPath };
});

// ── One Song Maker: one base track + N overlay clips positioned/trimmed
// against it (placeAt/trimStart/clipDur), mixed down to one file. Same
// atrim+adelay overlay technique the Video Editor's music track export uses,
// combined with remix-mix's simpler single-output-file scaffolding above.
ipcMain.handle('onesong-mix', async (e, opts) => {
  const { spawn, execFile } = require('child_process');
  const ffmpeg = path.join(__dirname, 'assets', 'ffmpeg.exe');
  const outDir = path.join(app.getPath('userData'), 'onesong');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${(opts.outName || 'onesong').replace(/[^a-z0-9_\-]+/gi, '_')}_${Date.now()}.mp3`);

  const base = opts.base && opts.base.path ? {
    path: opts.base.path,
    placeAt: Math.max(0, +opts.base.placeAt || 0),
    vol: Math.max(0, Math.min(1.5, opts.base.vol == null ? 1 : +opts.base.vol)),
  } : null;
  if (!base) throw new Error('No base audio');
  const clips = (opts.clips || []).filter(c => c && c.path).map(c => ({
    path: c.path,
    placeAt:   Math.max(0, +c.placeAt || 0),
    trimStart: Math.max(0, +c.trimStart || 0),
    clipDur:   Math.max(0.1, +c.clipDur || 0.1),
    vol:       Math.max(0, Math.min(1.5, c.vol == null ? 1 : +c.vol)),
  }));

  const args = ['-y', '-i', base.path];
  clips.forEach(c => args.push('-i', c.path));

  const fc = [];
  // base track: same adelay treatment as an overlay clip, now that it can be
  // dragged away from t=0 too — its own volume also applies here.
  const baseDelayMs = Math.round(base.placeAt * 1000);
  fc.push(`[0:a]aresample=48000,volume=${base.vol.toFixed(2)},adelay=${baseDelayMs}|${baseDelayMs}[base]`);
  const labels = ['[base]'];
  clips.forEach((c, k) => {
    const idx = k + 1; // input 0 is the base track
    const delayMs = Math.round(c.placeAt * 1000);
    fc.push(
      `[${idx}:a]atrim=start=${c.trimStart}:duration=${c.clipDur},asetpts=PTS-STARTPTS,` +
      `aresample=48000,volume=${c.vol.toFixed(2)},adelay=${delayMs}|${delayMs}[m${k}]`
    );
    labels.push(`[m${k}]`);
  });
  // duration=longest: the output runs until whichever track finishes last —
  // the base, or any overlay clip placed past its end — matching the preview.
  if (labels.length === 1) fc.push(`${labels[0]}anull[aout]`);
  else fc.push(`${labels.join('')}amix=inputs=${labels.length}:duration=longest:normalize=0[aout]`);

  args.push('-filter_complex', fc.join(';'), '-map', '[aout]', '-c:a', 'libmp3lame', '-b:a', '320k',
            '-progress', 'pipe:1', '-nostats', outPath);

  // total duration for progress = base track's end point (placeAt+its own
  // length), or any overlay clip's end point (placeAt+clipDur), whichever
  // runs longest — no extra ffmpeg probing needed for the clips since
  // placeAt/clipDur already came from the renderer.
  let totalDur = 0;
  await new Promise(res => execFile(ffmpeg, ['-i', base.path], (err, so, se) => {
    const m = (se || '').match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
    if (m) totalDur = base.placeAt + ((+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]));
    res();
  }));
  clips.forEach(c => { totalDur = Math.max(totalDur, c.placeAt + c.clipDur); });

  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, args);
    let err = '';
    proc.stderr.on('data', d => { err += d; if (err.length > 8000) err = err.slice(-8000); });
    proc.stdout.on('data', d => {
      const m = d.toString().match(/out_time_ms=(\d+)/);
      if (m && totalDur > 0) { const pct = Math.min(99, Math.round(((+m[1] / 1e6) / totalDur) * 100)); try { e.sender.send('onesong-progress', pct); } catch (_) {} }
    });
    proc.on('error', reject);
    proc.on('close', c => { if (c === 0) { try { e.sender.send('onesong-progress', 100); } catch (_) {} resolve(); } else reject(new Error('ffmpeg: ' + err.trim().split('\n').slice(-3).join(' '))); });
  });
  return { filePath: outPath };
});

// Save an edited photo (PNG buffer) to the user's edited-photos folder
ipcMain.handle('save-photo', async (e, { buffer }) => {
  const dir = path.join(app.getPath('userData'), 'edited-photos');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `photo_${Date.now()}.png`);
  fs.writeFileSync(filePath, Buffer.from(buffer));
  return filePath;
});

// Save an AI-generated (Prompt To Image) picture, then reveal it in Explorer.
ipcMain.handle('save-generated-image', async (e, { buffer }) => {
  const dir = path.join(app.getPath('userData'), 'ai-images');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `endless_ai_${Date.now()}.jpg`);
  fs.writeFileSync(filePath, Buffer.from(buffer));
  try { require('electron').shell.showItemInFolder(filePath); } catch (_) {}
  return filePath;
});

// Write a temporary frame-background PNG (rendered by the video editor) so the
// ffmpeg export can composite the exact same panel the user saw in the preview.
// Returns the file path (caller deletes it after the render).
ipcMain.handle('mov-save-frame-bg', async (e, { buffer }) => {
  const dir = path.join(app.getPath('userData'), 'video-editor');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `framebg_${Date.now()}.png`);
  fs.writeFileSync(filePath, Buffer.from(buffer));
  return filePath;
});

// Write a temporary shape overlay PNG (rendered by the video editor, one per
// shape clip) so the ffmpeg export can composite the exact same shape the
// user saw in the preview. Returns the file path (caller deletes it after render).
let _shapePngSeq = 0;
ipcMain.handle('mov-save-shape-png', async (e, { buffer }) => {
  const dir = path.join(app.getPath('userData'), 'video-editor');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `shape_${Date.now()}_${_shapePngSeq++}.png`);
  fs.writeFileSync(filePath, Buffer.from(buffer));
  return filePath;
});

// Write a temporary rotated Vertical-Text overlay PNG (rendered by the video
// editor, one per vertical text clip) — same pattern as the shape PNGs above,
// needed because ffmpeg's drawtext has no rotation primitive.
let _textPngSeq = 0;
ipcMain.handle('mov-save-text-png', async (e, { buffer }) => {
  const dir = path.join(app.getPath('userData'), 'video-editor');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `vtext_${Date.now()}_${_textPngSeq++}.png`);
  fs.writeFileSync(filePath, Buffer.from(buffer));
  return filePath;
});

// Reveal a file in Explorer
ipcMain.handle('show-in-folder', async (e, filePath) => {
  const { shell } = require('electron');
  if (filePath && fs.existsSync(filePath)) shell.showItemInFolder(filePath);
  return true;
});

// Open the classic Windows "Sound" control panel → Recording tab so the user can
// uncheck "Listen to this device" on CABLE Output. Safe, no registry edits.
ipcMain.handle('open-sound-settings', async () => {
  if (process.platform === 'win32') {
    const { exec } = require('child_process');
    exec('control mmsys.cpl,,1', { windowsHide: true }, () => {});
  }
  return true;
});

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
