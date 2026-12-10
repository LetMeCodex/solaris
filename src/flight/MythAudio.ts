/**
 * Procedural WebAudio synthesizer for `Myth × Machine · Legend` (`myth_sovereign`),
 * inspired by Valorant Ultra-tier audio signatures (Singularity, Prelude to Chaos,
 * Reaver, and Kuronami).
 *
 * Works both attached to `JetAudio`'s shared `AudioContext` + `master` bus (in-flight)
 * and standalone with lazy user-gesture `AudioContext` initialization (in HangarStudio).
 * All noise buffers are cached once per context; every transient node disconnects cleanly
 * on completion and never throws in headless, SSR, or suspended-audio environments.
 */

const TIER_BELL_HZ = [554.37, 659.25, 830.61, 987.77, 1108.73] as const; // C#5, E5, G#5, B5, C#6
const FIFTH_RATIO = 1.498307; // equal-temperament perfect fifth (2^(7/12))

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function safeDisconnect(node: AudioNode | null | undefined): void {
  if (!node) return;
  try {
    node.disconnect();
  } catch {
    // Already disconnected or context closed
  }
}

export class MythAudioSynth {
  public muted = false;

  private ctx: AudioContext | null = null;
  private ownsContext = false;
  private bus: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private whiteBuf: AudioBuffer | null = null;
  private pinkBuf: AudioBuffer | null = null;

  // Built-in cooldown guards (AudioContext time in seconds) so rapid triggers never stack or clip
  private lastArcAt = -10;
  private lastHitAt = -10;
  private lastShockAt = -10;
  private lastAwakenAt = -10;

  constructor(ctx?: AudioContext | null, destination?: AudioNode | null) {
    if (ctx && destination) {
      this.attach(ctx, destination);
    }
  }

  /** Attach to an existing AudioContext & master bus (e.g. JetAudio). */
  public attach(ctx: AudioContext, destination: AudioNode): void {
    if (this.ctx === ctx && this.bus) return;
    this.releaseOwned();
    this.ctx = ctx;
    this.ownsContext = false;
    try {
      const bus = ctx.createGain();
      bus.gain.value = this.muted ? 0 : 0.88;
      bus.connect(destination);
      this.bus = bus;
      this.ensureBuffers(ctx);
    } catch {
      this.bus = null;
    }
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.ctx && this.bus) {
      try {
        this.bus.gain.setTargetAtTime(muted ? 0 : 0.88, this.ctx.currentTime, 0.02);
      } catch {
        // Ignore if context is closed
      }
    }
  }

  /** Lazily acquires or resumes an AudioContext for standalone usage (HangarStudio). */
  private ensureReady(): AudioContext | null {
    if (this.muted) return null;
    if (!this.ctx) {
      if (typeof window === 'undefined') return null;
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return null;
      try {
        const ctx = new Ctx();
        const bus = ctx.createGain();
        bus.gain.value = 0.85;
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -4;
        limiter.knee.value = 6;
        limiter.ratio.value = 16;
        limiter.attack.value = 0.002;
        limiter.release.value = 0.12;
        bus.connect(limiter);
        limiter.connect(ctx.destination);
        this.ctx = ctx;
        this.ownsContext = true;
        this.bus = bus;
        this.limiter = limiter;
        this.ensureBuffers(ctx);
      } catch {
        return null;
      }
    }

    const ctx = this.ctx;
    if (!ctx || !this.bus) return null;
    if (ctx.state === 'closed') return null;
    if (ctx.state === 'suspended') {
      try {
        void ctx.resume().catch(() => undefined);
      } catch {
        return null;
      }
    }
    try {
      this.bus.gain.setTargetAtTime(this.muted ? 0 : 0.88, ctx.currentTime, 0.015);
    } catch {
      // Ignore transient scheduling errors
    }
    return ctx;
  }

  private ensureBuffers(ctx: AudioContext): void {
    if (this.whiteBuf && this.pinkBuf) return;
    const sampleRate = ctx.sampleRate || 44100;
    const len = Math.max(1024, Math.floor(sampleRate * 2.0));

    const white = ctx.createBuffer(1, len, sampleRate);
    const wd = white.getChannelData(0);
    for (let i = 0; i < len; i++) {
      wd[i] = Math.random() * 2 - 1;
    }
    this.whiteBuf = white;

    const pink = ctx.createBuffer(1, len, sampleRate);
    const pd = pink.getChannelData(0);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.99765 * b0 + w * 0.099046;
      b1 = 0.963 * b1 + w * 0.2965164;
      b2 = 0.57 * b2 + w * 1.0526913;
      pd[i] = clamp((b0 + b1 + b2 + w * 0.1848) * 0.22, -1, 1);
    }
    this.pinkBuf = pink;
  }

  /** Connects `source` into the synth bus with optional stereo panning (Safari/headless safe). */
  private routeToBus(ctx: AudioContext, source: AudioNode, pan: number): AudioNode | null {
    if (!this.bus) return null;
    const p = clamp(pan, -1, 1);
    if (Math.abs(p) > 0.01 && typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.value = p;
      source.connect(panner);
      panner.connect(this.bus);
      return panner;
    }
    source.connect(this.bus);
    return null;
  }

  /**
   * 2-operator Reaver-inspired metallic crystalline FM bell partial.
   * Modulator index collapses rapidly after the attack so the strike shimmers like
   * forged celestial alloy before blooming into pure glass overtones.
   */
  private spawnCrystallineBell(
    ctx: AudioContext,
    startTime: number,
    freqHz: number,
    peakGain: number,
    durationSec: number,
    pan = 0,
    metalRatio = 2.756,
    metalIndex = 1.65,
  ): void {
    const carrier = ctx.createOscillator();
    carrier.type = 'sine';
    carrier.frequency.setValueAtTime(freqHz, startTime);

    const mod = ctx.createOscillator();
    mod.type = 'sine';
    mod.frequency.setValueAtTime(freqHz * metalRatio, startTime);

    const modGain = ctx.createGain();
    const modPeak = freqHz * metalIndex;
    modGain.gain.setValueAtTime(Math.max(0.01, modPeak), startTime);
    modGain.gain.exponentialRampToValueAtTime(Math.max(0.01, freqHz * 0.04), startTime + Math.min(0.24, durationSec * 0.35));

    // Secondary airy shimmer harmonic an octave up (+5 cents detune)
    const shimmer = ctx.createOscillator();
    shimmer.type = 'triangle';
    shimmer.frequency.setValueAtTime(freqHz * 2.0, startTime);
    shimmer.detune.setValueAtTime(5.5, startTime);
    const shimmerGain = ctx.createGain();
    shimmerGain.gain.setValueAtTime(0.0001, startTime);
    shimmerGain.gain.linearRampToValueAtTime(peakGain * 0.24, startTime + 0.014);
    shimmerGain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec * 0.72);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(Math.max(0.0002, peakGain), startTime + 0.007);
    env.gain.exponentialRampToValueAtTime(Math.max(0.0001, peakGain * 0.34), startTime + durationSec * 0.28);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

    mod.connect(modGain);
    modGain.connect(carrier.frequency);
    carrier.connect(env);
    shimmer.connect(shimmerGain);
    shimmerGain.connect(env);
    const panner = this.routeToBus(ctx, env, pan);

    const stopAt = startTime + durationSec + 0.04;
    carrier.start(startTime);
    mod.start(startTime);
    shimmer.start(startTime);
    carrier.stop(stopAt);
    mod.stop(stopAt);
    shimmer.stop(stopAt);

    carrier.onended = () => {
      safeDisconnect(carrier);
      safeDisconnect(mod);
      safeDisconnect(modGain);
      safeDisconnect(shimmer);
      safeDisconnect(shimmerGain);
      safeDisconnect(env);
      safeDisconnect(panner);
    };
  }

  /** Schedules a single sharp stereo electrostatic noise snap (high-Q discharge). */
  private spawnNoiseSnap(
    ctx: AudioContext,
    startTime: number,
    freqHz: number,
    q: number,
    peakGain: number,
    decaySec: number,
    pan: number,
    usePink = false,
  ): void {
    const buf = usePink ? this.pinkBuf : this.whiteBuf;
    if (!buf) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(freqHz, startTime);
    bp.Q.setValueAtTime(q, startTime);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, startTime);
    g.gain.linearRampToValueAtTime(Math.max(0.0002, peakGain), startTime + 0.0025);
    g.gain.exponentialRampToValueAtTime(0.0001, startTime + decaySec);

    src.connect(bp);
    bp.connect(g);
    const panner = this.routeToBus(ctx, g, pan);

    const offset = Math.random() * Math.max(0.1, buf.duration - decaySec - 0.08);
    src.start(startTime, offset);
    src.stop(startTime + decaySec + 0.03);

    src.onended = () => {
      safeDisconnect(src);
      safeDisconnect(bp);
      safeDisconnect(g);
      safeDisconnect(panner);
    };
  }

  /**
   * 2.4 s choreographed multi-stage Sovereign Awaken Ritual synth:
   *  - 0.00–0.45s: Singularity sub-bass implosion vacuum (64 -> 26 Hz + reverse air suction)
   *  - 0.45–1.35s: Prelude-to-Chaos plasma coil harmonic whine (165 -> 660 Hz resonant sweep)
   *  - 1.35–1.95s: Multi-tap stereo electrostatic lightning discharge + mid thunder crack
   *  - 1.40–2.40s: Reaver-inspired crystalline metallic Sovereign chord (C#5 + G#5 + D#6)
   */
  public playAwakenRitual(): void {
    const ctx = this.ensureReady();
    if (!ctx || !this.bus) return;
    const t0 = ctx.currentTime + 0.005;
    if (t0 - this.lastAwakenAt < 0.35) return;
    this.lastAwakenAt = t0;

    try {
      // --- Stage 1 (0.00–0.45s): Singularity sub-bass implosion vacuum ---
      const subSine = ctx.createOscillator();
      subSine.type = 'sine';
      subSine.frequency.setValueAtTime(64, t0);
      subSine.frequency.exponentialRampToValueAtTime(26, t0 + 0.44);

      const subTri = ctx.createOscillator();
      subTri.type = 'triangle';
      subTri.frequency.setValueAtTime(128, t0);
      subTri.frequency.exponentialRampToValueAtTime(52, t0 + 0.44);

      const subLp = ctx.createBiquadFilter();
      subLp.type = 'lowpass';
      subLp.frequency.setValueAtTime(210, t0);
      subLp.frequency.exponentialRampToValueAtTime(75, t0 + 0.44);

      const subGain = ctx.createGain();
      subGain.gain.setValueAtTime(0.0001, t0);
      subGain.gain.linearRampToValueAtTime(0.52, t0 + 0.14);
      subGain.gain.linearRampToValueAtTime(0.62, t0 + 0.42);
      subGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.47);

      subSine.connect(subLp);
      subTri.connect(subLp);
      subLp.connect(subGain);
      subGain.connect(this.bus);
      subSine.start(t0);
      subTri.start(t0);
      subSine.stop(t0 + 0.50);
      subTri.stop(t0 + 0.50);
      subSine.onended = () => {
        safeDisconnect(subSine);
        safeDisconnect(subTri);
        safeDisconnect(subLp);
        safeDisconnect(subGain);
      };

      // Reverse-envelope filtered air suction building cleanly to t0 + 0.44s then snapping shut
      if (this.pinkBuf) {
        const vacSrc = ctx.createBufferSource();
        vacSrc.buffer = this.pinkBuf;
        const vacBp = ctx.createBiquadFilter();
        vacBp.type = 'bandpass';
        vacBp.Q.setValueAtTime(2.6, t0);
        vacBp.frequency.setValueAtTime(260, t0);
        vacBp.frequency.exponentialRampToValueAtTime(2650, t0 + 0.44);

        const vacGain = ctx.createGain();
        vacGain.gain.setValueAtTime(0.0005, t0);
        vacGain.gain.exponentialRampToValueAtTime(0.08, t0 + 0.24);
        vacGain.gain.exponentialRampToValueAtTime(0.36, t0 + 0.435);
        vacGain.gain.linearRampToValueAtTime(0.0001, t0 + 0.46);

        vacSrc.connect(vacBp);
        vacBp.connect(vacGain);
        vacGain.connect(this.bus);
        vacSrc.start(t0, Math.random() * 0.8);
        vacSrc.stop(t0 + 0.48);
        vacSrc.onended = () => {
          safeDisconnect(vacSrc);
          safeDisconnect(vacBp);
          safeDisconnect(vacGain);
        };
      }

      // --- Stage 2 (0.45–1.35s): Prelude-to-Chaos plasma coil harmonic whine ---
      const coilStart = t0 + 0.45;
      const coilEnd = t0 + 1.35;
      const coilSaw = ctx.createOscillator();
      coilSaw.type = 'sawtooth';
      coilSaw.frequency.setValueAtTime(165, coilStart);
      coilSaw.frequency.exponentialRampToValueAtTime(660, coilEnd);
      coilSaw.detune.setValueAtTime(-9, coilStart);

      const coilTri = ctx.createOscillator();
      coilTri.type = 'triangle';
      coilTri.frequency.setValueAtTime(165, coilStart);
      coilTri.frequency.exponentialRampToValueAtTime(660, coilEnd);
      coilTri.detune.setValueAtTime(9, coilStart);

      const coilFifth = ctx.createOscillator();
      coilFifth.type = 'sine';
      coilFifth.frequency.setValueAtTime(165 * FIFTH_RATIO, coilStart);
      coilFifth.frequency.exponentialRampToValueAtTime(660 * FIFTH_RATIO, coilEnd);

      const coilBp = ctx.createBiquadFilter();
      coilBp.type = 'bandpass';
      coilBp.Q.setValueAtTime(5.2, coilStart);
      coilBp.frequency.setValueAtTime(360, coilStart);
      coilBp.frequency.exponentialRampToValueAtTime(3400, coilEnd);

      const coilAmp = ctx.createGain();
      coilAmp.gain.setValueAtTime(0.0001, coilStart);
      coilAmp.gain.linearRampToValueAtTime(0.18, coilStart + 0.16);
      coilAmp.gain.exponentialRampToValueAtTime(0.36, coilEnd - 0.02);
      coilAmp.gain.linearRampToValueAtTime(0.0001, coilEnd + 0.03);

      // Subtle 24 Hz plasma flutter LFO modulating coil amplitude
      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.setValueAtTime(22, coilStart);
      lfo.frequency.linearRampToValueAtTime(36, coilEnd);
      const lfoDepth = ctx.createGain();
      lfoDepth.gain.setValueAtTime(0.045, coilStart);

      coilSaw.connect(coilBp);
      coilTri.connect(coilBp);
      coilFifth.connect(coilBp);
      coilBp.connect(coilAmp);
      lfo.connect(lfoDepth);
      lfoDepth.connect(coilAmp.gain);
      coilAmp.connect(this.bus);

      coilSaw.start(coilStart);
      coilTri.start(coilStart);
      coilFifth.start(coilStart);
      lfo.start(coilStart);
      coilSaw.stop(coilEnd + 0.05);
      coilTri.stop(coilEnd + 0.05);
      coilFifth.stop(coilEnd + 0.05);
      lfo.stop(coilEnd + 0.05);
      coilSaw.onended = () => {
        safeDisconnect(coilSaw);
        safeDisconnect(coilTri);
        safeDisconnect(coilFifth);
        safeDisconnect(coilBp);
        safeDisconnect(coilAmp);
        safeDisconnect(lfo);
        safeDisconnect(lfoDepth);
      };

      // --- Stage 3 (1.35–1.95s): Multi-tap stereo electrostatic lightning discharge burst ---
      const burstStart = t0 + 1.35;
      // Visceral discharge sub-drop impact
      const dropOsc = ctx.createOscillator();
      dropOsc.type = 'sine';
      dropOsc.frequency.setValueAtTime(68, burstStart);
      dropOsc.frequency.exponentialRampToValueAtTime(30, burstStart + 0.42);
      const dropGain = ctx.createGain();
      dropGain.gain.setValueAtTime(0.0001, burstStart);
      dropGain.gain.linearRampToValueAtTime(0.55, burstStart + 0.012);
      dropGain.gain.exponentialRampToValueAtTime(0.0001, burstStart + 0.55);
      dropOsc.connect(dropGain);
      dropGain.connect(this.bus);
      dropOsc.start(burstStart);
      dropOsc.stop(burstStart + 0.58);
      dropOsc.onended = () => {
        safeDisconnect(dropOsc);
        safeDisconnect(dropGain);
      };

      // 5 stereo-panned high-Q white-noise lightning snaps
      const taps: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
        [0.00, 5200, 5.5, 0.56, 0.055, -0.72],
        [0.045, 6800, 6.5, 0.48, 0.048, 0.68],
        [0.11, 3900, 4.8, 0.44, 0.075, -0.34],
        [0.19, 7400, 7.2, 0.36, 0.052, 0.80],
        [0.31, 4600, 5.0, 0.28, 0.090, -0.15],
      ];
      for (let i = 0; i < taps.length; i++) {
        const [dt, hz, q, amp, dec, pan] = taps[i];
        this.spawnNoiseSnap(ctx, burstStart + dt, hz, q, amp, dec, pan, false);
      }

      // Mid-range thunder crackle body (1.35 -> 1.95s)
      if (this.pinkBuf) {
        const thSrc = ctx.createBufferSource();
        thSrc.buffer = this.pinkBuf;
        const thBp = ctx.createBiquadFilter();
        thBp.type = 'bandpass';
        thBp.Q.setValueAtTime(1.1, burstStart);
        thBp.frequency.setValueAtTime(920, burstStart);
        thBp.frequency.exponentialRampToValueAtTime(190, burstStart + 0.58);

        const thGain = ctx.createGain();
        thGain.gain.setValueAtTime(0.0001, burstStart);
        thGain.gain.linearRampToValueAtTime(0.46, burstStart + 0.015);
        thGain.gain.exponentialRampToValueAtTime(0.14, burstStart + 0.20);
        thGain.gain.exponentialRampToValueAtTime(0.0001, burstStart + 0.60);

        thSrc.connect(thBp);
        thBp.connect(thGain);
        thGain.connect(this.bus);
        thSrc.start(burstStart, Math.random() * 0.7);
        thSrc.stop(burstStart + 0.63);
        thSrc.onended = () => {
          safeDisconnect(thSrc);
          safeDisconnect(thBp);
          safeDisconnect(thGain);
        };
      }

      // --- Stage 4 (1.40–2.40s): Lush Reaver-inspired crystalline metallic Sovereign chord ---
      const chordT = t0 + 1.40;
      this.spawnCrystallineBell(ctx, chordT, 554.37, 0.24, 1.00, -0.26, 2.756, 1.85);       // C#5
      this.spawnCrystallineBell(ctx, chordT + 0.03, 830.61, 0.21, 0.97, 0.26, 2.98, 1.60);  // G#5
      this.spawnCrystallineBell(ctx, chordT + 0.065, 1244.51, 0.16, 0.93, 0.0, 2.50, 1.40); // D#6
    } catch {
      // Never throw on WebAudio edge cases
    }
  }

  /**
   * Valorant-inspired escalating hitmarker / kill-chime (`tier` clamped `1..5`):
   *  - Crisp 18 ms transient impact click (sharp resonant highpass click + tactile snap)
   *  - Escalating crystalline bell:
   *      1 (SPARK): C#5 (554.37 Hz)
   *      2 (SURGE): E5 (659.25 Hz)
   *      3 (TEMPEST): G#5 (830.61 Hz)
   *      4 (SOVEREIGN): B5 (987.77 Hz) + shimmering fifth
   *      5 (OVERLOAD): C#6 (1108.73 Hz) + deep sub-bass thunder gong (55 Hz + metallic shimmer)
   */
  public playHitmarker(tier = 1): void {
    const ctx = this.ensureReady();
    if (!ctx || !this.bus) return;
    const t0 = ctx.currentTime + 0.002;
    if (t0 - this.lastHitAt < 0.055) return;
    this.lastHitAt = t0;

    const clampedTier = Math.round(clamp(tier, 1, 5));
    const noteHz = TIER_BELL_HZ[clampedTier - 1];

    try {
      // 1. Crisp 18 ms transient impact click (sharp highpass noise + tactile woody/metallic punch)
      if (this.whiteBuf) {
        const clickSrc = ctx.createBufferSource();
        clickSrc.buffer = this.whiteBuf;
        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.setValueAtTime(4200, t0);
        hp.Q.setValueAtTime(1.8, t0);

        const cg = ctx.createGain();
        cg.gain.setValueAtTime(0.0001, t0);
        cg.gain.linearRampToValueAtTime(0.36 + clampedTier * 0.025, t0 + 0.0015);
        cg.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.017);

        clickSrc.connect(hp);
        hp.connect(cg);
        cg.connect(this.bus);
        clickSrc.start(t0, Math.random() * 1.2);
        clickSrc.stop(t0 + 0.025);
        clickSrc.onended = () => {
          safeDisconnect(clickSrc);
          safeDisconnect(hp);
          safeDisconnect(cg);
        };
      }

      const tickOsc = ctx.createOscillator();
      tickOsc.type = 'triangle';
      tickOsc.frequency.setValueAtTime(1540 + clampedTier * 110, t0);
      tickOsc.frequency.exponentialRampToValueAtTime(420, t0 + 0.018);
      const tickGain = ctx.createGain();
      tickGain.gain.setValueAtTime(0.0001, t0);
      tickGain.gain.linearRampToValueAtTime(0.32, t0 + 0.0015);
      tickGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.018);
      tickOsc.connect(tickGain);
      tickGain.connect(this.bus);
      tickOsc.start(t0);
      tickOsc.stop(t0 + 0.024);
      tickOsc.onended = () => {
        safeDisconnect(tickOsc);
        safeDisconnect(tickGain);
      };

      // 2. Escalating crystalline bell chime
      const bellDur = 0.36 + clampedTier * 0.09;
      const bellGain = 0.21 + clampedTier * 0.02;
      this.spawnCrystallineBell(ctx, t0 + 0.008, noteHz, bellGain, bellDur, 0, 2.756, 1.35 + clampedTier * 0.14);

      // Tier 3+: subtle upper harmonic glint
      if (clampedTier === 3) {
        this.spawnCrystallineBell(ctx, t0 + 0.024, noteHz * 1.5, 0.085, 0.42, 0.18, 2.4, 0.9);
      }

      // Tier 4 (SOVEREIGN): shimmering crystalline fifth
      if (clampedTier === 4) {
        this.spawnCrystallineBell(ctx, t0 + 0.026, noteHz * FIFTH_RATIO, 0.16, 0.62, 0.24, 2.9, 1.5);
        this.spawnCrystallineBell(ctx, t0 + 0.014, noteHz * 0.5, 0.12, 0.55, -0.22, 2.0, 0.8);
      }

      // Tier 5 (OVERLOAD): C#6 crystalline crown + deep 55 Hz sub-bass thunder gong + shimmer!
      if (clampedTier === 5) {
        this.spawnCrystallineBell(ctx, t0 + 0.025, 1661.22, 0.16, 0.92, 0.28, 2.95, 1.65); // G#6
        this.spawnCrystallineBell(ctx, t0 + 0.012, 554.37, 0.18, 0.95, -0.26, 2.756, 1.45); // C#5 octave base

        // Deep 55 Hz sub-bass thunder gong
        const gongSub = ctx.createOscillator();
        gongSub.type = 'sine';
        gongSub.frequency.setValueAtTime(58, t0 + 0.01);
        gongSub.frequency.exponentialRampToValueAtTime(55, t0 + 0.16);
        gongSub.frequency.exponentialRampToValueAtTime(48, t0 + 1.20);

        const gongMetal = ctx.createOscillator();
        gongMetal.type = 'triangle';
        gongMetal.frequency.setValueAtTime(164.81, t0 + 0.01); // metallic third/overtone
        const gongMod = ctx.createOscillator();
        gongMod.type = 'sine';
        gongMod.frequency.setValueAtTime(232.0, t0 + 0.01);
        const gongModGain = ctx.createGain();
        gongModGain.gain.setValueAtTime(125, t0 + 0.01);
        gongModGain.gain.exponentialRampToValueAtTime(8, t0 + 0.85);
        gongMod.connect(gongModGain);
        gongModGain.connect(gongMetal.frequency);

        const gongGain = ctx.createGain();
        gongGain.gain.setValueAtTime(0.0001, t0 + 0.01);
        gongGain.gain.linearRampToValueAtTime(0.50, t0 + 0.028);
        gongGain.gain.exponentialRampToValueAtTime(0.18, t0 + 0.42);
        gongGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 1.25);

        const gongMetalGain = ctx.createGain();
        gongMetalGain.gain.setValueAtTime(0.0001, t0 + 0.01);
        gongMetalGain.gain.linearRampToValueAtTime(0.15, t0 + 0.032);
        gongMetalGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.95);

        gongSub.connect(gongGain);
        gongMetal.connect(gongMetalGain);
        gongMetalGain.connect(this.bus);
        gongGain.connect(this.bus);

        gongSub.start(t0 + 0.01);
        gongMetal.start(t0 + 0.01);
        gongMod.start(t0 + 0.01);
        gongSub.stop(t0 + 1.30);
        gongMetal.stop(t0 + 1.00);
        gongMod.stop(t0 + 1.00);
        gongSub.onended = () => {
          safeDisconnect(gongSub);
          safeDisconnect(gongMetal);
          safeDisconnect(gongMod);
          safeDisconnect(gongModGain);
          safeDisconnect(gongGain);
          safeDisconnect(gongMetalGain);
        };

        // Subtle thunder crackle bloom behind Tier 5 gong
        this.spawnNoiseSnap(ctx, t0 + 0.02, 540, 1.3, 0.24, 0.55, 0, true);
      }
    } catch {
      // Safe no-op on WebAudio edge cases
    }
  }

  /**
   * 0.12 s inward void vacuum pull -> explosive 42 Hz sub-bass boom + jagged filtered
   * thunder crackle + shimmering violet harmonic tail (1.4 s).
   */
  public playShockwave(): void {
    const ctx = this.ensureReady();
    if (!ctx || !this.bus) return;
    const t0 = ctx.currentTime + 0.004;
    if (t0 - this.lastShockAt < 0.22) return;
    this.lastShockAt = t0;

    try {
      const boomAt = t0 + 0.12;

      // 1. 0.12s inward void vacuum pull
      if (this.pinkBuf) {
        const pullSrc = ctx.createBufferSource();
        pullSrc.buffer = this.pinkBuf;
        const pullBp = ctx.createBiquadFilter();
        pullBp.type = 'bandpass';
        pullBp.Q.setValueAtTime(2.4, t0);
        pullBp.frequency.setValueAtTime(280, t0);
        pullBp.frequency.exponentialRampToValueAtTime(2400, boomAt - 0.005);

        const pullGain = ctx.createGain();
        pullGain.gain.setValueAtTime(0.0005, t0);
        pullGain.gain.exponentialRampToValueAtTime(0.38, boomAt - 0.008);
        pullGain.gain.linearRampToValueAtTime(0.0001, boomAt + 0.006);

        pullSrc.connect(pullBp);
        pullBp.connect(pullGain);
        pullGain.connect(this.bus);
        pullSrc.start(t0, Math.random() * 0.9);
        pullSrc.stop(boomAt + 0.02);
        pullSrc.onended = () => {
          safeDisconnect(pullSrc);
          safeDisconnect(pullBp);
          safeDisconnect(pullGain);
        };
      }

      // 2. Explosive 42 Hz sub-bass boom
      const boomOsc = ctx.createOscillator();
      boomOsc.type = 'sine';
      boomOsc.frequency.setValueAtTime(84, boomAt);
      boomOsc.frequency.exponentialRampToValueAtTime(42, boomAt + 0.055);
      boomOsc.frequency.exponentialRampToValueAtTime(26, boomAt + 0.72);

      const boomHarm = ctx.createOscillator();
      boomHarm.type = 'triangle';
      boomHarm.frequency.setValueAtTime(126, boomAt);
      boomHarm.frequency.exponentialRampToValueAtTime(42, boomAt + 0.24);

      const boomLp = ctx.createBiquadFilter();
      boomLp.type = 'lowpass';
      boomLp.frequency.setValueAtTime(240, boomAt);
      boomLp.frequency.exponentialRampToValueAtTime(85, boomAt + 0.65);

      const boomGain = ctx.createGain();
      boomGain.gain.setValueAtTime(0.0001, boomAt);
      boomGain.gain.linearRampToValueAtTime(0.76, boomAt + 0.012);
      boomGain.gain.exponentialRampToValueAtTime(0.24, boomAt + 0.26);
      boomGain.gain.exponentialRampToValueAtTime(0.0001, boomAt + 0.85);

      boomOsc.connect(boomLp);
      boomHarm.connect(boomLp);
      boomLp.connect(boomGain);
      boomGain.connect(this.bus);
      boomOsc.start(boomAt);
      boomHarm.start(boomAt);
      boomOsc.stop(boomAt + 0.90);
      boomHarm.stop(boomAt + 0.90);
      boomOsc.onended = () => {
        safeDisconnect(boomOsc);
        safeDisconnect(boomHarm);
        safeDisconnect(boomLp);
        safeDisconnect(boomGain);
      };

      // 3. Jagged filtered thunder crackle
      this.spawnNoiseSnap(ctx, boomAt, 4600, 4.2, 0.50, 0.065, -0.52, false);
      this.spawnNoiseSnap(ctx, boomAt + 0.032, 6200, 5.8, 0.42, 0.055, 0.56, false);
      this.spawnNoiseSnap(ctx, boomAt + 0.085, 3100, 3.8, 0.30, 0.095, -0.20, false);

      if (this.pinkBuf) {
        const roarSrc = ctx.createBufferSource();
        roarSrc.buffer = this.pinkBuf;
        const roarBp = ctx.createBiquadFilter();
        roarBp.type = 'bandpass';
        roarBp.Q.setValueAtTime(0.95, boomAt);
        roarBp.frequency.setValueAtTime(1100, boomAt);
        roarBp.frequency.exponentialRampToValueAtTime(150, boomAt + 0.85);

        const roarGain = ctx.createGain();
        roarGain.gain.setValueAtTime(0.0001, boomAt);
        roarGain.gain.linearRampToValueAtTime(0.42, boomAt + 0.018);
        roarGain.gain.exponentialRampToValueAtTime(0.0001, boomAt + 0.95);

        roarSrc.connect(roarBp);
        roarBp.connect(roarGain);
        roarGain.connect(this.bus);
        roarSrc.start(boomAt, Math.random() * 0.6);
        roarSrc.stop(boomAt + 1.00);
        roarSrc.onended = () => {
          safeDisconnect(roarSrc);
          safeDisconnect(roarBp);
          safeDisconnect(roarGain);
        };
      }

      // 4. Shimmering violet harmonic tail (1.4 s)
      this.spawnCrystallineBell(ctx, boomAt + 0.02, 277.18, 0.14, 1.38, -0.28, 2.50, 1.20); // C#4
      this.spawnCrystallineBell(ctx, boomAt + 0.04, 554.37, 0.16, 1.36, 0.24, 2.756, 1.45); // C#5
      this.spawnCrystallineBell(ctx, boomAt + 0.07, 830.61, 0.12, 1.32, 0.0, 2.98, 1.30);  // G#5
    } catch {
      // Safe no-op on WebAudio edge cases
    }
  }

  /**
   * Ultra-crisp stereo high-voltage electrostatic snap (80–160 ms) for Hangar
   * click-strikes and High-G airframe discharges. Rate-limited so it never spams or clips.
   */
  public playArcCrackle(intensity = 0.7, pan = 0): void {
    const ctx = this.ensureReady();
    if (!ctx || !this.bus) return;
    const t0 = ctx.currentTime + 0.002;
    if (t0 - this.lastArcAt < 0.075) return;
    this.lastArcAt = t0;

    const level = clamp(intensity, 0.1, 1.2);
    const p = clamp(pan, -1, 1);

    try {
      // 3 micro-staggered high-voltage crackle bursts over 85–155 ms
      const durScale = 0.85 + Math.random() * 0.35;
      const baseHz = 3600 + Math.random() * 2200;
      this.spawnNoiseSnap(ctx, t0, baseHz, 5.8, 0.42 * level, 0.036 * durScale, p, false);
      this.spawnNoiseSnap(
        ctx,
        t0 + 0.022 + Math.random() * 0.018,
        baseHz * 1.28,
        7.2,
        0.34 * level,
        0.042 * durScale,
        clamp(p + (Math.random() - 0.5) * 0.35, -1, 1),
        false,
      );
      this.spawnNoiseSnap(
        ctx,
        t0 + 0.058 + Math.random() * 0.030,
        2800 + Math.random() * 1400,
        4.6,
        0.22 * level,
        0.055 * durScale,
        clamp(p - (Math.random() - 0.5) * 0.25, -1, 1),
        false,
      );

      // Sharp electric arc chirp transient (fast FM/pitch zap)
      const zap = ctx.createOscillator();
      zap.type = 'sawtooth';
      zap.frequency.setValueAtTime(2400 + Math.random() * 1200, t0);
      zap.frequency.exponentialRampToValueAtTime(4800, t0 + 0.014);
      zap.frequency.exponentialRampToValueAtTime(640, t0 + 0.078);

      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(3400, t0);
      bp.Q.setValueAtTime(4.5, t0);

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(0.16 * level, t0 + 0.003);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.088 * durScale);

      zap.connect(bp);
      bp.connect(g);
      const panner = this.routeToBus(ctx, g, p);

      zap.start(t0);
      zap.stop(t0 + 0.11 * durScale);
      zap.onended = () => {
        safeDisconnect(zap);
        safeDisconnect(bp);
        safeDisconnect(g);
        safeDisconnect(panner);
      };
    } catch {
      // Safe no-op on WebAudio edge cases
    }
  }

  private releaseOwned(): void {
    safeDisconnect(this.bus);
    safeDisconnect(this.limiter);
    this.bus = null;
    this.limiter = null;
    this.whiteBuf = null;
    this.pinkBuf = null;
    if (this.ownsContext && this.ctx) {
      try {
        if (this.ctx.state !== 'closed') {
          void this.ctx.close().catch(() => undefined);
        }
      } catch {
        // Ignore close errors
      }
    }
    this.ctx = null;
    this.ownsContext = false;
  }

  public dispose(): void {
    this.releaseOwned();
  }
}
