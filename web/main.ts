// Browser UI: pick the firmware zip, pick the preloader port, flash.

import { Firmware, sourceFromZip } from "../src/firmware";
import { flash, selectItems } from "../src/flasher";
import { MTK_DOWNLOAD_PIDS, MTK_VENDOR_ID, WebSerialTransport } from "../src/webserial";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const fileInput = $<HTMLInputElement>("file");
const fwInfo = $("fw-info");
const keepUserdata = $<HTMLInputElement>("keep-userdata");
const connectBtn = $<HTMLButtonElement>("connect");
const progressBox = $("progress-box");
const statusEl = $("status");
const bar = $<HTMLProgressElement>("bar");
const detail = $("detail");
const logEl = $("log");

let firmware: Firmware | null = null;
let busy = false;

const mb = (n: number) => `${(n / 2 ** 20).toFixed(n < 2 ** 30 ? 1 : 0)} MB`;

function log(msg: string): void {
  logEl.textContent += `${new Date().toLocaleTimeString()}  ${msg}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

function setStatus(text: string, cls = ""): void {
  progressBox.hidden = false;
  statusEl.textContent = text;
  statusEl.className = cls;
}

function enableSteps(): void {
  for (const id of ["step-options", "step-flash"]) $(id).classList.toggle("disabled", !firmware);
  connectBtn.disabled = !firmware || busy;
  fileInput.disabled = keepUserdata.disabled = busy;
}

if (!("serial" in navigator)) {
  $("unsupported").hidden = false;
  $("step-file").classList.add("disabled");
}

fileInput.addEventListener("change", async () => {
  firmware = null;
  enableSteps();
  const file = fileInput.files?.[0];
  if (!file) return;
  fwInfo.className = "muted";
  fwInfo.textContent = "Reading…";
  try {
    firmware = await Firmware.load(await sourceFromZip(file));
    const total = firmware.items.reduce((s, i) => s + i.size, 0);
    fwInfo.textContent = `${firmware.buildName} — ${firmware.items.length} partitions, ${mb(total)}`;
    log(`loaded ${file.name}: ${firmware.buildName} (${firmware.platform}/${firmware.project})`);
  } catch (err) {
    fwInfo.className = "bad";
    fwInfo.textContent = `This doesn't look like DC-1 firmware: ${err instanceof Error ? err.message : err}`;
  }
  enableSteps();
});

/** Explain the failures people will actually hit. */
function explain(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/Failed to open serial port/i.test(msg)) {
    return "The tablet left download mode before the installer could connect. Unplug it, click Connect, plug it in and select it a little faster.";
  }
  if (/handshake|timed out/i.test(msg)) {
    return "The tablet didn't respond. Unplug it, make sure it's off, and try again.";
  }
  if (/port closed|device has been lost|disconnected/i.test(msg)) {
    return "The tablet disconnected in the middle. Check the cable, unplug it, and try again.";
  }
  return msg;
}

connectBtn.addEventListener("click", async () => {
  if (!firmware) return;
  let port: SerialPort;
  try {
    port = await navigator.serial.requestPort({
      filters: Object.keys(MTK_DOWNLOAD_PIDS).map((pid) => ({ usbVendorId: MTK_VENDOR_ID, usbProductId: Number(pid) })),
    });
  } catch {
    return; // list closed without choosing
  }
  await install(port);
});

const isDownloadPort = (port: SerialPort) => {
  const { usbVendorId, usbProductId } = port.getInfo();
  return usbVendorId === MTK_VENDOR_ID && usbProductId !== undefined && usbProductId in MTK_DOWNLOAD_PIDS;
};

// The preloader has no USB serial number, so Chrome forgets the permission whenever it disconnects and the
// picker is the normal path. Ports pre-approved by policy (SerialAllowUsbDevicesForUrls) do show up here,
// which allows hands-free flashing on managed machines.
navigator.serial?.addEventListener("connect", (e) => {
  const port = e.target as SerialPort;
  const { usbVendorId, usbProductId } = port.getInfo();
  log(`serial port connected: ${usbVendorId?.toString(16)}:${usbProductId?.toString(16)}`);
  if (firmware && !busy && isDownloadPort(port)) {
    log("download-mode port appeared (pre-approved), connecting");
    void install(port);
  }
});
// Chrome only starts watching for serial devices once the page uses the API.
void navigator.serial?.getPorts();

async function install(port: SerialPort): Promise<void> {
  if (!firmware || busy) return;
  busy = true;
  enableSteps();
  bar.value = 0;
  detail.textContent = "";
  setStatus("Connecting…");
  const wakeLock = await navigator.wakeLock?.request("screen").catch(() => null);
  const warnOnLeave = (e: BeforeUnloadEvent) => e.preventDefault();
  window.addEventListener("beforeunload", warnOnLeave);

  const opts = { keepUserdata: keepUserdata.checked };
  const items = selectItems(firmware, opts);
  log(`writing ${items.length} partitions${opts.keepUserdata ? " (keeping userdata)" : ""}`);
  const started = Date.now();
  let transport: WebSerialTransport | null = null;
  try {
    transport = await WebSerialTransport.open(port);
    await flash(transport, firmware, opts, {
      log,
      stage: (s) => {
        log(`== ${s}`);
        if (s === "Loading download agent") setStatus("Connected. Preparing the tablet…");
        if (s === "Flashing") setStatus("Installing — don't unplug the tablet");
        if (s === "Rebooting") setStatus("Restarting the tablet…");
      },
      progress: (p) => {
        bar.value = p.overallSent / p.overallTotal;
        const secs = (Date.now() - started) / 1000;
        detail.textContent = `${p.partition}: ${mb(p.sent)} of ${mb(p.total)} · ${Math.floor(bar.value * 100)}% overall · ${Math.round(secs)} s`;
      },
    });
    bar.value = 1;
    setStatus("Done. The tablet is restarting — you can unplug it.", "ok");
    detail.textContent = `Finished in ${Math.round((Date.now() - started) / 1000)} s. The first start after an erase takes a few minutes.`;
  } catch (err) {
    log(`FAILED: ${err instanceof Error ? (err.stack ?? err.message) : err}`);
    setStatus(explain(err), "bad");
  } finally {
    await transport?.close();
    window.removeEventListener("beforeunload", warnOnLeave);
    await wakeLock?.release().catch(() => {});
    busy = false;
    enableSteps();
  }
}

enableSteps();
