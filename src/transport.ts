// Byte-stream transport shared by the Web Serial (browser) and serialport (Node) backends.

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

export interface Transport {
  /** Write all bytes; resolves once handed to the OS. */
  write(data: Uint8Array): Promise<void>;
  /** Read exactly `length` bytes or throw TimeoutError. */
  read(length: number, timeoutMs: number): Promise<Uint8Array>;
  /** Discard anything already received. */
  drain(): Uint8Array;
  close(): Promise<void>;
}

/** Accumulates incoming chunks and serves exact-length reads with timeouts. */
export class ByteQueue {
  private chunks: Uint8Array[] = [];
  private size = 0;
  private wake: (() => void) | null = null;
  private failure: Error | null = null;

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.size += chunk.length;
    this.wake?.();
  }

  fail(err: Error): void {
    this.failure = err;
    this.wake?.();
  }

  drain(): Uint8Array {
    return this.take(this.size);
  }

  async read(length: number, timeoutMs: number): Promise<Uint8Array> {
    const deadline = Date.now() + timeoutMs;
    while (this.size < length) {
      if (this.failure) throw this.failure;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new TimeoutError(`timed out waiting for ${length} bytes (have ${this.size})`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.wake = null;
          resolve();
        }, remaining);
        this.wake = () => {
          clearTimeout(timer);
          this.wake = null;
          resolve();
        };
      });
    }
    return this.take(length);
  }

  private take(length: number): Uint8Array {
    const out = new Uint8Array(length);
    let pos = 0;
    while (pos < length) {
      const head = this.chunks[0];
      const n = Math.min(head.length, length - pos);
      out.set(head.subarray(0, n), pos);
      pos += n;
      if (n === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(n);
    }
    this.size -= length;
    return out;
  }
}
