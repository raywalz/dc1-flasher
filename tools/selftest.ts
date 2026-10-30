// Offline checks: node dist/selftest.mjs <firmware.zip> <extracted-dir>
// Streams every flash image out of the zip and compares SHA-256 with the extracted copy.

import { createHash } from "node:crypto";
import { createReadStream, openAsBlob } from "node:fs";
import { daStagesFor } from "../src/da-loader";
import { Firmware, sourceFromZip } from "../src/firmware";
import { xorChecksum } from "../src/preloader";

const [zipPath, dir] = process.argv.slice(2);
const fw = await Firmware.load(await sourceFromZip(await openAsBlob(zipPath)));
console.log(`build ${fw.buildName} ${fw.platform}/${fw.project}, ${fw.items.length} items`);
console.log(fw.items.map((i) => `${i.partition}=${i.fileName}`).join(" "));

const da = daStagesFor(fw.daFile, 0x1208);
console.log(
  `DA ${da.version}: stage1 @0x${da.stage1.address.toString(16)} len 0x${da.stage1.data.length.toString(16)} ` +
    `sig 0x${da.stage1.sigLen.toString(16)} xor 0x${xorChecksum(da.stage1.data).toString(16)}; ` +
    `stage2 @0x${da.stage2.address.toString(16)} len 0x${da.stage2.data.length.toString(16)}`,
);

const fileHash = (p: string) =>
  new Promise<string>((res, rej) => {
    const h = createHash("sha256");
    createReadStream(p).on("data", (d) => h.update(d)).on("end", () => res(h.digest("hex"))).on("error", rej);
  });

const resolve = fw.resolver();
let bad = 0;
const seen = new Set<string>();
for (const item of fw.items) {
  if (seen.has(item.fileName)) continue;
  seen.add(item.fileName);
  const t = Date.now();
  const r = await resolve(item.hostPath)!.open();
  const h = createHash("sha256");
  let n = 0;
  for (;;) {
    const c = await r.read(0x200000);
    if (!c.length) break;
    h.update(c);
    n += c.length;
  }
  await r.close();
  const zipHash = h.digest("hex");
  const diskHash = await fileHash(`${dir}/${item.fileName}`);
  const ok = zipHash === diskHash && n === item.size;
  if (!ok) bad++;
  console.log(`${ok ? "ok " : "BAD"} ${item.fileName.padEnd(20)} ${String(n).padStart(11)} B  ${((Date.now() - t) / 1000).toFixed(1)}s`);
}
console.log(resolve("/dc1/misc.sig") ? "BAD: .sig resolves" : "ok  .sig / -verified names resolve to NOT-EXISTS");
console.log(bad ? `${bad} MISMATCHES` : "ALL GOOD");
process.exit(bad ? 1 : 0);
