/**
 * SonicDrop PCM tap.
 *
 * Batches mono Float32 input into 4096-sample blocks and posts them to the
 * main thread with a transferable buffer. The node is inserted into a silent
 * graph (outputs are zeroed) so every browser keeps processing it.
 */
class PcmTapProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    /** @type {Float32Array} */
    this.block = new Float32Array(4096);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0 && input[0] && input[0].length > 0) {
      const channel = input[0];
      let read = 0;
      while (read < channel.length) {
        const take = Math.min(channel.length - read, this.block.length - this.offset);
        this.block.set(channel.subarray(read, read + take), this.offset);
        this.offset += take;
        read += take;
        if (this.offset === this.block.length) {
          this.port.postMessage(this.block, [this.block.buffer]);
          this.block = new Float32Array(4096);
          this.offset = 0;
        }
      }
    }
    // Keep the processing graph alive across silent frames.
    return true;
  }
}

registerProcessor("pcm-tap", PcmTapProcessor);
