// Drives the real web page in headless Chrome (test rig only).
// Needs the SerialAllowUsbDevicesForUrls policy so the page can use the port without the picker.
// usage: node tools/cdp-drive.mjs <url> <firmware.zip> [--keep-userdata]

import { spawn } from "node:child_process";

const [url, zip] = process.argv.slice(2);
const keep = process.argv.includes("--keep-userdata");
const chrome = spawn("google-chrome", ["--headless=new", "--remote-debugging-port=9222", "--user-data-dir=/tmp/dc1-chrome", "about:blank"], {
  stdio: "ignore",
});
process.on("exit", () => chrome.kill());

let targets;
for (let i = 0; i < 50 && !targets; i++) {
  await new Promise((r) => setTimeout(r, 200));
  targets = await fetch("http://127.0.0.1:9222/json").then((r) => r.json()).catch(() => null);
}
const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let nextId = 1;
const pending = new Map();
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
  if (m.method === "Runtime.consoleAPICalled") console.log("[console]", m.params.args.map((a) => a.value ?? a.description).join(" "));
  if (m.method === "Runtime.exceptionThrown") console.log("[exception]", m.params.exceptionDetails.exception?.description);
});
const send = (method, params = {}) =>
  new Promise((res, rej) => {
    const id = nextId++;
    pending.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result.value;

await send("Runtime.enable");
await send("Page.enable");
await send("Page.navigate", { url });
await new Promise((r) => setTimeout(r, 1500));
const { root } = await send("DOM.getDocument");
const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: "#file" });
await send("DOM.setFileInputFiles", { nodeId, files: [zip] });
if (keep) await evaluate(`document.getElementById("keep-userdata").checked = true`);

const stamp = Date.now();
let lastLog = 0;
for (;;) {
  await new Promise((r) => setTimeout(r, 2000));
  const s = await evaluate(`({
    info: document.getElementById("fw-info").textContent,
    status: document.getElementById("status").textContent,
    statusClass: document.getElementById("status").className,
    detail: document.getElementById("detail").textContent,
    log: document.getElementById("log").textContent,
    busy: document.getElementById("connect").disabled,
  })`);
  const lines = s.log.split("\n").filter(Boolean);
  for (const l of lines.slice(lastLog)) console.log(`[page] ${l}`);
  lastLog = lines.length;
  console.log(`[${((Date.now() - stamp) / 1000).toFixed(0)}s] ${s.info} | ${s.status} | ${s.detail}`);
  if (s.statusClass === "ok" || s.statusClass === "bad") break;
}
process.exit(0);
