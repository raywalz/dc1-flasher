// Minimal random-access zip reader over a Blob (browser File or Node's fs.openAsBlob).
// Supports zip64 and stored/deflated entries; entries are streamed, never fully buffered.

import type { ChunkReader } from "./xml-da";

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
}

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CDH_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

async function readRange(blob: Blob, start: number, end: number): Promise<DataView> {
  const buf = await blob.slice(start, end).arrayBuffer();
  return new DataView(buf);
}

function u64(dv: DataView, o: number): number {
  return Number(dv.getBigUint64(o, true));
}

export class ZipFile {
  private constructor(public blob: Blob, public entries: Map<string, ZipEntry>) {}

  static async open(blob: Blob): Promise<ZipFile> {
    const tailLen = Math.min(blob.size, 0x10000 + 22);
    const tail = await readRange(blob, blob.size - tailLen, blob.size);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.getUint32(i, true) === EOCD_SIG) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error("not a zip file (no end-of-central-directory record)");

    let count = tail.getUint16(eocd + 10, true);
    let cdSize = tail.getUint32(eocd + 12, true);
    let cdOffset = tail.getUint32(eocd + 16, true);
    const loc = eocd - 20;
    if (loc >= 0 && tail.getUint32(loc, true) === ZIP64_LOCATOR_SIG) {
      const z64Offset = u64(tail, loc + 8);
      const z64 = await readRange(blob, z64Offset, z64Offset + 56);
      if (z64.getUint32(0, true) !== ZIP64_EOCD_SIG) throw new Error("bad zip64 end record");
      count = u64(z64, 32);
      cdSize = u64(z64, 40);
      cdOffset = u64(z64, 48);
    }

    const cd = await readRange(blob, cdOffset, cdOffset + cdSize);
    const dec = new TextDecoder();
    const entries = new Map<string, ZipEntry>();
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (cd.getUint32(p, true) !== CDH_SIG) throw new Error("corrupt zip central directory");
      const method = cd.getUint16(p + 10, true);
      let compressedSize = cd.getUint32(p + 20, true);
      let size = cd.getUint32(p + 24, true);
      const nameLen = cd.getUint16(p + 28, true);
      const extraLen = cd.getUint16(p + 30, true);
      const commentLen = cd.getUint16(p + 32, true);
      let localHeaderOffset = cd.getUint32(p + 42, true);
      const name = dec.decode(new Uint8Array(cd.buffer, p + 46, nameLen));

      // zip64 extra field: only the 32-bit fields saturated at 0xFFFFFFFF are present, in this order.
      let e = p + 46 + nameLen;
      const extraEnd = e + extraLen;
      while (e + 4 <= extraEnd) {
        const id = cd.getUint16(e, true);
        const len = cd.getUint16(e + 2, true);
        if (id === 0x0001) {
          let q = e + 4;
          if (size === 0xffffffff) (size = u64(cd, q)), (q += 8);
          if (compressedSize === 0xffffffff) (compressedSize = u64(cd, q)), (q += 8);
          if (localHeaderOffset === 0xffffffff) localHeaderOffset = u64(cd, q);
        }
        e += 4 + len;
      }
      entries.set(name, { name, method, compressedSize, size, localHeaderOffset });
      p = extraEnd + commentLen;
    }
    return new ZipFile(blob, entries);
  }

  async readAll(entry: ZipEntry): Promise<Uint8Array> {
    const reader = await this.openEntry(entry);
    const data = await reader.read(entry.size);
    await reader.close();
    return data;
  }

  async openEntry(entry: ZipEntry): Promise<ChunkReader> {
    const lfh = await readRange(this.blob, entry.localHeaderOffset, entry.localHeaderOffset + 30);
    if (lfh.getUint32(0, true) !== LFH_SIG) throw new Error(`bad local header for ${entry.name}`);
    const start = entry.localHeaderOffset + 30 + lfh.getUint16(26, true) + lfh.getUint16(28, true);
    let stream = this.blob.slice(start, start + entry.compressedSize).stream() as ReadableStream<Uint8Array>;
    if (entry.method === 8) {
      stream = stream.pipeThrough(new DecompressionStream("deflate-raw") as unknown as TransformStream<Uint8Array, Uint8Array>);
    } else if (entry.method !== 0) {
      throw new Error(`${entry.name}: unsupported compression method ${entry.method}`);
    }
    return new StreamChunkReader(stream);
  }
}

/** Re-chunks a byte stream into exact-length reads. */
export class StreamChunkReader implements ChunkReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private pending: Uint8Array[] = [];
  private pendingSize = 0;
  private done = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  async read(length: number): Promise<Uint8Array> {
    while (this.pendingSize < length && !this.done) {
      const { value, done } = await this.reader.read();
      if (done) this.done = true;
      else if (value.length) {
        this.pending.push(value);
        this.pendingSize += value.length;
      }
    }
    const n = Math.min(length, this.pendingSize);
    const out = new Uint8Array(n);
    let pos = 0;
    while (pos < n) {
      const head = this.pending[0];
      const k = Math.min(head.length, n - pos);
      out.set(head.subarray(0, k), pos);
      pos += k;
      if (k === head.length) this.pending.shift();
      else this.pending[0] = head.subarray(k);
    }
    this.pendingSize -= n;
    return out;
  }

  async close(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      /* ignore */
    }
  }
}
