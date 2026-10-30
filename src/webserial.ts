// Web Serial backend. The DC-1 preloader/DA enumerates as a USB CDC-ACM serial port (VID 0x0E8D).

import { ByteQueue, Transport } from "./transport";

export const MTK_VENDOR_ID = 0x0e8d;
/** USB product IDs that speak the download protocol. */
export const MTK_DOWNLOAD_PIDS = {
  0x0003: "BROM",
  0x2000: "Preloader",
} as const;

export class WebSerialTransport implements Transport {
  private queue = new ByteQueue();
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private pumping: Promise<void>;

  private constructor(private port: SerialPort) {
    this.reader = port.readable!.getReader();
    this.pumping = this.pump();
  }

  static async open(port: SerialPort): Promise<WebSerialTransport> {
    // Baud rate is meaningless for USB CDC but required; SP Flash Tool uses 115200.
    await port.open({ baudRate: 115200, bufferSize: 1 << 20 });
    await port.setSignals({ dataTerminalReady: true, requestToSend: true });
    return new WebSerialTransport(port);
  }

  private async pump(): Promise<void> {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (value) this.queue.push(value);
      }
      this.queue.fail(new Error("serial port closed"));
    } catch (err) {
      this.queue.fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * The DA reads one USB transfer at a time, so separate writes must not be merged. Chrome resolves
   * write() as soon as the bytes are queued, and queued writes coalesce; closing the writer drains to the
   * device, after which port.writable hands out a fresh stream.
   */
  async write(data: Uint8Array): Promise<void> {
    const writer = this.port.writable!.getWriter();
    try {
      await writer.write(data);
      await writer.close();
    } finally {
      writer.releaseLock();
    }
  }

  read(length: number, timeoutMs: number): Promise<Uint8Array> {
    return this.queue.read(length, timeoutMs);
  }

  drain(): Uint8Array {
    return this.queue.drain();
  }

  async close(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      /* already gone */
    }
    this.reader.releaseLock();
    await this.pumping;
    try {
      await this.port.close();
    } catch {
      /* device already disconnected (e.g. after reboot) */
    }
  }
}
