// AudioWorklet processor — runs RNNoise frame-by-frame with proper ring buffers
// RNNoise processes 480-sample frames @ 48kHz; the render quantum is 128.
// We buffer input until we have 480, process, then stream the cleaned audio out
// continuously through an output ring buffer (with latency = ~one frame).

const FRAME = 480;            // RNNoise frame size
const RING  = FRAME * 8;      // output ring capacity

class NoiseProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._inBuf  = new Float32Array(FRAME);  // accumulates input until full frame
    this._inPos  = 0;

    this._ring   = new Float32Array(RING);   // cleaned-output ring buffer
    this._rWrite = 0;
    this._rRead  = 0;
    this._rCount = 0;                          // samples available to read

    this._rnn = null;
    this._mod = null;
    this._heap = null;
    this._enabled = false;
    // Don't read from the ring until it has at least this much buffered, so the
    // consumer (128/call) never overruns the producer (480-sample bursts). One
    // full frame of headroom = stable, gap-free output.
    this._prebuffer = FRAME;
    this._draining  = false;
    this._gate      = 1.0;

    this.port.onmessage = ({ data }) => {
      if (data.type === 'init')   this._initRNN(data.wasmBuffer);
      if (data.type === 'toggle') {
        this._enabled = data.enabled;
        // reset buffers on toggle so we don't play stale audio
        this._inPos = 0; this._rRead = 0; this._rWrite = 0; this._rCount = 0; this._draining = false;
      }
    };
  }

  _initRNN(wasmBuffer) {
    if (typeof createRNNWasmModule !== 'function') {
      this.port.postMessage({ type: 'error', msg: 'createRNNWasmModule not defined in worklet scope' });
      return;
    }
    const modDef = { wasmBinary: wasmBuffer };
    createRNNWasmModule(modDef).then(mod => {
      this._mod  = mod;
      mod._rnnoise_init();
      this._rnn  = mod._rnnoise_create(0);
      this._heap = mod._malloc(FRAME * 4);
      this.port.postMessage({ type: 'ready' });
    }).catch(e => this.port.postMessage({ type: 'error', msg: 'RNN init: ' + String(e) }));
  }

  _pushRing(v) {
    if (this._rCount < RING) {
      this._ring[this._rWrite] = v;
      this._rWrite = (this._rWrite + 1) % RING;
      this._rCount++;
    }
  }
  _popRing() {
    if (this._rCount === 0) return 0;
    const v = this._ring[this._rRead];
    this._rRead = (this._rRead + 1) % RING;
    this._rCount--;
    return v;
  }

  process(inputs, outputs) {
    const input  = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!output) return true;

    // Passthrough when disabled or not ready
    if (!this._enabled || !this._rnn) {
      if (input) output.set(input);
      else output.fill(0);
      return true;
    }

    const mod = this._mod;
    const heap = this._heap;
    const heapF32 = new Float32Array(mod.HEAPF32.buffer, heap, FRAME);

    const n = input ? input.length : output.length;

    for (let i = 0; i < n; i++) {
      // Accumulate input (RNNoise wants int16-scaled float)
      this._inBuf[this._inPos++] = (input ? input[i] : 0) * 32768;

      if (this._inPos === FRAME) {
        // Process a full frame. RNNoise removes noise spectrally and writes the
        // cleaned audio back into the same heap buffer (in-place).
        heapF32.set(this._inBuf);
        mod._rnnoise_process_frame(this._rnn, heap, heap);
        for (let j = 0; j < FRAME; j++) this._pushRing(heapF32[j] / 32768);
        this._inPos = 0;
      }
    }

    // Only start draining once we have a frame of headroom buffered, so the
    // consumer never catches up to the producer (which would output silence).
    if (this._rCount >= this._prebuffer) this._draining = true;
    if (this._rCount === 0)              this._draining = false;

    for (let i = 0; i < output.length; i++) {
      output[i] = this._draining ? this._popRing() : 0;
    }

    return true;
  }
}

registerProcessor('noise-processor', NoiseProcessor);
