// Parser for MediaTek "MTK_DOWNLOAD_AGENT" files (DA_BR*.bin).
// Layout: 0x68 = entry count, entries of 0xDC bytes at 0x6C; each entry lists load regions.
// Region 1 is stage 1 (uploaded via SEND_DA, signature included); region 2 is stage 2 (BOOT-TO, signature stripped).

export interface DaRegion {
  offset: number;
  length: number;
  address: number;
  sigLen: number;
}

export interface DaEntry {
  hwCode: number;
  hwSubCode: number;
  hwVer: number;
  swVer: number;
  regions: DaRegion[];
}

export interface DaStages {
  version: string;
  entry: DaEntry;
  stage1: { address: number; data: Uint8Array; sigLen: number };
  stage2: { address: number; data: Uint8Array };
}

export function parseDaFile(file: Uint8Array): DaEntry[] {
  const magic = new TextDecoder().decode(file.subarray(0, 18));
  if (magic !== "MTK_DOWNLOAD_AGENT") throw new Error("not a MediaTek download agent file");
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const count = dv.getUint32(0x68, true);
  const entries: DaEntry[] = [];
  for (let i = 0; i < count; i++) {
    const o = 0x6c + i * 0xdc;
    if (dv.getUint16(o, true) !== 0xdada) throw new Error(`bad DA entry magic at 0x${o.toString(16)}`);
    const regionCount = dv.getUint16(o + 18, true);
    const regions: DaRegion[] = [];
    for (let r = 0; r < regionCount; r++) {
      const ro = o + 20 + r * 20;
      regions.push({
        offset: dv.getUint32(ro, true),
        length: dv.getUint32(ro + 4, true),
        address: dv.getUint32(ro + 8, true),
        sigLen: dv.getUint32(ro + 16, true),
      });
    }
    entries.push({
      hwCode: dv.getUint16(o + 2, true),
      hwSubCode: dv.getUint16(o + 4, true),
      hwVer: dv.getUint16(o + 6, true),
      swVer: dv.getUint16(o + 8, true),
      regions,
    });
  }
  return entries;
}

export function daStagesFor(file: Uint8Array, hwCode: number): DaStages {
  const version = new TextDecoder().decode(file.subarray(0x20, 0x60)).replace(/\0.*$/s, "");
  const entry = parseDaFile(file).find((e) => e.hwCode === hwCode);
  if (!entry) throw new Error(`download agent has no entry for hw code 0x${hwCode.toString(16)}`);
  if (entry.regions.length < 3) throw new Error("download agent entry has fewer than 3 regions");
  const [, r1, r2] = entry.regions;
  return {
    version,
    entry,
    stage1: { address: r1.address, data: file.slice(r1.offset, r1.offset + r1.length), sigLen: r1.sigLen },
    stage2: { address: r2.address, data: file.slice(r2.offset, r2.offset + r2.length - r2.sigLen) },
  };
}
