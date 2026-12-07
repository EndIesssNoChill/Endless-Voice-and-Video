// Clean pitch shift — overlap-add (OLA) with two alternating Hann-windowed grains
// Grain size 80ms, 50% overlap, linear interpolation for resampling
// This produces clear pitch-shifted voice without fuzz or crackle

const SR       = 48000;
const GRAIN    = 2048;             // ~43ms grain, power-of-2 friendly — clear pitch, low lag
const HOP      = GRAIN >> 1;       // 50% overlap hop
const BUFSIZE  = 1 << 15;          // 32768 ring buffer (power-of-2 for & mask trick)
const MASK     = BUFSIZE - 1;

// Pre-compute Hann window at module scope (available to processor)
const HANN = new Float32Array(GRAIN);
for (let i = 0; i < GRAIN; i++) HANN[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / GRAIN));

class PitchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._st  = 0;          // semitones
    this._ib  = new Float32Array(BUFSIZE);  // input ring
    this._iw  = 0;          // input write index (absolute)

    // Output accumulator — we write rendered grains here, read out sample by sample
    this._ob  = new Float32Array(BUFSIZE);
    this._ow  = 0;  // output write cursor (absolute, in output samples)
    this._or  = 0;  // output read cursor

    // Next grain schedule: when (in output samples) to start next grain
    this._nextGrain = 0;

    // Input read cursor — where we pull from input ring for the next grain
    // Starts behind write head by GRAIN samples
    this._ir  = 0.0;   // fractional, absolute input sample index

    this._started = false;

    this.port.onmessage = e => {
      if (e.data.type === 'pitch') {
        const prev = this._st;
        this._st = e.data.value;
        // Reset OLA state when switching pitch so old grains don't bleed into new output
        if (prev !== this._st) {
          this._ob.fill(0);
          this._started   = false;
          this._nextGrain = 0;
          this._or        = 0;
        }
      }
    };
  }

  _readIn(pos) {
    // Interpolated read from input ring (pos is absolute float)
    const p  = pos & MASK;          // wrap — works because BUFSIZE is power-of-2 and pos is floored below
    const i0 = Math.floor(pos) & MASK;
    const i1 = (i0 + 1) & MASK;
    const f  = pos - Math.floor(pos);
    return this._ib[i0] * (1 - f) + this._ib[i1] * f;
  }

  _scheduleGrain(outputStart) {
    // Real pitch shift: resample the grain at `ratio` speed (this changes pitch),
    // while advancing the grain start by HOP at 1:1 (this keeps tempo/duration).
    const ratio = Math.pow(2, this._st / 12);
    for (let i = 0; i < GRAIN; i++) {
      const s   = this._readIn(this._ir + i * ratio);   // resample → pitch shift
      const idx = (outputStart + i) & MASK;
      this._ob[idx] += s * HANN[i];
    }
    // Advance input read by HOP only (1:1) so playback speed/tempo stays natural
    this._ir += HOP;
    // Schedule next grain at the next output hop
    this._nextGrain = outputStart + HOP;
  }

  process(inputs, outputs) {
    const inp = inputs[0]?.[0];
    const out = outputs[0]?.[0];
    if (!inp || !out) return true;

    // Feed input into ring buffer
    for (let i = 0; i < inp.length; i++) {
      this._ib[this._iw & MASK] = inp[i];
      this._iw++;
    }

    if (this._st === 0) {
      out.set(inp);
      return true;
    }

    // When pitching up, a grain reads up to GRAIN*ratio samples ahead of _ir.
    // Keep a safety margin so we never read past the live write head.
    const ratio  = Math.pow(2, this._st / 12);
    const margin = GRAIN * Math.max(ratio, 1) + 256;

    // Bootstrap: need `margin` samples of input before we start
    if (!this._started) {
      if (this._iw < margin) { out.fill(0); return true; }
      this._ir        = this._iw - margin;
      this._or        = 0;
      this._ow        = 0;
      this._nextGrain = 0;
      this._started   = true;
    }

    // Schedule grains until we cover the upcoming output block,
    // but never let a grain read ahead of what's been written.
    const need = this._or + out.length;
    while (this._nextGrain < need + GRAIN) {
      // Stop if next grain would read past live input (prevents glitch/garbage)
      if (this._ir + GRAIN * ratio >= this._iw) break;
      this._scheduleGrain(this._nextGrain);
    }

    // Read from output accumulator, clear as we go
    for (let i = 0; i < out.length; i++) {
      const idx = this._or & MASK;
      out[i] = Math.max(-1, Math.min(1, this._ob[idx]));
      this._ob[idx] = 0;  // clear for next grain pass
      this._or++;
    }

    return true;
  }
}

registerProcessor('pitch-processor', PitchProcessor);
