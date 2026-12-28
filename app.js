/* ==========================================================================
   TuneSync — True Optical 6-Ring Strobe & Processed Chromatic Tuner
   - Strobe rings: raw sample-accurate phase folding with phosphor persistence
     (in-tune = standing wave, sharp = CW, flat = CCW, noise cancels visually)
   - Chromatic section: YIN pitch detection on boosted mic audio
   ========================================================================== */

(function () {
  'use strict';

  // --- Constants ---
  const NOTE_NAMES = ['C', 'C', 'D', 'D', 'E', 'F', 'F', 'G', 'G', 'A', 'A', 'B'];
  const NOTE_ACCIDENTALS = ['', '#', '', '#', '', '', '#', '', '#', '', '#', ''];
  const NOTE_FULL = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  const STROBE_BINS = 48; // Phase bins per single wave cycle on each ring
  const RING_COUNT = 6;

  // Cycle counts proportioned so f_k / cycles_k ≈ 27.5 Hz across all 6 guitar strings
  // (every string drifts at virtually the same angular speed for a given cents error!)
  const RING_CYCLES = [12, 9, 7, 5, 4, 3];

  // Outer-to-inner ring definitions (Ring 0 = outermost = high e4)
  const TUNING_PRESETS = {
    guitar: [
      { ring: 0, label: 'e', midi: 64, name: 'e4', cycles: 12 },
      { ring: 1, label: 'B', midi: 59, name: 'B3', cycles: 9 },
      { ring: 2, label: 'G', midi: 55, name: 'G3', cycles: 7 },
      { ring: 3, label: 'D', midi: 50, name: 'D3', cycles: 5 },
      { ring: 4, label: 'A', midi: 45, name: 'A2', cycles: 4 },
      { ring: 5, label: 'E', midi: 40, name: 'E2', cycles: 3 }
    ],
    dropd: [
      { ring: 0, label: 'e', midi: 64, name: 'e4', cycles: 12 },
      { ring: 1, label: 'B', midi: 59, name: 'B3', cycles: 9 },
      { ring: 2, label: 'G', midi: 55, name: 'G3', cycles: 7 },
      { ring: 3, label: 'D', midi: 50, name: 'D3', cycles: 5 },
      { ring: 4, label: 'A', midi: 45, name: 'A2', cycles: 4 },
      { ring: 5, label: 'D', midi: 38, name: 'D2', cycles: 3 }
    ]
  };

  // --- AudioWorklet Processor Source (sample-accurate optical strobe folding) ---
  // For each sample x[n], subtract f_k / sampleRate from phase[k]:
  //   - f == f_k (in tune)  => stationary standing wave
  //   - f >  f_k (sharp)    => crests drift clockwise (+theta)
  //   - f <  f_k (flat)     => crests drift counter-clockwise (-theta)
  //   - noise / other notes => positive & negative samples cancel toward zero
  const STROBE_WORKLET_CODE = `
    class StrobeFoldingProcessor extends AudioWorkletProcessor {
      constructor() {
        super();
        this.ringCount = 6;
        this.binsPerRing = 48;
        this.phases = new Float64Array(6);
        this.freqs = new Float64Array([329.6276, 246.9417, 195.9977, 146.8324, 110.0, 82.4069]);
        this.bins = new Float32Array(6 * 48);
        this.tau = 0.32;
        this.samplesSincePost = 0;
        this.postInterval = Math.round(sampleRate / 60);

        this.port.onmessage = (e) => {
          const msg = e.data;
          if (!msg) return;
          if (msg.type === 'freqs' && msg.freqs && msg.freqs.length === 6) {
            for (let k = 0; k < 6; k++) this.freqs[k] = msg.freqs[k];
          } else if (msg.type === 'tau' && typeof msg.tau === 'number') {
            this.tau = Math.max(0.08, Math.min(1.5, msg.tau));
          } else if (msg.type === 'reset') {
            this.bins.fill(0);
          }
        };
      }

      process(inputs) {
        const input = inputs[0];
        if (!input || !input[0]) return true;
        const ch = input[0];
        const len = ch.length;
        const sr = sampleRate;
        const tau = this.tau;
        const B = this.binsPerRing;
        const blockDecay = Math.exp(-len / (sr * tau));
        const depositScale = B / (sr * tau);

        for (let k = 0; k < 6; k++) {
          const offset = k * B;
          // Decay phosphor persistence once per block
          for (let b = 0; b < B; b++) {
            this.bins[offset + b] *= blockDecay;
          }

          let phase = this.phases[k];
          const phaseStep = this.freqs[k] / sr;

          // Fold every raw audio sample into its exact phase bin (linear interpolation)
          for (let i = 0; i < len; i++) {
            phase -= phaseStep;
            if (phase < 0) phase += 1;
            const pos = phase * B;
            const b0 = pos | 0;
            const frac = pos - b0;
            const b1 = b0 + 1 < B ? b0 + 1 : 0;
            const weighted = ch[i] * depositScale;
            this.bins[offset + b0] += weighted * (1 - frac);
            this.bins[offset + b1] += weighted * frac;
          }
          this.phases[k] = phase;
        }

        this.samplesSincePost += len;
        if (this.samplesSincePost >= this.postInterval) {
          this.samplesSincePost = 0;
          this.port.postMessage({ bins: new Float32Array(this.bins) });
        }
        return true;
      }
    }
    registerProcessor('strobe-folding-processor', StrobeFoldingProcessor);
  `;

  // --- Application State ---
  const state = {
    theme: 'dark',
    displayMode: 'both', // 'both' | 'strobe' | 'chromatic'
    tuningMode: 'guitar', // 'guitar' | 'dropd' | 'chromatic'
    a4Freq: 440,
    micGain: 12, // Linear gain multiplier (12x = +21.6 dB)
    strobeTau: 0.32, // Phosphor persistence time constant (seconds)
    strobeDirection: 'cw', // 'cw' (sharp = CW) | 'ccw'
    toleranceCents: 3,
    gateDb: -50, // Post-gain noise gate for chromatic section only
    rawMic: true,

    // Runtime state
    isListening: false,
    isRequestingMic: false,
    lockedRing: null, // Highlights ring & locks chromatic target
    activeRing: -1,
    activeMidi: null,
    chromaticTargetFreq: 110,
    activeNoteText: '--',
    activeNoteAcc: '',
    activeOctave: '',
    targetFreq: null,
    detectedFreq: null,
    smoothCents: 0,
    confidence: 0,
    inputDb: -100,
    hasSignal: false,
    signalHoldTimer: 0,
    lastFrameTime: 0,

    // Live raw strobe phase bins (6 rings * 48 bins)
    strobeBins: new Float32Array(RING_COUNT * STROBE_BINS),
    displayBins: new Float32Array(RING_COUNT * STROBE_BINS),
    strobeEngine: 'none', // 'worklet' | 'script' | 'none'

    // Track tuned strings (confirmed by chromatic meter)
    tunedStrings: new Set(),
    inTuneHoldStart: 0,
    inTuneHoldRing: -1,

    // Median smoothing buffer for chromatic section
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

    // Primary button (at top)
    micBtn: document.getElementById('mic-btn'),
    micOnIcon: document.getElementById('mic-on-icon'),
    micStopIcon: document.getElementById('mic-stop-icon'),
    micBtnText: document.getElementById('mic-btn-text'),
    micBtnHint: document.getElementById('mic-btn-hint'),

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

    // Drawer & settings
    drawerToggleBtn: document.getElementById('drawer-toggle-btn'),
    drawerContent: document.getElementById('drawer-content'),
    micGainSlider: document.getElementById('mic-gain-slider'),
    micGainVal: document.getElementById('mic-gain-val'),
    strobePersistSelect: document.getElementById('strobe-persist-select'),
    strobeDirSelect: document.getElementById('strobe-dir-select'),
    a4Val: document.getElementById('a4-val'),
    a4Minus1: document.getElementById('a4-minus-1'),
    a4Reset: document.getElementById('a4-reset'),
    a4Plus1: document.getElementById('a4-plus-1'),
    toleranceSelect: document.getElementById('tolerance-select'),
    gateSlider: document.getElementById('gate-slider'),
    gateValText: document.getElementById('gate-val-text'),
    rawMicToggle: document.getElementById('raw-mic-toggle'),
    refToneBtn: document.getElementById('ref-tone-btn'),
    refToneDesc: document.getElementById('ref-tone-desc'),

    // Diagnostics
    diagA4: document.getElementById('diag-a4'),
    diagGain: document.getElementById('diag-gain'),
    diagSr: document.getElementById('diag-sr'),

    // QR share
    qrCodeContainer: document.getElementById('qr-code-container'),
    qrLink: document.getElementById('qr-link'),
    qrUrlLabel: document.getElementById('qr-url-label')
  };

  // --- Canvas & Fast Polar Lookup Table (LUT) for Smooth Analog Strobe Rendering ---
  const strobeCtx = el.strobeCanvas.getContext('2d');
  const LUT_SIZE = 280; // Crisp polar raster drawn onto offscreen canvas, scaled cleanly to DPR
  const offscreenCanvas = document.createElement('canvas');
  offscreenCanvas.width = LUT_SIZE;
  offscreenCanvas.height = LUT_SIZE;
  const offCtx = offscreenCanvas.getContext('2d');
  const offImgData = offCtx.createImageData(LUT_SIZE, LUT_SIZE);

  // Per-pixel LUT: ring index (-1 = outside/gap, 0..5 = ring), phase bin offset [0..STROBE_BINS-1]
  const lutRing = new Int8Array(LUT_SIZE * LUT_SIZE);
  const lutBin = new Uint8Array(LUT_SIZE * LUT_SIZE);
  const lutEdge = new Float32Array(LUT_SIZE * LUT_SIZE); // Smooth anti-aliased edge coverage

  let canvasSize = 340;
  let ringGeom = [];

  // --- Web Audio Globals ---
  let audioCtx = null;
  let micStream = null;
  let micSource = null;
  let micGainNode = null;
  let analyser = null;
  let strobeWorkletNode = null;
  let strobeScriptNode = null;
  let silentSinkNode = null;
  let timeBuffer = null;
  let yinBuffer = null;
  let wakeLock = null;

  // Fallback ScriptProcessor phase accumulators
  const fallbackPhases = new Float64Array(RING_COUNT);
  let fallbackFreqs = new Float64Array(RING_COUNT);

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

  function gainToDb(g) {
    return 20 * Math.log10(Math.max(1e-4, g));
  }

  function formatMidiParts(midi) {
    const pitchClass = ((midi % 12) + 12) % 12;
    const octave = Math.floor(midi / 12) - 1;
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

  function getStrobeTargetFreqs() {
    const preset = getPreset();
    if (preset) {
      return preset.map((s) => midiToFreq(s.midi));
    }
    // Chromatic mode: all 6 rings fold to the detected chromatic target frequency
    // at staggered cycle counts [12,9,7,5,4,3] for multi-resolution strobe reading
    const f = state.chromaticTargetFreq || 110;
    return [f, f, f, f, f, f];
  }

  function syncStrobeFreqs() {
    const freqs = getStrobeTargetFreqs();
    for (let k = 0; k < RING_COUNT; k++) fallbackFreqs[k] = freqs[k];
    if (strobeWorkletNode && strobeWorkletNode.port) {
      strobeWorkletNode.port.postMessage({ type: 'freqs', freqs });
    }
  }

  function syncStrobeTau() {
    if (strobeWorkletNode && strobeWorkletNode.port) {
      strobeWorkletNode.port.postMessage({ type: 'tau', tau: state.strobeTau });
    }
  }

  // --- Precompute Polar Pixel Lookup Table ---
  function buildPolarLUT() {
    const cx = LUT_SIZE / 2;
    const cy = LUT_SIZE / 2;
    const maxR = LUT_SIZE * 0.455;
    const minInnerR = LUT_SIZE * 0.14;
    const totalSpan = maxR - minInnerR;
    const gap = Math.max(2, LUT_SIZE * 0.0085);
    const thickness = (totalSpan - gap * 5) / 6;

    const radii = [];
    for (let k = 0; k < RING_COUNT; k++) {
      const outerR = maxR - k * (thickness + gap);
      const innerR = outerR - thickness;
      radii.push({ outerR, innerR });
    }

    const dirSign = state.strobeDirection === 'cw' ? 1 : -1;

    for (let y = 0; y < LUT_SIZE; y++) {
      const dy = y - cy;
      for (let x = 0; x < LUT_SIZE; x++) {
        const dx = x - cx;
        const idx = y * LUT_SIZE + x;
        const r = Math.hypot(dx, dy);

        let matched = -1;
        let edgeCov = 0;
        for (let k = 0; k < RING_COUNT; k++) {
          const { outerR, innerR } = radii[k];
          if (r >= innerR - 0.75 && r <= outerR + 0.75) {
            matched = k;
            const dOuter = outerR - r;
            const dInner = r - innerR;
            const minDist = Math.min(dOuter, dInner);
            edgeCov = Math.max(0, Math.min(1, (minDist + 0.75) / 1.5));
            break;
          }
        }

        if (matched === -1) {
          lutRing[idx] = -1;
          lutEdge[idx] = 0;
          lutBin[idx] = 0;
        } else {
          // Angle 0 at 12 o'clock, increasing clockwise
          let angle = Math.atan2(dy, dx) + Math.PI / 2;
          if (angle < 0) angle += Math.PI * 2;
          let norm = (angle / (Math.PI * 2)) * dirSign * RING_CYCLES[matched];
          norm = ((norm % 1) + 1) % 1;
          lutRing[idx] = matched;
          lutEdge[idx] = edgeCov;
          lutBin[idx] = Math.floor(norm * STROBE_BINS) % STROBE_BINS;
        }
      }
    }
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

  // --- Screen Wake Lock ---
  async function requestWakeLock() {
    if (!('wakeLock' in navigator) || !state.isListening) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (_) {}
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
        'Mobile browsers including Android Chrome only allow microphone access over https:// (such as GitHub Pages) or localhost.',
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
              'Tap the lock/tune icon next to the address bar → Permissions → Microphone → Allow. On Android, also check Settings → Apps → Browser → Permissions → Microphone.',
              false
            );
          } else {
            setMicStatus('MIC READY', '');
          }
        };
        applyPerm();
        perm.onchange = applyPerm;
      } catch (_) {}
    }
  }

  // --- Audio Context Helper ---
  function ensureAudioContext() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error('Web Audio API is not supported in this browser.');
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

  // --- Start Optical Strobe Pipeline (AudioWorklet with ScriptProcessor fallback) ---
  async function attachStrobePipeline(ctx, sourceNode) {
    const freqs = getStrobeTargetFreqs();
    for (let k = 0; k < RING_COUNT; k++) fallbackFreqs[k] = freqs[k];
    state.strobeBins.fill(0);
    state.displayBins.fill(0);

    // Zero-gain sink keeps pull-based audio graph running cleanly without speaker feedback
    silentSinkNode = ctx.createGain();
    silentSinkNode.gain.value = 0;
    silentSinkNode.connect(ctx.destination);

    if (ctx.audioWorklet && typeof AudioWorkletNode === 'function') {
      let blobUrl = null;
      try {
        blobUrl = URL.createObjectURL(new Blob([STROBE_WORKLET_CODE], { type: 'application/javascript' }));
        await ctx.audioWorklet.addModule(blobUrl);
        URL.revokeObjectURL(blobUrl);
        blobUrl = null;

        strobeWorkletNode = new AudioWorkletNode(ctx, 'strobe-folding-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1
        });
        strobeWorkletNode.port.onmessage = (e) => {
          if (e.data && e.data.bins) {
            state.strobeBins.set(e.data.bins);
          }
        };
        strobeWorkletNode.port.postMessage({ type: 'freqs', freqs });
        strobeWorkletNode.port.postMessage({ type: 'tau', tau: state.strobeTau });

        sourceNode.connect(strobeWorkletNode);
        strobeWorkletNode.connect(silentSinkNode);
        state.strobeEngine = 'worklet';
        return;
      } catch (_) {
        if (blobUrl) URL.revokeObjectURL(blobUrl);
      }
    }

    // Fallback: ScriptProcessorNode for older Android WebViews / browsers
    if (typeof ctx.createScriptProcessor === 'function') {
      strobeScriptNode = ctx.createScriptProcessor(1024, 1, 1);
      fallbackPhases.fill(0);
      strobeScriptNode.onaudioprocess = (event) => {
        const ch = event.inputBuffer.getChannelData(0);
        const len = ch.length;
        const sr = ctx.sampleRate;
        const tau = state.strobeTau;
        const blockDecay = Math.exp(-len / (sr * tau));
        const depositScale = STROBE_BINS / (sr * tau);

        for (let k = 0; k < RING_COUNT; k++) {
          const offset = k * STROBE_BINS;
          for (let b = 0; b < STROBE_BINS; b++) {
            state.strobeBins[offset + b] *= blockDecay;
          }
          let phase = fallbackPhases[k];
          const phaseStep = fallbackFreqs[k] / sr;
          for (let i = 0; i < len; i++) {
            phase -= phaseStep;
            if (phase < 0) phase += 1;
            const pos = phase * STROBE_BINS;
            const b0 = pos | 0;
            const frac = pos - b0;
            const b1 = b0 + 1 < STROBE_BINS ? b0 + 1 : 0;
            const weighted = ch[i] * depositScale;
            state.strobeBins[offset + b0] += weighted * (1 - frac);
            state.strobeBins[offset + b1] += weighted * frac;
          }
          fallbackPhases[k] = phase;
        }
      };
      sourceNode.connect(strobeScriptNode);
      strobeScriptNode.connect(silentSinkNode);
      state.strobeEngine = 'script';
    } else {
      state.strobeEngine = 'none';
    }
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
        'Your browser does not expose navigator.mediaDevices.getUserMedia. Please try a modern browser.',
        false
      );
      return;
    }

    state.isRequestingMic = true;
    setMicStatus('REQUESTING MIC...', 'warning');
    el.micBtnText.textContent = 'WAITING FOR MIC...';

    if (state.tonePlaying) stopReferenceTone();

    try {
      const ctx = ensureAudioContext();
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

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
        if (err && (err.name === 'OverconstrainedError' || err.name === 'NotSupportedError')) {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } else {
          throw err;
        }
      }

      micStream = stream;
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

      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      // Boost raw mic signal via GainNode feeding both strobe rings & chromatic analyser
      micSource = ctx.createMediaStreamSource(stream);
      micGainNode = ctx.createGain();
      micGainNode.gain.setValueAtTime(state.micGain, ctx.currentTime);
      micSource.connect(micGainNode);

      // Processed chromatic analyser branch
      analyser = ctx.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0;
      micGainNode.connect(analyser);

      timeBuffer = new Float32Array(analyser.fftSize);
      yinBuffer = new Float32Array(Math.floor(analyser.fftSize / 2));

      // Raw optical stroboscopic branch
      await attachStrobePipeline(ctx, micGainNode);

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
      showAlert('No Microphone Detected', 'Connect a microphone or headset and try again.', false);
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
    if (strobeWorkletNode) {
      try { strobeWorkletNode.disconnect(); } catch (_) {}
      strobeWorkletNode.port.onmessage = null;
      strobeWorkletNode = null;
    }
    if (strobeScriptNode) {
      try { strobeScriptNode.disconnect(); } catch (_) {}
      strobeScriptNode.onaudioprocess = null;
      strobeScriptNode = null;
    }
    if (silentSinkNode) {
      try { silentSinkNode.disconnect(); } catch (_) {}
      silentSinkNode = null;
    }
    if (micGainNode) {
      try { micGainNode.disconnect(); } catch (_) {}
      micGainNode = null;
    }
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
    state.strobeEngine = 'none';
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
    state.strobeBins.fill(0);

    el.micBtn.classList.remove('playing');
    el.micOnIcon.classList.remove('hidden');
    el.micStopIcon.classList.add('hidden');
    el.micBtnText.textContent = 'START TUNER';
    el.micBtnHint.textContent = 'Requests microphone permission · [Space] on desktop';
    el.intuneOverlay.classList.remove('active');
    el.levelFill.style.width = '0%';
    el.levelDb.textContent = '-- dB';
    el.freqDisplay.textContent = '---.-- Hz';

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

  // --- YIN Pitch Detection Algorithm (for Chromatic Section ONLY) ---
  function detectPitchYIN(buffer, sampleRate) {
    const n = buffer.length;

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

    const minFreq = 48;
    const maxFreq = 1150;
    const halfN = Math.floor(n / 2);
    const tauMin = Math.max(2, Math.floor(sampleRate / maxFreq));
    const tauMax = Math.min(halfN - 2, Math.floor(sampleRate / minFreq));
    const winSize = Math.min(halfN, n - tauMax - 2);
    if (winSize < 256 || tauMax <= tauMin) {
      return { freq: -1, confidence: 0, db };
    }

    yinBuffer[0] = 1;
    let runningSum = 0;

    for (let tau = 1; tau <= tauMax; tau++) {
      let sum = 0;
      for (let i = 0; i < winSize; i++) {
        const delta = buffer[i] - buffer[i + tau];
        sum += delta * delta;
      }
      yinBuffer[tau] = sum;
      runningSum += sum;
      yinBuffer[tau] = runningSum > 0 ? (yinBuffer[tau] * tau) / runningSum : 1;
    }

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

  // --- Resolve Target Note for Chromatic Section ---
  function resolveTarget(freq) {
    const preset = getPreset();

    if (preset) {
      if (state.lockedRing !== null && preset[state.lockedRing]) {
        const entry = preset[state.lockedRing];
        const targetFreq = midiToFreq(entry.midi);
        return {
          ring: entry.ring,
          midi: entry.midi,
          targetFreq,
          cents: centsBetween(freq, targetFreq),
          label: entry.name
        };
      }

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
      return {
        ring: best.ring,
        midi: best.midi,
        targetFreq,
        cents: centsBetween(freq, targetFreq),
        label: best.name
      };
    }

    const midi = Math.round(freqToMidiFloat(freq));
    const targetFreq = midiToFreq(midi);
    return {
      ring: 0,
      midi,
      targetFreq,
      cents: centsBetween(freq, targetFreq),
      label: formatMidiParts(midi).full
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
    const widthPct = Math.max(2, state.toleranceCents * 2);
    el.meterZoneIntune.style.width = `${widthPct}%`;
  }

  // --- String Selector Chips ---
  function renderStringChips() {
    const preset = getPreset();
    if (!preset) {
      el.stringSelector.classList.add('hidden');
      return;
    }

    el.stringSelector.classList.remove('hidden');
    el.unlockStringBtn.classList.toggle('hidden', state.lockedRing === null);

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
    updateReferenceTonePitch();
  }

  // --- Display Mode Layout ---
  function updateDisplayMode() {
    el.strobePanel.classList.toggle('hidden', state.displayMode === 'chromatic');
    el.chromaticPanel.classList.toggle('hidden', state.displayMode === 'strobe');
    if (state.displayMode !== 'chromatic') {
      resizeStrobeCanvas();
    }
  }

  function updateStrobeLegend() {
    if (state.strobeDirection === 'cw') {
      el.dirFlatLabel.textContent = '\u21BA CCW = FLAT';
      el.dirSharpLabel.textContent = 'CW = SHARP \u21BB';
    } else {
      el.dirFlatLabel.textContent = 'CW = FLAT \u21BB';
      el.dirSharpLabel.textContent = '\u21BA CCW = SHARP';
    }
  }

  // --- Canvas Sizing ---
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

    const maxR = size * 0.455;
    const minInnerR = size * 0.14;
    const totalSpan = maxR - minInnerR;
    const gap = Math.max(2.5, size * 0.0085);
    const thickness = (totalSpan - gap * 5) / 6;

    ringGeom = [];
    for (let i = 0; i < RING_COUNT; i++) {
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

  // --- Render True Optical 6-Ring Stroboscopic Disc ---
  function renderStrobeCanvas() {
    const ctx = strobeCtx;
    const size = canvasSize;
    const cx = size / 2;
    const cy = size / 2;
    const isDark = state.theme === 'dark';
    const preset = getPreset();

    ctx.clearRect(0, 0, size, size);

    // Subtle backing disc
    ctx.beginPath();
    ctx.arc(cx, cy, size * 0.478, 0, Math.PI * 2);
    ctx.fillStyle = isDark ? 'rgba(10, 13, 20, 0.94)' : 'rgba(226, 232, 240, 0.88)';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.12)';
    ctx.stroke();

    // Update offscreen polar ImageData directly from raw optical phase bins
    const data = offImgData.data;
    const baseR = isDark ? 19 : 210;
    const baseG = isDark ? 24 : 218;
    const baseB = isDark ? 36 : 229;

    // Bright cyan strobe illumination (matches nome accent)
    const brightR = isDark ? 0 : 2;
    const brightG = isDark ? 242 : 132;
    const brightB = isDark ? 254 : 199;

    // Per-ring highlight (emerald tint on ring only if user toggled lock or chromatic confirms in tune)
    const ringIntensity = new Float32Array(RING_COUNT * STROBE_BINS);
    const ringHasWave = new Uint8Array(RING_COUNT);
    const contrast = 5.5; // Maps raw boosted amplitude cleanly onto neon-bright contrast
    const visualFloor = 0.01; // Suppresses tiny sub-1% residual haze on dark OLEDs

    for (let k = 0; k < RING_COUNT; k++) {
      const offset = k * STROBE_BINS;
      let peak = 0;
      for (let b = 0; b < STROBE_BINS; b++) {
        const v = state.displayBins[offset + b];
        if (v > peak) peak = v;
        const pos = Math.max(0, v - visualFloor);
        ringIntensity[offset + b] = Math.tanh(pos * contrast);
      }
      if (peak > 0.04) ringHasWave[k] = 1;
    }

    const totalPx = LUT_SIZE * LUT_SIZE;
    for (let i = 0; i < totalPx; i++) {
      const k = lutRing[i];
      const p = i * 4;
      if (k === -1) {
        data[p + 3] = 0;
        continue;
      }

      const lum = ringIntensity[k * STROBE_BINS + lutBin[i]];
      const cov = lutEdge[i];

      // Mix dark ring background -> blazing bright standing-wave bar
      data[p] = (baseR + (brightR - baseR) * lum) | 0;
      data[p + 1] = (baseG + (brightG - baseG) * lum) | 0;
      data[p + 2] = (baseB + (brightB - baseB) * lum) | 0;
      data[p + 3] = (235 * cov) | 0;
    }

    offCtx.putImageData(offImgData, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(offscreenCanvas, 0, 0, size, size);

    // Draw crisp concentric ring hairlines & 6 o'clock note badges
    for (let k = 0; k < RING_COUNT; k++) {
      const g = ringGeom[k];
      if (!g) continue;

      const isLocked = preset && state.lockedRing === k;
      const isTuned = preset && state.tunedStrings.has(k);

      ctx.beginPath();
      ctx.arc(cx, cy, g.outerR, 0, Math.PI * 2);
      ctx.lineWidth = isLocked ? 2 : 1;
      ctx.strokeStyle = isLocked
        ? (isDark ? '#4facfe' : '#2563eb')
        : ringHasWave[k]
        ? (isDark ? 'rgba(0, 242, 254, 0.35)' : 'rgba(2, 132, 199, 0.35)')
        : isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.1)';
      ctx.stroke();

      // Ring note label pill at 6 o'clock
      if (preset && preset[k]) {
        const labelY = cy + g.midR;
        const badgeR = Math.max(7.5, g.thickness * 0.45);
        ctx.beginPath();
        ctx.arc(cx, labelY, badgeR, 0, Math.PI * 2);
        ctx.fillStyle = isLocked
          ? (isDark ? '#4facfe' : '#2563eb')
          : isDark ? '#0f1420' : '#ffffff';
        ctx.fill();
        ctx.lineWidth = 1.25;
        ctx.strokeStyle = isLocked
          ? (isDark ? '#4facfe' : '#2563eb')
          : isTuned
          ? (isDark ? '#38ef7d' : '#059669')
          : ringHasWave[k]
          ? (isDark ? '#00f2fe' : '#0284c7')
          : (isDark ? 'rgba(255, 255, 255, 0.2)' : 'rgba(15, 23, 42, 0.2)');
        ctx.stroke();

        ctx.fillStyle = isLocked
          ? (isDark ? '#04101e' : '#ffffff')
          : isTuned
          ? (isDark ? '#38ef7d' : '#059669')
          : isDark ? '#e2e8f0' : '#0f172a';
        ctx.font = `700 ${Math.max(9, Math.round(badgeR * 1.18))}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(preset[k].label, cx, labelY + 0.5);
      }
    }

    // Center hub
    const hubR = ringGeom[5] ? Math.max(18, ringGeom[5].innerR - 4) : 28;
    ctx.beginPath();
    ctx.arc(cx, cy, hubR, 0, Math.PI * 2);
    ctx.fillStyle = isDark ? '#131722' : '#ffffff';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = state.isListening
      ? (isDark ? 'rgba(0, 242, 254, 0.4)' : 'rgba(2, 132, 199, 0.4)')
      : isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.12)';
    ctx.stroke();

    if (state.tuningMode === 'chromatic') {
      const midi = state.hasSignal && state.activeMidi !== null
        ? state.activeMidi
        : Math.round(freqToMidiFloat(state.chromaticTargetFreq));
      const parts = formatMidiParts(midi);
      ctx.fillStyle = state.hasSignal ? (isDark ? '#00f2fe' : '#0284c7') : (isDark ? '#6b7280' : '#64748b');
      ctx.font = `800 ${Math.round(hubR * 0.62)}px "JetBrains Mono", monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(parts.letter + parts.accidental, cx, cy - hubR * 0.12);
      ctx.fillStyle = isDark ? '#9ca3af' : '#475569';
      ctx.font = `600 ${Math.max(7, Math.round(hubR * 0.22))}px "JetBrains Mono", monospace`;
      ctx.fillText(`${state.chromaticTargetFreq.toFixed(0)} Hz`, cx, cy + hubR * 0.36);
    } else {
      ctx.fillStyle = isDark ? '#9ca3af' : '#475569';
      ctx.font = `700 ${Math.max(8, Math.round(hubR * 0.28))}px "JetBrains Mono", monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(
        state.lockedRing !== null && preset ? preset[state.lockedRing].name : 'OPTICAL',
        cx,
        cy - hubR * 0.12
      );
      ctx.font = `600 ${Math.max(7, Math.round(hubR * 0.21))}px "JetBrains Mono", monospace`;
      ctx.fillText('STROBE', cx, cy + hubR * 0.26);
    }

    // Fixed 12 o'clock alignment reticle triangle
    const retY = cy - size * 0.478;
    const triHalf = 6;
    ctx.beginPath();
    ctx.moveTo(cx, retY + 9);
    ctx.lineTo(cx - triHalf, retY - 2);
    ctx.lineTo(cx + triHalf, retY - 2);
    ctx.closePath();
    ctx.fillStyle = isDark ? '#00f2fe' : '#0284c7';
    ctx.fill();
  }

  // Handle tap directly on a concentric ring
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
    if (dist < ringGeom[5].innerR && state.lockedRing !== null) {
      toggleLockRing(state.lockedRing);
    }
  }

  // --- Update Chromatic Readouts ---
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

    const preset = getPreset();
    const lockTag = preset && state.lockedRing !== null ? 'Locked' : 'Target';
    const label = preset && preset[state.activeRing]
      ? preset[state.activeRing].name
      : `${state.activeNoteText}${state.activeNoteAcc}${state.activeOctave}`;
    el.targetReadout.textContent = `${lockTag}: ${label} (${state.targetFreq.toFixed(2)} Hz)`;

    const clamped = Math.max(-50, Math.min(50, cents));
    el.meterNeedle.style.left = `${50 + clamped}%`;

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

      if (preset) {
        const now = performance.now();
        if (state.inTuneHoldRing !== state.activeRing) {
          state.inTuneHoldRing = state.activeRing;
          state.inTuneHoldStart = now;
        } else if (now - state.inTuneHoldStart >= 450) {
          state.tunedStrings.add(state.activeRing);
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

  // --- Main Render & Chromatic Processing Loop ---
  function renderFrame(timestamp) {
    if (!state.lastFrameTime) state.lastFrameTime = timestamp;
    const dt = Math.min(0.05, Math.max(0.001, (timestamp - state.lastFrameTime) / 1000));
    state.lastFrameTime = timestamp;

    // 1. Chromatic YIN processing (boosted mic branch)
    if (state.isListening && analyser && timeBuffer && audioCtx) {
      analyser.getFloatTimeDomainData(timeBuffer);
      const res = detectPitchYIN(timeBuffer, audioCtx.sampleRate);
      state.inputDb = res.db;

      const levelPct = Math.max(0, Math.min(100, ((res.db + 70) / 64) * 100));
      el.levelFill.style.width = `${levelPct.toFixed(1)}%`;
      el.levelDb.textContent = res.db > -90 ? `${Math.round(res.db)} dB` : '-- dB';

      if (res.freq > 0 && res.confidence >= 0.72) {
        const midiFloat = freqToMidiFloat(res.freq);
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
        state.signalHoldTimer = 0.3;
        state.detectedFreq = stableFreq;
        state.confidence = res.confidence;
        state.targetFreq = target.targetFreq;
        state.activeRing = target.ring;
        state.activeMidi = target.midi;

        // In Chromatic mode, steer the raw optical strobe target frequency to match the detected note
        if (state.tuningMode === 'chromatic') {
          if (Math.abs(target.targetFreq - state.chromaticTargetFreq) > 0.5) {
            state.chromaticTargetFreq = target.targetFreq;
            syncStrobeFreqs();
          }
        }

        const alpha = firstSignal || Math.abs(target.cents - prevCents) > 12 ? 0.55 : 0.22;
        state.smoothCents = prevCents + (target.cents - prevCents) * alpha;

        const parts = formatMidiParts(target.midi);
        state.activeNoteText = parts.letter;
        state.activeNoteAcc = parts.accidental;
        state.activeOctave = parts.octave;

        updateActiveReadout();
      } else if (state.hasSignal) {
        state.signalHoldTimer -= dt;
        if (state.signalHoldTimer <= 0) {
          state.hasSignal = false;
          state.confidence = 0;
          state.inTuneHoldRing = -1;
          state.inTuneHoldStart = 0;
          el.freqDisplay.textContent = '---.-- Hz';
          resetReadoutDisplay();
        }
      }
    }

    // 2. Smoothly copy latest raw optical strobe bins (no filtering/locking — pure standing wave!)
    const blend = 1 - Math.exp(-38 * dt);
    const totalBins = RING_COUNT * STROBE_BINS;
    for (let i = 0; i < totalBins; i++) {
      state.displayBins[i] += (state.strobeBins[i] - state.displayBins[i]) * blend;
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

  // --- Theme & Mic Gain UI Helpers ---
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

  function applyMicGain(gain) {
    const g = Math.max(1, Math.min(40, Math.round(gain)));
    state.micGain = g;
    el.micGainSlider.value = String(g);
    el.micGainVal.textContent = `${g}x (+${gainToDb(g).toFixed(1)} dB)`;
    el.diagGain.textContent = `${g}x`;
    if (micGainNode && audioCtx) {
      micGainNode.gain.setTargetAtTime(g, audioCtx.currentTime, 0.02);
    }
    localStorage.setItem('tuner_mic_gain', String(g));
  }

  // --- Event Listeners ---
  function setupEventListeners() {
    el.micBtn.addEventListener('click', () => {
      if (state.isListening) stopMicrophone();
      else startMicrophone();
    });

    window.addEventListener('keydown', (e) => {
      const tag = e.target && e.target.tagName;
      if (e.code === 'Space' && tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'BUTTON' && tag !== 'TEXTAREA') {
        e.preventDefault();
        el.micBtn.click();
      } else if (e.code === 'Escape' && !el.infoModal.classList.contains('hidden')) {
        el.infoModal.classList.add('hidden');
      }
    });

    el.themeToggleBtn.addEventListener('click', () => {
      const next = state.theme === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      localStorage.setItem('tuner_theme', next);
    });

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
          el.modeSubtext.textContent = 'All 12 notes · 6-ring optical strobe';
        }

        renderStringChips();
        resetReadoutDisplay();
        syncStrobeFreqs();
        if (strobeWorkletNode && strobeWorkletNode.port) {
          strobeWorkletNode.port.postMessage({ type: 'reset' });
        }
        state.strobeBins.fill(0);
        updateReferenceTonePitch();
      });
    });

    el.unlockStringBtn.addEventListener('click', () => {
      state.lockedRing = null;
      resetReadoutDisplay();
      updateReferenceTonePitch();
    });

    el.strobeCanvas.addEventListener('click', handleCanvasTap);

    el.drawerToggleBtn.addEventListener('click', () => {
      const expanded = el.drawerToggleBtn.getAttribute('aria-expanded') === 'true';
      el.drawerToggleBtn.setAttribute('aria-expanded', String(!expanded));
      el.drawerContent.classList.toggle('hidden', expanded);
    });

    // Mic Gain Boost
    el.micGainSlider.addEventListener('input', (e) => {
      applyMicGain(parseInt(e.target.value, 10));
    });

    // Strobe persistence decay time
    el.strobePersistSelect.addEventListener('change', (e) => {
      state.strobeTau = parseFloat(e.target.value) || 0.32;
      syncStrobeTau();
      localStorage.setItem('tuner_strobe_tau', String(state.strobeTau));
    });

    // Strobe spin direction (recomputes polar LUT immediately)
    el.strobeDirSelect.addEventListener('change', (e) => {
      state.strobeDirection = e.target.value;
      buildPolarLUT();
      updateStrobeLegend();
      localStorage.setItem('tuner_strobe_dir', state.strobeDirection);
    });

    // Reference pitch A4
    const setA4 = (hz) => {
      state.a4Freq = Math.max(415, Math.min(466, Math.round(hz)));
      el.a4Val.textContent = String(state.a4Freq);
      el.diagA4.textContent = `${state.a4Freq} Hz`;
      localStorage.setItem('tuner_a4', String(state.a4Freq));
      syncStrobeFreqs();
      updateReferenceTonePitch();
    };
    el.a4Minus1.addEventListener('click', () => setA4(state.a4Freq - 1));
    el.a4Plus1.addEventListener('click', () => setA4(state.a4Freq + 1));
    el.a4Reset.addEventListener('click', () => setA4(440));

    el.toleranceSelect.addEventListener('change', (e) => {
      state.toleranceCents = parseFloat(e.target.value) || 3;
      updateToleranceZone();
    });

    el.gateSlider.addEventListener('input', (e) => {
      state.gateDb = parseInt(e.target.value, 10);
      el.gateValText.textContent = `${state.gateDb} dB (post-gain)`;
    });

    el.rawMicToggle.addEventListener('change', async (e) => {
      state.rawMic = e.target.checked;
      if (state.isListening) {
        stopMicrophone();
        await startMicrophone();
      }
    });

    el.refToneBtn.addEventListener('click', () => {
      if (state.tonePlaying) {
        stopReferenceTone();
      } else {
        if (state.isListening) stopMicrophone();
        startReferenceTone();
      }
    });

    el.infoModalBtn.addEventListener('click', () => el.infoModal.classList.remove('hidden'));
    el.closeModalBtn.addEventListener('click', () => el.infoModal.classList.add('hidden'));
    el.modalOkBtn.addEventListener('click', () => el.infoModal.classList.add('hidden'));
    el.infoModal.addEventListener('click', (e) => {
      if (e.target === el.infoModal) el.infoModal.classList.add('hidden');
    });

    window.addEventListener('resize', resizeStrobeCanvas);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.isListening) {
        if (audioCtx && audioCtx.state === 'suspended') {
          audioCtx.resume().catch(() => {});
        }
        requestWakeLock();
      }
    });

    window.addEventListener('pagehide', () => {
      if (state.isListening) stopMicrophone();
      if (state.tonePlaying) stopReferenceTone();
    });
  }

  // --- Initialization ---
  function init() {
    const savedTheme = localStorage.getItem('tuner_theme');
    if (savedTheme) applyTheme(savedTheme);

    const savedA4 = parseInt(localStorage.getItem('tuner_a4'), 10);
    if (Number.isFinite(savedA4) && savedA4 >= 415 && savedA4 <= 466) {
      state.a4Freq = savedA4;
      el.a4Val.textContent = String(savedA4);
      el.diagA4.textContent = `${savedA4} Hz`;
    }

    const savedGain = parseInt(localStorage.getItem('tuner_mic_gain'), 10);
    if (Number.isFinite(savedGain) && savedGain >= 1 && savedGain <= 40) {
      applyMicGain(savedGain);
    } else {
      applyMicGain(12);
    }

    const savedTau = parseFloat(localStorage.getItem('tuner_strobe_tau'));
    if (Number.isFinite(savedTau) && savedTau >= 0.1 && savedTau <= 1.0) {
      state.strobeTau = savedTau;
      el.strobePersistSelect.value = String(savedTau);
    }

    const savedDir = localStorage.getItem('tuner_strobe_dir');
    if (savedDir === 'cw' || savedDir === 'ccw') {
      state.strobeDirection = savedDir;
      el.strobeDirSelect.value = savedDir;
    }

    buildPolarLUT();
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
