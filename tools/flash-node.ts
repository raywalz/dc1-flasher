// CLI test harness: node dist/flash-node.mjs <firmware.zip> [--dry-run] [--keep-userdata] [--only a,b] [--wait SECONDS]

import { openAsBlob } from "node:fs";
import { Firmware, sourceFromZip } from "../src/firmware";
import { flash, selectItems } from "../src/flasher";
import { NodeSerialTransport, waitForDownloadPort } from "./node-serial";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const zipPath = args.find((a) => !a.startsWith("--") && !["--only", "--wait", "--delay-ms"].includes(args[args.indexOf(a) - 1]));
if (!zipPath) {
  console.error("usage: flash-node <firmware.zip> [--dry-run] [--keep-userdata] [--only a,b] [--wait SECONDS]");
  process.exit(2);
}

const t0 = Date.now();
const stamp = () => `[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`;
const log = (m: string) => console.log(`${stamp()} ${m}`);
const mb = (n: number) => `${(n / 2 ** 20).toFixed(1)} MiB`;

const fw = await Firmware.load(await sourceFromZip(await openAsBlob(zipPath)));
const opts = { dryRun: flag("--dry-run"), keepUserdata: flag("--keep-userdata"), only: value("--only")?.split(",") };
const items = selectItems(fw, opts);
log(`firmware ${fw.buildName} (${fw.platform}/${fw.project}), DA ${fw.daFile.length} bytes, auth ${fw.authFile ? "yes" : "no"}`);
log(`${opts.dryRun ? "DRY RUN — would write" : "will write"} ${items.length} partitions, ${mb(items.reduce((s, i) => s + i.size, 0))}`);

log("waiting for the tablet: power it off and plug it in");
const port = await waitForDownloadPort(Number(value("--wait") ?? 900) * 1000);
log(`found ${port.path} (pid ${port.productId})`);
const delay = Number(value("--delay-ms") ?? 0);
if (delay) {
  log(`sleeping ${delay} ms before connecting (simulating a user picking the port)`);
  await new Promise((r) => setTimeout(r, delay));
}
const t = await NodeSerialTransport.open(port.path);

let lastPrint = 0;
try {
  await flash(t, fw, opts, {
    log,
    stage: (s) => log(`== ${s}`),
    progress: (p) => {
      const now = Date.now();
      if (now - lastPrint < 2000 && p.sent !== p.total) return;
      lastPrint = now;
      log(`   ${p.partition}: ${mb(p.sent)}/${mb(p.total)}  overall ${((100 * p.overallSent) / p.overallTotal).toFixed(1)}%`);
    },
  });
  log("finished");
} catch (err) {
  log(`FAILED: ${err instanceof Error ? err.stack : err}`);
  process.exitCode = 1;
} finally {
  await t.close();
}
