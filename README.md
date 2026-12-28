# TuneSync — True Optical 6-Ring Strobe & Chromatic Tuner

A pure static HTML, CSS, and vanilla JavaScript instrument tuner combining a **true optical stroboscopic 6-ring tuner** (early Conn/Peterson standing-wave principle) with a **processed chromatic cents meter** (YIN pitch detection).

No build step, bundler, or backend required.

## Features

- **Top-mounted Start Tuner button:** Front-and-center right below the title on both desktop and mobile.
- **High-gain mic preamp:** Built-in `GainNode` boost defaulting to **12x (+21.6 dB)**, adjustable live from `1x` to `40x (+32 dB)` in Advanced Options for quiet acoustic guitars and phone microphones.
- **True optical 6-ring strobe:** Every raw audio sample is folded directly into 48 phase bins per cycle via an `AudioWorkletNode` (with `ScriptProcessorNode` fallback) and exponential phosphor persistence decay — **zero pitch-detection processing drives the rings**:
  - **In tune:** Stationary high-contrast standing wave.
  - **Sharp:** Drifts **clockwise**.
  - **Flat:** Drifts **counter-clockwise**.
  - **Noise rejection:** Uncorrelated room noise and off-pitch frequencies cancel toward zero visually.
- **Processed chromatic section:** Retains real-time YIN pitch detection with parabolic interpolation, median smoothing, cents meter needle, and string lock chips.
- **Tuning modes:** Standard Guitar (`EADGBE`), Drop D (`DADGBE`), and full 12-note Chromatic.
- **Mobile & Android microphone support:** Secure-context (HTTPS) check, Permissions API status tracking, synchronous `AudioContext` unlock on tap, raw audio constraints (echo cancellation, noise suppression, and auto-gain control disabled with automatic fallback), recovery guidance, and Screen Wake Lock while listening.
- **Theme & sharing:** Dark/Light theme matching ClockSync Metronome (`nome`) and a self-linking SVG QR code in the footer (via vendored `qrcode.min.js`).

## Concentric Ring Layout (Standard Guitar)

Cycle counts are proportioned so `f / cycles ≈ 27.5 Hz` on every string, giving virtually uniform visual rotation speed for a given cents error:

| Ring | String | Pitch | Frequency (A4 = 440 Hz) | Cycles Around Ring |
| --- | --- | --- | --- | --- |
| 1 (Outer) | 1st | **e4** | 329.63 Hz | 12 |
| 2 | 2nd | **B3** | 246.94 Hz | 9 |
| 3 | 3rd | **G3** | 196.00 Hz | 7 |
| 4 | 4th | **D3** | 146.83 Hz | 5 |
| 5 | 5th | **A2** | 110.00 Hz | 4 |
| 6 (Inner) | 6th | **E2** | 82.41 Hz | 3 |

*(In Drop D mode, ring 6 targets `D2` at 73.42 Hz.)*
