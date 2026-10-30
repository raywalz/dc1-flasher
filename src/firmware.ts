// Locates a Daylight firmware package (as shipped in their zip) and exposes what the DA will ask for.

import type { ChunkReader, FileResolver, HostFile } from "./xml-da";
import { ZipFile } from "./zip";

export interface SourceEntry {
  path: string;
  size: number;
  open(): Promise<ChunkReader>;
}

export interface FlashItem {
  partition: string;
  fileName: string;
  size: number;
  /** Path we hand to the DA; it echoes this back in DOWNLOAD-FILE requests. */
  hostPath: string;
}

const HOST_DIR = "/dc1";

export async function sourceFromZip(blob: Blob): Promise<SourceEntry[]> {
  const zip = await ZipFile.open(blob);
  return [...zip.entries.values()]
    .filter((e) => !e.name.endsWith("/"))
    .map((e) => ({ path: e.name, size: e.size, open: () => zip.openEntry(e) }));
}

async function readText(entry: SourceEntry): Promise<string> {
  return new TextDecoder().decode(await readBytes(entry));
}

async function readBytes(entry: SourceEntry): Promise<Uint8Array> {
  const r = await entry.open();
  const data = await r.read(entry.size);
  await r.close();
  if (data.length !== entry.size) throw new Error(`${entry.path}: short read`);
  return data;
}

function tag(xml: string, name: string): string {
  return xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1].trim() ?? "";
}

function joinPath(dir: string, rel: string): string {
  const parts = dir.split("/").filter(Boolean);
  for (const seg of rel.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

export interface ScatterPartition {
  name: string;
  fileName: string;
  download: boolean;
}

export function parseScatter(xml: string): { platform: string; project: string; partitions: ScatterPartition[] } {
  const partitions: ScatterPartition[] = [];
  const seen = new Set<string>();
  for (const m of xml.matchAll(/<partition_index[^>]*>([\s\S]*?)<\/partition_index>/g)) {
    const name = tag(m[1], "partition_name");
    if (seen.has(name)) continue; // scatter repeats the table once per storage type (EMMC, UFS)
    seen.add(name);
    partitions.push({ name, fileName: tag(m[1], "file_name"), download: tag(m[1], "is_download") === "true" });
  }
  return { platform: tag(xml, "platform"), project: tag(xml, "project"), partitions };
}

export class Firmware {
  private constructor(
    public buildName: string,
    public platform: string,
    public project: string,
    public daFile: Uint8Array,
    public authFile: Uint8Array | null,
    private scatter: SourceEntry,
    private byName: Map<string, SourceEntry>,
    public items: FlashItem[],
  ) {}

  static async load(entries: SourceEntry[]): Promise<Firmware> {
    const flashXml =
      entries.find((e) => e.path.endsWith("download_agent/flash_signedDA.xml")) ??
      entries.find((e) => e.path.endsWith("download_agent/flash.xml"));
    if (!flashXml) throw new Error("no download_agent/flash_signedDA.xml found — is this a Daylight firmware zip?");
    const daDir = flashXml.path.slice(0, flashXml.path.lastIndexOf("/") + 1);
    const baseDir = daDir.replace(/download_agent\/$/, "");
    const byPath = new Map(entries.map((e) => [e.path, e]));

    const flashInfo = await readText(flashXml);
    const daEntry = byPath.get(joinPath(daDir, tag(flashInfo, "dagent")));
    const scatterEntry = byPath.get(joinPath(daDir, tag(flashInfo, "scatter")));
    if (!daEntry || !scatterEntry) throw new Error("download agent or scatter file listed in flash XML is missing");
    const authEntry = entries.find((e) => e.path.startsWith(daDir) && e.path.endsWith(".auth"));

    const scatter = parseScatter(await readText(scatterEntry));
    const byName = new Map<string, SourceEntry>();
    const items: FlashItem[] = [];
    for (const p of scatter.partitions) {
      if (!p.download || p.fileName === "NONE") continue;
      const entry = byPath.get(baseDir + p.fileName);
      if (!entry) throw new Error(`scatter lists ${p.fileName} for ${p.name}, but it is not in the package`);
      byName.set(p.fileName, entry);
      items.push({ partition: p.name, fileName: p.fileName, size: entry.size, hostPath: `${HOST_DIR}/${p.fileName}` });
    }

    const buildName = baseDir.replace(/\/$/, "").split("/").pop() || flashXml.path;
    return new Firmware(
      buildName,
      scatter.platform,
      scatter.project,
      await readBytes(daEntry),
      authEntry ? await readBytes(authEntry) : null,
      scatterEntry,
      byName,
      items,
    );
  }

  get scatterHostPath(): string {
    return `${HOST_DIR}/${this.scatter.path.split("/").pop()}`;
  }

  /** CMD:WRITE-PARTITIONS exactly as SP Flash Tool's "Download Only" sends it. */
  writePartitionsXml(items: FlashItem[]): string {
    const list = items.map((i) => `            <pt name="${i.partition}">${i.hostPath}</pt>\n`).join("");
    return (
      `<?xml version="1.0" encoding="utf-8"?>\n<da>\n    <version>1.0</version>\n` +
      `    <command>CMD:WRITE-PARTITIONS</command>\n    <arg>\n` +
      `        <source_file>${this.scatterHostPath}</source_file>\n` +
      `        <flash_list>\n${list}        </flash_list>\n    </arg>\n</da>\n`
    );
  }

  resolver(): FileResolver {
    return (path: string): HostFile | undefined => {
      if (path === this.scatterHostPath) return this.scatter;
      if (!path.startsWith(HOST_DIR + "/")) return undefined;
      return this.byName.get(path.slice(HOST_DIR.length + 1));
    };
  }
}
