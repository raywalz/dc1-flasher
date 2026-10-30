// MediaTek V6 "XML" download agent protocol.
// Every message is a 12-byte header (magic 0xFEEEEEEF, type 1, length; little-endian) plus payload.
// Text payloads are NUL-terminated. The host sends a <da> command; the DA then drives the exchange,
// asking the host for files (DOWNLOAD-FILE), sending data back (UPLOAD-FILE), reporting progress,
// and finally CMD:END followed by CMD:START when it is ready for the next command.

import { Transport } from "./transport";

const MAGIC = 0xfeeeeeef;
const DT_PROTOCOL_FLOW = 1;
const MSG_TIMEOUT = 120_000;

export interface ChunkReader {
  /** Return the next `length` bytes (fewer only at end of file). */
  read(length: number): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface HostFile {
  size: number;
  open(): Promise<ChunkReader>;
}

/** Maps the DA's file paths (opaque strings we chose) to host data. */
export type FileResolver = (path: string) => HostFile | undefined;

export interface TransferProgress {
  path: string;
  info: string;
  sent: number;
  total: number;
}

export interface RunOptions {
  files?: FileResolver;
  onFileStart?: (path: string, info: string, size: number) => void;
  onTransfer?: (p: TransferProgress) => void;
  onMessage?: (msg: string) => void;
  /** REBOOT never sends the trailing CMD:START. */
  expectStart?: boolean;
}

export interface RunResult {
  result: string;
  message: string;
  uploads: Uint8Array[];
}

export class DaError extends Error {}

function field(xml: string, name: string): string {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? m[1] : "";
}

export function hostFileFromBytes(data: Uint8Array): HostFile {
  return {
    size: data.length,
    async open() {
      let pos = 0;
      return {
        async read(length: number) {
          const out = data.subarray(pos, Math.min(pos + length, data.length));
          pos += out.length;
          return out;
        },
        async close() {},
      };
    },
  };
}

export class XmlDa {
  private enc = new TextEncoder();
  private dec = new TextDecoder();

  constructor(private t: Transport, private log: (msg: string) => void = () => {}) {}

  private async sendFrame(payload: Uint8Array): Promise<void> {
    const hdr = new Uint8Array(12);
    const dv = new DataView(hdr.buffer);
    dv.setUint32(0, MAGIC, true);
    dv.setUint32(4, DT_PROTOCOL_FLOW, true);
    dv.setUint32(8, payload.length, true);
    await this.t.write(hdr);
    await this.t.write(payload);
  }

  private sendText(text: string): Promise<void> {
    const body = this.enc.encode(text);
    const payload = new Uint8Array(body.length + 1);
    payload.set(body);
    return this.sendFrame(payload);
  }

  private ack(): Promise<void> {
    return this.sendText("OK");
  }

  private async readFrame(timeoutMs = MSG_TIMEOUT): Promise<Uint8Array> {
    const hdr = await this.t.read(12, timeoutMs);
    const dv = new DataView(hdr.buffer, hdr.byteOffset, 12);
    if (dv.getUint32(0, true) !== MAGIC) {
      throw new DaError(`bad frame magic: ${Array.from(hdr, (b) => b.toString(16).padStart(2, "0")).join(" ")}`);
    }
    return this.t.read(dv.getUint32(8, true), timeoutMs);
  }

  private async readText(timeoutMs = MSG_TIMEOUT): Promise<string> {
    return this.dec.decode(await this.readFrame(timeoutMs)).replace(/\0+$/, "");
  }

  private async expectOk(context: string): Promise<string> {
    const r = await this.readText();
    if (!r.startsWith("OK")) throw new DaError(`${context}: expected OK, got ${JSON.stringify(r)}`);
    return r;
  }

  /** The DA announces readiness with CMD:START right after it boots. */
  async waitForStart(timeoutMs = 10_000): Promise<void> {
    const msg = await this.readText(timeoutMs);
    if (field(msg, "command") !== "CMD:START") throw new DaError(`expected CMD:START, got ${msg}`);
    await this.ack();
  }

  async run(xml: string, opts: RunOptions = {}): Promise<RunResult> {
    const uploads: Uint8Array[] = [];
    await this.sendText(xml);
    const first = await this.readText();
    if (first !== "OK" && !first.startsWith("ERR!")) throw new DaError(`command not acknowledged: ${first}`);

    for (;;) {
      const msg = await this.readText();
      const command = field(msg, "command");
      switch (command) {
        case "CMD:DOWNLOAD-FILE": {
          await this.ack();
          await this.serveFile(field(msg, "source_file"), parseInt(field(msg, "packet_length"), 16), field(msg, "info"), opts);
          break;
        }
        case "CMD:UPLOAD-FILE": {
          await this.ack();
          uploads.push(await this.receiveFile());
          break;
        }
        case "CMD:FILE-SYS-OPERATION": {
          await this.ack();
          const key = field(msg, "key");
          const path = field(msg, "file_path");
          const file = opts.files?.(path);
          if (key === "EXISTS") {
            await this.sendText(file ? "OK@EXISTS" : "OK@NOT-EXISTS");
          } else if (key === "FILE-SIZE") {
            if (!file) throw new DaError(`DA asked for size of unknown file ${path}`);
            await this.sendText(`OK@0x${file.size.toString(16)}`);
          } else {
            throw new DaError(`unsupported FILE-SYS-OPERATION ${key}`);
          }
          break;
        }
        case "CMD:PROGRESS-REPORT": {
          await this.ack();
          opts.onMessage?.(field(msg, "message"));
          for (;;) {
            const p = await this.readText();
            await this.ack();
            if (p === "OK!EOT") break;
          }
          break;
        }
        case "CMD:END": {
          const result = field(msg, "result");
          const message = field(msg, "message").trim();
          await this.ack();
          if (opts.expectStart !== false) await this.waitForStart(MSG_TIMEOUT);
          return { result, message, uploads };
        }
        default:
          throw new DaError(`unexpected DA message: ${msg}`);
      }
    }
  }

  /** Like run(), but throws unless the DA reports OK. */
  async exec(xml: string, opts: RunOptions = {}): Promise<RunResult> {
    const r = await this.run(xml, opts);
    if (r.result !== "OK") throw new DaError(`${field(xml, "command")} failed: ${r.result} ${r.message}`);
    return r;
  }

  private async serveFile(path: string, packetLength: number, info: string, opts: RunOptions): Promise<void> {
    const file = opts.files?.(path);
    if (!file) throw new DaError(`DA requested unknown file ${path}`);
    this.log(`serving ${info || path} (${file.size} bytes)`);
    opts.onFileStart?.(path, info, file.size);
    await this.sendText(`OK@0x${file.size.toString(16)}`);
    await this.expectOk(`size of ${path}`);
    const reader = await file.open();
    try {
      let sent = 0;
      while (sent < file.size) {
        await this.sendText("OK@0x0");
        await this.expectOk(`ready for ${path} @${sent}`);
        const chunk = await reader.read(Math.min(packetLength, file.size - sent));
        if (chunk.length === 0) throw new DaError(`${path} ended early at ${sent}`);
        await this.sendFrame(chunk);
        await this.expectOk(`chunk of ${path} @${sent}`);
        sent += chunk.length;
        opts.onTransfer?.({ path, info: info || path, sent, total: file.size });
      }
    } finally {
      await reader.close();
    }
  }

  private async receiveFile(): Promise<Uint8Array> {
    const sizeMsg = await this.readText();
    const m = sizeMsg.match(/^OK@0x([0-9a-f]+)/i);
    if (!m) throw new DaError(`UPLOAD-FILE: unexpected ${sizeMsg}`);
    const length = parseInt(m[1], 16);
    await this.ack();
    const out = new Uint8Array(length);
    let got = 0;
    while (got < length) {
      await this.expectOk("UPLOAD-FILE packet");
      await this.ack();
      const data = await this.readFrame();
      out.set(data.subarray(0, length - got), got);
      got += data.length;
      await this.ack();
    }
    return out;
  }
}
