// Real-Time Telephony AudioWorklet Processors (Dedicated Audio Thread — Zero UI Jank)
// 1. telecom-playback-processor: Smooth 8kHz G.711 mulaw jitter-buffered continuous upsampler
// 2. telecom-mic-processor: Steady 20ms (160-byte) 8kHz G.711 mulaw encoder (fed by anti-aliasing LPF)

class TelecomPlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.RING_SIZE = 8192;
    this.RING_MASK = this.RING_SIZE - 1;
    this.PREBUFFER_SAMPLES = 480;   // 60ms @ 8kHz (3 Twilio 20ms frames) absorbs TCP jitter cleanly
    this.MAX_DELAY_SAMPLES = 1600;  // 200ms @ 8kHz cap prevents multi-second lag buildup on bursts
    this.TARGET_TRIM_SAMPLES = 640; // Trim burst overflow back to ~80ms live latency

    this.ring = new Float32Array(this.RING_SIZE);
    this.writePos = 0;
    this.readPos = 0;
    this.isPlaying = false;
    this.currSample = 0;
    this.nextSample = 0;
    this.frac = 0;
    this.lastOut = 0;
    this.step = 8000 / sampleRate;

    this.port.onmessage = (e) => {
      const data = e.data;
      if (!data) return;
      if (data.type === 'reset') {
        this.writePos = 0;
        this.readPos = 0;
        this.isPlaying = false;
        this.currSample = 0;
        this.nextSample = 0;
        this.frac = 0;
        this.lastOut = 0;
        return;
      }
      if (data instanceof Float32Array) {
        const n = data.length;
        for (let i = 0; i < n; i++) {
          this.ring[this.writePos] = data[i];
          this.writePos = (this.writePos + 1) & this.RING_MASK;
          if (this.writePos === this.readPos) {
            this.readPos = (this.readPos + 1) & this.RING_MASK;
          }
        }
        // Keep live latency tight if TCP delivered a delayed burst of packets
        const avail = this.available();
        if (avail > this.MAX_DELAY_SAMPLES) {
          const skip = avail - this.TARGET_TRIM_SAMPLES;
          this.readPos = (this.readPos + skip) & this.RING_MASK;
        }
      }
    };
  }

  available() {
    return (this.writePos - this.readPos) & this.RING_MASK;
  }

  readSample() {
    const s = this.ring[this.readPos];
    this.readPos = (this.readPos + 1) & this.RING_MASK;
    return s;
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const out = output[0];
    const len = out.length;

    for (let i = 0; i < len; i++) {
      if (!this.isPlaying) {
        if (this.available() >= this.PREBUFFER_SAMPLES) {
          this.currSample = this.readSample();
          this.nextSample = this.readSample();
          this.frac = 0;
          this.isPlaying = true;
        } else {
          this.lastOut *= 0.92;
          out[i] = this.lastOut;
          continue;
        }
      }

      while (this.frac >= 1.0) {
        this.frac -= 1.0;
        if (this.available() > 0) {
          this.currSample = this.nextSample;
          this.nextSample = this.readSample();
        } else {
          this.isPlaying = false;
          break;
        }
      }

      if (!this.isPlaying) {
        this.lastOut *= 0.92;
        out[i] = this.lastOut;
      } else {
        const s = this.currSample + (this.nextSample - this.currSample) * this.frac;
        this.lastOut = s;
        out[i] = s;
        this.frac += this.step;
      }
    }
    return true;
  }
}

class TelecomMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 8000;
    this.phase = 0;
    this.prevSample = 0;
    this.FRAME_BYTES = 320; // 40ms @ 8kHz mulaw (25 binary WS packets/sec; server paces strict 20ms chunks to Twilio)
    this.frame = new Uint8Array(this.FRAME_BYTES);
    this.frameIdx = 0;
    this.muted = false;

    this.port.onmessage = (e) => {
      if (e.data && typeof e.data.muted === 'boolean') {
        this.muted = e.data.muted;
      }
    };
  }

  encodeMulaw(sample) {
    const BIAS = 0x84;
    const CLIP = 32635;
    let sign = (sample < 0) ? 0x80 : 0x00;
    if (sample < 0) sample = -sample;
    if (sample > CLIP) sample = CLIP;
    sample += BIAS;
    let exponent = 7;
    for (let expMask = 0x4000; (sample & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {}
    const mantissa = (sample >> (exponent + 3)) & 0x0F;
    return (~(sign | (exponent << 4) | mantissa)) & 0xFF;
  }

  process(inputs, outputs) {
    // Explicitly drive output buffer with silence so mobile Chromium keeps this worklet scheduled reliably
    const output = outputs[0];
    if (output && output[0]) {
      output[0].fill(0);
    }
    if (this.muted) return true;
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const ch = input[0];
    const len = ch.length;

    while (this.phase < len) {
      const idx = Math.floor(this.phase);
      const frac = this.phase - idx;
      const s0 = idx >= 0 ? ch[idx] : this.prevSample;
      const s1 = (idx + 1 < len) ? ch[idx + 1] : s0;
      const interp = s0 + (s1 - s0) * frac;
      const clamped = interp > 1 ? 1 : (interp < -1 ? -1 : interp);
      const pcm16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      this.frame[this.frameIdx++] = this.encodeMulaw(pcm16);

      if (this.frameIdx === this.FRAME_BYTES) {
        const packet = new Uint8Array(this.frame);
        this.port.postMessage(packet, [packet.buffer]);
        this.frameIdx = 0;
      }
      this.phase += this.ratio;
    }

    this.prevSample = ch[len - 1];
    this.phase -= len;
    return true;
  }
}

registerProcessor('telecom-playback-processor', TelecomPlaybackProcessor);
registerProcessor('telecom-mic-processor', TelecomMicProcessor);
