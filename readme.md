# Power Mining Web Flasher

Flash firmware onto your miner and set it up, straight from the browser. No drivers, no
installer.

**Live at <https://flasher.powermining.io>.**

## 1. Flash firmware

Connect your miner over USB, pick the device and firmware version, and click flash.

Tick **Keep configuration** to preserve the miner's existing Wi-Fi and pool settings: the NVS
partition is read from the firmware image's own partition table and skipped, so nothing is
assumed about where it sits.

Needs Web Serial: Chrome, Edge, Brave or Firefox 151+ on Windows, macOS, Linux or ChromeOS.
Firefox's snap build (Ubuntu's default) cannot reach serial ports yet (Mozilla bug 2038075); the
page says so to Firefox on Linux. Android works in Chrome over WebUSB. Safari and iOS cannot flash.

## 2. Configure over Bluetooth

Set the miner's Wi-Fi network and mining pool over BLE, without joining its setup hotspot.

**The miner has to be in setup mode** — right after flashing, or any time before it has joined
Wi-Fi. The firmware tears the Bluetooth service down as soon as it connects to a network, so a
miner already online will not appear in the device chooser. It also advertises slowly, so give it
a few seconds.

Needs Web Bluetooth: Chrome or Edge on Windows, macOS, ChromeOS or Android. On Linux it is behind
`chrome://flags/#enable-experimental-web-platform-features`.

## 3. Make screen widgets

Bitcube only. The card links to Widget Studio (<https://studio.powermining.io>), where owners
design widgets for the Bitcube's screen and export a `.bcw` file to upload on the Bitcube's
dashboard under Settings, Widgets. The card is always shown: the flasher cannot tell which
miner the user has.

## Development

```bash
npm ci
npm run dev          # http://localhost:3000
npm run build        # static export into ./out
npm start            # serve the built ./out locally
```

The production site is the static export in `out/`, served by Cloudflare Workers static assets
(`wrangler.jsonc`) — there is no Node server in production. Every push to `main` deploys it
(`.forgejo/workflows/deploy.yml`, with the repository secret `CLOUDFLARE_API_TOKEN`);
`npm run deploy` does the same by hand after `npx wrangler login`.

### Firmware

The site carries no firmware. It reads `https://firmware.powermining.io/manifest.json` at runtime
(`src/lib/firmware-catalog.ts`) and downloads the images from the same host: the R2 bucket
`pm-firmware` behind Cloudflare's CDN. pm-miner's release workflow fills both. A `v*` tag builds
every board whose YAML sets `board.release: true`, uploads `<tag>/<board>.bin` and lists it first
in the manifest (pm-miner `BUILD.md` section 8), so a release appears here without a redeploy.
The browser checks each download against the manifest's SHA-256 before flashing.

Device names come from `DEVICE_NAMES` in `src/lib/firmware-catalog.ts`; a released board missing
there is shown by its id. `npm run dev` loads the live manifest (the bucket's CORS policy allows
`localhost:3000` and `localhost:8787`). `node scripts/check-firmware-catalog.js` checks the
manifest parsing.

### Run locally with Docker

Two targets. The default builds the production site — the same static export Cloudflare
serves, behind nginx, with no Node runtime in the image:

```bash
docker build . -t pm-web-flasher
docker run --rm -d -p 8080:80 pm-web-flasher     # http://localhost:8080
```

The `dev` target is a Next dev server with hot reload, for working on the app without a local
Node install:

```bash
docker build . --target dev -t pm-web-flasher-dev
docker run --rm -d -p 3000:3000 pm-web-flasher-dev   # http://localhost:3000
```

The production image is ~26 MB against the dev image's ~830 MB, because it carries only the
built files rather than `node_modules` and a toolchain.
