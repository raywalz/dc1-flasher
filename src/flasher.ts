// End-to-end "Download Only" flash, mirroring the command sequence SP Flash Tool v6 sends to a DC-1.

import { daStagesFor } from "./da-loader";
import type { Firmware, FlashItem } from "./firmware";
import { DeviceInfo, Preloader } from "./preloader";
import type { Transport } from "./transport";
import { hostFileFromBytes, XmlDa } from "./xml-da";

export interface FlashOptions {
  /** Leave the userdata partition alone (keeps data and encryption metadata). */
  keepUserdata?: boolean;
  /** Only flash these partitions (testing aid). */
  only?: string[];
  /** Connect, load the DA, read device info, then reboot without writing. */
  dryRun?: boolean;
}

export interface FlashProgress {
  partition: string;
  info: string;
  sent: number;
  total: number;
  overallSent: number;
  overallTotal: number;
}

export interface FlashEvents {
  log?(msg: string): void;
  stage?(stage: string): void;
  device?(info: DeviceInfo, hwInfo: Record<string, string>): void;
  progress?(p: FlashProgress): void;
}

const xml = (command: string, arg = "", version = "1.0") =>
  `<?xml version="1.0" encoding="utf-8"?><da><version>${version}</version><command>CMD:${command}</command><arg>${arg}</arg></da>`;

const HOST_CAPS = "CMD:DOWNLOAD-FILE^1@CMD:FILE-SYS-OPERATION^1@CMD:PROGRESS-REPORT^1@CMD:UPLOAD-FILE^1@";

function hostTimestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function parseFlatXml(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/<([a-z0-9_]+)>([^<]*)<\/\1>/g)) out[m[1]] = m[2];
  return out;
}

export function selectItems(fw: Firmware, opts: FlashOptions): FlashItem[] {
  return fw.items.filter(
    (i) => (!opts.keepUserdata || i.partition !== "userdata") && (!opts.only || opts.only.includes(i.partition)),
  );
}

export async function flash(t: Transport, fw: Firmware, opts: FlashOptions = {}, ev: FlashEvents = {}): Promise<void> {
  const log = (m: string) => ev.log?.(m);
  const pl = new Preloader(t, log);

  ev.stage?.("Connecting");
  await pl.handshake();
  const info = await pl.identify();
  log(
    `hw code 0x${info.hwCode.toString(16)}, ${info.isBrom ? "BROM" : `preloader v${info.blVer}`}, ` +
      `target config 0x${info.targetConfig.raw.toString(16)} (SBC ${info.targetConfig.sbc}, SLA ${info.targetConfig.sla}, DAA ${info.targetConfig.daa})`,
  );
  if (info.targetConfig.sla) throw new Error("this device requires SLA authentication, which is not supported");

  const da = daStagesFor(fw.daFile, info.hwCode);
  if (info.isBrom && info.targetConfig.daa) {
    if (!fw.authFile) throw new Error("device is in BROM mode and needs an auth file, but the package has none");
    log("sending auth file");
    await pl.sendAuth(fw.authFile);
  }

  ev.stage?.("Loading download agent");
  log(`uploading DA stage 1 (${da.stage1.data.length} bytes to 0x${da.stage1.address.toString(16)})`);
  await pl.sendDa(da.stage1.address, da.stage1.data, da.stage1.sigLen);
  await pl.jumpDa(da.stage1.address);

  const x = new XmlDa(t, log);
  await x.waitForStart();
  await x.exec(
    `<?xml version="1.0" encoding="utf-8"?><da><version>1.1</version><command>CMD:SET-RUNTIME-PARAMETER</command>` +
      `<arg><checksum_level>NONE</checksum_level><battery_exist>AUTO-DETECT</battery_exist><da_log_level>INFO</da_log_level>` +
      `<log_channel>UART</log_channel><system_os>LINUX</system_os></arg>` +
      `<adv><initialize_dram>YES</initialize_dram></adv></da>`,
  );
  await x.run(xml("HOST-SUPPORTED-COMMANDS", `<host_capability>${HOST_CAPS}</host_capability>`));
  await x.exec(xml("NOTIFY-INIT-HW"));
  await x.exec(xml("SET-HOST-INFO", `<info>${hostTimestamp()}</info>`));

  log(`uploading DA stage 2 (${da.stage2.data.length} bytes to 0x${da.stage2.address.toString(16)})`);
  const stage2 = hostFileFromBytes(da.stage2.data);
  await x.exec(
    xml(
      "BOOT-TO",
      `<at_address>0x${da.stage2.address.toString(16)}</at_address><jmp_address>0x${da.stage2.address.toString(16)}</jmp_address>` +
        `<source_file>MEM://0x8000000:0x${da.stage2.data.length.toString(16)}</source_file>`,
    ),
    { files: (p) => (p.startsWith("MEM://") ? stage2 : undefined) },
  );

  await x.run(xml("HOST-SUPPORTED-COMMANDS", `<host_capability>${HOST_CAPS}</host_capability>`));
  await x.exec(xml("NOTIFY-INIT-HW"));
  // SP Flash Tool asks this too; this DA answers "unsupported", which is fine.
  await x.run(xml("CAN-HIGHER-USB-SPEED", "<target_file>MEM://0x8000000:0x40</target_file>"));
  const sla =await x.exec(xml("GET-SYS-PROPERTY", "<key>DA.SLA</key><target_file>MEM://0x8000000:0x200000</target_file>"));
  const slaText = new TextDecoder().decode(sla.uploads[0] ?? new Uint8Array());
  if (!slaText.includes("DISABLED")) throw new Error(`DA-level SLA is not disabled (${slaText}); not supported`);
  const hw = await x.exec(xml("GET-HW-INFO", "<target_file>MEM://0x8000000:0x200000</target_file>"));
  const hwInfo = parseFlatXml(new TextDecoder().decode(hw.uploads[0] ?? new Uint8Array()));
  log(`storage ${hwInfo.storage}, RAM ${hwInfo.ram_size}, battery ${hwInfo.battery_voltage} mV`);
  ev.device?.(info, hwInfo);
  await x.run(xml("EMMC-CONTROL", "<function>LIFE-CYCLE-STATUS</function><target_file>MEM://0x8000000:0x200000</target_file>"));

  if (!opts.dryRun) {
    const items = selectItems(fw, opts);
    const overallTotal = items.reduce((s, i) => s + i.size, 0);
    // The DA requests images in flash-list order; preloader and preloader_backup share one file.
    let next = 0;
    let current: FlashItem | null = null;
    let finished = 0;
    ev.stage?.("Flashing");
    log(`writing ${items.length} partitions: ${items.map((i) => i.partition).join(", ")}`);
    const r = await x.run(fw.writePartitionsXml(items), {
      files: fw.resolver(),
      onFileStart: (path, info) => {
        if (current) finished += current.size;
        current = null;
        if (items[next]?.hostPath === path) current = items[next++];
        log(`→ ${info || path}`);
      },
      onTransfer: (p) => {
        if (!current) return; // scatter file
        ev.progress?.({
          partition: current.partition,
          info: p.info,
          sent: p.sent,
          total: p.total,
          overallSent: finished + p.sent,
          overallTotal,
        });
      },
    });
    if (r.result !== "OK") throw new Error(`flashing failed: ${r.result} ${r.message}`);
    log("all partitions written");
  }

  ev.stage?.("Rebooting");
  await x.run(xml("REBOOT", "<action>IMMEDIATE</action>"), { expectStart: false });
  ev.stage?.("Done");
}
