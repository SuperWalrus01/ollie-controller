# Ollie Controller — web version (for Bluefy)

A single-page web app that drives a Sphero Ollie over Web Bluetooth. No build step, no server code, no dependencies.

| Where | Works? |
|---|---|
| **Bluefy** on iPhone (free, App Store) | ✅ |
| Chrome / Edge on Mac, Windows, Android | ✅ |
| Safari, or a home-screen web app on iPhone | ❌ (Apple has no Web Bluetooth) |

## Getting it onto your iPhone
Web Bluetooth only runs on **https** pages, so the files must be hosted. GitHub Pages is free:

1. Put the contents of this `web/` folder in a GitHub repository.
2. Repo → Settings → Pages → deploy from the branch/folder that holds `index.html`.
3. On the iPhone, install **Bluefy** and open your `https://<user>.github.io/<repo>/` link in it. Bookmark it in Bluefy.

(Netlify Drop or Cloudflare Pages work too: drag the `web/` folder in.)

## Using it
- Force-quit **Sphero Edu** first. Ollie takes one connection at a time.
- Wake Ollie (charger or a shake) → **Connect to Ollie** → pick `2B-xxxx` in the popup. It turns your chosen colour when ready.
- **Aim** first: drag until the blue tail light faces you, tap **Done**.
- Max speed starts at 35%. Releasing the joystick, tapping **STOP**, switching apps or locking the phone all stop the robot.
- ••• menu: tilt-to-drive (hold-to-drive dead-man switch), scripted moves, battery, debug console, sleep.
- If Ollie disconnects a few seconds after connecting, open the debug console: each handshake step is logged.

**Demo without a robot:** add `?mock` to the URL (e.g. `index.html?mock`).

## Run locally
```bash
python3 -m http.server 8080
```
Then open http://localhost:8080 in Chrome (localhost counts as secure, so Bluetooth works there on a Mac).

## Tests
```bash
npm test
```

## Files
- `protocol.js`: packet building, checksum, response parser, joystick math (pure, unit-tested)
- `ble.js`: Web Bluetooth link (handshake, serialised write queue, auto-reconnect) and `MockRobot`
- `app.js`: drive loop (15 Hz, latest-wins), aim, tilt, scripts, safety stops, UI
