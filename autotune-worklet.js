// Autotune AudioWorklet — phase-vocoder pitch correction.
// Based on olvb/phaze (peak-shifting phase vocoder) for flawless, artifact-free
// pitch shifting, with an autotune layer on top: detect fundamental → snap to
// the nearest scale note → drive the vocoder's pitch factor (smoothed).
//
// At load time the loader prepends:  fft.js (minus module.exports) + the
// OLAProcessor class below is self-contained here. FFT must be defined globally.

"use strict";

const WEBAUDIO_BLOCK_SIZE = 128;
const BUFFERED_BLOCK_SIZE = 1024;   // 1024-pt FFT, 8x overlap — lighter CPU, low latency

function genHannWindow(length) {
  let win = new Float32Array(length);
  for (let i = 0; i < length; i++) win[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / length));
  return win;
}

/* ---- Overlap-Add base (from phaze) ---- */
class OLAProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super(options);
    this.nbInputs = options.numberOfInputs;
    this.nbOutputs = options.numberOfOutputs;
    this.blockSize = options.processorOptions.blockSize;
    this.hopSize = WEBAUDIO_BLOCK_SIZE;
    this.nbOverlaps = this.blockSize / this.hopSize;

    this.inputBuffers = new Array(this.nbInputs);
    this.inputBuffersHead = new Array(this.nbInputs);
    this.inputBuffersToSend = new Array(this.nbInputs);
    for (let i = 0; i < this.nbInputs; i++) this.allocateInputChannels(i, 1);
    this.outputBuffers = new Array(this.nbOutputs);
    this.outputBuffersToRetrieve = new Array(this.nbOutputs);
    for (let i = 0; i < this.nbOutputs; i++) this.allocateOutputChannels(i, 1);
  }
  reallocateChannelsIfNeeded(inputs, outputs) {
    for (let i = 0; i < this.nbInputs; i++) {
      let n = inputs[i].length;
      if (n != this.inputBuffers[i].length) this.allocateInputChannels(i, n);
    }
    for (let i = 0; i < this.nbOutputs; i++) {
      let n = outputs[i].length;
      if (n != this.outputBuffers[i].length) this.allocateOutputChannels(i, n);
    }
  }
  allocateInputChannels(idx, nb) {
    this.inputBuffers[idx] = new Array(nb);
    for (let i = 0; i < nb; i++) { this.inputBuffers[idx][i] = new Float32Array(this.blockSize + WEBAUDIO_BLOCK_SIZE); this.inputBuffers[idx][i].fill(0); }
    this.inputBuffersHead[idx] = new Array(nb);
    this.inputBuffersToSend[idx] = new Array(nb);
    for (let i = 0; i < nb; i++) { this.inputBuffersHead[idx][i] = this.inputBuffers[idx][i].subarray(0, this.blockSize); this.inputBuffersToSend[idx][i] = new Float32Array(this.blockSize); }
  }
  allocateOutputChannels(idx, nb) {
    this.outputBuffers[idx] = new Array(nb);
    for (let i = 0; i < nb; i++) { this.outputBuffers[idx][i] = new Float32Array(this.blockSize); this.outputBuffers[idx][i].fill(0); }
    this.outputBuffersToRetrieve[idx] = new Array(nb);
    for (let i = 0; i < nb; i++) { this.outputBuffersToRetrieve[idx][i] = new Float32Array(this.blockSize); this.outputBuffersToRetrieve[idx][i].fill(0); }
  }
  readInputs(inputs) {
    if (inputs[0].length && inputs[0][0].length == 0) {
      for (let i = 0; i < this.nbInputs; i++) for (let j = 0; j < this.inputBuffers[i].length; j++) this.inputBuffers[i][j].fill(0, this.blockSize);
      return;
    }
    for (let i = 0; i < this.nbInputs; i++) for (let j = 0; j < this.inputBuffers[i].length; j++) this.inputBuffers[i][j].set(inputs[i][j], this.blockSize);
  }
  writeOutputs(outputs) {
    for (let i = 0; i < this.nbInputs; i++) for (let j = 0; j < this.inputBuffers[i].length; j++) outputs[i][j].set(this.outputBuffers[i][j].subarray(0, WEBAUDIO_BLOCK_SIZE));
  }
  shiftInputBuffers() { for (let i = 0; i < this.nbInputs; i++) for (let j = 0; j < this.inputBuffers[i].length; j++) this.inputBuffers[i][j].copyWithin(0, WEBAUDIO_BLOCK_SIZE); }
  shiftOutputBuffers() { for (let i = 0; i < this.nbOutputs; i++) for (let j = 0; j < this.outputBuffers[i].length; j++) { this.outputBuffers[i][j].copyWithin(0, WEBAUDIO_BLOCK_SIZE); this.outputBuffers[i][j].subarray(this.blockSize - WEBAUDIO_BLOCK_SIZE).fill(0); } }
  prepareInputBuffersToSend() { for (let i = 0; i < this.nbInputs; i++) for (let j = 0; j < this.inputBuffers[i].length; j++) this.inputBuffersToSend[i][j].set(this.inputBuffersHead[i][j]); }
  handleOutputBuffersToRetrieve() { for (let i = 0; i < this.nbOutputs; i++) for (let j = 0; j < this.outputBuffers[i].length; j++) for (let k = 0; k < this.blockSize; k++) this.outputBuffers[i][j][k] += this.outputBuffersToRetrieve[i][j][k] / this.nbOverlaps; }
  process(inputs, outputs, params) {
    this.reallocateChannelsIfNeeded(inputs, outputs);
    this.readInputs(inputs);
    this.shiftInputBuffers();
    this.prepareInputBuffersToSend();
    this.processOLA(this.inputBuffersToSend, this.outputBuffersToRetrieve, params);
    this.handleOutputBuffersToRetrieve();
    this.writeOutputs(outputs);
    this.shiftOutputBuffers();
    return true;
  }
  processOLA() {}
}

/* ---- Autotune phase vocoder ---- */
class AutotuneProcessor extends OLAProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'strength', defaultValue: 1.0, minValue: 0, maxValue: 1 },
      { name: 'speed',    defaultValue: 1.0, minValue: 0, maxValue: 1 },
      { name: 'enabled',  defaultValue: 1,   minValue: 0, maxValue: 1 },
    ];
  }

  constructor(options) {
    options.processorOptions = { blockSize: BUFFERED_BLOCK_SIZE };
    super(options);

    this.fftSize = this.blockSize;
    this.timeCursor = 0;
    this.hannWindow = genHannWindow(this.blockSize);

    this.fft = new FFT(this.fftSize);
    this.freqComplexBuffer = this.fft.createComplexArray();
    this.freqComplexBufferShifted = this.fft.createComplexArray();
    this.timeComplexBuffer = this.fft.createComplexArray();
    this.magnitudes = new Float32Array(this.fftSize / 2 + 1);
    this.peakIndexes = new Int32Array(this.magnitudes.length);
    this.nbPeaks = 0;

    // autotune state
    this.scale = [0, 2, 3, 5, 7, 8, 10]; // A natural minor
    this.targetFactor = 1.0;
    this.smoothFactor = 1.0;
    this.port.onmessage = (e) => { if (e.data && e.data.type === 'scale') this.scale = e.data.scale || null; };
  }

  // autocorrelation pitch detection — DECIMATED 2x + cached so it doesn't
  // starve the audio thread (this was the CPU bomb causing dropouts→silence).
  detectPitch(block) {
    // only re-detect every few processOLA calls; reuse last result otherwise
    if ((this._detCnt = (this._detCnt || 0) + 1) % 4 !== 0) return this._lastFreq || 0;
    const dec = 2;                          // analyze every 2nd sample
    const n = block.length >> 1;            // half-length working set
    const ds = this._ds || (this._ds = new Float32Array(n));
    let rms = 0;
    for (let i = 0; i < n; i++) { const v = block[i * dec]; ds[i] = v; rms += v * v; }
    rms = Math.sqrt(rms / n);
    if (rms < 0.004) { this._lastFreq = 0; return 0; }
    const effFs = sampleRate / dec;
    const minLag = Math.floor(effFs / 1000);
    const maxLag = Math.min(Math.floor(effFs / 70), n - 1);
    let bestLag = -1, bestCorr = 0;
    const limit = n - maxLag;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let corr = 0;
      for (let i = 0; i < limit; i++) corr += ds[i] * ds[i + lag];
      if (corr > bestCorr) { bestCorr = corr; bestLag = lag; }
    }
    this._lastFreq = bestLag > 0 ? effFs / bestLag : 0;
    return this._lastFreq;
  }
  snapFactor(freq) {
    if (freq <= 0) return 1.0;
    const midi = 69 + 12 * Math.log2(freq / 440);
    let target = Math.round(midi);
    if (this.scale && this.scale.length) {
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      let best = this.scale[0], bd = 99;
      for (const s of this.scale) { const d = Math.min(Math.abs(s - pc), 12 - Math.abs(s - pc)); if (d < bd) { bd = d; best = s; } }
      const oct = Math.floor(Math.round(midi) / 12);
      target = oct * 12 + best;
      if (Math.abs(target - midi) > 6) target += (target > midi ? -12 : 12);
    }
    const tf = 440 * Math.pow(2, (target - 69) / 12);
    return tf / freq;
  }

  processOLA(inputs, outputs, parameters) {
    const enabled = parameters.enabled[parameters.enabled.length - 1] > 0.5;
    const strength = parameters.strength[parameters.strength.length - 1];
    const speed = parameters.speed[parameters.speed.length - 1];

    for (let i = 0; i < this.nbInputs; i++) {
      for (let j = 0; j < inputs[i].length; j++) {
        const input = inputs[i][j];
        const output = outputs[i][j];

        if (!enabled) { output.set(input); continue; }

        // keep a dry copy so a bad frame can fall back to it (never silence)
        const dry = input.slice ? input.slice(0) : Float32Array.from(input);
        try {
          // detect pitch on the raw block, compute snap factor
          const f = this.detectPitch(input);
          if (f > 0) {
            const r = this.snapFactor(f);
            this.targetFactor = 1.0 * (1 - strength) + r * strength;
            this.targetFactor = Math.max(0.5, Math.min(2.0, this.targetFactor));
          } else {
            this.targetFactor = 1.0;
          }
          const sm = 0.1 + speed * speed * 0.85;
          this.smoothFactor += (this.targetFactor - this.smoothFactor) * sm;
          const pitchFactor = this.smoothFactor;

          this.applyHannWindow(input);
          this.fft.realTransform(this.freqComplexBuffer, input);
          this.computeMagnitudes();
          this.findPeaks();
          this.shiftPeaks(pitchFactor);
          this.fft.completeSpectrum(this.freqComplexBufferShifted);
          this.fft.inverseTransform(this.timeComplexBuffer, this.freqComplexBufferShifted);
          this.fft.fromComplexArray(this.timeComplexBuffer, output);
          this.applyHannWindow(output);
          // makeup gain — phase-vocoder OLA comes out ~0.4x, lift back to unity
          for (let k = 0; k < this.blockSize; k++) output[k] *= 2.4;
        } catch (err) {
          // on any failure, emit the dry windowed block so the chain stays alive
          for (let k = 0; k < this.blockSize; k++) output[k] = dry[k] * this.hannWindow[k];
        }
      }
    }
    this.timeCursor += this.hopSize;
  }

  applyHannWindow(input) { for (let i = 0; i < this.blockSize; i++) input[i] *= this.hannWindow[i]; }
  computeMagnitudes() {
    let i = 0, j = 0;
    while (i < this.magnitudes.length) {
      const re = this.freqComplexBuffer[j], im = this.freqComplexBuffer[j + 1];
      this.magnitudes[i] = re * re + im * im; i++; j += 2;
    }
  }
  findPeaks() {
    this.nbPeaks = 0; let i = 2; const end = this.magnitudes.length - 2;
    while (i < end) {
      const mag = this.magnitudes[i];
      if (this.magnitudes[i - 1] >= mag || this.magnitudes[i - 2] >= mag) { i++; continue; }
      if (this.magnitudes[i + 1] >= mag || this.magnitudes[i + 2] >= mag) { i++; continue; }
      this.peakIndexes[this.nbPeaks++] = i; i += 2;
    }
  }
  shiftPeaks(pitchFactor) {
    this.freqComplexBufferShifted.fill(0);
    for (let i = 0; i < this.nbPeaks; i++) {
      const peakIndex = this.peakIndexes[i];
      const peakIndexShifted = Math.round(peakIndex * pitchFactor);
      if (peakIndexShifted > this.magnitudes.length) break;
      let startIndex = 0, endIndex = this.fftSize;
      if (i > 0) { const pb = this.peakIndexes[i - 1]; startIndex = peakIndex - Math.floor((peakIndex - pb) / 2); }
      if (i < this.nbPeaks - 1) { const pa = this.peakIndexes[i + 1]; endIndex = peakIndex + Math.ceil((pa - peakIndex) / 2); }
      const startOffset = startIndex - peakIndex, endOffset = endIndex - peakIndex;
      for (let k = startOffset; k < endOffset; k++) {
        const binIndex = peakIndex + k, binIndexShifted = peakIndexShifted + k;
        if (binIndexShifted >= this.magnitudes.length) break;
        const omegaDelta = 2 * Math.PI * (binIndexShifted - binIndex) / this.fftSize;
        const pr = Math.cos(omegaDelta * this.timeCursor), pi = Math.sin(omegaDelta * this.timeCursor);
        const ir = binIndex * 2, ii = ir + 1;
        const vr = this.freqComplexBuffer[ir], vi = this.freqComplexBuffer[ii];
        const sr = vr * pr - vi * pi, si = vr * pi + vi * pr;
        const isr = binIndexShifted * 2, isi = isr + 1;
        this.freqComplexBufferShifted[isr] += sr;
        this.freqComplexBufferShifted[isi] += si;
      }
    }
  }
}

registerProcessor('autotune-processor', AutotuneProcessor);
