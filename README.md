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

**Demo without a robot:** add `?mock` to the URL (e.g. `index.html?mock`). `?mock&nomask2` pretends the
firmware can't stream odometer/velocity, to test the fallback.

## Features
- **Drive modes** (Beginner / Normal / Sport): speed cap and acceleration ramp.
- **Keyboard** (laptops): W A S D / arrows drive (S reverses on the wheels), Shift = half speed,
  Space/Esc stop, Q/E spin, F flip, B boost, R record, H return home. The "⌨ Keys active" label
  shows whether key presses reach the page; click the page first.
- **Layouts**: Joystick (with **Cruise**: releasing holds speed), **Two-thumb** (throttle + steering),
  **Tank** (one thumb per wheel, raw motors).
- **Tricks**: Spin L/R, Flip, Boost. They're declarative step lists in `tricks.js`. Turn on the debug
  log (••• menu) to show the **tune panel** with sliders for every power and duration.
- **Record & Replay**: records the Roll packets actually sent, plus tricks and colour changes. Replays
  with drift-free scheduling, 500 ms keepalives, loop, speed scaled to the current cap (or ignore it),
  and export / copy / import as JSON.
- **Telemetry** (10 Hz data streaming): speed, distance, position, acceleration, yaw/pitch/roll,
  battery (polled every 30 s), a 30 s speed sparkline and a live **map**.
- **Navigation**: Set home, **Return home**, **Draw a path** on the map and run it, and an
  **invisible fence** that stops Ollie at a set radius and only lets it drive back in.
- **Teach by driving + route library**: tap 🎓 Teach route, drive, then Save route. The app records
  the path Ollie actually travelled (from the odometer), not your joystick moves. Routes are stored
  relative to Ollie's aim and start point, so ▶ runs them from wherever Ollie is now. Drawn paths can be
  saved too (💾). Loop, rename, delete, export, copy and import, like recordings.
- **iPad**: on wide screens the controls and the map sit side by side.
- **iPhone landscape**: joystick (or throttle) on the left, map in the middle, a rail with STOP, Aim and Record on the right; everything else is in the ☰ drawer.

**Safety rules:** STOP, switching apps or locking the screen, and disconnecting all cancel any running
trick, replay or navigation, flush queued motion writes, send Roll 0, and turn stabilization back on.
Only one sequence runs at a time, and the joystick is greyed out while it does.

## Numbers to tune on the real robot
| What | Where | Start value |
|---|---|---|
| Spin power / time | tune panel, `TRICK_DEFAULTS.spin` | 200 / 1000 ms |
| Flip forward power / time | tune panel, `TRICK_DEFAULTS.flip` | 255 / 400 ms |
| Flip reverse power / time | tune panel, `TRICK_DEFAULTS.flip` | 255 / 250 ms |
| Boost time | tune panel, `TRICK_DEFAULTS.boost` | 1500 ms |
| Mode speed / acceleration | `DRIVE_MODES` in `drive.js` | 25/45/100 %, 0.8/2/6 per s |
| Two-thumb turn rate | `TWO_THUMB_TURN_DPS` in `drive.js` | 180 °/s |
| Navigation arrive distance / slow-down zone / min speed | `steerTo()` in `telemetry.js` | 15 cm / 60 cm / 28 |
| Navigation top speed | `goTo()` in `app.js` | min(cap, 60 %) |
| Heading calibration drive | `ensureCalibrated()` in `app.js` | ≤ 30 % for up to 2.5 s |
| Odometer jump filter | `MAX_STEP_CM` in `telemetry.js` | 150 cm |
| Collision sensitivity | `Commands.collisionDetection()` | 0x20 / 0x20 / 0x20 / 0x20 / 0x60 |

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
- `app.js`: drive loop (15 Hz, latest-wins), sequences, aim, tilt, record/replay, navigation, UI
- `tricks.js`, `sequence.js`: trick step lists and the abortable runner
- `replay.js`: recorder and drift-free replay scheduler
- `telemetry.js`, `drive.js`: telemetry state, navigation maths, ramp / two-thumb / tank mappings
- `routes.js`: taught/drawn routes (aim-frame storage, placement, import)
- `draw.js`: sparkline, map and route-thumbnail canvases; `storage.js`: guarded localStorage
