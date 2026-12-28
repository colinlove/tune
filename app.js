/* ==========================================================================
   TuneSync — Chromatic & 6-Ring Concentric Stroboscopic Tuner
   Pure client-side Web Audio API (YIN pitch detection) + Canvas 2D Strobe
   ========================================================================== */

(function () {
  'use strict';

  // --- Constants ---
  const NOTE_NAMES = ['C', 'C', 'D', 'D', 'E', 'F', 'F', 'G', 'G', 'A', 'A', 'B'];
  const NOTE_ACCIDENTALS = ['', '#', '', '#', '', '', '#', '', '#', '', '#', ''];
  const NOTE_FULL = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  // Outer-to-inner ring definitions (Ring 0 = outermost = high e4)
  const TUNING_PRESETS = {
    guitar: [
      { ring: 0, label: 'e', midi: 64, name: 'e4' },
      { ring: 1, label: 'B', midi: 59, name: 'B3' },
      { ring: 2, label: 'G', midi: 55, name: 'G3' },
      { ring: 3, label: 'D', midi: 50, name: 'D3' },
      { ring: 4, label: 'A', midi: 45, name: 'A2' },
      { ring: 5, label: 'E', midi: 40, name: 'E2' }
    ],
    dropd: [
      { ring: 0, label: 'e', midi: 64, name: 'e4' },
      { ring: 1, label: 'B', midi: 59, name: 'B3' },
      { ring: 2, label: 'G', midi: 55, name: 'G3' },
      { ring: 3, label: 'D', midi: 50, name: 'D3' },
      { ring: 4, label: 'A', midi: 45, name: 'A2' },
      { ring: 5, label: 'D', midi: 38, name: 'D2' }
    ]
  };

  // Segment counts from outer ring (index 0, high e) to inner ring (index 5, low E)
  const RING_SEGMENTS = [36, 30, 24, 20, 16, 12];
  // Relative harmonic speed multipliers used in Chromatic mode
  const CHROMATIC_RING_RATIOS = [1.0, 0.85, 0.72, 0.6, 0.5, 0.42];

  const SENSITIVITY_GAIN = {
    fine: 1.75,
    normal: 1.0,
    calm: 0.6
  };

  // --- Application State ---
  const state = {
    theme: 'dark',
    displayMode: 'both', // 'both' | 'strobe' | 'chromatic'
    tuningMode: 'guitar', // 'guitar' | 'dropd' | 'chromatic'
    a4Freq: 440,
    strobeDirection: 'cw', // 'cw' (sharp = clockwise) | 'ccw'
    strobeSensitivity: 'normal',
    toleranceCents: 3,
    gateDb: -46,
    rawMic: true,

    // Runtime audio/UI state
    isListening: false,
    isRequestingMic: false,
    lockedRing: null, // 0..5 (0 = outer high e), or null for auto
    activeRing: -1,
    activeMidi: null,
    activeNoteText: '--',
    activeNoteAcc: '',
    activeOctave: '',
    targetFreq: null,
    detectedFreq: null,
    rawCents: 0,
    smoothCents: 0,
    confidence: 0,
    inputDb: -100,
    hasSignal: false,
    signalHoldTimer: 0,
    lastFrameTime: 0,

    // Per-ring strobe angles (radians) & velocity (rad/s) for smooth flywheel coasting
    ringAngles: [0, 0, 0, 0, 0, 0],
    ringVelocities: [0, 0, 0, 0, 0, 0],
    tunedStrings: new Set(),
    inTuneHoldStart: 0,
    inTuneHoldRing: -1,

    // Median smoothing buffer for frequency stability
    freqHistory: [],
    lastStableMidi: null,

    // Reference tone
    tonePlaying: false
  };

  // --- DOM References ---
  const el = {
    body: document.body,
    intuneOverlay: document.getElementById('intune-overlay'),
    themeToggleBtn: document.getElementById('theme-toggle-btn'),
    themeSunIcon: document.getElementById('theme-sun-icon'),
    themeMoonIcon: document.getElementById('theme-moon-icon'),
    infoModalBtn: document.getElementById('info-modal-btn'),
    infoModal: document.getElementById('info-modal'),
    closeModalBtn: document.getElementById('close-modal-btn'),
    modalOkBtn: document.getElementById('modal-ok-btn'),

    // Status banner & alert
    micStatusIndicator: document.getElementById('mic-status-indicator'),
    micStatusText: document.getElementById('mic-status-text'),
    freqDisplay: document.getElementById('freq-display'),
    micAlert: document.getElementById('mic-alert'),
    micAlertTitle: document.getElementById('mic-alert-title'),
    micAlertText: document.getElementById('mic-alert-text'),

    // Visualizer tabs & panels
    vizTabs: document.querySelectorAll('.viz-tab'),
    strobePanel: document.getElementById('strobe-panel'),
    chromaticPanel: document.getElementById('chromatic-panel'),
    strobeCanvas: document.getElementById('strobe-canvas'),
    strobeIdleOverlay: document.getElementById('strobe-idle-overlay'),
    dirFlatLabel: document.getElementById('dir-flat-label'),
    dirLockLabel: document.querySelector('.dir-lock'),
    dirSharpLabel: document.getElementById('dir-sharp-label'),

    // Chromatic meter
    meterTicks: document.getElementById('meter-ticks'),
    meterZoneIntune: document.getElementById('meter-zone-intune'),
    meterNeedle: document.getElementById('meter-needle'),
    flatArrow: document.getElementById('flat-arrow'),
    sharpArrow: document.getElementById('sharp-arrow'),
    tuneStatePill: document.getElementById('tune-state-pill'),

    // Hero readout
    noteValueWrapper: document.getElementById('note-value-wrapper'),
    noteLetter: document.getElementById('note-letter'),
    noteAccidental: document.getElementById('note-accidental'),
    noteOctave: document.getElementById('note-octave'),
    centsReadout: document.getElementById('cents-readout'),
    targetReadout: document.getElementById('target-readout'),
    levelFill: document.getElementById('level-fill'),
    levelDb: document.getElementById('level-db'),

    // String selector
    stringSelector: document.getElementById('string-selector'),
    stringsGrid: document.getElementById('strings-grid'),
    unlockStringBtn: document.getElementById('unlock-string-btn'),

    // Tuning mode buttons
    tuningButtons: document.querySelectorAll('.seg-btn'),
    modeSubtext: document.getElementById('mode-subtext'),

    // Primary button
    micBtn: document.getElementById('mic-btn'),
    micOnIcon: document.getElementById('mic-on-icon'),
    micStopIcon: document.getElementById('mic-stop-icon'),
    micBtnText: document.getElementById('mic-btn-text'),
    micBtnHint: document.getElementById('mic-btn-hint'),

    // Drawer & settings
    drawerToggleBtn: document.getElementById('drawer-toggle-btn'),
    drawerContent: document.getElementById('drawer-content'),
    a4Val: document.getElementById('a4-val'),
    a4Minus1: document.getElementById('a4-minus-1'),
    a4Reset: document.getElementById('a4-reset'),
    a4Plus1: document.getElementById('a4-plus-1'),
    strobeDirSelect: document.getElementById('strobe-dir-select'),
    strobeSensSelect: document.getElementById('strobe-sens-select'),
    toleranceSelect: document.getElementById('tolerance-select'),
    gateSlider: document.getElementById('gate-slider'),
    gateValText: document.getElementById('gate-val-text'),
    rawMicToggle: document.getElementById('raw-mic-toggle'),
    refToneBtn: document.getElementById('ref-tone-btn'),
    refToneDesc: document.getElementById('ref-tone-desc'),

    // Diagnostics
    diagA4: document.getElementById('diag-a4'),
    diagConf: document.getElementById('diag-conf'),
    diagSr: document.getElementById('diag-sr'),

    // QR share
    qrCodeContainer: document.getElementById('qr-code-container'),
    qrLink: document.getElementById('qr-link'),
    qrUrlLabel: document.getElementById('qr-url-label')
  };

  // --- Canvas Geometry ---
  const strobeCtx = el.strobeCanvas.getContext('2d');
  let canvasSize = 340;
  let ringGeom = []; // Cached [{ outerR, innerR, midR }] for rendering & tap hit-testing

  // --- Web Audio Globals ---
  let audioCtx = null;
  let micStream = null;
  let micSource = null;
  let analyser = null;
  let timeBuffer = null;
  let yinBuffer = null;
  let wakeLock = null;

  // Reference tone nodes
  let toneOsc = null;
  let toneSubOsc = null;
  let toneGain = null;

  // --- Utility Math ---
  function midiToFreq(midi) {
    return state.a4Freq * Math.pow(2, (midi - 69) / 12);
  }

  function freqToMidiFloat(freq) {
    return 69 + 12 * Math.log2(freq / state.a4Freq);
  }

  function centsBetween(freq, targetFreq) {
    return 1200 * Math.log2(freq / targetFreq);
  }

  function formatMidiParts(midi) {
    const pitchClass = ((midi % 12) + 12) % 12;
    const octave = Math.floor(midi / 12) - 1;
    // Lowercase 'e' for guitar high e4 (clarity with E2)
    const letter = (midi === 64 && state.tuningMode !== 'chromatic') ? 'e' : NOTE_NAMES[pitchClass];
    return {
      letter,
      accidental: NOTE_ACCIDENTALS[pitchClass],
      octave: String(octave),
      full: `${NOTE_FULL[pitchClass]}${octave}`
    };
  }

  function median(arr) {
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  }

  function getPreset() {
    return TUNING_PRESETS[state.tuningMode] || null;
  }

  // --- Status & Alert Helpers ---
  function setMicStatus(label, levelClass) {
    el.micStatusText.textContent = label;
    el.micStatusIndicator.classList.remove('listening', 'warning', 'error');
    if (levelClass) el.micStatusIndicator.classList.add(levelClass);
  }

  function showAlert(title, message, isWarn) {
    el.micAlertTitle.textContent = title;
    el.micAlertText.textContent = message;
    el.micAlert.classList.toggle('warn', Boolean(isWarn));
    el.micAlert.classList.remove('hidden');
  }

  function hideAlert() {
    el.micAlert.classList.add('hidden');
  }

  // --- Screen Wake Lock (prevents mobile screen sleeping while tuning) ---
  async function requestWakeLock() {
    if (!('wakeLock' in navigator) || !state.isListening) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
      });
    } catch (_) {
      // Non-fatal; unsupported or battery-saver active
    }
  }

  function releaseWakeLock() {
    if (wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  }

  // --- Permissions API Pre-check ---
  async function checkMicPermissionState() {
    if (!window.isSecureContext) {
      setMicStatus('HTTPS REQUIRED', 'warning');
      showAlert(
        'Secure Connection Needed (HTTPS)',
        'Mobile browsers including Android Chrome only allow microphone access over https:// (such as GitHub Pages) or localhost. Reload this page using HTTPS to enable tuning.',
        true
      );
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setMicStatus('MIC UNSUPPORTED', 'error');
      showAlert(
        'Microphone API Unavailable',
        'This browser does not support live microphone access (getUserMedia). Try updating Android Chrome, Firefox, or Safari.',
        false
      );
      return;
    }

    if (navigator.permissions && typeof navigator.permissions.query === 'function') {
      try {
        const perm = await navigator.permissions.query({ name: 'microphone' });
        const applyPerm = () => {
          if (state.isListening) return;
          if (perm.state === 'granted') {
            setMicStatus('MIC ALLOWED', '');
            hideAlert();
          } else if (perm.state === 'denied') {
            setMicStatus('MIC BLOCKED', 'error');
            showAlert(
              'Microphone Permission Blocked',
              'Tap the lock/tune icon next to the address bar → Permissions → Microphone → Allow. On Android, also verify Settings → Apps → Browser → Permissions → Microphone.',
              false
            );
          } else {
            setMicStatus('MIC READY', '');
          }
        };
        applyPerm();
        perm.onchange = applyPerm;
      } catch (_) {
        // Safari and some Android WebViews throw on querying 'microphone'
      }
    }
  }

  // --- Audio Context Helper ---
  function ensureAudioContext() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Web Audio API is not supported in this browser.');
    }
    if (!audioCtx) {
      try {
        audioCtx = new AudioCtx({ latencyHint: 'interactive' });
      } catch (_) {
        audioCtx = new AudioCtx();
      }
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  // --- Start / Stop Microphone ---
  async function startMicrophone() {
    if (state.isListening || state.isRequestingMic) return;
    hideAlert();

    if (!window.isSecureContext) {
      setMicStatus('HTTPS REQUIRED', 'warning');
      showAlert(
        'Secure Connection Needed (HTTPS)',
        'Android Chrome and iOS Safari block microphone access on insecure HTTP pages. Open this app via https:// (GitHub Pages) or localhost.',
        true
      );
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setMicStatus('MIC UNSUPPORTED', 'error');
      showAlert(
        'Microphone Not Available',
        'Your browser does not expose navigator.mediaDevices.getUserMedia. Please try a modern version of Chrome, Edge, Firefox, or Safari.',
        false
      );
      return;
    }

    state.isRequestingMic = true;
    setMicStatus('REQUESTING MIC...', 'warning');
    el.micBtnText.textContent = 'WAITING FOR MIC...';

    // Stop reference tone so it doesn't feed back into the mic
    if (state.tonePlaying) stopReferenceTone();

    try {
      // Create & resume AudioContext synchronously inside the user gesture
      const ctx = ensureAudioContext();
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      // Request raw unprocessed mic audio for accurate guitar pitch detection
      const rawConstraints = {
        audio: state.rawMic
          ? {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false
            }
          : true,
        video: false
      };

      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia(rawConstraints);
      } catch (err) {
        // Some Android devices reject boolean constraints as OverconstrainedError
        if (err && (err.name === 'OverconstrainedError' || err.name === 'NotSupportedError')) {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } else {
          throw err;
        }
      }

      micStream = stream;
      // Handle unexpected track end (e.g., Bluetooth disconnect or incoming call on Android)
      const audioTrack = stream.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.addEventListener('ended', () => {
          if (state.isListening) {
            stopMicrophone();
            showAlert(
              'Microphone Disconnected',
              'The audio input stopped unexpectedly (for example, a call or headset disconnect). Tap Start Tuner to reconnect.',
              true
            );
          }
        });
      }

      // Ensure AudioContext resumed after permission prompt dialog closes
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      micSource = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0;
      micSource.connect(analyser);

      timeBuffer = new Float32Array(analyser.fftSize);
      yinBuffer = new Float32Array(Math.floor(analyser.fftSize / 2));

      state.isListening = true;
      state.isRequestingMic = false;
      state.freqHistory = [];
      state.signalHoldTimer = 0;

      el.diagSr.textContent = `${(ctx.sampleRate / 1000).toFixed(1)} kHz`;
      el.micBtn.classList.add('playing');
      el.micOnIcon.classList.add('hidden');
      el.micStopIcon.classList.remove('hidden');
      el.micBtnText.textContent = 'STOP TUNER';
      el.micBtnHint.textContent = 'Listening live · tap to release microphone';
      el.strobeIdleOverlay.classList.add('hidden-soft');
      setMicStatus('LISTENING', 'listening');

      requestWakeLock();
    } catch (err) {
      state.isRequestingMic = false;
      cleanupAudioNodes();
      handleMicError(err);
    }
  }

  function handleMicError(err) {
    const name = err && err.name ? err.name : 'Error';
    el.micBtn.classList.remove('playing');
    el.micOnIcon.classList.remove('hidden');
    el.micStopIcon.classList.add('hidden');
    el.micBtnText.textContent = 'START TUNER';
    el.micBtnHint.textContent = 'Requests microphone permission · [Space] on desktop';

    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      setMicStatus('MIC DENIED', 'error');
      showAlert(
        'Microphone Permission Denied',
        'Please allow microphone access when prompted. On Android Chrome: tap the lock/tune icon in the address bar → Permissions → Microphone → Allow. Also check Android Settings → Apps → Chrome → Permissions → Microphone.',
        false
      );
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      setMicStatus('NO MIC FOUND', 'error');
      showAlert(
        'No Microphone Detected',
        'Connect a microphone or headset and try again.',
        false
      );
    } else if (name === 'NotReadableError' || name === 'TrackStartError') {
      setMicStatus('MIC BUSY', 'error');
      showAlert(
        'Microphone In Use',
        'Another app (such as a phone call or voice recorder) may be using the microphone. Close it and tap Start Tuner again.',
        false
      );
    } else if (name === 'SecurityError') {
      setMicStatus('HTTPS REQUIRED', 'warning');
      showAlert(
        'Blocked by Security Policy',
        'Microphone access requires HTTPS (or localhost) and cannot be blocked by browser privacy policies.',
        true
      );
    } else {
      setMicStatus('MIC ERROR', 'error');
      showAlert(
        'Could Not Start Microphone',
        `${name}: ${err && err.message ? err.message : 'Unknown audio error.'}`,
        false
      );
    }
  }

  function cleanupAudioNodes() {
    if (micSource) {
      try { micSource.disconnect(); } catch (_) {}
      micSource = null;
    }
    if (analyser) {
      try { analyser.disconnect(); } catch (_) {}
      analyser = null;
    }
    if (micStream) {
      micStream.getTracks().forEach((track) => {
        try { track.stop(); } catch (_) {}
      });
      micStream = null;
    }
  }

  function stopMicrophone() {
    cleanupAudioNodes();
    releaseWakeLock();

    state.isListening = false;
    state.isRequestingMic = false;
    state.hasSignal = false;
    state.confidence = 0;
    state.detectedFreq = null;
    state.inputDb = -100;
    state.freqHistory = [];
    state.inTuneHoldStart = 0;
    state.inTuneHoldRing = -1;

    el.micBtn.classList.remove('playing');
    el.micOnIcon.classList.remove('hidden');
    el.micStopIcon.classList.add('hidden');
    el.micBtnText.textContent = 'START TUNER';
    el.micBtnHint.textContent = 'Requests microphone permission · [Space] on desktop';
    updateIdleOverlay();
    el.intuneOverlay.classList.remove('active');
    el.levelFill.style.width = '0%';
    el.levelDb.textContent = '-- dB';
    el.freqDisplay.textContent = '---.-- Hz';
    el.diagConf.textContent = '--%';

    resetReadoutDisplay();
    setMicStatus('MIC READY', '');
  }

  // --- Reference Tone Generator ---
  function getReferenceToneFreq() {
    const preset = getPreset();
    if (preset) {
      if (state.lockedRing !== null && preset[state.lockedRing]) {
        return { freq: midiToFreq(preset[state.lockedRing].midi), label: preset[state.lockedRing].name };
      }
      if (state.activeRing >= 0 && preset[state.activeRing]) {
        return { freq: midiToFreq(preset[state.activeRing].midi), label: preset[state.activeRing].name };
      }
      // Default to outer high e4
      return { freq: midiToFreq(preset[0].midi), label: preset[0].name };
    }
    const midi = state.activeMidi !== null ? state.activeMidi : 69;
    return { freq: midiToFreq(midi), label: formatMidiParts(midi).full };
  }

  function startReferenceTone() {
    try {
      const ctx = ensureAudioContext();
      const target = getReferenceToneFreq();

      toneGain = ctx.createGain();
      toneGain.gain.setValueAtTime(0.0001, ctx.currentTime);
      toneGain.gain.exponentialRampToValueAtTime(0.16, ctx.currentTime + 0.06);
      toneGain.connect(ctx.destination);

      toneOsc = ctx.createOscillator();
      toneOsc.type = 'triangle';
      toneOsc.frequency.setValueAtTime(target.freq, ctx.currentTime);

      const subGain = ctx.createGain();
      subGain.gain.value = 0.4;
      toneSubOsc = ctx.createOscillator();
      toneSubOsc.type = 'sine';
      toneSubOsc.frequency.setValueAtTime(target.freq * 2, ctx.currentTime);

      toneOsc.connect(toneGain);
      toneSubOsc.connect(subGain);
      subGain.connect(toneGain);

      toneOsc.start();
      toneSubOsc.start();

      state.tonePlaying = true;
      el.refToneBtn.classList.add('active');
      el.refToneBtn.textContent = `Stop ${target.label}`;
      el.refToneDesc.textContent = `Playing ${target.label} (${target.freq.toFixed(1)} Hz)`;
    } catch (_) {
      stopReferenceTone();
    }
  }

  function updateReferenceTonePitch() {
    if (!state.tonePlaying || !audioCtx || !toneOsc || !toneSubOsc) return;
    const target = getReferenceToneFreq();
    toneOsc.frequency.setTargetAtTime(target.freq, audioCtx.currentTime, 0.02);
    toneSubOsc.frequency.setTargetAtTime(target.freq * 2, audioCtx.currentTime, 0.02);
    el.refToneBtn.textContent = `Stop ${target.label}`;
    el.refToneDesc.textContent = `Playing ${target.label} (${target.freq.toFixed(1)} Hz)`;
  }

  function stopReferenceTone() {
    if (toneGain && audioCtx) {
      try {
        toneGain.gain.cancelScheduledValues(audioCtx.currentTime);
        toneGain.gain.setTargetAtTime(0.0001, audioCtx.currentTime, 0.02);
      } catch (_) {}
    }
    const oldOsc = toneOsc;
    const oldSub = toneSubOsc;
    toneOsc = null;
    toneSubOsc = null;
    toneGain = null;
    setTimeout(() => {
      try { if (oldOsc) oldOsc.stop(); } catch (_) {}
      try { if (oldSub) oldSub.stop(); } catch (_) {}
    }, 90);

    state.tonePlaying = false;
    el.refToneBtn.classList.remove('active');
    el.refToneBtn.textContent = 'Play Tone';
    el.refToneDesc.textContent = 'Play target string pitch to tune by ear';
  }

  // --- YIN Pitch Detection Algorithm ---
  function detectPitchYIN(buffer, sampleRate) {
    const n = buffer.length;

    // 1. Compute RMS & remove DC offset
    let mean = 0;
    for (let i = 0; i < n; i++) mean += buffer[i];
    mean /= n;

    let sumSq = 0;
    for (let i = 0; i < n; i++) {
      const v = buffer[i] - mean;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / n);
    const db = rms > 1e-6 ? 20 * Math.log10(rms) : -100;

    if (db < state.gateDb) {
      return { freq: -1, confidence: 0, db };
    }

    // Search range: ~48 Hz (low below Drop D / bass B1-ish) to ~1150 Hz (high frets/overtones)
    const minFreq = 48;
    const maxFreq = 1150;
    const halfN = Math.floor(n / 2);
    const tauMin = Math.max(2, Math.floor(sampleRate / maxFreq));
    const tauMax = Math.min(halfN - 2, Math.floor(sampleRate / minFreq));

    // Dynamic integration window so we always stay inside buffer bounds even at high sample rates
    const winSize = Math.min(halfN, n - tauMax - 2);
    if (winSize < 256 || tauMax <= tauMin) {
      return { freq: -1, confidence: 0, db };
    }

    // 2. Squared difference function d(tau)
    yinBuffer[0] = 1;
    let runningSum = 0;

    for (let tau = 1; tau <= tauMax; tau++) {
      let sum = 0;
      for (let i = 0; i < winSize; i++) {
        const delta = buffer[i] - buffer[i + tau];
        sum += delta * delta;
      }
      yinBuffer[tau] = sum;

      // 3. Cumulative mean normalized difference d'(tau)
      runningSum += sum;
      yinBuffer[tau] = runningSum > 0 ? (yinBuffer[tau] * tau) / runningSum : 1;
    }

    // 4. Absolute threshold: pick the FIRST local minimum below threshold
    // (critical for wound guitar strings so harmonics don't hijack the pitch)
    const threshold = 0.16;
    let tauEstimate = -1;
    for (let tau = tauMin; tau < tauMax; tau++) {
      if (yinBuffer[tau] < threshold) {
        while (tau + 1 < tauMax && yinBuffer[tau + 1] < yinBuffer[tau]) {
          tau++;
        }
        tauEstimate = tau;
        break;
      }
    }

    // Fallback: best global minimum if slightly noisier than threshold
    if (tauEstimate === -1) {
      let minVal = 1;
      let minIdx = -1;
      for (let tau = tauMin; tau < tauMax; tau++) {
        if (yinBuffer[tau] < minVal) {
          minVal = yinBuffer[tau];
          minIdx = tau;
        }
      }
      if (minIdx !== -1 && minVal < 0.34) {
        tauEstimate = minIdx;
      } else {
        return { freq: -1, confidence: 0, db };
      }
    }

    const confidence = Math.max(0, Math.min(1, 1 - yinBuffer[tauEstimate]));

    // 5. Parabolic interpolation around tauEstimate for sub-sample precision
    let betterTau = tauEstimate;
    if (tauEstimate > 1 && tauEstimate < tauMax) {
      const s0 = yinBuffer[tauEstimate - 1];
      const s1 = yinBuffer[tauEstimate];
      const s2 = yinBuffer[tauEstimate + 1];
      const denom = 2 * (2 * s1 - s2 - s0);
      if (Math.abs(denom) > 1e-8) {
        betterTau = tauEstimate + (s2 - s0) / denom;
      }
    }

    const freq = sampleRate / betterTau;
    if (!Number.isFinite(freq) || freq < minFreq || freq > maxFreq) {
      return { freq: -1, confidence: 0, db };
    }

    return { freq, confidence, db };
  }

  // --- Map Detected Frequency to Target Ring & Note ---
  function resolveTarget(freq) {
    const preset = getPreset();

    if (preset) {
      if (state.lockedRing !== null && preset[state.lockedRing]) {
        const entry = preset[state.lockedRing];
        const targetFreq = midiToFreq(entry.midi);
        const cents = centsBetween(freq, targetFreq);
        return {
          ring: entry.ring,
          midi: entry.midi,
          targetFreq,
          cents,
          label: entry.name
        };
      }

      // Find nearest guitar string by semitone / log-frequency distance
      let best = preset[0];
      let bestAbsCents = Infinity;
      for (const entry of preset) {
        const tFreq = midiToFreq(entry.midi);
        const absCents = Math.abs(centsBetween(freq, tFreq));
        if (absCents < bestAbsCents) {
          bestAbsCents = absCents;
          best = entry;
        }
      }

      const targetFreq = midiToFreq(best.midi);
      const cents = centsBetween(freq, targetFreq);
      return {
        ring: best.ring,
        midi: best.midi,
        targetFreq,
        cents,
        label: best.name
      };
    }

    // Chromatic mode: nearest equal-tempered semitone
    const midi = Math.round(freqToMidiFloat(freq));
    const targetFreq = midiToFreq(midi);
    const cents = centsBetween(freq, targetFreq);
    const parts = formatMidiParts(midi);
    return {
      ring: 0,
      midi,
      targetFreq,
      cents,
      label: parts.full
    };
  }

  // --- Build Chromatic Meter Ticks ---
  function buildMeterTicks() {
    const frag = document.createDocumentFragment();
    for (let c = -45; c <= 45; c += 5) {
      if (c === 0) continue;
      const tick = document.createElement('div');
      tick.className = 'meter-tick' + (c % 25 === 0 || c % 10 === 0 ? ' major' : '');
      tick.style.left = `${50 + c}%`;
      frag.appendChild(tick);
    }
    el.meterTicks.innerHTML = '';
    el.meterTicks.appendChild(frag);
    updateToleranceZone();
  }

  function updateToleranceZone() {
    // Full meter width represents 100 cents (-50 to +50)
    const widthPct = Math.max(2, state.toleranceCents * 2);
    el.meterZoneIntune.style.width = `${widthPct}%`;
  }

  // --- Build String Selector Chips ---
  function renderStringChips() {
    const preset = getPreset();
    if (!preset) {
      el.stringSelector.classList.add('hidden');
      return;
    }

    el.stringSelector.classList.remove('hidden');
    el.unlockStringBtn.classList.toggle('hidden', state.lockedRing === null);

    // Display left-to-right low E2 (ring 5) -> high e4 (ring 0), like looking at a guitar neck
    const ordered = [...preset].reverse();
    el.stringsGrid.innerHTML = '';

    ordered.forEach((s) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'string-chip';
      btn.dataset.ring = String(s.ring);
      btn.setAttribute('aria-pressed', state.lockedRing === s.ring ? 'true' : 'false');
      if (state.lockedRing === s.ring) btn.classList.add('locked');
      if (state.activeRing === s.ring && (state.hasSignal || state.lockedRing === s.ring)) {
        btn.classList.add('active');
      }
      if (state.tunedStrings.has(s.ring)) btn.classList.add('tuned');

      const ringHint = s.ring === 0 ? 'OUT' : s.ring === 5 ? 'IN' : `R${s.ring + 1}`;
      btn.innerHTML = `
        <span class="string-chip-note">${s.name}</span>
        <span class="string-chip-ring">${ringHint}</span>
      `;
      btn.addEventListener('click', () => toggleLockRing(s.ring));
      el.stringsGrid.appendChild(btn);
    });
  }

  function updateStringChipHighlights() {
    const chips = el.stringsGrid.querySelectorAll('.string-chip');
    chips.forEach((chip) => {
      const r = Number(chip.dataset.ring);
      const isLocked = state.lockedRing === r;
      const isActive = r === state.activeRing && (state.hasSignal || isLocked);
      chip.classList.toggle('locked', isLocked);
      chip.classList.toggle('active', isActive);
      chip.classList.toggle('tuned', state.tunedStrings.has(r));
      chip.setAttribute('aria-pressed', isLocked ? 'true' : 'false');
    });
    el.unlockStringBtn.classList.toggle('hidden', state.lockedRing === null);
  }

  function toggleLockRing(ringIdx) {
    if (state.tuningMode === 'chromatic') return;
    state.lockedRing = state.lockedRing === ringIdx ? null : ringIdx;
    if (state.lockedRing !== null) {
      state.activeRing = state.lockedRing;
      const preset = getPreset();
      if (preset && preset[state.lockedRing]) {
        const s = preset[state.lockedRing];
        const parts = formatMidiParts(s.midi);
        el.targetReadout.textContent = `Locked: ${s.name} (${midiToFreq(s.midi).toFixed(2)} Hz)`;
        if (!state.hasSignal) {
          el.noteLetter.textContent = parts.letter;
          el.noteAccidental.textContent = parts.accidental;
          el.noteOctave.textContent = parts.octave;
        }
      }
    } else if (!state.hasSignal) {
      el.targetReadout.textContent = 'Target: —';
    }
    updateStringChipHighlights();
    updateIdleOverlay();
    updateReferenceTonePitch();
  }

  function updateIdleOverlay() {
    const hide = state.isListening || state.lockedRing !== null;
    el.strobeIdleOverlay.classList.toggle('hidden-soft', hide);
  }

  // --- Display Mode Layout (Both / Strobe / Chromatic) ---
  function updateDisplayMode() {
    el.strobePanel.classList.toggle('hidden', state.displayMode === 'chromatic');
    el.chromaticPanel.classList.toggle('hidden', state.displayMode === 'strobe');
    if (state.displayMode !== 'chromatic') {
      resizeStrobeCanvas();
    }
  }

  // --- Strobe Direction Legend ---
  function updateStrobeLegend() {
    if (state.strobeDirection === 'cw') {
      el.dirFlatLabel.textContent = '\u21BA CCW = FLAT';
      el.dirSharpLabel.textContent = 'CW = SHARP \u21BB';
    } else {
      el.dirFlatLabel.textContent = 'CW = FLAT \u21BB';
      el.dirSharpLabel.textContent = '\u21BA CCW = SHARP';
    }
  }

  // --- Canvas Sizing (Retina DPR aware) ---
  function resizeStrobeCanvas() {
    const wrapper = el.strobeCanvas.parentElement;
    if (!wrapper) return;
    const rect = wrapper.getBoundingClientRect();
    const size = Math.max(220, Math.round(rect.width || 320));
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);

    canvasSize = size;
    el.strobeCanvas.width = Math.round(size * dpr);
    el.strobeCanvas.height = Math.round(size * dpr);
    strobeCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Compute 6 concentric ring radii (Ring 0 = outermost high e4)
    const maxR = size * 0.455;
    const minInnerR = size * 0.135;
    const totalSpan = maxR - minInnerR;
    const gap = Math.max(2.5, size * 0.009);
    const thickness = (totalSpan - gap * 5) / 6;

    ringGeom = [];
    for (let i = 0; i < 6; i++) {
      const outerR = maxR - i * (thickness + gap);
      const innerR = outerR - thickness;
      ringGeom.push({
        outerR,
        innerR,
        midR: (outerR + innerR) / 2,
        thickness
      });
    }
  }

  // --- Render 6-Ring Concentric Stroboscopic Disc ---
  function renderStrobeCanvas() {
    const ctx = strobeCtx;
    const size = canvasSize;
    const cx = size / 2;
    const cy = size / 2;
    const isDark = state.theme === 'dark';
    const preset = getPreset();

    ctx.clearRect(0, 0, size, size);

    // Subtle circular backing plate
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, size * 0.478, 0, Math.PI * 2);
    ctx.fillStyle = isDark ? 'rgba(10, 13, 20, 0.92)' : 'rgba(226, 232, 240, 0.85)';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.12)';
    ctx.stroke();
    ctx.restore();

    const absCents = Math.abs(state.smoothCents);
    const isInTune = state.hasSignal && absCents <= state.toleranceCents;
    const isSharp = state.hasSignal && state.smoothCents > state.toleranceCents;

    // Color palette for active ring (matches nome accents)
    let activeBright;
    let activeGlow;
    if (isInTune) {
      activeBright = isDark ? '#38ef7d' : '#059669';
      activeGlow = isDark ? 'rgba(56, 239, 125, 0.5)' : 'rgba(5, 150, 105, 0.35)';
    } else if (isSharp) {
      activeBright = '#f59e0b';
      activeGlow = 'rgba(245, 158, 11, 0.45)';
    } else {
      activeBright = isDark ? '#00f2fe' : '#0284c7';
      activeGlow = isDark ? 'rgba(0, 242, 254, 0.45)' : 'rgba(2, 132, 199, 0.35)';
    }

    const inactiveBright = isDark ? 'rgba(148, 163, 184, 0.24)' : 'rgba(51, 65, 85, 0.24)';
    const darkSeg = isDark ? 'rgba(19, 23, 34, 0.92)' : 'rgba(241, 245, 249, 0.95)';
    const activeDarkSeg = isDark ? 'rgba(10, 15, 25, 0.95)' : 'rgba(226, 232, 240, 0.95)';

    // Draw each ring from outer (0 = high e4) to inner (5 = low E2)
    for (let i = 0; i < 6; i++) {
      const g = ringGeom[i];
      if (!g) continue;

      const segments = RING_SEGMENTS[i];
      const segStep = (Math.PI * 2) / segments;
      const angle = state.ringAngles[i];

      const isRingActive =
        state.tuningMode === 'chromatic'
          ? state.hasSignal
          : (state.hasSignal && state.activeRing === i) || state.lockedRing === i;

      const isRingTuned = preset && state.tunedStrings.has(i);
      const isRingLocked = preset && state.lockedRing === i;

      // Dark ring base
      ctx.beginPath();
      ctx.arc(cx, cy, g.midR, 0, Math.PI * 2);
      ctx.strokeStyle = isRingActive ? activeDarkSeg : darkSeg;
      ctx.lineWidth = g.thickness;
      ctx.stroke();

      // Alternating bright strobe bars
      ctx.save();
      if (isRingActive && state.hasSignal) {
        ctx.shadowColor = activeGlow;
        ctx.shadowBlur = i === 0 || isInTune ? 11 : 7;
      }

      const barArc = segStep * 0.48;
      ctx.beginPath();
      for (let s = 0; s < segments; s++) {
        const start = angle + s * segStep - Math.PI / 2;
        ctx.moveTo(cx + Math.cos(start) * g.midR, cy + Math.sin(start) * g.midR);
        ctx.arc(cx, cy, g.midR, start, start + barArc);
      }

      if (isRingActive && state.hasSignal) {
        ctx.strokeStyle = activeBright;
      } else if (isRingLocked) {
        ctx.strokeStyle = isDark ? 'rgba(79, 172, 254, 0.65)' : 'rgba(37, 99, 235, 0.6)';
      } else if (isRingTuned) {
        ctx.strokeStyle = isDark ? 'rgba(56, 239, 125, 0.42)' : 'rgba(5, 150, 105, 0.36)';
      } else {
        ctx.strokeStyle = inactiveBright;
      }
      ctx.lineWidth = g.thickness - 1.5;
      ctx.lineCap = 'butt';
      ctx.stroke();
      ctx.restore();

      // Crisp hairline borders for separation between concentric rings
      ctx.beginPath();
      ctx.arc(cx, cy, g.outerR, 0, Math.PI * 2);
      ctx.lineWidth = 1;
      ctx.strokeStyle = isRingActive && state.hasSignal
        ? activeBright
        : isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.1)';
      ctx.stroke();

      // Small ring note pill at 6 o'clock (never interferes with 12 o'clock alignment reticle)
      if (preset && preset[i]) {
        const labelY = cy + g.midR;
        const badgeR = Math.max(7.5, g.thickness * 0.47);
        ctx.beginPath();
        ctx.arc(cx, labelY, badgeR, 0, Math.PI * 2);
        ctx.fillStyle = isRingActive && state.hasSignal
          ? activeBright
          : isDark ? '#0f1420' : '#ffffff';
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = isRingActive && state.hasSignal
          ? activeBright
          : isRingTuned
          ? (isDark ? '#38ef7d' : '#059669')
          : (isDark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(15, 23, 42, 0.2)');
        ctx.stroke();

        ctx.fillStyle = isRingActive && state.hasSignal
          ? (isDark ? '#04101e' : '#ffffff')
          : isDark ? '#e2e8f0' : '#0f172a';
        ctx.font = `700 ${Math.max(9, Math.round(badgeR * 1.18))}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(preset[i].label, cx, labelY + 0.5);
      }
    }

    // Center hub showing current note or outer-ring cue
    const hubR = ringGeom[5] ? Math.max(18, ringGeom[5].innerR - 4) : 28;
    ctx.beginPath();
    ctx.arc(cx, cy, hubR, 0, Math.PI * 2);
    ctx.fillStyle = isDark ? '#131722' : '#ffffff';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = state.hasSignal
      ? activeBright
      : isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.12)';
    ctx.stroke();

    if (state.hasSignal) {
      ctx.fillStyle = activeBright;
      ctx.font = `800 ${Math.round(hubR * 0.72)}px "JetBrains Mono", monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(state.activeNoteText + state.activeNoteAcc, cx, cy - hubR * 0.08);

      ctx.fillStyle = isDark ? '#9ca3af' : '#475569';
      ctx.font = `700 ${Math.max(8, Math.round(hubR * 0.28))}px "JetBrains Mono", monospace`;
      const sign = state.smoothCents >= 0 ? '+' : '';
      ctx.fillText(`${sign}${state.smoothCents.toFixed(0)}¢`, cx, cy + hubR * 0.44);
    } else if (state.isListening || state.lockedRing !== null) {
      if (state.tuningMode !== 'chromatic') {
        ctx.fillStyle = isDark ? '#6b7280' : '#64748b';
        ctx.font = `700 ${Math.max(8, Math.round(hubR * 0.29))}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(state.lockedRing !== null && preset ? preset[state.lockedRing].name : '6-RING', cx, cy - hubR * 0.1);
        ctx.font = `600 ${Math.max(7, Math.round(hubR * 0.21))}px "JetBrains Mono", monospace`;
        ctx.fillText('STROBE', cx, cy + hubR * 0.28);
      } else {
        ctx.fillStyle = isDark ? '#6b7280' : '#64748b';
        ctx.font = `700 ${Math.max(8, Math.round(hubR * 0.3))}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('CHR', cx, cy - hubR * 0.08);
        ctx.font = `600 ${Math.max(7, Math.round(hubR * 0.21))}px "JetBrains Mono", monospace`;
        ctx.fillText('12-NOTE', cx, cy + hubR * 0.28);
      }
    }

    // Fixed 12 o'clock alignment reticle triangle (visual lock reference)
    const retY = cy - size * 0.478;
    const triHalf = 6;
    ctx.beginPath();
    ctx.moveTo(cx, retY + 9);
    ctx.lineTo(cx - triHalf, retY - 2);
    ctx.lineTo(cx + triHalf, retY - 2);
    ctx.closePath();
    ctx.fillStyle = state.hasSignal ? activeBright : (isDark ? '#00f2fe' : '#0284c7');
    ctx.fill();
  }

  // Handle tap on a concentric ring to lock/unlock it
  function handleCanvasTap(evt) {
    if (state.tuningMode === 'chromatic' || !ringGeom.length) return;
    const rect = el.strobeCanvas.getBoundingClientRect();
    const x = evt.clientX - rect.left - rect.width / 2;
    const y = evt.clientY - rect.top - rect.height / 2;
    const dist = Math.hypot(x, y);

    for (let i = 0; i < ringGeom.length; i++) {
      if (dist >= ringGeom[i].innerR - 2 && dist <= ringGeom[i].outerR + 2) {
        toggleLockRing(i);
        return;
      }
    }
    // Tapping center hub unlocks ring
    if (dist < ringGeom[5].innerR && state.lockedRing !== null) {
      toggleLockRing(state.lockedRing);
    }
  }

  // --- Update UI Readouts ---
  function resetReadoutDisplay() {
    el.noteValueWrapper.classList.remove('intune', 'flat', 'sharp');
    el.centsReadout.classList.remove('intune', 'flat', 'sharp');
    el.meterNeedle.classList.remove('active-intune', 'active-flat', 'active-sharp');
    el.meterNeedle.style.left = '50%';
    el.flatArrow.classList.remove('lit-flat');
    el.sharpArrow.classList.remove('lit-sharp');
    el.dirFlatLabel.classList.remove('active-flat');
    el.dirSharpLabel.classList.remove('active-sharp');
    el.dirLockLabel.classList.remove('active-lock');
    el.tuneStatePill.className = 'meter-pill';
    el.tuneStatePill.textContent = state.isListening ? 'PLAY A NOTE' : 'WAITING';
    el.intuneOverlay.classList.remove('active');

    const preset = getPreset();
    if (state.lockedRing !== null && preset && preset[state.lockedRing]) {
      const s = preset[state.lockedRing];
      const parts = formatMidiParts(s.midi);
      el.noteLetter.textContent = parts.letter;
      el.noteAccidental.textContent = parts.accidental;
      el.noteOctave.textContent = parts.octave;
      el.targetReadout.textContent = `Locked: ${s.name} (${midiToFreq(s.midi).toFixed(2)} Hz)`;
    } else {
      el.noteLetter.textContent = '--';
      el.noteAccidental.textContent = '';
      el.noteOctave.textContent = '';
      el.targetReadout.textContent = 'Target: —';
    }
    el.centsReadout.textContent = '--.- ¢';
    updateStringChipHighlights();
  }

  function updateActiveReadout() {
    const cents = state.smoothCents;
    const absCents = Math.abs(cents);
    const isInTune = absCents <= state.toleranceCents;
    const isFlat = cents < -state.toleranceCents;
    const isSharp = cents > state.toleranceCents;

    el.noteLetter.textContent = state.activeNoteText;
    el.noteAccidental.textContent = state.activeNoteAcc;
    el.noteOctave.textContent = state.activeOctave;

    const sign = cents >= 0 ? '+' : '';
    el.centsReadout.textContent = `${sign}${cents.toFixed(1)} ¢`;
    el.freqDisplay.textContent = `${state.detectedFreq.toFixed(2)} Hz`;
    el.diagConf.textContent = `${Math.round(state.confidence * 100)}%`;

    const preset = getPreset();
    const lockTag = preset && state.lockedRing !== null ? 'Locked' : 'Target';
    const label = preset && preset[state.activeRing]
      ? preset[state.activeRing].name
      : `${state.activeNoteText}${state.activeNoteAcc}${state.activeOctave}`;
    el.targetReadout.textContent = `${lockTag}: ${label} (${state.targetFreq.toFixed(2)} Hz)`;

    // Needle position clamped to [-50, +50] cents
    const clamped = Math.max(-50, Math.min(50, cents));
    el.meterNeedle.style.left = `${50 + clamped}%`;

    // Reset state classes
    el.noteValueWrapper.classList.remove('intune', 'flat', 'sharp');
    el.centsReadout.classList.remove('intune', 'flat', 'sharp');
    el.meterNeedle.classList.remove('active-intune', 'active-flat', 'active-sharp');
    el.flatArrow.classList.remove('lit-flat');
    el.sharpArrow.classList.remove('lit-sharp');
    el.dirFlatLabel.classList.remove('active-flat');
    el.dirSharpLabel.classList.remove('active-sharp');
    el.dirLockLabel.classList.remove('active-lock');
    el.tuneStatePill.className = 'meter-pill';

    if (isInTune) {
      el.noteValueWrapper.classList.add('intune');
      el.centsReadout.classList.add('intune');
      el.meterNeedle.classList.add('active-intune');
      el.tuneStatePill.classList.add('intune');
      el.tuneStatePill.textContent = 'IN TUNE';
      el.dirLockLabel.classList.add('active-lock');
      el.intuneOverlay.classList.add('active');

      // Mark string chip tuned if held steadily in tune for 450 ms
      if (preset) {
        const now = performance.now();
        if (state.inTuneHoldRing !== state.activeRing) {
          state.inTuneHoldRing = state.activeRing;
          state.inTuneHoldStart = now;
        } else if (now - state.inTuneHoldStart >= 450) {
          if (!state.tunedStrings.has(state.activeRing)) {
            state.tunedStrings.add(state.activeRing);
          }
        }
      }
    } else {
      el.intuneOverlay.classList.remove('active');
      state.inTuneHoldRing = -1;
      state.inTuneHoldStart = 0;

      if (isFlat) {
        el.noteValueWrapper.classList.add('flat');
        el.centsReadout.classList.add('flat');
        el.meterNeedle.classList.add('active-flat');
        el.flatArrow.classList.add('lit-flat');
        el.dirFlatLabel.classList.add('active-flat');
        el.tuneStatePill.classList.add('flat');
        el.tuneStatePill.textContent = 'FLAT · TUNE UP';
      } else if (isSharp) {
        el.noteValueWrapper.classList.add('sharp');
        el.centsReadout.classList.add('sharp');
        el.meterNeedle.classList.add('active-sharp');
        el.sharpArrow.classList.add('lit-sharp');
        el.dirSharpLabel.classList.add('active-sharp');
        el.tuneStatePill.classList.add('sharp');
        el.tuneStatePill.textContent = 'SHARP · TUNE DOWN';
      }
    }

    updateStringChipHighlights();
  }

  // --- Main Animation & DSP Loop ---
  function computeTargetVelocity(cents, segCount, sensMult) {
    // Standard Peterson strobe physics: Sharp (+) => Clockwise (+), Flat (-) => Counter-Clockwise (-)
    const dirSign = state.strobeDirection === 'cw' ? 1 : -1;

    // Gentle dead-zone inside 0.15 cents so locked notes sit dead still
    if (Math.abs(cents) < 0.15) return 0;

    // Soft-saturate velocity to stay far below the 60 fps wagon-wheel Nyquist aliasing limit
    const segAngle = (Math.PI * 2) / segCount;
    const maxSafeRadPerSec = segAngle * 11; // ~0.18 segment/frame at 60 fps => unmistakable direction
    const normalized = Math.tanh((cents * sensMult) / 14);
    return dirSign * normalized * maxSafeRadPerSec;
  }

  function renderFrame(timestamp) {
    if (!state.lastFrameTime) state.lastFrameTime = timestamp;
    const dt = Math.min(0.05, Math.max(0.001, (timestamp - state.lastFrameTime) / 1000));
    state.lastFrameTime = timestamp;

    // 1. Live audio analysis
    if (state.isListening && analyser && timeBuffer && audioCtx) {
      analyser.getFloatTimeDomainData(timeBuffer);
      const res = detectPitchYIN(timeBuffer, audioCtx.sampleRate);
      state.inputDb = res.db;

      // Update input level meter (-65 dB to -6 dB mapped to 0..100%)
      const levelPct = Math.max(0, Math.min(100, ((res.db + 65) / 59) * 100));
      el.levelFill.style.width = `${levelPct.toFixed(1)}%`;
      el.levelDb.textContent = res.db > -90 ? `${Math.round(res.db)} dB` : '-- dB';

      if (res.freq > 0 && res.confidence >= 0.72) {
        const midiFloat = freqToMidiFloat(res.freq);
        // Reset median smoothing immediately when jumping to a different note/string
        if (state.lastStableMidi !== null && Math.abs(midiFloat - state.lastStableMidi) > 1.4) {
          state.freqHistory = [];
        }
        state.lastStableMidi = midiFloat;

        state.freqHistory.push(res.freq);
        if (state.freqHistory.length > 5) state.freqHistory.shift();

        const stableFreq = median(state.freqHistory);
        const target = resolveTarget(stableFreq);

        const prevCents = state.smoothCents;
        const firstSignal = !state.hasSignal;

        state.hasSignal = true;
        state.signalHoldTimer = 0.28; // Hold readout briefly between decays
        state.detectedFreq = stableFreq;
        state.confidence = res.confidence;
        state.targetFreq = target.targetFreq;
        state.activeRing = target.ring;
        state.activeMidi = target.midi;
        state.rawCents = target.cents;

        // Smooth cents to remove jitter without sluggishness
        const alpha = firstSignal || Math.abs(target.cents - prevCents) > 12 ? 0.55 : 0.22;
        state.smoothCents = prevCents + (target.cents - prevCents) * alpha;

        const parts = formatMidiParts(target.midi);
        state.activeNoteText = parts.letter;
        state.activeNoteAcc = parts.accidental;
        state.activeOctave = parts.octave;

        updateActiveReadout();
      } else {
        if (state.hasSignal) {
          state.signalHoldTimer -= dt;
          if (state.signalHoldTimer <= 0) {
            state.hasSignal = false;
            state.confidence = 0;
            state.inTuneHoldRing = -1;
            state.inTuneHoldStart = 0;
            el.diagConf.textContent = '--%';
            el.freqDisplay.textContent = '---.-- Hz';
            resetReadoutDisplay();
          }
        }
      }
    }

    // 2. Advance 6 concentric strobe rings smoothly
    const sensMult = SENSITIVITY_GAIN[state.strobeSensitivity] || 1.0;
    const isChromatic = state.tuningMode === 'chromatic';

    for (let i = 0; i < 6; i++) {
      let targetVel = 0;

      if (state.hasSignal) {
        if (isChromatic) {
          targetVel = computeTargetVelocity(
            state.smoothCents * CHROMATIC_RING_RATIOS[i],
            RING_SEGMENTS[i],
            sensMult
          );
        } else if (i === state.activeRing) {
          targetVel = computeTargetVelocity(state.smoothCents, RING_SEGMENTS[i], sensMult);
        }
      }

      // Smooth acceleration while active; gentle flywheel coast-down on release
      const damp = state.hasSignal && (isChromatic || i === state.activeRing) ? 14 : 6.5;
      const blend = 1 - Math.exp(-damp * dt);
      state.ringVelocities[i] += (targetVel - state.ringVelocities[i]) * blend;
      if (Math.abs(state.ringVelocities[i]) < 0.001) state.ringVelocities[i] = 0;
      state.ringAngles[i] = (state.ringAngles[i] + state.ringVelocities[i] * dt) % (Math.PI * 2);
    }

    // 3. Draw strobe canvas if visible
    if (state.displayMode !== 'chromatic') {
      renderStrobeCanvas();
    }

    requestAnimationFrame(renderFrame);
  }

  // --- Self-Linking QR Code (exact pattern from nome) ---
  function renderSelfQRCode() {
    if (!el.qrCodeContainer || typeof window.qrcode !== 'function') return;

    const currentUrl =
      window.location.protocol === 'file:'
        ? 'https://colinlove.github.io/tune/'
        : window.location.href.split('#')[0];

    const qr = window.qrcode(0, 'M');
    qr.addData(currentUrl);
    qr.make();

    el.qrCodeContainer.innerHTML = qr.createSvgTag({
      cellSize: 4,
      margin: 2,
      scalable: true
    });

    const svgEl = el.qrCodeContainer.querySelector('svg');
    if (svgEl) {
      svgEl.setAttribute('role', 'img');
      svgEl.setAttribute('aria-label', `QR code for ${currentUrl}`);
    }

    if (el.qrLink) el.qrLink.href = currentUrl;
    if (el.qrUrlLabel) {
      el.qrUrlLabel.href = currentUrl;
      el.qrUrlLabel.textContent = currentUrl;
    }
  }

  // --- Theme Persistence ---
  function applyTheme(theme) {
    state.theme = theme === 'light' ? 'light' : 'dark';
    el.body.setAttribute('data-theme', state.theme);
    el.themeSunIcon.classList.toggle('hidden', state.theme === 'light');
    el.themeMoonIcon.classList.toggle('hidden', state.theme === 'dark');

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', state.theme === 'dark' ? '#0a0d14' : '#f0f4f8');
    }
  }

  // --- Event Listeners ---
  function setupEventListeners() {
    // Primary start / stop microphone button
    el.micBtn.addEventListener('click', () => {
      if (state.isListening) {
        stopMicrophone();
      } else {
        startMicrophone();
      }
    });

    // Spacebar toggle on desktop
    window.addEventListener('keydown', (e) => {
      const tag = e.target && e.target.tagName;
      if (e.code === 'Space' && tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'BUTTON' && tag !== 'TEXTAREA') {
        e.preventDefault();
        el.micBtn.click();
      } else if (e.code === 'Escape' && !el.infoModal.classList.contains('hidden')) {
        el.infoModal.classList.add('hidden');
      }
    });

    // Theme toggle
    el.themeToggleBtn.addEventListener('click', () => {
      const next = state.theme === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      localStorage.setItem('tuner_theme', next);
    });

    // Display mode tabs (Both / Strobe / Chromatic)
    el.vizTabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        el.vizTabs.forEach((t) => {
          t.classList.remove('active');
          t.setAttribute('aria-selected', 'false');
        });
        tab.classList.add('active');
        tab.setAttribute('aria-selected', 'true');
        state.displayMode = tab.dataset.mode;
        updateDisplayMode();
      });
    });

    // Tuning mode segmented buttons (Guitar / Drop D / Chromatic)
    el.tuningButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        el.tuningButtons.forEach((b) => {
          b.classList.remove('active');
          b.setAttribute('aria-pressed', 'false');
        });
        btn.classList.add('active');
        btn.setAttribute('aria-pressed', 'true');

        state.tuningMode = btn.dataset.tuning;
        state.lockedRing = null;
        state.activeRing = -1;
        state.tunedStrings.clear();

        if (state.tuningMode === 'guitar') {
          el.modeSubtext.textContent = 'Outer ring e4 \u2192 inner ring E2';
        } else if (state.tuningMode === 'dropd') {
          el.modeSubtext.textContent = 'Outer ring e4 \u2192 inner ring D2';
        } else {
          el.modeSubtext.textContent = 'All 12 notes · multi-ring harmonic strobe';
        }

        renderStringChips();
        resetReadoutDisplay();
        updateIdleOverlay();
        updateReferenceTonePitch();
      });
    });

    // Unlock locked ring button
    el.unlockStringBtn.addEventListener('click', () => {
      state.lockedRing = null;
      resetReadoutDisplay();
      updateIdleOverlay();
      updateReferenceTonePitch();
    });

    // Tap directly on strobe rings
    el.strobeCanvas.addEventListener('click', handleCanvasTap);

    // Advanced drawer toggle
    el.drawerToggleBtn.addEventListener('click', () => {
      const expanded = el.drawerToggleBtn.getAttribute('aria-expanded') === 'true';
      el.drawerToggleBtn.setAttribute('aria-expanded', String(!expanded));
      el.drawerContent.classList.toggle('hidden', expanded);
    });

    // Reference pitch A4 controls
    const setA4 = (hz) => {
      state.a4Freq = Math.max(415, Math.min(466, Math.round(hz)));
      el.a4Val.textContent = String(state.a4Freq);
      el.diagA4.textContent = `${state.a4Freq} Hz`;
      localStorage.setItem('tuner_a4', String(state.a4Freq));
      updateReferenceTonePitch();
    };
    el.a4Minus1.addEventListener('click', () => setA4(state.a4Freq - 1));
    el.a4Plus1.addEventListener('click', () => setA4(state.a4Freq + 1));
    el.a4Reset.addEventListener('click', () => setA4(440));

    // Strobe spin direction
    el.strobeDirSelect.addEventListener('change', (e) => {
      state.strobeDirection = e.target.value;
      updateStrobeLegend();
      localStorage.setItem('tuner_strobe_dir', state.strobeDirection);
    });

    // Strobe sensitivity
    el.strobeSensSelect.addEventListener('change', (e) => {
      state.strobeSensitivity = e.target.value;
    });

    // In-tune tolerance
    el.toleranceSelect.addEventListener('change', (e) => {
      state.toleranceCents = parseFloat(e.target.value) || 3;
      updateToleranceZone();
    });

    // Noise gate slider
    el.gateSlider.addEventListener('input', (e) => {
      state.gateDb = parseInt(e.target.value, 10);
      el.gateValText.textContent = `${state.gateDb} dB`;
    });

    // Raw Mic toggle (restarts stream smoothly if currently listening)
    el.rawMicToggle.addEventListener('change', async (e) => {
      state.rawMic = e.target.checked;
      if (state.isListening) {
        stopMicrophone();
        await startMicrophone();
      }
    });

    // Reference tone toggle
    el.refToneBtn.addEventListener('click', () => {
      if (state.tonePlaying) {
        stopReferenceTone();
      } else {
        if (state.isListening) stopMicrophone();
        startReferenceTone();
      }
    });

    // Info modal
    el.infoModalBtn.addEventListener('click', () => el.infoModal.classList.remove('hidden'));
    el.closeModalBtn.addEventListener('click', () => el.infoModal.classList.add('hidden'));
    el.modalOkBtn.addEventListener('click', () => el.infoModal.classList.add('hidden'));
    el.infoModal.addEventListener('click', (e) => {
      if (e.target === el.infoModal) el.infoModal.classList.add('hidden');
    });

    // Resize handling
    window.addEventListener('resize', resizeStrobeCanvas);

    // Re-acquire wake lock & resume AudioContext when returning to tab on mobile
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.isListening) {
        if (audioCtx && audioCtx.state === 'suspended') {
          audioCtx.resume().catch(() => {});
        }
        requestWakeLock();
      }
    });

    // Cleanly release mic when leaving page (clears Android mic indicator)
    window.addEventListener('pagehide', () => {
      if (state.isListening) stopMicrophone();
      if (state.tonePlaying) stopReferenceTone();
    });
  }

  // --- Initialization ---
  function init() {
    // Restore saved preferences
    const savedTheme = localStorage.getItem('tuner_theme');
    if (savedTheme) applyTheme(savedTheme);

    const savedA4 = parseInt(localStorage.getItem('tuner_a4'), 10);
    if (Number.isFinite(savedA4) && savedA4 >= 415 && savedA4 <= 466) {
      state.a4Freq = savedA4;
      el.a4Val.textContent = String(savedA4);
      el.diagA4.textContent = `${savedA4} Hz`;
    }

    const savedDir = localStorage.getItem('tuner_strobe_dir');
    if (savedDir === 'cw' || savedDir === 'ccw') {
      state.strobeDirection = savedDir;
      el.strobeDirSelect.value = savedDir;
    }

    buildMeterTicks();
    updateStrobeLegend();
    renderStringChips();
    updateDisplayMode();
    resizeStrobeCanvas();
    setupEventListeners();
    renderSelfQRCode();
    checkMicPermissionState();

    requestAnimationFrame(renderFrame);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
