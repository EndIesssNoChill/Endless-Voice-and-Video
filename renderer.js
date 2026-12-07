const { ipcRenderer, app } = require('electron');
const path = require('path');
const fs   = require('fs');

// ─── Persistence ───────────────────────────────────────────────
// DEV_MODE: when true, anything you add (voice mods + sounds) is baked into
// presets.json which ships with the app. Set to false to lock presets and make
// all further additions personal/local only.
const DEV_MODE = false;

const SAVE_PATH    = path.join(require('os').homedir(), '.endless-soundboard.json'); // personal sounds
const MODS_PATH    = path.join(require('os').homedir(), '.endless-voicemods.json');  // personal mods
const BUILTIN_PATH = path.join(require('os').homedir(), '.endless-builtin-mods.json'); // built-in name/icon overrides

// Built-in mod label/icon overrides ({ none:{name,emoji}, robot:{...}, ... })
let builtinOverrides = {};
function saveBuiltinOverrides() {
  try { fs.writeFileSync(BUILTIN_PATH, JSON.stringify(builtinOverrides, null, 2)); } catch (_) {}
}
function loadBuiltinOverrides() {
  try { builtinOverrides = JSON.parse(fs.readFileSync(BUILTIN_PATH, 'utf8')); } catch (_) { builtinOverrides = {}; }
}
function applyBuiltinOverrides() {
  Object.entries(builtinOverrides).forEach(([mod, o]) => {
    const card = document.querySelector(`.mod-card[data-mod="${mod}"]`);
    if (!card) return;
    if (o.emoji) card.querySelector('.mod-icon').innerHTML = iconHtml(o.emoji, 'mod');
    if (o.name)  card.querySelector('.cell-name').textContent = o.name;
  });
}
const PRESETS_PATH = path.join(__dirname, 'presets.json');                            // shipped presets
const PRESET_SOUND_DIR = path.join(__dirname, 'assets', 'preset-sounds');             // bundled audio

// In-memory preset bundle: { mods: [...], sounds: [...] }
let presets = { mods: [], sounds: [] };

function loadPresetsFile() {
  try { presets = JSON.parse(fs.readFileSync(PRESETS_PATH, 'utf8')); }
  catch (_) { presets = { mods: [], sounds: [] }; }
  if (!presets.mods)   presets.mods   = [];
  if (!presets.sounds) presets.sounds = [];
}

function savePresetsFile() {
  try { fs.writeFileSync(PRESETS_PATH, JSON.stringify(presets, null, 2)); } catch (e) { console.warn('preset save failed', e); }
}

// ─── Personal (user) sounds ───────────────────────────────────
function saveSounds() {
  // Only persist NON-preset sounds to the personal file
  const data = sounds.filter(s => !s.isPreset)
    .map(({ id, name, emoji, filePath, board, ttsText, ttsVoice, ttsVoiceTitle }) =>
      ({ id, name, emoji, filePath, board: board || 'sound', ttsText, ttsVoice, ttsVoiceTitle }));
  try { fs.writeFileSync(SAVE_PATH, JSON.stringify(data, null, 2)); } catch (_) {}
}

function loadSounds() {
  // 1. Load shipped presets first (always shown, can't be deleted in non-dev)
  presets.sounds.forEach(({ id, name, emoji, file, board }) => {
    const fp = path.join(PRESET_SOUND_DIR, file);
    if (fs.existsSync(fp)) {
      sounds.push({ id, name, emoji, filePath: fp, board: board || 'sound', isPreset: true, sbCtx: null, gainNode: null, sourceNode: null, playing: false });
    }
  });
  // 2. Load personal sounds
  try {
    const data = JSON.parse(fs.readFileSync(SAVE_PATH, 'utf8'));
    data.forEach(({ id, name, emoji, filePath, board, ttsText, ttsVoice, ttsVoiceTitle }) => {
      if (/^https?:\/\//i.test(filePath) || fs.existsSync(filePath)) {
        sounds.push({ id, name, emoji, filePath, board: board || 'sound', ttsText, ttsVoice, ttsVoiceTitle, isPreset: false, sbCtx: null, gainNode: null, sourceNode: null, playing: false });
      }
    });
  } catch (_) {}
  renderSoundGrid();
}

// ─── Personal (user) voice mods ───────────────────────────────
let customMods = [];

function saveCustomMods() {
  try { fs.writeFileSync(MODS_PATH, JSON.stringify(customMods, null, 2)); } catch (_) {}
}

function loadCustomMods() {
  // 1. Preset mods first
  presets.mods.forEach(m => addModCardToGrid(m, true));
  // 2. Personal mods
  try {
    customMods = JSON.parse(fs.readFileSync(MODS_PATH, 'utf8'));
    customMods.forEach(m => addModCardToGrid(m, false));
  } catch (_) { customMods = []; }
}

// ─── Global safety net — never let an unhandled error blank the app ───
window.addEventListener('error', e => {
  console.error('Caught error:', e.error || e.message);
  const el = document.getElementById('statusText');
  if (el) el.textContent = 'Recovered from error: ' + (e.message || 'unknown');
});
window.addEventListener('unhandledrejection', e => {
  console.error('Unhandled promise rejection:', e.reason);
  const el = document.getElementById('statusText');
  if (el) el.textContent = 'Recovered: ' + (e.reason?.message || e.reason || 'async error');
});

// ─── Window controls ──────────────────────────────────────────
document.getElementById('btnMin').addEventListener('click',   () => ipcRenderer.send('window-minimize'));
document.getElementById('btnMax').addEventListener('click',   () => ipcRenderer.send('window-maximize'));
document.getElementById('btnClose').addEventListener('click', () => ipcRenderer.send('window-close'));

// "Let Others Hear My PC Audio" — flipping it ON opens the app-picker overlay
// (which remembers your last selection); the actual share starts when you hit
// Continue there. Flipping OFF stops the share.
document.getElementById('pcAudioShare').addEventListener('change', e => {
  if (e.target.checked) {
    if (window._openPcShareOverlay) window._openPcShareOverlay();
    else startPcAudioShare();            // overlay not wired for some reason — fall back
  } else {
    stopPcAudioShare();
    setPcShareUi('off', 'PC audio sharing off');
  }
});

// ─── "Share PC Audio" app-picker overlay ──────────────────────
(function initPcShareOverlay() {
  const modal    = document.getElementById('pcShareModal');
  const grid     = document.getElementById('pcShareGrid');
  const allBox   = document.getElementById('pcShareAll');
  const continueB= document.getElementById('pcShareContinue');
  const closeB   = document.getElementById('pcShareX');
  if (!modal || !grid) return;

  // Apps we can offer. `fa` = Font Awesome icon (brand logo where one exists,
  // else a clean solid icon), `color` = its neon brand color. `procs` = process
  // names to detect as running; `web:true` = a website (no process to detect).
  const APPS = [
    { id:'discord',  name:'Discord',   fa:'fa-brands fa-discord',              color:'#5865F2', procs:['discord.exe'] },
    { id:'voicemod', name:'Voicemod',  fa:'fa-solid fa-wand-magic-sparkles',   color:'#f72fb0', procs:['voicemod.exe','voicemoddesktop.exe'] },
    { id:'youtube',  name:'YouTube',   fa:'fa-brands fa-youtube',              color:'#ff2f2f', web:true },
    { id:'chrome',   name:'Chrome',    fa:'fa-brands fa-chrome',               color:'#4a90ff', procs:['chrome.exe'] },
    { id:'bing',     name:'Bing',      fa:'fa-solid fa-magnifying-glass',      color:'#19c3b2', web:true },
    { id:'brave',    name:'Brave',     fa:'fa-solid fa-shield-halved',         color:'#fb734b', procs:['brave.exe'] },
    { id:'opera',    name:'Opera',     fa:'fa-brands fa-opera',                color:'#ff384a', procs:['opera.exe','opera_gx.exe','launcher.exe'] },
    { id:'edge',     name:'Edge',      fa:'fa-brands fa-edge',                 color:'#33b5ff', procs:['msedge.exe'] },
    { id:'telegram', name:'Telegram',  fa:'fa-brands fa-telegram',             color:'#33b6ff', procs:['telegram.exe'] },
    { id:'gamebar',  name:'Game Bar',  fa:'fa-brands fa-xbox',                 color:'#3fd15a', procs:['gamebar.exe','gamebarftserver.exe','gamebarpresencewriter.exe'] },
    { id:'snapchat', name:'Snapchat',  fa:'fa-solid fa-ghost',                 color:'#ffe93f', procs:['snapchat.exe'] },
  ];

  const SEL_KEY = 'pcShareSel';
  // sel = { all: bool, apps: { discord:bool, ... } }. Default: all on (today's behavior).
  function loadSel() {
    try {
      const j = JSON.parse(localStorage.getItem(SEL_KEY));
      if (j && typeof j === 'object') return { all: j.all !== false, apps: (j.apps && typeof j.apps === 'object') ? j.apps : {} };
    } catch (_) {}
    return { all: true, apps: {} };
  }
  function saveSel(sel) { try { localStorage.setItem(SEL_KEY, JSON.stringify(sel)); } catch (_) {} }

  let sel = loadSel();
  let started = false;   // did Continue start the share? (vs. cancel = snap toggle off)

  // Build the grid once; running-state marked async each open.
  APPS.forEach(a => {
    const cell = document.createElement('label');
    cell.className = 'pcshare-app';
    cell.dataset.id = a.id;
    cell.style.setProperty('--bic', a.color);
    cell.innerHTML =
      `<input type="checkbox" />` +
      `<span class="pcshare-app-ic"><i class="${a.fa}"></i></span>` +
      `<span class="pcshare-app-name">${a.name}</span>` +
      `<span class="pcshare-app-dot" title="not detected"></span>`;
    const box = cell.querySelector('input');
    box.addEventListener('change', () => {
      sel.apps[a.id] = box.checked;
      cell.classList.toggle('on', box.checked);
      // picking a specific app implies you don't want the blanket "All"
      if (box.checked && allBox.checked) { allBox.checked = false; applyAllState(); }
    });
    grid.appendChild(cell);
  });

  function applyAllState() {
    sel.all = allBox.checked;
    grid.classList.toggle('locked', allBox.checked);
  }
  allBox.addEventListener('change', applyAllState);

  function paintFromSel() {
    allBox.checked = sel.all;
    grid.querySelectorAll('.pcshare-app').forEach(cell => {
      const on = !!sel.apps[cell.dataset.id];
      cell.querySelector('input').checked = on;
      cell.classList.toggle('on', on);
    });
    applyAllState();
  }

  async function markRunning() {
    let running = [];
    try { running = await ipcRenderer.invoke('list-running-apps'); } catch (_) {}
    const set = new Set(running || []);
    grid.querySelectorAll('.pcshare-app').forEach(cell => {
      const a = APPS.find(x => x.id === cell.dataset.id);
      const dot = cell.querySelector('.pcshare-app-dot');
      if (!a || a.web) { dot.title = 'website'; cell.classList.remove('running'); return; }
      const live = (a.procs || []).some(p => set.has(p));
      cell.classList.toggle('running', live);
      dot.title = live ? 'running' : 'not running';
    });
  }

  // ── My Mic row: reflects the dock Mute state + shows the mic name/type ──
  const micTog  = document.getElementById('pcShareMic');
  const micDesc = document.getElementById('pcShareMicDesc');
  if (micTog) {
    // Toggling here just drives the dock Mute button (which persists the state).
    micTog.addEventListener('change', () => {
      if (window._setMicMuted) window._setMicMuted(!micTog.checked);
    });
  }
  async function fillMicLabel() {
    if (!micDesc) return;
    try {
      const devs   = await navigator.mediaDevices.enumerateDevices();
      const inputs = devs.filter(d => d.kind === 'audioinput' && d.deviceId !== 'communications');
      const selId  = (document.getElementById('inputDevice') || {}).value || '';
      let dev = selId ? inputs.find(d => d.deviceId === selId) : null;
      if (!dev) dev = inputs.find(d => d.deviceId === 'default') || inputs[0];
      const label = (dev && dev.label) ? dev.label.replace(/^(Default|Communications)\s-\s/i, '') : 'Default microphone';
      const type  = /bluetooth|hands-free|airpods|\bwireless\b|\bwh-|\bwf-/i.test(label) ? 'Bluetooth'
                  : /\busb\b/i.test(label) ? 'USB'
                  : 'Wired';
      micDesc.textContent = label + ' · ' + type;
    } catch (_) { micDesc.textContent = 'Your voice'; }
  }

  function open() {
    sel = loadSel();
    paintFromSel();
    if (micTog) micTog.checked = !micMuted;   // reflect current mute state
    fillMicLabel();
    started = false;
    modal.classList.remove('hidden');
    markRunning();   // async — dots light up when it returns
  }
  window._openPcShareOverlay = open;

  function close() { modal.classList.add('hidden'); }

  // Continue → save the choice, close, and start the share.
  continueB.addEventListener('click', async () => {
    saveSel(sel);
    started = true;
    close();
    const ok = await startPcAudioShare();
    if (!ok) setPcShareUi('off');   // grant denied/cancelled — snap toggle back off
  });

  // Cancel (X or backdrop) → don't start; snap the toggle back off.
  function cancel() {
    close();
    if (!started) { stopPcAudioShare(); setPcShareUi('off'); }
  }
  closeB.addEventListener('click', cancel);
  modal.addEventListener('click', e => { if (e.target === modal) cancel(); });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) cancel();
  });
})();

// ─── Sidebar nav / page switching ─────────────────────────────
document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('page-' + btn.dataset.tab).classList.add('active');
    // Studio mode: gold the record/mute/monitor bar so the user knows it's
    // wired to the Music Editor while on that page.
    const studio = btn.dataset.tab === 'musiceditor';
    window._studioActive = studio;
    ['abRecord','abMute','abMonitor'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('studio-armed', studio);
    });
    if (window._onStudioEnter && studio) window._onStudioEnter();
  });
});

// ─── Audio state ──────────────────────────────────────────────
let audioCtx        = null;
let micStream       = null;
let micSource       = null;
let masterGainNode  = null;
let analyser        = null;
let levelRaf        = null;
let activeVoiceMod  = 'none';
let micMonitorOn    = true;   // monitoring ON by default
let masterVolume    = 1.0;
let noiseSuppOn     = false;
let noiseNode       = null;   // AudioWorkletNode
let noiseReady      = false;

// ─── Rolling mic buffer (for "Clip Last Few Seconds") ──────────
// Continuously records the fully-processed mic output (post voice-mod chain,
// same signal sent to the virtual cable) MIXED with system/desktop audio (so
// you get both what you said AND whatever was playing) into overlapping ~65s
// chunks while the mic is active, so "the last N seconds" (N up to 60) is
// always available on demand without the user having pre-armed a Record button.
const CLIP_CHUNK_SECONDS = 65; // > the 60s max grab, so one chunk alone can ever satisfy a full request
let clipRollRecorder = null;
let clipRollChunks   = [];         // Blob parts for the CURRENT in-progress chunk
let clipRollPrevBlob = null;       // the previous full chunk (kept so we can reach back past the current chunk's own start)
let clipRollChunkStartTs = 0;      // wall-clock ms when the current chunk started
let clipRollRestartTimer = null;
let clipMixCtx       = null;       // small AudioContext used only to mix mic + system audio for clipping
let clipSystemStream = null;       // getDisplayMedia() audio-only stream (system/desktop audio), once granted

let monitorCtx      = null;
let monitorGainNode = null;

let virtualOutputId = '';
let monitorOutputId = '';

// Gain applied to shared whole-PC audio on its way out the cable. 1.0 = as-is.
let pcShareVolume = 1.0;

const sounds = [];
let sbVolume = 1.0;
let musicVolume = 1.0;
let ttsVolume = 1.0;
// Auto-duck: 1 = normal, drops toward DUCK_LEVEL while the mic hears you talking.
let duckFactor = 1.0;

// Volume (gain) for a given board
function boardVolume(board) {
  if (board === 'music') return musicVolume * duckFactor;
  if (board === 'tts') return ttsVolume;
  return sbVolume;
}

// ─── Device enumeration ────────────────────────────────────────
async function enumerateDevices() {
  try { await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (_) {}

  const devices = await navigator.mediaDevices.enumerateDevices();
  const inputs  = devices.filter(d => d.kind === 'audioinput');
  const outputs = devices.filter(d => d.kind === 'audiooutput');

  populateSelect('inputDevice',  inputs,  'Default Microphone');
  populateSelect('outputDevice', outputs, 'Default Speakers / Headphones');
  // Note: sbOutputDevice removed from UI — soundboard always routes to virtual cable

  // Windows exposes duplicate aliases like "Default - X" and "Communications - X"
  // with their own deviceIds. Prefer the PLAIN entry (no prefix, not the special
  // 'default'/'communications' deviceIds) so monitor & cable target one real device.
  const isAlias = d => d.deviceId === 'default' || d.deviceId === 'communications'
                    || /^(Default|Communications)\s-\s/i.test(d.label);

  const cleanOutputs = outputs.filter(d => !isAlias(d));

  const cableInput  = cleanOutputs.find(d => /cable input|vb-audio.*input|voicemeeter.*input|virtual.*cable.*in/i.test(d.label))
                   || outputs.find(d => /cable input|vb-audio.*input/i.test(d.label));
  const realSpeaker = cleanOutputs.find(d => !/cable|virtual|voicemeeter/i.test(d.label))
                   || outputs.find(d => !/cable|virtual|voicemeeter/i.test(d.label) && d.deviceId !== 'default');

  virtualOutputId = cableInput ? cableInput.deviceId : '';
  monitorOutputId = realSpeaker ? realSpeaker.deviceId : '';

  if (realSpeaker) document.getElementById('outputDevice').value = realSpeaker.deviceId;
  updateRoutingBanner(cableInput ? cableInput.label : null);
}

function populateSelect(id, devices, defaultLabel) {
  const sel = document.getElementById(id);
  if (!sel) return;
  sel.innerHTML = `<option value="">${defaultLabel}</option>`;
  devices.forEach(d => {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || d.kind + ' ' + d.deviceId.slice(0, 8);
    sel.appendChild(opt);
  });
}

function updateRoutingBanner(label) {
  const banner = document.getElementById('routingBanner');
  const text   = document.getElementById('routingBannerText');
  if (!banner) return;
  if (label) {
    banner.className = 'routing-banner routing-ok';
    text.textContent = `Endless Mic → ${label}  •  Set mic input to "CABLE Output" in Discord / GameBar / browser`;
  } else {
    banner.className = 'routing-banner routing-warn';
    text.textContent = 'No virtual cable found. Install VB-Cable (free) then set mic to "CABLE Output" in Discord / GameBar';
  }
}

// ─── Output device (where you HEAR the monitor) ───────────────
document.getElementById('outputDevice').addEventListener('change', e => {
  monitorOutputId = e.target.value;
  // (monitor plays to system default output; changing this is informational)
});

// ─── Input device ─────────────────────────────────────────────
document.getElementById('inputDevice').addEventListener('change', e => {
  startMicStream(e.target.value || undefined);
});

// ─── Start mic stream ─────────────────────────────────────────
// FIX: AudioContext must be created/resumed inside a user-gesture OR we call
// resume() immediately here. The fix for "voice mod doesn't work until you
// change device" was that the AudioContext was in 'suspended' state on boot
// because no user gesture had occurred. We now call ctx.resume() right after
// construction and re-apply the mod chain once the context is running.
async function startMicStream(deviceId) {
  stopMicStream();

  const constraints = {
    audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      echoCancellation: false,
      noiseSuppression: false,   // we handle this ourselves
      autoGainControl:  false,
      sampleRate: 48000,
    }
  };

  try {
    micStream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (e) {
    setStatus('Mic error: ' + e.message);
    return;
  }

  // Honor a restored/active mute state on the fresh stream (boot restore or a
  // device switch shouldn't un-mute you).
  micStream.getAudioTracks().forEach(t => { t.enabled = !micMuted; });

  audioCtx   = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
  // KEY FIX: resume immediately so the graph processes without needing a user gesture
  await audioCtx.resume();

  micSource      = audioCtx.createMediaStreamSource(micStream);
  masterGainNode = audioCtx.createGain();
  masterGainNode.gain.value = masterVolume;

  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  micSource.connect(analyser);

  // Virtual output destination
  const virtualDest = audioCtx.createMediaStreamDestination();
  window._virtualDest = virtualDest;
  masterGainNode.connect(virtualDest);

  // Set up the monitor BEFORE rebuildChain so the chain can link it in.
  setupMonitorContext();

  // Load worklets then build the chain
  await Promise.all([loadNoiseWorklet(), loadPitchWorklet(), loadAutotuneWorklet()]);
  rebuildChain();

  routeStreamToCable(virtualDest.stream);
  startClipRollRecorder(virtualDest.stream);
  startLevelMeter();
  setStatus('Mic active');
}

// ─── RNNoise AudioWorklet ─────────────────────────────────────
async function loadNoiseWorklet() {
  noiseReady = false;
  noiseNode  = null;
  try {
    // AudioWorklet scope has NO importScripts — so we INLINE the rnnoise.js glue
    // directly into the worklet blob ahead of our processor code.
    const rnnoiseGlue = fs.readFileSync(path.join(__dirname, 'assets', 'rnnoise.js'), 'utf8');
    const workletSrc  = fs.readFileSync(path.join(__dirname, 'noise-worklet.js'), 'utf8');

    const workletCode = rnnoiseGlue + '\n' + workletSrc;
    const blob    = new Blob([workletCode], { type: 'application/javascript' });
    const blobUrl = URL.createObjectURL(blob);

    await audioCtx.audioWorklet.addModule(blobUrl);
    URL.revokeObjectURL(blobUrl);

    noiseNode = new AudioWorkletNode(audioCtx, 'noise-processor', {
      numberOfInputs:  1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });

    // Send WASM binary to the worklet
    const wasmBuffer = fs.readFileSync(path.join(__dirname, 'assets', 'rnnoise.wasm'));
    noiseNode.port.postMessage({ type: 'init', wasmBuffer: wasmBuffer.buffer }, [wasmBuffer.buffer]);

    await new Promise((resolve, reject) => {
      noiseNode.port.onmessage = ({ data }) => {
        if (data.type === 'ready') { noiseReady = true; resolve(); }
        if (data.type === 'error') reject(new Error(data.msg));
      };
      setTimeout(reject, 5000, new Error('RNNoise timeout'));
    });

    // Send current toggle state
    noiseNode.port.postMessage({ type: 'toggle', enabled: noiseSuppOn });
    setStatus('Noise suppression ready');
  } catch (e) {
    console.warn('RNNoise failed to load:', e);
    noiseNode  = null;
    noiseReady = false;
  }
}

function stopMicStream() {
  cancelAnimationFrame(levelRaf);
  if (window._cableAudio)   { window._cableAudio.srcObject = null; window._cableAudio = null; }
  monitorGainNode = null;
  if (micStream)  { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
  if (audioCtx)   { audioCtx.close(); audioCtx = null; }
  analyser = null;
  noiseNode = null; noiseReady = false;
  pitchNode = null; pitchWorkletLoaded = false;
  _activeOscs = [];
  setLevelBar(0);
  stopClipRollRecorder();
}

// Ask (once per app session) for system/desktop audio to mix into the rolling
// clip buffer, so "Clip Last Few Seconds" captures both your voice AND
// whatever's playing out of your speakers — not just the mic. Uses the same
// getDisplayMedia() picker the Record button already relies on; if the user
// cancels/denies it, the clip buffer just falls back to mic-only rather than
// breaking. Only ever prompts once — the granted stream is reused for the
// rest of the session (re-requesting on every mic restart would be obnoxious).
async function ensureClipSystemAudio() {
  if (clipSystemStream && clipSystemStream.getAudioTracks().some(t => t.readyState === 'live')) {
    return clipSystemStream; // already have a live grant
  }
  try {
    const disp = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    disp.getVideoTracks().forEach(t => t.stop()); // audio only
    const tracks = disp.getAudioTracks();
    if (!tracks.length) { disp.getTracks().forEach(t => t.stop()); clipSystemStream = null; return null; }
    clipSystemStream = new MediaStream(tracks);
    return clipSystemStream;
  } catch (_) {
    clipSystemStream = null; // user cancelled the picker / denied — mic-only fallback
    return null;
  }
}

// ─── "Let Others Hear My Entire PC Audio" ──────────────────────
// Pipes whatever is playing anywhere on the PC (YouTube, SoundCloud, a game,
// any site) straight out the virtual cable, so the people listening to you
// hear it without anyone downloading or converting a file.
//
// Graph is deliberately minimal — the same shape that finally made the
// soundboard's cable route work: captured stream -> gain -> a sink-bound
// AudioContext whose destination IS the cable. No MediaStreamDestination
// re-pipe, no second <audio> element.
//
// NOTE on echo: this shares the SYSTEM audio, which on Windows includes this
// app's own local playback. So while it's on we don't also want the soundboard
// double-feeding the cable — see pcShareIsOn() use in playSound().
let pcShareStream = null;   // the getDisplayMedia grant currently being shared
let pcShareCtx    = null;   // sink-bound context feeding the cable
let pcShareGain   = null;

function pcShareIsOn() {
  return !!(pcShareCtx && pcShareStream
    && pcShareStream.getAudioTracks().some(t => t.readyState === 'live'));
}

function setPcShareUi(state, note) {
  const wrap = document.getElementById('tbShare');
  const box  = document.getElementById('pcAudioShare');
  if (wrap) {
    wrap.classList.toggle('is-on', state === 'on');
    wrap.classList.toggle('is-pending', state === 'pending');
  }
  if (box) {
    box.checked  = (state === 'on');
    box.disabled = (state === 'pending');
  }
  if (note) setStatus(note);
}

async function startPcAudioShare() {
  if (!virtualOutputId) {
    setPcShareUi('off', 'No virtual cable found — install VB-Cable to share PC audio');
    return false;
  }
  setPcShareUi('pending', 'Pick a screen/tab, and tick "Share audio"…');

  // Reuse the clip buffer's existing grant if it's still live, so we don't
  // prompt the user a second time when they've already allowed it this session.
  let stream = null;
  if (clipSystemStream && clipSystemStream.getAudioTracks().some(t => t.readyState === 'live')) {
    stream = clipSystemStream;
  } else {
    stream = await ensureClipSystemAudio();
  }
  if (!stream) {
    setPcShareUi('off', 'PC audio sharing cancelled — nothing shared');
    return false;
  }

  try {
    // Bind the context straight to the cable device (Chromium 110+).
    if (!audioContextSupportsSinkId(virtualOutputId)) {
      setPcShareUi('off', 'This build can\'t route PC audio to the cable');
      return false;
    }
    pcShareCtx  = new AudioContext({ sinkId: virtualOutputId });
    pcShareGain = pcShareCtx.createGain();
    pcShareGain.gain.value = pcShareVolume;
    pcShareCtx.createMediaStreamSource(stream)
              .connect(pcShareGain)
              .connect(pcShareCtx.destination);
    if (pcShareCtx.state === 'suspended') await pcShareCtx.resume().catch(() => {});
  } catch (e) {
    stopPcAudioShare();
    setPcShareUi('off', 'Could not start PC audio share: ' + e.message);
    return false;
  }

  pcShareStream = stream;

  // If the user kills the share from Chromium's own "Stop sharing" bar, the
  // track ends underneath us — reflect that in the toggle instead of leaving
  // it stuck on.
  stream.getAudioTracks().forEach(t => {
    t.addEventListener('ended', () => {
      if (pcShareIsOn() || pcShareStream === stream) {
        stopPcAudioShare();
        setPcShareUi('off', 'PC audio sharing stopped');
      }
    });
  });

  setPcShareUi('on', 'Others can now hear your entire PC audio');
  return true;
}

function stopPcAudioShare() {
  if (pcShareCtx) { try { pcShareCtx.close(); } catch (_) {} pcShareCtx = null; }
  pcShareGain = null;
  // Don't stop the tracks — clipSystemStream may be the same grant and the clip
  // buffer still needs it. Dropping our reference is enough to stop feeding the
  // cable, since closing the context tears down our end of the graph.
  pcShareStream = null;
}

// ─── Rolling mic buffer for "Clip Last Few Seconds" ────────────
// Records mic + system audio MIXED together in overlapping chunks so the last
// up-to-60 seconds of both is always reachable. Two chunks are kept: the one
// currently being recorded, and the one just before it — together they always
// cover at least CLIP_CHUNK_SECONDS of continuous audio (once the mic's been
// on that long).
async function startClipRollRecorder(micProcessedStream) {
  stopClipRollRecorder(); // clear out any previous instance first
  clipRollPrevBlob = null;

  const sysStream = await ensureClipSystemAudio(); // may be null — mic-only fallback

  // Mix mic (post-voice-mod) + system audio into one stream to record from.
  // If system audio isn't available, just record the mic stream directly —
  // no need for a mix graph at all in that case.
  let recordStream = micProcessedStream;
  if (sysStream) {
    if (clipMixCtx) { try { clipMixCtx.close(); } catch (_) {} }
    clipMixCtx = new AudioContext();
    const dest = clipMixCtx.createMediaStreamDestination();
    clipMixCtx.createMediaStreamSource(micProcessedStream).connect(dest);
    clipMixCtx.createMediaStreamSource(sysStream).connect(dest);
    recordStream = dest.stream;
  }

  beginClipRollChunk(recordStream);
}

function beginClipRollChunk(stream) {
  clipRollChunks = [];
  clipRollChunkStartTs = Date.now();
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
    ? 'audio/webm;codecs=opus' : 'audio/webm';
  try {
    clipRollRecorder = new MediaRecorder(stream, { mimeType: mime });
  } catch (_) {
    clipRollRecorder = null; // e.g. no supported mime — clip feature just won't have anything to offer
    return;
  }
  clipRollRecorder.ondataavailable = e => { if (e.data.size > 0) clipRollChunks.push(e.data); };
  clipRollRecorder.onstop = () => {
    // this chunk is done — it becomes "previous", and a fresh chunk starts
    if (clipRollChunks.length) clipRollPrevBlob = new Blob(clipRollChunks, { type: 'audio/webm' });
  };
  // timeslice so ondataavailable fires periodically DURING recording, not only
  // on stop() — otherwise grabLastSeconds() would find nothing until a full
  // chunk finished, defeating the point of an always-available rolling clip.
  clipRollRecorder.start(1000);
  // Roll over to a new chunk before this one gets too long to keep decoding cheap.
  clipRollRestartTimer = setTimeout(() => rollClipChunk(stream), CLIP_CHUNK_SECONDS * 1000);
}

function rollClipChunk(stream) {
  if (!clipRollRecorder) return;
  const s = stream; // capture before the recorder resets clipRollRecorder below
  if (clipRollRecorder.state === 'recording') clipRollRecorder.stop();
  beginClipRollChunk(s);
}

function stopClipRollRecorder() {
  clearTimeout(clipRollRestartTimer);
  if (clipRollRecorder && clipRollRecorder.state === 'recording') {
    try { clipRollRecorder.stop(); } catch (_) {}
  }
  clipRollRecorder = null;
  clipRollChunks = [];
  clipRollPrevBlob = null;
  // The mix graph is rebuilt fresh each time startClipRollRecorder() runs, so
  // close it here rather than leaving it dangling on a now-dead mic stream.
  // clipSystemStream itself is intentionally left alone — that's the one-time
  // getDisplayMedia() grant, kept alive across mic on/off so its picker
  // prompt never has to be shown twice in one session.
  if (clipMixCtx) { try { clipMixCtx.close(); } catch (_) {} clipMixCtx = null; }
}

// Build a Blob covering (approximately) the last `seconds` of mic audio, by
// concatenating the previous chunk + current chunk (in order) and letting the
// trim overlay's own waveform decode + handles do the precise part. Real-time
// duration of the *current* chunk is used to decide whether the previous
// chunk is even needed to reach back far enough.
function grabLastSeconds(seconds) {
  if (!clipRollRecorder) return null;
  const curElapsed = (Date.now() - clipRollChunkStartTs) / 1000;
  const parts = [];
  if (curElapsed < seconds && clipRollPrevBlob) parts.push(clipRollPrevBlob);
  parts.push(...clipRollChunks); // whatever the current chunk has flushed so far
  if (!parts.length) return null;
  return new Blob(parts, { type: 'audio/webm' });
}

// ─── Route processed stream to CABLE Input ────────────────────
function routeStreamToCable(stream) {
  if (window._cableAudio) { window._cableAudio.srcObject = null; window._cableAudio = null; }

  // Only route to the cable if we actually found one. Without a cable there's
  // nothing to send the processed voice to — and we must NOT play it to the
  // default speakers, or it becomes an always-on monitor you can't turn off
  // (which then stacks with the Mic Monitor toggle = double monitor).
  if (!virtualOutputId) {
    setStatus('No virtual cable — install VB-Cable to send your voice out');
    return;
  }

  const a = new Audio();
  a.srcObject = stream;
  a.volume = 1;
  if (typeof a.setSinkId === 'function') {
    a.setSinkId(virtualOutputId)
      .then(() => a.play().catch(() => {}))
      .catch(() => { /* if sink fails, stay silent rather than blast speakers */ });
  }
  window._cableAudio = a;
}

// ─── Monitor — ONE path, same AudioContext → default output (headphones) ──────
// We tap masterGainNode → monitorGainNode → audioCtx.destination. This is the
// only thing that ever reaches your speakers from the app. The cable route is a
// totally separate audio element to CABLE Input (inaudible to you). No second
// AudioContext, no setSinkId races = impossible to double up.
function setupMonitorContext() {
  if (!audioCtx || !masterGainNode) return;
  if (monitorGainNode) { try { monitorGainNode.disconnect(); } catch (_) {} }

  monitorGainNode = audioCtx.createGain();
  monitorGainNode.gain.value = micMonitorOn ? 1 : 0;
  monitorGainNode.connect(audioCtx.destination);
  // masterGain → monitorGain link is made inside rebuildChain (every rebuild)
}

// ─── Level meter ──────────────────────────────────────────────
function startLevelMeter() {
  const data = new Uint8Array(analyser.frequencyBinCount);
  function tick() {
    levelRaf = requestAnimationFrame(tick);
    analyser.getByteFrequencyData(data);
    const rms = Math.sqrt(data.reduce((s, v) => s + v * v, 0) / data.length) / 255;
    setLevelBar(rms);
  }
  tick();
}

function setLevelBar(pct) {
  const fill = document.getElementById('levelFill');
  const db   = document.getElementById('levelDb');
  if (!fill) return;
  fill.style.width = Math.min(pct * 250, 100).toFixed(1) + '%';
  db.textContent = pct < 0.001 ? '-∞' : (20 * Math.log10(pct)).toFixed(0) + 'dB';
}

// ─── Mic monitor toggle ────────────────────────────────────────
function setMicMonitor(on) {
  micMonitorOn = on;
  if (monitorGainNode && audioCtx) {
    monitorGainNode.gain.setTargetAtTime(on ? 1 : 0, audioCtx.currentTime, 0.03);
  }
  // Reflect state in both UIs
  const abMon = document.getElementById('abMonitor');
  if (abMon) abMon.classList.toggle('active', on);
  const sbMon = document.getElementById('sbMicMonitor');
  if (sbMon) sbMon.checked = on;
}

// Action-bar Fix Double Monitor button — opens Windows Sound → Recording so the
// user can uncheck "Listen to this device" on CABLE Output (the 2nd monitor source)
document.getElementById('abFixMonitor').addEventListener('click', async () => {
  await ipcRenderer.invoke('open-sound-settings');
  document.getElementById('fixHelpModal').classList.remove('hidden');
});
document.getElementById('fixHelpClose').addEventListener('click', () => {
  document.getElementById('fixHelpModal').classList.add('hidden');
});
document.getElementById('fixHelpModal').addEventListener('click', e => {
  if (e.target === document.getElementById('fixHelpModal'))
    document.getElementById('fixHelpModal').classList.add('hidden');
});

// Action-bar Mic Monitor button (voice mods tab)
document.getElementById('abMonitor').addEventListener('click', () => {
  setMicMonitor(!micMonitorOn);
  setStatus(micMonitorOn ? 'Mic monitor ON' : 'Mic monitor OFF');
});

// Soundboard-page Mic Monitor toggle (kept in sync)
const sbMonEl = document.getElementById('sbMicMonitor');
if (sbMonEl) sbMonEl.addEventListener('change', e => {
  setMicMonitor(e.target.checked);
  setStatus(e.target.checked ? 'Mic monitor ON' : 'Mic monitor OFF');
});

// ─── Action bar: Noise Suppress ───────────────────────────────
const abNoiseSupp = document.getElementById('abNoiseSupp');
abNoiseSupp.addEventListener('click', () => {
  noiseSuppOn = !noiseSuppOn;
  abNoiseSupp.classList.toggle('active', noiseSuppOn);
  if (noiseNode) noiseNode.port.postMessage({ type: 'toggle', enabled: noiseSuppOn });
  setStatus(noiseSuppOn ? 'Noise suppression ON (RNNoise)' : 'Noise suppression OFF');
  rebuildChain();
});

// ─── Action bar: Mute Mic ─────────────────────────────────────
let micMuted = false;
const abMute = document.getElementById('abMute');
// Shared setter so the dock button AND the Share-PC-Audio overlay's "My Mic"
// toggle always agree on whether your voice is going out the cable.
function setMicMuted(muted) {
  micMuted = !!muted;
  abMute.classList.toggle('muted', micMuted);
  abMute.querySelector('span').textContent = micMuted ? 'Mic Muted' : 'Mute Mic';
  if (micStream) micStream.getAudioTracks().forEach(t => { t.enabled = !micMuted; });
  const micTog = document.getElementById('pcShareMic');
  if (micTog) micTog.checked = !micMuted;      // keep overlay toggle in sync
  try { localStorage.setItem('micMuted', micMuted ? '1' : '0'); } catch (_) {}  // remember across restarts
  setStatus(micMuted ? 'Mic muted' : 'Mic live');
}
window._setMicMuted = setMicMuted;
abMute.addEventListener('click', () => setMicMuted(!micMuted));
// Restore saved mute state on boot (applied again once the mic stream is live).
try { if (localStorage.getItem('micMuted') === '1') setMicMuted(true); } catch (_) {}

// Add a 3-dot Edit menu to the built-in mod cards (rename / change icon only)
function decorateBuiltinMods() {
  document.querySelectorAll('.mods-grid .mod-card:not(.custom-mod)').forEach(card => {
    if (card.querySelector('.card-menu')) return;
    const menu = document.createElement('span');
    menu.className = 'card-menu mod-menu';
    menu.title = 'Options';
    menu.innerHTML = DOTS_SVG;
    menu.addEventListener('click', e => {
      e.stopPropagation();
      openContextMenu(menu, 'builtin', card.dataset.mod);
    });
    card.insertBefore(menu, card.firstChild);
  });
}

// ─── Voice mod selection (built-in mods) ──────────────────────
document.querySelectorAll('.mod-card').forEach(card => {
  card.addEventListener('click', e => {
    if (e.target.closest('.card-menu')) return;
    if (moveMode) return;
    document.querySelectorAll('.mod-card').forEach(c => c.classList.remove('active-mod'));
    card.classList.add('active-mod');
    activeVoiceMod = card.dataset.mod;
    // "Normal" = clean slate: reset all tuning sliders to default
    if (card.dataset.mod === 'none') resetTuningToDefaults();
    rebuildChain();
    setStatus('Effect: ' + (card.querySelector('.cell-name') || card.querySelector('span')).textContent);
  });
});

// ─── Pitch worklet node ───────────────────────────────────────
let pitchNode = null;
let pitchWorkletLoaded = false;

async function loadPitchWorklet() {
  pitchNode = null;
  pitchWorkletLoaded = false;
  try {
    const src = fs.readFileSync(path.join(__dirname, 'pitch-worklet.js'), 'utf8');
    const blob = new Blob([src], { type: 'application/javascript' });
    const url  = URL.createObjectURL(blob);
    await audioCtx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    pitchNode = new AudioWorkletNode(audioCtx, 'pitch-processor', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    });
    pitchWorkletLoaded = true;
    // Send current values
    pitchNode.port.postMessage({ type: 'pitch', value: tuningState.pitch });
    pitchNode.port.postMessage({ type: 'speed', value: tuningState.speed });
  } catch (e) {
    console.warn('Pitch worklet failed:', e);
  }
}

// ─── Autotune worklet node (used by Music Editor) ─────────────
let autotuneNode = null;
let autotuneLoaded = false;
let studioAutotune = { on: false, strength: 1.0, speed: 0.9 };

async function loadAutotuneWorklet() {
  autotuneNode = null; autotuneLoaded = false;
  try {
    // Inline fft.js (strip its CommonJS export) before the phase-vocoder worklet
    let fftSrc = fs.readFileSync(path.join(__dirname, 'assets', 'fft.js'), 'utf8');
    fftSrc = fftSrc.replace(/^\s*module\.exports\s*=\s*FFT;?\s*$/m, '');
    const src = fftSrc + '\n' + fs.readFileSync(path.join(__dirname, 'autotune-worklet.js'), 'utf8');
    const blob = new Blob([src], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    await audioCtx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    autotuneNode = new AudioWorkletNode(audioCtx, 'autotune-processor', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    });
    autotuneNode.onprocessorerror = (e) => { console.error('AUTOTUNE worklet crashed:', e); };
    autotuneLoaded = true;
    console.log('autotune worklet loaded OK');
    updateAutotuneParams();
  } catch (e) { console.warn('Autotune worklet failed:', e); }
}
function updateAutotuneParams() {
  if (!autotuneNode) return;
  autotuneNode.parameters.get('enabled').value  = studioAutotune.on ? 1 : 0;
  autotuneNode.parameters.get('strength').value = studioAutotune.strength;
  autotuneNode.parameters.get('speed').value    = studioAutotune.speed;
}

// ─── Unified chain rebuilder ──────────────────────────────────
// Full signal path every rebuild:
//  micSource
//    → [noiseNode?]
//    → [pitchNode?]          ← real pitch shift
//    → [voiceModNodes]       ← preset effect
//    → masterGainNode
//    → [tuningFX nodes]      ← slider-driven additive effects
//    → virtualDest           → CABLE Input + monitor
function applyVoiceMod() { rebuildChain(); }
function applyTuningEffects() { rebuildChain(); }

// Track active oscillators so we can stop them on rebuild
let _activeOscs = [];

// Music Editor: temporarily make `src` the chain head (re-render a recorded clip)
function spliceSourceIntoChain(src) { window._studioRenderSource = src; rebuildChain(); }
function restoreChainSource() { window._studioRenderSource = null; rebuildChain(); }

function rebuildChain() {
  if (!audioCtx || !micSource || !masterGainNode) return;

  // Stop lingering oscillators from last build
  _activeOscs.forEach(o => { try { o.stop(); } catch (_) {} });
  _activeOscs = [];

  // Disconnect everything
  const disconnectAll = node => { try { node.disconnect(); } catch (_) {} };
  disconnectAll(micSource);
  if (noiseNode)  disconnectAll(noiseNode);
  if (pitchNode)  disconnectAll(pitchNode);
  disconnectAll(masterGainNode);

  // Always tap raw mic into analyser
  micSource.connect(analyser);

  // Chain head is the mic, OR a swapped-in source when re-rendering a clip
  // (Music Editor "apply voice to recorded vocal").
  const head = window._studioRenderSource || micSource;
  if (window._studioRenderSource) { try { window._studioRenderSource.disconnect(); } catch (_) {} }

  // Build: head → noise? → pitch? → ...
  let cur = head;

  if (noiseSuppOn && noiseNode && noiseReady) {
    cur.connect(noiseNode);
    cur = noiseNode;
  }

  // Reset pitch to slider value before mod section (deep/helium override it)
  if (pitchNode) pitchNode.port.postMessage({ type: 'pitch', value: tuningState.pitch });

  const modPitchMap = {
    deep: -6, helium: 8, walkie: 7,
    // new presets that need a fixed pitch as their base
    egirl: 5, chipmunk: 12, mouse: 9, sponge: 6, duck: 7,
    narrator: -3, giant: -8, demon: -7, stitch: -1, bear: -4, cave: -6,
  };
  const effectivePitch = (activeVoiceMod in modPitchMap)
    ? modPitchMap[activeVoiceMod]
    : tuningState.pitch;

  if (pitchWorkletLoaded && pitchNode && effectivePitch !== 0) {
    cur.connect(pitchNode);
    cur = pitchNode;
  }

  // Autotune (Music Editor) — snap pitch to scale after any pitch shift.
  // Fail-safe: if anything throws, keep the dry path so the voice never dies.
  if (autotuneLoaded && autotuneNode && studioAutotune.on) {
    try {
      autotuneNode.disconnect();
      updateAutotuneParams();
      cur.connect(autotuneNode);
      cur = autotuneNode;
    } catch (e) {
      console.warn('autotune insert failed, bypassing', e);
      try { autotuneNode.disconnect(); } catch (_) {}
    }
  }

  // Voice mod preset
  cur = buildModSection(cur);

  // Tuning FX (echo/fan/alien/autotune) — apply BEFORE masterGain so BOTH the
  // monitor and the cable output hear them (same as the presets). Previously this
  // ran after masterGain → only the cable got the effect, so you heard nothing.
  cur = buildTuningSection(cur);

  // masterGainNode → feeds both the cable (virtualDest) and the monitor
  cur.connect(masterGainNode);
  masterGainNode.gain.value = masterVolume;

  const vd = window._virtualDest;
  if (vd) { try { masterGainNode.connect(vd); } catch (_) {} }

  // Reconnect the monitor (masterGain → monitorGain → speakers). disconnectAll
  // above severed it, so we MUST re-link it every rebuild or you stop hearing
  // yourself after switching a voice mod.
  if (monitorGainNode) {
    try { masterGainNode.connect(monitorGainNode); } catch (_) {}
  }
}

// Returns the last node in the mod chain (caller connects it onward)
function buildModSection(from) {
  const mod = activeVoiceMod;
  if (mod === 'none') return from;

  if (mod === 'robot') {
    const ring = audioCtx.createGain(); ring.gain.value = 0;
    const osc  = audioCtx.createOscillator(); osc.type = 'sine'; osc.frequency.value = 60;
    osc.connect(ring.gain);
    const dist = audioCtx.createWaveShaper(); dist.curve = distCurve(30); dist.oversample = '4x';
    from.connect(ring); ring.connect(dist);
    osc.start(); _activeOscs.push(osc);
    return dist;

  } else if (mod === 'deep') {
    // Pitch already set to -6 in rebuildChain above
    const bass = audioCtx.createBiquadFilter();
    bass.type = 'lowshelf'; bass.frequency.value = 300; bass.gain.value = 9;
    const cut  = audioCtx.createBiquadFilter();
    cut.type = 'highshelf'; cut.frequency.value = 4000; cut.gain.value = -10;
    from.connect(bass); bass.connect(cut);
    return cut;

  } else if (mod === 'helium') {
    // Pitch already set to +8 in rebuildChain above
    const cut  = audioCtx.createBiquadFilter();
    cut.type = 'highpass'; cut.frequency.value = 300;
    const mid  = audioCtx.createBiquadFilter();
    mid.type = 'peaking'; mid.frequency.value = 2000; mid.gain.value = 5;
    from.connect(cut); cut.connect(mid);
    return mid;

  } else if (mod === 'echo') {
    const mix  = audioCtx.createGain(); mix.gain.value = 1;
    const dry  = audioCtx.createGain(); dry.gain.value = 1;
    const wet  = audioCtx.createGain(); wet.gain.value = 0.55;
    const delay = audioCtx.createDelay(1.0); delay.delayTime.value = 0.28;
    const fb   = audioCtx.createGain(); fb.gain.value = 0.38;
    from.connect(dry); from.connect(delay);
    delay.connect(fb); fb.connect(delay); delay.connect(wet);
    dry.connect(mix); wet.connect(mix);
    return mix;

  } else if (mod === 'radio') {
    const hp   = audioCtx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 500;
    const lp   = audioCtx.createBiquadFilter(); lp.type = 'lowpass';  lp.frequency.value = 3400;
    const dist = audioCtx.createWaveShaper();   dist.curve = distCurve(40); dist.oversample = '2x';
    const eq   = audioCtx.createBiquadFilter(); eq.type = 'peaking';  eq.frequency.value = 1800; eq.gain.value = 6;
    from.connect(hp); hp.connect(lp); lp.connect(dist); dist.connect(eq);
    return eq;

  } else if (mod === 'reverb') {
    const conv = audioCtx.createConvolver(); conv.buffer = impulseResponse(audioCtx, 3, 4);
    const dry  = audioCtx.createGain(); dry.gain.value = 0.7;
    const wet  = audioCtx.createGain(); wet.gain.value = 0.5;
    const mix  = audioCtx.createGain(); mix.gain.value = 1;
    from.connect(dry); from.connect(conv); conv.connect(wet);
    dry.connect(mix); wet.connect(mix);
    return mix;

  } else if (mod === 'alien') {
    const d1  = audioCtx.createDelay(0.05); d1.delayTime.value = 0.012;
    const d2  = audioCtx.createDelay(0.05); d2.delayTime.value = 0.019;
    const lfo = audioCtx.createOscillator(); lfo.frequency.value = 7;
    const lg  = audioCtx.createGain(); lg.gain.value = 0.007;
    lfo.connect(lg); lg.connect(d1.delayTime); lg.connect(d2.delayTime);
    const dry = audioCtx.createGain(); dry.gain.value = 0.5;
    const wet = audioCtx.createGain(); wet.gain.value = 0.75;
    const mix = audioCtx.createGain(); mix.gain.value = 1;
    from.connect(dry); from.connect(d1); from.connect(d2);
    d1.connect(wet); d2.connect(wet);
    dry.connect(mix); wet.connect(mix);
    lfo.start(); _activeOscs.push(lfo);
    return mix;

  } else if (mod === 'megatron') {
    // Megatron: ring-mod metallic + heavy distortion + low shelf (pitch -? handled by slider)
    const ring = audioCtx.createGain(); ring.gain.value = 0;
    const osc  = audioCtx.createOscillator(); osc.type = 'square'; osc.frequency.value = 90;
    osc.connect(ring.gain);
    const dist = audioCtx.createWaveShaper(); dist.curve = distCurve(60); dist.oversample = '4x';
    const bass = audioCtx.createBiquadFilter(); bass.type = 'lowshelf'; bass.frequency.value = 250; bass.gain.value = 8;
    const metal = audioCtx.createBiquadFilter(); metal.type = 'peaking'; metal.frequency.value = 1200; metal.gain.value = 7; metal.Q.value = 2;
    from.connect(ring); ring.connect(dist); dist.connect(bass); bass.connect(metal);
    osc.start(); _activeOscs.push(osc);
    return metal;

  } else if (mod === 'clanker') {
    // Young Clanker: bright metallic robotic chirp — fast ring-mod + comb + presence
    const ring = audioCtx.createGain(); ring.gain.value = 0;
    const osc  = audioCtx.createOscillator(); osc.type = 'sine'; osc.frequency.value = 170;
    osc.connect(ring.gain);
    const comb = audioCtx.createDelay(0.02); comb.delayTime.value = 0.0016;
    const fb   = audioCtx.createGain(); fb.gain.value = 0.5;
    const pres = audioCtx.createBiquadFilter(); pres.type = 'highshelf'; pres.frequency.value = 3000; pres.gain.value = 6;
    from.connect(ring); ring.connect(comb); comb.connect(fb); fb.connect(comb);
    comb.connect(pres);
    osc.start(); _activeOscs.push(osc);
    return pres;

  } else if (mod === 'autotune-double') {
    // Future-style polish: tight slap double (~22ms) + a hair of plate shimmer,
    // mostly dry so the autotuned pitch stays up front (not an echo wash).
    const dry  = audioCtx.createGain(); dry.gain.value = 1.0;
    const dl   = audioCtx.createDelay(0.1); dl.delayTime.value = 0.022;
    const dG   = audioCtx.createGain(); dG.gain.value = 0.28;
    const hp   = audioCtx.createBiquadFilter(); hp.type = 'highshelf'; hp.frequency.value = 4000; hp.gain.value = 3;
    const verb = audioCtx.createConvolver(); verb.buffer = impulseResponse(audioCtx, 1.1, 4.5);
    const vG   = audioCtx.createGain(); vG.gain.value = 0.14;
    const mix  = audioCtx.createGain(); mix.gain.value = 1;
    from.connect(dry); dry.connect(mix);
    from.connect(dl); dl.connect(dG); dG.connect(mix);
    from.connect(verb); verb.connect(vG); vG.connect(mix);
    mix.connect(hp);
    return hp;

  } else if (mod === 'walkie') {
    // Pitch +7 already applied by rebuildChain — just add the walkie-talkie radio color
    const hp   = audioCtx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 600; hp.Q.value = 1.2;
    const lp   = audioCtx.createBiquadFilter(); lp.type = 'lowpass';  lp.frequency.value = 3200; lp.Q.value = 1.2;
    const dist = audioCtx.createWaveShaper();   dist.curve = distCurve(55); dist.oversample = '2x';
    const crunch = audioCtx.createBiquadFilter(); crunch.type = 'peaking'; crunch.frequency.value = 1500; crunch.gain.value = 8;
    from.connect(hp); hp.connect(lp); lp.connect(dist); dist.connect(crunch);
    return crunch;

  } else if (mod === 'egirl') {
    // Bubbly high "e-girl" — pitch +5 (set above) + airy presence + tiny plate.
    const hp   = audioCtx.createBiquadFilter(); hp.type='highpass'; hp.frequency.value=180;
    const pres = audioCtx.createBiquadFilter(); pres.type='peaking'; pres.frequency.value=3500; pres.gain.value=5; pres.Q.value=1;
    const air  = audioCtx.createBiquadFilter(); air.type='highshelf'; air.frequency.value=8000; air.gain.value=3;
    const verb = audioCtx.createConvolver(); verb.buffer=impulseResponse(audioCtx,1.2,4);
    const dry=audioCtx.createGain(); dry.gain.value=1; const wet=audioCtx.createGain(); wet.gain.value=0.16; const mix=audioCtx.createGain(); mix.gain.value=1;
    from.connect(hp); hp.connect(pres); pres.connect(air);
    air.connect(dry); dry.connect(mix);
    air.connect(verb); verb.connect(wet); wet.connect(mix);
    return mix;

  } else if (mod === 'chipmunk') {
    // Extreme squeaky — pitch +12 (set above) + brighten.
    const hp = audioCtx.createBiquadFilter(); hp.type='highpass'; hp.frequency.value=250;
    const br = audioCtx.createBiquadFilter(); br.type='highshelf'; br.frequency.value=5000; br.gain.value=4;
    from.connect(hp); hp.connect(br); return br;

  } else if (mod === 'mouse') {
    // Small cartoon mouse (Mickey-ish) — pitch +9 + nasal squeak.
    const hp    = audioCtx.createBiquadFilter(); hp.type='highpass'; hp.frequency.value=350;
    const nasal = audioCtx.createBiquadFilter(); nasal.type='peaking'; nasal.frequency.value=2600; nasal.gain.value=7; nasal.Q.value=2;
    from.connect(hp); hp.connect(nasal); return nasal;

  } else if (mod === 'sponge') {
    // Nasal cartoon (SpongeBob-ish) — pitch +6 + strong nasal mid.
    const hp    = audioCtx.createBiquadFilter(); hp.type='highpass'; hp.frequency.value=300;
    const nasal = audioCtx.createBiquadFilter(); nasal.type='peaking'; nasal.frequency.value=1800; nasal.gain.value=9; nasal.Q.value=2.2;
    const pres  = audioCtx.createBiquadFilter(); pres.type='peaking'; pres.frequency.value=3200; pres.gain.value=4; pres.Q.value=1.4;
    from.connect(hp); hp.connect(nasal); nasal.connect(pres); return pres;

  } else if (mod === 'duck') {
    // Buzzy quack (Donald-ish) — pitch +7 + ring-mod buzz + honk bandpass.
    const ring = audioCtx.createGain(); ring.gain.value=0;
    const osc  = audioCtx.createOscillator(); osc.type='sine'; osc.frequency.value=210; osc.connect(ring.gain);
    const hp   = audioCtx.createBiquadFilter(); hp.type='highpass'; hp.frequency.value=500;
    const lp   = audioCtx.createBiquadFilter(); lp.type='lowpass'; lp.frequency.value=3000;
    const honk = audioCtx.createBiquadFilter(); honk.type='peaking'; honk.frequency.value=1500; honk.gain.value=7; honk.Q.value=1.6;
    const dry=audioCtx.createGain(); dry.gain.value=0.5; const wet=audioCtx.createGain(); wet.gain.value=0.8; const mix=audioCtx.createGain(); mix.gain.value=1;
    from.connect(ring); ring.connect(wet);
    from.connect(dry);
    dry.connect(mix); wet.connect(mix);
    mix.connect(hp); hp.connect(lp); lp.connect(honk);
    osc.start(); _activeOscs.push(osc);
    return honk;

  } else if (mod === 'narrator') {
    // Deep smooth storyteller (Morgan-Freeman vibe) — pitch -3 + warm + gentle verb.
    const bass   = audioCtx.createBiquadFilter(); bass.type='lowshelf'; bass.frequency.value=200; bass.gain.value=6;
    const warm   = audioCtx.createBiquadFilter(); warm.type='peaking'; warm.frequency.value=500; warm.gain.value=2; warm.Q.value=0.8;
    const smooth = audioCtx.createBiquadFilter(); smooth.type='highshelf'; smooth.frequency.value=6000; smooth.gain.value=-4;
    const verb   = audioCtx.createConvolver(); verb.buffer=impulseResponse(audioCtx,1.8,3.5);
    const dry=audioCtx.createGain(); dry.gain.value=1; const wet=audioCtx.createGain(); wet.gain.value=0.2; const mix=audioCtx.createGain(); mix.gain.value=1;
    from.connect(bass); bass.connect(warm); warm.connect(smooth);
    smooth.connect(dry); dry.connect(mix);
    smooth.connect(verb); verb.connect(wet); wet.connect(mix);
    return mix;

  } else if (mod === 'giant') {
    // Huge slow titan — pitch -8 + massive low end + long hall.
    const bass = audioCtx.createBiquadFilter(); bass.type='lowshelf'; bass.frequency.value=150; bass.gain.value=9;
    const lp   = audioCtx.createBiquadFilter(); lp.type='lowpass'; lp.frequency.value=3500;
    const verb = audioCtx.createConvolver(); verb.buffer=impulseResponse(audioCtx,3.5,3);
    const dry=audioCtx.createGain(); dry.gain.value=0.9; const wet=audioCtx.createGain(); wet.gain.value=0.35; const mix=audioCtx.createGain(); mix.gain.value=1;
    from.connect(bass); bass.connect(lp);
    lp.connect(dry); dry.connect(mix);
    lp.connect(verb); verb.connect(wet); wet.connect(mix);
    return mix;

  } else if (mod === 'demon') {
    // Evil growl — pitch -7 + sub ring-mod + distortion + verb.
    const ring = audioCtx.createGain(); ring.gain.value=0;
    const osc  = audioCtx.createOscillator(); osc.type='square'; osc.frequency.value=55; osc.connect(ring.gain);
    const dist = audioCtx.createWaveShaper(); dist.curve=distCurve(45); dist.oversample='4x';
    const bass = audioCtx.createBiquadFilter(); bass.type='lowshelf'; bass.frequency.value=200; bass.gain.value=6;
    const verb = audioCtx.createConvolver(); verb.buffer=impulseResponse(audioCtx,2.5,3);
    const dry=audioCtx.createGain(); dry.gain.value=0.85; const wet=audioCtx.createGain(); wet.gain.value=0.3; const mix=audioCtx.createGain(); mix.gain.value=1;
    from.connect(ring); ring.connect(dist); dist.connect(bass);
    bass.connect(dry); dry.connect(mix);
    bass.connect(verb); verb.connect(wet); wet.connect(mix);
    osc.start(); _activeOscs.push(osc);
    return mix;

  } else if (mod === 'ghost') {
    // Airy spooky whisper — highpass + shimmery LFO delay + big reverb.
    const hp  = audioCtx.createBiquadFilter(); hp.type='highpass'; hp.frequency.value=400;
    const d1  = audioCtx.createDelay(0.05); d1.delayTime.value=0.015;
    const lfo = audioCtx.createOscillator(); lfo.frequency.value=3;
    const lg  = audioCtx.createGain(); lg.gain.value=0.006; lfo.connect(lg); lg.connect(d1.delayTime);
    const verb= audioCtx.createConvolver(); verb.buffer=impulseResponse(audioCtx,3,4);
    const dry=audioCtx.createGain(); dry.gain.value=0.6; const wet=audioCtx.createGain(); wet.gain.value=0.5; const mix=audioCtx.createGain(); mix.gain.value=1;
    from.connect(hp);
    hp.connect(dry); dry.connect(mix);
    hp.connect(d1); d1.connect(verb); verb.connect(wet); wet.connect(mix);
    lfo.start(); _activeOscs.push(lfo);
    return mix;

  } else if (mod === 'phone') {
    // Classic telephone — tight bandpass + light grit.
    const hp   = audioCtx.createBiquadFilter(); hp.type='highpass'; hp.frequency.value=350; hp.Q.value=0.8;
    const lp   = audioCtx.createBiquadFilter(); lp.type='lowpass'; lp.frequency.value=3200; lp.Q.value=0.8;
    const dist = audioCtx.createWaveShaper(); dist.curve=distCurve(20); dist.oversample='2x';
    const mid  = audioCtx.createBiquadFilter(); mid.type='peaking'; mid.frequency.value=1500; mid.gain.value=4;
    from.connect(hp); hp.connect(lp); lp.connect(dist); dist.connect(mid);
    return mid;

  } else if (mod === 'drunk') {
    // Seasick wobble — slow deep LFO-modulated delay.
    const d1  = audioCtx.createDelay(0.1); d1.delayTime.value=0.03;
    const lfo = audioCtx.createOscillator(); lfo.frequency.value=1.8;
    const lg  = audioCtx.createGain(); lg.gain.value=0.018; lfo.connect(lg); lg.connect(d1.delayTime);
    const dry=audioCtx.createGain(); dry.gain.value=0.5; const wet=audioCtx.createGain(); wet.gain.value=0.7; const mix=audioCtx.createGain(); mix.gain.value=1;
    from.connect(dry); dry.connect(mix);
    from.connect(d1); d1.connect(wet); wet.connect(mix);
    lfo.start(); _activeOscs.push(lfo);
    return mix;

  } else if (mod === 'stitch') {
    // Raspy little gremlin (Stitch-ish) — pitch -1 + grit + rasp peak + subtle ring.
    const ring = audioCtx.createGain(); ring.gain.value=0;
    const osc  = audioCtx.createOscillator(); osc.type='sine'; osc.frequency.value=120; osc.connect(ring.gain);
    const dist = audioCtx.createWaveShaper(); dist.curve=distCurve(35); dist.oversample='4x';
    const rasp = audioCtx.createBiquadFilter(); rasp.type='peaking'; rasp.frequency.value=2500; rasp.gain.value=6; rasp.Q.value=2;
    const dry=audioCtx.createGain(); dry.gain.value=0.7; const wet=audioCtx.createGain(); wet.gain.value=0.5; const mix=audioCtx.createGain(); mix.gain.value=1;
    from.connect(dry); dry.connect(mix);
    from.connect(ring); ring.connect(wet); wet.connect(mix);
    mix.connect(dist); dist.connect(rasp);
    osc.start(); _activeOscs.push(osc);
    return rasp;

  } else if (mod === 'bear') {
    // Warm slow mellow (Winnie-the-Pooh vibe) — pitch -4 + cozy low-mid + soft top.
    const bass = audioCtx.createBiquadFilter(); bass.type='lowshelf'; bass.frequency.value=250; bass.gain.value=5;
    const soft = audioCtx.createBiquadFilter(); soft.type='lowpass'; soft.frequency.value=4000;
    from.connect(bass); bass.connect(soft); return soft;

  } else if (mod === 'tvhost') {
    // Bold clean announcer — presence + body, no distortion.
    const body = audioCtx.createBiquadFilter(); body.type='lowshelf'; body.frequency.value=120; body.gain.value=3;
    const pres = audioCtx.createBiquadFilter(); pres.type='peaking'; pres.frequency.value=3000; pres.gain.value=5; pres.Q.value=1;
    const air  = audioCtx.createBiquadFilter(); air.type='highshelf'; air.frequency.value=8000; air.gain.value=2;
    from.connect(body); body.connect(pres); pres.connect(air); return air;

  } else if (mod === 'cave') {
    // Booming cave monster — pitch -6 + huge reverb + low body.
    const bass = audioCtx.createBiquadFilter(); bass.type='lowshelf'; bass.frequency.value=200; bass.gain.value=7;
    const verb = audioCtx.createConvolver(); verb.buffer=impulseResponse(audioCtx,4,2.5);
    const dry=audioCtx.createGain(); dry.gain.value=0.8; const wet=audioCtx.createGain(); wet.gain.value=0.45; const mix=audioCtx.createGain(); mix.gain.value=1;
    from.connect(bass);
    bass.connect(dry); dry.connect(mix);
    bass.connect(verb); verb.connect(wet); wet.connect(mix);
    return mix;
  }

  return from;
}

// Builds tuning FX (echo/fan/alien/autotune sliders) after masterGain.
// Returns last node, or null if it connected to vd itself.
function buildTuningSection(from) {
  const t = tuningState;
  const hasAny = t.echo > 0 || t.fan > 0 || t.alien > 0 || t.autotune > 0;
  if (!hasAny) return from; // nothing active — pass the signal straight through

  let cur = from;

  // Echo slider
  if (t.echo > 0) {
    const wet   = t.echo / 100;
    const delay = audioCtx.createDelay(1.0); delay.delayTime.value = 0.3;
    const fb    = audioCtx.createGain();    fb.gain.value = wet * 0.48;
    const mix   = audioCtx.createGain();    mix.gain.value = 1;
    const wetG  = audioCtx.createGain();    wetG.gain.value = wet * 0.65;
    cur.connect(mix);           // dry path
    cur.connect(delay);
    delay.connect(fb); fb.connect(delay);
    delay.connect(wetG); wetG.connect(mix);
    cur = mix;
  }

  // Fan slider (tremolo)
  if (t.fan > 0) {
    const depth    = t.fan / 100;
    const tG       = audioCtx.createGain(); tG.gain.value = 1;
    const lfo      = audioCtx.createOscillator(); lfo.frequency.value = 8 + depth * 14;
    const lfoG     = audioCtx.createGain(); lfoG.gain.value = depth * 0.45;
    lfo.connect(lfoG); lfoG.connect(tG.gain);
    cur.connect(tG); cur = tG;
    lfo.start(); _activeOscs.push(lfo);
  }

  // Alien slider (flanger)
  if (t.alien > 0) {
    const depth = t.alien / 100;
    const d1    = audioCtx.createDelay(0.05); d1.delayTime.value = 0.008 + depth * 0.014;
    const d2    = audioCtx.createDelay(0.05); d2.delayTime.value = 0.015 + depth * 0.014;
    const lfo   = audioCtx.createOscillator(); lfo.frequency.value = 4 + depth * 10;
    const lg    = audioCtx.createGain(); lg.gain.value = 0.005 + depth * 0.007;
    lfo.connect(lg); lg.connect(d1.delayTime); lg.connect(d2.delayTime);
    const wetG  = audioCtx.createGain(); wetG.gain.value = depth * 0.8;
    const mix   = audioCtx.createGain(); mix.gain.value = 1;
    cur.connect(mix);
    cur.connect(d1); cur.connect(d2);
    d1.connect(wetG); d2.connect(wetG); wetG.connect(mix);
    cur = mix;
    lfo.start(); _activeOscs.push(lfo);
  }

  // Autotune slider (chromatic band-pass comb)
  if (t.autotune > 0) {
    const depth = t.autotune / 100;
    // Two octaves of chromatic notes for richer effect
    const freqs = [130.8,138.6,146.8,155.6,164.8,174.6,185,196,207.7,220,233.1,246.9,
                   261.6,277.2,293.7,311.1,329.6,349.2,370,392,415.3,440,466.2,493.9];
    const mix   = audioCtx.createGain(); mix.gain.value = depth;
    const dry   = audioCtx.createGain(); dry.gain.value = 1 - depth * 0.5;
    cur.connect(dry);
    freqs.forEach(f => {
      const bp = audioCtx.createBiquadFilter();
      bp.type = 'bandpass'; bp.frequency.value = f; bp.Q.value = 18;
      cur.connect(bp); bp.connect(mix);
    });
    const out = audioCtx.createGain(); out.gain.value = 1;
    dry.connect(out); mix.connect(out);
    cur = out;
  }

  return cur; // last node — caller connects it into masterGain
}

// ─── DSP helpers ──────────────────────────────────────────────
function distCurve(amount) {
  const n = 512, c = new Float32Array(n), k = amount;
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / n - 1;
    c[i] = (Math.PI + k) * x / (Math.PI + k * Math.abs(x));
  }
  return c;
}

function impulseResponse(ctx, dur, decay) {
  const len = Math.floor(ctx.sampleRate * dur);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < len; i++)
      ch[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  return buf;
}

// ─── Tuning slider state ──────────────────────────────────────
const tuningState = { pitch: 0, speed: 1, volume: 100, echo: 0, fan: 0, alien: 0, autotune: 0 };

// Extra effect nodes (rebuilt when sliders change)
let echoNodes   = null;
let fanNodes    = null;
let alienNodes  = null;
let tuneNodes   = null;

// Reset every tuning slider + state back to defaults (used by the Normal effect)
function resetTuningToDefaults() {
  const defaults = { pitchSlider: 0, speedSlider: 1, volumeSlider: 100,
                     echoSlider: 0, fanSlider: 0, alienSlider: 0, autotuneSlider: 0 };
  Object.entries(defaults).forEach(([id, val]) => {
    const el = document.getElementById(id);
    if (el) { el.value = val; el.dispatchEvent(new Event('input')); }
  });
  document.getElementById('saveModWrap').classList.add('hidden'); // hide save btn again
}

function markTuningDirty() {
  document.getElementById('saveModWrap').classList.remove('hidden');
}

// ─── Sliders ──────────────────────────────────────────────────
document.getElementById('pitchSlider').addEventListener('input', e => {
  tuningState.pitch = parseFloat(e.target.value);
  document.getElementById('pitchVal').textContent = (tuningState.pitch >= 0 ? '+' : '') + tuningState.pitch;
  if (pitchNode) pitchNode.port.postMessage({ type: 'pitch', value: tuningState.pitch });
  rebuildChain();  // insert/remove pitchNode in graph depending on whether pitch != 0
  markTuningDirty();
});

document.getElementById('speedSlider').addEventListener('input', e => {
  tuningState.speed = parseFloat(e.target.value);
  document.getElementById('speedVal').textContent = tuningState.speed.toFixed(2) + 'x';
  if (pitchNode) pitchNode.port.postMessage({ type: 'speed', value: tuningState.speed });
  markTuningDirty();
});

document.getElementById('volumeSlider').addEventListener('input', e => {
  // Same aggressive curve as the soundboard/musicboard sliders past 100% —
  // 300% should genuinely be ear-splitting, not just a bigger-sounding number.
  masterVolume = sliderToGain(e.target.value);
  tuningState.volume = parseFloat(e.target.value);
  const label = parseFloat(e.target.value) > 100 ? `🔥 ${e.target.value}%` : `${e.target.value}%`;
  document.getElementById('volumeVal').textContent = label;
  if (masterGainNode && audioCtx) masterGainNode.gain.setTargetAtTime(masterVolume, audioCtx.currentTime, 0.02);
  markTuningDirty();
});

document.getElementById('echoSlider').addEventListener('input', e => {
  tuningState.echo = parseFloat(e.target.value);
  document.getElementById('echoVal').textContent = tuningState.echo + '%';
  applyTuningEffects();
  markTuningDirty();
});

document.getElementById('fanSlider').addEventListener('input', e => {
  tuningState.fan = parseFloat(e.target.value);
  document.getElementById('fanVal').textContent = tuningState.fan + '%';
  applyTuningEffects();
  markTuningDirty();
});

document.getElementById('alienSlider').addEventListener('input', e => {
  tuningState.alien = parseFloat(e.target.value);
  document.getElementById('alienVal').textContent = tuningState.alien + '%';
  applyTuningEffects();
  markTuningDirty();
});

document.getElementById('autotuneSlider').addEventListener('input', e => {
  tuningState.autotune = parseFloat(e.target.value);
  document.getElementById('autotuneVal').textContent = tuningState.autotune + '%';
  applyTuningEffects();
  markTuningDirty();
});

// (Removed a legacy duplicate applyTuningEffects that manually rewired
//  masterGainNode and dropped the monitor/dry path — it killed the mic when a
//  tuning slider was touched. The slider handlers now use the canonical
//  applyTuningEffects() above, which calls rebuildChain() → buildTuningSection().)

// ─── Soundboard volume ─────────────────────────────────────────
// slider 0-150, maps to gain 0-5.0 (above 100% = amplification via GainNode)
function sliderToGain(val) {
  const pct = parseFloat(val);
  // 0-100% → gain 0.0–1.0 (normal)
  // 100-300% → gain 1.0–10.0 (amplification, logarithmic feel)
  if (pct <= 100) return pct / 100;
  return 1 + Math.pow((pct - 100) / 200, 1.5) * 9; // 300% = ~10x gain
}

// Push a new gain onto a sound that's already playing, on both of its routes.
// Local always has a GainNode. The cable route has one too when the sink-bound
// AudioContext path was used (so >100% is louder for listeners as well); if it
// fell back to the plain element it can only do .volume, which caps at 1.0.
function applyLiveGain(s, gain) {
  if (s.gainNode) s.gainNode.gain.value = gain;
  if (s.cableGainNode) {
    s.cableGainNode.gain.value = gain;
  } else if (s.routeAudio) {
    s.routeAudio.volume = Math.min(gain, 1);
  }
}

document.getElementById('sbVolume').addEventListener('input', e => {
  sbVolume = sliderToGain(e.target.value);
  const label = parseFloat(e.target.value) > 100
    ? `🔥 ${e.target.value}%`
    : `${e.target.value}%`;
  document.getElementById('sbVolumeVal').textContent = label;
  // Live-update already-playing sounds — see applyLiveGain().
  sounds.forEach(s => {
    if (s.board === 'music' || s.board === 'tts') return;
    applyLiveGain(s, sbVolume);
  });
});

document.getElementById('musicVolume').addEventListener('input', e => {
  musicVolume = sliderToGain(e.target.value);
  const label = parseFloat(e.target.value) > 100
    ? `🔥 ${e.target.value}%`
    : `${e.target.value}%`;
  document.getElementById('musicVolumeVal').textContent = label;
  sounds.forEach(s => {
    if ((s.board || 'sound') !== 'music') return;
    applyLiveGain(s, boardVolume('music'));
  });
});

// ─── Auto-duck: lower music while you talk ────────────────────
// Reads the mic analyser on its own timer (not the level meter's rAF, which
// stops when the window is minimized — exactly when you're in-game talking).
// Fast attack so music dips as soon as you speak; a short hold + slow release
// so it doesn't pump between words. Applies to Musicboard + the Web Audio page.
(function initAutoDuck() {
  const DUCK_LEVEL = 0.25;   // music drops to 25% of its slider while talking
  const THRESHOLD  = 0.035;  // mic RMS that counts as talking
  const HOLD_MS    = 600;    // keep ducked this long after you stop
  const ATTACK     = 0.35;   // per-tick step toward ducked (fast)
  const RELEASE    = 0.06;   // per-tick step back to normal (slow fade-up)
  const toggle = document.getElementById('musicAutoDuck');
  let enabled = true;
  try { enabled = localStorage.getItem('musicAutoDuck') !== '0'; } catch (_) {}
  if (toggle) {
    toggle.checked = enabled;
    toggle.addEventListener('change', () => {
      enabled = toggle.checked;
      try { localStorage.setItem('musicAutoDuck', enabled ? '1' : '0'); } catch (_) {}
    });
  }
  let buf = null, lastVoice = 0, lastApplied = 1;
  setInterval(() => {
    let talking = false;
    if (enabled && analyser) {
      if (!buf || buf.length !== analyser.fftSize) buf = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      if (Math.sqrt(sum / buf.length) > THRESHOLD) lastVoice = performance.now();
      talking = performance.now() - lastVoice < HOLD_MS;
    }
    const target = talking ? DUCK_LEVEL : 1;
    duckFactor += (target - duckFactor) * (target < duckFactor ? ATTACK : RELEASE);
    if (Math.abs(duckFactor - target) < 0.005) duckFactor = target;
    if (Math.abs(duckFactor - lastApplied) < 0.002) return;
    lastApplied = duckFactor;
    sounds.forEach(s => { if (s.board === 'music' && s.playing) applyLiveGain(s, boardVolume('music')); });
    if (typeof window._waSetDuck === 'function') window._waSetDuck(duckFactor);
  }, 50);
})();

document.getElementById('ttsVolume').addEventListener('input', e => {
  ttsVolume = sliderToGain(e.target.value);
  const label = parseFloat(e.target.value) > 100
    ? `🔥 ${e.target.value}%`
    : `${e.target.value}%`;
  document.getElementById('ttsVolumeVal').textContent = label;
  sounds.forEach(s => {
    if (s.board !== 'tts') return;
    applyLiveGain(s, ttsVolume);
  });
});

// ─── Stop all ─────────────────────────────────────────────────
document.getElementById('stopAll').addEventListener('click', () => {
  sounds.forEach(s => { if (s.playing) stopSound(s.id); });
  setStatus('All sounds stopped');
});
document.getElementById('stopAllMusic').addEventListener('click', () => {
  sounds.forEach(s => { if (s.playing) stopSound(s.id); });
  setStatus('All music stopped');
});
document.getElementById('stopAllTts').addEventListener('click', () => {
  sounds.forEach(s => { if (s.playing) stopSound(s.id); });
  setStatus('All sounds stopped');
});

// ─── Add sound modal ──────────────────────────────────────────
const EMOJIS = ['🔊','🎵','💥','😂','🎤','🎶','🔔','💣','🚀','🎸','🥁','🎹','🦄','👻','🤖','🎺','🦁','💀','🔥','❄️','⚡','🎃','🌊','🎯'];
let pendingFilePath = null;
let selectedEmoji   = '🔊';
let addTargetBoard  = 'sound';

const modalHtml = `
<div class="modal-backdrop hidden" id="addModal">
  <div class="modal">
    <h3>Add Sound</h3>
    <div class="modal-field">
      <label>Name</label>
      <input type="text" id="soundName" placeholder="My Sound" maxlength="30" />
    </div>
    <div class="modal-field">
      <label>Audio File</label>
      <button class="file-pick-btn" id="filePickBtn">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
          <polyline points="17 8 12 3 7 8"/>
          <line x1="12" y1="3" x2="12" y2="15"/>
        </svg>
        <span class="file-pick-path" id="filePickPath">Choose audio file…</span>
      </button>
    </div>
    <div class="modal-field">
      <label>Icon</label>
      <div class="emoji-row" id="emojiRow"></div>
    </div>
    <div class="modal-actions">
      <button class="btn-cancel" id="modalCancel">Cancel</button>
      <button class="btn-confirm" id="modalConfirm" disabled>Add Sound</button>
    </div>
  </div>
</div>`;
document.body.insertAdjacentHTML('beforeend', modalHtml);

function openAddModal(board = 'sound') {
  addTargetBoard = board;
  pendingFilePath = null; selectedEmoji = '🔊';
  const isMusic = board === 'music';
  document.querySelector('#addModal h3').textContent = isMusic ? 'Add Music' : 'Add Sound';
  document.getElementById('modalConfirm').textContent = isMusic ? 'Add Music' : 'Add Sound';
  document.getElementById('soundName').value = '';
  document.getElementById('filePickPath').textContent = 'Choose audio file…';
  document.getElementById('modalConfirm').disabled = true;
  buildIconPicker(document.getElementById('emojiRow'), EMOJIS, '🔊', v => { selectedEmoji = v; });
  document.getElementById('addModal').classList.remove('hidden');
  document.getElementById('soundName').focus();
}

function closeModal() { document.getElementById('addModal').classList.add('hidden'); }

document.getElementById('sbAddBtn').addEventListener('click', () => openAddModal('sound'));
document.getElementById('musicAddBtn').addEventListener('click', () => openAddModal('music'));
document.getElementById('modalCancel').addEventListener('click', closeModal);
document.getElementById('addModal').addEventListener('click', e => {
  if (e.target === document.getElementById('addModal')) closeModal();
});

document.getElementById('filePickBtn').addEventListener('click', async () => {
  const fp = await ipcRenderer.invoke('open-audio-file');
  if (!fp) return;
  pendingFilePath = fp;
  const name = fp.split(/[\\/]/).pop();
  document.getElementById('filePickPath').textContent = name;
  const ni = document.getElementById('soundName');
  if (!ni.value) ni.value = name.replace(/\.[^.]+$/, '').slice(0, 30);
  document.getElementById('modalConfirm').disabled = false;
});

document.getElementById('soundName').addEventListener('input', () => {
  document.getElementById('modalConfirm').disabled = !pendingFilePath;
});

document.getElementById('modalConfirm').addEventListener('click', () => {
  if (!pendingFilePath) return;
  const name = document.getElementById('soundName').value.trim() || (addTargetBoard === 'music' ? 'Music' : 'Sound');
  addSoundToBoard(name, selectedEmoji, pendingFilePath, addTargetBoard);
  closeModal();
});

// ─── Soundboard ────────────────────────────────────────────────
// Each sound is played through its own AudioContext so we can:
//   1. Route to CABLE Input via setSinkId on a MediaStreamDestination audio element
//   2. Apply a GainNode with gain > 1 for amplification beyond 100%
// Shape: { id, name, emoji, filePath, sbCtx, gainNode, sourceNode, playing }

function addSoundToBoard(name, emoji, filePath, board = 'sound') {
  const id = Date.now().toString();

  if (DEV_MODE) {
    // Bake into presets: copy the audio file into the bundled preset-sounds folder
    try {
      if (!fs.existsSync(PRESET_SOUND_DIR)) fs.mkdirSync(PRESET_SOUND_DIR, { recursive: true });
      const ext      = path.extname(filePath) || '.mp3';
      const safeBase = name.replace(/[^a-z0-9]+/gi, '_').toLowerCase() || 'sound';
      const fileName = `${safeBase}_${id}${ext}`;
      const destPath = path.join(PRESET_SOUND_DIR, fileName);
      fs.copyFileSync(filePath, destPath);

      presets.sounds.push({ id, name, emoji, file: fileName, board });
      savePresetsFile();

      sounds.push({ id, name, emoji, filePath: destPath, board, isPreset: true, sbCtx: null, gainNode: null, sourceNode: null, playing: false });
      renderSoundGrid();
      setStatus('★ PRESET added: ' + name);
      return;
    } catch (e) {
      console.warn('Preset bake failed, falling back to personal:', e);
    }
  }

  // Personal sound
  sounds.push({ id, name, emoji, filePath, board, isPreset: false, sbCtx: null, gainNode: null, sourceNode: null, playing: false });
  saveSounds();
  renderSoundGrid();
  setStatus('Added: ' + name);
}

function renderSoundGrid() {
  renderBoard('sound', 'sbGrid', 'sbAddBtn');
  renderBoard('music', 'musicGrid', 'musicAddBtn');
  renderBoard('tts', 'ttsGrid', 'ttsNoBtn');
  const ttsEmpty = document.getElementById('ttsEmpty');
  if (ttsEmpty) ttsEmpty.style.display = sounds.some(s => s.board === 'tts') ? 'none' : '';
}

function renderBoard(board, gridId, addBtnId) {
  const grid = document.getElementById(gridId);
  if (!grid) return;
  grid.querySelectorAll('.sound-cell').forEach(el => el.remove());
  const addBtn = document.getElementById(addBtnId);
  // Add button lives at the START of the grid (newest sound goes right after it).
  if (addBtn && grid.firstElementChild !== addBtn) grid.prepend(addBtn);
  let list = sounds.filter(s => (s.board || 'sound') === board);
  // Newest → oldest everywhere (freshly added ones show at the top, same as TTS)
  list = list.slice().reverse();
  list.forEach(s => {
    const cell = document.createElement('div');
    cell.className = 'sound-cell';
    cell.dataset.id = s.id;
    cell.innerHTML = `
      <div class="sound-card${s.playing ? ' playing' : ''}${s.isPreset ? ' preset-card' : ''}">
        <button class="card-menu" title="Options">${DOTS_SVG}</button>
        ${s.isPreset ? '<span class="preset-badge" title="Preset">★</span>' : ''}
        <div class="card-emoji">${iconHtml(s.emoji, 'card')}</div>
        ${s.playing ? '<div class="wave-bars"><span></span><span></span><span></span><span></span></div>' : ''}
      </div>
      <div class="cell-name">${escHtml(s.name)}</div>`;
    cell.querySelector('.sound-card').addEventListener('click', e => {
      if (e.target.closest('.card-menu')) return;
      if (moveMode) return;
      toggleSound(s.id);
    });
    cell.querySelector('.card-menu').addEventListener('click', e => {
      e.stopPropagation();
      openContextMenu(e.currentTarget, 'sound', s.id);
    });
    grid.appendChild(cell); // addBtn already sits first; cells just stack after it in list order
  });
}

function toggleSound(id) {
  const s = sounds.find(x => x.id === id);
  if (s) s.playing ? stopSound(id) : playSound(id);
}

// ─── Transport bar (now-playing seek/pause/stop) ──────────────
// Multi-row now-playing stack: one row per sound currently playing (from
// either soundboard or musicboard — both flow through the same playSound()),
// so several can be independently paused/resumed/seeked/stopped at once.
// Newest sound's row renders at the top of the stack (see .transport-stack's
// column-reverse in style.css); each row is created on show() and torn down
// on hide() rather than one shared bar being repainted.
const Transport = (() => {
  const stack = document.getElementById('transportStack');
  const rows  = new Map(); // sound id -> { el, seek, curEl, durEl, raf, dragging, s }

  function fmt(t) {
    if (!isFinite(t) || t < 0) t = 0;
    const m = Math.floor(t / 60), s = Math.floor(t % 60);
    return m + ':' + String(s).padStart(2, '0');
  }

  function tick(row) {
    const s = row.s;
    if (s.sourceEl) {
      const el = s.sourceEl;
      const dur = el.duration || 0;
      if (!row.dragging) {
        const pct = dur ? (el.currentTime / dur) * 100 : 0;
        row.seek.value = dur ? Math.round((el.currentTime / dur) * 1000) : 0;
        row.seek.style.setProperty('--seek', pct + '%');
        row.curEl.textContent = fmt(el.currentTime);
      }
      row.durEl.textContent = fmt(dur);
    }
    row.raf = requestAnimationFrame(() => tick(row));
  }

  function show(s) {
    hide(s); // replace any existing row for this same sound (e.g. re-triggered)

    const el = document.createElement('div');
    el.className = 'transport-bar';
    el.innerHTML =
      `<div class="tp-icon">${iconHtml(s.emoji, 'tp')}</div>` +
      `<div class="tp-main">` +
        `<div class="tp-meta">` +
          `<span class="tp-title">${escHtml(s.name || 'Playing')}</span>` +
          `<span class="tp-time"><span class="tp-cur">0:00</span> / <span class="tp-dur">0:00</span></span>` +
        `</div>` +
        `<div class="tp-seek"><input type="range" class="tp-seek-input" min="0" max="1000" value="0" step="1" /></div>` +
      `</div>` +
      `<div class="tp-controls">` +
        `<button class="tp-btn tp-play" title="Pause / Resume">` +
          `<svg class="tp-ic-pause" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>` +
          `<svg class="tp-ic-play" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>` +
        `</button>` +
        `<button class="tp-btn tp-stop" title="Stop"><svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg></button>` +
      `</div>`;
    stack.appendChild(el);

    const row = {
      el, s,
      seek:  el.querySelector('.tp-seek-input'),
      curEl: el.querySelector('.tp-cur'),
      durEl: el.querySelector('.tp-dur'),
      raf: null, dragging: false,
    };
    rows.set(s.id, row);

    row.seek.addEventListener('input', () => {
      row.dragging = true;
      row.seek.style.setProperty('--seek', (row.seek.value / 1000) * 100 + '%');
      if (s.sourceEl && s.sourceEl.duration) row.curEl.textContent = fmt((row.seek.value / 1000) * s.sourceEl.duration);
    });
    const commitSeek = () => {
      if (s.sourceEl && s.sourceEl.duration) {
        const t = (row.seek.value / 1000) * s.sourceEl.duration;
        s.sourceEl.currentTime = t;
        if (s.routeAudio) { try { s.routeAudio.currentTime = t; } catch (_) {} }
      }
      row.dragging = false;
    };
    row.seek.addEventListener('change', commitSeek);
    row.seek.addEventListener('mouseup', commitSeek);

    el.querySelector('.tp-play').addEventListener('click', () => {
      if (!s.sourceEl) return;
      if (s.sourceEl.paused) {
        s.sourceEl.play().catch(() => {});
        if (s.routeAudio) s.routeAudio.play().catch(() => {});
        setPaused(s, false);
        setStatus('Playing: ' + s.name);
      } else {
        s.sourceEl.pause();
        if (s.routeAudio) { try { s.routeAudio.pause(); } catch (_) {} }
        setPaused(s, true);
        setStatus('Paused: ' + s.name);
      }
    });
    el.querySelector('.tp-stop').addEventListener('click', () => stopSound(s.id));

    row.raf = requestAnimationFrame(() => tick(row));
  }

  function setPaused(s, p) {
    const row = rows.get(s.id);
    if (row) row.el.classList.toggle('paused', p);
  }

  function hide(s) {
    if (!s) return;
    const row = rows.get(s.id);
    if (!row) return;
    if (row.raf) cancelAnimationFrame(row.raf);
    row.el.remove();
    rows.delete(s.id);
  }

  return { show, hide, setPaused };
})();

// Wires a <audio src=fileUrl> element through AudioContext → GainNode →
// MediaStreamDestination, then plays THAT stream through a second, silent
// output element (optionally sent to a specific device via setSinkId). Once
// createMediaElementSource() taps `el`, its sound stops going to the normal
// speakers on its own — only the gained copy plays, out the output element.
// `el` itself is kept alive purely so callers (Transport) still get a normal
// HTMLMediaElement to seek/pause/read .duration from.
function wireGainedOutput(el, gainValue, sinkId) {
  const ctx = new AudioContext();
  const source = ctx.createMediaElementSource(el);
  const gainNode = ctx.createGain();
  gainNode.gain.value = gainValue;
  const dest = ctx.createMediaStreamDestination();
  source.connect(gainNode).connect(dest);

  const outEl = new Audio();
  outEl.srcObject = dest.stream;
  outEl.volume = 1;
  // setSinkId MUST resolve before play() when routing to a non-default device
  // (e.g. CABLE Input) — calling play() first races the device switch and can
  // leave the audio silently playing on the default output instead, which is
  // exactly the "cable gets nothing" bug this replaces. Matches
  // routeStreamToCable's proven ordering. If the sink switch itself fails,
  // stay silent rather than fall back to default speakers — that path already
  // has its own separate rig (the local one) playing it; falling back here
  // would just double it up on the user's own speakers.
  if (sinkId && typeof outEl.setSinkId === 'function') {
    outEl.setSinkId(sinkId)
      .then(() => outEl.play().catch(() => {}))
      .catch(() => {});
  } else {
    outEl.play().catch(() => {});
  }
  return { ctx, gainNode, outEl };
}

// Does this Chromium honour `new AudioContext({ sinkId })`? Probed once and
// cached. We can't just feature-detect a property — an older build happily
// ignores an unknown constructor option and silently gives you the DEFAULT
// output device, which for the cable route means blasting amplified audio out
// the user's speakers. So we construct a throwaway context and confirm it
// actually reports the sinkId we asked for before trusting it anywhere.
let _sinkCtxSupport = null;
function audioContextSupportsSinkId(sinkId) {
  if (_sinkCtxSupport !== null) return _sinkCtxSupport;
  _sinkCtxSupport = false;
  try {
    const probe = new AudioContext({ sinkId });
    // Chromium exposes the bound device as ctx.sinkId (a string deviceId, or
    // '' for default). Only trust it if it echoes back what we asked for.
    _sinkCtxSupport = (probe.sinkId === sinkId);
    try { probe.close(); } catch (_) {}
  } catch (_) {
    _sinkCtxSupport = false;
  }
  return _sinkCtxSupport;
}

// Play `el` through an uncapped GainNode into an AudioContext that is itself
// bound to `sinkId` — so the amplified output lands on that device directly.
// This is the whole graph: el -> gain -> ctx.destination(=the device).
// Returns null if sink-bound contexts aren't supported, so the caller can use
// its plain fallback instead of silently playing out the wrong device.
function wireGainedToSink(el, gainValue, sinkId) {
  if (!sinkId || !audioContextSupportsSinkId(sinkId)) return null;
  try {
    const ctx = new AudioContext({ sinkId });
    const gainNode = ctx.createGain();
    gainNode.gain.value = gainValue;
    ctx.createMediaElementSource(el).connect(gainNode).connect(ctx.destination);
    // Contexts can start suspended if created before a user gesture.
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return { ctx, gainNode };
  } catch (_) {
    return null;
  }
}

async function playSound(id) {
  const s = sounds.find(x => x.id === id);
  if (!s) return;
  stopSound(id);

  const fileUrl = /^https?:\/\//i.test(s.filePath)
    ? s.filePath
    : 'file:///' + s.filePath.replace(/\\/g, '/').replace(/ /g, '%20');
  const gain = boardVolume(s.board); // unclamped — can exceed 1.0 for amplification past 100%

  // 1) Local playback so YOU hear it — tapped through a GainNode so >100%
  //    actually gets louder (a plain element's .volume caps at 1.0).
  const localEl = new Audio();
  localEl.src = fileUrl;
  const localRig = wireGainedOutput(localEl, gain, null);
  localEl.play().then(() => setStatus('Playing: ' + s.name))
                .catch(err => setStatus('Playback error: ' + err.message));

  // 2) Cable route so OTHERS hear it.
  //
  // History: the first amplified version tapped the cable element through
  // createMediaElementSource -> gain -> MediaStreamDestination -> a SECOND
  // <audio> element with setSinkId. That silently killed cable audio entirely.
  // Too many fragile links: re-piping a stream through a fresh element and
  // then switching that element's sink is exactly the combination that drops.
  //
  // This version removes all of it. An AudioContext can be bound to an output
  // device at construction (`{ sinkId }`), so the graph is just
  //   element -> gain -> ctx.destination   and ctx.destination IS the cable.
  // No stream re-pipe, no second element, no post-hoc sink switch. Gain is
  // uncapped, so >100% genuinely amplifies for the people listening too.
  //
  // Gated hard: if this Chromium build doesn't honour a constructor sinkId we
  // must NOT use it, because the context would silently open on the DEFAULT
  // device and dump the (amplified!) audio out the user's speakers instead of
  // the cable. In that case we fall back to the plain element+setSinkId path
  // that is known to work, capped at 1.0 as it always was.
  // While whole-PC audio sharing is on, the system capture ALREADY carries this
  // sound to the cable (it's playing out the local device, which that capture
  // picks up). Adding our own cable copy on top would send it twice — audible
  // doubling/phasing. So let the PC share be the single path in that mode.
  let cableEl = null, cableRig = null;
  if (virtualOutputId && !pcShareIsOn()) {
    cableEl = new Audio();
    cableEl.src = fileUrl;

    cableRig = wireGainedToSink(cableEl, gain, virtualOutputId);

    if (cableRig) {
      // Gained path: element feeds the graph, so its own .volume must stay 1.
      cableEl.volume = 1;
    } else {
      // Fallback: proven plain path, element plays straight out the sink.
      cableEl.volume = Math.min(gain, 1);
      if (typeof cableEl.setSinkId === 'function') {
        try { await cableEl.setSinkId(virtualOutputId); } catch (_) {}
      }
    }
    cableEl.play().catch(() => {});
  }

  s.sourceEl = localEl;
  s.routeAudio = cableEl;
  s.sbCtx = localRig.ctx; s.gainNode = localRig.gainNode; s.localOutEl = localRig.outEl;
  s.cableCtx = cableRig ? cableRig.ctx : null;
  s.cableGainNode = cableRig ? cableRig.gainNode : null;
  s.cableOutEl = null;
  s.playing = true;
  Transport.show(s);
  renderSoundGrid();

  localEl.onerror = () => {
    setStatus('Could not play "' + s.name + '" — unsupported or corrupt file');
    cleanupSound(s); renderSoundGrid();
  };
  localEl.onended = () => {
    cleanupSound(s); renderSoundGrid(); setStatus('Ready');
  };
}

function cleanupSound(s) {
  Transport.hide(s);
  if (s.sourceEl)   { try { s.sourceEl.pause(); } catch (_) {} s.sourceEl.src = ''; s.sourceEl = null; }
  // routeAudio (cable route) is back to a plain file-backed element — see
  // playSound()'s comment on why the gained/tapped version was reverted.
  if (s.routeAudio) { try { s.routeAudio.pause(); } catch (_) {} s.routeAudio.src = ''; s.routeAudio = null; }
  if (s.localOutEl) { try { s.localOutEl.pause(); } catch (_) {} s.localOutEl.srcObject = null; s.localOutEl = null; }
  if (s.sbCtx)      { try { s.sbCtx.close(); } catch (_) {} s.sbCtx = null; }
  // Cable route's sink-bound context, when the amplified path was used.
  if (s.cableCtx)   { try { s.cableCtx.close(); } catch (_) {} s.cableCtx = null; }
  s.gainNode = null; s.cableGainNode = null; s.cableOutEl = null; s.sourceNode = null; s.playing = false;
}

function stopSound(id) {
  const s = sounds.find(x => x.id === id);
  if (!s || !s.playing) return;
  cleanupSound(s);
  renderSoundGrid();
}

function removeSound(id) {
  const s = sounds.find(x => x.id === id);
  if (!s) return;
  stopSound(id);

  if (s.isPreset) {
    if (!DEV_MODE) { setStatus('Preset sounds can\'t be removed'); return; }
    // DEV_MODE: remove from preset bundle + delete bundled file
    presets.sounds = presets.sounds.filter(p => p.id !== id);
    savePresetsFile();
    try { if (fs.existsSync(s.filePath)) fs.unlinkSync(s.filePath); } catch (_) {}
    setStatus('★ Preset sound removed: ' + s.name);
  } else {
    setStatus('Sound removed');
  }

  sounds.splice(sounds.findIndex(x => x.id === id), 1);
  saveSounds();
  renderSoundGrid();
}

// ─── Setup modal — platform tabs ──────────────────────────────
document.getElementById('bannerHelpBtn').addEventListener('click', () => {
  // opened from the top-left banner (not Jarvis) → no Back button, no Jarvis panel, no voice line
  const back = document.getElementById('setupBack'); if (back) back.classList.add('hidden');
  const panel = document.getElementById('setupJarvisPanel'); if (panel) panel.classList.add('hidden');
  document.getElementById('setupModal').classList.remove('hidden');
});
document.getElementById('setupClose').addEventListener('click', () => {
  document.getElementById('setupModal').classList.add('hidden');
});
document.getElementById('setupModal').addEventListener('click', e => {
  if (e.target === document.getElementById('setupModal'))
    document.getElementById('setupModal').classList.add('hidden');
});

document.querySelectorAll('.platform-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.platform-tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.platform-content').forEach(c => c.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById('platform-' + tab.dataset.platform).classList.add('active');
  });
});

// ─── Save Voice Mod modal ─────────────────────────────────────
const MOD_EMOJIS = ['🎤','🤖','👾','🎈','🔊','📻','🌌','👽','🧙','🐉','💀','🔥','❄️','⚡','🎸','🎺','👻','🤡','🦁','🌀','💎','🎭','🦄','🧠'];
let saveModSelectedEmoji = '🎤';

document.getElementById('saveModBtn').addEventListener('click', () => {
  saveModSelectedEmoji = '🎤';
  document.getElementById('saveModName').value = '';
  buildIconPicker(document.getElementById('saveModEmojiRow'), MOD_EMOJIS, '🎤', v => { saveModSelectedEmoji = v; });
  document.getElementById('saveModModal').classList.remove('hidden');
  document.getElementById('saveModName').focus();
});

document.getElementById('saveModCancel').addEventListener('click', () => {
  document.getElementById('saveModModal').classList.add('hidden');
});
document.getElementById('saveModModal').addEventListener('click', e => {
  if (e.target === document.getElementById('saveModModal'))
    document.getElementById('saveModModal').classList.add('hidden');
});

document.getElementById('saveModConfirm').addEventListener('click', () => {
  const name = document.getElementById('saveModName').value.trim();
  if (!name) { document.getElementById('saveModName').focus(); return; }
  const mod = {
    id: (DEV_MODE ? 'preset_' : 'custom_') + Date.now(),
    name,
    emoji: saveModSelectedEmoji,
    tuning: { ...tuningState },
  };

  if (DEV_MODE) {
    presets.mods.push(mod);
    savePresetsFile();
    addModCardToGrid(mod, true);
    setStatus('★ PRESET voice mod saved: ' + name);
  } else {
    customMods.push(mod);
    saveCustomMods();
    addModCardToGrid(mod, false);
    setStatus('Voice mod saved: ' + name);
  }

  document.getElementById('saveModModal').classList.add('hidden');
  document.getElementById('saveModWrap').classList.add('hidden');
});

function addModCardToGrid(mod, isPreset) {
  const grid = document.querySelector('.mods-grid');
  const btn = document.createElement('button');
  btn.className = 'mod-card custom-mod' + (isPreset ? ' preset-mod' : '');
  btn.dataset.mod = mod.id;
  btn._modData = mod;
  btn._isPreset = isPreset;

  btn.innerHTML = `
    <span class="card-menu mod-menu" title="Options">${DOTS_SVG}</span>
    ${isPreset ? '<span class="preset-badge" title="Preset">★</span>' : ''}
    <div class="mod-icon">${iconHtml(mod.emoji, 'mod')}</div>
    <span class="cell-name">${escHtml(mod.name)}</span>`;

  btn.addEventListener('click', e => {
    if (e.target.closest('.card-menu')) return;
    if (moveMode) return;
    document.querySelectorAll('.mod-card').forEach(c => c.classList.remove('active-mod'));
    btn.classList.add('active-mod');
    activeVoiceMod = 'none';
    applyCustomMod(mod.tuning);
    setStatus('Mod: ' + mod.name);
  });

  btn.querySelector('.card-menu').addEventListener('click', e => {
    e.stopPropagation();
    openContextMenu(e.currentTarget, 'mod', mod.id);
  });

  grid.appendChild(btn);
}

// Delete a mod by id (used by context menu)
function deleteMod(id) {
  const card = document.querySelector(`.mod-card[data-mod="${id}"]`);
  if (!card) return;
  if (card._isPreset) {
    presets.mods = presets.mods.filter(m => m.id !== id);
    savePresetsFile();
    setStatus('★ Preset mod deleted');
  } else {
    customMods = customMods.filter(m => m.id !== id);
    saveCustomMods();
    setStatus('Mod deleted');
  }
  card.remove();
}

function applyCustomMod(t) {
  // Restore sliders to saved values
  const set = (id, val, display) => {
    const el = document.getElementById(id);
    if (el) { el.value = val; el.dispatchEvent(new Event('input')); }
    const disp = document.getElementById(display);
    if (disp) disp.textContent = typeof val === 'number' ? val : val;
  };
  document.getElementById('pitchSlider').value   = t.pitch;
  document.getElementById('speedSlider').value   = t.speed;
  document.getElementById('volumeSlider').value  = t.volume;
  document.getElementById('echoSlider').value    = t.echo;
  document.getElementById('fanSlider').value     = t.fan;
  document.getElementById('alienSlider').value   = t.alien;
  document.getElementById('autotuneSlider').value = t.autotune;
  // Trigger input events so display values update, then rebuild once
  ['pitchSlider','speedSlider','volumeSlider','echoSlider','fanSlider','alienSlider','autotuneSlider']
    .forEach(id => document.getElementById(id).dispatchEvent(new Event('input')));
  rebuildChain();
}

// ─── Recording (PC audio → soundboard) ────────────────────────
let mediaRecorder = null;
let recordChunks  = [];
let recordStream  = null;
let recordTimerInt = null;
let recordStartTs = 0;
let pendingRecBlob = null;
let pendingRecExt  = 'webm';
let recPreviewAudio = null;

// Trim state
let recAudioBuffer = null;   // decoded AudioBuffer of the recording
let trimStart = 0;           // 0..1 fraction
let trimEnd   = 1;           // 0..1 fraction
let trimPlayCtx = null;      // AudioContext used for trimmed preview
let trimPlayRaf = null;

const abRecord      = document.getElementById('abRecord');
const abRecordLabel = document.getElementById('abRecordLabel');
const recordTimerEl = document.getElementById('recordTimer');

abRecord.addEventListener('click', async () => {
  // On the Music Editor page the record button drives the studio recorder.
  if (window._studioActive && window._studioRecord) {
    window._studioRecord();
    return;
  }
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    stopRecording();
  } else {
    await startRecording();
  }
});

async function startRecording() {
  try {
    // Capture desktop/system audio (main process auto-grants loopback audio)
    recordStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,           // required by getDisplayMedia, we drop the video track
      audio: true,
    });

    // Keep only audio
    recordStream.getVideoTracks().forEach(t => t.stop());
    const audioTracks = recordStream.getAudioTracks();
    if (audioTracks.length === 0) {
      setStatus('No system audio captured — make sure "share audio" is on');
      recordStream.getTracks().forEach(t => t.stop());
      return;
    }
    const audioOnly = new MediaStream(audioTracks);

    recordChunks = [];
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus' : 'audio/webm';
    pendingRecExt = 'webm';
    mediaRecorder = new MediaRecorder(audioOnly, { mimeType: mime });

    mediaRecorder.ondataavailable = e => { if (e.data.size > 0) recordChunks.push(e.data); };
    mediaRecorder.onstop = () => {
      pendingRecBlob = new Blob(recordChunks, { type: 'audio/webm' });
      openSaveRecModal();
    };

    mediaRecorder.start();
    recordStartTs = Date.now();
    abRecord.classList.add('recording');
    abRecordLabel.textContent = 'Stop';
    recordTimerEl.textContent = '0:00';
    recordTimerInt = setInterval(updateRecTimer, 250);
    setStatus('Recording PC audio…');
  } catch (err) {
    setStatus('Recording cancelled: ' + err.message);
  }
}

function updateRecTimer() {
  const s = Math.floor((Date.now() - recordStartTs) / 1000);
  recordTimerEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function stopRecording() {
  if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
  if (recordStream) { recordStream.getTracks().forEach(t => t.stop()); recordStream = null; }
  clearInterval(recordTimerInt);
  abRecord.classList.remove('recording');
  abRecordLabel.textContent = 'Record';
  recordTimerEl.textContent = '';
  setStatus('Recording stopped');
}

// ─── Clip Last Few Seconds ─────────────────────────────────────
// Step 1: pick how far back to reach (5-60s) → Step 2: reuses the exact same
// trim/save overlay as the Record button, just pre-loaded with the grabbed
// audio instead of a fresh live recording.
const abClipLast        = document.getElementById('abClipLast');
const clipLastModal      = document.getElementById('clipLastModal');
const clipLastSlider     = document.getElementById('clipLastSlider');
const clipLastVal        = document.getElementById('clipLastVal');
const clipLastCancelBtn  = document.getElementById('clipLastCancel');
const clipLastContinueBtn= document.getElementById('clipLastContinue');

if (abClipLast) abClipLast.addEventListener('click', () => {
  if (!clipRollRecorder) {
    setStatus('Mic isn\'t active yet — turn it on first, then there\'ll be something to clip.');
    return;
  }
  clipLastSlider.value = 5;
  clipLastVal.textContent = '5';
  clipLastModal.classList.remove('hidden');
});
if (clipLastSlider) clipLastSlider.addEventListener('input', () => {
  // clamp defensively even though min/max on the <input> already enforce 5-60
  const v = Math.max(5, Math.min(60, +clipLastSlider.value));
  clipLastVal.textContent = v;
});
if (clipLastCancelBtn) clipLastCancelBtn.addEventListener('click', () => clipLastModal.classList.add('hidden'));
const clipLastXBtn = document.getElementById('clipLastX');
if (clipLastXBtn) clipLastXBtn.addEventListener('click', () => clipLastModal.classList.add('hidden'));
if (clipLastModal) clipLastModal.addEventListener('click', e => { if (e.target === clipLastModal) clipLastModal.classList.add('hidden'); });

if (clipLastContinueBtn) clipLastContinueBtn.addEventListener('click', () => {
  const seconds = Math.max(5, Math.min(60, +clipLastSlider.value || 5));
  const blob = grabLastSeconds(seconds);
  if (!blob) {
    setStatus('Nothing to clip yet — give it a few seconds of mic audio first.');
    return;
  }
  clipLastModal.classList.add('hidden');
  pendingRecBlob = blob;
  pendingRecExt = 'webm';
  // Once the waveform is decoded, snap the trim handles to approximately the
  // requested window (the tail end of whatever we grabbed) — the buffer often
  // runs a little longer than asked for, so this gets the user close to
  // "just the last N seconds" instead of the whole grabbed blob, and they can
  // still drag the handles further if they want more/less.
  Promise.resolve(openSaveRecModal()).then(() => {
    if (!recAudioBuffer) return;
    const dur = recAudioBuffer.duration;
    trimStart = dur > seconds ? Math.max(0, (dur - seconds) / dur) : 0;
    trimEnd = 1;
    updateTrimUI();
  });
});

// ─── Save recording modal ─────────────────────────────────────
let recSelectedEmoji = '🎙️';
const REC_EMOJIS = ['🎙️','🔊','🎵','😂','💥','🎶','🔔','💣','🚀','🎸','🔥','💀','⚡','🎯','👾','📢'];

// Returns the decodeAndDrawWaveform() promise so callers that need to act
// once the waveform/duration is actually known (e.g. Clip Last Few Seconds
// snapping the trim handles) can .then() it instead of polling.
function openSaveRecModal() {
  recSelectedEmoji = '🎙️';
  document.getElementById('recName').value = '';
  document.getElementById('recPreviewLabel').textContent = 'Tap to preview your clip';

  buildIconPicker(document.getElementById('recEmojiRow'), REC_EMOJIS, '🎙️', v => { recSelectedEmoji = v; });

  // Reset trim to full range, then decode + draw the waveform
  trimStart = 0; trimEnd = 1;
  recAudioBuffer = null;
  updateTrimUI();
  const decoded = decodeAndDrawWaveform();

  document.getElementById('saveRecModal').classList.remove('hidden');
  document.getElementById('recName').focus();
  return decoded;
}

function closeSaveRecModal() {
  document.getElementById('saveRecModal').classList.add('hidden');
  stopTrimPreview();
}

// ─── Decode + draw waveform ───────────────────────────────────
async function decodeAndDrawWaveform() {
  const canvas = document.getElementById('waveformCanvas');
  const ctx2d = canvas.getContext('2d');
  // Size canvas to its display size
  const wrap = document.getElementById('waveformWrap');
  const w = canvas.width  = wrap.clientWidth  || 440;
  const h = canvas.height = wrap.clientHeight || 84;
  ctx2d.clearRect(0, 0, w, h);

  if (!pendingRecBlob) return;
  try {
    const ab = await pendingRecBlob.arrayBuffer();
    const dec = new AudioContext();
    recAudioBuffer = await dec.decodeAudioData(ab.slice(0));
    dec.close();
  } catch (e) {
    // If decode fails, still allow full-file save; just no waveform
    recAudioBuffer = null;
    ctx2d.fillStyle = '#555570';
    ctx2d.fillText('(waveform unavailable — full clip will be saved)', 10, h / 2);
    return;
  }

  // Downsample to peaks per pixel column
  const data = recAudioBuffer.getChannelData(0);
  const step = Math.max(1, Math.floor(data.length / w));
  ctx2d.fillStyle = '#a855f7';
  for (let x = 0; x < w; x++) {
    let min = 1, max = -1;
    for (let i = 0; i < step; i++) {
      const v = data[x * step + i] || 0;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const y1 = (1 + min) * 0.5 * h;
    const y2 = (1 + max) * 0.5 * h;
    ctx2d.fillRect(x, y1, 1, Math.max(1, y2 - y1));
  }
  updateTrimUI();
}

// ─── Trim handle dragging ─────────────────────────────────────
function updateTrimUI() {
  const wrap = document.getElementById('waveformWrap');
  if (!wrap) return;
  const W = wrap.clientWidth || 440;
  document.getElementById('trimHandleLeft').style.left   = (trimStart * W - 6) + 'px';
  document.getElementById('trimHandleRight').style.left  = (trimEnd * W - 6) + 'px';
  document.getElementById('trimDimLeft').style.width     = (trimStart * W) + 'px';
  document.getElementById('trimDimRight').style.width    = ((1 - trimEnd) * W) + 'px';
  // Readout in seconds
  const dur = recAudioBuffer ? recAudioBuffer.duration : 0;
  const a = (trimStart * dur).toFixed(1), b = (trimEnd * dur).toFixed(1);
  document.getElementById('trimReadout').textContent = dur ? `${a}s – ${b}s` : '';
}

function startHandleDrag(which) {
  return (downEvt) => {
    downEvt.preventDefault();
    const wrap = document.getElementById('waveformWrap');
    const rect = wrap.getBoundingClientRect();
    const move = (e) => {
      const x = (e.touches ? e.touches[0].clientX : e.clientX) - rect.left;
      let frac = Math.max(0, Math.min(1, x / rect.width));
      if (which === 'left')  trimStart = Math.min(frac, trimEnd - 0.02);
      else                   trimEnd   = Math.max(frac, trimStart + 0.02);
      trimStart = Math.max(0, trimStart);
      trimEnd   = Math.min(1, trimEnd);
      updateTrimUI();
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      window.removeEventListener('touchmove', move);
      window.removeEventListener('touchend', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    window.addEventListener('touchmove', move, { passive: false });
    window.addEventListener('touchend', up);
  };
}
document.getElementById('trimHandleLeft').addEventListener('mousedown', startHandleDrag('left'));
document.getElementById('trimHandleRight').addEventListener('mousedown', startHandleDrag('right'));
document.getElementById('trimHandleLeft').addEventListener('touchstart', startHandleDrag('left'), { passive: false });
document.getElementById('trimHandleRight').addEventListener('touchstart', startHandleDrag('right'), { passive: false });

// ─── Preview the trimmed selection ────────────────────────────
function stopTrimPreview() {
  if (recPreviewAudio) { recPreviewAudio.pause(); recPreviewAudio = null; }
  if (trimPlayCtx) { try { trimPlayCtx.close(); } catch (_) {} trimPlayCtx = null; }
  cancelAnimationFrame(trimPlayRaf);
  const ph = document.getElementById('trimPlayhead');
  if (ph) ph.style.opacity = '0';
  const btn = document.getElementById('recPlayBtn');
  if (btn) btn.classList.remove('playing');
}

document.getElementById('recPlayBtn').addEventListener('click', async () => {
  const wasPlaying = document.getElementById('recPlayBtn').classList.contains('playing');
  stopTrimPreview();
  if (wasPlaying) return; // click while playing = just stop (icon already reverted above)
  if (!recAudioBuffer) {
    // Fallback: plain preview of whole blob
    if (!pendingRecBlob) return;
    recPreviewAudio = new Audio(URL.createObjectURL(pendingRecBlob));
    recPreviewAudio.play().catch(() => {});
    document.getElementById('recPlayBtn').classList.add('playing');
    recPreviewAudio.onended = () => document.getElementById('recPlayBtn').classList.remove('playing');
    return;
  }
  // Play only [trimStart, trimEnd] of the decoded buffer
  trimPlayCtx = new AudioContext();
  const src = trimPlayCtx.createBufferSource();
  src.buffer = recAudioBuffer;
  src.connect(trimPlayCtx.destination);
  const dur = recAudioBuffer.duration;
  const offset = trimStart * dur;
  const length = (trimEnd - trimStart) * dur;
  src.start(0, offset, length);
  document.getElementById('recPreviewLabel').textContent = 'Playing trimmed selection…';
  document.getElementById('recPlayBtn').classList.add('playing');

  // Animate playhead across the selection
  const wrap = document.getElementById('waveformWrap');
  const ph = document.getElementById('trimPlayhead');
  const W = wrap.clientWidth || 440;
  const t0 = trimPlayCtx.currentTime;
  ph.style.opacity = '1';
  const tick = () => {
    const elapsed = trimPlayCtx ? (trimPlayCtx.currentTime - t0) : 0;
    const frac = trimStart + (elapsed / dur);
    ph.style.left = (frac * W) + 'px';
    if (elapsed < length) trimPlayRaf = requestAnimationFrame(tick);
    else {
      ph.style.opacity = '0';
      document.getElementById('recPreviewLabel').textContent = 'Tap to preview your clip';
      document.getElementById('recPlayBtn').classList.remove('playing');
    }
  };
  tick();
  src.onended = () => {
    ph.style.opacity = '0';
    document.getElementById('recPlayBtn').classList.remove('playing');
  };
});

// ─── Trash / Nevermind (also reachable via the ✕ in the modal header) ──────
function discardRecording() {
  pendingRecBlob = null;
  recAudioBuffer = null;
  closeSaveRecModal();
  setStatus('Recording discarded');
}
document.getElementById('recTrash').addEventListener('click', discardRecording);
const recModalCloseBtn = document.getElementById('recModalClose');
if (recModalCloseBtn) recModalCloseBtn.addEventListener('click', discardRecording);

// ─── Save (trimmed if handles moved, else whole clip) ─────────
// Shared by both "Save to Soundboard" and "Save to Musicboard" — only the
// destination board (and which tab it jumps to afterward) differs.
async function saveRecordingToBoard(board) {
  if (!pendingRecBlob) return;
  stopTrimPreview();
  const name = document.getElementById('recName').value.trim() || 'Recording';

  const trimmed = (trimStart > 0.001 || trimEnd < 0.999) && recAudioBuffer;

  let buffer, ext;
  if (trimmed) {
    // Render the selected slice to a WAV file
    const wav = encodeWavSlice(recAudioBuffer, trimStart, trimEnd);
    buffer = new Uint8Array(wav);
    ext = 'wav';
  } else {
    const ab = await pendingRecBlob.arrayBuffer();
    buffer = new Uint8Array(ab);
    ext = pendingRecExt;
  }

  const filePath = await ipcRenderer.invoke('save-recording', { buffer, ext });
  addSoundToBoard(name, recSelectedEmoji, filePath, board);
  pendingRecBlob = null;
  recAudioBuffer = null;
  closeSaveRecModal();
  document.querySelector(`.nav-item[data-tab="${board === 'music' ? 'musicboard' : 'soundboard'}"]`).click();
  setStatus((trimmed ? 'Trimmed recording saved: ' : 'Recording saved: ') + name);
}
document.getElementById('recSave').addEventListener('click', () => saveRecordingToBoard('sound'));
const recSaveMusicBtn = document.getElementById('recSaveMusic');
if (recSaveMusicBtn) recSaveMusicBtn.addEventListener('click', () => saveRecordingToBoard('music'));

// Encode a [start,end] fraction of an AudioBuffer to a 16-bit PCM WAV ArrayBuffer
function encodeWavSlice(audioBuffer, startFrac, endFrac) {
  const numCh = audioBuffer.numberOfChannels;
  const sr = audioBuffer.sampleRate;
  const total = audioBuffer.length;
  const s0 = Math.floor(startFrac * total);
  const s1 = Math.floor(endFrac * total);
  const len = s1 - s0;

  const bytesPerSample = 2;
  const blockAlign = numCh * bytesPerSample;
  const dataSize = len * blockAlign;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);

  const writeStr = (off, str) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);          // PCM
  view.setUint16(22, numCh, true);
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  const chans = [];
  for (let c = 0; c < numCh; c++) chans.push(audioBuffer.getChannelData(c));
  for (let i = s0; i < s1; i++) {
    for (let c = 0; c < numCh; c++) {
      let v = Math.max(-1, Math.min(1, chans[c][i]));
      view.setInt16(offset, v < 0 ? v * 0x8000 : v * 0x7FFF, true);
      offset += 2;
    }
  }
  return buf;
}

document.getElementById('saveRecModal').addEventListener('click', e => {
  if (e.target === document.getElementById('saveRecModal')) closeSaveRecModal();
});

// ─── Helpers ──────────────────────────────────────────────────
function setStatus(msg) {
  const el = document.getElementById('statusText');
  if (el) el.textContent = msg;
}
function escHtml(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// Build an emoji/image picker into `row`. Calls onPick(value) when selection changes.
// `current` is the initially-selected value. Includes an "upload image" tile.
function buildIconPicker(row, emojis, current, onPick) {
  row.innerHTML = '';

  // Upload-image tile (first)
  const up = document.createElement('span');
  up.className = 'emoji-opt emoji-upload';
  up.title = 'Use a custom image';
  up.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
    <rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="9" r="1.5"/>
    <path d="M21 15l-5-5L5 21"/></svg>`;
  up.addEventListener('click', async () => {
    const dataUri = await ipcRenderer.invoke('open-image-file');
    if (!dataUri) return;
    row.querySelectorAll('.emoji-opt').forEach(e => e.classList.remove('selected'));
    // Show the chosen image as a preview tile and select it
    up.classList.add('selected');
    up.innerHTML = `<img src="${dataUri}" alt="" />`;
    onPick(dataUri);
  });
  row.appendChild(up);

  // If current is already a custom image, reflect it in the upload tile
  if (isImageIcon(current)) {
    up.classList.add('selected');
    up.innerHTML = `<img src="${current.startsWith('data:') ? current : 'file:///' + current.replace(/\\/g,'/')}" alt="" />`;
  }

  emojis.forEach(em => {
    const span = document.createElement('span');
    span.className = 'emoji-opt' + (em === current ? ' selected' : '');
    span.textContent = em;
    span.addEventListener('click', () => {
      row.querySelectorAll('.emoji-opt').forEach(e => e.classList.remove('selected'));
      span.classList.add('selected');
      // reset upload tile back to icon if it was showing an image
      if (up.querySelector('img')) {
        up.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="9" r="1.5"/>
          <path d="M21 15l-5-5L5 21"/></svg>`;
      }
      onPick(em);
    });
    row.appendChild(span);
  });
}

// An icon value is an image if it's a file path or data URI; else it's an emoji.
function isImageIcon(v) {
  return typeof v === 'string' && (v.startsWith('data:image') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(v) || v.startsWith('file:') || /^https?:\/\//i.test(v));
}
// Returns inner HTML for an icon (img for images, text for emoji)
function iconHtml(v, cls) {
  if (isImageIcon(v)) {
    const src = v.startsWith('data:') || v.startsWith('file:') || /^https?:\/\//i.test(v)
      ? v
      : ('file:///' + v.replace(/\\/g, '/').replace(/ /g, '%20'));
    return `<img class="${cls}-img" src="${src}" alt="" />`;
  }
  return escHtml(v || '🔊');
}

// ─── Card options: 3-dot menu, Edit, Move (drag-reorder), Delete ──────────────
const DOTS_SVG = `<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>`;

let moveMode = false;          // true while user is rearranging
let ctxMenuEl = null;

// Persist sound order to the personal file (presets keep their bundle order)
function persistSoundOrder() {
  saveSounds(); // saveSounds writes sounds[] in current array order
}

// Persist mod order by reading DOM card order back into the data files
function persistModOrder() {
  const cards = [...document.querySelectorAll('.mods-grid .mod-card.custom-mod')];
  const newPresets = [], newCustom = [];
  cards.forEach(c => {
    if (!c._modData) return;
    (c._isPreset ? newPresets : newCustom).push(c._modData);
  });
  // Only overwrite arrays if we captured cards (avoid wiping on empty)
  presets.mods = newPresets;
  customMods   = newCustom;
  savePresetsFile();
  saveCustomMods();
}

// ── Context menu ──────────────────────────────────────────────
function closeContextMenu() {
  if (ctxMenuEl) { ctxMenuEl.remove(); ctxMenuEl = null; }
  document.removeEventListener('mousedown', onDocClickForMenu, true);
}
function onDocClickForMenu(e) {
  if (ctxMenuEl && !ctxMenuEl.contains(e.target)) closeContextMenu();
}

function openContextMenu(anchorEl, kind, id) {
  closeContextMenu();
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  // Built-in mods can only be edited (rename/icon), not moved or deleted.
  const isBuiltin = (kind === 'builtin');
  // "Show in Folder" only for sound clips backed by a real local file
  const s = kind === 'sound' ? sounds.find(x => x.id === id) : null;
  const showFolder = !!(s && s.filePath && !/^https?:\/\//i.test(s.filePath));
  menu.innerHTML = `
    <button class="ctx-item" data-act="edit">${ICN_EDIT}<span>Edit</span></button>
    ${showFolder ? `<button class="ctx-item" data-act="folder">${ICN_FOLDER}<span>Show in Folder</span></button>` : ''}
    ${isBuiltin ? '' : `<button class="ctx-item" data-act="move">${ICN_MOVE}<span>Move</span></button>`}
    ${isBuiltin ? '' : `<button class="ctx-item ctx-danger" data-act="delete">${ICN_DEL}<span>Delete</span></button>`}`;
  document.body.appendChild(menu);
  ctxMenuEl = menu;

  // Position near the dots button
  const r = anchorEl.getBoundingClientRect();
  const rows = 1 + (showFolder ? 1 : 0) + (isBuiltin ? 0 : 2);
  const mw = 168, mh = rows * 40 + 12;
  let left = r.right - mw;
  let top  = r.bottom + 4;
  if (left < 6) left = 6;
  if (top + mh > window.innerHeight - 6) top = r.top - mh - 4;
  menu.style.left = left + 'px';
  menu.style.top  = top + 'px';

  menu.querySelectorAll('.ctx-item').forEach(item => {
    item.addEventListener('click', () => {
      const act = item.dataset.act;
      closeContextMenu();
      if (act === 'edit')   openEditOverlay(kind, id);
      if (act === 'folder') { const so = sounds.find(x => x.id === id); if (so && so.filePath) ipcRenderer.invoke('show-in-folder', so.filePath); }
      if (act === 'move')   enterMoveMode(kind, id);
      if (act === 'delete') doDelete(kind, id);
    });
  });

  setTimeout(() => document.addEventListener('mousedown', onDocClickForMenu, true), 0);
}

const ICN_EDIT = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/></svg>`;
const ICN_MOVE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="5 9 2 12 5 15"/><polyline points="9 5 12 2 15 5"/><polyline points="15 19 12 22 9 19"/><polyline points="19 9 22 12 19 15"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/></svg>`;
const ICN_DEL  = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`;
const ICN_FOLDER = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;

function doDelete(kind, id) {
  if (kind === 'sound') {
    removeSound(id);
  } else {
    deleteMod(id);
  }
}

// ── Edit overlay ──────────────────────────────────────────────
let editTarget = null;       // { kind, id }
let editSelectedIcon = null;

function openEditOverlay(kind, id) {
  let name, icon;
  if (kind === 'sound') {
    const s = sounds.find(x => x.id === id); if (!s) return;
    name = s.name; icon = s.emoji;
  } else if (kind === 'builtin') {
    const card = document.querySelector(`.mod-card[data-mod="${id}"]`);
    if (!card) return;
    name = card.querySelector('.cell-name').textContent;
    const ic = card.querySelector('.mod-icon');
    const img = ic.querySelector('img');
    icon = img ? img.src : ic.textContent.trim();
  } else {
    const card = document.querySelector(`.mod-card[data-mod="${id}"]`);
    if (!card || !card._modData) return;
    name = card._modData.name; icon = card._modData.emoji;
  }
  editTarget = { kind, id };
  editSelectedIcon = icon;
  document.getElementById('editName').value = name;
  const pool = kind === 'sound' ? EMOJIS : MOD_EMOJIS;
  buildIconPicker(document.getElementById('editEmojiRow'), pool, icon, v => { editSelectedIcon = v; });

  // TTS clips get the extra re-voice / re-text section
  const isTts = kind === 'sound' && (() => { const s = sounds.find(x => x.id === id); return s && s.board === 'tts'; })();
  document.querySelectorAll('.edit-tts').forEach(el => el.classList.toggle('hidden', !isTts));
  if (isTts) setupEditTts(sounds.find(x => x.id === id));

  document.getElementById('editModal').classList.remove('hidden');
  document.getElementById('editName').focus();
}

// Populate + wire the TTS section of the edit overlay for a given clip
let _editTtsSearchTimer = null;
function setupEditTts(s) {
  const textEl = document.getElementById('editTtsText');
  const searchEl = document.getElementById('editTtsSearch');
  const selEl = document.getElementById('editTtsVoice');
  textEl.value = s.ttsText || '';
  searchEl.value = '';
  // seed the dropdown with the current voice, then load popular list
  selEl.innerHTML = s.ttsVoice
    ? `<option value="${s.ttsVoice}">${escHtml(s.ttsVoiceTitle || 'Current voice')}</option>`
    : '<option value="">Loading voices…</option>';
  if (window._tts) window._tts.search('').then(list => {
    const cur = selEl.value;
    selEl.innerHTML = '';
    if (s.ttsVoice) { const o=document.createElement('option'); o.value=s.ttsVoice; o.textContent=(s.ttsVoiceTitle||'Current voice')+' (current)'; selEl.appendChild(o); }
    list.forEach(v => { if (v.token===s.ttsVoice) return; const o=document.createElement('option'); o.value=v.token; o.textContent=v.title+(v.lang?'  ·  '+v.lang:''); selEl.appendChild(o); });
    selEl.value = cur;
  }).catch(()=>{});
  searchEl.oninput = () => {
    clearTimeout(_editTtsSearchTimer);
    _editTtsSearchTimer = setTimeout(async () => {
      if (!window._tts) return;
      selEl.innerHTML = '<option>Searching…</option>';
      try {
        const list = await window._tts.search(searchEl.value);
        selEl.innerHTML = '';
        list.forEach(v => { const o=document.createElement('option'); o.value=v.token; o.textContent=v.title+(v.lang?'  ·  '+v.lang:''); selEl.appendChild(o); });
      } catch(_) { selEl.innerHTML='<option value="">Search failed</option>'; }
    }, 350);
  };
}

function closeEditOverlay() {
  document.getElementById('editModal').classList.add('hidden');
  const p = document.getElementById('editTtsProgress'); if (p) p.classList.add('hidden');
  editTarget = null;
}

document.getElementById('editCancel').addEventListener('click', closeEditOverlay);
document.getElementById('editModal').addEventListener('click', e => {
  if (e.target === document.getElementById('editModal')) closeEditOverlay();
});
document.getElementById('editSave').addEventListener('click', () => {
  if (!editTarget) return;
  const newName = document.getElementById('editName').value.trim() || 'Untitled';
  const { kind, id } = editTarget;

  if (kind === 'sound') {
    const s = sounds.find(x => x.id === id);
    if (s) { s.name = newName; s.emoji = editSelectedIcon; }
    // update preset bundle entry if it's a preset
    const p = presets.sounds.find(x => x.id === id);
    if (p) { p.name = newName; p.emoji = editSelectedIcon; savePresetsFile(); }
    saveSounds();
    renderSoundGrid();
  } else if (kind === 'builtin') {
    const card = document.querySelector(`.mod-card[data-mod="${id}"]`);
    if (card) {
      card.querySelector('.mod-icon').innerHTML = iconHtml(editSelectedIcon, 'mod');
      card.querySelector('.cell-name').textContent = newName;
    }
    builtinOverrides[id] = { name: newName, emoji: editSelectedIcon };
    saveBuiltinOverrides();
  } else {
    const card = document.querySelector(`.mod-card[data-mod="${id}"]`);
    if (card && card._modData) {
      card._modData.name = newName;
      card._modData.emoji = editSelectedIcon;
      card.querySelector('.mod-icon').innerHTML = iconHtml(editSelectedIcon, 'mod');
      card.querySelector('.cell-name').textContent = newName;
    }
    persistModOrder(); // re-writes both files with updated objects
  }
  closeEditOverlay();
  setStatus('Saved changes');
});

// ── TTS "Save as New": regenerate with edited text/voice as a fresh clip ──
document.getElementById('editTtsSaveNew').addEventListener('click', async () => {
  if (!editTarget || editTarget.kind !== 'sound') return;
  const text = document.getElementById('editTtsText').value.trim();
  const selEl = document.getElementById('editTtsVoice');
  const voiceToken = selEl.value;
  const voiceTitle = selEl.options[selEl.selectedIndex] ? selEl.options[selEl.selectedIndex].textContent.split('  ·  ')[0].replace(' (current)','') : 'Voice';
  const apiKey = window._tts ? window._tts.getKey() : '';
  if (!apiKey) { alert('Add your Fish Audio key on the Text To Speech AI page first.'); return; }
  if (!text) { document.getElementById('editTtsText').focus(); return; }
  if (!voiceToken) { setStatus('Pick a voice'); return; }

  const prog = document.getElementById('editTtsProgress');
  const pfill = document.getElementById('editTtsProgFill');
  const plabel = document.getElementById('editTtsProgLabel');
  const btn = document.getElementById('editTtsSaveNew');
  btn.disabled = true; prog.classList.remove('hidden'); pfill.style.width = '10%'; plabel.textContent = 'Generating…';

  const onProg = (e, pct) => { pfill.style.width = Math.max(10, pct) + '%'; plabel.textContent = pct>=100 ? 'Done! ✓' : ('Generating… ' + Math.round(pct) + '%'); };
  ipcRenderer.on('tts-progress', onProg);
  try {
    const res = await window._tts.generate(text, voiceToken, apiKey, voiceTitle);
    if (!res || !res.filePath) throw new Error('No audio returned');
    const emoji = window._tts.emoji();
    const name = (voiceTitle + ': ' + text).slice(0, 40);
    addSoundToBoard(name, emoji, res.filePath, 'tts');
    const created = sounds.filter(s => s.board === 'tts').pop();
    if (created) { created.ttsText = text; created.ttsVoice = voiceToken; created.ttsVoiceTitle = voiceTitle; saveSounds(); }
    pfill.style.width = '100%'; plabel.textContent = 'Done! ✓';
    setTimeout(() => { closeEditOverlay(); setStatus('New voice clip saved'); }, 700);
  } catch (err) {
    plabel.textContent = 'Failed'; alert('Generation failed: ' + (err.message || err));
  } finally {
    ipcRenderer.removeListener('tts-progress', onProg);
    setTimeout(() => { prog.classList.add('hidden'); btn.disabled = false; pfill.style.width='0%'; }, 900);
  }
});

// ── Move mode (drag to reorder) ───────────────────────────────
function enterMoveMode(kind, id) {
  moveMode = true;
  // Sounds can live on either the soundboard or musicboard grid — pick the right one
  let gridSel = '.mods-grid';
  if (kind === 'sound') {
    const s = sounds.find(x => x.id === id);
    gridSel = s && s.board === 'music' ? '#musicGrid'
            : s && s.board === 'tts'   ? '#ttsGrid'
            : '#sbGrid';
  }
  const grid = document.querySelector(gridSel);
  document.body.classList.add('move-active');
  grid.classList.add('reordering');

  const cards = [...grid.querySelectorAll(kind === 'sound' ? '.sound-cell' : '.mod-card')];
  cards.forEach(c => { c.classList.add('movable'); c.setAttribute('draggable', 'true'); });

  // Banner telling user how to finish
  showMoveBanner(grid);

  let dragEl = null;

  const onDragStart = (e) => {
    dragEl = e.currentTarget;
    dragEl.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', ''); } catch (_) {}
  };
  const onDragEnd = () => { if (dragEl) dragEl.classList.remove('dragging'); dragEl = null; };
  const onDragOver = (e) => {
    e.preventDefault();
    const over = e.currentTarget;
    if (!dragEl || over === dragEl) return;
    const r = over.getBoundingClientRect();
    const after = (e.clientY - r.top) > r.height / 2 || (e.clientX - r.left) > r.width / 2;
    if (after) over.after(dragEl); else over.before(dragEl);
  };

  cards.forEach(c => {
    c.addEventListener('dragstart', onDragStart);
    c.addEventListener('dragend', onDragEnd);
    c.addEventListener('dragover', onDragOver);
  });

  // Save when they exit move mode
  grid._exitMove = () => {
    moveMode = false;
    document.body.classList.remove('move-active');
    grid.classList.remove('reordering');
    cards.forEach(c => { c.classList.remove('movable','dragging'); c.removeAttribute('draggable'); });
    if (kind === 'sound') {
      // Rebuild this board's order from DOM, leaving the other board untouched.
      // The grid displays newest-first (renderBoard reverses for display), so
      // un-reverse here before writing back — sounds[] itself is always kept
      // in oldest→newest storage order, otherwise every render would flip a
      // freshly-dragged order right back.
      const order = [...grid.querySelectorAll('.sound-cell')].map(c => c.dataset.id).reverse();
      const inBoard = id => order.includes(id);
      // Stable sort: only items in this grid get reordered relative to each other;
      // items on the other board keep their existing positions.
      const reordered = order.map(oid => sounds.find(s => s.id === oid)).filter(Boolean);
      let ri = 0;
      for (let i = 0; i < sounds.length; i++) {
        if (inBoard(sounds[i].id)) { sounds[i] = reordered[ri++]; }
      }
      persistSoundOrder();
    } else {
      persistModOrder();
    }
    hideMoveBanner();
    setStatus('Order saved');
  };
}

function showMoveBanner(grid) {
  hideMoveBanner();
  const bar = document.createElement('div');
  bar.className = 'move-banner';
  bar.id = 'moveBanner';
  bar.innerHTML = `<span>Drag cards to rearrange</span><button id="moveDone">Done</button>`;
  document.body.appendChild(bar);
  document.getElementById('moveDone').addEventListener('click', () => {
    if (grid && grid._exitMove) grid._exitMove();
  });
}
function hideMoveBanner() {
  const b = document.getElementById('moveBanner');
  if (b) b.remove();
}

// ─── YT MP3 Converter ─────────────────────────────────────────
(function initYtConverter() {
  const urlInput     = document.getElementById('ytUrlInput');
  const convertBtn   = document.getElementById('ytConvertBtn');
  const progressWrap = document.getElementById('ytProgressWrap');
  const progressFill = document.getElementById('ytProgressFill');
  const progressLbl  = document.getElementById('ytProgressLabel');
  const doneModal    = document.getElementById('ytDoneModal');
  const doneThumb    = document.getElementById('ytDoneThumb');
  const doneTitle    = document.getElementById('ytDoneTitle');
  const doneDur      = document.getElementById('ytDoneDur');
  const dlBtn        = document.getElementById('ytDownload');
  const sbBtn        = document.getElementById('ytAddToSb');
  const musicBtn     = document.getElementById('ytAddToMusic');
  const closeBtn     = document.getElementById('ytDoneClose');

  // State from last successful download
  let _filePath = '';
  let _title    = '';
  let _thumbUrl = '';

  function setProgress(pct, label) {
    progressFill.style.width = pct + '%';
    progressLbl.textContent  = label;
  }

  function showProgress(label) {
    progressWrap.classList.add('visible');
    setProgress(0, label);
  }

  function hideProgress() {
    progressWrap.classList.remove('visible');
    setProgress(0, '');
  }

  function animateTo(target, durationMs) {
    return new Promise(resolve => {
      const start     = parseFloat(progressFill.style.width) || 0;
      const startTime = performance.now();
      function tick(now) {
        const t = Math.min((now - startTime) / durationMs, 1);
        const ease = 1 - Math.pow(1 - t, 3);
        setProgress(start + (target - start) * ease, progressLbl.textContent);
        if (t < 1) requestAnimationFrame(tick);
        else resolve();
      }
      requestAnimationFrame(tick);
    });
  }

  convertBtn.addEventListener('click', async () => {
    const url = urlInput.value.trim();
    if (!url) { urlInput.focus(); return; }

    convertBtn.disabled = true;
    showProgress('Fetching video info…');
    await animateTo(20, 500);

    setProgress(20, 'Downloading audio…');

    let data;
    try {
      // yt-dlp runs in main process — it can take 10-30s for longer videos
      // animate the bar slowly while we wait
      const progressInterval = setInterval(() => {
        const cur = parseFloat(progressFill.style.width) || 20;
        if (cur < 85) setProgress(cur + 1, 'Downloading audio…');
      }, 400);

      data = await ipcRenderer.invoke('yt-fetch', url);

      clearInterval(progressInterval);
      if (!data || !data.filePath) throw new Error('Download failed');
    } catch (err) {
      hideProgress();
      convertBtn.disabled = false;
      alert('Convert failed: ' + (err.message || 'Unknown error'));
      return;
    }

    setProgress(90, 'Finalizing…');
    await animateTo(100, 300);
    setProgress(100, 'Done!');

    _filePath = data.filePath;
    _title    = data.title || 'Untitled';
    _thumbUrl = data.thumbnail || '';

    setTimeout(() => {
      hideProgress();
      convertBtn.disabled = false;

      // Show done overlay
      doneThumb.src = _thumbUrl || '';
      doneThumb.style.display = _thumbUrl ? 'block' : 'none';
      doneTitle.textContent = _title;
      doneDur.textContent = data.duration ? '⏱ ' + data.duration : '';
      doneModal.classList.remove('hidden');
    }, 350);
  });

  // Download button — open the local file in the system file manager
  dlBtn.addEventListener('click', () => {
    if (!_filePath) return;
    const { shell } = require('electron');
    shell.showItemInFolder(_filePath);
  });

  // Add the downloaded track to a board (soundboard or musicboard)
  function addToBoard(board) {
    if (!_filePath) return;
    doneModal.classList.add('hidden');

    sounds.push({
      id:       'yt_' + Date.now(),
      name:     _title.slice(0, 30),
      emoji:    _thumbUrl || '🎵',
      filePath: _filePath,
      board,
      isPreset: false,
      sbCtx: null, gainNode: null, sourceNode: null, playing: false,
    });
    saveSounds();
    renderSoundGrid();

    document.querySelector(`.nav-item[data-tab="${board === 'music' ? 'musicboard' : 'soundboard'}"]`).click();
  }

  sbBtn.addEventListener('click', () => addToBoard('sound'));
  musicBtn.addEventListener('click', () => addToBoard('music'));

  closeBtn.addEventListener('click', () => {
    doneModal.classList.add('hidden');
  });
  doneModal.addEventListener('click', e => {
    if (e.target === doneModal) doneModal.classList.add('hidden');
  });
})();

// ─── Video Editor (multi-clip + transitions + music) ─────────
(function initVideoEditor() {
  const uploadBtn   = document.getElementById('movUploadBtn');
  const addMusicBtn = document.getElementById('movAddMusicBtn');
  const fileNameEl  = document.getElementById('movFileName');
  const editor      = document.getElementById('movEditor');
  const videoA      = document.getElementById('movVideo');
  const videoB      = document.getElementById('movVideoB');
  const imgA        = document.getElementById('movImg');   // paired with videoA
  const imgB        = document.getElementById('movImgB');  // paired with videoB
  const transOverlay= document.getElementById('movTransOverlay');
  const playBtn     = document.getElementById('movPlayBtn');
  const curEl       = document.getElementById('movCur');
  const durEl       = document.getElementById('movDur');
  const playhead    = document.getElementById('movPlayhead');
  const scrollWrap  = document.getElementById('movScroll');
  const scrollInner = document.getElementById('movScrollInner');
  const zoomInBtn   = document.getElementById('movZoomIn');
  const zoomOutBtn  = document.getElementById('movZoomOut');
  const zoomFitBtn  = document.getElementById('movZoomFit');
  const zoomLevelEl = document.getElementById('movZoomLevel');
  const splitLine   = document.getElementById('movSplitLine');
  const splitBar    = document.getElementById('movSplitBar');
  const splitConfirm= document.getElementById('movSplitConfirm');
  const splitCancel = document.getElementById('movSplitCancel');
  const videoTrack  = document.getElementById('movVideoTrack');
  const videoHint   = document.getElementById('movVideoHint');
  const musicTrack  = document.getElementById('movMusicTrack');
  const musicHint   = document.getElementById('movMusicHint');
  const keepAudioEl = document.getElementById('movKeepAudio');
  const musicVolEl  = document.getElementById('movMusicVol');
  const musicVolVal = document.getElementById('movMusicVolVal');
  const musicFadeInEl  = document.getElementById('movMusicFadeIn');
  const musicFadeOutEl = document.getElementById('movMusicFadeOut');
  const resEl       = document.getElementById('movRes');
  const exportBtn   = document.getElementById('movExportBtn');
  const progress    = document.getElementById('movProgress');
  const progressFill= document.getElementById('movProgressFill');
  const progressLbl = document.getElementById('movProgressLabel');
  const transModal  = document.getElementById('movTransModal');
  const transClose  = document.getElementById('movTransClose');
  const transGrid   = document.getElementById('movTransGrid');

  // Transition catalog (ffmpeg xfade names)
  const TRANSITIONS = [
    { id: 'none',        name: 'None',        css: 'none' },
    { id: 'fade',        name: 'Crossfade',   css: 'fade' },
    { id: 'fadeblack',   name: 'Fade Black',  css: 'fadeblack' },
    { id: 'fadewhite',   name: 'Fade White',  css: 'fadewhite' },
    { id: 'slideleft',   name: 'Slide Left',  css: 'slideleft' },
    { id: 'slideright',  name: 'Slide Right', css: 'slideright' },
    { id: 'slideup',     name: 'Slide Up',    css: 'slideup' },
    { id: 'slidedown',   name: 'Slide Down',  css: 'slidedown' },
    { id: 'wipeleft',    name: 'Wipe Left',   css: 'wipeleft' },
    { id: 'wiperight',   name: 'Wipe Right',  css: 'wiperight' },
    { id: 'circleopen',  name: 'Circle',      css: 'circleopen' },
    { id: 'pixelize',    name: 'Pixelize',    css: 'pixelize' },
    { id: 'dissolve',    name: 'Dissolve',    css: 'dissolve' },
    { id: 'smoothleft',  name: 'Smooth',      css: 'smoothleft' },
    { id: 'radial',      name: 'Radial',      css: 'radial' },
  ];
  const TRANS_DUR = 1.5;  // seconds per transition (long enough to actually see)
  videoA.preload = 'auto'; videoB.preload = 'auto';

  // Effects catalog. `def` = default duration (s). Each renders live (CSS) and
  // exports via the ffmpeg filter built in main.js (keyed by id).
  const EFFECTS = [
    { id: 'flash',     name: 'Flash',         icon: '⚡', def: 0.6 },
    { id: 'strobe',    name: 'Strobe',        icon: '🔆', def: 1.2 },
    { id: 'zoomin',    name: 'Zoom In',       icon: '🔍', def: 1.5 },
    { id: 'zoomout',   name: 'Zoom Out',      icon: '🔎', def: 1.5 },
    { id: 'punch',     name: 'Zoom Punch',    icon: '👊', def: 0.5 },
    { id: 'shake',     name: 'Screen Shake',  icon: '📳', def: 1.0 },
    { id: 'glitch',    name: 'Glitch',        icon: '📺', def: 0.8 },
    { id: 'rgbsplit',  name: 'RGB Split',     icon: '🌈', def: 1.0 },
    { id: 'blurpulse', name: 'Blur Pulse',    icon: '💫', def: 1.0 },
    { id: 'bright',    name: 'Brighten',      icon: '☀️', def: 1.2 },
    { id: 'dark',      name: 'Darken',        icon: '🌙', def: 1.2 },
    { id: 'sepia',     name: 'Sepia',         icon: '🎞️', def: 1.5 },
    { id: 'invert',    name: 'Invert',        icon: '🔲', def: 0.8 },
    { id: 'grayscale', name: 'Grayscale',     icon: '⬜', def: 1.5 },
    { id: 'spin',      name: 'Spin',          icon: '🌀', def: 1.0 },
  ];

  // Fonts: css = CSS family for preview, file = Windows font filename for ffmpeg export.
  const FONTS = [
    { name: 'Arial',        css: 'Arial, sans-serif',              file: 'arial.ttf' },
    { name: 'Arial Bold',   css: '700 1em Arial, sans-serif',     file: 'arialbd.ttf' },
    { name: 'Impact',       css: 'Impact, sans-serif',            file: 'impact.ttf' },
    { name: 'Comic Sans',   css: '"Comic Sans MS", cursive',      file: 'comic.ttf' },
    { name: 'Comic Bold',   css: '700 1em "Comic Sans MS"',       file: 'comicbd.ttf' },
    { name: 'Times',        css: '"Times New Roman", serif',      file: 'times.ttf' },
    { name: 'Courier',      css: '"Courier New", monospace',      file: 'cour.ttf' },
    { name: 'Verdana',      css: 'Verdana, sans-serif',           file: 'verdana.ttf' },
    { name: 'Georgia',      css: 'Georgia, serif',                file: 'georgia.ttf' },
    { name: 'Trebuchet',    css: '"Trebuchet MS", sans-serif',    file: 'trebuc.ttf' },
    { name: 'Tahoma',       css: 'Tahoma, sans-serif',            file: 'tahoma.ttf' },
    { name: 'Calibri',      css: 'Calibri, sans-serif',           file: 'calibri.ttf' },
    { name: 'Consolas',     css: 'Consolas, monospace',           file: 'consola.ttf' },
    { name: 'Franklin',     css: '"Franklin Gothic Medium", sans-serif', file: 'framd.ttf' },
    { name: 'Bauhaus',      css: '"Bauhaus 93", fantasy',         file: 'BAUHS93.TTF' },
    { name: 'Segoe UI',     css: '"Segoe UI", sans-serif',        file: 'segoeui.ttf' },
    { name: 'Segoe Bold',   css: '700 1em "Segoe UI"',            file: 'segoeuib.ttf' },
    { name: 'Kristen',      css: '"Kristen ITC", cursive',        file: 'ITCKRIST.TTF' },
    { name: 'Ink Free',     css: '"Ink Free", cursive',           file: 'INKFREE.TTF' },
  ];

  // Text animations. `dur` = how long the in/out motion takes (s).
  const TEXT_ANIMS = [
    { id: 'none',       name: 'None' },
    { id: 'fadein',     name: 'Fade In' },
    { id: 'fadeout',    name: 'Fade Out' },
    { id: 'fadeinout',  name: 'Fade In + Out' },
    { id: 'slideup',    name: 'Slide Up' },
    { id: 'slidedown',  name: 'Slide From Top' },
    { id: 'slideleft',  name: 'Slide From Right' },
    { id: 'slideright', name: 'Slide From Left' },
    { id: 'radial',     name: 'Radial Reveal' },
    { id: 'pop',        name: 'Pop In' },
  ];
  const ANIM_DUR = 0.6; // seconds for the in/out motion (shared by text + shapes)

  // Shape types. `icon` = the small SVG shown in the type picker (fixed viewBox).
  const SHAPE_TYPES = [
    { id: 'rect',   name: 'Square',  icon: `<rect x="4" y="4" width="16" height="16" rx="1"/>` },
    { id: 'circle', name: 'Circle',  icon: `<circle cx="12" cy="12" r="9"/>` },
    { id: 'arrow',  name: 'Arrow',   icon: `<path d="M4 12h13M12 5l7 7-7 7"/>` },
  ];

  const fileUrl = p => 'file:///' + p.replace(/\\/g, '/').replace(/ /g, '%20');
  function fmt(t) {
    if (!isFinite(t) || t < 0) t = 0;
    const m = Math.floor(t / 60), s = Math.floor(t % 60);
    return m + ':' + String(s).padStart(2, '0');
  }
  let _idc = 0; const uid = () => 'c' + (++_idc);

  // ── State ──
  // vClips: ordered video segments. trimStart/clipDur in seconds.
  let vClips = [];
  // transitions[i] = transition between vClips[i] and vClips[i+1]: {type, dur}
  let transitions = [];
  // aClips: music clips overlaid on the combined timeline.
  let aClips = [];      // {id, path, name, fullDur, placeAt, trimStart, clipDur, el}
  // fxClips: effect blocks placed on the timeline.
  let fxClips = [];     // {id, type, name, placeAt, dur}
  // tClips: text overlays. xN/yN are normalized 0..1 positions on the frame.
  let tClips = [];      // {id, text, fontIdx, size, color, outline, xN, yN, placeAt, dur, el}
  // sClips: shape overlays. xN/yN = top-left corner, wN/hN = size, all normalized 0..1 of the frame.
  // rotation: degrees. flipX/flipY: mirrored when a resize handle gets dragged
  // past its opposite edge (art-app style point-the-other-way flip).
  let sClips = [];       // {id, shape, color, thickness, filled, neon, anim, xN, yN, wN, hN, rotation, flipX, flipY, placeAt, dur}
  let transTargetIdx = -1; // which gap the modal is editing

  // FX DOM
  const addEffectBtn = document.getElementById('movAddEffectBtn');
  const fxTrack      = document.getElementById('movFxTrack');
  const fxHint       = document.getElementById('movFxHint');
  const fxFrame      = document.getElementById('movFxFrame');
  const fxFlash      = document.getElementById('movFxFlash');
  const fxLines      = document.getElementById('movFxLines');
  const fxModal      = document.getElementById('movFxModal');
  const fxClose      = document.getElementById('movFxClose');
  const fxGrid       = document.getElementById('movFxGrid');

  // TEXT DOM
  const addTextBtn   = document.getElementById('movAddTextBtn');
  const textTrack    = document.getElementById('movTextTrack');
  const textHint     = document.getElementById('movTextHint');
  const textLayer    = document.getElementById('movTextLayer');
  const textModal    = document.getElementById('movTextModal');
  const textClose    = document.getElementById('movTextClose');
  const textDone     = document.getElementById('movTextDone');
  const textInput    = document.getElementById('movTextInput');
  const textColor    = document.getElementById('movTextColor');
  const textSize     = document.getElementById('movTextSize');
  const textSizeVal  = document.getElementById('movTextSizeVal');
  const textOutline  = document.getElementById('movTextOutline');
  const textNeon     = document.getElementById('movTextNeon');
  const textVertical = document.getElementById('movTextVertical');
  const textFonts    = document.getElementById('movTextFonts');
  const textAnimBtn  = document.getElementById('movTextAnimBtn');
  const textAnimLabel= document.getElementById('movTextAnimLabel');
  const animModal    = document.getElementById('movAnimModal');
  const animClose    = document.getElementById('movAnimClose');
  const animGrid     = document.getElementById('movAnimGrid');

  // SHAPE DOM
  const addShapeBtn      = document.getElementById('movAddShapeBtn');
  const shapeTrack        = document.getElementById('movShapeTrack');
  const shapeHint         = document.getElementById('movShapeHint');
  const shapeLayer        = document.getElementById('movShapeLayer');
  const shapeModal        = document.getElementById('movShapeModal');
  const shapeClose        = document.getElementById('movShapeClose');
  const shapeDone         = document.getElementById('movShapeDone');
  const shapeTypes        = document.getElementById('movShapeTypes');
  const shapeThickness    = document.getElementById('movShapeThickness');
  const shapeThicknessVal = document.getElementById('movShapeThicknessVal');
  const shapeFill         = document.getElementById('movShapeFill');
  const shapeNeon         = document.getElementById('movShapeNeon');
  const shapeRotate       = document.getElementById('movShapeRotate');
  const shapeRotateVal    = document.getElementById('movShapeRotateVal');
  const shapeColor        = document.getElementById('movShapeColor');
  const shapeSwatches     = document.getElementById('movShapeSwatches');
  const shapeAnimBtn      = document.getElementById('movShapeAnimBtn');
  const shapeAnimLabel    = document.getElementById('movShapeAnimLabel');
  const shapeAnimModal    = document.getElementById('movShapeAnimModal');
  const shapeAnimClose    = document.getElementById('movShapeAnimClose');
  const shapeAnimGrid     = document.getElementById('movShapeAnimGrid');

  // Duration of the transition AFTER clip i (0 if none / last clip).
  // A transition overlaps the two clips (xfade semantics) — during it, the
  // outgoing clip's tail crossfades into the incoming clip's head.
  // effective on-timeline length of a clip (source seconds ÷ playback speed)
  function effDur(c) { return c.clipDur / (c.speed || 1); }
  function transDur(i) {
    const tr = transitions[i];
    if (i >= vClips.length - 1 || !tr || tr.type === 'none') return 0;
    // can't be longer than either neighbouring clip
    return Math.min(tr.dur, effDur(vClips[i]) * 0.9, effDur(vClips[i + 1]) * 0.9);
  }
  // Total playback time = Σ clip durations − Σ transition overlaps (matches export).
  function totalDur() {
    let t = 0;
    vClips.forEach(c => { t += effDur(c); });
    for (let i = 0; i < vClips.length - 1; i++) t -= transDur(i);
    return Math.max(0.1, t);
  }
  // Timeline start time of clip i (its content begins here)
  function clipStart(i) {
    let t = 0;
    for (let k = 0; k < i; k++) t += effDur(vClips[k]) - transDur(k);
    return t;
  }
  // The transition between clip i and i+1 occupies [transStart(i), transStart(i)+transDur(i)]
  // which is the overlap region straddling the boundary.
  function transStart(i) { return clipStart(i) + effDur(vClips[i]) - transDur(i); }

  // ── Timeline zoom ──────────────────────────────────────────────
  // `zoomPps` (pixels-per-second) is the SINGLE source of truth and only ever
  // changes when the user clicks a zoom button (or the one-time initial Fit).
  // It is NOT recomputed when clips are trimmed/added — so shortening a clip
  // makes its bar genuinely smaller, and the view never springs back on its own.
  let zoomPps  = 0;                   // px/sec (0 = not yet initialised)
  let zoomInited = false;            // has the initial zoom been applied yet?
  const ZOOM_MAX = 300;
  const ZOOM_STEP = 1.5;            // multiply/divide per click

  function viewportW() { return Math.max(80, scrollWrap.clientWidth); }
  // px/sec that would make the whole timeline exactly fill the viewport
  function fitPps() { return viewportW() / Math.max(0.1, totalDur()); }
  // default view: whole timeline fills ~70% of the track so there's always empty
  // room past the last clip to scrub/grab (fixes drag-reorder mis-triggers).
  function defaultPps() { return fitPps() * 0.7; }
  // floor: let the user zoom out far enough that the whole timeline is only ~40%
  // of the view — plenty of empty space around even a 5-minute clip.
  function zoomMin() { return Math.max(0.05, fitPps() * 0.4); }
  function curPps() { return zoomPps; }
  // total pixel width of the timeline content (never smaller than the viewport)
  function trackWidth() { return Math.max(viewportW(), totalDur() * zoomPps); }
  function timeToX(t) { return t * zoomPps; }
  function xToTime(x) { return x / zoomPps; }

  // Is the current zoom effectively "fit" (whole project ~fills the view)?
  function isFitZoom() { return Math.abs(zoomPps - fitPps()) < 0.5; }

  // Push the current content width to the DOM + update the zoom label/buttons.
  // This does NOT change zoomPps — it only reflects it.
  function applyZoom() {
    scrollInner.style.setProperty('--tl-w', trackWidth() + 'px');
    zoomLevelEl.textContent = isFitZoom() ? 'Fit' : (zoomPps >= 10 ? Math.round(zoomPps) + 'px/s' : zoomPps.toFixed(1) + 'px/s');
    zoomInBtn.disabled  = zoomPps >= ZOOM_MAX - 0.5;
    zoomOutBtn.disabled = zoomPps <= zoomMin() + 0.001;
  }
  // Re-render every track at the current zoom + reposition the playhead.
  function relayoutTimeline() {
    applyZoom();
    renderVideoTrack(); renderFxTrack(); renderTextTrack(); renderMusicTrack();
    updatePlayhead();
    if (splitMode) updateSplitLine();
  }
  function setZoom(pps) {
    zoomPps = Math.max(zoomMin(), Math.min(ZOOM_MAX, pps));
    zoomInited = true;
    relayoutTimeline();
  }
  // Snap zoom so the whole project fills the view exactly (one-shot).
  function fitZoom() { setZoom(fitPps()); }
  // Default view: whole timeline fills ~70% of the track (room to scrub around it).
  function defaultZoom() { setZoom(defaultPps()); }

  zoomInBtn.addEventListener('click', () => setZoom(zoomPps * ZOOM_STEP));
  zoomOutBtn.addEventListener('click', () => setZoom(zoomPps / ZOOM_STEP));
  zoomFitBtn.addEventListener('click', fitZoom);

  const IMG_DEFAULT_DUR = 5;    // seconds a picture shows by default
  const IMG_MAX_DUR     = 60;   // how long a picture can be stretched to

  // Commit a new clip (video or image) onto the timeline + refresh the editor.
  function addClipToTimeline(clip) {
    vClips.push(clip);
    if (vClips.length > 1) transitions[vClips.length - 2] = transitions[vClips.length - 2] || { type: 'none', dur: TRANS_DUR };
    editor.classList.remove('hidden');
    addMusicBtn.disabled = false;
    addEffectBtn.disabled = false;
    addTextBtn.disabled = false;
    addShapeBtn.disabled = false;
    exportBtn.disabled = false;
    videoHint.style.display = 'none';
    fileNameEl.textContent = vClips.length + ' clip' + (vClips.length > 1 ? 's' : '');
    // On the very first clip, set the default view (timeline ~70% of the track,
    // so there's empty room to scrub past it). After that the zoom is locked to
    // whatever the user set — adding more clips just extends the scrollable
    // timeline instead of re-fitting everything smaller.
    if (!zoomInited) defaultZoom();
    renderVideoTrack();
    durEl.textContent = fmt(totalDur());
    if (vClips.length === 1) { seekTo(0); }
    applyFrame();
  }

  // ── Add video or picture ──
  uploadBtn.addEventListener('click', async () => {
    const sel = await ipcRenderer.invoke('open-video-or-image-file');
    if (!sel) return;
    const p = sel.path;
    const name = p.split(/[\\/]/).pop();

    if (sel.kind === 'image') {
      // Pictures become stretchable slideshow clips. fullDur = the max we allow
      // dragging to; clipDur = current on-timeline length (default 5s).
      addClipToTimeline({ id: uid(), path: p, name,
        isImage: true, fullDur: IMG_MAX_DUR, trimStart: 0, clipDur: IMG_DEFAULT_DUR,
        speed: 1, fadeIn: false, fadeOut: false, mute: null });
      return;
    }

    // Video: probe real duration via a temp element.
    const tmp = document.createElement('video');
    tmp.preload = 'metadata';
    tmp.src = fileUrl(p);
    tmp.onloadedmetadata = () => {
      const dur = tmp.duration || 0;
      addClipToTimeline({ id: uid(), path: p, name,
        isImage: false, fullDur: dur, trimStart: 0, clipDur: dur,
        speed: 1, fadeIn: false, fadeOut: false, mute: null /* {start,end} within the clip */ });
    };
  });

  // ── Add music ──
  addMusicBtn.addEventListener('click', async () => {
    const p = await ipcRenderer.invoke('open-audio-file');
    if (!p) return;
    const el = new Audio(fileUrl(p));
    el.preload = 'auto';
    el.onloadedmetadata = () => {
      const dur = el.duration || 0;
      const initDur = Math.min(dur, totalDur());
      aClips.push({ id: uid(), path: p, name: p.split(/[\\/]/).pop(),
                    fullDur: dur, placeAt: 0, trimStart: 0, clipDur: initDur, el });
      musicHint.style.display = 'none';
      renderMusicTrack();
      applyMusicVolume();
    };
  });

  function transName(id) {
    const t = TRANSITIONS.find(x => x.id === id);
    return t ? t.name : 'Transition';
  }

  // ── Render video track (clips + transition segments) ──
  function renderVideoTrack() {
    applyZoom();   // keep the content width in sync with the current timeline length
    [...videoTrack.querySelectorAll('.mov-clip, .mov-trans-seg, .mov-trans-add')].forEach(n => n.remove());
    vClips.forEach((c, i) => {
      const el = document.createElement('div');
      el.className = 'mov-clip mov-clip--video';
      el.style.left  = timeToX(clipStart(i)) + 'px';
      el.style.width = Math.max(24, timeToX(effDur(c))) + 'px';
      el.innerHTML =
        `<div class="mov-handle mov-handle--l"></div>` +
        `<span class="mov-clip-name">${escHtml(c.name)}</span>` +
        `<button class="mov-clip-del" title="Remove clip">✕</button>` +
        `<div class="mov-handle mov-handle--r"></div>`;
      el._clip = c;
      videoTrack.appendChild(el);
      wireVideoClip(el, i, c);

      // Between this clip and the next: either a transition SEGMENT or an "add" notch
      if (i < vClips.length - 1) {
        const tr = transitions[i] || { type: 'none', dur: TRANS_DUR };
        if (tr.type !== 'none') {
          const seg = document.createElement('div');
          seg.className = 'mov-trans-seg';
          seg.style.left  = timeToX(transStart(i)) + 'px';
          seg.style.width = Math.max(22, timeToX(tr.dur)) + 'px';
          seg.title = 'Transition: ' + transName(tr.type) + ' (click to change)';
          seg.innerHTML =
            `<span class="mov-trans-seg-ico">⇄</span>` +
            `<span class="mov-trans-seg-name">${escHtml(transName(tr.type))}</span>` +
            `<button class="mov-trans-seg-del" title="Remove transition">✕</button>`;
          seg.addEventListener('click', e => {
            if (e.target.classList.contains('mov-trans-seg-del')) {
              e.stopPropagation();
              transitions[i] = { type: 'none', dur: TRANS_DUR };
              renderVideoTrack(); durEl.textContent = fmt(totalDur()); resyncPreviewToTimeline();
              return;
            }
            e.stopPropagation(); openTransModal(i);
          });
          videoTrack.appendChild(seg);
        } else {
          // small "+" notch sitting at the boundary to add a transition
          const add = document.createElement('button');
          add.className = 'mov-trans-add';
          add.textContent = '+';
          add.title = 'Add transition';
          add.style.left = timeToX(clipStart(i) + effDur(c)) + 'px';
          add.addEventListener('click', e => { e.stopPropagation(); openTransModal(i); });
          videoTrack.appendChild(add);
        }
      }
    });
  }

  // Reposition clips + transition segments to match vClips order,
  // skipping the element currently being dragged (so the ghost stays put).
  function relayoutVideoClips(ghost) {
    const clipEls = [...videoTrack.querySelectorAll('.mov-clip--video')];
    vClips.forEach((c, i) => {
      const el = clipEls.find(n => n._clip === c);
      if (el && el !== ghost) {
        el.style.left  = timeToX(clipStart(i)) + 'px';
        el.style.width = Math.max(24, timeToX(effDur(c))) + 'px';
      }
    });
    // hide transition segs/adds while reordering — full render restores them
    [...videoTrack.querySelectorAll('.mov-trans-seg, .mov-trans-add')].forEach(p => { p.style.opacity = '0.25'; });
  }

  // small badges on a clip showing active edits (speed / mute / fades)
  function updateClipBadges(el, c) {
    let b = el.querySelector('.mov-clip-badges');
    if (!b) { b = document.createElement('span'); b.className = 'mov-clip-badges'; el.appendChild(b); }
    const tags = [];
    if (c.speed && c.speed !== 1) tags.push(c.speed + '×');
    if (c.mute) tags.push('🔇');
    if (c.fadeIn) tags.push('⤴');
    if (c.fadeOut) tags.push('⤵');
    b.textContent = tags.join(' ');
  }

  // ── clip context menu ──
  let clipMenuEl = null;
  function closeClipMenu(){ if (clipMenuEl) { clipMenuEl.remove(); clipMenuEl = null; document.removeEventListener('mousedown', clipMenuDoc, true); } }
  function clipMenuDoc(e){ if (clipMenuEl && !clipMenuEl.contains(e.target)) closeClipMenu(); }
  function openClipMenu(c, x, y) {
    closeClipMenu();
    const m = document.createElement('div');
    m.className = 'clip-ctx';
    const speedLabel = (c.speed && c.speed !== 1) ? ('Speed Up  (now ' + c.speed + '×)') : 'Speed Up';
    m.innerHTML =
      `<button data-act="speedup">⏩ ${speedLabel}</button>` +
      `<button data-act="slowdown">⏪ Slow Down${(c.speed && c.speed < 1) ? '  (now ' + c.speed + '×)' : ''}</button>` +
      `<button data-act="mute">🔇 Mute Section${c.mute ? '  (set)' : ''}</button>` +
      `<button data-act="fadein" class="${c.fadeIn?'on':''}">⤴ Fade In Audio${c.fadeIn?'  ✓':''}</button>` +
      `<button data-act="fadeout" class="${c.fadeOut?'on':''}">⤵ Fade Out Audio${c.fadeOut?'  ✓':''}</button>` +
      `<button data-act="split">✂ Cut / Split</button>` +
      `<div class="clip-ctx-sep"></div>` +
      `<button data-act="close">✕ Close Menu</button>`;
    document.body.appendChild(m);
    clipMenuEl = m;
    // position (clamp to viewport)
    const mw = 210, mh = m.offsetHeight || 240;
    m.style.left = Math.min(x, window.innerWidth - mw - 8) + 'px';
    m.style.top  = Math.min(y, window.innerHeight - mh - 8) + 'px';

    // speed cycle: 1 → 1.5 → 2 → 3 → 1  (fourth click fastest, fifth back to normal)
    const UP = [1, 1.5, 2, 3];
    const DOWN = [1, 0.75, 0.5, 0.25];
    m.querySelectorAll('button').forEach(btn => btn.addEventListener('click', () => {
      const act = btn.dataset.act;
      if (act === 'speedup') {
        // move to next faster tier; if already at top (3×) → back to 1×
        let idx = UP.indexOf(c.speed); if (idx < 0) idx = 0;
        c.speed = UP[(idx + 1) % UP.length];
        afterClipEdit(c);
      } else if (act === 'slowdown') {
        let idx = DOWN.indexOf(c.speed); if (idx < 0) idx = 0;
        c.speed = DOWN[(idx + 1) % DOWN.length];
        afterClipEdit(c);
      } else if (act === 'fadein') { c.fadeIn = !c.fadeIn; afterClipEdit(c); }
      else if (act === 'fadeout') { c.fadeOut = !c.fadeOut; afterClipEdit(c); }
      else if (act === 'mute') { closeClipMenu(); openMuteOverlay(c); return; }
      else if (act === 'split') { closeClipMenu(); startSplitMode(c); return; }
      else if (act === 'close') { closeClipMenu(); return; }
      closeClipMenu();
    }));
    setTimeout(() => document.addEventListener('mousedown', clipMenuDoc, true), 0);
  }
  function afterClipEdit(c) {
    renderVideoTrack(); durEl.textContent = fmt(totalDur()); resyncPreviewToTimeline();
    setStatus('Clip updated');
  }

  // ── Cut / Split ─────────────────────────────────────────────────────────────
  // Enter split mode: a neon-red line appears over the timeline. Drag it to the
  // cut point (anywhere across the clips), then Confirm to slice the clip under
  // the line into two independent clips (a "+" transition notch appears between).
  let splitMode = false;
  let splitT = 0;            // split position in TIMELINE seconds
  function updateSplitLine() {
    splitLine.style.left = timeToX(splitT) + 'px';
  }
  function startSplitMode(c) {
    splitMode = true;
    // start the line at the middle of the clip the user right-clicked
    const i = vClips.indexOf(c);
    splitT = clipStart(i) + effDur(c) / 2;
    splitLine.classList.remove('hidden');
    splitBar.classList.remove('hidden');
    updateSplitLine();
    setStatus('Drag the red line to where you want to cut, then Confirm.');
  }
  function endSplitMode() {
    splitMode = false;
    splitLine.classList.add('hidden');
    splitBar.classList.add('hidden');
  }
  // find which clip the split line is inside + how far into it (timeline secs)
  function clipAtTimeline(t) {
    for (let i = 0; i < vClips.length; i++) {
      const cs = clipStart(i), ce = cs + effDur(vClips[i]);
      if (t >= cs && t <= ce) return { i, into: t - cs };
    }
    return null;
  }
  function doSplit() {
    const hit = clipAtTimeline(splitT);
    if (!hit) { setStatus('Move the line onto a clip first.'); return; }
    const i = hit.i, c = vClips[i];
    const eff = effDur(c);
    const into = hit.into;                       // timeline secs into the clip
    // need a real cut — not right at an edge
    if (into < 0.15 || into > eff - 0.15) { setStatus('Move the line further from the clip edge.'); return; }

    // convert the timeline offset back to SOURCE seconds (speed-aware)
    const sp = c.speed || 1;
    const srcInto = c.isImage ? into : into * sp;

    // left half keeps the head; right half starts where we cut
    const left  = Object.assign({}, c, { id: uid(), clipDur: c.isImage ? into : srcInto,
                                         fadeOut: false, mute: null });
    const right = Object.assign({}, c, { id: uid(),
                                         trimStart: c.isImage ? 0 : (c.trimStart + srcInto),
                                         clipDur:   c.isImage ? (eff - into) : (c.clipDur - srcInto),
                                         fadeIn: false, mute: null });
    // keep the original's fade edges on the correct outer sides
    left.fadeIn = c.fadeIn; right.fadeOut = c.fadeOut;

    vClips.splice(i, 1, left, right);
    // insert a "none" transition between the two new clips → a "+" notch appears
    transitions.splice(i, 0, { type: 'none', dur: TRANS_DUR });

    endSplitMode();
    renderVideoTrack(); durEl.textContent = fmt(totalDur()); resyncPreviewToTimeline();
    setStatus('Clip cut into two ✂');
  }

  // drag the red line (grip or the line itself)
  splitLine.addEventListener('mousedown', e => {
    if (!splitMode) return;
    e.preventDefault(); e.stopPropagation();
    const rect = videoTrack.getBoundingClientRect();
    const mv = ev => {
      splitT = Math.max(0, Math.min(totalDur(), xToTime(ev.clientX - rect.left)));
      updateSplitLine();
    };
    const up = () => { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); };
    document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
  });
  // also let a click anywhere on the video track move the line while in split mode
  videoTrack.addEventListener('mousedown', e => {
    if (!splitMode) return;
    if (e.target === splitLine || e.target.closest('.mov-split-line')) return; // grip drag handles itself
    if (e.target.closest('.mov-clip-del')) return;
    // in split mode a track click just repositions the line — block scrub/clip-drag
    e.preventDefault(); e.stopPropagation();
    const rect = videoTrack.getBoundingClientRect();
    splitT = Math.max(0, Math.min(totalDur(), xToTime(e.clientX - rect.left)));
    updateSplitLine();
  }, true);   // capture so it beats the clip drag + scrub handlers
  splitConfirm.addEventListener('click', doSplit);
  splitCancel.addEventListener('click', () => { endSplitMode(); setStatus('Cut cancelled'); });

  // ── mute-section overlay ──
  let muteTarget = null, muteRegion = { start: 0, end: 0 };
  function openMuteOverlay(c) {
    muteTarget = c;
    const eff = c.clipDur / (c.speed || 1); // playable length after speed
    muteRegion = c.mute ? { start: c.mute.start, end: c.mute.end } : { start: eff*0.25, end: eff*0.6 };
    const modal = document.getElementById('muteModal');
    const vid = document.getElementById('muteVideo');
    vid.src = fileUrl(c.path);
    vid.onloadedmetadata = () => { vid.currentTime = c.trimStart; layoutMute(eff); };
    modal.classList.remove('hidden');
    modal._eff = eff;
    layoutMute(eff);
  }
  function muteEff(){ return document.getElementById('muteModal')._eff || 1; }
  function layoutMute() {
    const eff = muteEff();
    const track = document.getElementById('muteTrack');
    const w = track.clientWidth || 1;
    const shade = document.getElementById('muteShade');
    const hl = document.getElementById('muteHL'), hr = document.getElementById('muteHR');
    shade.style.left = (muteRegion.start/eff*w) + 'px';
    shade.style.width = Math.max(2,(muteRegion.end-muteRegion.start)/eff*w) + 'px';
    hl.style.left = (muteRegion.start/eff*w - 6) + 'px';
    hr.style.left = (muteRegion.end/eff*w - 6) + 'px';
    document.getElementById('muteReadout').textContent = fmt(muteRegion.start) + ' – ' + fmt(muteRegion.end);
  }
  // wire the mute overlay once
  (function initMuteOverlay(){
    const modal = document.getElementById('muteModal'); if (!modal) return;
    const track = document.getElementById('muteTrack');
    const vid = document.getElementById('muteVideo');
    function dragH(handle, isLeft){
      handle.addEventListener('mousedown', e => {
        e.preventDefault();
        const rect = track.getBoundingClientRect(); const eff = muteEff();
        const mv = ev => {
          let t = Math.max(0, Math.min(eff, ((ev.clientX-rect.left)/rect.width)*eff));
          if (isLeft) muteRegion.start = Math.min(t, muteRegion.end - 0.1);
          else        muteRegion.end   = Math.max(t, muteRegion.start + 0.1);
          layoutMute();
          if (muteTarget) vid.currentTime = muteTarget.trimStart + (isLeft?muteRegion.start:muteRegion.end);
        };
        const up = () => { document.removeEventListener('mousemove',mv); document.removeEventListener('mouseup',up); };
        document.addEventListener('mousemove',mv); document.addEventListener('mouseup',up);
      });
    }
    dragH(document.getElementById('muteHL'), true);
    dragH(document.getElementById('muteHR'), false);
    document.getElementById('muteClose').addEventListener('click', () => modal.classList.add('hidden'));
    document.getElementById('muteConfirm').addEventListener('click', () => {
      if (muteTarget) { muteTarget.mute = { start: muteRegion.start, end: muteRegion.end }; afterClipEdit(muteTarget); }
      modal.classList.add('hidden');
    });
    document.getElementById('muteClear').addEventListener('click', () => {
      if (muteTarget) { muteTarget.mute = null; afterClipEdit(muteTarget); }
      modal.classList.add('hidden');
    });
    window.addEventListener('resize', () => { if(!modal.classList.contains('hidden')) layoutMute(); });
  })();

  function wireVideoClip(el, getI, c) {
    const lH = el.querySelector('.mov-handle--l');
    const rH = el.querySelector('.mov-handle--r');
    const del = el.querySelector('.mov-clip-del');

    // right-click → clip context menu (speed / mute / fades)
    el.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); openClipMenu(c, e.clientX, e.clientY); });
    // badge showing active edits
    updateClipBadges(el, c);

    del.addEventListener('click', e => {
      e.stopPropagation();
      const i = vClips.indexOf(c);
      vClips.splice(i, 1);
      transitions.splice(Math.max(0, i - 1), 1);
      if (vClips.length === 0) { editor.classList.add('hidden'); videoHint.style.display = ''; exportBtn.disabled = true; pausePreview(); }
      fileNameEl.textContent = vClips.length + ' clip' + (vClips.length === 1 ? '' : 's');
      renderVideoTrack(); durEl.textContent = fmt(totalDur());
      if (vClips.length) resyncPreviewToTimeline();
    });

    // drag body → live reorder: the clip floats under the cursor and other
    // clips shift to show where it will drop; committed on release.
    el.addEventListener('mousedown', e => {
      if (e.target === lH || e.target === rH || e.target === del) return;
      if (vClips.length < 2) return;   // nothing to reorder with a single clip
      e.preventDefault();
      const startX = e.clientX;
      const baseLeft = parseFloat(el.style.left) || 0;
      const trackRect = videoTrack.getBoundingClientRect();
      let dragging = false;

      function mv(ev) {
        const dx = ev.clientX - startX;
        if (!dragging && Math.abs(dx) < 4) return;
        if (!dragging) {
          dragging = true;
          el.classList.add('is-dragging');
          el.style.zIndex = '20';
          el.style.pointerEvents = 'none';
        }
        // move the ghost with the cursor
        el.style.left = (baseLeft + dx) + 'px';

        // where is the dragged clip's center, in clips order terms?
        const centerX = (ev.clientX - trackRect.left);
        const from = vClips.indexOf(c);
        // build the order of the OTHER clips by their on-track position
        let target = 0, acc = 0;
        for (let k = 0; k < vClips.length; k++) {
          if (vClips[k] === c) continue;
          const w = Math.max(24, timeToX(vClips[k].clipDur));
          if (centerX > acc + w / 2) target++;
          acc += w;
        }
        if (target !== from) {
          vClips.splice(from, 1);
          vClips.splice(target, 0, c);
          // re-lay the non-dragged clips immediately (keep ghost where cursor is)
          relayoutVideoClips(el);
        }
      }
      function up() {
        document.removeEventListener('mousemove', mv);
        document.removeEventListener('mouseup', up);
        if (dragging) {
          el.classList.remove('is-dragging');
          el.style.pointerEvents = '';
          renderVideoTrack();
          durEl.textContent = fmt(totalDur());
          resyncPreviewToTimeline();   // play the correct clip for current playhead
        }
      }
      document.addEventListener('mousemove', mv);
      document.addEventListener('mouseup', up);
    });

    // left trim (live resize while dragging, rebuild on release)
    lH.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, sTrim = c.trimStart, sDur = c.clipDur;
      function mv(ev) {
        const dt = xToTime(ev.clientX - startX);
        if (isImageClip(c)) {
          // pictures have no source timeline — left handle just changes how long
          // the picture shows (grow/shrink from the left), trimStart stays 0.
          c.clipDur = Math.max(0.3, Math.min(sDur - dt, c.fullDur));
        } else {
          let nTrim = Math.max(0, Math.min(sTrim + dt, sTrim + sDur - 0.3));
          const delta = nTrim - sTrim;
          c.trimStart = nTrim;
          c.clipDur   = sDur - delta;
        }
        relayoutVideoClips(null); durEl.textContent = fmt(totalDur());
      }
      function up() {
        document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up);
        renderVideoTrack(); durEl.textContent = fmt(totalDur()); resyncPreviewToTimeline();
      }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
    // right trim — pictures stretch to their max length; videos cap at source length
    rH.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, sDur = c.clipDur;
      function mv(ev) {
        const dt = xToTime(ev.clientX - startX);
        const cap = isImageClip(c) ? c.fullDur : (c.fullDur - c.trimStart);
        c.clipDur = Math.max(0.3, Math.min(sDur + dt, cap));
        relayoutVideoClips(null); durEl.textContent = fmt(totalDur());
      }
      function up() {
        document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up);
        renderVideoTrack(); durEl.textContent = fmt(totalDur()); resyncPreviewToTimeline();
      }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
  }

  // ── Render music track ──
  function renderMusicTrack() {
    [...musicTrack.querySelectorAll('.mov-clip')].forEach(n => n.remove());
    aClips.forEach(c => {
      const el = document.createElement('div');
      el.className = 'mov-clip mov-clip--music';
      el.style.left  = timeToX(c.placeAt) + 'px';
      el.style.width = Math.max(20, timeToX(c.clipDur)) + 'px';
      el.innerHTML =
        `<div class="mov-handle mov-handle--l"></div>` +
        `<span class="mov-clip-name">${escHtml(c.name)}</span>` +
        `<button class="mov-clip-del" title="Remove music">✕</button>` +
        `<div class="mov-handle mov-handle--r"></div>`;
      musicTrack.appendChild(el);
      wireMusicClip(el, c);
    });
  }

  function wireMusicClip(el, c) {
    const lH = el.querySelector('.mov-handle--l');
    const rH = el.querySelector('.mov-handle--r');
    const del = el.querySelector('.mov-clip-del');

    del.addEventListener('click', e => {
      e.stopPropagation();
      try { c.el.pause(); } catch (_) {}
      aClips.splice(aClips.indexOf(c), 1);
      if (aClips.length === 0) musicHint.style.display = '';
      renderMusicTrack();
    });

    el.addEventListener('mousedown', e => {
      if (e.target === lH || e.target === rH || e.target === del) return;
      e.preventDefault();
      const startX = e.clientX, sPlace = c.placeAt;
      let dragging = false;
      function mv(ev) {
        if (!dragging && Math.abs(ev.clientX - startX) < 3) return;
        if (!dragging) { dragging = true; el.classList.add('is-dragging'); }
        const dt = xToTime(ev.clientX - startX);
        c.placeAt = Math.max(0, Math.min(totalDur() - 0.1, sPlace + dt));
        el.style.left = timeToX(c.placeAt) + 'px';
      }
      function up() {
        document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up);
        el.classList.remove('is-dragging');
      }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
    lH.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, sTrim = c.trimStart, sDur = c.clipDur, sPlace = c.placeAt;
      function mv(ev) {
        const dt = xToTime(ev.clientX - startX);
        let nTrim = Math.max(0, sTrim + dt), delta = nTrim - sTrim, nDur = sDur - delta;
        if (nDur < 0.2) { nDur = 0.2; nTrim = sTrim + (sDur - 0.2); delta = nTrim - sTrim; }
        c.trimStart = nTrim; c.clipDur = nDur; c.placeAt = Math.max(0, sPlace + delta);
        el.style.left = timeToX(c.placeAt) + 'px'; el.style.width = Math.max(20, timeToX(c.clipDur)) + 'px';
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
    rH.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, sDur = c.clipDur;
      function mv(ev) {
        const dt = xToTime(ev.clientX - startX);
        c.clipDur = Math.min(Math.max(0.2, sDur + dt), c.fullDur - c.trimStart);
        el.style.width = Math.max(20, timeToX(c.clipDur)) + 'px';
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
  }

  // ── FX track ──
  function fxName(id) { const f = EFFECTS.find(x => x.id === id); return f ? f.name : 'FX'; }
  function fxIcon(id) { const f = EFFECTS.find(x => x.id === id); return f ? f.icon : '✨'; }

  function renderFxTrack() {
    [...fxTrack.querySelectorAll('.mov-clip')].forEach(n => n.remove());
    fxClips.forEach(c => {
      const el = document.createElement('div');
      el.className = 'mov-clip mov-clip--fx';
      el.style.left  = timeToX(c.placeAt) + 'px';
      el.style.width = Math.max(20, timeToX(c.dur)) + 'px';
      el.innerHTML =
        `<div class="mov-handle mov-handle--l"></div>` +
        `<span class="mov-clip-name">${fxIcon(c.type)} ${escHtml(c.name)}</span>` +
        `<button class="mov-clip-del" title="Remove effect">✕</button>` +
        `<div class="mov-handle mov-handle--r"></div>`;
      fxTrack.appendChild(el);
      wireFxClip(el, c);
    });
  }

  function wireFxClip(el, c) {
    const lH = el.querySelector('.mov-handle--l');
    const rH = el.querySelector('.mov-handle--r');
    const del = el.querySelector('.mov-clip-del');

    del.addEventListener('click', e => {
      e.stopPropagation();
      fxClips.splice(fxClips.indexOf(c), 1);
      if (fxClips.length === 0) fxHint.style.display = '';
      renderFxTrack();
    });
    // click body (not drag) → reopen picker to change effect type
    let dragged = false;
    el.addEventListener('mousedown', e => {
      if (e.target === lH || e.target === rH || e.target === del) return;
      e.preventDefault();
      const startX = e.clientX, sPlace = c.placeAt;
      dragged = false;
      function mv(ev) {
        if (!dragged && Math.abs(ev.clientX - startX) < 4) return;
        if (!dragged) { dragged = true; el.classList.add('is-dragging'); }
        const dt = xToTime(ev.clientX - startX);
        c.placeAt = Math.max(0, Math.min(totalDur() - 0.05, sPlace + dt));
        el.style.left = timeToX(c.placeAt) + 'px';
      }
      function up() {
        document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up);
        el.classList.remove('is-dragging');
        if (!dragged) openFxModal(c);   // a click → change effect
      }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
    lH.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, sPlace = c.placeAt, sDur = c.dur;
      function mv(ev) {
        const dt = xToTime(ev.clientX - startX);
        let nPlace = Math.max(0, sPlace + dt), delta = nPlace - sPlace, nDur = sDur - delta;
        if (nDur < 0.2) { nDur = 0.2; nPlace = sPlace + (sDur - 0.2); }
        c.placeAt = nPlace; c.dur = nDur;
        el.style.left = timeToX(c.placeAt) + 'px'; el.style.width = Math.max(20, timeToX(c.dur)) + 'px';
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
    rH.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, sDur = c.dur;
      function mv(ev) {
        const dt = xToTime(ev.clientX - startX);
        c.dur = Math.max(0.2, Math.min(sDur + dt, totalDur() - c.placeAt));
        el.style.width = Math.max(20, timeToX(c.dur)) + 'px';
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
  }

  // ── FX modal ──
  let fxTargetClip = null;  // if set, picking replaces this clip's type
  function buildFxGrid() {
    fxGrid.innerHTML = '';
    EFFECTS.forEach(f => {
      const opt = document.createElement('div');
      opt.className = 'mov-trans-opt';
      opt.innerHTML = `<div class="mov-trans-opt-ico" style="display:flex;align-items:center;justify-content:center;font-size:18px;">${f.icon}</div>` +
                      `<span class="mov-trans-opt-name">${f.name}</span>`;
      opt.addEventListener('click', () => {
        if (fxTargetClip) {
          fxTargetClip.type = f.id; fxTargetClip.name = f.name;
        } else {
          // place at current playhead, default duration (clamped to remaining timeline)
          const at = Math.max(0, Math.min(timelineT, totalDur() - 0.2));
          const dur = Math.min(f.def, Math.max(0.2, totalDur() - at));
          fxClips.push({ id: uid(), type: f.id, name: f.name, placeAt: at, dur });
          fxHint.style.display = 'none';
        }
        fxTargetClip = null;
        renderFxTrack();
        fxModal.classList.add('hidden');
      });
      fxGrid.appendChild(opt);
    });
  }
  buildFxGrid();
  function openFxModal(clip) {
    fxTargetClip = clip || null;
    const cur = clip ? clip.type : null;
    [...fxGrid.children].forEach((opt, k) => opt.classList.toggle('is-active', EFFECTS[k].id === cur));
    fxModal.classList.remove('hidden');
  }
  addEffectBtn.addEventListener('click', () => openFxModal(null));
  fxClose.addEventListener('click', () => fxModal.classList.add('hidden'));
  fxModal.addEventListener('click', e => { if (e.target === fxModal) fxModal.classList.add('hidden'); });

  // Apply all active effects for the current timelineT to the FX frame + flash.
  function applyEffects() {
    let transform = '';
    let filter = '';
    let flashOpacity = 0, flashColor = '#fff';
    let linesActive = false, linesShift = 0, linesOpacity = 0;
    for (const c of fxClips) {
      if (timelineT < c.placeAt || timelineT >= c.placeAt + c.dur) continue;
      const t = timelineT - c.placeAt;          // seconds into the effect
      const p = t / c.dur;                       // 0..1 progress
      const now = performance.now() / 1000;
      switch (c.type) {
        case 'flash':
          flashOpacity = Math.max(flashOpacity, Math.max(0, 1 - p * 1.4)); flashColor = '#fff';
          break;
        case 'strobe':
          if (Math.floor(t * 12) % 2 === 0) { flashOpacity = Math.max(flashOpacity, 0.85); flashColor = '#fff'; }
          break;
        case 'zoomin':
          transform += ` scale(${(1 + p * 0.6).toFixed(3)})`; break;
        case 'zoomout':
          transform += ` scale(${(1.6 - p * 0.6).toFixed(3)})`; break;
        case 'punch': {
          const k = Math.sin(p * Math.PI);       // 0→1→0
          transform += ` scale(${(1 + k * 0.4).toFixed(3)})`; break;
        }
        case 'shake': {
          const amp = 10 * (1 - p * 0.3);
          transform += ` translate(${(Math.sin(now * 60) * amp).toFixed(1)}px, ${(Math.cos(now * 47) * amp).toFixed(1)}px)`;
          break;
        }
        case 'glitch': {
          // faint constant jitter so it always feels unstable
          const jx = Math.sin(now * 53) * 1.6 + (Math.random() * 1.2 - 0.6);
          const jy = Math.cos(now * 67) * 1.0;
          transform += ` translate(${jx.toFixed(1)}px, ${jy.toFixed(1)}px)`;
          // chromatic aberration: red one way, light-blue the other (RGB split look)
          filter += ` drop-shadow(2.5px 0 0 rgba(255,0,40,0.55)) drop-shadow(-2.5px 0 0 rgba(120,200,255,0.55)) saturate(1.4)`;
          // faint constant fuzz (slight contrast/brightness shimmer)
          filter += ` contrast(${(1.04 + Math.random() * 0.05).toFixed(3)}) brightness(${(0.99 + Math.random() * 0.04).toFixed(3)})`;
          // constant faint VHS scanlines, scrolling DOWN + tiny flicker
          linesActive = true;
          linesShift = (now * 90) % 7;                         // px, scrolls down
          linesOpacity = Math.max(linesOpacity, 0.5 + Math.random() * 0.12);
          // SLOWER bursts (~3/sec instead of ~7) for hard glitch frames
          if (Math.floor(now * 8) % 4 === 0) {
            transform += ` translateX(${(Math.random() * 18 - 9).toFixed(1)}px)`;
            filter += ` hue-rotate(${(Math.random() * 60).toFixed(0)}deg) contrast(1.3)`;
            if (Math.random() < 0.45) {
              flashColor = Math.random() < 0.5 ? '#ffffff' : '#bfe6ff';
              flashOpacity = Math.max(flashOpacity, 0.26 + Math.random() * 0.2);
            }
          }
          break;
        }
        case 'rgbsplit':
          filter += ` drop-shadow(3px 0 0 rgba(255,0,0,0.6)) drop-shadow(-3px 0 0 rgba(0,255,255,0.6))`;
          break;
        case 'blurpulse':
          filter += ` blur(${(Math.sin(p * Math.PI) * 6).toFixed(1)}px)`; break;
        case 'bright':
          filter += ` brightness(${(1 + Math.sin(p * Math.PI) * 0.8).toFixed(2)})`; break;
        case 'dark':
          filter += ` brightness(${(1 - Math.sin(p * Math.PI) * 0.6).toFixed(2)})`; break;
        case 'sepia':
          filter += ` sepia(${Math.min(1, Math.sin(p * Math.PI) * 1.3).toFixed(2)})`; break;
        case 'invert':
          filter += ` invert(${(Math.sin(p * Math.PI) > 0.5 ? 1 : Math.sin(p * Math.PI) * 2).toFixed(2)})`; break;
        case 'grayscale':
          filter += ` grayscale(${Math.min(1, Math.sin(p * Math.PI) * 1.3).toFixed(2)})`; break;
        case 'spin':
          transform += ` rotate(${(p * 360).toFixed(0)}deg) scale(1.5)`; break;
      }
    }
    fxFrame.style.transform = transform || 'none';
    fxFrame.style.filter = filter || 'none';
    fxFlash.style.background = flashColor;
    fxFlash.style.opacity = String(flashOpacity);
    // VHS scanlines overlay (scrolls down)
    fxLines.style.opacity = linesActive ? String(linesOpacity) : '0';
    if (linesActive) fxLines.style.backgroundPosition = `0 ${linesShift.toFixed(1)}px, 0 ${(linesShift * 1.4).toFixed(1)}px`;
  }

  // ── TEXT overlays ──
  // Build the font picker once
  function buildTextFonts() {
    textFonts.innerHTML = '';
    FONTS.forEach((f, i) => {
      const opt = document.createElement('div');
      opt.className = 'mov-text-font-opt';
      opt.textContent = f.name;
      // render the label in its own typeface, but at a fixed 16px so tall
      // display fonts don't get clipped by the row
      opt.style.fontFamily = f.css.replace(/^\d+\s+1em\s+/, '');
      opt.style.fontWeight = f.css.includes('700') ? '700' : '400';
      opt.style.fontSize = '16px';
      opt.addEventListener('click', () => {
        if (!editingText) return;
        editingText.fontIdx = i;
        [...textFonts.children].forEach((o, k) => o.classList.toggle('is-active', k === i));
        renderTextLayer();
      });
      textFonts.appendChild(opt);
    });
  }
  buildTextFonts();

  // Build the animation picker once
  function buildAnimGrid() {
    animGrid.innerHTML = '';
    TEXT_ANIMS.forEach(an => {
      const opt = document.createElement('div');
      opt.className = 'mov-trans-opt';
      opt.innerHTML = `<div class="mov-trans-opt-ico"></div><span class="mov-trans-opt-name">${an.name}</span>`;
      opt.addEventListener('click', () => {
        if (!editingText) return;
        editingText.anim = an.id;
        textAnimLabel.textContent = an.name;
        [...animGrid.children].forEach((o, k) => o.classList.toggle('is-active', TEXT_ANIMS[k].id === an.id));
        animModal.classList.add('hidden');
        renderTextLayer();
      });
      animGrid.appendChild(opt);
    });
  }
  buildAnimGrid();
  textAnimBtn.addEventListener('click', () => {
    if (!editingText) return;
    const cur = editingText.anim || 'none';
    [...animGrid.children].forEach((o, k) => o.classList.toggle('is-active', TEXT_ANIMS[k].id === cur));
    animModal.classList.remove('hidden');
  });
  animClose.addEventListener('click', () => animModal.classList.add('hidden'));
  animModal.addEventListener('click', e => { if (e.target === animModal) animModal.classList.add('hidden'); });

  let editingText = null;  // the tClip currently bound to the modal

  function openTextModal(clip) {
    editingText = clip;
    textInput.value = clip.text;
    textColor.value = clip.color;
    textSize.value = clip.size; textSizeVal.textContent = clip.size;
    textOutline.checked = clip.outline;
    textNeon.checked = !!clip.neon;
    textVertical.checked = !!clip.vertical;
    textAnimLabel.textContent = (TEXT_ANIMS.find(x => x.id === (clip.anim || 'none')) || TEXT_ANIMS[0]).name;
    [...textFonts.children].forEach((o, k) => o.classList.toggle('is-active', k === clip.fontIdx));
    textModal.classList.remove('hidden');
    textInput.focus();
  }
  function closeTextModal() {
    editingText = null;
    textModal.classList.add('hidden');
    renderTextTrack();
  }

  // Live edits from the modal
  textInput.addEventListener('input', () => { if (editingText) { editingText.text = textInput.value; renderTextLayer(); } });
  textColor.addEventListener('input', () => { if (editingText) { editingText.color = textColor.value; renderTextLayer(); } });
  textSize.addEventListener('input', () => {
    textSizeVal.textContent = textSize.value;
    if (editingText) { editingText.size = +textSize.value; renderTextLayer(); }
  });
  textOutline.addEventListener('change', () => { if (editingText) { editingText.outline = textOutline.checked; renderTextLayer(); } });
  textNeon.addEventListener('change', () => { if (editingText) { editingText.neon = textNeon.checked; renderTextLayer(); } });
  textVertical.addEventListener('change', () => { if (editingText) { editingText.vertical = textVertical.checked; renderTextLayer(); } });
  textDone.addEventListener('click', closeTextModal);
  textClose.addEventListener('click', closeTextModal);
  textModal.addEventListener('click', e => { if (e.target === textModal) closeTextModal(); });

  // Add Text → create a new text clip at the playhead, center of frame, open editor
  addTextBtn.addEventListener('click', () => {
    const at = Math.max(0, Math.min(timelineT, totalDur() - 0.2));
    const dur = Math.min(3, Math.max(0.5, totalDur() - at));
    const clip = {
      id: uid(), text: 'Your text', fontIdx: 2 /* Impact */, size: 56,
      color: '#ffffff', outline: true, neon: false, vertical: false, anim: 'none', xN: 0.5, yN: 0.5, placeAt: at, dur,
    };
    tClips.push(clip);
    textHint.style.display = 'none';
    renderTextTrack();
    renderTextLayer();
    openTextModal(clip);
  });

  // Render the timeline track blocks for text
  function renderTextTrack() {
    [...textTrack.querySelectorAll('.mov-clip')].forEach(n => n.remove());
    tClips.forEach(c => {
      const el = document.createElement('div');
      el.className = 'mov-clip mov-clip--text';
      el.style.left  = timeToX(c.placeAt) + 'px';
      el.style.width = Math.max(20, timeToX(c.dur)) + 'px';
      const label = (c.text || 'text').split('\n')[0].slice(0, 18) || 'text';
      el.innerHTML =
        `<div class="mov-handle mov-handle--l"></div>` +
        `<span class="mov-clip-name">T ${escHtml(label)}</span>` +
        `<button class="mov-clip-del" title="Remove text">✕</button>` +
        `<div class="mov-handle mov-handle--r"></div>`;
      textTrack.appendChild(el);
      wireTextClip(el, c);
    });
  }

  function wireTextClip(el, c) {
    const lH = el.querySelector('.mov-handle--l');
    const rH = el.querySelector('.mov-handle--r');
    const del = el.querySelector('.mov-clip-del');
    del.addEventListener('click', e => {
      e.stopPropagation();
      tClips.splice(tClips.indexOf(c), 1);
      if (tClips.length === 0) textHint.style.display = '';
      renderTextTrack(); renderTextLayer();
    });
    el.addEventListener('mousedown', e => {
      if (e.target === lH || e.target === rH || e.target === del) return;
      e.preventDefault();
      const startX = e.clientX, sPlace = c.placeAt; let drag = false;
      function mv(ev) {
        if (!drag && Math.abs(ev.clientX - startX) < 4) return;
        if (!drag) { drag = true; el.classList.add('is-dragging'); }
        const dt = xToTime(ev.clientX - startX);
        c.placeAt = Math.max(0, Math.min(totalDur() - 0.05, sPlace + dt));
        el.style.left = timeToX(c.placeAt) + 'px';
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); el.classList.remove('is-dragging'); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
    lH.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, sPlace = c.placeAt, sDur = c.dur;
      function mv(ev) {
        const dt = xToTime(ev.clientX - startX);
        let nPlace = Math.max(0, sPlace + dt), delta = nPlace - sPlace, nDur = sDur - delta;
        if (nDur < 0.2) { nDur = 0.2; nPlace = sPlace + (sDur - 0.2); }
        c.placeAt = nPlace; c.dur = nDur;
        el.style.left = timeToX(c.placeAt) + 'px'; el.style.width = Math.max(20, timeToX(c.dur)) + 'px';
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
    rH.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, sDur = c.dur;
      function mv(ev) {
        const dt = xToTime(ev.clientX - startX);
        c.dur = Math.max(0.2, Math.min(sDur + dt, totalDur() - c.placeAt));
        el.style.width = Math.max(20, timeToX(c.dur)) + 'px';
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
  }

  // Render the draggable text boxes on the video preview for the current playhead
  function renderTextLayer() {
    textLayer.innerHTML = '';
    tClips.forEach(c => {
      const visible = timelineT >= c.placeAt && timelineT < c.placeAt + c.dur;
      if (!visible) return;
      const box = document.createElement('div');
      box.className = 'mov-text-box' + (editingText === c ? ' is-active' : '');
      box.style.left = (c.xN * 100) + '%';
      box.style.top  = (c.yN * 100) + '%';
      const f = FONTS[c.fontIdx] || FONTS[0];
      // scale preview size relative to a 1080 design height
      const stageH = textLayer.clientHeight || 360;
      const pxSize = c.size * (stageH / 1080);
      box.style.fontFamily = f.css.replace(/^\d+\s+1em\s+/, '');
      box.style.fontWeight = f.css.includes('700') ? '700' : '400';
      box.style.fontSize = pxSize.toFixed(1) + 'px';
      if (c.neon) {
        // neon: bright near-white core, layered colored glow in the chosen color
        const col = c.color;
        box.style.color = '#fff';
        box.style.textShadow =
          `0 0 ${(pxSize*0.06).toFixed(1)}px #fff, ` +
          `0 0 ${(pxSize*0.14).toFixed(1)}px ${col}, ` +
          `0 0 ${(pxSize*0.28).toFixed(1)}px ${col}, ` +
          `0 0 ${(pxSize*0.5).toFixed(1)}px ${col}, ` +
          `0 0 ${(pxSize*0.8).toFixed(1)}px ${col}`;
      } else {
        box.style.color = c.color;
        box.style.textShadow = c.outline
          ? '0 0 3px #000, 1px 1px 2px #000, -1px -1px 2px #000, 1px -1px 2px #000, -1px 1px 2px #000'
          : 'none';
      }
      box.textContent = c.text;
      c._box = box;
      applyTextAnim(c, box);

      const pencil = document.createElement('button');
      pencil.className = 'mov-text-pencil';
      pencil.title = 'Edit text';
      pencil.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>`;
      pencil.addEventListener('mousedown', e => e.stopPropagation());
      pencil.addEventListener('click', e => { e.stopPropagation(); openTextModal(c); });
      box.appendChild(pencil);

      // drag to reposition on the frame
      box.addEventListener('mousedown', e => {
        if (e.target === pencil || pencil.contains(e.target)) return;
        e.preventDefault();
        const rect = textLayer.getBoundingClientRect();
        function mv(ev) {
          c.xN = Math.max(0.02, Math.min(0.98, (ev.clientX - rect.left) / rect.width));
          c.yN = Math.max(0.05, Math.min(0.95, (ev.clientY - rect.top) / rect.height));
          box.style.left = (c.xN * 100) + '%';
          box.style.top  = (c.yN * 100) + '%';
        }
        function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
        document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
      });

      textLayer.appendChild(box);
    });
  }

  // Compute + apply the intro/outro animation transform & opacity for a text box.
  function applyTextAnim(c, box) {
    // Static part: 90° rotation for "Vertical Text" (reads top-to-bottom) —
    // composed with the per-frame animation transform below rather than
    // overwritten by it, same approach used for rotated shapes.
    const rot = c.vertical ? ' rotate(-90deg)' : '';

    const anim = c.anim || 'none';
    if (anim === 'none') { box.style.opacity = '1'; box.style.transform = `translate(-50%, -50%)${rot}`; box.style.clipPath = 'none'; return; }
    const t = timelineT - c.placeAt;           // seconds into the clip
    const d = Math.min(ANIM_DUR, c.dur / 2);   // anim length (can't exceed half)
    const tIn  = Math.max(0, Math.min(1, t / d));               // 0→1 at start
    const tOut = Math.max(0, Math.min(1, (c.dur - t) / d));     // 1→0 at end
    const ease = x => 1 - Math.pow(1 - x, 3);  // easeOutCubic
    let opacity = 1, tx = 0, ty = 0, scale = 1, clip = 'none';
    const pIn = ease(tIn), pOut = ease(tOut);

    switch (anim) {
      case 'fadein':     opacity = pIn; break;
      case 'fadeout':    opacity = pOut; break;
      case 'fadeinout':  opacity = Math.min(pIn, pOut); break;
      case 'slideup':    opacity = pIn; ty = (1 - pIn) * 40; break;   // rises into place
      case 'slidedown':  opacity = pIn; ty = -(1 - pIn) * 40; break;  // drops from top
      case 'slideleft':  opacity = pIn; tx = (1 - pIn) * 60; break;   // in from right
      case 'slideright': opacity = pIn; tx = -(1 - pIn) * 60; break;  // in from left
      case 'pop':        opacity = pIn; scale = 0.4 + pIn * 0.6; break;
      case 'radial':     opacity = 1; clip = `circle(${(pIn * 75).toFixed(1)}% at 50% 50%)`; break;
    }
    box.style.opacity = opacity.toFixed(3);
    box.style.transform = `translate(calc(-50% + ${tx.toFixed(1)}px), calc(-50% + ${ty.toFixed(1)}px)) scale(${scale.toFixed(3)})${rot}`;
    box.style.clipPath = clip;
  }

  // Per-frame: update animations on the currently-rendered text boxes.
  function animateTextBoxes() {
    tClips.forEach(c => {
      if (c._box && c._box.isConnected) applyTextAnim(c, c._box);
    });
  }

  // ═══════════════════ SHAPES (arrows / squares / circles) ═══════════════════
  // Same pattern as the Text overlay feature above: a timeline track of clips,
  // a modal editor (shape type, color, thickness/fill, neon, animation — reusing
  // TEXT_ANIMS), and draggable + resizable boxes on the stage. Unlike text boxes
  // (centered on a point), a shape box is anchored at its top-left corner and
  // has an explicit width/height so it can be stretched like in any art app.

  function buildShapeTypes() {
    shapeTypes.innerHTML = '';
    SHAPE_TYPES.forEach((s, i) => {
      const opt = document.createElement('div');
      opt.className = 'mov-shape-type-opt';
      opt.title = s.name;
      opt.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${s.icon}</svg>`;
      opt.addEventListener('click', () => {
        if (!editingShape) return;
        editingShape.shape = s.id;
        [...shapeTypes.children].forEach((o, k) => o.classList.toggle('is-active', k === i));
        renderShapeLayer();
      });
      shapeTypes.appendChild(opt);
    });
  }
  buildShapeTypes();

  // Quick color swatches (reuses the same preset colors as the Frame & Fill panel)
  const SHAPE_SWATCH_COLORS = ['#ffffff', '#000000', '#7c3aed', '#06b6d4', '#ec4899', '#22c55e', '#f59e0b', '#ef4444'];
  function buildShapeSwatches() {
    shapeSwatches.innerHTML = '';
    SHAPE_SWATCH_COLORS.forEach(col => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'mov-swatch';
      el.style.background = col;
      el.addEventListener('click', () => {
        if (!editingShape) return;
        editingShape.color = col;
        shapeColor.value = col;
        syncShapeSwatchActive();
        renderShapeLayer();
      });
      shapeSwatches.appendChild(el);
    });
  }
  buildShapeSwatches();
  function syncShapeSwatchActive() {
    if (!editingShape) return;
    [...shapeSwatches.children].forEach((el, i) => {
      el.classList.toggle('active', SHAPE_SWATCH_COLORS[i].toLowerCase() === editingShape.color.toLowerCase());
    });
  }

  // Animation picker — reuses TEXT_ANIMS verbatim (same list as text overlays)
  function buildShapeAnimGrid() {
    shapeAnimGrid.innerHTML = '';
    TEXT_ANIMS.forEach(an => {
      const opt = document.createElement('div');
      opt.className = 'mov-trans-opt';
      opt.innerHTML = `<div class="mov-trans-opt-ico"></div><span class="mov-trans-opt-name">${an.name}</span>`;
      opt.addEventListener('click', () => {
        if (!editingShape) return;
        editingShape.anim = an.id;
        shapeAnimLabel.textContent = an.name;
        [...shapeAnimGrid.children].forEach((o, k) => o.classList.toggle('is-active', TEXT_ANIMS[k].id === an.id));
        shapeAnimModal.classList.add('hidden');
        renderShapeLayer();
      });
      shapeAnimGrid.appendChild(opt);
    });
  }
  buildShapeAnimGrid();
  shapeAnimBtn.addEventListener('click', () => {
    if (!editingShape) return;
    const cur = editingShape.anim || 'none';
    [...shapeAnimGrid.children].forEach((o, k) => o.classList.toggle('is-active', TEXT_ANIMS[k].id === cur));
    shapeAnimModal.classList.remove('hidden');
  });
  shapeAnimClose.addEventListener('click', () => shapeAnimModal.classList.add('hidden'));
  shapeAnimModal.addEventListener('click', e => { if (e.target === shapeAnimModal) shapeAnimModal.classList.add('hidden'); });

  // Modal open/close + field bindings
  let editingShape = null; // the sClip currently bound to the modal

  function openShapeModal(clip) {
    editingShape = clip;
    [...shapeTypes.children].forEach((o, k) => o.classList.toggle('is-active', SHAPE_TYPES[k].id === clip.shape));
    shapeThickness.value = clip.thickness; shapeThicknessVal.textContent = clip.thickness;
    shapeFill.checked = !!clip.filled;
    shapeNeon.checked = !!clip.neon;
    shapeRotate.value = clip.rotation || 0; shapeRotateVal.textContent = Math.round(clip.rotation || 0) + '°';
    shapeColor.value = clip.color;
    syncShapeSwatchActive();
    shapeAnimLabel.textContent = (TEXT_ANIMS.find(x => x.id === (clip.anim || 'none')) || TEXT_ANIMS[0]).name;
    shapeModal.classList.remove('hidden');
  }
  function closeShapeModal() {
    editingShape = null;
    shapeModal.classList.add('hidden');
    renderShapeTrack();
  }
  shapeColor.addEventListener('input', () => { if (editingShape) { editingShape.color = shapeColor.value; syncShapeSwatchActive(); renderShapeLayer(); } });
  shapeThickness.addEventListener('input', () => {
    shapeThicknessVal.textContent = shapeThickness.value;
    if (editingShape) { editingShape.thickness = +shapeThickness.value; renderShapeLayer(); }
  });
  shapeFill.addEventListener('change', () => { if (editingShape) { editingShape.filled = shapeFill.checked; renderShapeLayer(); } });
  shapeNeon.addEventListener('change', () => { if (editingShape) { editingShape.neon = shapeNeon.checked; renderShapeLayer(); } });
  shapeRotate.addEventListener('input', () => {
    shapeRotateVal.textContent = shapeRotate.value + '°';
    if (editingShape) { editingShape.rotation = +shapeRotate.value; renderShapeLayer(); }
  });
  shapeDone.addEventListener('click', closeShapeModal);
  shapeClose.addEventListener('click', closeShapeModal);
  shapeModal.addEventListener('click', e => { if (e.target === shapeModal) closeShapeModal(); });

  // Add Shapes → create a new shape clip at the playhead, centered, open editor
  addShapeBtn.addEventListener('click', () => {
    const at = Math.max(0, Math.min(timelineT, totalDur() - 0.2));
    const dur = Math.min(3, Math.max(0.5, totalDur() - at));
    const clip = {
      id: uid(), shape: 'rect', color: '#7c3aed', thickness: 8, filled: false, neon: false, anim: 'none',
      xN: 0.35, yN: 0.35, wN: 0.3, hN: 0.3, rotation: 0, flipX: false, flipY: false, placeAt: at, dur,
    };
    sClips.push(clip);
    shapeHint.style.display = 'none';
    renderShapeTrack();
    renderShapeLayer();
    openShapeModal(clip);
  });

  // Render the timeline track blocks for shapes
  function renderShapeTrack() {
    [...shapeTrack.querySelectorAll('.mov-clip')].forEach(n => n.remove());
    sClips.forEach(c => {
      const el = document.createElement('div');
      el.className = 'mov-clip mov-clip--shape';
      el.style.left  = timeToX(c.placeAt) + 'px';
      el.style.width = Math.max(20, timeToX(c.dur)) + 'px';
      const label = (SHAPE_TYPES.find(s => s.id === c.shape) || SHAPE_TYPES[0]).name;
      el.innerHTML =
        `<div class="mov-handle mov-handle--l"></div>` +
        `<span class="mov-clip-name">◆ ${escHtml(label)}</span>` +
        `<button class="mov-clip-del" title="Remove shape">✕</button>` +
        `<div class="mov-handle mov-handle--r"></div>`;
      shapeTrack.appendChild(el);
      wireShapeClip(el, c);
    });
  }

  function wireShapeClip(el, c) {
    const lH = el.querySelector('.mov-handle--l');
    const rH = el.querySelector('.mov-handle--r');
    const del = el.querySelector('.mov-clip-del');
    del.addEventListener('click', e => {
      e.stopPropagation();
      sClips.splice(sClips.indexOf(c), 1);
      if (sClips.length === 0) shapeHint.style.display = '';
      renderShapeTrack(); renderShapeLayer();
    });
    el.addEventListener('mousedown', e => {
      if (e.target === lH || e.target === rH || e.target === del) return;
      e.preventDefault();
      const startX = e.clientX, sPlace = c.placeAt; let drag = false;
      function mv(ev) {
        if (!drag && Math.abs(ev.clientX - startX) < 4) return;
        if (!drag) { drag = true; el.classList.add('is-dragging'); }
        const dt = xToTime(ev.clientX - startX);
        c.placeAt = Math.max(0, Math.min(totalDur() - 0.05, sPlace + dt));
        el.style.left = timeToX(c.placeAt) + 'px';
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); el.classList.remove('is-dragging'); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
    lH.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, sPlace = c.placeAt, sDur = c.dur;
      function mv(ev) {
        const dt = xToTime(ev.clientX - startX);
        let nPlace = Math.max(0, sPlace + dt), delta = nPlace - sPlace, nDur = sDur - delta;
        if (nDur < 0.2) { nDur = 0.2; nPlace = sPlace + (sDur - 0.2); }
        c.placeAt = nPlace; c.dur = nDur;
        el.style.left = timeToX(c.placeAt) + 'px'; el.style.width = Math.max(20, timeToX(c.dur)) + 'px';
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
    rH.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, sDur = c.dur;
      function mv(ev) {
        const dt = xToTime(ev.clientX - startX);
        c.dur = Math.max(0.2, Math.min(sDur + dt, totalDur() - c.placeAt));
        el.style.width = Math.max(20, timeToX(c.dur)) + 'px';
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
  }

  // Build the inner SVG markup for a shape at its current color/thickness/fill.
  function shapeSvgInner(c) {
    const strokeW = c.thickness;
    const stroke = c.color;
    const fill = c.filled ? c.color : 'none';
    switch (c.shape) {
      case 'circle':
        return `<circle cx="50" cy="50" r="${50 - strokeW / 2}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeW}" vector-effect="non-scaling-stroke"/>`;
      case 'arrow':
        return `<line x1="8" y1="50" x2="80" y2="50" stroke="${stroke}" stroke-width="${strokeW}" stroke-linecap="round" vector-effect="non-scaling-stroke"/>` +
               `<polygon points="70,${50-strokeW*1.8} 96,50 70,${50+strokeW*1.8}" fill="${stroke}"/>`;
      case 'rect':
      default:
        return `<rect x="${strokeW/2}" y="${strokeW/2}" width="${100 - strokeW}" height="${100 - strokeW}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeW}" vector-effect="non-scaling-stroke"/>`;
    }
  }

  // Render the draggable + resizable shape boxes on the video preview for the current playhead
  function renderShapeLayer() {
    shapeLayer.innerHTML = '';
    sClips.forEach(c => {
      const visible = timelineT >= c.placeAt && timelineT < c.placeAt + c.dur;
      if (!visible) return;
      const box = document.createElement('div');
      box.className = 'mov-shape-box' + (editingShape === c ? ' is-active' : '');
      box.style.left = (c.xN * 100) + '%';
      box.style.top  = (c.yN * 100) + '%';
      box.style.width  = (c.wN * 100) + '%';
      box.style.height = (c.hN * 100) + '%';

      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 100 100');
      svg.setAttribute('preserveAspectRatio', 'none');
      if (c.neon) {
        const glowId = 'shapeglow_' + c.id;
        svg.innerHTML =
          `<defs><filter id="${glowId}" x="-60%" y="-60%" width="220%" height="220%">` +
          `<feGaussianBlur stdDeviation="4" result="b"/>` +
          `<feMerge><feMergeNode in="b"/><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>` +
          `</filter></defs>` +
          `<g filter="url(#${glowId})">${shapeSvgInner(c)}</g>`;
        box.style.filter = `drop-shadow(0 0 6px ${c.color}) drop-shadow(0 0 14px ${c.color})`;
      } else {
        svg.innerHTML = shapeSvgInner(c);
      }
      box.appendChild(svg);
      c._box = box;
      applyShapeAnim(c, box);

      const pencil = document.createElement('button');
      pencil.className = 'mov-shape-pencil';
      pencil.title = 'Edit shape';
      pencil.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>`;
      pencil.addEventListener('mousedown', e => e.stopPropagation());
      pencil.addEventListener('click', e => { e.stopPropagation(); openShapeModal(c); });
      box.appendChild(pencil);

      // drag to reposition on the frame (moves the whole box, keeps its size)
      box.addEventListener('mousedown', e => {
        if (e.target === pencil || pencil.contains(e.target) || e.target.classList.contains('mov-shape-rhandle')) return;
        e.preventDefault();
        const rect = shapeLayer.getBoundingClientRect();
        const startX = e.clientX, startY = e.clientY, sx = c.xN, sy = c.yN;
        function mv(ev) {
          c.xN = Math.max(0, Math.min(1 - c.wN, sx + (ev.clientX - startX) / rect.width));
          c.yN = Math.max(0, Math.min(1 - c.hN, sy + (ev.clientY - startY) / rect.height));
          box.style.left = (c.xN * 100) + '%';
          box.style.top  = (c.yN * 100) + '%';
        }
        function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
        document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
      });

      // corner handles → stretch/resize (art-app style), anchored at the opposite
      // corner. Dragging a handle past the anchor on an axis doesn't just clamp
      // to a sliver — it flips that axis (mirrors the shape, e.g. an arrow
      // points the other way) and keeps growing past the anchor point.
      const corners = [
        { cls: 'nw', ax: 1, ay: 1 }, // anchor = opposite corner (fraction kept fixed)
        { cls: 'ne', ax: 0, ay: 1 },
        { cls: 'sw', ax: 1, ay: 0 },
        { cls: 'se', ax: 0, ay: 0 },
      ];
      corners.forEach(({ cls, ax, ay }) => {
        const h = document.createElement('div');
        h.className = `mov-shape-rhandle mov-shape-rhandle--${cls}`;
        h.addEventListener('mousedown', e => {
          e.preventDefault(); e.stopPropagation();
          const rect = shapeLayer.getBoundingClientRect();
          // fixed anchor point (opposite corner), in normalized frame coords
          const anchorX = c.xN + ax * c.wN;
          const anchorY = c.yN + ay * c.hN;
          // this handle's "natural" (un-flipped) side of the anchor on each axis
          const naturalXSide = ax === 0 ? 1 : -1; // dragging a right-side handle grows rightward, etc.
          const naturalYSide = ay === 0 ? 1 : -1;
          const startFlipX = !!c.flipX, startFlipY = !!c.flipY;
          function mv(ev) {
            const curX = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
            const curY = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
            // which side of the anchor the cursor is actually on right now
            const curXSide = curX >= anchorX ? 1 : -1;
            const curYSide = curY >= anchorY ? 1 : -1;
            // crossed past the anchor on this axis → mirror it (toggled from
            // whatever the flip state was when this drag started)
            c.flipX = (curXSide !== naturalXSide) ? !startFlipX : startFlipX;
            c.flipY = (curYSide !== naturalYSide) ? !startFlipY : startFlipY;

            const newX = Math.min(anchorX, curX), newW = Math.max(0.02, Math.abs(curX - anchorX));
            const newY = Math.min(anchorY, curY), newH = Math.max(0.02, Math.abs(curY - anchorY));
            c.xN = Math.max(0, newX); c.yN = Math.max(0, newY);
            c.wN = Math.min(newW, 1 - c.xN); c.hN = Math.min(newH, 1 - c.yN);
            box.style.left = (c.xN * 100) + '%'; box.style.top = (c.yN * 100) + '%';
            box.style.width = (c.wN * 100) + '%'; box.style.height = (c.hN * 100) + '%';
            applyShapeAnim(c, box); // re-apply so the new flip shows immediately
          }
          function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
          document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
        });
        box.appendChild(h);
      });

      shapeLayer.appendChild(box);
    });
  }

  // Compute + apply the intro/outro animation transform & opacity for a shape box.
  // Same motion set as text (TEXT_ANIMS/ANIM_DUR); scale/clip animate from the
  // box's own center rather than a page-centered point since shapes are sized boxes.
  function applyShapeAnim(c, box) {
    // Static part: the user's rotate slider + any flip from dragging a resize
    // handle past its opposite edge. Composed with the (per-frame) animation
    // transform below rather than overwritten by it.
    const rot = c.rotation || 0;
    const flipX = c.flipX ? -1 : 1, flipY = c.flipY ? -1 : 1;
    const staticXform = `rotate(${rot}deg) scale(${flipX}, ${flipY})`;

    const anim = c.anim || 'none';
    if (anim === 'none') {
      box.style.opacity = '1';
      box.style.transformOrigin = '50% 50%';
      box.style.transform = staticXform;
      box.style.clipPath = 'none';
      return;
    }
    const t = timelineT - c.placeAt;
    const d = Math.min(ANIM_DUR, c.dur / 2);
    const tIn  = Math.max(0, Math.min(1, t / d));
    const tOut = Math.max(0, Math.min(1, (c.dur - t) / d));
    const ease = x => 1 - Math.pow(1 - x, 3);
    let opacity = 1, tx = 0, ty = 0, scale = 1, clip = 'none';
    const pIn = ease(tIn), pOut = ease(tOut);

    switch (anim) {
      case 'fadein':     opacity = pIn; break;
      case 'fadeout':    opacity = pOut; break;
      case 'fadeinout':  opacity = Math.min(pIn, pOut); break;
      case 'slideup':    opacity = pIn; ty = (1 - pIn) * 40; break;
      case 'slidedown':  opacity = pIn; ty = -(1 - pIn) * 40; break;
      case 'slideleft':  opacity = pIn; tx = (1 - pIn) * 60; break;
      case 'slideright': opacity = pIn; tx = -(1 - pIn) * 60; break;
      case 'pop':        opacity = pIn; scale = 0.4 + pIn * 0.6; break;
      case 'radial':     opacity = 1; clip = `circle(${(pIn * 75).toFixed(1)}% at 50% 50%)`; break;
    }
    box.style.transformOrigin = '50% 50%';
    box.style.opacity = opacity.toFixed(3);
    // translate/scale from the animation, then rotate+flip — order matters:
    // this keeps the slide/pop motion axis-aligned to the stage, with rotation
    // applied to the shape's own look on top.
    box.style.transform = `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${scale.toFixed(3)}) ${staticXform}`;
    box.style.clipPath = clip;
  }

  // Per-frame: update animations on the currently-rendered shape boxes.
  function animateShapeBoxes() {
    sClips.forEach(c => {
      if (c._box && c._box.isConnected) applyShapeAnim(c, c._box);
    });
  }

  // ── Transition modal ──
  function buildTransGrid() {
    transGrid.innerHTML = '';
    TRANSITIONS.forEach(t => {
      const opt = document.createElement('div');
      opt.className = 'mov-trans-opt';
      opt.innerHTML = `<div class="mov-trans-opt-ico"></div><span class="mov-trans-opt-name">${t.name}</span>`;
      opt.addEventListener('click', () => {
        if (transTargetIdx < 0) return;
        transitions[transTargetIdx] = { type: t.id, dur: TRANS_DUR };
        renderVideoTrack(); durEl.textContent = fmt(totalDur());
        resyncPreviewToTimeline();
        transModal.classList.add('hidden');
      });
      transGrid.appendChild(opt);
    });
  }
  buildTransGrid();
  function openTransModal(i) {
    transTargetIdx = i;
    const cur = transitions[i] ? transitions[i].type : 'none';
    [...transGrid.children].forEach((opt, k) =>
      opt.classList.toggle('is-active', TRANSITIONS[k].id === cur));
    transModal.classList.remove('hidden');
  }
  transClose.addEventListener('click', () => transModal.classList.add('hidden'));
  transModal.addEventListener('click', e => { if (e.target === transModal) transModal.classList.add('hidden'); });

  // ── Preview playback (timeline-driven, two stacked <video> elements) ──
  // Single source of truth = timelineT. Each frame we decide which segment
  // we're in (a clip, or a transition between clip i and i+1) and drive the
  // two video elements + their opacity accordingly. No fragile state machine.
  let playing = false;
  let timelineT = 0;        // current position on the combined timeline (s)
  let startWallT = 0;       // performance.now() when play started
  let startTimelineT = 0;   // timelineT when play started
  let curIdx = 0;           // clip index currently primary-loaded (videoA)

  // Segment lookup: returns {kind:'clip', i, local} or {kind:'trans', i, p}.
  // Each clip i has a solo region then (if a transition follows) an overlap region.
  // `local` is TIMELINE seconds into the clip (already speed-scaled).
  function segmentAt(t) {
    for (let i = 0; i < vClips.length; i++) {
      const cs = clipStart(i);
      const td = transDur(i);
      const ed = effDur(vClips[i]);
      const soloEnd = cs + ed - td;   // where this clip stops being solo
      if (t < soloEnd || (td === 0 && i === vClips.length - 1)) {
        return { kind: 'clip', i, local: Math.max(0, Math.min(ed, t - cs)) };
      }
      if (td > 0) {
        const te = soloEnd + td;
        if (t < te) return { kind: 'trans', i, p: Math.max(0, Math.min(1, (t - soloEnd) / td)) };
      } else if (i === vClips.length - 1) {
        return { kind: 'clip', i, local: ed };
      }
    }
    const last = vClips.length - 1;
    return { kind: 'clip', i: last, local: effDur(vClips[last]) };
  }

  // Each video layer has a paired <img> layer for picture clips.
  function pairImg(vidEl) { return vidEl === videoA ? imgA : imgB; }
  function isImageClip(c) { return !!(c && c.isImage); }

  // Load a clip into an element only when the *clip identity* changes
  // (comparing el.src strings is unreliable and caused reload-every-frame).
  // For image clips the paired <img> gets the source instead of the <video>.
  function ensureSrc(el, i) {
    if (el._clipObj === vClips[i]) return;
    el._clipObj = vClips[i];
    const c = vClips[i];
    if (isImageClip(c)) {
      const im = pairImg(el);
      if (im._imgSrcFor !== c) { im.src = fileUrl(c.path); im._imgSrcFor = c; }
      try { el.pause(); } catch (_) {}
    } else {
      el.src = fileUrl(c.path);
      el.load();
    }
  }
  // local = timeline seconds into the clip; convert to source seconds via speed
  function setElTime(el, i, local) {
    const c0 = vClips[i];
    if (isImageClip(c0)) return;              // images have no timeline/audio to seek
    if (el.readyState < 1) return;            // metadata not ready yet
    const c = vClips[i];
    const sp = c.speed || 1;
    const srcLocal = local * sp;              // timeline → source position
    const want = c.trimStart + srcLocal;
    if (Math.abs(el.currentTime - want) > 0.28 * sp) { try { el.currentTime = want; } catch (_) {} }
    try { el.playbackRate = sp; } catch (_) {}
    // live-preview mute: silence the muted region + honor fades near clip edges
    let vol = 1;
    if (c.mute && srcLocal >= (c.trimStart + c.mute.start*sp - c.trimStart) ) { /* handled below */ }
    // mute region is stored in TIMELINE seconds within the clip
    if (c.mute && local >= c.mute.start && local <= c.mute.end) vol = 0;
    const ed = effDur(c);
    if (c.fadeIn && local < 1) vol *= Math.max(0, local / 1);
    if (c.fadeOut && local > ed - 1) vol *= Math.max(0, (ed - local) / 1);
    try { el.volume = Math.max(0, Math.min(1, vol)); } catch (_) {}
  }

  // primary/secondary ping-pong: `primary` shows the current clip; during a
  // transition `secondary` carries the incoming clip and they swap afterwards,
  // so there's never a reload-flash when a clip becomes solo again.
  let primary = videoA, secondary = videoB;
  function swapEls() { const t = primary; primary = secondary; secondary = t; }

  // Position the two video elements for the current timelineT.
  function renderPreviewFrame() {
    if (!vClips.length) return;
    const seg = segmentAt(timelineT);

    if (seg.kind === 'clip') {
      // The element that already holds this clip becomes primary (no reload).
      if (secondary._clipObj === vClips[seg.i] && primary._clipObj !== vClips[seg.i]) swapEls();
      ensureSrc(primary, seg.i); curIdx = seg.i;
      setElTime(primary, seg.i, seg.local);
      primary.style.opacity = '1'; primary.style.zIndex = '2'; primary.style.display = 'block';
      primary.style.transform = 'none'; primary.style.clipPath = 'none';
      primary.muted = !keepAudioEl.checked;
      secondary.style.opacity = '0'; secondary.style.zIndex = '1';
      secondary.style.transform = 'none'; secondary.style.clipPath = 'none';
      secondary.muted = true;
      transOverlay.style.display = 'none';
      // pre-load + pre-seek the next clip into secondary if a transition follows
      const td = transDur(seg.i);
      if (td > 0 && vClips[seg.i + 1]) {
        ensureSrc(secondary, seg.i + 1);
        setElTime(secondary, seg.i + 1, 0);
        const distToTrans = (clipStart(seg.i) + effDur(vClips[seg.i]) - td) - timelineT;
        if (playing && distToTrans < 0.4 && secondary.paused && !isImageClip(vClips[seg.i + 1])) { secondary.play().then(()=>secondary.pause()).catch(()=>{}); }
      }
      if (playing) { if (!isImageClip(vClips[seg.i]) && primary.paused) primary.play().catch(()=>{}); secondary.pause(); }
      syncImgLayers();
    } else {
      // transition between clip i (outgoing=primary) and i+1 (incoming=secondary)
      const i = seg.i, p = seg.p, td = transDur(i);
      // make sure primary holds clip i and secondary holds clip i+1
      if (primary._clipObj !== vClips[i] && secondary._clipObj === vClips[i]) swapEls();
      ensureSrc(primary, i); curIdx = i;
      ensureSrc(secondary, i + 1);
      setElTime(primary, i, effDur(vClips[i]) - td * (1 - p)); // tail of outgoing
      setElTime(secondary, i + 1, td * p);                     // head of incoming
      const tr = transitions[i] || { type: 'fade', dur: TRANS_DUR };
      applyTransitionVisual(tr.type, p, primary, secondary);
      if (playing) {
        if (!isImageClip(vClips[i])     && primary.paused)   primary.play().catch(()=>{});
        if (!isImageClip(vClips[i + 1]) && secondary.paused) secondary.play().catch(()=>{});
      }
      syncImgLayers();
    }
  }

  // When the Rotate Ratio button is on Vertical, the WHOLE picture is turned on
  // its side (90°) and shown in full (fit-inside, no crop) — matching the ffmpeg
  // export. To do that in the preview we size the media element to the stage's
  // SWAPPED dimensions (so a landscape shot stays landscape-proportioned),
  // object-fit:contain it, then rotate 90° — the result fills the tall box with
  // the original's left/right at the top/bottom.
  function isVert() { return (typeof window._movVertical === 'function' && window._movVertical()); }
  function applyVerticalRotation() {
    const vert = isVert();
    [videoA, videoB, imgA, imgB].forEach(el => {
      if (!el) return;
      if (!vert) { el.style.width = ''; el.style.height = ''; el.style.left = ''; el.style.top = ''; el.style.objectFit = ''; return; }
      if (el.style.display === 'none') return;
      const st = fxFrame.getBoundingClientRect();
      // element takes the stage's swapped size, centered, then rotates 90°
      el.style.width = st.height + 'px';
      el.style.height = st.width + 'px';
      el.style.left = ((st.width - st.height) / 2) + 'px';
      el.style.top = ((st.height - st.width) / 2) + 'px';
      el.style.objectFit = 'contain';
      const base = (el.style.transform && el.style.transform !== 'none') ? el.style.transform : '';
      el.style.transform = (base + ' rotate(90deg)').trim();
    });
  }

  // Mirror each video layer's inline visual style onto its paired <img>, then
  // show whichever child matches the clip type. This lets image clips flow
  // through ALL the existing transition/opacity/transform logic unchanged.
  function syncImgLayers() {
    [[videoA, imgA], [videoB, imgB]].forEach(([vid, im]) => {
      const c = vid._clipObj;
      if (isImageClip(c)) {
        // copy the visual props the preview/transition code set on the video
        im.style.opacity   = vid.style.opacity || '1';
        im.style.zIndex    = vid.style.zIndex || '';
        im.style.transform = vid.style.transform || 'none';
        im.style.clipPath  = vid.style.clipPath || 'none';
        im.style.filter    = vid.style.filter || 'none';
        im.style.webkitMaskImage = vid.style.webkitMaskImage || '';
        im.style.display = (vid.style.display === 'none') ? 'none' : 'block';
        vid.style.display = 'none';           // hide the (empty) video layer
      } else {
        im.style.display = 'none';            // this layer is a video → hide its img
      }
    });
    applyVerticalRotation();
  }

  // Visual transition styling: outEl = outgoing (under), inEl = incoming (over).
  function applyTransitionVisual(type, p, outEl, inEl) {
    // reset both
    outEl.style.display = 'block'; inEl.style.display = 'block';
    outEl.style.zIndex = '2';      inEl.style.zIndex = '3';
    outEl.style.transform = 'none'; inEl.style.transform = 'none';
    outEl.style.clipPath = 'none';  inEl.style.clipPath = 'none';
    outEl.style.opacity = '1';      inEl.style.opacity = '1';
    outEl.style.filter = 'none';    inEl.style.filter = 'none';
    outEl.style.webkitMaskImage = ''; inEl.style.webkitMaskImage = '';
    outEl.muted = !keepAudioEl.checked; inEl.muted = !keepAudioEl.checked;
    transOverlay.style.display = 'none';

    switch (type) {
      case 'fade':
        inEl.style.opacity = String(p);
        break;

      case 'circleopen': {
        // incoming revealed through an expanding circle from the center
        const r = (p * 75).toFixed(1);          // 0% → ~75% radius covers frame
        inEl.style.clipPath = `circle(${r}% at 50% 50%)`;
        inEl.style.opacity = '1';
        break;
      }

      case 'pixelize': {
        // blur out the outgoing, blur in the incoming → pixelated-ish mush
        const blurOut = (p * 14).toFixed(1);
        const blurIn  = ((1 - p) * 14).toFixed(1);
        outEl.style.filter = `blur(${blurOut}px) contrast(1.1)`;
        inEl.style.filter  = `blur(${blurIn}px) contrast(1.1)`;
        inEl.style.opacity = String(p);
        break;
      }

      case 'dissolve': {
        // grainy crossfade: incoming fades in while both jitter slightly in brightness
        const flick = 0.85 + 0.15 * Math.sin(p * Math.PI * 18); // shimmer
        inEl.style.opacity = String(Math.min(1, p * flick + p * 0.15));
        outEl.style.filter = `brightness(${(1 - p * 0.3).toFixed(2)})`;
        break;
      }

      case 'smoothleft': {
        // feathered directional wipe (soft edge) using a gradient mask
        const edge = p * 100;
        inEl.style.webkitMaskImage =
          `linear-gradient(90deg, #000 ${edge.toFixed(0)}%, transparent ${(edge + 18).toFixed(0)}%)`;
        inEl.style.opacity = '1';
        break;
      }

      case 'radial': {
        // angular sweep reveal of the incoming clip (conic mask).
        // Overshoot past 360° near the end so the final wedge fully closes
        // (avoids the thin seam from conic-gradient rounding at exactly 360°).
        if (p >= 0.985) {
          inEl.style.webkitMaskImage = 'none';   // fully revealed, no mask seam
        } else {
          const deg = (p * 372).toFixed(2);       // slight overshoot
          inEl.style.webkitMaskImage =
            `conic-gradient(from 0deg at 50% 50%, #000 0deg ${deg}deg, transparent ${deg}deg 360deg)`;
        }
        inEl.style.opacity = '1';
        break;
      }
      case 'fadeblack':
        transOverlay.style.display = 'block';
        transOverlay.style.background = '#000';
        transOverlay.style.opacity = String(p < 0.5 ? p * 2 : (1 - p) * 2);
        inEl.style.opacity = p < 0.5 ? '0' : '1';
        break;
      case 'fadewhite':
        transOverlay.style.display = 'block';
        transOverlay.style.background = '#fff';
        transOverlay.style.opacity = String(p < 0.5 ? p * 2 : (1 - p) * 2);
        inEl.style.opacity = p < 0.5 ? '0' : '1';
        break;
      case 'slideleft':  inEl.style.transform = `translateX(${(1 - p) * 100}%)`;  break;
      case 'slideright': inEl.style.transform = `translateX(${-(1 - p) * 100}%)`; break;
      case 'slideup':    inEl.style.transform = `translateY(${(1 - p) * 100}%)`;  break;
      case 'slidedown':  inEl.style.transform = `translateY(${-(1 - p) * 100}%)`; break;
      case 'wipeleft':   inEl.style.clipPath = `inset(0 0 0 ${(1 - p) * 100}%)`;  break;
      case 'wiperight':  inEl.style.clipPath = `inset(0 ${(1 - p) * 100}% 0 0)`;  break;
      default:           inEl.style.opacity = String(p);
    }
  }

  function resyncPreviewToTimeline() {
    if (!vClips.length) return;
    seekTo(timelineT);
  }

  playBtn.addEventListener('click', () => {
    if (!vClips.length) return;
    if (playing) pausePreview(); else startPreview();
  });

  function startPreview() {
    if (timelineT >= totalDur() - 0.05) timelineT = 0; // restart if at end
    playing = true;
    editor.classList.add('playing');
    startWallT = performance.now();
    startTimelineT = timelineT;
    renderPreviewFrame();
  }
  function pausePreview() {
    playing = false;
    editor.classList.remove('playing');
    try { videoA.pause(); videoB.pause(); } catch (_) {}
    aClips.forEach(c => { try { c.el.pause(); } catch (_) {} });
  }

  // music sync against combined timeline
  function syncMusic() {
    aClips.forEach(c => {
      const inClip = timelineT >= c.placeAt && timelineT < c.placeAt + c.clipDur;
      if (inClip && playing) {
        const target = c.trimStart + (timelineT - c.placeAt);
        if (Math.abs(c.el.currentTime - target) > 0.3) c.el.currentTime = target;
        if (c.el.paused) c.el.play().catch(() => {});
      } else if (!c.el.paused) { c.el.pause(); }
    });
  }

  let scrubbing = false;

  // Position the playhead within the (scrolling) track content and keep it in view.
  function updatePlayhead() {
    if (!vClips.length) return;
    const x = timeToX(timelineT);
    playhead.style.left = x + 'px';
  }
  // Auto-scroll so the playhead stays visible during playback.
  function keepPlayheadInView() {
    const x = timeToX(timelineT);
    const left = scrollWrap.scrollLeft, right = left + viewportW();
    if (x < left + 20) scrollWrap.scrollLeft = Math.max(0, x - 20);
    else if (x > right - 40) scrollWrap.scrollLeft = x - viewportW() + 60;
  }

  function loop() {
    if (vClips.length && playing && !scrubbing) {
      // advance timeline by real elapsed wall-clock time (robust to element stalls)
      timelineT = startTimelineT + (performance.now() - startWallT) / 1000;
      if (timelineT >= totalDur()) {
        timelineT = totalDur();
        pausePreview();
      }
      renderPreviewFrame();
      syncMusic();
    }
    if (vClips.length) {
      curEl.textContent = fmt(timelineT);
      updatePlayhead();
      if (playing && !scrubbing) keepPlayheadInView();
      applyEffects();   // live effect rendering at the current playhead
      syncTextLayer();  // show/hide/update text boxes for this moment
      animateTextBoxes(); // intro/outro text animations
      syncShapeLayer();  // show/hide/update shape boxes for this moment
      animateShapeBoxes(); // intro/outro shape animations
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  // Only rebuild the text layer when the set of visible boxes changes,
  // so we don't clobber a box the user is mid-drag.
  let _lastTextKey = '';
  function syncTextLayer() {
    const key = tClips.filter(c => timelineT >= c.placeAt && timelineT < c.placeAt + c.dur)
                       .map(c => c.id).join(',') + '|' + (editingText ? editingText.id : '');
    if (key !== _lastTextKey) { _lastTextKey = key; renderTextLayer(); }
  }

  // Same diffing trick as syncTextLayer, for shapes — avoids clobbering a
  // box mid-drag/mid-resize on every animation frame.
  let _lastShapeKey = '';
  function syncShapeLayer() {
    const key = sClips.filter(c => timelineT >= c.placeAt && timelineT < c.placeAt + c.dur)
                       .map(c => c.id).join(',') + '|' + (editingShape ? editingShape.id : '');
    if (key !== _lastShapeKey) { _lastShapeKey = key; renderShapeLayer(); }
  }

  // Seek the preview to an absolute timeline position
  function seekTo(t) {
    if (!vClips.length) return;
    timelineT = Math.max(0, Math.min(totalDur(), t));
    startWallT = performance.now();
    startTimelineT = timelineT;
    renderPreviewFrame();
    applyEffects();
  }

  // scrub by clicking anywhere on the video track
  videoTrack.addEventListener('mousedown', e => {
    if (e.target.closest('.mov-clip') || e.target.closest('.mov-trans-seg') || e.target.closest('.mov-trans-add')) return;
    if (!vClips.length) return;
    const rect = videoTrack.getBoundingClientRect();
    scrubbing = true;
    const doSeek = ev => {
      const t = Math.max(0, Math.min(totalDur(), xToTime(ev.clientX - rect.left)));
      timelineT = t;
      updatePlayhead();   // live-update playhead while dragging on the track
      curEl.textContent = fmt(t);
    };
    doSeek(e);
    const mv = ev => doSeek(ev);
    const up = ev => {
      document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up);
      scrubbing = false;
      seekTo(timelineT);
    };
    document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
  });

  // Drag the white playhead line directly
  playhead.addEventListener('mousedown', e => {
    if (!vClips.length) return;
    e.preventDefault(); e.stopPropagation();
    const rect = videoTrack.getBoundingClientRect();
    scrubbing = true;
    const wasPlaying = playing;
    if (wasPlaying) { try { videoA.pause(); videoB.pause(); } catch(_){} aClips.forEach(c=>{try{c.el.pause();}catch(_){}}); }
    const doSeek = ev => {
      const t = Math.max(0, Math.min(totalDur(), xToTime(ev.clientX - rect.left)));
      timelineT = t;
      updatePlayhead();
      curEl.textContent = fmt(t);
    };
    const mv = ev => doSeek(ev);
    const up = ev => {
      document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up);
      scrubbing = false;
      playing = wasPlaying;
      seekTo(timelineT);
    };
    document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
  });

  // ── Options ──
  function applyMusicVolume() {
    musicVolVal.textContent = musicVolEl.value + '%';
    const v = Math.min(1, (+musicVolEl.value) / 100);
    aClips.forEach(c => { c.el.volume = v; });
  }
  musicVolEl.addEventListener('input', applyMusicVolume);
  keepAudioEl.addEventListener('change', () => { renderPreviewFrame(); });
  window.addEventListener('resize', () => { renderVideoTrack(); renderMusicTrack(); renderFxTrack(); renderTextTrack(); renderTextLayer(); updatePlayhead(); });

  // ── Frame & Fill: colored/gradient/neon panel behind the video ──────────
  // The frame is a 16:9 panel that becomes part of the exported video. The
  // video sits ON the panel; a Fill slider grows the video's box from "Fit"
  // (panel shows all around) to "Fill" (video covers the whole panel).
  const frameBg    = document.getElementById('movFrameBg');
  const fillEl     = document.getElementById('movFill');
  const fillVal    = document.getElementById('movFillVal');
  const frameReset = document.getElementById('movFrameReset');
  const bgModesWrap= document.getElementById('movBgModes');
  const bgColor1   = document.getElementById('movBgColor1');
  const bgColor2   = document.getElementById('movBgColor2');
  const bgColor2Wrap = document.getElementById('movBgColor2Wrap');
  const bgAngle    = document.getElementById('movBgAngle');
  const bgAngleWrap= document.getElementById('movBgAngleWrap');
  const bgSwatches = document.getElementById('movBgSwatches');

  // Frame state (all normalized). panX/panY are pan offsets in stage fractions.
  const frame = { fill: 0, panX: 0, panY: 0, bgMode: 'solid', c1: '#7c3aed', c2: '#06b6d4', angle: 135 };

  // Project aspect ratio — flips between landscape 16:9 and vertical 9:16.
  let vertical = false;
  let STAGE_AR = 16 / 9;   // width / height of the whole project frame
  const ratioBtn   = document.getElementById('movRatioBtn');
  const ratioLabel = document.getElementById('movRatioLabel');
  const movStage   = document.querySelector('.mov-stage');
  window._movVertical = () => vertical;   // read by the preview's rotation step
  const framePanel = document.getElementById('movFramePanel');
  function applyRatio() {
    STAGE_AR = vertical ? (9 / 16) : (16 / 9);
    if (movStage) movStage.classList.toggle('mov-vertical', vertical);
    if (ratioBtn) ratioBtn.classList.toggle('vertical', vertical);
    if (ratioLabel) ratioLabel.textContent = vertical ? 'Vertical' : 'Landscape';
    // Frame & Fill only applies in landscape — hide it in vertical so it can't
    // crop/overlap the rotated video.
    if (framePanel) framePanel.classList.toggle('hidden', vertical);
    applyFrame();              // recompute the video box for the new ratio
    renderPreviewFrame();      // re-draw so the 90° picture rotation applies now
  }
  if (ratioBtn) ratioBtn.addEventListener('click', () => { vertical = !vertical; applyRatio(); });

  // ── Fullscreen preview toggle ──
  const fullscreenBtn = document.getElementById('movFullscreenBtn');
  let stageFullscreen = false;
  function setStageFullscreen(on) {
    stageFullscreen = on;
    if (movStage) movStage.classList.toggle('mov-fullscreen', on);
    document.body.classList.toggle('mov-fullscreen-active', on);
    if (fullscreenBtn) {
      fullscreenBtn.classList.toggle('active', on);
      fullscreenBtn.title = on ? 'Exit fullscreen' : 'Fullscreen preview';
    }
    // stage size changed — recompute the fit box / pan bounds against the new rect
    applyFrame();
  }
  if (fullscreenBtn) {
    fullscreenBtn.addEventListener('click', () => setStageFullscreen(!stageFullscreen));
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && stageFullscreen) setStageFullscreen(false);
  });

  // ── Preview size slider (shrink/grow the stage; disabled while fullscreen) ──
  const sizeSlider = document.getElementById('movSizeSlider');
  if (sizeSlider) {
    sizeSlider.addEventListener('input', () => {
      const scale = Number(sizeSlider.value) / 100;
      if (movStage) movStage.style.setProperty('--stage-scale', scale);
      applyFrame();
    });
  }

  // CSS background string for the current frame settings (used in preview AND
  // rebuilt identically for export via the offscreen canvas below).
  function frameBgCss() {
    if (frame.bgMode === 'gradient') return `linear-gradient(${frame.angle}deg, ${frame.c1}, ${frame.c2})`;
    if (frame.bgMode === 'neon')     return `radial-gradient(circle at 50% 50%, ${frame.c1} 0%, ${shade(frame.c1,-55)} 70%, ${shade(frame.c1,-80)} 100%)`;
    return frame.c1;
  }
  // lighten (+) / darken (-) a hex color by pct.
  function shade(hex, pct) {
    const n = parseInt(hex.slice(1), 16);
    let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    const t = pct < 0 ? 0 : 255, p = Math.abs(pct) / 100;
    r = Math.round((t - r) * p + r); g = Math.round((t - g) * p + g); b = Math.round((t - b) * p + b);
    return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
  }

  // Native aspect ratio of the currently-loaded video (falls back to 16:9).
  function videoAR() {
    const el = (typeof primary !== 'undefined' && primary && primary.videoWidth) ? primary
             : (videoA.videoWidth ? videoA : null);
    if (el && el.videoWidth && el.videoHeight) return el.videoWidth / el.videoHeight;
    return STAGE_AR;
  }

  // Compute the video BOX (fraction of stage) for the current fill amount and
  // push it to the fx-frame via CSS vars. Also apply the panel background.
  function applyFrame() {
    // Vertical mode: no frame panel at all — the (rotated) video just fills the
    // whole tall box. Skip all the fill/pan/bg math so nothing crops or overlaps.
    if (vertical) {
      fxFrame.style.setProperty('--fx-w', '100%');
      fxFrame.style.setProperty('--fx-h', '100%');
      fxFrame.style.setProperty('--fx-left', '0%');
      fxFrame.style.setProperty('--fx-top', '0%');
      frameBg.style.background = 'transparent';
      fxFrame.style.cursor = 'default';
      return;
    }
    const va = videoAR();
    // fitted box (fill = 0)
    let fitW, fitH;
    if (va >= STAGE_AR) { fitW = 1;              fitH = STAGE_AR / va; }
    else                { fitW = va / STAGE_AR;  fitH = 1;             }
    const f = frame.fill / 100;
    const boxW = fitW + (1 - fitW) * f;
    const boxH = fitH + (1 - fitH) * f;
    // centered, plus pan. Clamp pan so the box stays within the stage.
    const maxPanX = Math.max(0, (1 - boxW) / 2);
    const maxPanY = Math.max(0, (1 - boxH) / 2);
    const px = Math.max(-maxPanX, Math.min(maxPanX, frame.panX));
    const py = Math.max(-maxPanY, Math.min(maxPanY, frame.panY));
    frame.panX = px; frame.panY = py;
    const left = (1 - boxW) / 2 + px;
    const top  = (1 - boxH) / 2 + py;
    fxFrame.style.setProperty('--fx-w',    (boxW * 100).toFixed(3) + '%');
    fxFrame.style.setProperty('--fx-h',    (boxH * 100).toFixed(3) + '%');
    fxFrame.style.setProperty('--fx-left', (left * 100).toFixed(3) + '%');
    fxFrame.style.setProperty('--fx-top',  (top  * 100).toFixed(3) + '%');
    frameBg.style.background = frameBgCss();
    // pan only makes sense while the video doesn't fully cover the frame
    const canPan = boxW < 0.999 || boxH < 0.999;
    fxFrame.style.cursor = canPan ? 'grab' : 'default';
  }

  fillEl.addEventListener('input', () => {
    frame.fill = +fillEl.value;
    fillVal.textContent = frame.fill === 0 ? 'Fit' : (frame.fill === 100 ? 'Fill' : frame.fill + '%');
    applyFrame();
  });
  frameReset.addEventListener('click', () => { frame.panX = 0; frame.panY = 0; applyFrame(); });

  // Background mode buttons
  bgModesWrap.addEventListener('click', e => {
    const btn = e.target.closest('.mov-bgmode'); if (!btn) return;
    frame.bgMode = btn.dataset.bgmode;
    [...bgModesWrap.children].forEach(b => b.classList.toggle('active', b === btn));
    const grad = frame.bgMode === 'gradient';
    bgColor2Wrap.classList.toggle('hidden', !grad);
    bgAngleWrap.classList.toggle('hidden', !grad);
    applyFrame();
  });
  bgColor1.addEventListener('input', () => { frame.c1 = bgColor1.value; syncSwatchActive(); applyFrame(); });
  bgColor2.addEventListener('input', () => { frame.c2 = bgColor2.value; applyFrame(); });
  bgAngle.addEventListener('input', () => { frame.angle = +bgAngle.value; applyFrame(); });

  // Quick preset swatches (solid colors + a couple of gradients)
  const SWATCHES = [
    { type: 'solid', c1: '#000000' }, { type: 'solid', c1: '#ffffff' },
    { type: 'solid', c1: '#7c3aed' }, { type: 'solid', c1: '#06b6d4' },
    { type: 'solid', c1: '#ec4899' }, { type: 'solid', c1: '#22c55e' },
    { type: 'solid', c1: '#f59e0b' }, { type: 'solid', c1: '#ef4444' },
    { type: 'gradient', c1: '#7c3aed', c2: '#06b6d4' },
    { type: 'gradient', c1: '#ec4899', c2: '#f59e0b' },
    { type: 'gradient', c1: '#22c55e', c2: '#06b6d4' },
    { type: 'neon',     c1: '#a855f7' },
    { type: 'neon',     c1: '#06b6d4' },
  ];
  function swatchCss(s) {
    if (s.type === 'gradient') return `linear-gradient(135deg, ${s.c1}, ${s.c2})`;
    if (s.type === 'neon')     return `radial-gradient(circle at 50% 50%, ${s.c1}, ${shade(s.c1,-70)})`;
    return s.c1;
  }
  function syncSwatchActive() {
    [...bgSwatches.children].forEach((el, i) => {
      const s = SWATCHES[i];
      const match = s.type === frame.bgMode && s.c1.toLowerCase() === frame.c1.toLowerCase() &&
        (s.type !== 'gradient' || (s.c2 || '').toLowerCase() === frame.c2.toLowerCase());
      el.classList.toggle('active', match);
    });
  }
  SWATCHES.forEach((s, i) => {
    const el = document.createElement('div');
    el.className = 'mov-swatch';
    el.style.background = swatchCss(s);
    el.title = s.type === 'gradient' ? 'Gradient' : s.type === 'neon' ? 'Neon glow' : s.c1;
    el.addEventListener('click', () => {
      frame.bgMode = s.type; frame.c1 = s.c1; if (s.c2) frame.c2 = s.c2;
      bgColor1.value = s.c1; if (s.c2) bgColor2.value = s.c2;
      [...bgModesWrap.children].forEach(b => b.classList.toggle('active', b.dataset.bgmode === s.type));
      const grad = s.type === 'gradient';
      bgColor2Wrap.classList.toggle('hidden', !grad);
      bgAngleWrap.classList.toggle('hidden', !grad);
      syncSwatchActive(); applyFrame();
    });
    bgSwatches.appendChild(el);
  });

  // Drag the video to reposition it within the frame (only when not fully filled)
  (function enableFramePan() {
    let dragging = false, sx = 0, sy = 0, startPanX = 0, startPanY = 0, stageRect = null;
    fxFrame.addEventListener('mousedown', e => {
      // don't hijack drags that start on a text box
      if (e.target.closest && e.target.closest('.mov-text-box')) return;
      const stage = fxFrame.parentElement;
      stageRect = stage.getBoundingClientRect();
      // only pannable if the box doesn't fully cover the stage
      if (parseFloat(fxFrame.style.getPropertyValue('--fx-w')) >= 99.9 &&
          parseFloat(fxFrame.style.getPropertyValue('--fx-h')) >= 99.9) return;
      dragging = true; sx = e.clientX; sy = e.clientY; startPanX = frame.panX; startPanY = frame.panY;
      fxFrame.style.cursor = 'grabbing'; e.preventDefault();
    });
    document.addEventListener('mousemove', e => {
      if (!dragging || !stageRect) return;
      frame.panX = startPanX + (e.clientX - sx) / stageRect.width;
      frame.panY = startPanY + (e.clientY - sy) / stageRect.height;
      applyFrame();
    });
    document.addEventListener('mouseup', () => { if (dragging) { dragging = false; fxFrame.style.cursor = 'grab'; } });
  })();

  // Re-apply once metadata is known so the fit box matches the real aspect ratio.
  videoA.addEventListener('loadedmetadata', applyFrame);
  videoB.addEventListener('loadedmetadata', applyFrame);
  applyFrame(); // initialize CSS vars + background immediately

  // Render the frame background to a PNG at export resolution and hand its path
  // to main.js — this guarantees the exported panel is pixel-identical to the
  // preview (solid / gradient / neon all look the same). Returns the geometry +
  // the bg PNG path (or null bg if the video fully fills the frame).
  async function frameExport(exportH) {
    const va = videoAR();
    let fitW, fitH;
    if (va >= STAGE_AR) { fitW = 1;              fitH = STAGE_AR / va; }
    else                { fitW = va / STAGE_AR;  fitH = 1;             }
    const f = frame.fill / 100;
    const boxW = fitW + (1 - fitW) * f;
    const boxH = fitH + (1 - fitH) * f;
    const fullyFills = boxW >= 0.999 && boxH >= 0.999;

    let bgPath = null;
    if (!fullyFills) {
      // draw the panel at export resolution
      const H = exportH || 1080, Wpx = Math.round(H * STAGE_AR / 2) * 2;
      const cv = document.createElement('canvas'); cv.width = Wpx; cv.height = H;
      const cx = cv.getContext('2d');
      if (frame.bgMode === 'gradient') {
        const rad = frame.angle * Math.PI / 180;
        const dx = Math.cos(rad), dy = Math.sin(rad);
        const cxp = Wpx / 2, cyp = H / 2, half = (Math.abs(dx) * Wpx + Math.abs(dy) * H) / 2;
        const g = cx.createLinearGradient(cxp - dx * half, cyp - dy * half, cxp + dx * half, cyp + dy * half);
        g.addColorStop(0, frame.c1); g.addColorStop(1, frame.c2);
        cx.fillStyle = g;
      } else if (frame.bgMode === 'neon') {
        const g = cx.createRadialGradient(Wpx/2, H/2, 0, Wpx/2, H/2, Math.max(Wpx, H) * 0.62);
        g.addColorStop(0, frame.c1); g.addColorStop(0.7, shade(frame.c1, -55)); g.addColorStop(1, shade(frame.c1, -80));
        cx.fillStyle = g;
      } else {
        cx.fillStyle = frame.c1;
      }
      cx.fillRect(0, 0, Wpx, H);
      const bytes = atob(cv.toDataURL('image/png').split(',')[1]);
      const buf = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) buf[i] = bytes.charCodeAt(i);
      bgPath = await ipcRenderer.invoke('mov-save-frame-bg', { buffer: buf.buffer });
    }
    return {
      fill: f, boxW, boxH, panX: frame.panX, panY: frame.panY,
      fullyFills, bgPath, vertical,
    };
  }

  // Rasterize each shape clip to its own transparent PNG at export resolution
  // (same technique as frameExport above) so ffmpeg can overlay() it exactly
  // as it looked in the preview — real circles/arrows, not an ffmpeg approximation.
  // Rotation + flip are baked directly into the pixels here (canvas transform)
  // rather than handled as another ffmpeg filter, so the export filter graph
  // stays simple. The canvas is padded enough to fit the shape's box rotated
  // to 45° (its largest possible bounding box) plus glow bleed room.
  async function shapesExport(exportW, exportH) {
    const GLOW_PAD = 40; // px of glow bleed room around the shape's own box
    const out = [];
    for (const c of sClips) {
      const boxW = Math.max(2, Math.round(c.wN * exportW));
      const boxH = Math.max(2, Math.round(c.hN * exportH));
      // worst-case rotated bounding box (diagonal), so the canvas never clips
      // the shape at any rotation angle
      const diag = Math.ceil(Math.sqrt(boxW * boxW + boxH * boxH));
      const PAD = GLOW_PAD + Math.round((diag - Math.min(boxW, boxH)) / 2);
      const cv = document.createElement('canvas');
      cv.width = boxW + PAD * 2; cv.height = boxH + PAD * 2;
      const cx = cv.getContext('2d');
      // center on the box, apply flip + rotation, then re-offset so (0,0) is
      // the box's own top-left again for the drawing code below
      cx.translate(cv.width / 2, cv.height / 2);
      cx.rotate((c.rotation || 0) * Math.PI / 180);
      cx.scale(c.flipX ? -1 : 1, c.flipY ? -1 : 1);
      cx.translate(-boxW / 2, -boxH / 2);
      const strokeW = c.thickness * (Math.min(exportW, exportH) / 1080);
      cx.lineWidth = strokeW;
      cx.strokeStyle = c.color;
      cx.fillStyle = c.color;
      cx.lineJoin = 'round'; cx.lineCap = 'round';
      if (c.neon) { cx.shadowColor = c.color; cx.shadowBlur = strokeW * 1.8; }
      const drawPath = () => {
        cx.beginPath();
        if (c.shape === 'circle') {
          const r = Math.min(boxW, boxH) / 2 - strokeW / 2;
          cx.arc(boxW / 2, boxH / 2, Math.max(1, r), 0, Math.PI * 2);
        } else if (c.shape === 'arrow') {
          const y = boxH / 2, headLen = Math.min(boxW * 0.3, boxH * 0.9);
          cx.moveTo(strokeW, y); cx.lineTo(boxW - headLen, y);
        } else { // rect
          cx.rect(strokeW / 2, strokeW / 2, boxW - strokeW, boxH - strokeW);
        }
      };
      // draw a couple of extra soft passes first for a thicker glow when neon
      if (c.neon) {
        cx.save(); cx.globalAlpha = 0.5; cx.shadowBlur = strokeW * 3.2;
        drawPath(); cx.stroke(); cx.restore();
      }
      drawPath();
      if (c.filled && c.shape !== 'arrow') cx.fill();
      cx.stroke();
      if (c.shape === 'arrow') {
        // arrowhead as a filled triangle at the line's end
        const y = boxH / 2, headLen = Math.min(boxW * 0.3, boxH * 0.9), headW = strokeW * 1.8 + headLen * 0.35;
        cx.beginPath();
        cx.moveTo(boxW - headLen, y - headW); cx.lineTo(boxW - strokeW, y); cx.lineTo(boxW - headLen, y + headW);
        cx.closePath(); cx.fill();
      }
      const bytes = atob(cv.toDataURL('image/png').split(',')[1]);
      const buf = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) buf[i] = bytes.charCodeAt(i);
      const pngPath = await ipcRenderer.invoke('mov-save-shape-png', { buffer: buf.buffer });
      out.push({
        pngPath, pngW: cv.width, pngH: cv.height, pad: PAD,
        anim: c.anim || 'none', xN: c.xN, yN: c.yN, wN: c.wN, hN: c.hN,
        placeAt: c.placeAt, dur: c.dur,
      });
    }
    return out;
  }

  // Rasterize each "Vertical Text" clip to its own rotated transparent PNG at
  // export resolution (same technique as shapesExport above) — ffmpeg's
  // drawtext has no rotation primitive, so true 90° vertical text needs to be
  // drawn as an image, exactly matching the preview's CSS rotate(-90deg).
  async function verticalTextsExport(exportW, exportH) {
    const out = [];
    for (const c of tClips) {
      if (!c.vertical || !c.text.trim()) continue;
      const f = FONTS[c.fontIdx] || FONTS[0];
      const fontFamily = f.css.replace(/^\d+\s+1em\s+/, '');
      const fontWeight = f.css.includes('700') ? '700' : '400';
      const pxSize = Math.round(c.size * (exportH / 1080));
      const lines = c.text.split('\n');

      // measure on a scratch canvas first (need the font set to measure)
      const meas = document.createElement('canvas').getContext('2d');
      meas.font = `${fontWeight} ${pxSize}px ${fontFamily}`;
      const lineH = pxSize * 1.15;
      let textW = 0;
      lines.forEach(ln => { textW = Math.max(textW, meas.measureText(ln).width); });
      const textH = lineH * lines.length;

      // glow bleed room for neon + outline stroke width room
      const PAD = Math.max(20, Math.round(pxSize * 0.5));
      // pre-rotation canvas is sized to the UNROTATED text block (+pad); since
      // the whole thing rotates -90deg, the final PNG is textH tall × textW wide
      const cv = document.createElement('canvas');
      cv.width = textH + PAD * 2; cv.height = textW + PAD * 2;
      const cx = cv.getContext('2d');
      cx.font = `${fontWeight} ${pxSize}px ${fontFamily}`;
      cx.textAlign = 'center'; cx.textBaseline = 'middle';
      // rotate -90deg about the canvas center, matching the preview's CSS
      cx.translate(cv.width / 2, cv.height / 2);
      cx.rotate(-Math.PI / 2);
      // after rotation, draw as if on an (textW × textH) surface centered at origin
      const drawLines = (strokeOnly) => {
        lines.forEach((ln, i) => {
          const y = (i - (lines.length - 1) / 2) * lineH;
          if (strokeOnly) cx.strokeText(ln, 0, y);
          else cx.fillText(ln, 0, y);
        });
      };
      if (c.neon) {
        const col = c.color;
        cx.fillStyle = '#fff';
        cx.shadowColor = col;
        [pxSize * 0.5, pxSize * 0.28, pxSize * 0.14].forEach(blur => {
          cx.shadowBlur = blur; drawLines(false);
        });
        cx.shadowBlur = 0;
        drawLines(false); // crisp white core on top
      } else {
        if (c.outline) {
          cx.strokeStyle = 'black'; cx.lineWidth = Math.max(2, pxSize / 16); cx.lineJoin = 'round';
          drawLines(true);
        }
        cx.fillStyle = c.color;
        drawLines(false);
      }

      const bytes = atob(cv.toDataURL('image/png').split(',')[1]);
      const buf = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) buf[i] = bytes.charCodeAt(i);
      const pngPath = await ipcRenderer.invoke('mov-save-text-png', { buffer: buf.buffer });
      out.push({
        pngPath, pngW: cv.width, pngH: cv.height,
        anim: c.anim || 'none', xN: c.xN, yN: c.yN, placeAt: c.placeAt, dur: c.dur,
      });
    }
    return out;
  }

  // ── Export ──
  ipcRenderer.removeAllListeners && ipcRenderer.removeAllListeners('mov-progress');
  ipcRenderer.on('mov-progress', (e, pct) => {
    progressFill.style.width = pct + '%';
    progressLbl.textContent = pct >= 100 ? 'Finalizing…' : ('Rendering… ' + pct + '%');
  });

  exportBtn.addEventListener('click', async () => {
    if (!vClips.length) return;
    pausePreview();
    exportBtn.disabled = true;
    progress.classList.remove('hidden');
    progressFill.style.width = '0%';
    progressLbl.textContent = 'Rendering… 0%';

    try {
      const res = await ipcRenderer.invoke('mov-render', {
        videoClips: vClips.map(c => ({ path: c.path, trimStart: c.trimStart, clipDur: c.clipDur,
          speed: c.speed || 1, fadeIn: !!c.fadeIn, fadeOut: !!c.fadeOut, isImage: !!c.isImage,
          mute: c.mute ? { start: c.mute.start, end: c.mute.end } : null })),
        transitions: vClips.slice(0, Math.max(0, vClips.length - 1)).map((_, i) => {
          const tr = transitions[i];
          return (tr && tr.type !== 'none')
            ? { type: tr.type, dur: transDur(i) }   // capped to fit neighbouring clips
            : { type: 'none', dur: 0 };
        }),
        audioClips: aClips.map(c => ({ path: c.path, placeAt: c.placeAt, trimStart: c.trimStart, clipDur: c.clipDur,
          fadeIn: musicFadeInEl.checked, fadeOut: musicFadeOutEl.checked })),
        effects: fxClips.map(c => ({ type: c.type, placeAt: c.placeAt, dur: c.dur })),
        // Vertical Text clips are excluded here — drawtext has no rotation
        // primitive, so they're rasterized+rotated to PNGs and sent as
        // verticalTexts instead (see below), composited via overlay=.
        texts: tClips.filter(c => !c.vertical).map(c => ({
          text: c.text, fontFile: (FONTS[c.fontIdx] || FONTS[0]).file,
          size: c.size, color: c.color, outline: c.outline, neon: !!c.neon,
          anim: c.anim || 'none',
          xN: c.xN, yN: c.yN, placeAt: c.placeAt, dur: c.dur,
        })),
        shapes: await (async () => {
          // must match main.js's own W/height formula exactly so overlay positions line up
          const res = +resEl.value;
          const expW = vertical ? res : Math.round(res * 16 / 9 / 2) * 2;
          const expH = vertical ? Math.round(res * 16 / 9 / 2) * 2 : res;
          return shapesExport(expW, expH);
        })(),
        verticalTexts: await (async () => {
          const res = +resEl.value;
          const expW = vertical ? res : Math.round(res * 16 / 9 / 2) * 2;
          const expH = vertical ? Math.round(res * 16 / 9 / 2) * 2 : res;
          return verticalTextsExport(expW, expH);
        })(),
        keepVideoAudio: keepAudioEl.checked,
        musicVolume: (+musicVolEl.value) / 100,
        height: +resEl.value,
        vertical: vertical,   // 9:16 output when true, else 16:9
        // Vertical = just rotate the whole video to fill a tall frame. No colored
        // frame/fill panel (that only makes sense in landscape and would crop/
        // overlap in vertical), so skip it entirely when rotated.
        frame: vertical ? { fullyFills: true, bgPath: null } : await frameExport(+resEl.value),
        outName: (vClips[0].name || 'video').replace(/\.[^.]+$/, '') + '_edit',
      });
      progressFill.style.width = '100%';
      progressLbl.textContent = 'Done! ✓';
      if (res && res.filePath) await ipcRenderer.invoke('show-in-folder', res.filePath);
    } catch (err) {
      progressLbl.textContent = 'Failed';
      alert('Render failed: ' + (err.message || 'Unknown error'));
    } finally {
      setTimeout(() => { progress.classList.add('hidden'); exportBtn.disabled = false; }, 1800);
    }
  });
})();

// ─── Music Editor (Studio) ───────────────────────────────────
(function initMusicEditor() {
  const addBeatBtn  = document.getElementById('meAddBeatBtn');
  const beatName    = document.getElementById('meBeatName');
  const voicesWrap  = document.getElementById('meVoices');
  const pitchEl     = document.getElementById('mePitch');
  const pitchVal    = document.getElementById('mePitchVal');
  const sfxWrap     = document.getElementById('meSfx');
  const playBtn     = document.getElementById('mePlayBtn');
  const curEl       = document.getElementById('meCur');
  const durEl       = document.getElementById('meDur');
  const recHint     = document.getElementById('meRecHint');
  const studio      = document.getElementById('meStudio');
  const playhead    = document.getElementById('mePlayhead');
  const beatTrack   = document.getElementById('meBeatTrack');
  const beatHint    = document.getElementById('meBeatHint');
  const vocalTrack  = document.getElementById('meVocalTrack');
  const vocalHint   = document.getElementById('meVocalHint');
  const sfxTracks   = document.getElementById('meSfxTracks');
  const beatVolEl   = document.getElementById('meBeatVol');
  const beatVolVal  = document.getElementById('meBeatVolVal');
  const vocalVolEl  = document.getElementById('meVocalVol');
  const vocalVolVal = document.getElementById('meVocalVolVal');
  const exportBtn   = document.getElementById('meExportBtn');
  const progress    = document.getElementById('meProgress');
  const progressFill= document.getElementById('meProgressFill');
  const progressLbl = document.getElementById('meProgressLabel');
  const sfxModal    = document.getElementById('meSfxModal');
  const sfxModalName= document.getElementById('meSfxModalName');
  const sfxCancel   = document.getElementById('meSfxCancel');
  const sfxConfirm  = document.getElementById('meSfxConfirm');
  const applyVoiceRow = document.getElementById('meApplyVoiceRow');
  const applyToVocalBtn = document.getElementById('meApplyToVocal');

  const fileUrlS = p => 'file:///' + p.replace(/\\/g, '/').replace(/ /g, '%20');
  function fmt(t){ if(!isFinite(t)||t<0)t=0; const m=Math.floor(t/60),s=Math.floor(t%60); return m+':'+String(s).padStart(2,'0'); }

  // Preset studio voices (reuse the voice-mod chain on the Voice Mods page)
  const VOICES = [
    { id: 'none',     name: 'Clean',      ico: '🎤' },
    { id: 'echo',     name: 'Echo',       ico: '🌀' },
    { id: 'megatron', name: 'Megatron',   ico: '🤖' },
    { id: 'alien',    name: 'Alien',      ico: '👽' },
    { id: 'clanker',  name: 'Young Clanker', ico: '🦾' },
    { id: 'future',   name: 'Future Autotune', ico: '🎶' },
  ];

  let beatPath = '', beatDur = 0, beatEl = null;
  let vocalPath = '', vocalDur = 0, vocalEl = null, vocalOffset = 0; // offset = when recording began on the beat timeline
  let sfx = [];          // {id, path, name, placeAt, dur, el}
  let timelineT = 0, playing = false, startWall = 0, startT = 0, scrubbing = false;
  let recording = false, recDest = null, recMR = null, recChunks = [], recStartBeatT = 0;

  function totalDur() {
    let t = beatDur || 0;
    const vd = isFinite(vocalDur) ? vocalDur : 0;
    if (vd) t = Math.max(t, vocalOffset + vd);
    if (recording) t = Math.max(t, timelineT + 0.5);  // grow while recording
    sfx.forEach(s => { const sd = isFinite(s.dur) ? s.dur : 0; t = Math.max(t, s.placeAt + sd); });
    return Math.max(0.1, t);
  }
  function trackW(){ return beatTrack.clientWidth; }
  function tToX(t){ return (t/totalDur())*trackW(); }
  function xToT(x){ return (x/trackW())*totalDur(); }

  // ── Voice buttons ──
  let activeVoice = 'none';
  VOICES.forEach(v => {
    const b = document.createElement('button');
    b.className = 'me-voice-btn' + (v.id === 'none' ? ' is-active' : '');
    b.innerHTML = `<span class="me-voice-ico">${v.ico}</span> ${v.name}`;
    b.addEventListener('click', () => {
      activeVoice = v.id;
      [...voicesWrap.children].forEach(c => c.classList.remove('is-active'));
      b.classList.add('is-active');
      applyVoice();
    });
    voicesWrap.appendChild(b);
  });
  function applyVoice() {
    // Drive the shared voice-mod chain. Autotune worklet is DISABLED — the
    // "Future" preset is the echo/doubling sound (no pitch-detection worklet,
    // so it can never silence the mic).
    studioAutotune.on = false;
    if (activeVoice === 'future') {
      activeVoiceMod = 'autotune-double';   // slap-double + shimmer (echo-ish polish)
    } else if (activeVoice === 'echo') {
      activeVoiceMod = 'reverb';
    } else {
      activeVoiceMod = activeVoice;
    }
    updateAutotuneParams();
    if (typeof rebuildChain === 'function') rebuildChain();
  }

  // ── Pitch ──
  pitchEl.addEventListener('input', () => {
    pitchVal.textContent = pitchEl.value;
    tuningState.pitch = +pitchEl.value;
    if (pitchNode) pitchNode.port.postMessage({ type: 'pitch', value: tuningState.pitch });
    if (typeof rebuildChain === 'function') rebuildChain();
  });

  // ── Sound effects list (reuse soundboard sounds) ──
  function buildSfxList() {
    sfxWrap.innerHTML = '';
    const list = (typeof sounds !== 'undefined' ? sounds : []).filter(s => s.board !== 'music').slice(0, 30);
    if (!list.length) { sfxWrap.innerHTML = '<div style="font-size:11px;color:var(--text3)">Add sounds on the Soundboard first.</div>'; return; }
    list.forEach(s => {
      const b = document.createElement('button');
      b.className = 'me-sfx-btn';
      b.title = s.name;
      b.innerHTML = `<span class="me-voice-ico">${isImageIcon(s.emoji) ? '🔊' : escHtml(s.emoji||'🔊')}</span><span class="me-sfx-name">${escHtml(s.name)}</span>`;
      b.addEventListener('click', () => askAddSfx(s));
      sfxWrap.appendChild(b);
    });
  }
  window._onStudioEnter = () => { buildSfxList(); };

  // ── Add SFX confirm ──
  let pendingSfx = null;
  function askAddSfx(s) { pendingSfx = s; sfxModalName.textContent = s.name; sfxModal.classList.remove('hidden'); }
  sfxCancel.addEventListener('click', () => { pendingSfx = null; sfxModal.classList.add('hidden'); });
  sfxModal.addEventListener('click', e => { if (e.target === sfxModal) { pendingSfx = null; sfxModal.classList.add('hidden'); } });
  sfxConfirm.addEventListener('click', () => {
    if (!pendingSfx) return;
    const s = pendingSfx; pendingSfx = null; sfxModal.classList.add('hidden');
    const el = new Audio(fileUrlS(s.filePath));
    el.onloadedmetadata = () => {
      sfx.push({ id: 'sfx'+Date.now(), path: s.filePath, name: s.name, placeAt: timelineT, dur: el.duration || 1, el });
      renderTracks();
    };
  });

  // ── Beat ──
  addBeatBtn.addEventListener('click', async () => {
    const p = await ipcRenderer.invoke('open-audio-file');
    if (!p) return;
    beatPath = p; beatName.textContent = p.split(/[\\/]/).pop();
    if (beatEl) { try { beatEl.pause(); } catch(_){} }
    beatEl = new Audio(fileUrlS(p));
    beatEl.onloadedmetadata = () => {
      beatDur = beatEl.duration || 0;
      beatHint.style.display = 'none';
      exportBtn.disabled = false;
      durEl.textContent = fmt(totalDur());
      renderTracks();
    };
  });

  // ── Render timeline blocks ──
  function renderTracks() {
    // beat
    [...beatTrack.querySelectorAll('.mov-clip')].forEach(n=>n.remove());
    if (beatPath) {
      const el = document.createElement('div');
      el.className = 'mov-clip mov-clip--music';
      el.style.left = tToX(0)+'px'; el.style.width = Math.max(20, tToX(beatDur))+'px';
      el.innerHTML = `<span class="mov-clip-name">🎵 ${escHtml(beatName.textContent)}</span>`;
      beatTrack.appendChild(el);
    }
    // show "apply voice to recorded vocal" only when we have a finished take
    if (applyVoiceRow) applyVoiceRow.style.display = (vocalPath && vocalPath !== '_recording' && !recording) ? '' : 'none';
    // vocal
    [...vocalTrack.querySelectorAll('.mov-clip')].forEach(n=>n.remove());
    if (vocalPath) {
      vocalHint.style.display = 'none';
      const liveDur = recording ? Math.max(0, timelineT - vocalOffset) : (isFinite(vocalDur) ? vocalDur : 0);
      const el = document.createElement('div');
      el.className = 'mov-clip mov-clip--text';
      el.style.left = tToX(vocalOffset)+'px'; el.style.width = Math.max(20, tToX(liveDur))+'px';
      el.innerHTML = `<span class="mov-clip-name">${recording ? '● Recording…' : '🎙 Vocal'}</span>`;
      vocalTrack.appendChild(el);
    }
    // sfx tracks
    sfxTracks.innerHTML = '';
    sfx.forEach((s, i) => {
      const row = document.createElement('div');
      row.className = 'mov-track-row';
      row.innerHTML = `<span class="mov-track-label">SFX ${i+1}</span>`;
      const tr = document.createElement('div'); tr.className = 'mov-track mov-track--fx';
      const clip = document.createElement('div'); clip.className = 'mov-clip mov-clip--fx';
      clip.style.left = tToX(s.placeAt)+'px'; clip.style.width = Math.max(20, tToX(s.dur))+'px';
      clip.innerHTML = `<span class="mov-clip-name">🔊 ${escHtml(s.name)}</span><button class="mov-clip-del">✕</button>`;
      clip.querySelector('.mov-clip-del').addEventListener('click', e => { e.stopPropagation(); sfx.splice(sfx.indexOf(s),1); renderTracks(); });
      // drag to move
      clip.addEventListener('mousedown', e => {
        if (e.target.classList.contains('mov-clip-del')) return;
        e.preventDefault(); const sx=e.clientX, sp=s.placeAt; let drag=false;
        const mv=ev=>{ if(!drag&&Math.abs(ev.clientX-sx)<4)return; drag=true; clip.classList.add('is-dragging'); s.placeAt=Math.max(0,Math.min(totalDur()-0.05, sp+xToT(ev.clientX-sx))); clip.style.left=tToX(s.placeAt)+'px'; };
        const up=()=>{document.removeEventListener('mousemove',mv);document.removeEventListener('mouseup',up);clip.classList.remove('is-dragging');};
        document.addEventListener('mousemove',mv);document.addEventListener('mouseup',up);
      });
      tr.appendChild(clip); row.appendChild(tr); sfxTracks.appendChild(row);
    });
    durEl.textContent = fmt(totalDur());
  }

  // ── Volumes ──
  beatVolEl.addEventListener('input', () => { beatVolVal.textContent = beatVolEl.value+'%'; if (beatEl) beatEl.volume = Math.min(1,(+beatVolEl.value)/100); });
  vocalVolEl.addEventListener('input', () => { vocalVolVal.textContent = vocalVolEl.value+'%'; if (vocalEl) vocalEl.volume = Math.min(1,(+vocalVolEl.value)/100); });

  // ── Recording: tap masterGainNode (post voice-mod, pre-monitor) ──
  window._studioRecord = function() {
    if (recording) stopStudioRec(); else startStudioRec();
  };

  let recWallStart = 0;   // performance.now() when recording began

  async function startStudioRec() {
    if (!audioCtx || !masterGainNode) { setStatus('Enable your mic on the Voice Mods page first — go to Voice Mods, allow the mic, then come back'); alert('Turn on your mic first: open the Voice Mods page so the mic is live, then return to the Music Editor.'); return; }
    if (audioCtx.state === 'suspended') { try { await audioCtx.resume(); } catch(_){} }
    // record vocal only (masterGain tap) — excludes monitor + beat
    recDest = audioCtx.createMediaStreamDestination();
    try { masterGainNode.connect(recDest); } catch(_){}
    recChunks = [];
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
    recMR = new MediaRecorder(recDest.stream, { mimeType: mime });
    recMR.ondataavailable = e => { if (e.data && e.data.size>0) recChunks.push(e.data); };
    recMR.onstop = onStudioRecStop;

    // start beat from current playhead so vocals line up
    recStartBeatT = timelineT;
    if (beatEl) { beatEl.currentTime = Math.min(timelineT, beatDur || 0); beatEl.volume = Math.min(1,(+beatVolEl.value)/100); beatEl.play().catch(()=>{}); }
    playSfxFrom(timelineT);
    recMR.start(200);   // timeslice flushes chunks so we never get an empty blob
    recording = true; playing = true; startWall = performance.now(); startT = timelineT;
    recWallStart = performance.now();
    abRecord.classList.add('recording'); abRecordLabel.textContent = 'Stop';
    recHint.textContent = '● REC';
    // show a live vocal clip that grows as you record
    vocalPath = '_recording'; vocalOffset = recStartBeatT; vocalDur = 0;
    setStatus('Studio recording…');
  }
  function stopStudioRec() {
    // capture true duration from elapsed wall-clock (webm has no metadata)
    const elapsed = (performance.now() - recWallStart) / 1000;
    if (recMR && recMR.state === 'recording') { try { recMR.requestData(); } catch(_){} recMR.stop(); }
    try { masterGainNode.disconnect(recDest); } catch(_){}
    if (beatEl) beatEl.pause();
    stopSfx();
    recording = false; playing = false;
    abRecord.classList.remove('recording'); abRecordLabel.textContent = 'Record';
    recHint.textContent = '';
    recMR._elapsed = Math.max(0.3, elapsed);
  }
  async function onStudioRecStop() {
    const elapsed = (recMR && recMR._elapsed) || 1;
    if (!recChunks.length) { vocalPath=''; vocalDur=0; renderTracks(); setStatus('No vocal captured — is your mic on?'); return; }
    const blob = new Blob(recChunks, { type: 'audio/webm' });
    const buf = await blob.arrayBuffer();
    // get a precise duration by decoding (webm element metadata is unreliable)
    let dur = elapsed;
    try {
      const tmpCtx = new (window.AudioContext || window.webkitAudioContext)();
      const decoded = await tmpCtx.decodeAudioData(buf.slice(0));
      if (decoded && isFinite(decoded.duration) && decoded.duration > 0.1) dur = decoded.duration;
      tmpCtx.close();
    } catch(_) {}
    const saved = await ipcRenderer.invoke('save-recording', { buffer: buf, ext: 'webm' });
    vocalPath = saved; vocalOffset = recStartBeatT; vocalDur = dur;
    if (vocalEl) { try { vocalEl.pause(); } catch(_){} }
    vocalEl = new Audio(fileUrlS(saved));
    vocalEl.volume = Math.min(1,(+vocalVolEl.value)/100);
    vocalEl.load();
    renderTracks();
    durEl.textContent = fmt(totalDur());
    setStatus('Vocal take captured (' + fmt(dur) + ')');
  }

  // ── Apply the current voice/pitch/autotune to the ALREADY-recorded vocal ──
  // Plays the recorded take through the live processing chain (mic temporarily
  // replaced by the file as the chain source) and captures the processed result.
  applyToVocalBtn.addEventListener('click', async () => {
    if (!vocalPath || vocalPath === '_recording') return;
    if (!audioCtx || !masterGainNode || !micSource) { alert('Enable your mic on the Voice Mods page first so the studio chain is live.'); return; }
    if (recording || playing) pausePreview();
    applyToVocalBtn.disabled = true;
    applyToVocalBtn.textContent = 'Rendering…';
    try {
      // decode the recorded vocal into a buffer
      const ab = await (await fetch(fileUrlS(vocalPath))).arrayBuffer();
      const buf = await audioCtx.decodeAudioData(ab.slice(0));

      // tap masterGain (post-FX) into a recorder, mute monitor/cable contribution isn't needed
      const dest = audioCtx.createMediaStreamDestination();
      masterGainNode.connect(dest);
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
      const mr = new MediaRecorder(dest.stream, { mimeType: mime });
      const chunks = [];
      mr.ondataavailable = e => { if (e.data && e.data.size>0) chunks.push(e.data); };

      // temporarily feed the file into the chain in place of the mic:
      // disconnect mic from its first node by muting it, and connect a buffer
      // source to the same first effect node. Simplest: route bufferSrc → the
      // chain by reconnecting through rebuildChain with a swapped source.
      const src = audioCtx.createBufferSource();
      src.buffer = buf;
      // mute the real mic so only the file is processed
      const micWasEnabled = micStream ? micStream.getAudioTracks().every(t=>t.enabled) : true;
      if (micStream) micStream.getAudioTracks().forEach(t => t.enabled = false);
      // splice: connect src wherever micSource currently connects (first node).
      window._studioRenderSource = src;
      spliceSourceIntoChain(src);

      const done = new Promise(res => { mr.onstop = res; });
      mr.start(200);
      src.start();
      await new Promise(r => { src.onended = r; setTimeout(r, (buf.duration+0.5)*1000); });
      mr.requestData(); mr.stop();
      await done;

      // restore chain + mic
      try { src.disconnect(); } catch(_){}
      window._studioRenderSource = null;
      restoreChainSource();
      if (micStream && micWasEnabled) micStream.getAudioTracks().forEach(t => t.enabled = true);
      masterGainNode.disconnect(dest);

      // save + swap in the re-rendered vocal
      const blob = new Blob(chunks, { type: 'audio/webm' });
      const outBuf = await blob.arrayBuffer();
      const saved = await ipcRenderer.invoke('save-recording', { buffer: outBuf, ext: 'webm' });
      vocalPath = saved;
      if (vocalEl) { try { vocalEl.pause(); } catch(_){} }
      vocalEl = new Audio(fileUrlS(saved));
      vocalEl.volume = Math.min(1,(+vocalVolEl.value)/100);
      // duration ~ same as before
      renderTracks();
      setStatus('Vocal re-rendered with ' + activeVoice + ' voice');
    } catch (e) {
      alert('Apply failed: ' + (e.message||e));
    } finally {
      applyToVocalBtn.disabled = false;
      applyToVocalBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg> Apply to recorded vocal';
    }
  });

  // ── Preview playback ──
  function playSfxFrom(t) { sfx.forEach(s => { try { s.el.pause(); } catch(_){} }); }
  function stopSfx() { sfx.forEach(s => { try { s.el.pause(); } catch(_){} }); }

  playBtn.addEventListener('click', () => { if (recording) return; if (playing) pausePreview(); else startPreview(); });
  function startPreview() {
    if (timelineT >= totalDur()-0.05) timelineT = 0;
    playing = true; startWall = performance.now(); startT = timelineT;
    document.getElementById('page-musiceditor').classList.add('playing');
    if (beatEl && timelineT < beatDur) { beatEl.currentTime = timelineT; beatEl.volume=Math.min(1,(+beatVolEl.value)/100); beatEl.play().catch(()=>{}); }
    if (vocalEl) { const vt = timelineT - vocalOffset; if (vt>=0 && vt<vocalDur){ vocalEl.currentTime=vt; vocalEl.volume=Math.min(1,(+vocalVolEl.value)/100); vocalEl.play().catch(()=>{}); } }
  }
  function pausePreview() {
    playing = false;
    document.getElementById('page-musiceditor').classList.remove('playing');
    if (beatEl) beatEl.pause(); if (vocalEl) vocalEl.pause(); stopSfx();
  }

  function syncPlayback() {
    // beat
    if (beatEl) {
      const inBeat = timelineT < beatDur;
      if (inBeat && playing) { if (Math.abs(beatEl.currentTime-timelineT)>0.3) beatEl.currentTime=timelineT; if (beatEl.paused) beatEl.play().catch(()=>{}); }
      else if (!beatEl.paused) beatEl.pause();
    }
    // vocal (only during preview, NOT during recording — you hear yourself via monitor)
    if (vocalEl && !recording) {
      const vt = timelineT - vocalOffset;
      const inV = vt>=0 && vt<vocalDur;
      if (inV && playing) { if (Math.abs(vocalEl.currentTime-vt)>0.3) vocalEl.currentTime=vt; if (vocalEl.paused) vocalEl.play().catch(()=>{}); }
      else if (!vocalEl.paused) vocalEl.pause();
    }
    // sfx
    sfx.forEach(s => {
      const st = timelineT - s.placeAt; const inS = st>=0 && st<s.dur;
      if (inS && playing) { if (Math.abs(s.el.currentTime-st)>0.3) s.el.currentTime=st; if (s.el.paused) s.el.play().catch(()=>{}); }
      else if (!s.el.paused) s.el.pause();
    });
  }

  function loop() {
    if ((playing || recording) && !scrubbing) {
      timelineT = startT + (performance.now()-startWall)/1000;
      const td = totalDur();
      if (!recording && timelineT >= td) { timelineT = td; pausePreview(); }
      syncPlayback();
      if (recording) renderTracks();   // live-grow the vocal clip
    }
    const td = totalDur();
    curEl.textContent = fmt(timelineT);
    playhead.style.left = (beatTrack.offsetLeft + (timelineT/td)*trackW()) + 'px';
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  // scrub by clicking the beat track or dragging the playhead
  function seekStudio(t){ timelineT = Math.max(0, Math.min(totalDur(), t)); startWall=performance.now(); startT=timelineT;
    if (beatEl){ if(timelineT<beatDur){beatEl.currentTime=timelineT;} } }
  function attachScrub(elm) {
    elm.addEventListener('mousedown', e => {
      if (recording) return;
      if (e.target.closest('.mov-clip')) return;
      const rect = beatTrack.getBoundingClientRect(); scrubbing = true; const wasPlaying = playing;
      if (wasPlaying) pausePreview();
      const doSeek = ev => { const t = xToT(Math.max(0,Math.min(rect.width, ev.clientX-rect.left))); timelineT=t; playhead.style.left=(beatTrack.offsetLeft+(t/totalDur())*trackW())+'px'; curEl.textContent=fmt(t); };
      doSeek(e);
      const mv = ev => doSeek(ev);
      const up = () => { document.removeEventListener('mousemove',mv); document.removeEventListener('mouseup',up); scrubbing=false; seekStudio(timelineT); if (wasPlaying) startPreview(); };
      document.addEventListener('mousemove',mv); document.addEventListener('mouseup',up);
    });
  }
  attachScrub(beatTrack); attachScrub(playhead);

  // ── Export: mix beat + vocal(+offset) + sfx via ffmpeg ──
  ipcRenderer.removeAllListeners && ipcRenderer.removeAllListeners('studio-progress');
  ipcRenderer.on('studio-progress', (e, pct) => { progressFill.style.width = pct+'%'; progressLbl.textContent = pct>=100?'Finalizing…':('Mixing… '+pct+'%'); });

  exportBtn.addEventListener('click', async () => {
    if (!beatPath && !vocalPath) return;
    pausePreview();
    exportBtn.disabled = true; progress.classList.remove('hidden'); progressFill.style.width='0%'; progressLbl.textContent='Mixing… 0%';
    try {
      const res = await ipcRenderer.invoke('studio-mix', {
        beat: beatPath ? { path: beatPath, vol: (+beatVolEl.value)/100 } : null,
        vocal: vocalPath ? { path: vocalPath, placeAt: vocalOffset, vol: (+vocalVolEl.value)/100 } : null,
        sfx: sfx.map(s => ({ path: s.path, placeAt: s.placeAt, vol: 1 })),
        outName: 'studio_track',
      });
      progressFill.style.width='100%'; progressLbl.textContent='Done! ✓';
      if (res && res.filePath) await ipcRenderer.invoke('show-in-folder', res.filePath);
    } catch (err) { progressLbl.textContent='Failed'; alert('Mix failed: '+(err.message||'Unknown error')); }
    finally { setTimeout(()=>{ progress.classList.add('hidden'); exportBtn.disabled=false; }, 1800); }
  });

  // init values
  beatVolVal.textContent = beatVolEl.value+'%';
  vocalVolVal.textContent = vocalVolEl.value+'%';
})();

// ─── Text To Speech AI (Fish Audio) ──────────────────────────
(function initTTS() {
  const textEl     = document.getElementById('ttsText');
  const charCount  = document.getElementById('ttsCharCount');
  const searchEl   = document.getElementById('ttsVoiceSearch');
  const selectEl   = document.getElementById('ttsVoice');
  const genBtn     = document.getElementById('ttsGenBtn');
  const progress   = document.getElementById('ttsProgress');
  const progFill   = document.getElementById('ttsProgressFill');
  const progLabel  = document.getElementById('ttsProgressLabel');
  const keyRow     = document.getElementById('ttsKeyRow');
  const keyInput   = document.getElementById('ttsApiKey');
  const keySave    = document.getElementById('ttsKeySave');
  const keyLink    = document.getElementById('ttsKeyLink');
  if (!textEl || !genBtn) return;

  const KEY_STORE = 'tts_fish_key';
  const TTS_EMOJIS = ['🗣️','🎭','👽','🤖','🧙','👹','😈','🦸','👑','🎤','💀','🔥','🐉','🦖','👻','🤠'];
  let firstLoad = true;

  // live character counter
  const TTS_MAX = 5000;
  function updateCharCount() {
    if (!charCount) return;
    const n = textEl.value.length;
    charCount.textContent = n + ' / ' + TTS_MAX;
    charCount.classList.toggle('near', n >= TTS_MAX * 0.9 && n < TTS_MAX);
    charCount.classList.toggle('max', n >= TTS_MAX);
  }
  textEl.addEventListener('input', updateCharCount);
  updateCharCount();

  // ── Voice dictation (speech-to-text) ────────────────────────────────────────
  // Talk instead of typing: click the mic → live level bars while you speak →
  // click again → the recording is transcribed (with punctuation) and APPENDED
  // where you left off. Uses a free Whisper API (Groq) via a saved key.
  (function initDictation() {
    const micBtn   = document.getElementById('ttsMicBtn');
    const waveEl   = document.getElementById('ttsMicWave');
    const statusEl = document.getElementById('ttsMicStatus');
    const keyBox   = document.getElementById('ttsSttKeyBox');
    const keyInput = document.getElementById('ttsSttKey');
    const keyLink  = document.getElementById('ttsSttKeyLink');
    const keySave  = document.getElementById('ttsSttKeySave');
    if (!micBtn) return;

    const STT_KEY = 'tts_stt_key';
    const getKey = () => (localStorage.getItem(STT_KEY) || '').trim();
    const bars = waveEl ? [...waveEl.querySelectorAll('i')] : [];

    let recording = false, recorder = null, chunks = [];
    let audioCtx = null, analyser = null, micStream = null, levelRaf = null, timeData = null;

    function setStatus(msg, cls) {
      if (!statusEl) return;
      statusEl.textContent = msg || '';
      statusEl.classList.toggle('hidden', !msg);
      statusEl.classList.remove('err', 'live');
      if (cls) statusEl.classList.add(cls);
    }
    // append transcribed text where the user left off (smart spacing)
    function appendText(add) {
      add = (add || '').trim();
      if (!add) return;
      const prev = textEl.value;
      const joined = !prev ? add : (/\s$/.test(prev) ? prev + add : prev + ' ' + add);
      textEl.value = joined.slice(0, TTS_MAX);
      updateCharCount();
      textEl.scrollTop = textEl.scrollHeight;
    }

    // key box wiring
    if (keyInput) keyInput.value = getKey();
    if (keySave) keySave.addEventListener('click', () => {
      const k = keyInput.value.trim();
      localStorage.setItem(STT_KEY, k);
      keyBox.classList.toggle('saved', !!k);
      setStatus(k ? 'Speech key saved — click the mic to talk.' : 'Key cleared', k ? 'live' : 'err');
      if (k) setTimeout(() => keyBox.classList.add('hidden'), 900);
    });
    if (keyLink) keyLink.addEventListener('click', (e) => {
      e.preventDefault();
      require('electron').shell.openExternal('https://console.groq.com/keys');
    });

    // live level bars
    function startMeter(stream) {
      try {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') audioCtx.resume();
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256; analyser.smoothingTimeConstant = 0.6;
        timeData = new Uint8Array(analyser.fftSize);
        audioCtx.createMediaStreamSource(stream).connect(analyser);
        const draw = () => {
          analyser.getByteTimeDomainData(timeData);
          let sum = 0; for (let i = 0; i < timeData.length; i++) { const v = (timeData[i] - 128) / 128; sum += v * v; }
          const amp = Math.min(1, Math.sqrt(sum / timeData.length) * 3.4);
          bars.forEach((b, i) => {
            const j = 0.55 + 0.45 * Math.sin(performance.now() / 120 + i);
            b.style.height = (4 + amp * 14 * j).toFixed(1) + 'px';
          });
          levelRaf = requestAnimationFrame(draw);
        };
        draw();
      } catch (_) {}
    }
    function stopMeter() {
      if (levelRaf) { cancelAnimationFrame(levelRaf); levelRaf = null; }
      if (audioCtx) { try { audioCtx.close(); } catch (_) {} audioCtx = null; }
      analyser = null; bars.forEach(b => b.style.height = '4px');
    }
    function cleanupStream() {
      if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
    }

    async function startRecording() {
      if (!getKey()) {                 // no key yet → show the get-key box
        keyBox.classList.remove('hidden');
        keyInput && keyInput.focus();
        setStatus('Grab a free speech key below, then click the mic again.', 'err');
        return;
      }
      try {
        micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (_) {
        setStatus('Microphone blocked — allow mic access to voice-type.', 'err');
        return;
      }
      chunks = [];
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
      try { recorder = new MediaRecorder(micStream, { mimeType: mime }); }
      catch (_) { recorder = new MediaRecorder(micStream); }
      recorder.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
      recorder.onstop = onRecordingStopped;
      recorder.start();
      recording = true;
      micBtn.classList.add('listening');
      micBtn.classList.remove('thinking');
      setStatus('Listening… click the mic again when you\'re done.', 'live');
      startMeter(micStream);
    }

    async function onRecordingStopped() {
      stopMeter(); cleanupStream();
      const blob = new Blob(chunks, { type: (recorder && recorder.mimeType) || 'audio/webm' });
      chunks = [];
      if (!blob.size) { micBtn.classList.remove('thinking'); setStatus(''); return; }
      micBtn.classList.add('thinking');
      setStatus('Transcribing…', 'live');
      try {
        const buf = new Uint8Array(await blob.arrayBuffer());
        const res = await ipcRenderer.invoke('stt-transcribe', { buffer: buf.buffer, apiKey: getKey() });
        if (res && res.text) { appendText(res.text); setStatus(''); }
        else setStatus(res && res.error ? res.error : 'No speech detected — try again.', 'err');
      } catch (err) {
        setStatus('Transcription failed: ' + (err.message || 'unknown'), 'err');
      } finally {
        micBtn.classList.remove('thinking');
        textEl.focus();
      }
    }

    function stopRecording() {
      recording = false;
      micBtn.classList.remove('listening');
      if (recorder && recorder.state !== 'inactive') { try { recorder.stop(); } catch (_) { stopMeter(); cleanupStream(); } }
      else { stopMeter(); cleanupStream(); }
    }

    micBtn.addEventListener('click', () => {
      if (recording) stopRecording();
      else startRecording();
    });

    // leaving the TTS page mid-recording → stop cleanly
    const ttsNav = document.querySelector('.nav-item[data-tab="ttsai"]');
    document.querySelectorAll('.nav-item').forEach(n => {
      if (n !== ttsNav) n.addEventListener('click', () => { if (recording) stopRecording(); });
    });
  })();

  // API key persistence
  function loadKey() {
    const k = localStorage.getItem(KEY_STORE) || '';
    keyInput.value = k;
    if (k) keyRow.classList.add('saved');
  }
  keySave.addEventListener('click', () => {
    const k = keyInput.value.trim();
    localStorage.setItem(KEY_STORE, k);
    keyRow.classList.toggle('saved', !!k);
    setStatus(k ? 'Fish Audio key saved' : 'Key cleared');
  });
  keyLink.addEventListener('click', (e) => {
    e.preventDefault();
    const { shell } = require('electron');
    shell.openExternal('https://fish.audio/app/api-keys/');
  });

  // Live server-side voice search (debounced)
  let searchTimer = null;
  async function doSearch(q) {
    selectEl.innerHTML = '<option>Searching…</option>';
    try {
      const list = await ipcRenderer.invoke('tts-voices', q);
      selectEl.innerHTML = '';
      if (!list.length) { selectEl.innerHTML = '<option value="">No matches — try another name</option>'; return; }
      list.forEach(v => {
        const opt = document.createElement('option');
        opt.value = v.token;
        opt.textContent = v.title + (v.lang ? '  ·  ' + v.lang : '');
        selectEl.appendChild(opt);
      });
      genBtn.disabled = false;
    } catch (e) {
      selectEl.innerHTML = '<option value="">Voice search failed (check internet)</option>';
    }
  }
  searchEl.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => doSearch(searchEl.value), 350);
  });

  // On first visit: load key + a default popular list
  document.querySelector('.nav-item[data-tab="ttsai"]').addEventListener('click', () => {
    if (!firstLoad) return;
    firstLoad = false;
    loadKey();
    doSearch('');   // top voices by popularity
  });

  // Smooth progress animation between real updates
  let progTarget = 0, progCur = 0, progRaf = null;
  function animProg() {
    progCur += (progTarget - progCur) * 0.12;
    progFill.style.width = progCur.toFixed(1) + '%';
    if (Math.abs(progTarget - progCur) > 0.4) progRaf = requestAnimationFrame(animProg);
    else { progFill.style.width = progTarget + '%'; progRaf = null; }
  }
  function setProg(pct, label) {
    progTarget = pct;
    if (label) progLabel.textContent = label;
    if (!progRaf) progRaf = requestAnimationFrame(animProg);
  }

  ipcRenderer.removeAllListeners && ipcRenderer.removeAllListeners('tts-progress');
  ipcRenderer.on('tts-progress', (e, pct, status) => {
    if (status === 'complete_success') setProg(100, 'Done! ✓');
    else setProg(pct, 'Generating… ' + Math.round(pct) + '%');
  });

  genBtn.addEventListener('click', async () => {
    const text = textEl.value.trim();
    const voiceToken = selectEl.value;
    const voiceTitle = selectEl.options[selectEl.selectedIndex] ? selectEl.options[selectEl.selectedIndex].textContent.split('  ·  ')[0] : 'Voice';
    const apiKey = (localStorage.getItem(KEY_STORE) || keyInput.value || '').trim();
    if (!apiKey) { alert('Add your free Fish Audio API key first (click "Get a free key").'); keyInput.focus(); return; }
    if (!text) { textEl.focus(); return; }
    if (!voiceToken) { setStatus('Pick a voice first'); return; }

    genBtn.disabled = true;
    progress.classList.remove('hidden');
    progCur = 0; progTarget = 0; progFill.style.width = '0%';
    setProg(10, 'Sending to AI…');

    try {
      const res = await ipcRenderer.invoke('tts-generate', { text, voiceToken, apiKey, voiceTitle });
      if (!res || !res.filePath) throw new Error('No audio returned');
      setProg(100, 'Done! ✓');
      const emoji = TTS_EMOJIS[Math.floor(Math.random() * TTS_EMOJIS.length)];
      const name = (voiceTitle + ': ' + text).slice(0, 40);
      addSoundToBoard(name, emoji, res.filePath, 'tts');
      // stash TTS metadata on the newly-created clip so it's editable/regenerable
      const created = sounds.filter(s => s.board === 'tts').pop();
      if (created) { created.ttsText = text; created.ttsVoice = voiceToken; created.ttsVoiceTitle = voiceTitle; saveSounds(); }
      // keep the text so you can try the same line with other voices
    } catch (err) {
      setStatus('TTS failed: ' + (err.message || err));
      alert('Generation failed: ' + (err.message || err));
    } finally {
      setTimeout(() => { progress.classList.add('hidden'); genBtn.disabled = false; }, 1400);
    }
  });

  // Shared helpers so the Edit overlay can re-voice existing TTS clips
  window._tts = {
    getKey: () => (localStorage.getItem(KEY_STORE) || '').trim(),
    search: (q) => ipcRenderer.invoke('tts-voices', q),
    generate: (text, voiceToken, apiKey, voiceTitle) => ipcRenderer.invoke('tts-generate', { text, voiceToken, apiKey, voiceTitle }),
    emoji: () => TTS_EMOJIS[Math.floor(Math.random() * TTS_EMOJIS.length)],
  };
})();

// ─── Music Remixer (DJ turntables) ───────────────────────────
(function initRemixer() {
  const decksWrap  = document.getElementById('rmxDecks');
  const tracksWrap = document.getElementById('rmxTracks');
  const addBtn     = document.getElementById('rmxAddBtn');
  const playBtn    = document.getElementById('rmxPlayBtn');
  const curEl      = document.getElementById('rmxCur');
  const durEl      = document.getElementById('rmxDur');
  const exportBtn  = document.getElementById('rmxExportBtn');
  const progress   = document.getElementById('rmxProgress');
  const progFill   = document.getElementById('rmxProgressFill');
  const progLabel  = document.getElementById('rmxProgressLabel');
  if (!addBtn) return;

  const fileUrlR = p => 'file:///' + p.replace(/\\/g, '/').replace(/ /g, '%20');
  function fmt(t){ if(!isFinite(t)||t<0)t=0; const m=Math.floor(t/60),s=Math.floor(t%60); return m+':'+String(s).padStart(2,'0'); }

  // shared audio graph
  let ctx = null;
  function ensureCtx(){ if(!ctx) ctx = new (window.AudioContext||window.webkitAudioContext)(); if(ctx.state==='suspended') ctx.resume(); return ctx; }

  let tracks = [];   // {id, path, name, vol, el, srcNode, gainNode, deckEl, vinylEl, angle, spinning}
  let playing = false;
  let _idc = 0; const uid = () => 'rmx'+(++_idc);

  function totalDur(){ let d=0; tracks.forEach(t=>{ if(t.el && isFinite(t.el.duration)) d=Math.max(d,t.el.duration); }); return d; }

  // ── Add / choose / delete ──
  addBtn.addEventListener('click', () => addTrack());
  function addTrack() {
    const t = { id: uid(), path:'', name:'', vol:1, el:null, gainNode:null, deckEl:null, vinylEl:null, angle:0 };
    tracks.push(t);
    renderTracks();
  }
  // start with one empty track
  addTrack();

  async function chooseFile(t) {
    const p = await ipcRenderer.invoke('open-audio-file');
    if (!p) return;
    t.path = p; t.name = p.split(/[\\/]/).pop();
    const el = new Audio(fileUrlR(p));
    el.preload = 'auto';
    el.volume = 1; // volume handled via gain node
    t.el = el;
    // wire into web audio for per-track gain + mixing
    const c = ensureCtx();
    try {
      t.srcNode = c.createMediaElementSource(el);
      t.gainNode = c.createGain();
      t.gainNode.gain.value = t.vol;
      t.srcNode.connect(t.gainNode).connect(c.destination);
    } catch(_) {}
    el.onloadedmetadata = () => { durEl.textContent = fmt(totalDur()); exportBtn.disabled = false; renderTracks(); renderDecks(); };
    renderTracks(); renderDecks();
  }

  function deleteTrack(t) {
    try { t.el && t.el.pause(); } catch(_){}
    tracks = tracks.filter(x => x !== t);
    if (!tracks.length) addTrack();
    exportBtn.disabled = !tracks.some(x=>x.path);
    renderTracks(); renderDecks();
    durEl.textContent = fmt(totalDur());
  }

  // ── Render track rows ──
  function renderTracks() {
    tracksWrap.innerHTML = '';
    tracks.forEach((t, i) => {
      const row = document.createElement('div');
      row.className = 'rmx-track';
      row.innerHTML =
        `<div class="rmx-track-num">${i+1}</div>` +
        `<div class="rmx-track-main">` +
          `<div class="rmx-track-name ${t.path?'':'empty'}">${t.path?escHtml(t.name):'No file chosen'}</div>` +
          `<div class="rmx-seg ${t.path?'':'empty'}"><div class="rmx-seg-fill"></div></div>` +
        `</div>` +
        (t.path
          ? `<div class="rmx-track-vol"><span style="font-size:11px;color:var(--text3)">VOL</span><input type="range" class="mov-vol-slider rmx-vol" min="0" max="150" value="${Math.round(t.vol*100)}"><span class="rmx-vol-num">${Math.round(t.vol*100)}%</span></div>`
          : `<button class="rmx-choose-btn"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>Choose Audio</button>`) +
        `<button class="rmx-track-del" title="Remove">✕</button>`;
      // wire
      const chooseB = row.querySelector('.rmx-choose-btn');
      if (chooseB) chooseB.addEventListener('click', () => chooseFile(t));
      const volS = row.querySelector('.rmx-vol');
      if (volS) volS.addEventListener('input', () => {
        t.vol = (+volS.value)/100;
        if (t.gainNode) t.gainNode.gain.value = t.vol;
        row.querySelector('.rmx-vol-num').textContent = volS.value+'%';
      });
      row.querySelector('.rmx-track-del').addEventListener('click', () => deleteTrack(t));
      t._segFill = row.querySelector('.rmx-seg-fill');
      tracksWrap.appendChild(row);
    });
  }

  // ── Render vinyl decks ──
  function renderDecks() {
    decksWrap.innerHTML = '';
    tracks.filter(t=>t.path).forEach(t => {
      const deck = document.createElement('div');
      deck.className = 'rmx-deck';
      deck.innerHTML =
        `<div class="rmx-vinyl"></div>` +
        `<div class="rmx-deck-name">${escHtml(t.name)}</div>` +
        `<div class="rmx-deck-hint">drag to scratch</div>`;
      const vinyl = deck.querySelector('.rmx-vinyl');
      t.deckEl = deck; t.vinylEl = vinyl;
      wireScratch(t, vinyl);
      decksWrap.appendChild(deck);
    });
  }

  // ── Spin + scratch ──
  // Dragging rotates the record: rotation delta → scrub the audio position and
  // bend playbackRate (forward = fast-fwd/pitch up, back = rewind/whoosh).
  function wireScratch(t, vinyl) {
    let dragging = false, lastAngle = 0, lastX = 0, lastY = 0, lastT = 0, wasPlaying = false;
    function center(){ const r = vinyl.getBoundingClientRect(); return { x: r.left+r.width/2, y: r.top+r.height/2 }; }
    vinyl.addEventListener('mousedown', e => {
      e.preventDefault();
      dragging = true; t.scratching = true; wasPlaying = playing;
      const c = center();
      lastAngle = Math.atan2(e.clientY-c.y, e.clientX-c.x);
      lastT = performance.now();
      if (t.el) { t.el.play().catch(()=>{}); } // needs to be playing to hear the scrub
      const mv = ev => {
        const cc = center();
        const a = Math.atan2(ev.clientY-cc.y, ev.clientX-cc.x);
        let da = a - lastAngle;
        if (da > Math.PI) da -= 2*Math.PI; if (da < -Math.PI) da += 2*Math.PI;
        lastAngle = a;
        const now = performance.now(); const dt = Math.max(1, now-lastT)/1000; lastT = now;
        t.angle += da * 180/Math.PI;
        vinyl.style.transform = `rotate(${t.angle}deg)`;
        // angular velocity (rev/sec). one full drag revolution ≈ move ~4s of audio
        const revPerSec = (da/(2*Math.PI))/dt;
        const scrub = revPerSec * 4; // seconds of audio per revolution/sec
        if (t.el && isFinite(t.el.duration)) {
          let nt = t.el.currentTime + scrub*dt* (1); // integrate
          nt = Math.max(0, Math.min(t.el.duration-0.05, t.el.currentTime + scrub*0.25));
          try { t.el.currentTime = nt; } catch(_){}
          // pitch bend: map scrub speed to playbackRate (reverse feel via pitch dip)
          const rate = Math.max(0.25, Math.min(3, 1 + scrub*0.4));
          try { t.el.playbackRate = rate; } catch(_){}
        }
      };
      const up = () => {
        document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up);
        dragging = false; t.scratching = false;
        if (t.el) { try { t.el.playbackRate = 1; } catch(_){} if (!wasPlaying) t.el.pause(); }
      };
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
  }

  // ── Transport ──
  playBtn.addEventListener('click', () => { if(playing) pauseAll(); else playAll(); });
  function playAll() {
    if (!tracks.some(t=>t.path)) return;
    ensureCtx();
    playing = true;
    document.getElementById('page-remixer').classList.add('playing');
    tracks.forEach(t => { if(t.el){ t.el.playbackRate=1; t.el.play().catch(()=>{}); } });
  }
  function pauseAll() {
    playing = false;
    document.getElementById('page-remixer').classList.remove('playing');
    tracks.forEach(t => { if(t.el) t.el.pause(); });
  }

  // spin + progress loop
  function loop() {
    const td = totalDur();
    let cur = 0;
    tracks.forEach(t => {
      if (!t.el) return;
      cur = Math.max(cur, t.el.currentTime||0);
      // spin the vinyl while playing (and it already rotates while scratching)
      if (t.vinylEl && !t.scratching && (playing && !t.el.paused)) {
        t.angle += 2.2;               // ~33rpm-ish visual
        t.vinylEl.style.transform = `rotate(${t.angle}deg)`;
      }
      if (t._segFill && isFinite(t.el.duration) && t.el.duration>0) {
        t._segFill.style.width = ((t.el.currentTime/t.el.duration)*100)+'%';
      }
    });
    if (playing && td>0 && cur>=td-0.05) pauseAll();
    curEl.textContent = fmt(cur);
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  // ── Export ──
  ipcRenderer.removeAllListeners && ipcRenderer.removeAllListeners('remix-progress');
  ipcRenderer.on('remix-progress', (e, pct) => { progFill.style.width=pct+'%'; progLabel.textContent = pct>=100?'Finalizing…':('Mixing… '+pct+'%'); });

  exportBtn.addEventListener('click', async () => {
    const used = tracks.filter(t=>t.path);
    if (!used.length) return;
    pauseAll();
    exportBtn.disabled = true; progress.classList.remove('hidden'); progFill.style.width='0%'; progLabel.textContent='Mixing… 0%';
    try {
      const res = await ipcRenderer.invoke('remix-mix', {
        tracks: used.map(t => ({ path: t.path, vol: t.vol })),
        outName: 'remix',
      });
      progFill.style.width='100%'; progLabel.textContent='Done! ✓';
      if (res && res.filePath) await ipcRenderer.invoke('show-in-folder', res.filePath);
    } catch (err) { progLabel.textContent='Failed'; alert('Remix export failed: '+(err.message||err)); }
    finally { setTimeout(()=>{ progress.classList.add('hidden'); exportBtn.disabled=false; }, 1600); }
  });
})();

// ─── One Song Maker (under Music Remixer): one base track + N draggable/
// trimmable overlay clips, timeline-positioned. Same drag-body-to-move /
// drag-edge-to-trim interaction as the Video Editor's music track. ──────
(function initOneSongMaker() {
  const addBaseBtn  = document.getElementById('osmAddBaseBtn');
  const addClipBtn  = document.getElementById('osmAddClipBtn');
  const baseTrack   = document.getElementById('osmBaseTrack');
  const baseHint    = document.getElementById('osmBaseHint');
  const baseLabel   = document.getElementById('osmBaseLabel');
  const clipRows    = document.getElementById('osmClipRows');
  const labelsWrap  = document.getElementById('osmLabels');
  const scrollWrap  = document.getElementById('osmScroll');
  const scrollInner = document.getElementById('osmScrollInner');
  const playhead    = document.getElementById('osmPlayhead');
  const playBtn     = document.getElementById('osmPlayBtn');
  const curEl       = document.getElementById('osmCur');
  const durEl       = document.getElementById('osmDur');
  const exportBtn   = document.getElementById('osmExportBtn');
  const progress    = document.getElementById('osmProgress');
  const progFill    = document.getElementById('osmProgressFill');
  const progLabel   = document.getElementById('osmProgressLabel');
  const zoomInBtn   = document.getElementById('osmZoomIn');
  const zoomOutBtn  = document.getElementById('osmZoomOut');
  if (!addBaseBtn) return;

  const fileUrl = p => 'file:///' + p.replace(/\\/g, '/').replace(/ /g, '%20');
  function fmt(t) { if (!isFinite(t) || t < 0) t = 0; const m = Math.floor(t / 60), s = Math.floor(t % 60); return m + ':' + String(s).padStart(2, '0'); }
  let _idc = 0; const uid = () => 'osm' + (++_idc);

  // base: { path, name, dur, el, placeAt, vol } | null — draggable like a clip,
  // just with no trim handles (its own full length always plays).
  let base = null;
  // clips: overlay clips laid over the base timeline.
  // {id, path, name, fullDur, placeAt, trimStart, clipDur, el, row, vol}
  let clips = [];

  // Song length = however far the longest thing goes — the base track (wherever
  // it's been dragged to), OR any overlay clip that runs past it.
  function totalDur() {
    let d = base ? ((base.placeAt || 0) + (base.dur || 0)) : 0;
    clips.forEach(c => { d = Math.max(d, c.placeAt + c.clipDur); });
    return d;
  }

  // ── Timeline zoom (same zoomPps-is-the-source-of-truth pattern as the Video
  // Editor's timeline) — zoom out to see the ends of even long clips, zoom in
  // to place things precisely. Buttons live beside "Add Audio" in the topbar. ──
  let zoomPps = 0; // px/sec (0 = not yet initialized)
  const ZOOM_MAX = 300;
  const ZOOM_STEP = 1.5;
  function viewportW() { return Math.max(80, scrollWrap.clientWidth); }
  function fitPps() { return viewportW() / Math.max(0.1, totalDur()); }
  // floor: zoomed all the way out still leaves the whole song only ~40% of the
  // view, so there's room to see past the last clip's end at any zoom level.
  function zoomMin() { return Math.max(0.05, fitPps() * 0.4); }
  function trackWidth() { return Math.max(viewportW(), totalDur() * zoomPps); }
  function timeToX(t) { return t * zoomPps; }
  function xToTime(x) { return x / zoomPps; }
  function applyZoom() {
    scrollInner.style.setProperty('--tl-w', trackWidth() + 'px');
    if (zoomInBtn)  zoomInBtn.disabled  = zoomPps >= ZOOM_MAX - 0.5;
    if (zoomOutBtn) zoomOutBtn.disabled = zoomPps <= zoomMin() + 0.001;
  }
  function setZoom(pps) {
    zoomPps = Math.max(zoomMin(), Math.min(ZOOM_MAX, pps));
    applyZoom();
    renderBaseTrack(); renderClipRows();
    updatePlayhead();
  }
  function fitZoom() { setZoom(fitPps()); }
  if (zoomInBtn)  zoomInBtn.addEventListener('click', () => setZoom(zoomPps * ZOOM_STEP));
  if (zoomOutBtn) zoomOutBtn.addEventListener('click', () => setZoom(zoomPps / ZOOM_STEP));

  // ── Add Base Audio ──
  addBaseBtn.addEventListener('click', async () => {
    const p = await ipcRenderer.invoke('open-audio-file');
    if (!p) return;
    try { if (base && base.el) base.el.pause(); } catch (_) {}
    const el = new Audio(fileUrl(p));
    el.preload = 'auto';
    el.onloadedmetadata = () => {
      base = { path: p, name: p.split(/[\\/]/).pop(), dur: el.duration || 0, el, placeAt: 0, vol: 1 };
      baseHint.style.display = 'none';
      addClipBtn.disabled = false;
      exportBtn.disabled = false;
      durEl.textContent = fmt(totalDur());
      fitZoom(); // (re)computes zoomPps for the new duration and re-renders everything
    };
  });

  // Builds the "name + volume slider" markup shared by the base row's label
  // and every overlay clip's label in the gutter to their left.
  function buildVolBlock(name, vol, onChange) {
    const wrap = document.createElement('div');
    wrap.style.width = '100%';
    wrap.innerHTML =
      `<div class="mov-clip-name" style="text-align:right;">${escHtml(name)}</div>` +
      `<div class="osm-vol-row">` +
        `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>` +
        `<input type="range" class="osm-vol-slider" min="0" max="150" value="${Math.round(vol * 100)}">` +
      `</div>`;
    wrap.querySelector('.osm-vol-slider').addEventListener('input', e => onChange((+e.target.value) / 100));
    return wrap;
  }

  function renderBaseTrack() {
    [...baseTrack.querySelectorAll('.mov-clip')].forEach(n => n.remove());
    baseLabel.innerHTML = '';
    if (!base) { baseLabel.textContent = 'Base'; return; }

    baseLabel.appendChild(buildVolBlock(base.name, base.vol, v => { base.vol = v; base.el.volume = Math.min(1.5, v); }));

    const el = document.createElement('div');
    el.className = 'mov-clip mov-clip--osm-base';
    el.style.left = timeToX(base.placeAt) + 'px';
    el.style.width = Math.max(20, timeToX(base.dur)) + 'px';
    el.innerHTML =
      `<span class="mov-clip-name">${escHtml(base.name)}</span>` +
      `<button class="mov-clip-del" title="Remove base audio">✕</button>`;
    el.querySelector('.mov-clip-del').addEventListener('click', e => {
      e.stopPropagation();
      try { base.el.pause(); } catch (_) {}
      base = null;
      clips.forEach(c => { try { c.el.pause(); } catch (_) {} });
      clips = [];
      addClipBtn.disabled = true;
      exportBtn.disabled = true;
      baseHint.style.display = '';
      durEl.textContent = fmt(0);
      renderBaseTrack();
      renderClipRows();
    });

    // Drag the base track itself to reposition it (own full length always
    // plays — no trim handles, just move-the-whole-thing like the clips' body-drag).
    el.addEventListener('mousedown', e => {
      if (e.target.closest('.mov-clip-del')) return;
      e.preventDefault();
      const startX = e.clientX, sPlace = base.placeAt;
      let dragging = false;
      function mv(ev) {
        if (!dragging && Math.abs(ev.clientX - startX) < 3) return;
        if (!dragging) { dragging = true; el.classList.add('is-dragging'); }
        const dt = xToTime(ev.clientX - startX);
        base.placeAt = Math.max(0, sPlace + dt);
        el.style.left = timeToX(base.placeAt) + 'px';
        growTimelineIfNeeded();
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); el.classList.remove('is-dragging'); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });

    baseTrack.appendChild(el);
  }

  // ── Add Audio (overlay clip, its own row, draggable + trimmable) ──
  addClipBtn.addEventListener('click', async () => {
    if (!base) return;
    const p = await ipcRenderer.invoke('open-audio-file');
    if (!p) return;
    const el = new Audio(fileUrl(p));
    el.preload = 'auto';
    el.onloadedmetadata = () => {
      const dur = el.duration || 0;
      const initDur = Math.min(dur, totalDur());
      clips.push({ id: uid(), path: p, name: p.split(/[\\/]/).pop(),
                   fullDur: dur, placeAt: 0, trimStart: 0, clipDur: initDur, el, row: null, vol: 1 });
      renderClipRows();
    };
  });

  // Each overlay clip gets its own labeled row (mirrors the Video Editor's
  // track-row / track-label layout, one pair per clip instead of one shared row).
  function renderClipRows() {
    labelsWrap.querySelectorAll('.osm-clip-label').forEach(n => n.remove());
    clipRows.innerHTML = '';
    clips.forEach((c, i) => {
      const label = document.createElement('span');
      label.className = 'mov-track-label osm-clip-label';
      label.appendChild(buildVolBlock('Clip ' + (i + 1), c.vol, v => { c.vol = v; c.el.volume = Math.min(1.5, v); }));
      labelsWrap.appendChild(label);

      const row = document.createElement('div');
      row.className = 'mov-track-row';
      const track = document.createElement('div');
      track.className = 'mov-track mov-track--music';
      row.appendChild(track);
      clipRows.appendChild(row);
      c.row = track;

      const el = document.createElement('div');
      el.className = 'mov-clip mov-clip--music';
      el.style.left  = timeToX(c.placeAt) + 'px';
      el.style.width = Math.max(20, timeToX(c.clipDur)) + 'px';
      el.innerHTML =
        `<div class="mov-handle mov-handle--l"></div>` +
        `<span class="mov-clip-name">${escHtml(c.name)}</span>` +
        `<button class="mov-clip-del" title="Remove audio">✕</button>` +
        `<div class="mov-handle mov-handle--r"></div>`;
      track.appendChild(el);
      wireClip(el, c);
    });
  }

  // Drag body to move (placeAt), drag left/right handles to trim — identical
  // interaction to the Video Editor's wireMusicClip().
  function wireClip(el, c) {
    const lH = el.querySelector('.mov-handle--l');
    const rH = el.querySelector('.mov-handle--r');
    const del = el.querySelector('.mov-clip-del');

    del.addEventListener('click', e => {
      e.stopPropagation();
      try { c.el.pause(); } catch (_) {}
      clips.splice(clips.indexOf(c), 1);
      renderClipRows();
    });

    el.addEventListener('mousedown', e => {
      if (e.target === lH || e.target === rH || e.target === del) return;
      e.preventDefault();
      const startX = e.clientX, sPlace = c.placeAt;
      let dragging = false;
      function mv(ev) {
        if (!dragging && Math.abs(ev.clientX - startX) < 3) return;
        if (!dragging) { dragging = true; el.classList.add('is-dragging'); }
        const dt = xToTime(ev.clientX - startX);
        // no upper clamp — a clip is allowed to sit well past the base
        // track's end (or another clip's end); totalDur() grows to fit it.
        c.placeAt = Math.max(0, sPlace + dt);
        el.style.left = timeToX(c.placeAt) + 'px';
        growTimelineIfNeeded();
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); el.classList.remove('is-dragging'); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });

    lH.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, sTrim = c.trimStart, sDur = c.clipDur, sPlace = c.placeAt;
      function mv(ev) {
        const dt = xToTime(ev.clientX - startX);
        let nTrim = Math.max(0, sTrim + dt), delta = nTrim - sTrim, nDur = sDur - delta;
        if (nDur < 0.2) { nDur = 0.2; nTrim = sTrim + (sDur - 0.2); delta = nTrim - sTrim; }
        c.trimStart = nTrim; c.clipDur = nDur; c.placeAt = Math.max(0, sPlace + delta);
        el.style.left = timeToX(c.placeAt) + 'px'; el.style.width = Math.max(20, timeToX(c.clipDur)) + 'px';
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });

    rH.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, sDur = c.clipDur;
      function mv(ev) {
        const dt = xToTime(ev.clientX - startX);
        // no upper clamp against totalDur() here either — the source file's
        // own remaining length is the only real limit on how far it can trim.
        c.clipDur = Math.min(Math.max(0.2, sDur + dt), c.fullDur - c.trimStart);
        el.style.width = Math.max(20, timeToX(c.clipDur)) + 'px';
        growTimelineIfNeeded();
      }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
  }

  // While dragging/trimming a clip past the current visible width, keep the
  // scrollable timeline area (and duration label) growing to fit it live,
  // instead of only picking it up once the drag ends.
  function growTimelineIfNeeded() {
    applyZoom();
    durEl.textContent = fmt(totalDur());
  }

  window.addEventListener('resize', () => { renderBaseTrack(); renderClipRows(); });

  // ── Playback: base plays straight through; each overlay clip starts/stops
  // itself as the playhead crosses its [placeAt, placeAt+clipDur) window. ──
  let playing = false;
  let timelineT = 0, startWallT = 0, startTimelineT = 0;

  function updatePlayhead() {
    playhead.style.left = timeToX(timelineT) + 'px';
  }

  function play() {
    if (!base || playing) return;
    playing = true;
    playBtn.classList.add('playing');
    startWallT = performance.now(); startTimelineT = timelineT;
    base.el.volume = Math.min(1.5, base.vol);
    // base is gated to its own [placeAt, placeAt+dur) window too, same as
    // clips, now that it can be dragged away from t=0 — loop() below picks
    // it up on the very next tick either way, this just avoids a one-frame
    // silent gap before that if we're already inside its window right now.
    if (timelineT >= base.placeAt && timelineT < base.placeAt + base.dur) {
      base.el.currentTime = timelineT - base.placeAt;
      base.el.play().catch(() => {});
    }
  }
  function pause() {
    playing = false;
    playBtn.classList.remove('playing');
    try { base && base.el.pause(); } catch (_) {}
    clips.forEach(c => { try { c.el.pause(); } catch (_) {} });
  }
  playBtn.addEventListener('click', () => { playing ? pause() : play(); });

  function loop() {
    if (playing && base) {
      timelineT = startTimelineT + (performance.now() - startWallT) / 1000;
      if (timelineT >= totalDur()) {
        // reached the end — snap back to the start and pause, instead of
        // just freezing at the last frame
        pause();
        timelineT = 0;
      }
      // base track: only plays while the playhead is inside its own
      // [placeAt, placeAt+dur) window, same start/stop logic as overlay clips
      const baseInWindow = timelineT >= base.placeAt && timelineT < base.placeAt + base.dur;
      if (baseInWindow) {
        const wantT = timelineT - base.placeAt;
        if (base.el.paused) { base.el.currentTime = wantT; base.el.volume = Math.min(1.5, base.vol); base.el.play().catch(() => {}); }
        else if (Math.abs(base.el.currentTime - wantT) > 0.25) { base.el.currentTime = wantT; }
      } else if (!base.el.paused) {
        base.el.pause();
      }
      clips.forEach(c => {
        const inWindow = timelineT >= c.placeAt && timelineT < c.placeAt + c.clipDur;
        if (inWindow) {
          const wantT = c.trimStart + (timelineT - c.placeAt);
          if (c.el.paused) { c.el.currentTime = wantT; c.el.volume = Math.min(1.5, c.vol); c.el.play().catch(() => {}); }
          else if (Math.abs(c.el.currentTime - wantT) > 0.25) { c.el.currentTime = wantT; }
        } else if (!c.el.paused) {
          c.el.pause();
        }
      });
      curEl.textContent = fmt(timelineT);
      updatePlayhead();
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  // Seek to an absolute timeline position (used by both click-to-scrub and
  // dragging the white playhead line directly).
  function seekTo(t) {
    if (!base) return;
    timelineT = Math.max(0, Math.min(totalDur(), t));
    updatePlayhead(); curEl.textContent = fmt(timelineT);
    // re-anchor the wall-clock timer; loop() re-syncs base/clip currentTime
    // (respecting each one's own placeAt offset) on the very next frame.
    if (playing) { startWallT = performance.now(); startTimelineT = timelineT; }
  }

  // Click the base track to scrub the playhead
  baseTrack.addEventListener('mousedown', e => {
    if (e.target.closest('.mov-clip')) return;
    const rect = baseTrack.getBoundingClientRect();
    seekTo(xToTime(e.clientX - rect.left));
  });

  // Drag the white playhead line directly, from anywhere in the timeline
  playhead.addEventListener('mousedown', e => {
    if (!base) return;
    e.preventDefault(); e.stopPropagation();
    const rect = baseTrack.getBoundingClientRect();
    const mv = ev => seekTo(xToTime(ev.clientX - rect.left));
    const up = () => { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); };
    document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
  });

  // ── Export ──
  ipcRenderer.removeAllListeners && ipcRenderer.removeAllListeners('onesong-progress');
  ipcRenderer.on('onesong-progress', (e, pct) => {
    progFill.style.width = pct + '%';
    progLabel.textContent = pct >= 100 ? 'Finalizing…' : ('Mixing… ' + pct + '%');
  });

  exportBtn.addEventListener('click', async () => {
    if (!base) return;
    pause();
    exportBtn.disabled = true;
    progress.classList.remove('hidden'); progFill.style.width = '0%'; progLabel.textContent = 'Mixing… 0%';
    try {
      const res = await ipcRenderer.invoke('onesong-mix', {
        base: { path: base.path, placeAt: base.placeAt, vol: base.vol },
        clips: clips.map(c => ({ path: c.path, placeAt: c.placeAt, trimStart: c.trimStart, clipDur: c.clipDur, vol: c.vol })),
        outName: 'onesong',
      });
      progFill.style.width = '100%'; progLabel.textContent = 'Done! ✓';
      if (res && res.filePath) await ipcRenderer.invoke('show-in-folder', res.filePath);
    } catch (err) {
      progLabel.textContent = 'Failed';
      alert('Song export failed: ' + (err.message || err));
    } finally {
      setTimeout(() => { progress.classList.add('hidden'); exportBtn.disabled = false; }, 1600);
    }
  });
})();

// ─── Photo Editor ────────────────────────────────────────────
(function initPhotoEditor() {
  const stage      = document.getElementById('peStage');
  const emptyEl    = document.getElementById('peEmpty');
  const canvas     = document.getElementById('peCanvas');
  const textLayer  = document.getElementById('peTextLayer');
  const uploadBtn  = document.getElementById('peUploadBtn');
  const resetBtn   = document.getElementById('peResetBtn');
  const downloadBtn= document.getElementById('peDownloadBtn');
  const cropBox    = document.getElementById('peCropBox');
  const cropToggle = document.getElementById('peCropToggle');
  const cropApply  = document.getElementById('peCropApply');
  const addTextBtn = document.getElementById('peAddTextBtn');
  const textInput  = document.getElementById('peTextInput');
  const textColor  = document.getElementById('peTextColor');
  const textSize   = document.getElementById('peTextSize');
  const textOutline= document.getElementById('peTextOutline');
  const textFont   = document.getElementById('peTextFont');
  const textRot    = document.getElementById('peTextRot');
  const textRotVal = document.getElementById('peTextRotVal');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');

  const S = { // slider ids → {el, valEl, suffix}
    bright:   ['peBright','peBrightVal','%'],
    contrast: ['peContrast','peContrastVal','%'],
    sat:      ['peSat','peSatVal','%'],
    hue:      ['peHue','peHueVal','°'],
    sepia:    ['peSepia','peSepiaVal','%'],
    gray:     ['peGray','peGrayVal','%'],
    blur:     ['peBlur','peBlurVal','px'],
    opacity:  ['peOpacity','peOpacityVal','%'],
    vig:      ['peVig','peVigVal','%'],
    invert:   ['peInvert','peInvertVal','%'],
  };
  const el = {}; Object.keys(S).forEach(k => { el[k] = document.getElementById(S[k][0]); });

  let img = null;                       // the loaded Image (current, possibly cropped)
  let texts = [];                       // {id, text, color, size, outline, xN, yN, el}
  let _tid = 0;

  function vals() {
    return {
      bright:+el.bright.value, contrast:+el.contrast.value, sat:+el.sat.value, hue:+el.hue.value,
      sepia:+el.sepia.value, gray:+el.gray.value, blur:+el.blur.value, opacity:+el.opacity.value,
      vig:+el.vig.value, invert:+el.invert.value,
    };
  }
  function filterStr(v) {
    return `brightness(${v.bright}%) contrast(${v.contrast}%) saturate(${v.sat}%) `
         + `hue-rotate(${v.hue}deg) sepia(${v.sepia}%) grayscale(${v.gray}%) `
         + `invert(${v.invert}%) blur(${v.blur}px)`;
  }

  // live preview: CSS filter/opacity on the canvas element (instant)
  function applyLive() {
    const v = vals();
    canvas.style.filter = filterStr(v);
    canvas.style.opacity = (v.opacity/100).toString();
    // vignette drawn as a CSS radial overlay via box-shadow inset on a pseudo — do it on stage
    stage.style.setProperty('--pe-vig', (v.vig/100).toFixed(2));
    Object.keys(S).forEach(k => {
      const d = document.getElementById(S[k][1]);
      if (d) d.textContent = el[k].value + S[k][2];
    });
    updateVignette(v.vig);
  }

  // vignette overlay element
  let vigEl = null;
  function updateVignette(amt) {
    if (!vigEl) {
      vigEl = document.createElement('div');
      vigEl.style.cssText = 'position:absolute;pointer-events:none;z-index:3;';
      stage.appendChild(vigEl);
    }
    const r = canvas.getBoundingClientRect(); const sr = stage.getBoundingClientRect();
    vigEl.style.left = (r.left-sr.left)+'px'; vigEl.style.top = (r.top-sr.top)+'px';
    vigEl.style.width = r.width+'px'; vigEl.style.height = r.height+'px';
    const a = amt/100;
    vigEl.style.boxShadow = a>0 ? `inset 0 0 ${Math.round(r.width*0.5)}px ${Math.round(r.width*0.18*a)}px rgba(0,0,0,${(0.85*a).toFixed(2)})` : 'none';
  }

  Object.keys(S).forEach(k => el[k].addEventListener('input', applyLive));

  // ── Upload ──
  uploadBtn.addEventListener('click', async () => {
    const dataUri = await ipcRenderer.invoke('open-image-file');
    if (!dataUri) return;
    const im = new Image();
    im.onload = () => { im._orig = im; img = im; drawBase(); emptyEl.style.display='none'; canvas.classList.remove('hidden');
      [resetBtn,downloadBtn,addTextBtn,cropToggle].forEach(b=>b.disabled=false); applyLive(); };
    im.src = dataUri;
  });

  function drawBase() {
    if (!img) return;
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(img, 0, 0);
    requestAnimationFrame(() => { applyLive(); renderTexts(); });
  }

  // ── Reset ──
  const DEFAULTS = { bright:100, contrast:100, sat:100, hue:0, sepia:0, gray:0, blur:0, opacity:100, vig:0, invert:0 };
  resetBtn.addEventListener('click', () => {
    Object.keys(DEFAULTS).forEach(k => { el[k].value = DEFAULTS[k]; });
    texts = []; renderTexts();
    if (img && img._orig) img = img._orig;   // undo crop
    drawBase(); applyLive();
  });

  // ── Text ──
  let selectedText = null;   // the text box currently clicked/selected
  // point the sidebar text controls at whichever text is selected
  function syncTextControls() {
    const t = selectedText;
    if (!t) return;
    if (textFont)  textFont.value  = t.font || 'Impact, sans-serif';
    if (textSize)  textSize.value  = t.size;
    if (textColor) textColor.value = t.color;
    if (textOutline) textOutline.checked = !!t.outline;
    if (textRot)   textRot.value   = t.rot || 0;
    if (textRotVal) textRotVal.textContent = (t.rot || 0) + '°';
  }
  function selectText(t) { selectedText = t; syncTextControls(); renderTexts(); }

  addTextBtn.addEventListener('click', () => {
    const txt = textInput.value.trim() || 'Text';
    const t = { id:'t'+(++_tid), text:txt, color:textColor.value, size:+textSize.value,
                outline:textOutline.checked, font:(textFont?textFont.value:'Impact, sans-serif'),
                xN:0.5, yN:0.5, rot:(textRot?+textRot.value:0) };
    texts.push(t); selectText(t); textInput.value='';
  });

  // ── live controls: edit whichever text is selected ──
  if (textFont) textFont.addEventListener('change', () => { if (selectedText) { selectedText.font = textFont.value; renderTexts(); } });
  if (textColor) textColor.addEventListener('input', () => { if (selectedText) { selectedText.color = textColor.value; renderTexts(); } });
  if (textSize) textSize.addEventListener('input', () => { if (selectedText) { selectedText.size = +textSize.value; renderTexts(); } });
  if (textOutline) textOutline.addEventListener('change', () => { if (selectedText) { selectedText.outline = textOutline.checked; renderTexts(); } });
  if (textRot) textRot.addEventListener('input', () => {
    if (textRotVal) textRotVal.textContent = textRot.value + '°';
    if (selectedText) { selectedText.rot = +textRot.value; renderTexts(); }
  });
  function renderTexts() {
    textLayer.innerHTML='';
    const r = canvas.getBoundingClientRect(); const sr = stage.getBoundingClientRect();
    texts.forEach(t => {
      if (t.rot == null) t.rot = 0;
      const b = document.createElement('div');
      b.className='pe-text-box' + (selectedText===t ? ' is-selected' : '');
      const scale = (canvas.clientWidth||canvas.width)/canvas.width;
      b.style.left=(t.xN*100)+'%'; b.style.top=(t.yN*100)+'%';
      b.style.transform=`translate(-50%,-50%) rotate(${t.rot}deg)`;
      b.style.fontFamily=(t.font || 'Impact, sans-serif'); b.style.fontWeight='700';
      b.style.fontSize=(t.size*scale)+'px'; b.style.color=t.color;
      b.style.textShadow = t.outline ? '0 0 2px #000,1px 1px 2px #000,-1px -1px 2px #000,1px -1px 2px #000,-1px 1px 2px #000' : 'none';
      b.textContent=t.text;
      const del=document.createElement('button'); del.className='pe-text-del'; del.textContent='✕';
      del.addEventListener('mousedown',e=>e.stopPropagation());
      del.addEventListener('click',e=>{e.stopPropagation(); texts=texts.filter(x=>x!==t); if(selectedText===t) selectedText=null; renderTexts();});
      b.appendChild(del);
      // rotate handle — drag it around the box center to spin the text (free/smooth)
      const rot=document.createElement('div'); rot.className='pe-text-rot'; rot.title='Drag to rotate';
      rot.addEventListener('mousedown', e => {
        e.preventDefault(); e.stopPropagation();
        selectText(t);
        const bx = b.getBoundingClientRect();
        const cx = bx.left + bx.width/2, cy = bx.top + bx.height/2;
        const mv=ev=>{
          let deg = Math.atan2(ev.clientY-cy, ev.clientX-cx) * 180/Math.PI + 90; // handle sits above center
          deg = ((deg + 180) % 360 + 360) % 360 - 180;   // normalize to -180..180
          t.rot = Math.round(deg);
          b.style.transform=`translate(-50%,-50%) rotate(${t.rot}deg)`;
          if (textRot) textRot.value = t.rot; if (textRotVal) textRotVal.textContent = t.rot + '°';
        };
        const up=()=>{document.removeEventListener('mousemove',mv);document.removeEventListener('mouseup',up);};
        document.addEventListener('mousemove',mv);document.addEventListener('mouseup',up);
      });
      b.appendChild(rot);
      b.addEventListener('mousedown', e => {
        if(e.target===del || e.target===rot) return; e.preventDefault();
        if (selectedText!==t) selectText(t);   // select on click (syncs the controls)
        const rect = canvas.getBoundingClientRect();
        const mv=ev=>{ t.xN=Math.max(0,Math.min(1,(ev.clientX-rect.left)/rect.width)); t.yN=Math.max(0,Math.min(1,(ev.clientY-rect.top)/rect.height)); b.style.left=(t.xN*100)+'%'; b.style.top=(t.yN*100)+'%'; };
        const up=()=>{document.removeEventListener('mousemove',mv);document.removeEventListener('mouseup',up);};
        document.addEventListener('mousemove',mv);document.addEventListener('mouseup',up);
      });
      textLayer.appendChild(b);
    });
    // position text layer over the canvas exactly
    const cr = canvas.getBoundingClientRect();
    textLayer.style.left=(cr.left-sr.left)+'px'; textLayer.style.top=(cr.top-sr.top)+'px';
    textLayer.style.width=cr.width+'px'; textLayer.style.height=cr.height+'px';
    textLayer.style.right='auto'; textLayer.style.bottom='auto';
  }

  // click the image (not a text box) to deselect → hides the outline + rotate handle
  canvas.addEventListener('mousedown', () => { if (selectedText) { selectedText = null; renderTexts(); } });

  // ── Crop ──
  let cropping=false;
  cropToggle.addEventListener('click', () => {
    cropping=true; cropToggle.classList.add('hidden'); cropApply.classList.remove('hidden');
    const cr=canvas.getBoundingClientRect(), sr=stage.getBoundingClientRect();
    const w=cr.width*0.6, h=cr.height*0.6;
    cropBox.style.left=(cr.left-sr.left+cr.width*0.2)+'px'; cropBox.style.top=(cr.top-sr.top+cr.height*0.2)+'px';
    cropBox.style.width=w+'px'; cropBox.style.height=h+'px';
    cropBox.classList.remove('hidden');
    wireCropDrag();
  });
  function wireCropDrag() {
    // move box
    cropBox.onmousedown = e => {
      if (e.target.classList.contains('pe-crop-h')) return;
      e.preventDefault();
      const sx=e.clientX, sy=e.clientY, ol=parseFloat(cropBox.style.left), ot=parseFloat(cropBox.style.top);
      const mv=ev=>{ cropBox.style.left=(ol+ev.clientX-sx)+'px'; cropBox.style.top=(ot+ev.clientY-sy)+'px'; };
      const up=()=>{document.removeEventListener('mousemove',mv);document.removeEventListener('mouseup',up);};
      document.addEventListener('mousemove',mv);document.addEventListener('mouseup',up);
    };
    // resize via SE handle (simple)
    cropBox.querySelector('.pe-crop-se').onmousedown = e => {
      e.preventDefault(); e.stopPropagation();
      const sx=e.clientX, sy=e.clientY, ow=cropBox.offsetWidth, oh=cropBox.offsetHeight;
      const mv=ev=>{ cropBox.style.width=Math.max(30,ow+ev.clientX-sx)+'px'; cropBox.style.height=Math.max(30,oh+ev.clientY-sy)+'px'; };
      const up=()=>{document.removeEventListener('mousemove',mv);document.removeEventListener('mouseup',up);};
      document.addEventListener('mousemove',mv);document.addEventListener('mouseup',up);
    };
  }
  cropApply.addEventListener('click', () => {
    if (!img) return;
    const cr=canvas.getBoundingClientRect(), br=cropBox.getBoundingClientRect();
    const scale = canvas.width/cr.width;
    const sx=Math.max(0,(br.left-cr.left)*scale), sy=Math.max(0,(br.top-cr.top)*scale);
    const sw=Math.min(canvas.width-sx, br.width*scale), sh=Math.min(canvas.height-sy, br.height*scale);
    const tmp=document.createElement('canvas'); tmp.width=sw; tmp.height=sh;
    tmp.getContext('2d').drawImage(canvas, sx,sy,sw,sh, 0,0,sw,sh);
    const orig = img._orig || img;
    const nim=new Image();
    nim.onload=()=>{ nim._orig = orig; img=nim; drawBase(); };
    nim.src=tmp.toDataURL('image/png');
    cropping=false; cropBox.classList.add('hidden'); cropApply.classList.add('hidden'); cropToggle.classList.remove('hidden');
  });

  // reposition overlays if window resizes
  window.addEventListener('resize', () => { if(img){ applyLive(); renderTexts(); } });
  document.querySelector('.nav-item[data-tab="photo"]').addEventListener('click', () => { if(img){ setTimeout(()=>{applyLive();renderTexts();},50); } });

  // ── Download ──
  downloadBtn.addEventListener('click', async () => {
    if (!img) return;
    const v = vals();
    const out=document.createElement('canvas'); out.width=canvas.width; out.height=canvas.height;
    const octx=out.getContext('2d');
    octx.globalAlpha = v.opacity/100;
    octx.filter = filterStr(v);
    octx.drawImage(canvas, 0, 0);
    octx.filter='none'; octx.globalAlpha=1;
    // vignette
    if (v.vig>0) {
      const g=octx.createRadialGradient(out.width/2,out.height/2,out.width*0.2, out.width/2,out.height/2,out.width*0.72);
      g.addColorStop(0,'rgba(0,0,0,0)'); g.addColorStop(1,`rgba(0,0,0,${(0.9*v.vig/100).toFixed(2)})`);
      octx.fillStyle=g; octx.fillRect(0,0,out.width,out.height);
    }
    // texts (scale from display to real px, with rotation about the text center)
    texts.forEach(t => {
      octx.save();
      octx.font = `700 ${t.size}px ${t.font || 'Impact, sans-serif'}`;
      octx.textAlign='center'; octx.textBaseline='middle';
      const x=t.xN*out.width, y=t.yN*out.height;
      octx.translate(x, y);
      if (t.rot) octx.rotate(t.rot * Math.PI/180);
      if (t.outline){ octx.lineWidth=Math.max(2,t.size/16); octx.strokeStyle='#000'; octx.strokeText(t.text,0,0); }
      octx.fillStyle=t.color; octx.fillText(t.text,0,0);
      octx.restore();
    });
    const dataUrl = out.toDataURL('image/png');
    const buf = Uint8Array.from(atob(dataUrl.split(',')[1]), c=>c.charCodeAt(0));
    try {
      const saved = await ipcRenderer.invoke('save-photo', { buffer: buf.buffer });
      if (saved) { await ipcRenderer.invoke('show-in-folder', saved); setStatus('Photo saved'); }
    } catch(e){ alert('Save failed: '+(e.message||e)); }
  });
})();

// ─── Screen Recording ────────────────────────────────────────
(function initRecording() {
  const srcSel    = document.getElementById('recSource');
  const audioChk  = document.getElementById('recAudio');
  const startBtn  = document.getElementById('recStartBtn');
  const btnLabel  = document.getElementById('recBtnLabel');
  const timerEl   = document.getElementById('recTimer');
  const live      = document.getElementById('recLive');
  const liveEmpty = document.getElementById('recLiveEmpty');
  const tabs      = document.querySelectorAll('.rec-tab');
  const panelRec  = document.getElementById('recPanelRecord');
  const panelLib  = document.getElementById('recPanelLibrary');
  const grid      = document.getElementById('recGrid');
  const libEmpty  = document.getElementById('recLibEmpty');
  if (!startBtn) return;

  // edit overlay refs
  const editModal = document.getElementById('recEditModal');
  const editClose = document.getElementById('recEditClose');
  const editVideo = document.getElementById('recEditVideo');
  const editStage = document.getElementById('recEditStage');
  const cropBox   = document.getElementById('recCropBox');
  const trimTrack = document.getElementById('recTrimTrack');
  const trimRange = document.getElementById('recTrimRange');
  const trimL     = document.getElementById('recTrimL');
  const trimR     = document.getElementById('recTrimR');
  const trimPlay  = document.getElementById('recTrimPlay');
  const trimReadout = document.getElementById('recTrimReadout');
  const nameInput = document.getElementById('recName');
  const modeBtns  = document.querySelectorAll('.rec-mode');
  const editProg  = document.getElementById('recEditProgress');
  const editProgFill = document.getElementById('recEditProgFill');
  const editProgLabel= document.getElementById('recEditProgLabel');
  const saveBtn   = document.getElementById('recSaveBtn');
  const discardBtn= document.getElementById('recDiscard');
  const trimWrap  = document.getElementById('recTrimWrap');
  const trimTitle = document.getElementById('recTrimTitle');
  const confirmTrim = document.getElementById('recConfirmTrim');
  const confirmCut  = document.getElementById('recConfirmCut');
  const confirmCrop = document.getElementById('recConfirmCrop');
  const cropHint    = document.getElementById('recCropHint');
  const undoBtn     = document.getElementById('recUndo');
  const appliedTag  = document.getElementById('recApplied');

  const fileUrlR = p => 'file:///' + p.replace(/\\/g, '/').replace(/ /g, '%20');
  function fmt(t){ if(!isFinite(t)||t<0)t=0; const m=Math.floor(t/60),s=Math.floor(t%60); return m+':'+String(s).padStart(2,'0'); }

  let recorder = null, chunks = [], stream = null, recording = false, startTs = 0, timerInt = null;
  let recBlob = null, recDur = 0, savedWebmPath = null;
  let mode = 'trim', trimStart = 0, trimEnd = 0;
  let editingExisting = false; // true when re-editing a library file
  // working-video history. [0] = the original source; each confirmed edit pushes a
  // temp file. The preview always shows the top; Undo pops. Save finalizes the top.
  let editStack = [];       // [{path, temp:bool}]
  let tempFiles = [];       // temp files to clean up when the overlay closes

  // load screens on first visit
  let loaded = false;
  document.querySelector('.nav-item[data-tab="recording"]').addEventListener('click', async () => {
    if (loaded) return; loaded = true;
    try {
      const screens = await ipcRenderer.invoke('list-screens');
      srcSel.innerHTML = '';
      screens.forEach((s, i) => { const o = document.createElement('option'); o.value = s.id; o.textContent = s.name || ('Screen ' + (i+1)); srcSel.appendChild(o); });
      if (!screens.length) srcSel.innerHTML = '<option value="">No screens found</option>';
    } catch (e) { srcSel.innerHTML = '<option value="">Could not list screens</option>'; }
  });

  // ── tabs ──
  tabs.forEach(t => t.addEventListener('click', () => {
    tabs.forEach(x => x.classList.remove('active')); t.classList.add('active');
    const lib = t.dataset.rectab === 'library';
    panelLib.classList.toggle('hidden', !lib);
    panelRec.classList.toggle('hidden', lib);
    if (lib) loadLibrary();
  }));

  // ── start / stop recording ──
  startBtn.addEventListener('click', () => { if (recording) stopRec(); else startRec(); });

  async function startRec() {
    const sourceId = srcSel.value;
    if (!sourceId) { alert('Pick a monitor first.'); return; }
    try {
      const video = { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId, maxWidth: 3840, maxHeight: 2160, maxFrameRate: 60 } };
      const constraints = { video, audio: audioChk.checked ? { mandatory: { chromeMediaSource: 'desktop' } } : false };
      stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
      // audio loopback can fail on some setups — retry video-only
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId } } });
      } catch (e2) { alert('Could not start capture: ' + (e2.message || e2)); return; }
    }
    live.srcObject = stream; live.classList.add('on'); liveEmpty.style.display = 'none';
    live.play().catch(()=>{});
    chunks = [];
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus') ? 'video/webm;codecs=vp9,opus'
               : MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus') ? 'video/webm;codecs=vp8,opus' : 'video/webm';
    recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8000000 });
    recorder.ondataavailable = e => { if (e.data && e.data.size > 0) chunks.push(e.data); };
    recorder.onstop = onRecStop;
    recorder.start(250);
    recording = true; startTs = Date.now();
    startBtn.classList.add('recording'); btnLabel.textContent = 'Stop Recording';
    timerInt = setInterval(() => { timerEl.textContent = fmt((Date.now()-startTs)/1000); }, 250);
    // if the user stops sharing via the OS, stop cleanly
    stream.getVideoTracks()[0].addEventListener('ended', () => { if (recording) stopRec(); });
  }

  function stopRec() {
    recDur = (Date.now() - startTs) / 1000;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    if (stream) { stream.getTracks().forEach(t => t.stop()); }
    recording = false;
    clearInterval(timerInt); timerEl.textContent = '';
    startBtn.classList.remove('recording'); btnLabel.textContent = 'Start Recording';
    live.classList.remove('on'); live.srcObject = null; liveEmpty.style.display = '';
  }

  async function onRecStop() {
    recBlob = new Blob(chunks, { type: 'video/webm' });
    // save the raw webm so ffmpeg can edit it
    const buf = await recBlob.arrayBuffer();
    const res = await ipcRenderer.invoke('save-screenrec', { buffer: buf, name: 'recording' });
    savedWebmPath = res && res.filePath;
    openEdit();
  }

  // ── edit overlay ──
  // src can be null (use recBlob from a fresh recording) or {path,name} for re-editing
  function openEdit(src) {
    tempFiles = [];
    if (src && src.path) { editingExisting = true; savedWebmPath = src.path; editStack = [{ path: src.path, temp: false }]; editVideo.src = fileUrlR(src.path); nameInput.value = (src.name||'').replace(/\.[^.]+$/,''); }
    else { editingExisting = false; editStack = [{ path: savedWebmPath, temp: false }]; editVideo.src = URL.createObjectURL(recBlob); nameInput.value = ''; }
    mode = 'trim'; applyModeUI();
    cropBox.classList.add('hidden');
    appliedTag.classList.add('hidden');
    updateUndo();
    editVideo.onloadedmetadata = () => {
      recDur = isFinite(editVideo.duration) && editVideo.duration>0 ? editVideo.duration : recDur || 1;
      trimStart = 0; trimEnd = recDur;
      layoutTrim();
    };
    editModal.classList.remove('hidden');
  }
  function curPath(){ return editStack[editStack.length-1].path; }
  function updateUndo(){ undoBtn.classList.toggle('hidden', editStack.length <= 1); }

  function loadTop() {
    const top = editStack[editStack.length-1];
    editVideo.src = top.temp ? fileUrlR(top.path) : (editingExisting ? fileUrlR(top.path) : (editStack.length===1 ? URL.createObjectURL(recBlob) : fileUrlR(top.path)));
    editVideo.onloadedmetadata = () => { recDur = editVideo.duration||recDur; trimStart=0; trimEnd=recDur; layoutTrim(); };
    editVideo.load();
    updateUndo();
  }

  function closeEdit(){
    editModal.classList.add('hidden'); try{editVideo.pause();}catch(_){}
    tempFiles.forEach(f => ipcRenderer.invoke('delete-recording', f));
    tempFiles = [];
  }
  editClose.addEventListener('click', closeEdit);
  discardBtn.addEventListener('click', () => {
    // only delete a raw temp webm from a FRESH recording — never delete a saved library file
    if (!editingExisting && savedWebmPath) ipcRenderer.invoke('delete-recording', savedWebmPath);
    closeEdit();
  });

  undoBtn.addEventListener('click', () => {
    if (editStack.length <= 1) return;
    const popped = editStack.pop();
    if (popped.temp) { ipcRenderer.invoke('delete-recording', popped.path); tempFiles = tempFiles.filter(f=>f!==popped.path); }
    appliedTag.classList.add('hidden');
    loadTop();
  });

  // Run a confirmed op against the current working video, load the result into preview
  async function applyOp(opts, label) {
    confirmTrim.disabled = confirmCut.disabled = saveBtn.disabled = true;
    editProg.classList.remove('hidden'); editProgFill.style.width='0%'; editProgLabel.textContent='Applying… 0%';
    try {
      const res = await ipcRenderer.invoke('screenrec-edit', Object.assign({ inPath: curPath(), name: 'preview', temp: true }, opts));
      editStack.push({ path: res.filePath, temp: true });
      tempFiles.push(res.filePath);
      appliedTag.textContent = label; appliedTag.classList.remove('hidden');
      loadTop();
    } catch (err) { alert('Edit failed: ' + (err.message||err)); }
    finally { confirmTrim.disabled = confirmCut.disabled = saveBtn.disabled = false; setTimeout(()=>editProg.classList.add('hidden'), 500); }
  }
  // NOTE: intentionally do NOT close on outside click — prevents losing an edit in progress.

  // trim UI
  function layoutTrim() {
    const w = trimTrack.clientWidth || 1;
    trimRange.style.left = (trimStart/recDur*w) + 'px';
    trimRange.style.right = (w - trimEnd/recDur*w) + 'px';
    trimL.style.left = (trimStart/recDur*w - 6) + 'px';
    trimR.style.left = (trimEnd/recDur*w - 6) + 'px';
    trimReadout.textContent = fmt(trimStart) + ' – ' + fmt(trimEnd);
  }
  function dragHandle(handle, isLeft) {
    handle.addEventListener('mousedown', e => {
      e.preventDefault();
      const rect = trimTrack.getBoundingClientRect();
      const mv = ev => {
        let t = Math.max(0, Math.min(recDur, ((ev.clientX - rect.left)/rect.width)*recDur));
        if (isLeft) trimStart = Math.min(t, trimEnd - 0.2);
        else        trimEnd   = Math.max(t, trimStart + 0.2);
        layoutTrim();
        editVideo.currentTime = isLeft ? trimStart : trimEnd;
      };
      const up = () => { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); };
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
  }
  dragHandle(trimL, true); dragHandle(trimR, false);
  editVideo.addEventListener('timeupdate', () => {
    const w = trimTrack.clientWidth || 1;
    trimPlay.style.left = ((editVideo.currentTime||0)/recDur*w) + 'px';
  });
  window.addEventListener('resize', () => { if(!editModal.classList.contains('hidden')) layoutTrim(); });

  // mode buttons + per-mode UI
  function applyModeUI() {
    modeBtns.forEach(x => x.classList.toggle('active', x.dataset.mode === mode));
    trimWrap.style.display = (mode === 'crop') ? 'none' : '';
    cropHint.classList.toggle('hidden', mode !== 'crop');
    trimTrack.classList.toggle('cut', mode === 'cut');
    confirmTrim.classList.toggle('hidden', mode !== 'trim');
    confirmCut.classList.toggle('hidden', mode !== 'cut');
    confirmCrop.classList.toggle('hidden', mode !== 'crop');
    if (trimTitle) trimTitle.textContent = mode === 'cut'
      ? 'Cut Out — drag the red range to remove'
      : 'Trim — drag handles to keep this range';
    if (mode === 'crop') startCrop(); else cropBox.classList.add('hidden');
  }
  modeBtns.forEach(b => b.addEventListener('click', () => {
    mode = b.dataset.mode;
    applyModeUI();
  }));

  // confirm buttons — apply the edit to the WORKING VIDEO so the preview updates
  confirmTrim.addEventListener('click', () => {
    if (trimEnd - trimStart < 0.2) { alert('Select a range first.'); return; }
    applyOp({ mode: 'trim', trimStart, trimEnd }, '✓ Trimmed to ' + fmt(trimStart) + ' – ' + fmt(trimEnd));
  });
  confirmCut.addEventListener('click', () => {
    if (trimEnd - trimStart < 0.2) { alert('Select a range to cut first.'); return; }
    applyOp({ mode: 'cut', cutStart: trimStart, cutEnd: trimEnd }, '✓ Cut out ' + fmt(trimStart) + ' – ' + fmt(trimEnd));
  });
  confirmCrop.addEventListener('click', () => {
    const vr = editVideo.getBoundingClientRect();
    const scaleX = editVideo.videoWidth / vr.width, scaleY = editVideo.videoHeight / vr.height;
    const br = cropBox.getBoundingClientRect();
    const crop = {
      x: Math.max(0,(br.left - vr.left))*scaleX, y: Math.max(0,(br.top - vr.top))*scaleY,
      w: Math.min(br.width, vr.width)*scaleX,    h: Math.min(br.height, vr.height)*scaleY,
    };
    if (crop.w < 20 || crop.h < 20) { alert('Draw a crop box first.'); return; }
    applyOp({ mode: 'trim', trimStart: 0, trimEnd: 0, crop }, '✓ Cropped');
  });

  // crop box
  function startCrop() {
    const vr = editVideo.getBoundingClientRect(), sr = editStage.getBoundingClientRect();
    const w = vr.width*0.6, h = vr.height*0.6;
    cropBox.style.left = (vr.left-sr.left+vr.width*0.2)+'px';
    cropBox.style.top  = (vr.top-sr.top+vr.height*0.2)+'px';
    cropBox.style.width = w+'px'; cropBox.style.height = h+'px';
    cropBox.classList.remove('hidden');
    cropBox.onmousedown = e => {
      if (e.target.classList.contains('pe-crop-h')) return;
      e.preventDefault();
      const sx=e.clientX, sy=e.clientY, ol=parseFloat(cropBox.style.left), ot=parseFloat(cropBox.style.top);
      const mv=ev=>{ cropBox.style.left=(ol+ev.clientX-sx)+'px'; cropBox.style.top=(ot+ev.clientY-sy)+'px'; };
      const up=()=>{document.removeEventListener('mousemove',mv);document.removeEventListener('mouseup',up);};
      document.addEventListener('mousemove',mv);document.addEventListener('mouseup',up);
    };
    cropBox.querySelector('.pe-crop-se').onmousedown = e => {
      e.preventDefault(); e.stopPropagation();
      const sx=e.clientX, sy=e.clientY, ow=cropBox.offsetWidth, oh=cropBox.offsetHeight;
      const mv=ev=>{ cropBox.style.width=Math.max(40,ow+ev.clientX-sx)+'px'; cropBox.style.height=Math.max(40,oh+ev.clientY-sy)+'px'; };
      const up=()=>{document.removeEventListener('mousemove',mv);document.removeEventListener('mouseup',up);};
      document.addEventListener('mousemove',mv);document.addEventListener('mouseup',up);
    };
  }

  // save
  ipcRenderer.removeAllListeners && ipcRenderer.removeAllListeners('screenrec-progress');
  ipcRenderer.on('screenrec-progress', (e, pct) => { editProgFill.style.width = pct+'%'; editProgLabel.textContent = pct>=100?'Finalizing…':('Saving… '+pct+'%'); });

  saveBtn.addEventListener('click', async () => {
    const name = nameInput.value.trim() || 'recording';
    // all confirmed edits are already baked into the current working video (curPath).
    // finalize = re-encode the top into the library with the chosen name.
    saveBtn.disabled = true; editProg.classList.remove('hidden'); editProgFill.style.width='0%'; editProgLabel.textContent='Saving… 0%';
    try {
      await ipcRenderer.invoke('screenrec-edit', { inPath: curPath(), name, mode: 'trim', trimStart: 0, trimEnd: 0, crop: null, temp: false });
      editProgFill.style.width='100%'; editProgLabel.textContent='Done! ✓';
      // clean temp working files + the raw fresh webm (keep library originals)
      tempFiles.forEach(f => ipcRenderer.invoke('delete-recording', f)); tempFiles = [];
      if (!editingExisting && savedWebmPath) ipcRenderer.invoke('delete-recording', savedWebmPath);
      setTimeout(() => { editProg.classList.add('hidden'); saveBtn.disabled=false;
        editModal.classList.add('hidden'); try{editVideo.pause();}catch(_){}
        tabs.forEach(x=>x.classList.remove('active')); document.querySelector('.rec-tab[data-rectab="library"]').classList.add('active');
        panelLib.classList.remove('hidden'); panelRec.classList.add('hidden'); loadLibrary();
      }, 900);
    } catch (err) { editProgLabel.textContent='Failed'; alert('Save failed: '+(err.message||err)); saveBtn.disabled=false; }
  });

  // ── library ──
  async function loadLibrary() {
    let list = [];
    try { list = await ipcRenderer.invoke('list-recordings'); } catch(_){}
    // hide the raw temp webms that are still being edited? show all saved.
    grid.innerHTML = '';
    if (!list.length) { grid.appendChild(libEmpty); libEmpty.style.display=''; return; }
    list.forEach(r => {
      const card = document.createElement('div');
      card.className = 'rec-card';
      const kb = r.size > 1048576 ? (r.size/1048576).toFixed(1)+' MB' : Math.round(r.size/1024)+' KB';
      card.innerHTML =
        `<video src="${fileUrlR(r.path)}" preload="metadata" muted></video>` +
        `<div class="rec-card-body"><div class="rec-card-name" title="${escHtml(r.name)}">${escHtml(r.name)}</div>` +
        `<div class="rec-card-meta"><span>${kb}</span><span class="rec-card-acts">` +
        `<button class="edit" title="Edit">✏️</button>` +
        `<button class="fld" title="Show in folder">📂</button><button class="del" title="Delete">🗑</button></span></div></div>`;
      const vid = card.querySelector('video');
      vid.addEventListener('click', () => { if (vid.paused) vid.play(); else vid.pause(); });
      vid.addEventListener('mouseenter', () => { vid.muted=false; });
      card.querySelector('.edit').addEventListener('click', () => openEdit({ path: r.path, name: r.name }));
      card.querySelector('.fld').addEventListener('click', () => ipcRenderer.invoke('show-in-folder', r.path));
      card.querySelector('.del').addEventListener('click', async () => {
        if (confirm('Delete "'+r.name+'"?')) { await ipcRenderer.invoke('delete-recording', r.path); loadLibrary(); }
      });
      grid.appendChild(card);
    });
  }
})();

// ─── Extra Trolls — Raw XBL Party ────────────────────────────
(function initExtraTrolls() {
  const PARTY_BASE = 'https://party.xboxlive.com/serviceconfigs/7492BACA-C1B4-440D-A391-B7EF364A8D40/sessiontemplates/chat/sessions';
  const PROFILE_URL = 'https://profile.xboxlive.com/users/me/profile/settings?settings=Gamertag,Gamerscore,GameDisplayPicRaw';
  const SAVE_KEY_XB = 'xt_xbox_token';

  const xboxTokEl   = document.getElementById('xtXboxToken');
  const connectBtn  = document.getElementById('xtConnectBtn');
  const statusDot   = document.getElementById('xtStatusDot');
  const statusText  = document.getElementById('xtStatusText');
  const partyGrid   = document.getElementById('xtPartyGrid');
  const partyEmpty  = document.getElementById('xtPartyEmpty');
  const memberCount = document.getElementById('xtMemberCount');

  // Session state — populated on connect/refresh
  let _sessionId   = null;
  let _myXuid      = null;
  let _myConnId    = null;
  let _mySubId     = null;
  let _myEntityId  = null;
  let _myDeviceId  = null;
  let _allIndices  = [];  // for lock_in_party turn array
  let _lockedIndices = new Set(); // indices currently in properties.system.turn (locked in)
  let _partyClosed   = false;     // properties.system.joinRestriction !== 'none'

  // Restore saved token
  try { const t = localStorage.getItem(SAVE_KEY_XB); if (t) xboxTokEl.value = t; } catch (_) {}

  function setStatus(state, msg) {
    statusDot.className = 'xt-status-dot' + (state ? ' ' + state : '');
    statusText.textContent = msg;
  }
  function setButtonsBusy(busy) {
    document.querySelectorAll('.xt-action-btn').forEach(b => b.disabled = busy);
    connectBtn.disabled = busy;
  }
  function randHex(n) {
    return Array.from(crypto.getRandomValues(new Uint8Array(n)))
      .map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  }
  function msCV() { return randHex(4).toLowerCase() + '.' + Math.floor(Math.random() * 100); }

  // ── HMAC-SHA256 Signature for PUT calls ──────────────────
  async function makeSignature(authHeader, bodyStr) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw', enc.encode('xbox_sucks'),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    );
    const raw = await crypto.subtle.sign('HMAC', key, enc.encode(authHeader + bodyStr));
    return btoa(String.fromCharCode(...new Uint8Array(raw)));
  }

  // ── Base headers ─────────────────────────────────────────
  function baseHeaders(contractVer = 107, withBody = false) {
    const token = xboxTokEl.value.trim();
    const h = {
      'Authorization':        token,
      'x-xbl-contract-version': String(contractVer),
      'Accept':               'application/json',
      'Accept-Language':      'en-US',
      'MS-CV':                msCV(),
    };
    if (withBody) h['Content-Type'] = 'application/json';
    return h;
  }

  // ── Raw GET helper ────────────────────────────────────────
  async function xblGet(url, contractVer = 107) {
    const resp = await fetch(url, { headers: baseHeaders(contractVer) });
    if (!resp.ok) throw new Error(`GET ${resp.status}: ${resp.statusText}`);
    return resp.json();
  }

  // ── Raw PUT helper (auto-signs) ───────────────────────────
  async function xblPut(sessionId, payload) {
    const token   = xboxTokEl.value.trim();
    const url     = `${PARTY_BASE}/${sessionId}`;
    const bodyStr = JSON.stringify(payload);
    const sig     = await makeSignature(token, bodyStr);
    const headers = {
      ...baseHeaders(107, true),
      'Signature': sig,
    };
    const resp = await fetch(url, { method: 'PUT', headers, body: bodyStr });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => resp.statusText);
      throw new Error(`PUT ${resp.status}: ${txt}`);
    }
    return resp.status;
  }

  // ── Step 0: get own XUID from profile ────────────────────
  async function fetchMyXuid() {
    const data = await xblGet(PROFILE_URL, 2);
    const user = data.profileUsers?.[0];
    if (!user) throw new Error('Could not read profile. Check your Xbox token.');
    _myXuid = user.id;
    return user;
  }

  // ── Step 1: get session ID ────────────────────────────────
  async function fetchSessionId() {
    const url  = `${PARTY_BASE}?xuid=${_myXuid}&followed=true`;
    const data = await xblGet(url);
    const name = data.results?.[0]?.sessionRef?.name;
    if (!name) throw new Error('No active party session found for your account.');
    _sessionId = name.toUpperCase();
    return _sessionId;
  }

  // ── Step 2: read full session + extract MY IDs ───────────
  async function fetchSessionData() {
    const url  = `${PARTY_BASE}/${_sessionId}?nocommit=true&followed=true`;
    const data = await xblGet(url);

    const members = data.members || {};
    const hostXuid = data.properties?.system?.host;

    // Find our own member slot by XUID
    let mySlot = null;
    _allIndices = [];
    const memberList = [];

    for (const [key, m] of Object.entries(members)) {
      const xuid  = m.constants?.system?.xuid;
      const index = m.constants?.system?.index ?? parseInt(key);
      _allIndices.push(index);

      // Grab gamertag setting if present
      const gt = m.constants?.system?.gamertag || xuid;

      memberList.push({ xuid, index, isHost: xuid === hostXuid, gt, raw: m });

      if (xuid === _myXuid) {
        mySlot = m;
        _myConnId   = m.properties?.system?.connection   || randHex(16);
        _mySubId    = m.properties?.system?.subscription?.id || randHex(16);
        _myEntityId = m.properties?.custom?.bumblelion?.entityId || randHex(8);
        _myDeviceId = m.properties?.custom?.deviceId     || randHex(16);
      }
    }

    if (!mySlot) {
      // Fallback: generate fresh IDs
      _myConnId = _myConnId || randHex(16);
      _mySubId  = _mySubId  || randHex(16);
      _myEntityId = _myEntityId || randHex(8);
      _myDeviceId = _myDeviceId || randHex(16);
    }

    _allIndices.sort((a, b) => a - b);

    // Reflect real server state for the lock/close toggles — so re-opening the
    // app or hitting Refresh doesn't show "unlocked" while the party is
    // actually still locked from a previous session.
    const turnArr = Array.isArray(data.properties?.system?.turn) ? data.properties.system.turn : [];
    _lockedIndices = new Set(turnArr);
    const joinRestriction = data.properties?.system?.joinRestriction;
    _partyClosed = !!joinRestriction && joinRestriction !== 'none';
    syncLockUi();

    return { members: memberList, hostXuid, raw: data };
  }

  // ── Render party cards ────────────────────────────────────
  async function renderParty(memberList, hostXuid) {
    partyGrid.querySelectorAll('.xt-member-card').forEach(c => c.remove());
    partyEmpty.style.display = 'none';

    memberCount.textContent = memberList.length ? `(${memberList.length})` : '';
    if (!memberList.length) {
      partyEmpty.style.display = '';
      partyEmpty.textContent = 'No party members found.';
      return;
    }

    // Host always first (index 0), rest sorted by index
    memberList.sort((a, b) => {
      if (a.xuid === hostXuid) return -1;
      if (b.xuid === hostXuid) return  1;
      return (a.index ?? 99) - (b.index ?? 99);
    });

    // Fetch gamertags + pfps via profile batch POST
    let profileMap = {};
    try {
      const xuids = memberList.map(m => m.xuid).filter(Boolean);
      const resp  = await fetch(
        'https://profile.xboxlive.com/users/batch/profile/settings',
        {
          method: 'POST',
          headers: { ...baseHeaders(2, true) },
          body: JSON.stringify({
            userIds: xuids,
            settings: ['Gamertag', 'Gamerscore', 'GameDisplayPicRaw'],
          }),
        }
      );
      if (resp.ok) {
        const d = await resp.json();
        (d.profileUsers || []).forEach(u => {
          const get = id => u.settings?.find(s => s.id === id)?.value || '';
          profileMap[u.id] = {
            gt:  get('Gamertag')          || u.id,
            gs:  get('Gamerscore'),
            pic: get('GameDisplayPicRaw'),
          };
        });
      }
    } catch (_) {}

    memberList.forEach((m, i) => {
      const prof   = profileMap[m.xuid] || {};
      const gt     = prof.gt  || m.xuid;
      const pic    = prof.pic || '';
      const gs     = prof.gs  || '';
      const isHost = m.xuid === hostXuid;

      const isLocked = _lockedIndices.has(m.index);
      const card = document.createElement('div');
      card.className = 'xt-member-card' + (isHost ? ' is-host' : '');
      card.dataset.index = m.index;
      card.innerHTML = `
        <div class="xt-avatar-wrap">
          ${pic
            ? `<img class="xt-member-avatar" src="${escHtml(pic)}" alt="" />`
            : `<div class="xt-member-avatar xt-avatar-placeholder">${escHtml(gt.charAt(0).toUpperCase())}</div>`
          }
          ${isHost ? '<span class="xt-host-crown" title="Host">♛</span>' : ''}
        </div>
        <div class="xt-member-info">
          <div class="xt-member-gt">
            ${escHtml(gt)}
            ${isHost ? '<span class="xt-host-tag">HOST</span>' : ''}
          </div>
          ${gs ? `<div class="xt-member-meta">🎮 ${escHtml(gs)} GS</div>` : ''}
        </div>
        <button class="xt-member-lock${isLocked ? ' is-locked' : ''}" data-lock-index="${m.index}"
                title="${isLocked ? 'Unlock — let them leave' : 'Lock in — they can\'t leave'}">
          <svg class="xt-ic-locked" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/><line x1="12" y1="16" x2="12" y2="16.01"/></svg>
          <svg class="xt-ic-unlocked" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 8-4.9"/></svg>
        </button>`;
      partyGrid.appendChild(card);
    });
  }

  // ── Lock/Close UI sync — reflect _lockedIndices / _partyClosed onto the
  // Lock Party / Close Party buttons and every visible member card. ─────
  function syncLockUi() {
    const lockBtn  = document.getElementById('xtLockParty');
    const closeBtn = document.getElementById('xtCloseParty');
    if (lockBtn)  lockBtn.classList.toggle('is-on', _lockedIndices.size > 0 && _allIndices.length > 0 && _allIndices.every(i => _lockedIndices.has(i)));
    if (closeBtn) closeBtn.classList.toggle('is-on', _partyClosed);
    const lockLbl  = document.getElementById('xtLockPartyLabel');
    const closeLbl = document.getElementById('xtClosePartyLabel');
    if (lockLbl)  lockLbl.textContent  = lockBtn && lockBtn.classList.contains('is-on')  ? 'Unlock Party' : 'Lock Party';
    if (closeLbl) closeLbl.textContent = closeBtn && closeBtn.classList.contains('is-on') ? 'Open Party'  : 'Close Party';

    partyGrid.querySelectorAll('.xt-member-lock').forEach(btn => {
      const idx = parseInt(btn.dataset.lockIndex, 10);
      const locked = _lockedIndices.has(idx);
      btn.classList.toggle('is-locked', locked);
      btn.title = locked ? "Unlock — let them leave" : "Lock in — they can't leave";
    });
  }

  // Push the full current turn array with the standard "me" reassertion block
  // every write in this section uses (MPSD wants the operator's connection/
  // subscription re-sent alongside any property change). Returns whether the
  // write actually landed, so callers can roll back optimistic local state.
  async function pushTurnArray(label) {
    const ok = await doPut(label, () => ({
      properties: { system: { turn: Array.from(_lockedIndices) } },
      members: { me: { properties: {
        system: {
          active: true,
          connection: _myConnId,
          subscription: { changeTypes: ['everything'], id: _mySubId },
        },
        custom: {
          deviceId: _myDeviceId,
          isBroadcasting: false,
          simpleConnectionState: 2,
          voicesessionid: '!',
          bumblelion: { audioEnabled: true, bumblelionConnectionState: 2, entityId: _myEntityId },
          configuration: {
            version: '7.0.21678.1183',
            host: true,
            event: { on_leave: "['block']" },
          },
        },
      }}}
    }));
    syncLockUi();
    return ok;
  }

  // Click any member's lock icon → lock in / free just that one person.
  partyGrid.addEventListener('click', async e => {
    const btn = e.target.closest('.xt-member-lock');
    if (!btn || btn.disabled) return;
    const idx = parseInt(btn.dataset.lockIndex, 10);
    if (Number.isNaN(idx)) return;

    const wasLocked = _lockedIndices.has(idx);
    if (wasLocked) _lockedIndices.delete(idx); else _lockedIndices.add(idx);
    syncLockUi();   // optimistic — snaps back below if the write fails
    btn.disabled = true;
    const ok = await pushTurnArray(wasLocked ? 'Unlock member' : 'Lock in member');
    if (!ok) {
      if (wasLocked) _lockedIndices.add(idx); else _lockedIndices.delete(idx);
      syncLockUi();
    }
    btn.disabled = false;
  });

  // ── Lock Party (toggle: locks/unlocks EVERY current member) ──
  document.getElementById('xtLockParty').addEventListener('click', async () => {
    try { await ensureSession(); } catch (err) { setStatus('err', err.message); return; }
    const wasAllLocked = _allIndices.length > 0 && _allIndices.every(i => _lockedIndices.has(i));
    const prev = new Set(_lockedIndices);
    _lockedIndices = wasAllLocked ? new Set() : new Set(_allIndices);
    syncLockUi();
    const ok = await pushTurnArray(wasAllLocked ? 'Unlock Party' : 'Lock Party');
    if (!ok) { _lockedIndices = prev; syncLockUi(); }
  });

  // ── Close Party (toggle: blocks/allows new people joining) ───
  // This is the ordinary "closed party" privacy switch real Xbox clients
  // expose — it only sets joinRestriction, nothing about existing members'
  // voice/connection state is touched.
  document.getElementById('xtCloseParty').addEventListener('click', async () => {
    try { await ensureSession(); } catch (err) { setStatus('err', err.message); return; }
    const wasClosed = _partyClosed;
    _partyClosed = !wasClosed;
    syncLockUi();
    const ok = await doPut(wasClosed ? 'Open Party' : 'Close Party', () => ({
      properties: { system: { joinRestriction: wasClosed ? 'none' : 'local' } },
      members: { me: { properties: {
        system: {
          active: true,
          connection: _myConnId,
          subscription: { changeTypes: ['everything'], id: _mySubId },
        },
        custom: { deviceId: _myDeviceId, isBroadcasting: false },
      }}}
    }));
    if (!ok) { _partyClosed = wasClosed; syncLockUi(); }
  });

  // ── Full connect flow ─────────────────────────────────────
  async function connectAndLoad() {
    const token = xboxTokEl.value.trim();
    if (!token) { setStatus('err', 'Enter your Xbox token.'); return; }

    setStatus('busy', 'Reading profile…');
    setButtonsBusy(true);
    try {
      await fetchMyXuid();
      setStatus('busy', 'Finding party session…');
      await fetchSessionId();
      setStatus('busy', 'Loading party…');
      const { members, hostXuid } = await fetchSessionData();
      try { localStorage.setItem(SAVE_KEY_XB, token); } catch (_) {}
      setStatus('ok', `Connected — ${members.length} member(s) in party.`);
      await renderParty(members, hostXuid);
    } catch (err) {
      setStatus('err', err.message);
    } finally {
      setButtonsBusy(false);
    }
  }

  connectBtn.addEventListener('click', connectAndLoad);

  // ── Refresh ───────────────────────────────────────────────
  document.getElementById('xtRefresh').addEventListener('click', async () => {
    if (!xboxTokEl.value.trim()) { setStatus('err', 'Enter your Xbox token first.'); return; }
    setStatus('busy', 'Refreshing…');
    setButtonsBusy(true);
    try {
      if (!_myXuid)    await fetchMyXuid();
      if (!_sessionId) await fetchSessionId();
      const { members, hostXuid } = await fetchSessionData();
      setStatus('ok', `Refreshed — ${members.length} member(s).`);
      await renderParty(members, hostXuid);
    } catch (err) {
      setStatus('err', err.message);
    } finally {
      setButtonsBusy(false);
    }
  });

  // ── Ensure session ready before a PUT ────────────────────
  async function ensureSession() {
    if (!xboxTokEl.value.trim()) throw new Error('Enter your Xbox token first.');
    if (!_myXuid)    await fetchMyXuid();
    if (!_sessionId) await fetchSessionId();
    if (!_myConnId)  await fetchSessionData();
  }

  // ── PUT wrapper with pre-flight ───────────────────────────
  // Returns true/false so callers that need to know whether the write
  // actually landed (e.g. to roll back optimistic local state) can check it —
  // this function still reports the error itself, so callers only need the
  // boolean, never the exception.
  async function doPut(label, payloadFn) {
    setStatus('busy', label + '…');
    setButtonsBusy(true);
    try {
      await ensureSession();
      const payload = payloadFn();
      await xblPut(_sessionId, payload);
      setStatus('ok', label + ' — done.');
      return true;
    } catch (err) {
      setStatus('err', err.message);
      return false;
    } finally {
      setButtonsBusy(false);
    }
  }

  // ── Ghost Talk ────────────────────────────────────────────
  document.getElementById('xtGhostTalk').addEventListener('click', () =>
    doPut('Ghost Talk', () => ({
      members: { me: { properties: { custom: {
        bumblelion: { audioEnabled: true, bumblelionConnectionState: 0, entityId: _myEntityId, isSpeaking: true },
        simpleConnectionState: 0, voicesessionid: '!', isBroadcasting: false,
      }}}}
    }))
  );

  document.getElementById('xtStopGhost').addEventListener('click', () =>
    doPut('Stop Ghost Talk', () => ({
      members: { me: { properties: { custom: {
        bumblelion: { audioEnabled: true, bumblelionConnectionState: 0, entityId: _myEntityId, isSpeaking: false },
        simpleConnectionState: 0, voicesessionid: '!', isBroadcasting: false,
      }}}}
    }))
  );

  // ── Appear Connecting ─────────────────────────────────────
  document.getElementById('xtConnecting').addEventListener('click', () =>
    doPut('Appear Connecting', () => ({
      members: { me: { properties: { custom: {
        bumblelion: { audioEnabled: true, bumblelionConnectionState: 1, entityId: _myEntityId },
        simpleConnectionState: 1, voicesessionid: '!', isBroadcasting: false,
      }}}}
    }))
  );

  // ── Appear Disconnected ───────────────────────────────────
  document.getElementById('xtDisconnected').addEventListener('click', () =>
    doPut('Appear Disconnected', () => ({
      members: { me: { properties: { custom: {
        bumblelion: { bumblelionConnectionState: 3 },
        simpleConnectionState: 2, voicesessionid: '!', isBroadcasting: false,
      }}}}
    }))
  );

  // ── Make Unkickable ───────────────────────────────────────
  document.getElementById('xtUnjoinable').addEventListener('click', () =>
    doPut('Make Unkickable', () => ({
      members: { me: { properties: {
        system: {
          active: true,
          connection: _myConnId,
          subscription: { changeTypes: ['everything'], id: _mySubId },
        },
        custom: {
          deviceId: _myDeviceId,
          simpleConnectionState: 2,
          voicesessionid: '',
          isBroadcasting: false,
          bumblelion: { audioEnabled: true, bumblelionConnectionState: 2, entityId: _myEntityId },
        },
      }}}
    }))
  );

  // (Lock Party / Close Party are wired above, near syncLockUi() — as a
  // single toggle button each, not a fire-and-forget action like these.)

  // ── Clean & Rinse ─────────────────────────────────────────
  document.getElementById('xtCleanRinse').addEventListener('click', async () => {
    const freshEntity = randHex(8);
    const ok = await doPut('Clean & Rinse', () => ({
      properties: { system: { turn: [], joinRestriction: 'none' } },
      members: { me: { properties: { custom: {
        bumblelion: { audioEnabled: true, bumblelionConnectionState: 0, entityId: freshEntity },
        simpleConnectionState: 0,
        voicesessionid: '!',
        isBroadcasting: false,
        deviceId: _myDeviceId,
      }}}}
    }));
    // Clean & Rinse resets turn/joinRestriction on the server — mirror that
    // locally so the Lock/Close buttons and member-card icons stop lying.
    if (ok) { _lockedIndices = new Set(); _partyClosed = false; syncLockUi(); }
  });

  // ── Remove old API key input from DOM (not needed anymore) ─
  const apiKeyEl = document.getElementById('xtApiKey');
  if (apiKeyEl) {
    const wrap = apiKeyEl.closest('.xt-auth-field');
    if (wrap) wrap.remove();
  }
})();

// ─── Boot ─────────────────────────────────────────────────────
(async () => {
  loadPresetsFile();
  loadSounds();
  loadCustomMods();
  // Built-in mods: add 3-dot menus + apply any saved name/icon overrides
  loadBuiltinOverrides();
  decorateBuiltinMods();
  applyBuiltinOverrides();
  // Reflect default ON state for Mic Monitor in the UI
  document.getElementById('abMonitor').classList.add('active');
  const sbMon0 = document.getElementById('sbMicMonitor');
  if (sbMon0) sbMon0.checked = true;
  await enumerateDevices();
  await startMicStream();
})();

// ─── Welcome sound on every launch ───────────────────────────────────────────
(function playWelcomeSound() {
  try {
    // Respect the J.A.R.V.I.S / Welcome Audio toggle — if the user turned it off,
    // stay silent on launch (same persisted key the Jarvis module uses).
    try { if (localStorage.getItem('endless_jarvis_enabled') === '0') return; } catch (_) {}
    // Prefer a custom welcome sound the user picked in Panel Settings (stored in
    // the panel config as `customWelcome`). Falls back to the bundled default,
    // which is never modified — so Reset always restores the original.
    let p = path.join(__dirname, 'assets', 'welcomesound.mp3');
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(require('os').homedir(), '.endless-vv-panel.json'), 'utf8'));
      if (cfg && cfg.customWelcome && fs.existsSync(cfg.customWelcome)) p = cfg.customWelcome;
    } catch (_) {}
    if (!fs.existsSync(p)) { console.log('[welcome] sound not found at', p); return; }
    const audio = new Audio('file:///' + p.replace(/\\/g, '/'));
    audio.volume = 0.9;
    const tryPlay = () => audio.play().catch(() => {});
    tryPlay();
    // If autoplay was blocked, fire on the first user interaction instead.
    const once = () => { tryPlay(); window.removeEventListener('pointerdown', once); window.removeEventListener('keydown', once); };
    window.addEventListener('pointerdown', once, { once: true });
    window.addEventListener('keydown', once, { once: true });
  } catch (e) { console.log('[welcome] failed:', e.message); }
})();

// ─── Startup announcement popup (from endless-engine.xyz/news.json) ──────────
(function initNewsPopup() {
  // Routed through the Cloudflare worker so ISP blocks on endless-engine.xyz
  // can't kill the request (same reason the xbl calls use the worker).
  const NEWS_URL = 'https://yellow-king-1aaf.nochillizme.workers.dev/news';
  const SEEN_KEY = 'news_seen_version';
  const modal   = document.getElementById('newsModal');
  const titleEl = document.getElementById('newsTitle');
  const bodyEl  = document.getElementById('newsBody');
  const bulletsEl = document.getElementById('newsBullets');
  const closeBtn= document.getElementById('newsClose');
  const modalBox= modal ? modal.querySelector('.news-modal') : null;
  if (!modal) return;

  function dismiss() { modal.classList.add('hidden'); if (window._onNewsDismissed) window._onNewsDismissed(); }
  closeBtn.addEventListener('click', dismiss);
  modal.addEventListener('click', e => { if (e.target === modal) dismiss(); });

  function showNews(n, source) {
    if (!n || !n.enabled) { console.log('[news] disabled or empty (' + source + ')'); return false; }
    // Always show on every launch (no "seen" gate).
    titleEl.textContent = n.title || 'Announcement';
    bodyEl.textContent = n.body || '';
    bulletsEl.innerHTML = '';
    (n.bullets || []).forEach(b => { const li = document.createElement('li'); li.textContent = b; bulletsEl.appendChild(li); });
    if (modalBox && /^#[0-9a-f]{6}$/i.test(n.accent || '')) modalBox.style.setProperty('--news-accent', n.accent);
    modal.classList.remove('hidden');
    console.log('[news] shown from ' + source + ' (version ' + n.version + ')');
    return true;
  }

  // If no announcement is shown, the auth overlay should still appear — so we
  // fire the dismissed hook right away in that case.
  function noNews() { if (window._onNewsDismissed) window._onNewsDismissed(); }

  async function loadNews() {
    // 1) try the live server
    try {
      const res = await fetch(NEWS_URL + '?t=' + Date.now(), { cache: 'no-store' });
      if (res.ok) { const n = await res.json(); if (showNews(n, 'server')) return; return noNews(); }
      console.log('[news] server responded ' + res.status);
    } catch (e) { console.log('[news] server fetch failed:', e.message); }
    // 2) fallback: a local news.json next to the app (handy for testing offline)
    try {
      const local = path.join(__dirname, 'news.json');
      if (fs.existsSync(local)) { if (showNews(JSON.parse(fs.readFileSync(local, 'utf8')), 'local file')) return; return noNews(); }
    } catch (e) { console.log('[news] local read failed:', e.message); }
    console.log('[news] no announcement available (create news.json on the server via news.php, or a local news.json to test)');
    noNews();
  }
  // small delay so the app UI settles first
  setTimeout(loadNews, 900);
})();

// ─── Live "users online" count (from endless-engine.xyz/downloads.json) ──────
(function initOnlineCount() {
  // via the Cloudflare worker (ISP-proof)
  const URL_JSON = 'https://yellow-king-1aaf.nochillizme.workers.dev/downloads';
  const wrap = document.getElementById('sideOnline');
  const numEl = document.getElementById('onlineNum');
  if (!wrap || !numEl) return;
  async function refresh() {
    try {
      const res = await fetch(URL_JSON + '?t=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) return;
      const j = await res.json();
      const n = parseInt(j && j.count, 10);
      if (isFinite(n)) { numEl.textContent = n.toLocaleString(); wrap.classList.remove('hidden'); }
    } catch (_) { /* offline — leave hidden */ }
  }
  refresh();
  setInterval(refresh, 60000); // refresh every minute
})();

// ─── Accounts: login / register / paywall / profile ──────────────────────────
// Talks to voicevideousers.php THROUGH the Cloudflare worker (ISP-proof, same as
// news/online count). Session is stored locally so re-opening / reinstalling the
// app keeps the user logged in. When the admin flips Paid Mode ON in
// voicevideousers.php, anyone NOT marked paid gets an un-closeable paywall.
(function initAccounts() {
  const WORKER = 'https://yellow-king-1aaf.nochillizme.workers.dev';
  const SESSION_PATH = path.join(require('os').homedir(), '.endless-vv-account.json');
  const PFP_PATH     = path.join(require('os').homedir(), '.endless-vv-pfp.txt'); // data-URL, local only
  // Guest numbering: a small local counter so "Skip for now" hands out Guest1,
  // Guest2, Guest3... that only ever go up on this device, never repeat.
  const GUEST_SEQ_PATH = path.join(require('os').homedir(), '.endless-vv-guest-seq.json');
  function nextGuestNumber() {
    let n = 0;
    try { n = JSON.parse(fs.readFileSync(GUEST_SEQ_PATH, 'utf8')).n || 0; } catch (_) {}
    n += 1;
    try { fs.writeFileSync(GUEST_SEQ_PATH, JSON.stringify({ n })); } catch (_) {}
    return n;
  }

  // A stable per-device id (Windows MachineGuid, fallback to CSProduct UUID). Sent
  // on registration so the server can cap accounts per device. Not sensitive, but
  // we compute it once and reuse it.
  let _hwid = null;
  function getHwid() {
    if (_hwid) return _hwid;
    try {
      const cp = require('child_process');
      // registry MachineGuid — stable, no admin needed
      let out = cp.execSync('reg query "HKLM\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid', { timeout: 4000 }).toString();
      let m = out.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{20,})/);
      if (m) { _hwid = m[1].trim().toLowerCase(); return _hwid; }
    } catch (_) {}
    try {
      const cp = require('child_process');
      const out = cp.execSync('wmic csproduct get uuid', { timeout: 4000 }).toString();
      const m = out.split(/\r?\n/).map(s => s.trim()).filter(s => s && !/uuid/i.test(s))[0];
      if (m) { _hwid = m.toLowerCase(); return _hwid; }
    } catch (_) {}
    _hwid = 'unknown'; // never block on a read failure — server treats 'unknown' leniently
    return _hwid;
  }
  // Endless Desk needs the same device id to claim its one-per-install ID, and
  // there's no reason to shell out to the registry twice.
  window._getHwid = getHwid;

  // -- session file (username + remember flag; NO password stored) --
  function loadSession() {
    try { return JSON.parse(fs.readFileSync(SESSION_PATH, 'utf8')); } catch (_) { return null; }
  }
  function saveSession(obj) {
    try { fs.writeFileSync(SESSION_PATH, JSON.stringify(obj, null, 2)); } catch (_) {}
  }
  function clearSession() {
    try { fs.unlinkSync(SESSION_PATH); } catch (_) {}
  }
  // pfp now lives INSIDE the profile object (saved to the account on the server),
  // so it follows the user across devices and shows to others.
  function loadPfp() { return profile.pfp || ''; }
  function savePfp(dataUrl) { profile.pfp = dataUrl || ''; saveProfileServer(); }
  function clearPfp() { profile.pfp = ''; saveProfileServer(); }

  // -- profile card customization — SAVED TO THE ACCOUNT (server), not local --
  // A tiny local cache renders the card instantly on boot before the server
  // responds; the server copy is authoritative and loaded on login. On logout the
  // cache is cleared so the next account doesn't inherit these edits.
  const PROFILE_PATH = path.join(require('os').homedir(), '.endless-vv-profile.json');
  const PROFILE_DEFAULT = {
    banner: '', bannerMode: 'gradient', bannerColor1: '#b466ff', bannerColor2: '#22d3ee',
    cardMode: 'solid', cardColor1: '#14141a', cardColor2: '#1c1c24',
    bio: '', bioNeon: false, bioColor: '#ffffff',
    borderOn: false, borderColor: '#b466ff',
    status: 'online',
    anim: 'none', animColor: '#b466ff', animNeon: false,
    pfp: '',
  };
  let profile = Object.assign({}, PROFILE_DEFAULT);
  function loadProfile() {
    try { profile = Object.assign({}, PROFILE_DEFAULT, JSON.parse(fs.readFileSync(PROFILE_PATH, 'utf8'))); }
    catch (_) { profile = Object.assign({}, PROFILE_DEFAULT); }
  }
  // Set the profile from a server user.profile object (on login).
  function setProfileFromServer(p) {
    profile = Object.assign({}, PROFILE_DEFAULT, (p && typeof p === 'object') ? p : {});
    saveProfile(); // update the local cache too
  }
  // Wipe the local profile cache (on logout) so the next account starts clean.
  function wipeProfileCache() {
    profile = Object.assign({}, PROFILE_DEFAULT);
    try { fs.unlinkSync(PROFILE_PATH); } catch (_) {}
    try { fs.unlinkSync(PFP_PATH); } catch (_) {} // legacy file from older versions
  }
  // Debounced save of the whole profile to the user's account on the server.
  let _profSaveTimer = null;
  function saveProfileServer() {
    saveProfile(); // keep local cache fresh immediately
    const sess = loadSession();
    if (!currentUser || !sess || !sess.pw) return; // need the stored password to auth
    clearTimeout(_profSaveTimer);
    _profSaveTimer = setTimeout(() => {
      callApi('/vvu-profile-save', { username: currentUser.username, password: sess.pw, profile })
        .catch(() => {});
    }, 700);
  }
  function saveProfile() { try { fs.writeFileSync(PROFILE_PATH, JSON.stringify(profile, null, 2)); } catch (_) {} }
  // CSS background for the banner strip (image, or solid/gradient color if no image).
  function bannerBackground() {
    if (profile.banner) return `url("${profile.banner}") center/cover`;
    if (profile.bannerMode === 'gradient') return `linear-gradient(135deg, ${profile.bannerColor1}, ${profile.bannerColor2})`;
    return profile.bannerColor1;
  }
  // CSS background for the card body (lower part).
  function cardBackground() {
    if (profile.cardMode === 'gradient') return `linear-gradient(160deg, ${profile.cardColor1}, ${profile.cardColor2})`;
    return profile.cardColor1;
  }
  loadProfile();

  // -- elements --
  const $ = id => document.getElementById(id);
  const authModal = $('authModal'), authErr = $('authErr');
  const tabLogin = $('authTabLogin'), tabReg = $('authTabReg');
  const inUser = $('authUser'), inPass = $('authPass'), inRemember = $('authRemember');
  const submitBtn = $('authSubmit'), authNote = $('authNote');
  const skipBtn = $('authSkip');
  const paywall = $('paywallModal'), paywallUser = $('paywallUser'), paywallRecheck = $('paywallRecheck');

  let mode = 'login'; // 'login' | 'register'
  let currentUser = null; // {username, plan, paid, isGuest?}

  // ── UI: mode switch ──
  function setMode(m) {
    mode = m;
    tabLogin.classList.toggle('active', m === 'login');
    tabReg.classList.toggle('active', m === 'register');
    submitBtn.textContent = m === 'login' ? 'Log In' : 'Create Account';
    inPass.autocomplete = m === 'login' ? 'current-password' : 'new-password';
    authNote.textContent = m === 'login'
      ? 'Log in with the account you made — works after reinstalling too.'
      : 'Free forever — no card, no email. Just pick a username & password.';
    hideErr();
  }
  tabLogin.addEventListener('click', () => setMode('login'));
  tabReg.addEventListener('click',   () => setMode('register'));

  function showErr(msg) { authErr.textContent = msg; authErr.classList.remove('hidden'); }
  function hideErr() { authErr.classList.add('hidden'); }

  function openAuth() { authModal.classList.remove('hidden'); setTimeout(() => inUser.focus(), 60); }
  function closeAuth() { authModal.classList.add('hidden'); }

  // ── profile UI (sidebar panel + settings page) ──
  function pfpInitial(name) { return (name || '?').trim().charAt(0).toUpperCase() || '?'; }
  function applyProfileUI() {
    if (!currentUser) return;
    const name = currentUser.username;
    const paid = !!currentUser.paid;
    const pfp = loadPfp();
    // sidebar panel
    const sideUser = $('sideUser'), sidePfp = $('sidePfp'), sideUname = $('sideUname'), sidePlan = $('sidePlan');
    if (sideUser) {
      sideUser.classList.remove('hidden');
      sideUname.textContent = name;
      sidePlan.textContent = paid ? 'Paid' : 'Free';
      sidePlan.classList.toggle('paid', paid);
      if (pfp) { sidePfp.style.backgroundImage = `url("${pfp}")`; sidePfp.textContent = ''; }
      else { sidePfp.style.backgroundImage = ''; sidePfp.textContent = pfpInitial(name); }
    }
    // settings plan pill (the hero avatar/name/etc. are painted by applyProfileCard)
    const setPlan = $('setPlan');
    if (setPlan) { setPlan.textContent = paid ? 'Paid' : 'Free'; setPlan.classList.toggle('paid', paid); }
    // profile card overlay + settings hero preview + sidebar status dot
    applyProfileCard();
  }

  // Render the profile card overlay, the settings live-preview card, and the
  // little status dot on the sidebar avatar — all from `currentUser` + `profile`.
  function applyProfileCard() {
    if (!currentUser) return;
    const name = currentUser.username, paid = !!currentUser.paid, pfp = loadPfp();
    const initial = pfpInitial(name), planTxt = (paid ? 'Paid' : 'Free') + ' plan';

    // sidebar avatar status dot (added lazily so it survives applyProfileUI order)
    const sidePfp = $('sidePfp');
    if (sidePfp && sidePfp.parentElement) {
      let dot = sidePfp.parentElement.querySelector('.side-status-dot');
      if (!dot) { dot = document.createElement('span'); dot.className = 'side-status-dot'; sidePfp.parentElement.style.position = 'relative'; sidePfp.parentElement.appendChild(dot); }
      dot.className = 'side-status-dot ' + profile.status;
    }

    const bioTxt = (profile.bio || '').trim();

    // Paint one full card (overlay or preview). `ids` = element id map.
    const paint = (cardEl, bannerEl, avatarEl, letterEl, statusDotEl, nameEl, planEl, bioEl) => {
      if (cardEl) {
        cardEl.style.background = cardBackground();               // lower/card background
        cardEl.classList.toggle('has-border', !!profile.borderOn); // neon border
        if (profile.borderOn) cardEl.style.setProperty('--pc-border', profile.borderColor);
      }
      if (bannerEl) bannerEl.style.background = bannerBackground();
      if (avatarEl) {
        if (pfp) { avatarEl.style.backgroundImage = `url("${pfp}")`; avatarEl.classList.add('has-img'); }
        else { avatarEl.style.backgroundImage = ''; avatarEl.classList.remove('has-img'); if (letterEl) letterEl.textContent = initial; }
      }
      if (statusDotEl) { statusDotEl.classList.remove('online', 'idle', 'dnd', 'offline'); statusDotEl.classList.add(profile.status); }
      if (nameEl) nameEl.textContent = name;
      if (planEl) { planEl.textContent = paid ? 'Paid' : 'Free'; planEl.classList.toggle('paid', paid); }
      if (bioEl) {
        bioEl.textContent = bioTxt;
        bioEl.style.color = profile.bioColor;
        bioEl.classList.toggle('neon', !!profile.bioNeon);
      }
    };

    // overlay card
    paint($('pcCard'), $('pcBanner'), $('pcAvatar'), $('pcAvatarLetter'), $('pcStatusDot'), $('pcName'), $('pcPlan'), $('pcBio'));
    // settings hero preview card (the avatar IS the #setPfp upload button)
    paint($('setPreviewCard'), $('setPreviewBanner'), $('setPfp'), $('setPfpLetter'), $('setPreviewStatus'), $('setPreviewName'), $('setPlan'), $('setPreviewBio'));

    // background animation on the overlay card + settings preview card
    const animOpts = { type: profile.anim, color: profile.animColor, neon: profile.animNeon };
    if (window._cardAnim) {
      if ($('pcCard')) window._cardAnim.attach($('pcCard'), animOpts);
      if ($('setPreviewCard')) window._cardAnim.attach($('setPreviewCard'), animOpts);
    }

    // ── sync the settings controls to the stored profile ──
    // status (both pickers)
    document.querySelectorAll('#pcStatusRow .pc-status-opt').forEach(b => b.classList.toggle('active', b.dataset.status === profile.status));
    document.querySelectorAll('#setStatusSeg .set-seg-opt').forEach(b => b.classList.toggle('active', b.dataset.status === profile.status));
    // preview-card "Status" text row (dot color + label)
    const stTextEl = $('setPreviewStatusText');
    if (stTextEl) {
      const labels = { online: 'Online', idle: 'Idle', dnd: 'Do Not Disturb', offline: 'Offline' };
      stTextEl.innerHTML = '<span class="pc-so-dot ' + profile.status + '"></span> ' + (labels[profile.status] || 'Online');
    }
    // banner type + colors (Color 2 swatch only shows in gradient mode)
    document.querySelectorAll('#setBannerType .set-seg-opt').forEach(b => b.classList.toggle('active', b.dataset.bannertype === profile.bannerMode));
    const bc1 = $('setBannerColor1'), bc2 = $('setBannerColor2');
    if (bc1) bc1.value = profile.bannerColor1;
    if (bc2) { bc2.value = profile.bannerColor2; bc2.classList.toggle('hidden', profile.bannerMode !== 'gradient'); }
    // card bg type + colors
    document.querySelectorAll('#setCardType .set-seg-opt').forEach(b => b.classList.toggle('active', b.dataset.cardtype === profile.cardMode));
    const cc1 = $('setCardColor1'), cc2 = $('setCardColor2');
    if (cc1) cc1.value = profile.cardColor1;
    if (cc2) { cc2.value = profile.cardColor2; cc2.classList.toggle('hidden', profile.cardMode !== 'gradient'); }
    // bio
    const bioInput = $('setBioInput'), bioNeon = $('setBioNeon'), bioColor = $('setBioColor');
    if (bioInput && document.activeElement !== bioInput) bioInput.value = profile.bio || '';
    if (bioNeon) bioNeon.checked = !!profile.bioNeon;
    if (bioColor) bioColor.value = profile.bioColor;
    // border
    const borderOn = $('setBorderOn'), borderColor = $('setBorderColor');
    if (borderOn) borderOn.checked = !!profile.borderOn;
    if (borderColor) borderColor.value = profile.borderColor;
    // username field (don't clobber it while the user is typing)
    const unameInput = $('setUsernameInput');
    if (unameInput && document.activeElement !== unameInput) unameInput.value = currentUser.username;
  }

  // ── network ──
  async function callApi(routePath, payload) {
    const res = await fetch(WORKER + routePath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(payload || {}),
    });
    return res.json();
  }

  // ── paywall ──
  let paywallLocked = false; // true while access is denied — the overlay must stay
  function showPaywall() {
    if (paywallUser && currentUser) paywallUser.innerHTML = 'Signed in as <b>' + currentUser.username + '</b>';
    paywallLocked = true;
    paywall.classList.remove('hidden');
  }
  function hidePaywall() { paywallLocked = false; paywall.classList.add('hidden'); }

  // Decide access: if paid_mode is on and this user isn't paid → lock them out.
  function enforceAccess(paidMode) {
    if (paidMode && currentUser && !currentUser.paid) showPaywall();
    else hidePaywall();
  }

  // The paywall is meant to be un-closeable. Block ESC and re-assert the overlay
  // if anything (or anyone poking around) tries to hide it while access is locked.
  // NOTE: a determined user with DevTools can still bypass any client-side gate —
  // this only stops casual dismissal, same limitation as every desktop paywall.
  window.addEventListener('keydown', e => {
    if (paywallLocked && (e.key === 'Escape' || e.key === 'Esc')) { e.stopPropagation(); e.preventDefault(); }
  }, true);
  setInterval(() => {
    if (paywallLocked && paywall.classList.contains('hidden')) paywall.classList.remove('hidden');
  }, 500);

  // Re-check the global paid mode AND this user's authoritative paid/banned state
  // (used at boot for a remembered session, and by the paywall "I've paid" button).
  // Passing the username lets the server tell us the current paid flag without a
  // password — so an admin checkmarking someone as paid (or banning them) takes
  // effect on the next launch, no re-login needed.
  async function refreshPaidMode() {
    if (!currentUser || currentUser.isGuest) return; // guests are local-only, never on the server
    try {
      const j = await callApi('/vvu-status', { username: currentUser.username });
      if (!j || !j.success) return;
      // If the account was deleted or banned while they were away, kick them out.
      if (j.exists === false) { logout(); return; }
      if (j.banned) {
        clearSession(); currentUser = null;
        const sideUser = $('sideUser'); if (sideUser) sideUser.classList.add('hidden');
        hidePaywall();
        setMode('login');
        showErr('⛔ This account is banned.\nReason: ' + (j.ban_reason || 'No reason given.'));
        openAuth();
        return;
      }
      // refresh the paid flag from the server (authoritative) and persist it
      if (typeof j.paid === 'boolean') {
        currentUser.paid = j.paid;
        currentUser.plan = j.paid ? 'Paid' : 'Free';
        const sess = loadSession(); if (sess) { sess.paid = j.paid; saveSession(sess); }
        applyProfileUI();
      }
      enforceAccess(!!j.paid_mode);
    } catch (_) { /* offline — don't lock anyone out on a network blip */ }
  }

  // Live enforcement: while a user is signed in, re-check the server every 20s so
  // flipping Paid Mode ON (or checkmarking/banning someone) locks them out DURING
  // their active session — not just on the next restart. This closes the "leave it
  // open to bypass" hole. Runs quietly; a network blip is ignored by refreshPaidMode.
  setInterval(() => { if (currentUser) refreshPaidMode(); }, 20000);

  // ── login / register submit ──
  async function submit() {
    const username = inUser.value.trim();
    const password = inPass.value;
    if (!username || !password) { showErr('Enter a username and password.'); return; }
    hideErr();
    submitBtn.disabled = true;
    submitBtn.textContent = mode === 'login' ? 'Logging in…' : 'Creating…';
    try {
      const route = mode === 'login' ? '/vvu-login' : '/vvu-register';
      // registration carries the device id so the server can cap accounts per device
      const payload = { username, password };
      if (mode === 'register') payload.hwid = getHwid();
      const j = await callApi(route, payload);
      if (!j || !j.success) {
        if (j && j.banned) showErr('⛔ ' + (j.error || 'Banned') + '\nReason: ' + (j.ban_reason || 'No reason given.'));
        else showErr((j && j.error) || 'Something went wrong. Try again.');
        return;
      }
      // success
      currentUser = j.user; // {username, plan, paid, banned, ban_reason, role, profile}
      // Load THIS account's profile customization from the server (source of truth).
      setProfileFromServer(currentUser.profile);
      // Store the password in the session so profile edits can save silently.
      // (local file on the user's own machine; cleared on logout.)
      saveSession({ username: currentUser.username, remember: !!inRemember.checked, paid: !!currentUser.paid, pw: password });
      closeAuth();
      applyProfileUI();
      enforceAccess(!!j.paid_mode);
    } catch (e) {
      showErr('Could not reach the server. Check your connection and try again.');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = mode === 'login' ? 'Log In' : 'Create Account';
    }
  }
  submitBtn.addEventListener('click', submit);
  inPass.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
  inUser.addEventListener('keydown', e => { if (e.key === 'Enter') inPass.focus(); });

  // ── Skip / Guest mode ──
  // A guest never touches the server at all — no login, no register, no
  // profile-save calls (saveProfileServer already no-ops without a stored
  // password, so guest profile edits stay local automatically). The guest
  // number persists across restarts via GUEST_SEQ_PATH, and re-opening the
  // app with "remember" on keeps the SAME guest identity instead of handing
  // out a new number every launch.
  function becomeGuest() {
    const sess = loadSession();
    let username;
    if (sess && sess.isGuest && sess.username) {
      username = sess.username; // keep the same guest identity across restarts
    } else {
      username = 'Guest' + nextGuestNumber();
    }
    loadProfile(); // local profile cache (guests just use whatever's cached locally)
    currentUser = { username, plan: 'Free', paid: false, banned: false, ban_reason: '', role: 'guest', profile, isGuest: true };
    saveSession({ username, remember: true, paid: false, isGuest: true }); // no pw = server calls stay off
    closeAuth();
    applyProfileUI();
    hidePaywall(); // guests are never paywalled — paid mode only applies to real accounts
  }
  if (skipBtn) skipBtn.addEventListener('click', becomeGuest);

  // ── log out (from settings) ──
  function logout() {
    clearSession();
    wipeProfileCache();   // profile edits are per-account — clear them from this PC
    applyProfileCard();   // repaint cards back to defaults
    currentUser = null;
    hidePaywall();
    const sideUser = $('sideUser'); if (sideUser) sideUser.classList.add('hidden');
    setMode('login');
    inUser.value = ''; inPass.value = '';
    openAuth();
  }

  // ── boot: gate the auth overlay to appear after the announcement ──
  let authBooted = false;
  async function bootAuth() {
    if (authBooted) return; authBooted = true;
    const sess = loadSession();
    if (sess && sess.remember && sess.username) {
      // Render instantly from the local cache so there's no flash…
      loadProfile();
      currentUser = { username: sess.username, plan: sess.paid ? 'Paid' : 'Free', paid: !!sess.paid,
                       banned: false, ban_reason: '', role: sess.isGuest ? 'guest' : 'user', profile, isGuest: !!sess.isGuest };
      applyProfileUI();
      // Guests are purely local — never registered server-side, so a
      // /vvu-status check would come back exists:false and log them straight
      // back out on every launch. Skip the server entirely for guests.
      if (sess.isGuest) { hidePaywall(); return; }
      // …then re-login with the stored password to pull the fresh server profile
      // (so edits made on another device show up, and paid/ban state is current).
      if (sess.pw) {
        try {
          const j = await callApi('/vvu-login', { username: sess.username, password: sess.pw });
          if (j && j.success) {
            currentUser = j.user;
            setProfileFromServer(currentUser.profile);
            saveSession({ username: currentUser.username, remember: true, paid: !!currentUser.paid, pw: sess.pw });
            applyProfileUI();
            enforceAccess(!!j.paid_mode);
            return;
          }
          if (j && j.banned) { logout(); showErr('⛔ ' + (j.error || 'Banned') + '\nReason: ' + (j.ban_reason || 'No reason given.')); return; }
        } catch (_) { /* offline — keep the cached login */ }
      }
      refreshPaidMode();
    } else {
      openAuth();
    }
  }
  // The news module calls this when its popup is dismissed (or if none showed).
  window._onNewsDismissed = bootAuth;
  // Safety net: if the news module never fires (e.g. element missing), still boot.
  setTimeout(bootAuth, 4000);

  // ── paywall "I've paid — re-check" → make them log in again so we pull fresh
  //    paid status from the server (that's the authoritative source). ──
  if (paywallRecheck) paywallRecheck.addEventListener('click', () => {
    hidePaywall();
    clearSession();
    currentUser = null;
    setMode('login');
    authNote.textContent = 'Log back in to refresh your access after paying.';
    openAuth();
  });

  // ── reusable image picker ──
  // Accepts ANY image (even a huge phone photo) and aggressively compresses it to
  // a small JPEG data-URL under a byte target, so it stays tiny on the account.
  // ratio: 'square' → cropped square avatar; 'wide' → cropped banner.
  function pickImage(fileInput, ratio, done) {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => compressToTarget(img, ratio, done);
      img.onerror = () => {};
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  // Draw the image cover-fit into a canvas of the given box, JPEG-encode, and step
  // quality (then dimensions) down until the data-URL is under `targetBytes`.
  function compressToTarget(img, ratio, done) {
    const isWide = ratio === 'wide';
    // starting box + byte target per kind
    let W = isWide ? 640 : 256;
    let H = isWide ? 180 : 256;
    const targetBytes = isWide ? 110000 : 90000; // ~110KB banner, ~90KB avatar
    const minW = isWide ? 360 : 128; // don't shrink below this before giving up

    function encodeAt(w, h) {
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      const scale = Math.max(w / img.width, h / img.height); // cover
      const dw = img.width * scale, dh = img.height * scale;
      ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
      // step quality down from 0.9 to 0.4
      let url = '';
      for (let q = 0.9; q >= 0.4; q -= 0.1) {
        url = canvas.toDataURL('image/jpeg', q);
        if (dataUrlBytes(url) <= targetBytes) return url;
      }
      return url; // best effort at this size (may still be over)
    }

    let url = encodeAt(W, H);
    // if even q=0.4 is too big, shrink the box and retry
    while (dataUrlBytes(url) > targetBytes && W > minW) {
      W = Math.round(W * 0.8); H = Math.round(H * 0.8);
      url = encodeAt(W, H);
    }
    done(url);
  }
  // approximate byte size of a base64 data-URL
  function dataUrlBytes(url) {
    const i = url.indexOf(',');
    const b64 = i >= 0 ? url.slice(i + 1) : url;
    return Math.floor(b64.length * 3 / 4);
  }

  // ── Settings page wiring — avatar ──
  const setPfpBtn = $('setPfp'), setPfpFile = $('setPfpFile');
  if (setPfpBtn && setPfpFile) {
    setPfpBtn.addEventListener('click', () => setPfpFile.click());
    setPfpFile.addEventListener('change', () => pickImage(setPfpFile, 'square', d => { savePfp(d); applyProfileUI(); }));
  }
  const setRemove = $('setRemovePfp'); if (setRemove) setRemove.addEventListener('click', () => { clearPfp(); applyProfileUI(); });
  const setLogoutBtn = $('setLogout'); if (setLogoutBtn) setLogoutBtn.addEventListener('click', logout);

  // ── Settings page wiring — profile card customization ──
  // Banner image + solid/gradient fallback colors
  const setBannerFile = $('setBannerFile');
  // two triggers open the same picker: the editor's "Upload Image" and the "📷 Banner" on the card
  ['setBannerPick', 'setBannerPick2'].forEach(id => {
    const b = $(id); if (b && setBannerFile) b.addEventListener('click', () => setBannerFile.click());
  });
  if (setBannerFile) setBannerFile.addEventListener('change', () => pickImage(setBannerFile, 'wide', d => { profile.banner = d; saveProfileServer(); applyProfileCard(); }));
  const setBannerClear = $('setBannerClear'); if (setBannerClear) setBannerClear.addEventListener('click', () => { profile.banner = ''; saveProfileServer(); applyProfileCard(); });
  document.querySelectorAll('#setBannerType .set-seg-opt').forEach(b => {
    b.addEventListener('click', () => { profile.bannerMode = b.dataset.bannertype; saveProfileServer(); applyProfileCard(); });
  });
  const setBannerColor1 = $('setBannerColor1'), setBannerColor2 = $('setBannerColor2');
  if (setBannerColor1) setBannerColor1.addEventListener('input', () => { profile.bannerColor1 = setBannerColor1.value; saveProfileServer(); applyProfileCard(); });
  if (setBannerColor2) setBannerColor2.addEventListener('input', () => { profile.bannerColor2 = setBannerColor2.value; saveProfileServer(); applyProfileCard(); });

  // Card background (lower part)
  document.querySelectorAll('#setCardType .set-seg-opt').forEach(b => {
    b.addEventListener('click', () => { profile.cardMode = b.dataset.cardtype; saveProfileServer(); applyProfileCard(); });
  });
  const setCardColor1 = $('setCardColor1'), setCardColor2 = $('setCardColor2');
  if (setCardColor1) setCardColor1.addEventListener('input', () => { profile.cardColor1 = setCardColor1.value; saveProfileServer(); applyProfileCard(); });
  if (setCardColor2) setCardColor2.addEventListener('input', () => { profile.cardColor2 = setCardColor2.value; saveProfileServer(); applyProfileCard(); });

  // Bio (text + neon + color)
  const setBioInput = $('setBioInput'), setBioNeon = $('setBioNeon'), setBioColor = $('setBioColor');
  if (setBioInput) setBioInput.addEventListener('input', () => { profile.bio = setBioInput.value; saveProfileServer(); applyProfileCard(); });
  if (setBioNeon) setBioNeon.addEventListener('change', () => { profile.bioNeon = setBioNeon.checked; saveProfileServer(); applyProfileCard(); });
  if (setBioColor) setBioColor.addEventListener('input', () => { profile.bioColor = setBioColor.value; saveProfileServer(); applyProfileCard(); });

  // Neon border (toggle + color)
  const setBorderOn = $('setBorderOn'), setBorderColor = $('setBorderColor');
  if (setBorderOn) setBorderOn.addEventListener('change', () => { profile.borderOn = setBorderOn.checked; saveProfileServer(); applyProfileCard(); });
  if (setBorderColor) setBorderColor.addEventListener('input', () => { profile.borderColor = setBorderColor.value; saveProfileServer(); applyProfileCard(); });

  // Status (settings segmented control)
  document.querySelectorAll('#setStatusSeg .set-seg-opt').forEach(b => {
    b.addEventListener('click', () => { profile.status = b.dataset.status; saveProfileServer(); applyProfileCard(); });
  });

  // ── Username rename ──
  const unameInput = $('setUsernameInput');
  const renameConfirm = $('setRenameConfirm'), renamePass = $('setRenamePass');
  const renameBtn = $('setRenameBtn'), renameCancel = $('setRenameCancel'), renameMsg = $('setRenameMsg');
  function renameShowMsg(text, ok) {
    if (!renameMsg) return;
    renameMsg.textContent = text; renameMsg.className = 'st-rename-msg ' + (ok ? 'ok' : 'err');
  }
  function renameHideMsg() { if (renameMsg) renameMsg.className = 'st-rename-msg hidden'; }
  function resetRename() {
    if (renameConfirm) renameConfirm.classList.add('hidden');
    if (renamePass) renamePass.value = '';
  }
  // show/hide the confirm block as the user types a different name.
  // Guests have no password to confirm with — the field just hides itself
  // for them and Enter/the confirm button rename immediately.
  if (unameInput) unameInput.addEventListener('input', () => {
    renameHideMsg();
    const changed = currentUser && unameInput.value.trim() && unameInput.value.trim().toLowerCase() !== currentUser.username.toLowerCase();
    if (renameConfirm) renameConfirm.classList.toggle('hidden', !changed);
    if (renamePass) renamePass.classList.toggle('hidden', !!(currentUser && currentUser.isGuest));
  });
  if (renameCancel) renameCancel.addEventListener('click', () => {
    if (unameInput && currentUser) unameInput.value = currentUser.username;
    resetRename(); renameHideMsg();
  });
  async function doRename() {
    if (!currentUser || !unameInput) return;
    const newName = unameInput.value.trim();
    if (!newName || newName.toLowerCase() === currentUser.username.toLowerCase()) { resetRename(); return; }
    if (!/^[a-zA-Z0-9_ ]{2,24}$/.test(newName)) {
      renameShowMsg('Username must be 2-24 characters (letters, numbers, spaces, underscores).', false);
      return;
    }

    // Guests are local-only: no password, no server round-trip — just relabel.
    if (currentUser.isGuest) {
      currentUser.username = newName;
      const sess = loadSession() || {};
      sess.username = newName; sess.isGuest = true; sess.remember = true;
      saveSession(sess);
      resetRename();
      applyProfileUI();
      renameShowMsg('✓ Username changed to "' + newName + '".', true);
      return;
    }

    const password = renamePass ? renamePass.value : '';
    if (!password) { renameShowMsg('Enter your password to confirm the change.', false); return; }
    renameBtn.disabled = true; renameBtn.textContent = 'Saving…';
    try {
      const j = await callApi('/vvu-rename', { username: currentUser.username, password, new_username: newName });
      if (!j || !j.success) { renameShowMsg((j && j.error) || 'Could not change username.', false); return; }
      // success — update local identity everywhere
      currentUser = j.user;
      const sess = loadSession(); if (sess) { sess.username = currentUser.username; saveSession(sess); }
      resetRename();
      applyProfileUI();       // repaint sidebar + card + preview + username field
      renameShowMsg('✓ Username changed to "' + currentUser.username + '". Your login is updated.', true);
    } catch (e) {
      renameShowMsg('Could not reach the server. Try again.', false);
    } finally {
      renameBtn.disabled = false; renameBtn.textContent = '✓ Confirm Change';
    }
  }
  if (renameBtn) renameBtn.addEventListener('click', doRename);
  if (renamePass) renamePass.addEventListener('keydown', e => { if (e.key === 'Enter') doRename(); });

  // ── Profile card OVERLAY wiring ──
  const profileCardModal = $('profileCardModal');
  function openProfileCard() { if (profileCardModal) { applyProfileCard(); profileCardModal.classList.remove('hidden'); } }
  function closeProfileCard() { if (profileCardModal) profileCardModal.classList.add('hidden'); }
  // open when clicking the sidebar profile panel
  const sideUserPanel = $('sideUser');
  if (sideUserPanel) sideUserPanel.addEventListener('click', openProfileCard);
  // close: ✕, backdrop
  const pcClose = $('pcClose'); if (pcClose) pcClose.addEventListener('click', closeProfileCard);
  if (profileCardModal) profileCardModal.addEventListener('click', e => { if (e.target === profileCardModal) closeProfileCard(); });
  // status pickers inside the overlay
  document.querySelectorAll('#pcStatusRow .pc-status-opt').forEach(b => {
    b.addEventListener('click', () => { profile.status = b.dataset.status; saveProfileServer(); applyProfileCard(); });
  });
  // banner + avatar uploads from the overlay
  const pcBannerEdit = $('pcBannerEdit'), pcBannerFile = $('pcBannerFile');
  if (pcBannerEdit && pcBannerFile) pcBannerEdit.addEventListener('click', () => pcBannerFile.click());
  if (pcBannerFile) pcBannerFile.addEventListener('change', () => pickImage(pcBannerFile, 'wide', d => { profile.banner = d; saveProfileServer(); applyProfileCard(); }));
  const pcAvatar = $('pcAvatar'), pcAvatarFile = $('pcAvatarFile');
  if (pcAvatar && pcAvatarFile) pcAvatar.addEventListener('click', () => pcAvatarFile.click());
  if (pcAvatarFile) pcAvatarFile.addEventListener('change', () => pickImage(pcAvatarFile, 'square', d => { savePfp(d); applyProfileUI(); }));
  // "Edit Profile in Settings" jumps to the Settings tab
  const pcEditProfile = $('pcEditProfile');
  if (pcEditProfile) pcEditProfile.addEventListener('click', () => {
    closeProfileCard();
    const navBtn = document.querySelector('.nav-item[data-tab="settings"]');
    if (navBtn) navBtn.click();
  });
  // Log Out button on the profile card
  const pcLogout = $('pcLogout');
  if (pcLogout) pcLogout.addEventListener('click', () => { closeProfileCard(); logout(); });

  // ── Profile Animations overlay ──
  const animModal = $('animModal');

  // paint the animation-overlay preview card from currentUser + profile
  function paintAnimPreview() {
    if (!currentUser) return;
    const name = currentUser.username, pfp = loadPfp();
    const card = $('animPreviewCard');
    if (card) { card.style.background = cardBackground(); card.classList.toggle('has-border', !!profile.borderOn); if (profile.borderOn) card.style.setProperty('--pc-border', profile.borderColor); }
    const banner = $('animPreviewBanner'); if (banner) banner.style.background = bannerBackground();
    const av = $('animPreviewAvatar'), avl = $('animPreviewAvatarLetter');
    if (av) { if (pfp) { av.style.backgroundImage = `url("${pfp}")`; av.classList.add('has-img'); } else { av.style.backgroundImage = ''; av.classList.remove('has-img'); if (avl) avl.textContent = pfpInitial(name); } }
    const dot = $('animPreviewStatus'); if (dot) { dot.classList.remove('online','idle','dnd','offline'); dot.classList.add(profile.status); }
    const nm = $('animPreviewName'); if (nm) nm.textContent = name;
    const pl = $('animPreviewPlan'); if (pl) { pl.textContent = currentUser.paid ? 'Paid' : 'Free'; pl.classList.toggle('paid', !!currentUser.paid); }
    const bioEl = $('animPreviewBio'); if (bioEl) { bioEl.textContent = (profile.bio || '').trim(); bioEl.style.color = profile.bioColor; bioEl.classList.toggle('neon', !!profile.bioNeon); }
  }
  // apply an animation to the overlay's preview card (type may be a temporary hover)
  function animPreviewApply(type) {
    if (window._cardAnim && $('animPreviewCard')) window._cardAnim.attach($('animPreviewCard'), { type, color: profile.animColor, neon: profile.animNeon });
  }
  function syncAnimGrid() {
    document.querySelectorAll('#animGrid .anim-sq').forEach(sq => sq.classList.toggle('active', sq.dataset.anim === profile.anim));
    const circle = $('animColorCircle'); if (circle) circle.style.background = profile.animColor;
    const ac = $('animColor'); if (ac) ac.value = profile.animColor;
    const an = $('animNeon'); if (an) an.checked = !!profile.animNeon;
  }
  function openAnim() {
    if (!animModal) return;
    syncAnimGrid();
    paintAnimPreview();
    animModal.classList.remove('hidden');
    animPreviewApply(profile.anim);
    // start the little thumbnail loops
    document.querySelectorAll('#animGrid .anim-sq-prev[data-fx]').forEach(prev => {
      if (window._cardAnim) window._cardAnim.attach(prev, { type: prev.dataset.fx, color: profile.animColor, neon: profile.animNeon });
    });
  }
  function closeAnim() {
    if (!animModal) return;
    animModal.classList.add('hidden');
    // stop thumbnail loops + the overlay preview loop to save CPU
    document.querySelectorAll('#animGrid .anim-sq-prev[data-fx]').forEach(prev => window._cardAnim && window._cardAnim.stop(prev));
    if (window._cardAnim && $('animPreviewCard')) window._cardAnim.stop($('animPreviewCard'));
  }
  const setAnimOpen = $('setAnimOpen'); if (setAnimOpen) setAnimOpen.addEventListener('click', openAnim);
  const animClose = $('animClose'); if (animClose) animClose.addEventListener('click', closeAnim);
  const animDone = $('animDone'); if (animDone) animDone.addEventListener('click', closeAnim);
  if (animModal) animModal.addEventListener('click', e => { if (e.target === animModal) closeAnim(); });

  // squares: hover previews, click commits
  document.querySelectorAll('#animGrid .anim-sq').forEach(sq => {
    const type = sq.dataset.anim;
    sq.addEventListener('mouseenter', () => animPreviewApply(type));
    sq.addEventListener('mouseleave', () => animPreviewApply(profile.anim));
    sq.addEventListener('click', () => {
      profile.anim = type; saveProfileServer();
      syncAnimGrid();
      animPreviewApply(type);
      applyProfileCard(); // reflect on the settings preview + real card immediately
    });
  });
  // color + neon controls
  const animColor = $('animColor'), animNeon = $('animNeon');
  if (animColor) animColor.addEventListener('input', () => {
    profile.animColor = animColor.value; saveProfileServer();
    const circle = $('animColorCircle'); if (circle) circle.style.background = profile.animColor;
    // recolor thumbnails + preview + real cards
    document.querySelectorAll('#animGrid .anim-sq-prev[data-fx]').forEach(prev => window._cardAnim && window._cardAnim.attach(prev, { type: prev.dataset.fx, color: profile.animColor, neon: profile.animNeon }));
    animPreviewApply(profile.anim);
    applyProfileCard();
  });
  if (animNeon) animNeon.addEventListener('change', () => {
    profile.animNeon = animNeon.checked; saveProfileServer();
    document.querySelectorAll('#animGrid .anim-sq-prev[data-fx]').forEach(prev => window._cardAnim && window._cardAnim.attach(prev, { type: prev.dataset.fx, color: profile.animColor, neon: profile.animNeon }));
    animPreviewApply(profile.anim);
    applyProfileCard();
  });

  // expose a couple hooks for other modules if ever needed
  window._endlessAccount = { get user() { return currentUser; }, logout, refreshPaidMode };
})();

// ─── Profile-card background animation engine ────────────────────────────────
// Renders a canvas layer behind a profile card's body. Objects (bubbles/stars/
// shapes/confetti) drift slowly with NO gravity, bouncing softly inside the card.
// smoke = rising blobs; lightning = periodic bolts; glitch = scanline/RGB shear.
// Usage: cardAnim.attach(cardEl, { type, color, neon }); cardAnim.stop(cardEl);
const cardAnim = (function () {
  const registry = new Map(); // cardEl -> state

  function hexToRgb(hex) {
    const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex || '#b466ff');
    return m ? { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) } : { r: 180, g: 102, b: 255 };
  }
  // deterministic-ish pseudo-random (Math.random is fine here — not persisted)
  const rnd = (a, b) => a + Math.random() * (b - a);

  function makeParticles(type, w, h) {
    const parts = [];
    const n = type === 'confetti' ? 26 : type === 'stars' ? 30 : type === 'shapes' ? 14 : type === 'bubbles' ? 18 : type === 'smoke' ? 12 : 0;
    for (let i = 0; i < n; i++) {
      parts.push({
        x: rnd(0, w), y: rnd(0, h),
        vx: rnd(-0.25, 0.25), vy: rnd(-0.25, 0.25),
        r: type === 'shapes' ? rnd(6, 16) : type === 'smoke' ? rnd(18, 34) : rnd(2, 6),
        a: rnd(0.25, 0.8), rot: rnd(0, Math.PI * 2), vr: rnd(-0.01, 0.01),
        sides: Math.floor(rnd(3, 6)), tw: rnd(0, Math.PI * 2),
      });
    }
    return parts;
  }

  function draw(st) {
    const { ctx, w, h, type, rgb, neon } = st;
    ctx.clearRect(0, 0, w, h);
    if (type === 'none' || !type) return;
    const col = (alpha) => `rgba(${rgb.r},${rgb.g},${rgb.b},${alpha})`;
    if (neon) { ctx.shadowColor = col(0.9); ctx.shadowBlur = 12; } else { ctx.shadowBlur = 0; }
    st.t += 1;

    if (type === 'lightning') {
      // faint charged haze + periodic bolt
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, col(0.05)); grad.addColorStop(1, col(0.0));
      ctx.fillStyle = grad; ctx.fillRect(0, 0, w, h);
      if (st.t % 46 === 0) st.bolt = { x: rnd(w * 0.2, w * 0.8), life: 8, seg: buildBolt(rnd(w * 0.2, w * 0.8), h) };
      if (st.bolt && st.bolt.life > 0) {
        ctx.strokeStyle = col(Math.min(1, st.bolt.life / 6)); ctx.lineWidth = 2;
        ctx.beginPath(); const s = st.bolt.seg; ctx.moveTo(s[0].x, s[0].y);
        for (let i = 1; i < s.length; i++) ctx.lineTo(s[i].x, s[i].y);
        ctx.stroke(); st.bolt.life--;
      }
      return;
    }
    if (type === 'glitch') {
      // horizontal color-shear bars that flicker
      for (let i = 0; i < 5; i++) {
        const y = (st.t * (1 + i) * 0.6 + i * 40) % (h + 40) - 20;
        const bh = 3 + (i % 3) * 2;
        ctx.fillStyle = col(0.10 + (i % 2) * 0.08);
        ctx.fillRect(0, y, w, bh);
      }
      if (st.t % 7 === 0) { ctx.fillStyle = col(0.06); ctx.fillRect(0, rnd(0, h), w, rnd(1, 3)); }
      return;
    }
    if (type === 'smoke') {
      st.parts.forEach(p => {
        p.x += p.vx; p.y -= 0.25; p.tw += 0.01;
        if (p.y + p.r < 0) { p.y = h + p.r; p.x = rnd(0, w); }
        const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r);
        g.addColorStop(0, col(0.12 * p.a)); g.addColorStop(1, col(0));
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.fill();
      });
      return;
    }
    // drifting objects: bubbles / stars / shapes / confetti (no gravity, soft bounce)
    st.parts.forEach(p => {
      p.x += p.vx; p.y += p.vy; p.rot += p.vr; p.tw += 0.04;
      if (p.x < -p.r) p.x = w + p.r; if (p.x > w + p.r) p.x = -p.r;
      if (p.y < -p.r) p.y = h + p.r; if (p.y > h + p.r) p.y = -p.r;
      const tw = type === 'stars' ? 0.4 + 0.6 * Math.abs(Math.sin(p.tw)) : 1;
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot);
      if (type === 'bubbles') {
        ctx.strokeStyle = col(0.55 * p.a); ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.arc(0, 0, p.r, 0, Math.PI * 2); ctx.stroke();
        ctx.fillStyle = col(0.12 * p.a); ctx.fill();
      } else if (type === 'stars') {
        star(ctx, 0, 0, 5, p.r, p.r * 0.45); ctx.fillStyle = col(0.85 * p.a * tw); ctx.fill();
      } else if (type === 'confetti') {
        ctx.fillStyle = col(0.85 * p.a); ctx.fillRect(-p.r * 0.5, -p.r * 0.3, p.r, p.r * 0.6);
      } else { // shapes = rotating polygons
        poly(ctx, p.sides, p.r); ctx.strokeStyle = col(0.7 * p.a); ctx.lineWidth = 1.4; ctx.stroke();
        ctx.fillStyle = col(0.14 * p.a); ctx.fill();
      }
      ctx.restore();
    });
  }
  function buildBolt(x, h) { const seg = [{ x, y: 0 }]; let y = 0; while (y < h) { y += 8 + Math.random() * 14; seg.push({ x: x + (Math.random() - 0.5) * 26, y }); } return seg; }
  function star(ctx, cx, cy, spikes, outer, inner) { let rot = -Math.PI / 2; ctx.beginPath(); for (let i = 0; i < spikes; i++) { ctx.lineTo(cx + Math.cos(rot) * outer, cy + Math.sin(rot) * outer); rot += Math.PI / spikes; ctx.lineTo(cx + Math.cos(rot) * inner, cy + Math.sin(rot) * inner); rot += Math.PI / spikes; } ctx.closePath(); }
  function poly(ctx, sides, r) { ctx.beginPath(); for (let i = 0; i < sides; i++) { const a = (i / sides) * Math.PI * 2; ctx[i ? 'lineTo' : 'moveTo'](Math.cos(a) * r, Math.sin(a) * r); } ctx.closePath(); }

  function sizeCanvas(st) {
    const rect = st.card.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width)), h = Math.max(1, Math.round(rect.height));
    if (w === st.w && h === st.h) return;
    st.w = w; st.h = h;
    st.canvas.width = w; st.canvas.height = h;
    st.parts = makeParticles(st.type, w, h);
  }

  function loop(st) {
    if (!registry.has(st.card)) return; // stopped
    sizeCanvas(st);
    draw(st);
    st.raf = requestAnimationFrame(() => loop(st));
  }

  function attach(card, opts) {
    if (!card) return;
    const type = opts.type || 'none';
    // reuse existing canvas if present
    let canvas = card.querySelector('canvas.pc-anim');
    if (type === 'none') { stop(card); return; }
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.className = 'pc-anim';
      card.insertBefore(canvas, card.firstChild); // behind everything (z-index handled in CSS)
    }
    const st = registry.get(card) || {};
    st.card = card; st.canvas = canvas; st.ctx = canvas.getContext('2d');
    st.type = type; st.rgb = hexToRgb(opts.color); st.neon = !!opts.neon;
    st.t = st.t || 0; st.w = 0; st.h = 0; st.bolt = null;
    registry.set(card, st);
    if (!st.raf) loop(st);
  }
  function stop(card) {
    const st = registry.get(card);
    if (st) { if (st.raf) cancelAnimationFrame(st.raf); if (st.canvas) st.canvas.remove(); registry.delete(card); }
  }
  return { attach, stop };
})();
window._cardAnim = cardAnim;

// ─── Settings navigation (home menu ↔ section views) ─────────────────────────
(function initSettingsNav() {
  const views = { home: 'stHome', panel: 'stPanel', audio: 'stAudio', profile: 'stProfile' };
  function show(which) {
    Object.entries(views).forEach(([k, id]) => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('hidden', k !== which);
    });
    // scroll the settings area back to the top on every view switch
    const root = document.querySelector('.st-root');
    if (root) root.scrollTop = 0;
  }
  // menu tiles → open a section
  document.querySelectorAll('.st-tile[data-open]').forEach(t => {
    t.addEventListener('click', () => show(t.dataset.open));
  });
  // back buttons → home
  document.querySelectorAll('.st-view [data-back]').forEach(b => {
    b.addEventListener('click', () => show('home'));
  });
  // whenever the user navigates to the Settings page, reset to the home menu
  const navBtn = document.querySelector('.nav-item[data-tab="settings"]');
  if (navBtn) navBtn.addEventListener('click', () => show('home'));
  show('home');

  // ── J.A.R.V.I.S / Welcome Audio toggle ──
  const jt = document.getElementById('stJarvisToggle');
  if (jt) {
    // reflect the saved state (same key the Jarvis module + welcome sound use)
    let on = true;
    try { on = localStorage.getItem('endless_jarvis_enabled') !== '0'; } catch (_) {}
    jt.checked = on;
    jt.addEventListener('change', () => {
      const enabled = jt.checked;
      // persist immediately (covers the case where the Jarvis module isn't ready)
      try { localStorage.setItem('endless_jarvis_enabled', enabled ? '1' : '0'); } catch (_) {}
      // tell the Jarvis module to show/hide his body + stop his voice
      if (typeof window._setJarvisEnabled === 'function') window._setJarvisEnabled(enabled);
    });
  }
})();

// ─── Panel Settings (app trim colors + custom background) — LOCAL only ───────
(function initPanelSettings() {
  const $ = id => document.getElementById(id);
  const PANEL_PATH = path.join(require('os').homedir(), '.endless-vv-panel.json');
  // where we copy chosen background media so big videos aren't stored as data-URLs
  const BG_DIR = path.join(require('os').homedir(), '.endless-vv-bg');
  const DEFAULTS = {
    accent: '#b466ff', accent2: '#22d3ee', navActive: '#b466ff',
    hoverBg: '#2a2340', hoverText: '#ffffff',
    sidebarBg: '#08080c', topbarBg: '#08080c', bottombarBg: '#0a0a0e',
    bgPath: '', bgKind: '', bgName: '',
    customWelcome: '', welcomeName: '',
  };
  let cfg = Object.assign({}, DEFAULTS);

  function load() { try { cfg = Object.assign({}, DEFAULTS, JSON.parse(fs.readFileSync(PANEL_PATH, 'utf8'))); } catch (_) { cfg = Object.assign({}, DEFAULTS); } }
  function save() { try { fs.writeFileSync(PANEL_PATH, JSON.stringify(cfg, null, 2)); } catch (_) {} }

  function hexToRgb(h) { const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(h || '#b466ff'); return m ? [parseInt(m[1],16),parseInt(m[2],16),parseInt(m[3],16)] : [180,102,255]; }
  // hex → rgba string with a fixed alpha (keeps the glassy translucency on bars)
  function rgba(h, a) { const [r,g,b] = hexToRgb(h); return `rgba(${r},${g},${b},${a})`; }

  function applyColors() {
    const root = document.documentElement.style;
    root.setProperty('--accent', cfg.accent);
    root.setProperty('--accent2', cfg.accent2);
    root.setProperty('--nav-active', cfg.navActive);
    const [r, g, b] = hexToRgb(cfg.accent);
    root.setProperty('--accent-glow', `rgba(${r},${g},${b},0.45)`);
    root.setProperty('--accent-g', `linear-gradient(135deg, ${cfg.accent} 0%, ${cfg.accent} 45%, ${cfg.accent2} 100%)`);
    // surfaces (kept slightly translucent so the blur/backpic still reads)
    root.setProperty('--sidebar-bg', rgba(cfg.sidebarBg, 0.96));
    root.setProperty('--topbar-bg', rgba(cfg.topbarBg, 0.7));
    root.setProperty('--bottombar-bg', rgba(cfg.bottombarBg, 0.82));
    // nav hover
    root.setProperty('--nav-hover-bg', rgba(cfg.hoverBg, 0.5));
    root.setProperty('--nav-hover-text', cfg.hoverText);
  }
  function applyBackground() {
    const def = $('bgVideo'), img = $('customBgImg'), vid = $('customBgVid');
    if (!def) return;
    if (cfg.bgPath && fs.existsSync(cfg.bgPath)) {
      const url = 'file:///' + cfg.bgPath.replace(/\\/g, '/');
      def.classList.add('bg-hidden');
      if (cfg.bgKind === 'video') {
        if (img) img.classList.add('hidden');
        if (vid) { vid.src = url; vid.classList.remove('hidden'); vid.play().catch(()=>{}); }
      } else {
        if (vid) { vid.classList.add('hidden'); vid.removeAttribute('src'); }
        if (img) { img.src = url; img.classList.remove('hidden'); }
      }
    } else {
      def.classList.remove('bg-hidden');
      if (img) { img.classList.add('hidden'); img.removeAttribute('src'); }
      if (vid) { vid.classList.add('hidden'); vid.removeAttribute('src'); }
    }
    const nameEl = $('panelBgName');
    if (nameEl) nameEl.textContent = cfg.bgName ? ('Current: ' + cfg.bgName) : 'Default Endless background';
  }
  function applyAll() { applyColors(); applyBackground(); }

  // sync the control values to cfg
  function syncControls() {
    const setVal = (id, v) => { const el = $(id); if (el) el.value = v; };
    setVal('panelAccent', cfg.accent); setVal('panelAccent2', cfg.accent2); setVal('panelNavActive', cfg.navActive);
    setVal('panelHoverBg', cfg.hoverBg); setVal('panelHoverText', cfg.hoverText);
    setVal('panelSidebarBg', cfg.sidebarBg); setVal('panelTopbarBg', cfg.topbarBg); setVal('panelBottombarBg', cfg.bottombarBg);
    const nameEl = $('panelBgName');
    if (nameEl) nameEl.textContent = cfg.bgName ? ('Current: ' + cfg.bgName) : 'Default Endless background';
    const wsName = $('panelWelcomeName');
    if (wsName) wsName.textContent = cfg.welcomeName ? ('Current: ' + cfg.welcomeName) : 'Default Endless welcome sound';
  }

  // ── wire controls ── (each color input updates cfg + reapplies live)
  const wireColor = (id, key) => { const el = $(id); if (el) el.addEventListener('input', () => { cfg[key] = el.value; save(); applyColors(); }); };
  wireColor('panelAccent', 'accent');
  wireColor('panelAccent2', 'accent2');
  wireColor('panelNavActive', 'navActive');
  wireColor('panelHoverBg', 'hoverBg');
  wireColor('panelHoverText', 'hoverText');
  wireColor('panelSidebarBg', 'sidebarBg');
  wireColor('panelTopbarBg', 'topbarBg');
  wireColor('panelBottombarBg', 'bottombarBg');

  const bgFile = $('panelBgFile'), bgPick = $('panelBgPick');
  if (bgPick && bgFile) bgPick.addEventListener('click', () => bgFile.click());
  if (bgFile) bgFile.addEventListener('change', () => {
    const f = bgFile.files && bgFile.files[0]; bgFile.value = '';
    if (!f) return;
    try {
      if (!fs.existsSync(BG_DIR)) fs.mkdirSync(BG_DIR, { recursive: true });
      // remove any previous custom bg files
      try { fs.readdirSync(BG_DIR).forEach(n => { try { fs.unlinkSync(path.join(BG_DIR, n)); } catch (_) {} }); } catch (_) {}
      const ext = (f.name.split('.').pop() || 'bin').toLowerCase();
      const dest = path.join(BG_DIR, 'bg.' + ext);
      fs.copyFileSync(f.path, dest);
      cfg.bgPath = dest;
      cfg.bgKind = /^(mp4|webm|mov|mkv|avi)$/.test(ext) ? 'video' : 'image';
      cfg.bgName = f.name;
      save(); applyBackground();
    } catch (e) { /* copy failed — leave background unchanged */ }
  });
  const bgClear = $('panelBgClear'); if (bgClear) bgClear.addEventListener('click', () => { cfg.bgPath = ''; cfg.bgKind = ''; cfg.bgName = ''; save(); applyBackground(); });

  const reset = $('panelReset'); if (reset) reset.addEventListener('click', () => {
    // wipe copied media (bg + custom welcome) so the originals are what's used again
    try { if (fs.existsSync(BG_DIR)) fs.readdirSync(BG_DIR).forEach(n => { try { fs.unlinkSync(path.join(BG_DIR, n)); } catch (_) {} }); } catch (_) {}
    cfg = Object.assign({}, DEFAULTS); save(); applyAll(); syncControls();
    if (window._evToast) window._evToast('Reset to Default', '↺');
  });

  // when the Panel view opens, make sure controls reflect saved values
  const panelTile = document.querySelector('.st-tile[data-open="panel"]');
  if (panelTile) panelTile.addEventListener('click', syncControls);

  // ── theme-colored success toast (top-right, 5s countdown) — exposed globally ──
  let _toastTimer = null;
  function showToast(msg, ico) {
    const t = $('evToast'), m = $('evToastMsg'), i = $('evToastIco'), bar = $('evToastBar');
    if (!t) return;
    m.textContent = msg || 'Done'; if (i) i.textContent = ico || '✓';
    t.classList.remove('hidden', 'out');
    // restart the countdown bar animation
    if (bar) { bar.classList.remove('run'); void bar.offsetWidth; bar.classList.add('run'); }
    clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => { t.classList.add('out'); setTimeout(() => t.classList.add('hidden'), 250); }, 5000);
  }
  window._evToast = showToast;

  // ── Welcome-sound picker ──
  const wsModal = $('wsModal');
  let wsSelected = null; // {name, filePath}
  function isTts(s) { return !!(s && s.ttsText); }
  function soundItemHtml(s, idx, kind) {
    const icon = kind === 'tts' ? '🗣️' : (s.emoji || '🔊');
    return `<button class="ws-item" data-idx="${idx}" data-kind="${kind}">
      <span class="ws-item-ico">${icon}</span>
      <span class="ws-item-name">${(s.name || 'Untitled').replace(/[<>&"]/g, '')}</span>
      <span class="ws-item-play">▶</span></button>`;
  }
  function openWs() {
    if (!wsModal) return;
    wsSelected = null;
    const conf = $('wsConfirm'); if (conf) conf.disabled = true;
    // only local files can become the welcome sound (need a real path to copy)
    const usable = sounds.filter(s => s.filePath && !/^https?:\/\//i.test(s.filePath) && fs.existsSync(s.filePath));
    const sfx = usable.filter(s => !isTts(s));
    const tts = usable.filter(s => isTts(s));
    const sfxEl = $('wsSfxList'), ttsEl = $('wsTtsList');
    if (sfxEl) sfxEl.innerHTML = sfx.length ? sfx.map(s => soundItemHtml(s, sounds.indexOf(s), 'sfx')).join('') : '<div class="ws-empty">No sound effects saved yet.</div>';
    if (ttsEl) ttsEl.innerHTML = tts.length ? tts.map(s => soundItemHtml(s, sounds.indexOf(s), 'tts')).join('') : '<div class="ws-empty">No TTS sounds saved yet.</div>';
    wsModal.classList.remove('hidden');
  }
  function closeWs() { if (wsModal) wsModal.classList.add('hidden'); }
  const wsPickBtn = $('panelWelcomePick'); if (wsPickBtn) wsPickBtn.addEventListener('click', openWs);
  const wsCloseBtn = $('wsClose'); if (wsCloseBtn) wsCloseBtn.addEventListener('click', closeWs);
  if (wsModal) wsModal.addEventListener('click', e => { if (e.target === wsModal) closeWs(); });

  // select an item (and let ▶ preview-play it)
  let _wsPreview = null;
  function wsListClick(e) {
    const item = e.target.closest('.ws-item'); if (!item) return;
    const s = sounds[parseInt(item.dataset.idx, 10)]; if (!s) return;
    // ▶ = preview only
    if (e.target.closest('.ws-item-play')) {
      try { if (_wsPreview) _wsPreview.pause(); _wsPreview = new Audio('file:///' + s.filePath.replace(/\\/g, '/')); _wsPreview.volume = 0.9; _wsPreview.play().catch(()=>{}); } catch (_) {}
      return;
    }
    // otherwise select it
    document.querySelectorAll('#wsModal .ws-item.sel').forEach(el => el.classList.remove('sel'));
    item.classList.add('sel');
    wsSelected = { name: s.name || 'Sound', filePath: s.filePath };
    const conf = $('wsConfirm'); if (conf) conf.disabled = false;
  }
  const sfxL = $('wsSfxList'), ttsL = $('wsTtsList');
  if (sfxL) sfxL.addEventListener('click', wsListClick);
  if (ttsL) ttsL.addEventListener('click', wsListClick);

  // confirm → copy as the custom welcome sound, play once, toast
  const wsConfirm = $('wsConfirm');
  if (wsConfirm) wsConfirm.addEventListener('click', () => {
    if (!wsSelected) return;
    try {
      if (!fs.existsSync(BG_DIR)) fs.mkdirSync(BG_DIR, { recursive: true });
      const ext = (wsSelected.filePath.split('.').pop() || 'mp3').toLowerCase();
      const dest = path.join(BG_DIR, 'welcome.' + ext);
      // clear any prior welcome.* first
      try { fs.readdirSync(BG_DIR).filter(n => /^welcome\./i.test(n)).forEach(n => { try { fs.unlinkSync(path.join(BG_DIR, n)); } catch (_) {} }); } catch (_) {}
      fs.copyFileSync(wsSelected.filePath, dest);
      cfg.customWelcome = dest; cfg.welcomeName = wsSelected.name;
      save(); syncControls();
      closeWs();
      // play it once
      try { const a = new Audio('file:///' + dest.replace(/\\/g, '/')); a.volume = 0.9; a.play().catch(()=>{}); } catch (_) {}
      showToast('Sound Changed Successfully', '✓');
    } catch (_) { showToast('Could not set that sound', '✕'); }
  });

  // boot: load + apply saved look
  load(); applyAll(); syncControls();
})();

// ─── Jarvis hologram reactor + assistant ─────────────────────────────────────
(function initJarvis() {
  const $ = id => document.getElementById(id);
  const orb = $('jarvisOrb'), modal = $('jarvisModal');
  if (!orb || !modal) return;

  // ── JARVIS on/off (persisted) ──────────────────────────────────────────────
  // When OFF: his sidebar body (full orb + compact waveform) is hidden and he
  // never speaks — until the Settings toggle turns him back on. Saved to disk.
  const JARVIS_KEY = 'endless_jarvis_enabled';
  let jarvisEnabled = true;
  try { jarvisEnabled = localStorage.getItem(JARVIS_KEY) !== '0'; } catch (_) {}

  // ── Cycling goodbye / hello lines ──
  // Each toggle plays the NEXT clip in its cycle (1→2→3→1…). The indexes are
  // persisted so it never repeats the same line — even across app restarts.
  const GOODBYE = ['jarvisgoodbye1.mp3', 'jarvisgoodbye2.mp3', 'jarvisgoodbye3.mp3'];
  const HELLO   = ['jarvishello1.mp3',   'jarvishello2.mp3',   'jarvishello3.mp3'];
  const GB_IDX_KEY = 'endless_jarvis_gb_idx';
  const HL_IDX_KEY = 'endless_jarvis_hl_idx';
  let _cycleAudio = null;
  function readIdx(k) { const n = parseInt(localStorage.getItem(k) || '0', 10); return isNaN(n) ? 0 : n; }
  // play the next clip in `list`, advancing + persisting the saved index
  function playCycle(list, idxKey) {
    try {
      const i = readIdx(idxKey) % list.length;
      try { localStorage.setItem(idxKey, String((i + 1) % list.length)); } catch (_) {}
      const p = path.join(__dirname, 'assets', list[i]);
      if (!fs.existsSync(p)) return;            // file not added yet → silent, no error
      if (_cycleAudio) { try { _cycleAudio.pause(); } catch (_) {} }
      _cycleAudio = new Audio('file:///' + p.replace(/\\/g, '/'));
      _cycleAudio.volume = 1;
      _cycleAudio.play().catch(() => {});
    } catch (_) {}
  }

  // on = show/enable him; playSound = whether this is a real user toggle (plays
  // a hello/goodbye) vs. the silent initial state-restore on app launch.
  function applyJarvisEnabled(on, playSound) {
    on = !!on;
    jarvisEnabled = on;
    try { localStorage.setItem(JARVIS_KEY, on ? '1' : '0'); } catch (_) {}
    const side = $('sideJarvis');
    // Hide him but KEEP his space reserved (visibility, not display) so the
    // stuff below in the sidebar doesn't slide up into the gap.
    if (side) { side.style.display = ''; side.style.visibility = on ? '' : 'hidden'; }
    if (!on) {
      // vanish him completely: stop his help voice + close every Jarvis overlay
      try { stopSpeak(); } catch (_) {}
      ['jarvisModal', 'vbModal', 'tutModal'].forEach(id => { const m = $(id); if (m) m.classList.add('hidden'); });
      const setupPanel = $('setupJarvisPanel'); if (setupPanel) setupPanel.classList.add('hidden');
      const tf = $('tutIframe'); if (tf) tf.src = '';
    }
    // play the next goodbye/hello line ONLY on a real user toggle
    if (playSound) playCycle(on ? HELLO : GOODBYE, on ? HL_IDX_KEY : GB_IDX_KEY);
  }
  // exposed for the Settings toggle — always a user action, so play the line
  window._setJarvisEnabled = (on) => applyJarvisEnabled(on, true);
  window._getJarvisEnabled = () => jarvisEnabled;

  // read a live CSS var color (so the reactor follows the user's theme)
  function themeColor(name, fallback) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  }
  function toRgb(c) {
    c = (c || '').trim();
    let m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c);
    if (m) return [parseInt(m[1],16), parseInt(m[2],16), parseInt(m[3],16)];
    m = /rgba?\(([^)]+)\)/.exec(c); if (m) { const p = m[1].split(',').map(s=>parseFloat(s)); return [p[0]||180,p[1]||102,p[2]||255]; }
    return [180,102,255];
  }

  // shared live voice data (fed by the analyser in jvSpeak) — every open reactor
  // reads this so they ALL react to Jarvis's voice in real time.
  const voice = { amp: 0, freq: new Float32Array(48) };

  // precompute an icosahedron (12 verts / 30 edges) for the rotating 3D core cage
  const ICO = (function () {
    const t = (1 + Math.sqrt(5)) / 2;
    let v = [[-1,t,0],[1,t,0],[-1,-t,0],[1,-t,0],[0,-1,t],[0,1,t],[0,-1,-t],[0,1,-t],[t,0,-1],[t,0,1],[-t,0,-1],[-t,0,1]];
    const L = Math.hypot(1, t); v = v.map(p => p.map(c => c / L));
    const edges = []; const eLen = 2 / L + 0.01;
    for (let i = 0; i < v.length; i++) for (let j = i + 1; j < v.length; j++) {
      const d = Math.hypot(v[i][0]-v[j][0], v[i][1]-v[j][1], v[i][2]-v[j][2]);
      if (d < eLen) edges.push([i, j]);
    }
    return { v, edges };
  })();

  // ── the reactor renderer ──────────────────────────────────────────────────
  // A next-gen holographic core: rotating 3D icosahedron cage, segmented HUD
  // targeting arcs, an outer tick/degree ring, a live RADIAL AUDIO SPECTRUM that
  // dances to Jarvis's voice frequencies, inbound particle streams, and a flaring
  // plasma core with cross-spikes + bloom. Floats/sways + tilts toward the mouse.
  function makeReactor(canvas, opts) {
    const ctx = canvas.getContext('2d');
    const st = { t: 0, raf: 0, speak: 0, tiltX: 0, tiltY: 0, tgX: 0, tgY: 0, alive: true };
    opts = opts || {};
    const streams = Array.from({ length: 22 }, () => ({ a: Math.random() * Math.PI * 2, r: 1.4 + Math.random() * 0.8, spd: 0.006 + Math.random() * 0.02, size: 0.6 + Math.random() * 1.4, drift: (Math.random() - 0.5) * 0.01 }));

    function rot3(x, y, z) {
      // spin (time) + mouse tilt
      const ry = st.t * 0.55 + st.tiltX * 0.6, rx = st.t * 0.32 + st.tiltY * 0.6;
      let x1 = x * Math.cos(ry) + z * Math.sin(ry), z1 = -x * Math.sin(ry) + z * Math.cos(ry);
      let y1 = y * Math.cos(rx) - z1 * Math.sin(rx), z2 = y * Math.sin(rx) + z1 * Math.cos(rx);
      return [x1, y1, z2];
    }
    function proj(x, y, z, cx, cy, R) { const persp = 2.0 / (2.0 - z * 0.7); return { x: cx + x * R * persp, y: cy + y * R * persp, s: persp, z }; }

    function frame() {
      if (!st.alive) return;
      const W = canvas.width, H = canvas.height;
      const amp = voice.amp;                                 // 0..1 live voice level (shared)
      st.t += 0.016;
      const [ar, ag, ab] = toRgb(themeColor('--accent', '#b466ff'));
      const [br, bg, bb] = toRgb(themeColor('--accent2', '#22d3ee'));
      const A = a => `rgba(${ar},${ag},${ab},${a})`;
      const B = a => `rgba(${br},${bg},${bb},${a})`;
      const WH = a => `rgba(255,255,255,${a})`;

      // ── COMPACT MODE: an equalizer / heartbeat waveform line (for small windows) ──
      if (st.compact) {
        ctx.clearRect(0, 0, W, H);
        ctx.save(); ctx.globalCompositeOperation = 'lighter';
        const midY = H / 2, bars = voice.freq.length;
        // faint baseline
        ctx.strokeStyle = B(0.18); ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(0, midY); ctx.lineTo(W, midY); ctx.stroke();
        // equalizer waveform: freq bins mirrored around the center line, scrolling
        ctx.lineWidth = 2; ctx.lineJoin = 'round';
        const grad = ctx.createLinearGradient(0, 0, W, 0);
        grad.addColorStop(0, A(0.2)); grad.addColorStop(0.5, B(0.95)); grad.addColorStop(1, A(0.2));
        ctx.strokeStyle = grad; ctx.shadowColor = B(0.8); ctx.shadowBlur = 6 + amp * 10;
        ctx.beginPath();
        const n = 64;
        for (let i = 0; i <= n; i++) {
          const x = (i / n) * W;
          const fi = voice.freq[Math.floor((i / n) * bars) % bars] || 0;
          // idle heartbeat sine + voice-driven jitter
          const idle = Math.sin(i * 0.5 + st.t * 3) * (2 + amp * 2);
          const y = midY - (fi * (H * 0.42) * (0.5 + amp * 1.6)) - idle;
          i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();
        // bright moving pulse dot riding the line
        const px = ((st.t * 60) % W);
        ctx.shadowBlur = 12; ctx.fillStyle = WH(0.9);
        ctx.beginPath(); ctx.arc(px, midY - Math.sin(px * 0.05 + st.t * 3) * (2 + amp * 6), 2.5 + amp * 2, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
        st.raf = requestAnimationFrame(frame);
        return;
      }

      // ── FULL MODE: the 3D reactor ──
      const sway = (Math.sin(st.t * 0.55) * 8 + Math.sin(st.t * 1.9) * 3) * (1 + amp * 1.1);
      const bob = Math.sin(st.t * 0.85) * 4;
      const cx = W / 2 + sway, cy = H / 2 + bob, R = Math.min(W, H) * 0.23;
      st.tiltX += (st.tgX - st.tiltX) * 0.08;
      st.tiltY += (st.tgY - st.tiltY) * 0.08;
      const spk = 1 + amp * 0.7 + Math.sin(st.t * 2.4) * 0.03;

      ctx.clearRect(0, 0, W, H);
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';

      // ── outer glow halo (breathes with the voice) ──
      const halo = ctx.createRadialGradient(cx, cy, R * 0.15, cx, cy, R * 2.4);
      halo.addColorStop(0, A(0.14 + amp * 0.16)); halo.addColorStop(0.5, B(0.05 + amp * 0.06)); halo.addColorStop(1, 'transparent');
      ctx.fillStyle = halo; ctx.fillRect(0, 0, W, H);

      // ── outer HUD tick ring (degree markers, slow rotate) ──
      const tickR = R * 1.7, ticks = 60;
      for (let i = 0; i < ticks; i++) {
        const ang = (i / ticks) * Math.PI * 2 + st.t * 0.15;
        const long = i % 5 === 0;
        const r1 = tickR, r2 = tickR + (long ? 7 : 3.5);
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(ang) * r1, cy + Math.sin(ang) * r1);
        ctx.lineTo(cx + Math.cos(ang) * r2, cy + Math.sin(ang) * r2);
        ctx.strokeStyle = B(long ? 0.5 : 0.22); ctx.lineWidth = long ? 1.4 : 1;
        ctx.stroke();
      }

      // ── segmented HUD targeting arcs (counter-rotating, gaps) ──
      const arcs = [
        { r: 1.28, col: B, dir: 1, segs: [[0, 1.1], [2.0, 3.0], [3.8, 5.2]], w: 2 },
        { r: 1.46, col: A, dir: -0.7, segs: [[0.4, 2.2], [3.0, 4.0], [4.6, 6.0]], w: 1.6 },
        { r: 1.62, col: B, dir: 0.5, segs: [[1.0, 2.4], [3.4, 5.6]], w: 1.4 },
      ];
      arcs.forEach(ac => {
        const off = st.t * ac.dir;
        ac.segs.forEach(sg => {
          ctx.beginPath();
          ctx.arc(cx, cy, R * ac.r, sg[0] + off, sg[1] + off);
          ctx.strokeStyle = ac.col(0.55 + amp * 0.4); ctx.lineWidth = ac.w + amp * 2;
          ctx.shadowColor = ac.col(0.9); ctx.shadowBlur = 7 + amp * 12;
          ctx.stroke();
        });
      });
      ctx.shadowBlur = 0;

      // ── rotating 3D icosahedron cage ──
      const pts = ICO.v.map(p => { const [x, y, z] = rot3(p[0], p[1], p[2]); return proj(x, y, z, cx, cy, R * 0.95); });
      ICO.edges.forEach(([i, j]) => {
        const p1 = pts[i], p2 = pts[j], front = (p1.z + p2.z) > -0.2;
        ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y);
        ctx.strokeStyle = front ? A(0.5 + amp * 0.3) : A(0.12); ctx.lineWidth = front ? 1.2 : 0.8;
        ctx.stroke();
      });
      // vertex nodes
      pts.forEach(p => { if (p.z > -0.2) { ctx.beginPath(); ctx.arc(p.x, p.y, 1.6 * p.s, 0, Math.PI * 2); ctx.fillStyle = B(0.8); ctx.fill(); } });

      // ── live radial audio spectrum (the voice-reactive centerpiece) ──
      const bars = voice.freq.length, baseR = R * 1.02;
      for (let i = 0; i < bars; i++) {
        // mirror the spectrum around the circle for symmetry
        const f = voice.freq[i] * (0.4 + amp * 1.4);
        const len = R * (0.06 + f * 0.9);
        for (const sgn of [1, -1]) {
          const ang = (i / bars) * Math.PI * (sgn > 0 ? 1 : -1) - Math.PI / 2 + st.t * 0.05;
          const x1 = cx + Math.cos(ang) * baseR, y1 = cy + Math.sin(ang) * baseR;
          const x2 = cx + Math.cos(ang) * (baseR + len), y2 = cy + Math.sin(ang) * (baseR + len);
          const g = ctx.createLinearGradient(x1, y1, x2, y2);
          g.addColorStop(0, B(0.7)); g.addColorStop(1, A(0.0));
          ctx.strokeStyle = g; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
        }
      }

      // ── inbound particle streams (flow toward the core) ──
      streams.forEach(pt => {
        pt.r -= pt.spd; pt.a += pt.drift + 0.004;
        if (pt.r < 0.45) { pt.r = 1.5 + Math.random() * 0.7; }
        const rr = R * pt.r;
        const x = cx + Math.cos(pt.a) * rr, y = cy + Math.sin(pt.a) * rr;
        ctx.beginPath(); ctx.arc(x, y, pt.size * (1 + amp), 0, Math.PI * 2);
        ctx.fillStyle = (pt.r > 1 ? B : A)(0.7); ctx.fill();
      });

      // ── sweeping scan beam ──
      const sweep = st.t * 1.7 % (Math.PI * 2);
      ctx.beginPath(); ctx.arc(cx, cy, R * 1.15, sweep, sweep + 0.5);
      ctx.strokeStyle = WH(0.55); ctx.lineWidth = 2; ctx.shadowColor = B(0.9); ctx.shadowBlur = 10; ctx.stroke(); ctx.shadowBlur = 0;

      // ── flaring plasma core ──
      const coreR = R * 0.4 * spk;
      const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR);
      core.addColorStop(0, WH(1)); core.addColorStop(0.3, WH(0.85)); core.addColorStop(0.55, A(0.9)); core.addColorStop(0.85, B(0.4)); core.addColorStop(1, 'transparent');
      ctx.fillStyle = core; ctx.beginPath(); ctx.arc(cx, cy, coreR, 0, Math.PI * 2); ctx.fill();
      // lens-flare cross spikes (longer while speaking)
      const flare = coreR * (2.4 + amp * 3);
      ctx.strokeStyle = WH(0.35 + amp * 0.4); ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(cx - flare, cy); ctx.lineTo(cx + flare, cy); ctx.moveTo(cx, cy - flare); ctx.lineTo(cx, cy + flare); ctx.stroke();
      // spinning iris
      ctx.strokeStyle = WH(0.5); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(cx, cy, coreR * 0.6, st.t, st.t + 4.2); ctx.stroke();

      ctx.restore();
      st.raf = requestAnimationFrame(frame);
    }
    // switch between full 3D reactor and the compact waveform, resizing the canvas
    st.setCompact = (compact) => {
      if (st.compact === compact) return;
      st.compact = compact;
      if (compact) { canvas.width = 160; canvas.height = 52; canvas.classList.add('jv-compact'); }
      else { canvas.width = 150; canvas.height = 150; canvas.classList.remove('jv-compact'); }
    };
    st.raf = requestAnimationFrame(frame);
    return st;
  }

  const reactorSmall = makeReactor($('jarvisCanvas'), {});

  // ── responsive: full reactor when there's room, compact waveform when the
  //    window/sidebar is small so nothing gets chopped ──
  // hysteresis so it doesn't flicker right at the threshold
  let _jvCompact = false;
  function updateJarvisMode() {
    const h = window.innerHeight;
    const compact = _jvCompact ? h < 760 : h < 720; // enter <720, leave >760
    if (compact === _jvCompact) return;
    _jvCompact = compact;
    orb.classList.toggle('jv-compact-orb', compact);
    if (reactorSmall.setCompact) reactorSmall.setCompact(compact);
  }
  window.addEventListener('resize', updateJarvisMode);
  setTimeout(updateJarvisMode, 60);

  // mouse parallax for the sidebar orb
  orb.addEventListener('mousemove', e => {
    const r = orb.getBoundingClientRect();
    reactorSmall.tgX = ((e.clientX - r.left) / r.width - 0.5) * 1.4;
    reactorSmall.tgY = ((e.clientY - r.top) / r.height - 0.5) * -1.4;
  });
  orb.addEventListener('mouseleave', () => { reactorSmall.tgX = 0; reactorSmall.tgY = 0; });

  // ── captions: exact text of each mp3, keyed by filename ──
  const CAPTIONS = {
    'jarvishelp.mp3': 'At your service, Agent. How may I assist you today?',
    'jarvishelp2.mp3': 'Always a pleasure to be at your service. What seems to be the priority this time, sir?',
    'vbhelp.mp3': "To acquire the VB Audio Cable, simply navigate to the link provided below. Please ensure you download either the 64-bit or ARM64 version depending on your system's architecture. Should the primary installation encounter any issues, I suggest attempting the alternative version.",
    'vbhelp2.mp3': 'I have located the direct link for the VB Audio Cable below. You will want to select either the 64-bit or the ARM64 package, depending on your current operating system. If the initial setup fails to initialize properly, please proceed with the secondary option.',
    'setup.mp3': 'To begin the tutorial process, please direct your attention below. You may select from Snapchat Web, Telegram Web, Google, Discord, or Windows to determine precisely how your environment should be optimized and resolved. Once you have selected the configuration blueprint tailored for you, I advise reading through the material thoroughly, from the initial step to the final implementation, to ensure optimal results.',
    'setup2.mp3': 'The tutorial process is initialized and awaiting your input. Please choose your target platform below—whether it be Snapchat Web, Telegram Web, Google, Discord, or the native Windows architecture. After selecting the setup guide best suited to your needs, I recommend reviewing the instructions meticulously from top to bottom for a flawless integration.',
    'tut.mp3': 'The full setup video and feature showcase is ready right here. Just click the play button inside the video box to watch the tutorial.',
    'tut2.mp3': 'You can find the complete tutorial and showcase video right here. Simply press play on the video player below to start the guide.',
  };

  let _typeTimer = null, _captionEl = $('jarvisCaption');
  function typeCaption(text, durationSec, targetEl) {
    const el = targetEl || _captionEl;
    if (!el) return;
    _captionEl = el;
    clearInterval(_typeTimer);
    el.textContent = '';
    let i = 0;
    const cursor = '<span class="jv-cursor">&nbsp;</span>';
    const step = (durationSec && durationSec > 0.5) ? Math.max(14, Math.min(45, (durationSec * 1000 * 0.92) / text.length)) : 30;
    _typeTimer = setInterval(() => {
      i++;
      el.innerHTML = text.slice(0, i).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])) + (i < text.length ? cursor : '');
      if (i >= text.length) clearInterval(_typeTimer);
    }, step);
  }

  // play an assistant voice line (random variant) + type its caption + make the
  // reactor pulse to the ACTUAL voice amplitude via a Web Audio analyser.
  let _jvAudio = null, _jvCtx = null, _jvAnalyser = null, _jvRaf = 0, _jvWave = null, _jvFreq = null;
  function stopAmp() {
    if (_jvRaf) cancelAnimationFrame(_jvRaf); _jvRaf = 0;
    voice.amp = 0; voice.freq.fill(0);
  }
  function jvSpeak(variants, captionEl) {
    if (!jarvisEnabled) return;   // he's turned off — stay silent
    try {
      stopSpeak();
      const pick = variants[Math.floor(Math.random() * variants.length)];
      const p = path.join(__dirname, 'assets', pick);
      if (!fs.existsSync(p)) return;
      _jvAudio = new Audio('file:///' + p.replace(/\\/g, '/'));
      _jvAudio.volume = 1;
      _jvAudio.crossOrigin = 'anonymous';
      orb.classList.add('speaking');

      // analyser → feeds the shared `voice` (amplitude + frequency spectrum) so
      // every open reactor dances to the real voice.
      try {
        if (!_jvCtx) _jvCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (_jvCtx.state === 'suspended') _jvCtx.resume();
        const srcNode = _jvCtx.createMediaElementSource(_jvAudio);
        _jvAnalyser = _jvCtx.createAnalyser(); _jvAnalyser.fftSize = 128; _jvAnalyser.smoothingTimeConstant = 0.72;
        _jvWave = new Uint8Array(_jvAnalyser.fftSize);
        _jvFreq = new Uint8Array(_jvAnalyser.frequencyBinCount);
        srcNode.connect(_jvAnalyser); _jvAnalyser.connect(_jvCtx.destination);
        const nBars = voice.freq.length;
        const tick = () => {
          _jvAnalyser.getByteTimeDomainData(_jvWave);
          let sum = 0; for (let i = 0; i < _jvWave.length; i++) { const v = (_jvWave[i] - 128) / 128; sum += v * v; }
          voice.amp = Math.min(1, Math.sqrt(sum / _jvWave.length) * 3.4);
          // downsample the frequency bins into voice.freq (0..1), smoothed
          _jvAnalyser.getByteFrequencyData(_jvFreq);
          const bins = _jvFreq.length;
          for (let b = 0; b < nBars; b++) {
            const idx = Math.floor((b / nBars) * bins * 0.8); // skip the very top (mostly empty)
            const target = _jvFreq[idx] / 255;
            voice.freq[b] += (target - voice.freq[b]) * 0.5;
          }
          _jvRaf = requestAnimationFrame(tick);
        };
        tick();
      } catch (_) {
        const pump = () => { voice.amp = 0.6; }; pump(); _jvAudio.addEventListener('timeupdate', pump);
      }

      _jvAudio.addEventListener('loadedmetadata', () => {
        if (captionEl && CAPTIONS[pick]) typeCaption(CAPTIONS[pick], _jvAudio.duration, captionEl);
      });
      _jvAudio.addEventListener('ended', () => { orb.classList.remove('speaking'); stopAmp(); });
      _jvAudio.play().catch(() => {});
    } catch (_) {}
  }
  function stopSpeak() {
    if (_jvAudio) { try { _jvAudio.pause(); } catch (_) {} _jvAudio = null; }
    orb.classList.remove('speaking'); stopAmp();
    clearInterval(_typeTimer);
  }

  // lazily build a reactor on a canvas (once it's visible/sized) + add mouse tilt
  const _reactors = {};
  function ensureReactor(canvasId) {
    if (_reactors[canvasId]) return _reactors[canvasId];
    const cv = $(canvasId); if (!cv) return null;
    const r = makeReactor(cv, {}); _reactors[canvasId] = r;
    cv.addEventListener('mousemove', e => { const b = cv.getBoundingClientRect(); r.tgX = ((e.clientX - b.left) / b.width - 0.5) * 1.6; r.tgY = ((e.clientY - b.top) / b.height - 0.5) * -1.6; });
    cv.addEventListener('mouseleave', () => { r.tgX = 0; r.tgY = 0; });
    return r;
  }

  function openJarvis() {
    if (!jarvisEnabled) return;   // disabled — don't open his overlay
    modal.classList.remove('hidden');
    ensureReactor('jarvisCanvasLg');
    jvSpeak(['jarvishelp.mp3', 'jarvishelp2.mp3'], $('jarvisCaption'));
  }
  function closeJarvis() { modal.classList.add('hidden'); }

  orb.addEventListener('click', openJarvis);
  // whole Jarvis area (waveform line + J.A.R.V.I.S label) opens the overlay too,
  // so the compact waveform is just as clickable as the full body
  const sideJarvisEl = $('sideJarvis');
  if (sideJarvisEl) { sideJarvisEl.style.cursor = 'pointer'; sideJarvisEl.addEventListener('click', e => { if (!e.target.closest('.jarvis-orb')) openJarvis(); }); }
  const jClose = $('jarvisClose'); if (jClose) jClose.addEventListener('click', () => { closeJarvis(); stopSpeak(); });
  modal.addEventListener('click', e => { if (e.target === modal) { closeJarvis(); stopSpeak(); } });

  // helpers to open each sub-overlay (build its reactor + speak its line)
  function openVb() {
    closeJarvis(); const m = $('vbModal'); if (m) m.classList.remove('hidden');
    ensureReactor('jvCanvasVb'); jvSpeak(['vbhelp.mp3', 'vbhelp2.mp3'], $('vbCaption'));
  }
  function openSetup(fromJarvis) {
    closeJarvis(); const m = $('setupModal'); if (m) m.classList.remove('hidden');
    const back = $('setupBack'); if (back) back.classList.toggle('hidden', !fromJarvis); // only show Back when opened via Jarvis
    const panel = $('setupJarvisPanel'); if (panel) panel.classList.toggle('hidden', !fromJarvis); // Jarvis panel only when he brought you here
    if (fromJarvis) { ensureReactor('jvCanvasSetup'); jvSpeak(['setup.mp3', 'setup2.mp3'], $('setupCaption')); }
  }
  function openTut() {
    closeJarvis(); const m = $('tutModal'), iframe = $('tutIframe');
    if (iframe) iframe.src = 'https://www.youtube.com/embed/dQw4w9WgXcQ'; // rickroll placeholder — swap the id later
    if (m) m.classList.remove('hidden');
    ensureReactor('jvCanvasTut'); jvSpeak(['tut.mp3', 'tut2.mp3'], $('tutCaption'));
  }
  // the three options
  modal.querySelectorAll('.jv-opt').forEach(btn => {
    btn.addEventListener('click', () => {
      const which = btn.dataset.jv;
      if (which === 'vb') openVb();
      else if (which === 'setup') openSetup(true);
      else if (which === 'tut') openTut();
    });
  });
  // expose openSetup so the top-left banner button can share it (without a Back button)
  window._openSetupOverlay = () => openSetup(false);

  // ── back buttons on every sub-overlay → return to the assistant overlay ──
  function goBack() {
    stopSpeak();
    ['vbModal', 'tutModal', 'setupModal'].forEach(id => { const m = $(id); if (m) m.classList.add('hidden'); });
    const iframe = $('tutIframe'); if (iframe) iframe.src = ''; // stop video
    openJarvis();
  }
  document.querySelectorAll('[data-jvback]').forEach(b => b.addEventListener('click', goBack));

  // close buttons (✕) + backdrop clicks on the sub-overlays
  const vbClose = $('vbClose'); if (vbClose) vbClose.addEventListener('click', () => { $('vbModal').classList.add('hidden'); stopSpeak(); });
  const vbModalEl = $('vbModal'); if (vbModalEl) vbModalEl.addEventListener('click', e => { if (e.target === vbModalEl) { vbModalEl.classList.add('hidden'); stopSpeak(); } });
  function closeTut() { const tm = $('tutModal'), iframe = $('tutIframe'); if (tm) tm.classList.add('hidden'); if (iframe) iframe.src = ''; stopSpeak(); }
  const tutClose = $('tutClose'); if (tutClose) tutClose.addEventListener('click', closeTut);
  const tutModalEl = $('tutModal'); if (tutModalEl) tutModalEl.addEventListener('click', e => { if (e.target === tutModalEl) closeTut(); });

  // apply the saved on/off state now that everything is wired
  applyJarvisEnabled(jarvisEnabled);
})();

// ─── Social buttons (Instagram / Discord / Messages) ─────────────────────────
// Each just opens its own overlay for now — the overlays are blank placeholders
// we'll fill in later.
(function initSocialButtons() {
  const open = id => { const m = document.getElementById(id); if (m) m.classList.remove('hidden'); };
  const wire = (btnId, modalId) => {
    const b = document.getElementById(btnId);
    if (b) b.addEventListener('click', () => open(modalId));
  };
  wire('socialInsta',   'instaModal');
  wire('socialDiscord', 'discordModal');

  // close via the ✕ button or clicking the backdrop
  document.querySelectorAll('#instaModal, #discordModal').forEach(modal => {
    modal.addEventListener('click', e => {
      if (e.target === modal || e.target.closest('[data-social-close]')) modal.classList.add('hidden');
    });
  });
})();

// ─── Prompt To Image (free AI image gen via Pollinations — no key needed) ─────
(function initPromptToImage() {
  const $ = id => document.getElementById(id);
  const promptEl = $('p2iPrompt'), sizeEl = $('p2iSize'), enhanceEl = $('p2iEnhance');
  const genBtn = $('p2iGenerate'), hintEl = $('p2iHint');
  const emptyEl = $('p2iEmpty'), loadingEl = $('p2iLoading'), loadingTxt = $('p2iLoadingTxt'), imgEl = $('p2iImg');
  const actionsEl = $('p2iResultActions'), saveBtn = $('p2iSave'), regenBtn = $('p2iRegen'), openBtn = $('p2iOpen');
  if (!promptEl || !genBtn) return;

  let currentUrl = '';   // the live image URL being shown
  let busy = false;
  let selectedModel = 'flux';

  // ── free API key (Pollinations) — unlocks the premium models ──
  const KEY_PATH = path.join(require('os').homedir(), '.endless-vv-p2i.json');
  let apiKey = '';
  try { apiKey = (JSON.parse(fs.readFileSync(KEY_PATH, 'utf8')).token || '').trim(); } catch (_) {}
  function saveKey(k) { apiKey = (k || '').trim(); try { fs.writeFileSync(KEY_PATH, JSON.stringify({ token: apiKey })); } catch (_) {} }

  function setHint(txt, isErr) { if (hintEl) { hintEl.textContent = txt; hintEl.classList.toggle('err', !!isErr); } }
  function showState(state) { // 'empty' | 'loading' | 'image'
    if (emptyEl) emptyEl.classList.toggle('hidden', state !== 'empty');
    if (loadingEl) loadingEl.classList.toggle('hidden', state !== 'loading');
    if (imgEl) imgEl.classList.toggle('hidden', state !== 'image');
    if (actionsEl) actionsEl.classList.toggle('hidden', state !== 'image');
  }

  // The free (keyless) Pollinations tier exposes ONE underlying model, so real
  // variety comes from style prompting. Each "Model" here maps to a style suffix
  // that genuinely changes the look, plus whether to auto-enhance.
  const STYLES = {
    flux:       { suffix: '', enhance: true },
    turbo:      { suffix: '', enhance: false },
    realistic:  { suffix: ', photorealistic, ultra detailed, 8k, sharp focus, professional photography, natural lighting', enhance: true },
    cinematic:  { suffix: ', cinematic film still, dramatic lighting, depth of field, 35mm, movie scene, moody', enhance: true },
    anime:      { suffix: ', anime style, cel shaded, vibrant colors, detailed anime illustration, studio quality', enhance: true },
    render3d:   { suffix: ', 3d render, octane render, cinema4d, subsurface scattering, ultra detailed, ray tracing', enhance: true },
    digital:    { suffix: ', digital painting, concept art, artstation, highly detailed, trending', enhance: true },
    oil:        { suffix: ', oil painting, thick brush strokes, classical fine art, canvas texture', enhance: true },
    watercolor: { suffix: ', watercolor painting, soft washes, delicate, paper texture, hand painted', enhance: true },
    fantasy:    { suffix: ', epic fantasy art, magical, ethereal glow, dramatic, richly detailed', enhance: true },
    cyberpunk:  { suffix: ', cyberpunk, neon lights, futuristic, blade runner aesthetic, glowing, rainy night', enhance: true },
    comic:      { suffix: ', comic book art, bold ink outlines, cel shading, graphic novel style', enhance: true },
    pixel:      { suffix: ', pixel art, 16-bit, retro game sprite, crisp pixels', enhance: false },
    lowpoly:    { suffix: ', low poly 3d, geometric, flat shading, isometric, clean', enhance: false },
  };
  // premium (real) Pollinations models — need the sk_ key sent as an Authorization
  // header, so these are fetched (not loaded via <img src>). Values are the real
  // model ids from the Pollinations image-models list.
  const PREMIUM = new Set(['gptimage', 'nanobanana-2-lite', 'ideogram-v4-turbo', 'qwen-image', 'zimage', 'klein', 'grok-imagine', 'nova-canvas', 'p-image']);
  const isPremium = m => PREMIUM.has(m);

  function buildUrl(prompt) {
    const [w, h] = (sizeEl.value || '1024x1024').split('x');
    const params = new URLSearchParams({
      width: w, height: h,
      seed: String(Math.floor(Math.random() * 1e9)), // fresh seed → no cache collision
      nologo: 'true', referrer: 'endless-voice-video',
    });
    let fullPrompt = prompt;
    if (isPremium(selectedModel) && apiKey) {
      params.set('model', selectedModel); // real premium model; auth via header at fetch time
      if (enhanceEl && enhanceEl.checked) params.set('enhance', 'true');
    } else {
      // free tier: one engine + a style suffix that genuinely changes the look
      const style = STYLES[selectedModel] || STYLES.flux;
      fullPrompt = prompt + style.suffix;
      if (style.enhance && enhanceEl && enhanceEl.checked) params.set('enhance', 'true');
    }
    return 'https://image.pollinations.ai/prompt/' + encodeURIComponent(fullPrompt) + '?' + params.toString();
  }

  let lastBlobUrl = '';   // object URL for premium results (revoke on next gen)
  let saveBytes = null;   // raw bytes of the current image, for Save
  function finish(ok) { busy = false; genBtn.disabled = false; genBtn.textContent = '✨ Generate Image'; }

  async function generate() {
    const prompt = promptEl.value.trim();
    if (!prompt) { setHint('Type a prompt describing the image first.', true); promptEl.focus(); return; }
    if (busy) return;
    if (isPremium(selectedModel) && !apiKey) { setHint('That model needs your free API key — add it above the image.', true); return; }
    busy = true; genBtn.disabled = true; genBtn.textContent = 'Generating…';
    setHint('Cooking up your image… (HD models can take ~15–40s)');
    showState('loading'); if (loadingTxt) loadingTxt.textContent = 'Generating…';
    if (lastBlobUrl) { URL.revokeObjectURL(lastBlobUrl); lastBlobUrl = ''; }
    saveBytes = null;

    const url = buildUrl(prompt);
    const premium = isPremium(selectedModel) && apiKey;
    const slowTimer = setTimeout(() => { if (busy && loadingTxt) loadingTxt.textContent = 'Still working… HD images take longer'; }, 12000);

    if (premium) {
      // premium: fetch with the sk_ key in the Authorization header (can't use <img src>)
      try {
        const res = await fetch(url, { headers: { Authorization: 'Bearer ' + apiKey } });
        clearTimeout(slowTimer);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const buf = await res.arrayBuffer();
        saveBytes = new Uint8Array(buf);
        lastBlobUrl = URL.createObjectURL(new Blob([buf], { type: res.headers.get('Content-Type') || 'image/jpeg' }));
        currentUrl = lastBlobUrl;
        imgEl.src = lastBlobUrl; showState('image');
        setHint('Done (premium model). Save it, regenerate, or tweak the prompt.');
      } catch (e) {
        showState('empty');
        setHint('Premium generation failed (' + (e.message || 'error') + '). Check your API key or try another model.', true);
      }
      finish();
      return;
    }

    // free tier: load directly via <img src> (no header needed)
    const probe = new Image();
    probe.crossOrigin = 'anonymous';
    let done = false;
    probe.onload = () => {
      done = true; clearTimeout(slowTimer);
      currentUrl = url; saveBytes = null;
      imgEl.src = url; showState('image');
      setHint('Done. Save it, regenerate for a new take, or tweak the prompt.');
      finish();
    };
    probe.onerror = () => {
      if (done) return; done = true; clearTimeout(slowTimer);
      showState('empty');
      setHint('Could not generate — check your connection and try again.', true);
      finish();
    };
    probe.src = url;
  }

  genBtn.addEventListener('click', generate);
  if (regenBtn) regenBtn.addEventListener('click', generate); // new seed → fresh variation
  promptEl.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) generate(); });

  // Save → write the bytes to disk + reveal. Premium already has the bytes
  // (fetched with the key); free ones we fetch here.
  if (saveBtn) saveBtn.addEventListener('click', async () => {
    if (!currentUrl) return;
    saveBtn.disabled = true; saveBtn.textContent = 'Saving…';
    try {
      let bytes = saveBytes;
      if (!bytes) { const res = await fetch(currentUrl); bytes = new Uint8Array(await res.arrayBuffer()); }
      const fp = await ipcRenderer.invoke('save-generated-image', { buffer: bytes });
      setHint('Saved to ' + fp);
    } catch (_) { setHint('Save failed — try again.', true); }
    saveBtn.disabled = false; saveBtn.textContent = '💾 Save Image';
  });

  // Open Full Size: for premium (blob) images, save first then reveal; free = open URL
  if (openBtn) openBtn.addEventListener('click', async () => {
    if (!currentUrl) return;
    if (saveBytes) { try { await ipcRenderer.invoke('save-generated-image', { buffer: saveBytes }); } catch (_) {} }
    else require('electron').shell.openExternal(currentUrl);
  });

  // ── custom Models dropdown ──
  const ddBtn = $('p2iModelBtn'), ddBtnTxt = $('p2iModelBtnTxt'), ddMenu = $('p2iModelMenu');
  function closeDD() { if (ddMenu) ddMenu.classList.add('hidden'); }
  if (ddBtn) ddBtn.addEventListener('click', e => { e.stopPropagation(); ddMenu.classList.toggle('hidden'); });
  document.addEventListener('click', e => { if (!e.target.closest('#p2iModelDD')) closeDD(); });
  if (ddMenu) ddMenu.addEventListener('click', e => {
    const opt = e.target.closest('.p2i-dd-opt'); if (!opt) return;
    const premium = opt.dataset.premium === '1';
    if (premium && !apiKey) { setHint('That model needs a free API key — grab one below to unlock it.', true); return; } // locked
    ddMenu.querySelectorAll('.p2i-dd-opt').forEach(o => o.classList.remove('selected'));
    opt.classList.add('selected');
    selectedModel = opt.dataset.val;
    if (ddBtnTxt) ddBtnTxt.textContent = opt.textContent.replace(' 🔒', '');
    closeDD();
  });
  // reflect locked/unlocked state of premium options based on whether a key is saved
  function refreshLocks() {
    document.querySelectorAll('#p2iModelMenu .p2i-dd-opt.locked').forEach(o => {
      o.classList.toggle('unlocked', !!apiKey);
      o.title = apiKey ? '' : 'To use this for FREE, click Get API Key below, sign up, and paste your key to unlock.';
    });
  }

  // ── API key box ──
  const keyGet = $('p2iKeyGet'), keyInput = $('p2iKeyInput'), keySave = $('p2iKeySave'), keyStatus = $('p2iKeyStatus');
  function showKeyStatus() {
    if (!keyStatus) return;
    if (apiKey) { keyStatus.textContent = '✓ API key saved — premium models unlocked.'; keyStatus.classList.add('ok'); }
    else { keyStatus.textContent = ''; keyStatus.classList.remove('ok'); }
  }
  if (keyInput && apiKey) keyInput.value = apiKey;
  if (keyGet) keyGet.addEventListener('click', () => require('electron').shell.openExternal('https://enter.pollinations.ai'));
  if (keySave) keySave.addEventListener('click', () => {
    saveKey(keyInput ? keyInput.value : '');
    refreshLocks(); showKeyStatus();
    if (!apiKey) { setHint('Key cleared — premium models locked again.'); }
    else setHint('API key saved. Premium models are now unlocked in the Models list.');
  });
  refreshLocks(); showKeyStatus();
})();

// ─── Endless Desk (remote desktop) ─────────────────────────────
// UI + local session wiring. The transport (signaling + WebRTC) plugs into the
// clearly-marked seams below — see edkSignal() and sendInput(). Nothing here
// reaches the network yet, so the page is fully clickable and testable before
// any backend exists.
(function initEndlessDesk() {
  const $ = id => document.getElementById(id);
  const screen = $('edkScreen');
  if (!screen) return;   // page not present

  const WORKER   = 'https://yellow-king-1aaf.nochillizme.workers.dev';
  const ID_PATH  = path.join(require('os').homedir(), '.endless-desk-id.json');
  // Public STUN only. ~80-85% of connections get a direct peer-to-peer path from
  // this alone; the rest need a TURN relay, which is the one piece that costs
  // money to run. Add it to this list when there's one to point at.
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];

  const groupId = id => String(id).replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3');

  // The host this proxies to is slow enough that a request which writes can
  // occasionally exceed Cloudflare's origin timeout and come back 5xx. Those
  // are transient, so retry them briefly rather than surfacing a hard failure
  // — a one-off blip shouldn't leave the user staring at "unavailable".
  // A 4xx or a well-formed {success:false} is a real answer and is NOT retried.
  async function api(route, payload, tries) {
    const attempts = tries || 3;
    let lastErr = null;

    for (let i = 0; i < attempts; i++) {
      if (i) await new Promise(r => setTimeout(r, 600 * i));
      let res;
      try {
        res = await fetch(WORKER + '/edk-' + route, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload || {}),
        });
      } catch (e) {
        lastErr = new Error('Could not reach the server.');
        continue;                       // network blip — worth retrying
      }

      if (res.status >= 500) {
        lastErr = new Error('Server busy, retrying…');
        continue;                       // 522/502/503 — transient, retry
      }

      let j = null;
      try { j = await res.json(); } catch (_) {}
      if (!j) { lastErr = new Error('Server did not respond properly.'); continue; }
      if (!j.success) throw new Error(j.error || 'Request failed.');   // real answer
      return j;
    }
    throw lastErr || new Error('Request failed.');
  }

  // ── Your own ID ──────────────────────────────────────────────
  // 9 digits, shown in 3-3-3 groups like AnyDesk/TeamViewer. The SERVER issues
  // it — one per install, keyed to this device — so two people can never end up
  // holding the same ID. Cached locally only to avoid re-asking on every launch;
  // the server remains the source of truth, so wiping the cache file (or
  // reinstalling) gets the same ID back rather than a new one.
  const hwid = (typeof window._getHwid === 'function') ? window._getHwid() : 'unknown';
  let myId = null;

  function loadCachedId() {
    try {
      const j = JSON.parse(fs.readFileSync(ID_PATH, 'utf8'));
      if (j && /^\d{9}$/.test(j.id) && j.hwid === hwid) return j.id;
    } catch (_) {}
    return null;
  }
  function cacheId(id) {
    try { fs.writeFileSync(ID_PATH, JSON.stringify({ id, hwid }, null, 2)); } catch (_) {}
  }

  function paintMyId(text) { $('edkMyId').textContent = text; }

  async function claimMyId() {
    const cached = loadCachedId();
    if (cached) { myId = cached; paintMyId(groupId(myId)); }
    else paintMyId('· · ·');

    try {
      const j = await api('claim', { hwid });
      myId = j.id;
      cacheId(myId);
      paintMyId(groupId(myId));
      $('edkAllowIncoming').disabled = false;
      // Clear any Retry affordance a previous failure left behind.
      $('edkCopyId').textContent = '📋 Copy';
      $('edkCopyId').onclick = null;
      setHint('Share your ID with a friend, or paste theirs above to connect.');
    } catch (e) {
      if (!myId) {
        paintMyId('unavailable');
        setHint('Could not get your Endless Desk ID — the server is busy. Click Retry.', true);
        $('edkAllowIncoming').disabled = true;
        // Offer a way back without restarting the app.
        const copyBtn = $('edkCopyId');
        copyBtn.textContent = '↻ Retry';
        copyBtn.onclick = () => {
          copyBtn.textContent = '📋 Copy';
          copyBtn.onclick = null;
          claimMyId();
        };
      }
      // If we had a cached ID we keep showing it — it's still valid, we just
      // couldn't confirm it this launch.
    }
  }

  $('edkCopyId').addEventListener('click', () => {
    if (!myId) return;
    try {
      require('electron').clipboard.writeText(myId);
      if (window._evToast) window._evToast('Endless Desk ID copied', '📋');
    } catch (_) {}
  });

  // ── State ────────────────────────────────────────────────────
  let session = null;        // { peerId, pc, stream, input, controlling }
  let statsTimer = null;

  function setDeskStatus(msg, kind) {
    const el = $('edkStatus');
    el.textContent = msg;
    el.classList.toggle('ok',  kind === 'ok');
    el.classList.toggle('err', kind === 'err');
  }
  function setHint(msg, isErr) {
    const el = $('edkHint');
    el.textContent = msg;
    el.classList.toggle('err', !!isErr);
  }
  function show(id, on) { $(id).classList.toggle('hidden', !on); }

  function setPhase(phase) {   // 'idle' | 'connecting' | 'live'
    show('edkEmpty',      phase === 'idle');
    show('edkLoading',    phase === 'connecting');
    show('edkVideo',      phase === 'live');
    show('edkBar',        phase === 'live');
    show('edkConnect',    phase !== 'live');
    show('edkDisconnect', phase === 'live');
    $('edkConnect').disabled = (phase === 'connecting');
    $('edkPeerId').disabled  = (phase !== 'idle');
  }

  // Format the ID field as it's typed: digits only, spaced 3-3-3.
  const peerInput = $('edkPeerId');
  peerInput.addEventListener('input', () => {
    const digits = peerInput.value.replace(/\D/g, '').slice(0, 9);
    peerInput.value = digits.replace(/(\d{3})(?=\d)/g, '$1 ').trim();
  });
  peerInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') $('edkConnect').click();
  });

  // ── WebRTC plumbing ──────────────────────────────────────────
  // Roles: the CALLER (you clicked Connect) receives the other machine's screen.
  // The CALLEE (someone connected to you) captures and sends its screen. Only
  // the handshake goes through the server; the video itself is peer-to-peer.
  function newPeerConnection(peerId) {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    pc.onicecandidate = e => {
      if (!e.candidate || !myId) return;
      // Fire-and-forget: a dropped candidate just costs one possible path, and
      // ICE keeps trying others. Failing the whole call over it would be worse.
      api('ice', { from: myId, hwid, to: peerId, cand: e.candidate.toJSON() }).catch(() => {});
    };

    pc.onconnectionstatechange = () => {
      if (!session || session.peerId !== peerId) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        stopSignalPoll();          // handshake done; no reason to keep polling
        setPhase('live');
        setDeskStatus('Connected to ' + groupId(peerId) + '.', 'ok');
        startStats();
      } else if (st === 'failed') {
        endSession('Connection failed — no direct route between the two PCs.');
        setHint('Some networks block direct connections. A relay server is needed for those.', true);
      } else if (st === 'disconnected' || st === 'closed') {
        endSession('Disconnected.');
      }
    };

    return pc;
  }

  // Grab this machine's screen to send to whoever connected to us.
  async function captureMyScreen(withAudio) {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 60 } },
      audio: !!withAudio,
    });
    // If they stop sharing from Chromium's own bar, tear the session down
    // rather than leaving the far end staring at a frozen frame.
    stream.getVideoTracks().forEach(t => {
      t.addEventListener('ended', () => endSession('Screen sharing stopped.'));
    });
    return stream;
  }

  // ── Outgoing: you connect to them, you watch their screen ────
  async function startCall(peerId) {
    const pc = newPeerConnection(peerId);
    session = { peerId, pc, stream: null, controlling: false, role: 'caller' };

    // We only receive video/audio; we send no media, just the input channel.
    pc.addTransceiver('video', { direction: 'recvonly' });
    if ($('edkShareAudio').checked) pc.addTransceiver('audio', { direction: 'recvonly' });

    // Data channel for mouse/keyboard. Created by the caller so both ends agree
    // on who opens it; the callee picks it up via ondatachannel.
    const input = pc.createDataChannel('edk-input', { ordered: true });
    session.input = input;

    pc.ontrack = e => {
      const v = $('edkVideo');
      if (v.srcObject !== e.streams[0]) {
        v.srcObject = e.streams[0];
        session.stream = e.streams[0];
        v.play().catch(() => {});
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await api('offer', { from: myId, hwid, to: peerId, sdp: { type: offer.type, sdp: offer.sdp } });

    startSignalPoll();
  }

  // ── Incoming: they connected to you, you send your screen ────
  async function answerCall(fromId, sdp) {
    if (session) {
      // Already busy — refuse rather than silently hijacking the live session.
      api('hangup', { from: myId, hwid, to: fromId }).catch(() => {});
      return;
    }

    setPhase('connecting');
    $('edkLoadingTxt').textContent = 'Incoming from ' + groupId(fromId) + '…';
    setDeskStatus(groupId(fromId) + ' is connecting to you…');

    const pc = newPeerConnection(fromId);
    session = { peerId: fromId, pc, stream: null, controlling: false, role: 'callee' };

    pc.ondatachannel = e => {
      // The caller's input channel. Whether we ACT on what arrives is gated by
      // the "Let them control my mouse & keyboard" checkbox, checked at the
      // moment each event lands — so unticking it cuts control off instantly.
      session.input = e.channel;
      e.channel.onmessage = ev => {
        if (!$('edkAllowControl').checked) return;
        let evt = null;
        try { evt = JSON.parse(ev.data); } catch (_) { return; }
        applyRemoteInput(evt);
      };
    };

    let stream;
    try {
      stream = await captureMyScreen($('edkShareAudio').checked);
    } catch (_) {
      // They cancelled the picker, or we have no permission.
      api('hangup', { from: myId, hwid, to: fromId }).catch(() => {});
      endSession('Declined the incoming connection.');
      return;
    }
    session.stream = stream;
    stream.getTracks().forEach(t => pc.addTrack(t, stream));

    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await api('answer', { from: myId, hwid, to: fromId, sdp: { type: answer.type, sdp: answer.sdp } });

    $('edkBarPeer').textContent = groupId(fromId);
    startSignalPoll();
  }

  // Apply one forwarded input event to THIS machine. Needs a native input
  // backend (SendInput via the main process) — until that exists the events
  // arrive and are safely ignored rather than half-applied.
  function applyRemoteInput(evt) {
    if (!evt || !ipcRenderer) return;
    ipcRenderer.send('edk-input', evt);
  }

  // ── Signaling poll ───────────────────────────────────────────
  // Only runs while a handshake is in flight, or while we're listening for
  // incoming calls. Never during a live session — once WebRTC connects, the
  // server is out of the loop entirely.
  let pollTimer = null;
  function startSignalPoll() {
    if (pollTimer) return;
    pollTimer = setInterval(drainInbox, 1500);
    drainInbox();
  }
  function stopSignalPoll() {
    // Keep polling if we're still listening for incoming calls.
    if ($('edkAllowIncoming').checked) return;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }
  function forceStopPoll() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  async function drainInbox() {
    if (!myId) return;
    let j;
    // Single attempt: this already runs on a 1.5s timer, so retrying inside it
    // would just stack overlapping requests on an already-slow host.
    try { j = await api('poll', { id: myId, hwid }, 1); }
    catch (_) { return; }   // transient — next tick tries again

    for (const m of (j.msgs || [])) {
      try {
        if (m.type === 'offer') {
          await answerCall(m.from, m.sdp);
        } else if (m.type === 'answer') {
          if (session && session.pc && session.peerId === m.from && !session.pc.currentRemoteDescription) {
            await session.pc.setRemoteDescription(new RTCSessionDescription(m.sdp));
          }
        } else if (m.type === 'ice') {
          if (session && session.pc && session.peerId === m.from) {
            // Candidates can arrive before the remote description is set; that
            // throws, and it's harmless — ICE retries on the ones that matter.
            await session.pc.addIceCandidate(new RTCIceCandidate(m.cand)).catch(() => {});
          }
        } else if (m.type === 'hangup') {
          if (session && session.peerId === m.from) endSession('The other side disconnected.');
        }
      } catch (_) { /* one bad message must not stop the rest draining */ }
    }
  }

  // ── Connect / disconnect ─────────────────────────────────────
  $('edkConnect').addEventListener('click', async () => {
    const peerId = peerInput.value.replace(/\D/g, '');
    if (peerId.length !== 9) {
      setDeskStatus('Enter a full 9-digit Endless Desk ID.', 'err');
      return;
    }
    if (!myId) {
      setDeskStatus('Your own Endless Desk ID hasn\'t loaded yet — check your connection.', 'err');
      return;
    }
    if (peerId === myId) {
      setDeskStatus("That's your own ID — enter your friend's instead.", 'err');
      return;
    }

    setPhase('connecting');
    setDeskStatus('Contacting ' + groupId(peerId) + '…');
    $('edkLoadingTxt').textContent = 'Connecting to ' + groupId(peerId) + '…';

    try {
      await startCall(peerId);
      $('edkBarPeer').textContent = groupId(peerId);
    } catch (e) {
      endSession('Could not connect: ' + (e && e.message ? e.message : 'unknown error'));
      $('edkStatus').classList.add('err');
    }
  });

  function endSession(note, notifyPeer) {
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    if (session) {
      if (notifyPeer && myId && session.peerId) {
        api('hangup', { from: myId, hwid, to: session.peerId }).catch(() => {});
      }
      if (session.input)  { try { session.input.close(); } catch (_) {} }
      if (session.pc)     { try { session.pc.close(); } catch (_) {} }
      if (session.stream) { try { session.stream.getTracks().forEach(t => t.stop()); } catch (_) {} }
    }
    stopControl();
    session = null;
    $('edkVideo').srcObject = null;
    setPhase('idle');
    setDeskStatus(note || 'Not connected.');
    stopSignalPoll();
  }
  $('edkDisconnect').addEventListener('click', () => endSession('Disconnected.', true));
  // Don't leave the other side hanging on a frozen frame if the app is closed.
  window.addEventListener('beforeunload', () => {
    if (session) endSession('', true);
    if (myId && $('edkAllowIncoming').checked) {
      api('announce', { id: myId, hwid, online: false }).catch(() => {});
    }
  });

  function startStats() {
    const t0 = Date.now();
    statsTimer = setInterval(() => {
      if (!session) return;
      const secs = Math.floor((Date.now() - t0) / 1000);
      const mm = String(Math.floor(secs / 60)).padStart(2, '0');
      const ss = String(secs % 60).padStart(2, '0');
      const v = $('edkVideo');
      const res = (v.videoWidth && v.videoHeight) ? v.videoWidth + '×' + v.videoHeight : '—';
      $('edkBarStats').textContent = res + ' • ' + mm + ':' + ss;
    }, 1000);
  }

  // ── Remote control (input forwarding) ────────────────────────
  // Coordinates go out as 0-1 fractions of the remote screen, never pixels, so
  // the far end doesn't need to know our window size, zoom, or DPI scaling.
  function videoPointFromEvent(e) {
    const v = $('edkVideo');
    const r = v.getBoundingClientRect();
    // object-fit:contain letterboxes the stream — back out the real content box
    // so clicks map correctly instead of drifting toward the edges.
    const vw = v.videoWidth || r.width, vh = v.videoHeight || r.height;
    const scale = Math.min(r.width / vw, r.height / vh);
    const cw = vw * scale, ch = vh * scale;
    const ox = r.left + (r.width  - cw) / 2;
    const oy = r.top  + (r.height - ch) / 2;
    const x = (e.clientX - ox) / cw;
    const y = (e.clientY - oy) / ch;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;   // click landed in the letterbox
    return { x, y };
  }

  // Transport seam: forward one input event to the remote over the data channel.
  function sendInput(evt) {
    if (!session || !session.controlling) return;
    if (session.input && session.input.readyState === 'open') {
      try { session.input.send(JSON.stringify(evt)); } catch (_) {}
    }
  }

  const modsOf = e => ({ alt: e.altKey, ctrl: e.ctrlKey, shift: e.shiftKey, meta: e.metaKey });
  const onMouseMove = e => { const p = videoPointFromEvent(e); if (p) sendInput(Object.assign({ t: 'move' }, p)); };
  const onMouseDown = e => { const p = videoPointFromEvent(e); if (p) { e.preventDefault(); sendInput(Object.assign({ t: 'down', b: e.button }, p)); } };
  const onMouseUp   = e => { const p = videoPointFromEvent(e); if (p) { e.preventDefault(); sendInput(Object.assign({ t: 'up',   b: e.button }, p)); } };
  const onWheel     = e => { const p = videoPointFromEvent(e); if (p) { e.preventDefault(); sendInput(Object.assign({ t: 'wheel', dx: e.deltaX, dy: e.deltaY }, p)); } };
  const onCtxMenu   = e => e.preventDefault();   // right-click belongs to the remote
  const onKeyDown   = e => { if (!session || !session.controlling) return; e.preventDefault(); sendInput({ t: 'kdown', k: e.key, code: e.code, mods: modsOf(e) }); };
  const onKeyUp     = e => { if (!session || !session.controlling) return; e.preventDefault(); sendInput({ t: 'kup',   k: e.key, code: e.code, mods: modsOf(e) }); };

  function startControl() {
    if (!session || session.controlling) return;
    session.controlling = true;
    screen.classList.add('is-controlling');
    show('edkControlBadge', true);
    $('edkTakeControl').classList.add('active');

    screen.addEventListener('mousemove',   onMouseMove);
    screen.addEventListener('mousedown',   onMouseDown);
    screen.addEventListener('mouseup',     onMouseUp);
    screen.addEventListener('wheel',       onWheel, { passive: false });
    screen.addEventListener('contextmenu', onCtxMenu);
    // Keys captured at the window so shortcuts work without focusing the video.
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup',   onKeyUp,   true);
    setHint('Controlling the remote machine. Press Esc twice to release.');
  }

  function stopControl() {
    if (session) session.controlling = false;
    screen.classList.remove('is-controlling');
    show('edkControlBadge', false);
    $('edkTakeControl').classList.remove('active');

    screen.removeEventListener('mousemove',   onMouseMove);
    screen.removeEventListener('mousedown',   onMouseDown);
    screen.removeEventListener('mouseup',     onMouseUp);
    screen.removeEventListener('wheel',       onWheel);
    screen.removeEventListener('contextmenu', onCtxMenu);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup',   onKeyUp,   true);
  }

  // Esc twice within a second releases control. A single Esc is forwarded to the
  // remote (it's a real key they may need), so it can't double as the way out.
  let lastEsc = 0;
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !session || !session.controlling) return;
    const now = Date.now();
    if (now - lastEsc < 1000) { stopControl(); setHint('Control released.'); }
    lastEsc = now;
  });

  $('edkTakeControl').addEventListener('click', () => {
    if (!session) return;
    if (session.controlling) { stopControl(); setHint('Control released.'); }
    else startControl();
  });

  $('edkFullscreen').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else screen.requestFullscreen().catch(() => {});
  });

  // ── Incoming connections ─────────────────────────────────────
  // The server only treats you as reachable for ~40s after your last check-in,
  // so this re-announces on a timer as well as on toggle.
  let announceTimer = null;
  async function setListening(on) {
    if (!myId) return;
    try { await api('announce', { id: myId, hwid, online: !!on }); }
    catch (e) {
      setHint('Could not update your availability: ' + e.message, true);
      return;
    }
    if (on) {
      if (!announceTimer) {
        announceTimer = setInterval(() => {
          api('announce', { id: myId, hwid, online: true }).catch(() => {});
        }, 20000);
      }
      startSignalPoll();
      setHint('Listening for incoming connections on ID ' + groupId(myId) + '.');
    } else {
      if (announceTimer) { clearInterval(announceTimer); announceTimer = null; }
      if (!session) forceStopPoll();
      setHint('Share your ID with a friend, or paste theirs above to connect.');
    }
  }
  $('edkAllowIncoming').addEventListener('change', e => setListening(e.target.checked));

  setPhase('idle');
  $('edkAllowIncoming').disabled = true;   // until the ID lands
  claimMyId();
})();


// ─── Tile cursor spotlight ─────────────────────────────────────
// Sets --mx/--my on the hovered soundboard/musicboard/TTS/voice-mod tile so the
// hue backlight follows the cursor. Purely cosmetic: the tiles default to a top
// backlight (--mx:50% --my:0%) and look correct without this. One delegated,
// rAF-throttled pointermove listener — no per-tile handlers, covers tiles added
// later, and inline vars get wiped whenever a board re-renders (self-cleaning).
(function initTileSpotlight() {
  let queued = false, lastEv = null;
  document.addEventListener('pointermove', e => {
    lastEv = e;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const el = lastEv.target && lastEv.target.closest
        ? lastEv.target.closest('.sound-card, .mod-card .mod-icon')
        : null;
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      el.style.setProperty('--mx', (((lastEv.clientX - r.left) / r.width)  * 100).toFixed(1) + '%');
      el.style.setProperty('--my', (((lastEv.clientY - r.top)  / r.height) * 100).toFixed(1) + '%');
    });
  }, { passive: true });
})();


// ─── Web Audio page — in-app browser that routes its audio out the cable ───
// The whole point: audio plays INSIDE Endless, so we route only OUR audio to the
// VB-Cable (via setSinkId on the page's media elements). The GameBar party audio
// lives in a different app and is never captured — so no echo, no PC-audio toggle.
(function initWebAudio() {
  const view    = document.getElementById('waView');
  const home    = document.getElementById('waHome');
  const browser = document.getElementById('waBrowser');
  const addr     = document.getElementById('waAddrRow');
  const urlIn    = document.getElementById('waUrl');
  const bcast    = document.getElementById('waBcast');
  const bcastTxt = document.getElementById('waBcastTxt');
  // Results view — its own docked search bar + filter tabs + its own webview,
  // so a plain search query lands here instead of the bare full-page browser.
  const results     = document.getElementById('waResults');
  const resultsView = document.getElementById('waResultsView');
  const resultsIn   = document.getElementById('waResultsSearchIn');
  const filtersWrap = document.getElementById('waFilters');
  if (!view || !home) return;

  let broadcasting = true;   // default ON — party hears whatever plays here
  try { broadcasting = localStorage.getItem('waBroadcast') !== '0'; } catch (_) {}
  let waGain = 1;            // Web Audio Volume slider (0–300%, same curve as Soundboard)

  // Military-feed readout clock — a real ticking timestamp sells "live feed"
  // far more than a static one. Cheap: only ticks while this page exists.
  const feedClock = document.getElementById('waFeedClock');
  if (feedClock) {
    const tick = () => { feedClock.textContent = new Date().toTimeString().slice(0, 8); };
    tick();
    setInterval(tick, 1000);
  }

  // ── Dual-output routing agent (injected into the webview) ──
  // Taps every media element through Web Audio and connects it to BOTH:
  //   • ctx.destination  → your own speakers (you hear it), and
  //   • a MediaStreamDestination → a hidden <audio> pinned to the VB-Cable
  //     (your party hears it).
  // The tap needs cross-origin access (YouTube's <video> is cross-origin), which
  // is why the webview has `disablewebsecurity`. The cable is matched by LABEL,
  // so the per-origin deviceId difference doesn't matter. window.__esBroadcast
  // gates the cable copy so the Broadcasting toggle can add/drop it live.
  // Every tap goes through ONE master GainNode (window.__esGain, set by the
  // Web Audio Volume slider) before splitting to speakers + cable, so >100%
  // genuinely amplifies for both you and your party.
  const AGENT = `(function(){
    if(window.__esAgent) return; window.__esAgent=true;
    var RX=/cable input|vb-audio|voicemeeter|virtual.*cable/i, ctx=null, dest=null, gain=null, sinkEl=null, sinkId=null, taps=[];
    async function findSink(){try{var d=await navigator.mediaDevices.enumerateDevices();var c=d.find(function(x){return x.kind==='audiooutput'&&RX.test(x.label);});sinkId=c?c.deviceId:null;}catch(e){}}
    window.__esSetGain=function(v){ window.__esGain=v; if(gain) gain.gain.value=v; };
    function ensure(){
      if(ctx) return true;
      try{
        ctx=new (window.AudioContext||window.webkitAudioContext)();
        dest=ctx.createMediaStreamDestination();
        gain=ctx.createGain(); gain.gain.value=(typeof window.__esGain==='number')?window.__esGain:1;
        gain.connect(ctx.destination);                 // you hear it
        if(window.__esBroadcast) gain.connect(dest);   // party hears it
        sinkEl=new Audio(); sinkEl.srcObject=dest.stream; sinkEl.autoplay=true; sinkEl.volume=1;
        if(sinkId&&sinkEl.setSinkId) sinkEl.setSinkId(sinkId).then(function(){sinkEl.play().catch(function(){});}).catch(function(){sinkEl.play().catch(function(){});});
        else sinkEl.play().catch(function(){});
        return true;
      }catch(e){ return false; }
    }
    function rewire(){ if(!gain) return; try{gain.disconnect(dest);}catch(e){} if(window.__esBroadcast){ try{gain.connect(dest);}catch(e){} } }
    window.__esRewire=rewire;
    function tap(el){
      if(el.__esTapped) return; if(!ensure()) return;
      try{
        var src=ctx.createMediaElementSource(el);
        src.connect(gain);                             // → speakers (+ cable when broadcasting)
        el.__esTapped=true; taps.push({el:el,src:src});
      }catch(e){}
    }
    async function apply(){
      if(!sinkId){ await findSink(); if(sinkId&&sinkEl&&sinkEl.setSinkId) sinkEl.setSinkId(sinkId).catch(function(){}); }
      if(ctx&&ctx.state==='suspended') ctx.resume().catch(function(){});
      document.querySelectorAll('video,audio').forEach(tap);
    }
    window.__esApply=apply;
    findSink().then(apply);
    new MutationObserver(apply).observe(document.documentElement,{childList:true,subtree:true});
    document.addEventListener('play',apply,true);
    setInterval(apply,2500);
  })();`;

  // (Re)assert the broadcast flag, install the agent if new, and re-tap — on
  // BOTH webviews (the plain browser and the results-page one), since either
  // can end up playing audio (e.g. a YouTube embed in a search result).
  function applyRoutingTo(webviewEl) {
    if (!webviewEl) return;
    const js = 'window.__esBroadcast=' + (broadcasting ? 'true' : 'false') + ';window.__esGain=' + waGain + ';\n' + AGENT +
               ';window.__esSetGain&&window.__esSetGain(' + waGain + ');window.__esRewire&&window.__esRewire();window.__esApply&&window.__esApply();';
    try { webviewEl.executeJavaScript(js, true).catch(() => {}); } catch (_) {}
  }
  function applyRouting() { applyRoutingTo(view); applyRoutingTo(resultsView); }
  function paintBcast() {
    bcast.classList.toggle('off', !broadcasting);
    bcastTxt.textContent = broadcasting ? 'You + party hear it' : 'Only you hear it';
  }
  bcast.addEventListener('click', () => {
    broadcasting = !broadcasting;
    try { localStorage.setItem('waBroadcast', broadcasting ? '1' : '0'); } catch (_) {}
    paintBcast();
    applyRouting();
  });
  paintBcast();

  // Web Audio Volume — live-pushes the new gain into both webviews' agents.
  // A webview that hasn't loaded yet throws; it picks the gain up on dom-ready.
  const waVolEl = document.getElementById('waVolume');
  const waVolVal = document.getElementById('waVolumeVal');
  let waSliderGain = 1, waDuck = 1;
  function pushWaGain() {
    waGain = waSliderGain * waDuck;
    [view, resultsView].forEach(w => {
      if (!w) return;
      try { w.executeJavaScript('window.__esSetGain?window.__esSetGain(' + waGain + '):(window.__esGain=' + waGain + ');', true).catch(() => {}); } catch (_) {}
    });
  }
  if (waVolEl) waVolEl.addEventListener('input', () => {
    waSliderGain = sliderToGain(waVolEl.value);
    waVolVal.textContent = parseFloat(waVolEl.value) > 100 ? `🔥 ${waVolEl.value}%` : `${waVolEl.value}%`;
    pushWaGain();
  });
  // Auto-duck hook (see initAutoDuck) — lowers web audio while you talk.
  window._waSetDuck = d => { waDuck = d; pushWaGain(); };

  // ── Navigation ──
  // Three views: Home (hub), Results (docked search + filters + live results),
  // Browser (bare full-page — direct site picks like YouTube/SoundCloud).
  let currentQuery = '';   // last plain search query, so filter tabs can re-run it
  let currentTbm   = '';   // active Google filter param ('' = All)

  function showView(which) {   // 'home' | 'results' | 'browser'
    home.classList.toggle('hidden', which !== 'home');
    results.classList.toggle('hidden', which !== 'results');
    browser.classList.toggle('hidden', which !== 'browser');
    addr.classList.toggle('hidden', which !== 'browser');
    document.querySelectorAll('.wa-tab').forEach(t => t.classList.toggle('active', t.dataset.wa === (which === 'home' ? 'home' : '__other')));
    if (which === 'home') document.querySelector('.wa-tab[data-wa="home"]').classList.add('active');
  }
  function showHome(on) { showView(on ? 'home' : 'browser'); }   // kept for the topbar/chip wiring below

  function isPlainQuery(q) {
    q = (q || '').trim();
    if (!q) return false;
    if (/^https?:\/\//i.test(q)) return false;
    if (/^[^\s]+\.[^\s]{2,}(\/.*)?$/.test(q) && !/\s/.test(q)) return false;   // looks like a domain
    return true;
  }
  function toUrl(q) {
    q = (q || '').trim();
    if (!q) return null;
    if (/^https?:\/\//i.test(q)) return q;
    if (/^[^\s]+\.[^\s]{2,}(\/.*)?$/.test(q) && !/\s/.test(q)) return 'https://' + q;
    // otherwise a real Google search — this page is "Google, Endless Edition,"
    // so random queries pull up actual Google results, not a forced redirect.
    return googleUrl(q, currentTbm);
  }
  function googleUrl(q, tbm) {
    let u = 'https://www.google.com/search?q=' + encodeURIComponent(q);
    if (tbm) u += '&tbm=' + encodeURIComponent(tbm);
    return u;
  }

  // Run a plain search query into the Results view (docked bar + filter tabs).
  function runSearch(q, tbm) {
    q = (q || '').trim();
    if (!q) return;
    currentQuery = q;
    currentTbm = tbm || '';
    showView('results');
    resultsIn.value = q;
    filtersWrap.querySelectorAll('.wa-filter').forEach(f => f.classList.toggle('active', (f.dataset.tbm || '') === currentTbm));
    resultsView.src = googleUrl(q, currentTbm);
  }

  // Any other destination (a real URL, or a non-Google site pick) uses the
  // plain full-page Browser view.
  function navigate(url) {
    if (!url) return;
    showView('browser');
    view.src = url;          // works before/after attach; re-navigates
    urlIn.value = url;
  }

  // Route a submitted query/URL to the right view.
  function go(raw) {
    if (isPlainQuery(raw)) runSearch(raw, '');
    else navigate(toUrl(raw));
  }

  // topbar tabs + home chips
  document.querySelectorAll('.wa-tab, .wa-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const t = btn.dataset.wa;
      if (t === 'home') { showView('home'); return; }
      navigate(t);
    });
  });

  // home search
  document.getElementById('waSearchForm').addEventListener('submit', e => {
    e.preventDefault();
    go(document.getElementById('waSearchIn').value);
  });

  // docked results-page search bar — stays editable, re-searches in place
  document.getElementById('waResultsSearchForm').addEventListener('submit', e => {
    e.preventDefault();
    go(resultsIn.value);
  });

  // our Google/Endless wordmark (top-left of Results) → back to the home feed
  const resultsLogo = document.getElementById('waResultsLogo');
  if (resultsLogo) resultsLogo.addEventListener('click', () => showView('home'));

  // filter tabs (All / Images / Videos / News / Shopping) — re-run the current
  // query with Google's own tbm= param so results genuinely narrow down.
  filtersWrap.querySelectorAll('.wa-filter').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!currentQuery) return;
      filtersWrap.querySelectorAll('.wa-filter').forEach(f => f.classList.remove('active'));
      btn.classList.add('active');
      currentTbm = btn.dataset.tbm || '';
      resultsView.src = googleUrl(currentQuery, currentTbm);
    });
  });

  // address bar
  document.getElementById('waGo').addEventListener('click', () => navigate(toUrl(urlIn.value)));
  urlIn.addEventListener('keydown', e => { if (e.key === 'Enter') navigate(toUrl(urlIn.value)); });
  document.getElementById('waBack').addEventListener('click',   () => { try { if (view.canGoBack()) view.goBack(); } catch (_) {} });
  document.getElementById('waFwd').addEventListener('click',    () => { try { if (view.canGoForward()) view.goForward(); } catch (_) {} });
  document.getElementById('waReload').addEventListener('click', () => { try { view.reload(); } catch (_) {} });

  // keep the URL bar + back/fwd state in sync, and (re)apply routing per page
  function syncNav() {
    try {
      urlIn.value = view.getURL() || urlIn.value;
      document.getElementById('waBack').disabled = !view.canGoBack();
      document.getElementById('waFwd').disabled  = !view.canGoForward();
    } catch (_) {}
  }
  view.addEventListener('dom-ready', () => { syncNav(); applyRoutingTo(view); });
  view.addEventListener('did-navigate', syncNav);
  view.addEventListener('did-navigate-in-page', syncNav);

  // ── Endless-theme the live Google results page inside the webview ──
  // We can't change Google's markup, but we CAN inject our own stylesheet into
  // its document (same mechanism as the audio-routing agent). Rather than chase
  // Google's churning auto-generated class names, we go structural + broad:
  //   • paint a dark indigo gradient on <html>/<body> and the main containers,
  //   • strip the white surfaces off result blocks so the gradient shows through,
  //   • tint links / filter chips neon purple,
  //   • hide Google's logo and drop OUR wordmark in its place.
  // The logo is passed as a data: URI because the webview is cross-origin and
  // can't load our local googlepic2.png by path.
  let esLogoDataUri = '';
  (function loadLogo() {
    try {
      fetch('googlepic2.png')
        .then(r => r.blob())
        .then(b => new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(b); }))
        .then(uri => { esLogoDataUri = uri; })
        .catch(() => {});
    } catch (_) {}
  })();

  function themeResults() {
    const CSS = `
      :root { color-scheme: dark !important; }
      html, body {
        background: linear-gradient(135deg, #0a0612 0%, #1e0b3a 55%, #2b0a4d 100%) !important;
        background-attachment: fixed !important;
      }
      /* strip Google's white/near-white surfaces so our gradient shows through */
      #main, #cnt, #rcnt, #center_col, #search, #rso, #appbar, #topabar,
      .MjjYud, .g, .kvH3mc, .tF2Cxc, .related-question-pair, .ULSxyf, .Ww4FFb, .vt6azd,
      c-wiz, [role="main"] {
        background: transparent !important;
        box-shadow: none !important;
        border-color: rgba(168,85,247,0.18) !important;
      }
      /* the sticky top search header Google draws — tint dark instead of white */
      #searchform, #tsf, .sfbg, .minidiv, header, .Fh5muf, .kFAhwf {
        background: rgba(10,6,20,0.92) !important;
        box-shadow: none !important;
      }
      /* all readable text → light lavender for contrast on the dark bg */
      body, #main, #search, .VwiC3b, .lyLwlc, .hgKElc, span, div, td, li, cite {
        color: #ded4f5 !important;
      }
      /* result title links → bright Endless purple with a neon glow */
      a h3, h3 a, a[href] h3, .LC20lb, .DKV0Md {
        color: #c084fc !important; text-shadow: 0 0 6px rgba(168,85,247,0.5) !important;
      }
      a, a:visited { color: #b388ff !important; }
      cite, .qLRx3b, .tjvcx { color: #9a7fd0 !important; }
      /* the filter chips row (For Sale / Nearby / colors / etc.) → purple pills */
      .PZPZlf, .wLPu9c, [role="listitem"] a, .KTBKoe, .exp-c, g-scrolling-carousel a {
        color: #d8c9ff !important;
        border-color: rgba(168,85,247,0.35) !important;
        background: rgba(168,85,247,0.08) !important;
      }
      /* the sub-nav tabs (All / Images / Videos / News …) */
      .hdtb-mitem a, .hdtb-msel, #hdtb-msb a, .crJ18e {
        color: #c4b5fd !important; text-shadow: 0 0 5px rgba(168,85,247,0.4) !important;
      }
      /* inputs/search box inside Google → dark */
      input, textarea, .RNNXgb, .a4bIc {
        background: rgba(20,12,34,0.9) !important; color: #ede9fe !important;
        border-color: rgba(168,85,247,0.3) !important;
      }
      /* thumbnails / images stay as-is (don't wash out photos) */
      img { filter: none !important; }
      /* replace Google's logo with OUR Endless wordmark */
      #logo, .k1zIA, .lnXdpd, a[aria-label="Google Search"] img, img[alt="Google"] {
        content: url("${esLogoDataUri}") !important;
        max-height: 40px !important; width: auto !important;
      }
    `.replace(/`/g, '');
    const JS = `(function(){
      try {
        var id='es-theme-style';
        var s=document.getElementById(id);
        if(!s){ s=document.createElement('style'); s.id=id; (document.head||document.documentElement).appendChild(s); }
        s.textContent=${JSON.stringify(CSS)};
      } catch(e){}
    })();`;
    try { resultsView.executeJavaScript(JS, true).catch(() => {}); } catch (_) {}
  }

  resultsView.addEventListener('dom-ready', () => { applyRoutingTo(resultsView); themeResults(); });
  // Google swaps the DOM on filter clicks / in-page nav — re-inject each time.
  resultsView.addEventListener('did-navigate', themeResults);
  resultsView.addEventListener('did-navigate-in-page', themeResults);
  resultsView.addEventListener('did-frame-finish-load', themeResults);
})();
