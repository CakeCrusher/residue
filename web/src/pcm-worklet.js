// The AudioWorkletNode downmixes its input to mono. Batch render quanta into
// 20 ms messages and leave the output silent while the capture graph runs.
class DictationPCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(Math.round(sampleRate / 50));
    this.used = 0;
    this.port.onmessage = ({ data }) => {
      if (data !== 'finish') return;
      if (this.used) this.port.postMessage(this.samples.subarray(0, this.used), [this.samples.buffer]);
      this.used = 0;
      this.finished = true;
      this.port.postMessage('finished');
    };
  }

  process(inputs) {
    if (this.finished) return false;
    const input = inputs[0]?.[0];
    if (!input) return true;
    let offset = 0;
    while (offset < input.length) {
      const count = Math.min(input.length - offset, this.samples.length - this.used);
      this.samples.set(input.subarray(offset, offset + count), this.used);
      this.used += count;
      offset += count;
      if (this.used === this.samples.length) {
        this.port.postMessage(this.samples, [this.samples.buffer]);
        this.samples = new Float32Array(Math.round(sampleRate / 50));
        this.used = 0;
      }
    }
    return true;
  }
}

registerProcessor('dictation-pcm', DictationPCM);
