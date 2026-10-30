// MediaTek BROM/preloader command protocol, as used by SP Flash Tool v6 before the DA takes over.
// All multi-byte values are big-endian. Most commands are echoed back byte-for-byte.

import { TimeoutError, Transport } from "./transport";

const CMD = {
  JUMP_DA: 0xd5,
  SEND_DA: 0xd7,
  GET_TARGET_CONFIG: 0xd8,
  SEND_AUTH: 0xe2,
  GET_SOC_ID: 0xe7,
  GET_HW_SW_VER: 0xfc,
  GET_HW_CODE: 0xfd,
  GET_BL_VER: 0xfe,
} as const;

const HANDSHAKE = [0xa0, 0x0a, 0x50, 0x05];
const TIMEOUT = 2000;

export interface TargetConfig {
  raw: number;
  sbc: boolean;
  sla: boolean;
  daa: boolean;
}

export interface DeviceInfo {
  hwCode: number;
  hwVer: number;
  hwSubCode: number;
  swVer: number;
  socId: Uint8Array;
  /** true = BootROM, false = preloader (blVer holds its version). */
  isBrom: boolean;
  blVer: number;
  targetConfig: TargetConfig;
}

export class ProtocolError extends Error {}

function u32(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

/** XOR of little-endian 16-bit words, as returned by SEND_DA / SEND_AUTH. */
export function xorChecksum(data: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i + 1 < data.length; i += 2) sum ^= data[i] | (data[i + 1] << 8);
  if (data.length & 1) sum ^= data[data.length - 1];
  return sum;
}

export class Preloader {
  constructor(private t: Transport, private log: (msg: string) => void = () => {}) {}

  /** Sync with the boot ROM / preloader. It streams "READY" until we answer, so keep retrying. */
  async handshake(timeoutMs = 10000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    this.t.drain();
    let i = 0;
    while (i < HANDSHAKE.length) {
      if (Date.now() > deadline) throw new TimeoutError("handshake timed out");
      await this.t.write(new Uint8Array([HANDSHAKE[i]]));
      let reply: number;
      try {
        reply = (await this.t.read(1, 100))[0];
      } catch (err) {
        if (!(err instanceof TimeoutError)) throw err;
        i = 0;
        continue;
      }
      if (reply === (~HANDSHAKE[i] & 0xff)) {
        i++;
      } else {
        i = 0;
        this.t.drain();
      }
    }
  }

  private async echo(data: Uint8Array): Promise<void> {
    await this.t.write(data);
    const back = await this.t.read(data.length, TIMEOUT);
    for (let i = 0; i < data.length; i++) {
      if (back[i] !== data[i]) {
        throw new ProtocolError(`echo mismatch: sent ${hexBytes(data)}, got ${hexBytes(back)}`);
      }
    }
  }

  private async cmd(code: number): Promise<void> {
    await this.echo(new Uint8Array([code]));
  }

  private async u16(): Promise<number> {
    const b = await this.t.read(2, TIMEOUT);
    return (b[0] << 8) | b[1];
  }

  private async u32(): Promise<number> {
    const b = await this.t.read(4, TIMEOUT);
    return ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  }

  private checkStatus(what: string, status: number): void {
    if (status > 0xff) throw new ProtocolError(`${what} failed: status 0x${status.toString(16)}`);
  }

  async getHwCode(): Promise<{ hwCode: number; hwVer: number }> {
    await this.cmd(CMD.GET_HW_CODE);
    const hwCode = await this.u16();
    const hwVer = await this.u16();
    return { hwCode, hwVer };
  }

  async getHwSwVer(): Promise<{ hwSubCode: number; hwVer: number; swVer: number }> {
    await this.cmd(CMD.GET_HW_SW_VER);
    const hwSubCode = await this.u16();
    const hwVer = await this.u16();
    const swVer = await this.u16();
    this.checkStatus("GET_HW_SW_VER", await this.u16());
    return { hwSubCode, hwVer, swVer };
  }

  async getSocId(): Promise<Uint8Array> {
    await this.cmd(CMD.GET_SOC_ID);
    const len = await this.u32();
    const id = await this.t.read(len, TIMEOUT);
    this.checkStatus("GET_SOC_ID", await this.u16());
    return id;
  }

  /** BROM echoes 0xFE; a preloader answers with its version instead. */
  async getBlVer(): Promise<{ isBrom: boolean; blVer: number }> {
    await this.t.write(new Uint8Array([CMD.GET_BL_VER]));
    const v = (await this.t.read(1, TIMEOUT))[0];
    return { isBrom: v === CMD.GET_BL_VER, blVer: v };
  }

  async getTargetConfig(): Promise<TargetConfig> {
    await this.cmd(CMD.GET_TARGET_CONFIG);
    const raw = await this.u32();
    this.checkStatus("GET_TARGET_CONFIG", await this.u16());
    return { raw, sbc: !!(raw & 1), sla: !!(raw & 2), daa: !!(raw & 4) };
  }

  async identify(): Promise<DeviceInfo> {
    const { hwCode } = await this.getHwCode();
    const { hwSubCode, hwVer, swVer } = await this.getHwSwVer();
    const socId = await this.getSocId();
    const { isBrom, blVer } = await this.getBlVer();
    const targetConfig = await this.getTargetConfig();
    return { hwCode, hwVer, hwSubCode, swVer, socId, isBrom, blVer, targetConfig };
  }

  /** Send the signed DA auth file (only needed in BROM mode with DAA enabled). */
  async sendAuth(auth: Uint8Array): Promise<void> {
    await this.cmd(CMD.SEND_AUTH);
    await this.t.write(u32(auth.length));
    if ((await this.u32()) !== auth.length) throw new ProtocolError("SEND_AUTH length not echoed");
    const status = await this.u16();
    if (status === 0x1d0c) {
      this.log("BROM says no auth needed");
      return;
    }
    this.checkStatus("SEND_AUTH", status);
    await this.writeChunked(auth);
    await this.u16(); // checksum
    this.checkStatus("SEND_AUTH upload", await this.u16());
  }

  /** Upload stage-1 DA (signature included at its end) to `addr`. */
  async sendDa(addr: number, data: Uint8Array, sigLen: number): Promise<void> {
    await this.cmd(CMD.SEND_DA);
    await this.echo(u32(addr));
    await this.echo(u32(data.length));
    await this.echo(u32(sigLen));
    const status = await this.u16();
    if (status === 0x1d0d) throw new ProtocolError("device requires SLA authentication; not supported");
    this.checkStatus("SEND_DA", status);
    await this.writeChunked(data);
    const checksum = await this.u16();
    const expected = xorChecksum(data);
    if (checksum !== expected) {
      throw new ProtocolError(`DA checksum mismatch: device 0x${checksum.toString(16)}, expected 0x${expected.toString(16)}`);
    }
    this.checkStatus("SEND_DA upload", await this.u16());
  }

  async jumpDa(addr: number): Promise<void> {
    await this.cmd(CMD.JUMP_DA);
    await this.t.write(u32(addr));
    if ((await this.u32()) !== addr) throw new ProtocolError("JUMP_DA address not echoed");
    this.checkStatus("JUMP_DA", await this.u16());
  }

  private async writeChunked(data: Uint8Array, chunk = 4096): Promise<void> {
    for (let pos = 0; pos < data.length; pos += chunk) {
      await this.t.write(data.subarray(pos, Math.min(pos + chunk, data.length)));
    }
  }
}

function hexBytes(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");
}
