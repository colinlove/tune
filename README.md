# TuneSync — Chromatic & 6-Ring Strobe Tuner

A pure static HTML, CSS, and vanilla JavaScript instrument tuner combining a regular chromatic cents meter with a 6-ring concentric stroboscopic tuner powered by real-time YIN pitch detection in the Web Audio API.

No build step, bundler, or backend required.

## Features

- **Dual display modes:** View **Both**, **Strobe** only, or **Chromatic** only.
- **6 concentric strobe rings:** Ordered from outer ring (**high e4**) to inner ring (**low E2**, or **D2** in Drop D).
- **Standard strobe direction:**
  - **Clockwise:** Sharp (too high)
  - **Counter-clockwise:** Flat (too low)
  - **Stationary:** In tune
  - Direction can be reversed in Advanced Options if preferred.
- **Anti-aliased strobe motion:** Velocity is soft-capped below the 60 fps Nyquist limit so spinning rings never falsely appear to reverse direction.
- **Tuning modes:** Standard Guitar (`EADGBE`), Drop D (`DADGBE`), and full 12-note Chromatic (multi-resolution harmonic strobe).
- **Tap to lock:** Tap any string chip or directly on a concentric ring to lock onto a single string.
- **Mobile & Android microphone support:** Explicit HTTPS secure-context check, Permissions API status tracking, synchronous `AudioContext` unlock on tap, raw audio constraints (echo cancellation, noise suppression, and auto-gain control disabled with automatic fallback), clear error recovery guidance, and Screen Wake Lock while listening.
- **Advanced options:** `A4` concert pitch calibration (`415–466 Hz`), strobe direction and sensitivity, in-tune tolerance (`±5¢`, `±3¢`, `±1.5¢`), input noise gate, raw mic toggle, and reference tone generator.
- **Theme & sharing:** Dark/Light theme matching ClockSync Metronome (`nome`) and a self-linking SVG QR code in the footer (via vendored `qrcode.min.js`).

## Concentric Ring Layout (Standard Guitar)

| Ring | String | Pitch | Frequency (A4 = 440 Hz) |
| --- | --- | --- | --- |
| 1 (Outer) | 1st | **e4** | 329.63 Hz |
| 2 | 2nd | **B3** | 246.94 Hz |
| 3 | 3rd | **G3** | 196.00 Hz |
| 4 | 4th | **D3** | 146.83 Hz |
| 5 | 5th | **A2** | 110.00 Hz |
| 6 (Inner) | 6th | **E2** | 82.41 Hz |

## Files

| File | Responsibility |
| --- | --- |
| `index.html` | Semantic markup, strobe canvas, chromatic meter, controls, QR share card, info modal |
| `style.css` | Light/Dark theme CSS variables, responsive mobile layout, strobe and meter styling |
| `app.js` | YIN pitch detection, 6-ring strobe physics/renderer, mic permission handling, wake lock, QR code init |
| `qrcode.min.js` | Vendored `qrcode-generator@1.4.4` (MIT) for offline-capable self-linking QR codes |
