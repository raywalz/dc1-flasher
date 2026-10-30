# dc1-flasher

Reinstall Daylight DC-1 stock firmware from the browser, without SP Flash Tool.

The page talks to the tablet over [Web Serial](https://developer.mozilla.org/docs/Web/API/Web_Serial_API) using the same MediaTek preloader and V6 XML download-agent protocol SP Flash Tool uses for "Download Only". It reads images straight out of Daylight's firmware zip, so nothing has to be unzipped. Works in desktop Chrome/Edge.

## Status

- Full flash verified on a DC-1 (MT6789, UFS) with firmware `20260210.1745.1407.jagar.user-image`:
  - Linux, Chrome 156: 161 s, same as SP Flash Tool.
  - macOS, Chrome: works but only ~1.3 MB/s (about an hour); being investigated.
- Windows untested.
- Preloader mode lasts only ~2–3 s and has no USB serial number, so the port must be picked in Chrome's chooser right as the tablet is plugged in. Machines with the `SerialAllowUsbDevicesForUrls` policy flash hands-free.

## Use

```sh
npm install
npm run build:web
npm run serve      # http://localhost:8080
```

Pick the firmware zip, click **Connect**, plug in the powered-off tablet, and select **MT65xx Preloader**.

## Layout

- `src/preloader.ts` – preloader/BROM handshake, identification, DA upload
- `src/da-loader.ts` – download-agent file parsing
- `src/xml-da.ts` – V6 XML DA framing and host-side file serving
- `src/zip.ts`, `src/firmware.ts` – streaming zip reader, scatter/flash XML
- `src/flasher.ts` – the flash sequence
- `src/webserial.ts` – Web Serial transport
- `web/` – the installer page
- `tools/` – Node CLI (`serialport`) and test helpers used during development

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
