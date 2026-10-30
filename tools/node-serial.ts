// Node backend (serialport) so the same protocol code can be exercised from a terminal.

import { SerialPort } from "serialport";
import { ByteQueue, Transport } from "../src/transport";

const DOWNLOAD_PIDS = ["2000", "0003"];

export async function waitForDownloadPort(timeoutMs: number): Promise<{ path: string; productId: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ports = await SerialPort.list();
    const p = ports.find((x) => x.vendorId?.toLowerCase() === "0e8d" && DOWNLOAD_PIDS.includes(x.productId?.toLowerCase() ?? ""));
    if (p) return { path: p.path, productId: p.productId!.toLowerCase() };
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("no MediaTek preloader/BROM port appeared");
}

export class NodeSerialTransport implements Transport {
  private queue = new ByteQueue();

  private constructor(private port: SerialPort) {
    port.on("data", (d: Buffer) => this.queue.push(new Uint8Array(d.buffer, d.byteOffset, d.length)));
    port.on("close", () => this.queue.fail(new Error("serial port closed")));
    port.on("error", (e: Error) => this.queue.fail(e));
  }

  static async open(path: string): Promise<NodeSerialTransport> {
    const port = new SerialPort({ path, baudRate: 115200, autoOpen: false });
    await new Promise<void>((res, rej) => port.open((e) => (e ? rej(e) : res())));
    await new Promise<void>((res, rej) => port.set({ dtr: true, rts: true }, (e) => (e ? rej(e) : res())));
    return new NodeSerialTransport(port);
  }

  write(data: Uint8Array): Promise<void> {
    return new Promise((res, rej) => {
      this.port.write(Buffer.from(data.buffer, data.byteOffset, data.length), (e) => {
        if (e) return rej(e);
        this.port.drain((e2) => (e2 ? rej(e2) : res()));
      });
    });
  }

  read(length: number, timeoutMs: number): Promise<Uint8Array> {
    return this.queue.read(length, timeoutMs);
  }

  drain(): Uint8Array {
    return this.queue.drain();
  }

  close(): Promise<void> {
    return new Promise((res) => {
      if (!this.port.isOpen) return res();
      this.port.close(() => res());
    });
  }
}
