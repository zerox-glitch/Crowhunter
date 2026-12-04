import type { AppSettings } from "../types";

type SoundName =
  | "rifle"
  | "reload"
  | "empty"
  | "crow"
  | "subscriber"
  | "like"
  | "member"
  | "eliminate";

class AudioEngine {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private effects: GainNode | null = null;
  private rifleGain: GainNode | null = null;
  private notification: GainNode | null = null;
  private ambience: GainNode | null = null;
  private ambienceSource: AudioBufferSourceNode | null = null;
  private settings: AppSettings | null = null;

  constructor() {
    if (typeof window !== "undefined") {
      const unlock = () => void this.resume();
      window.addEventListener("pointerdown", unlock, { passive: true });
      window.addEventListener("keydown", unlock);
    }
  }

  configure(settings: AppSettings): void {
    this.settings = settings;
    if (!this.context || !this.master) return;
    const now = this.context.currentTime;
    this.master.gain.setTargetAtTime(settings.masterVolume, now, 0.02);
    this.effects?.gain.setTargetAtTime(settings.effectsVolume, now, 0.02);
    this.rifleGain?.gain.setTargetAtTime(settings.rifleVolume, now, 0.02);
    this.notification?.gain.setTargetAtTime(settings.notificationVolume, now, 0.02);
    this.ambience?.gain.setTargetAtTime(settings.ambienceVolume, now, 0.05);
    if (settings.ambienceVolume > 0 && settings.masterVolume > 0) this.startAmbience();
  }

  async resume(): Promise<void> {
    const context = this.ensureContext();
    if (!context) return;
    if (context.state === "suspended") {
      try {
        await context.resume();
      } catch {
        // Browsers may require a user gesture; OBS can be launched with autoplay enabled.
      }
    }
    if (this.settings?.ambienceVolume && this.settings.masterVolume > 0) this.startAmbience();
  }

  private ensureContext(): AudioContext | null {
    if (this.context) return this.context;
    const AudioContextClass = window.AudioContext ?? (window as any).webkitAudioContext;
    if (!AudioContextClass) return null;
    const context = new AudioContextClass();
    const master = context.createGain();
    const effects = context.createGain();
    const rifle = context.createGain();
    const notification = context.createGain();
    const ambience = context.createGain();
    master.gain.value = this.settings?.masterVolume ?? 0.8;
    effects.gain.value = this.settings?.effectsVolume ?? 0.8;
    rifle.gain.value = this.settings?.rifleVolume ?? 0.75;
    notification.gain.value = this.settings?.notificationVolume ?? 0.8;
    ambience.gain.value = this.settings?.ambienceVolume ?? 0.15;
    effects.connect(master);
    rifle.connect(master);
    notification.connect(master);
    ambience.connect(master);
    master.connect(context.destination);
    this.context = context;
    this.master = master;
    this.effects = effects;
    this.rifleGain = rifle;
    this.notification = notification;
    this.ambience = ambience;
    return context;
  }

  play(name: SoundName): void {
    const context = this.ensureContext();
    if (!context || !this.settings) return;
    if (context.state === "suspended") void this.resume();
    const now = context.currentTime;
    switch (name) {
      case "rifle":
        this.noise(now, 0.11, 0.5, this.rifleGain!, 900);
        this.tone(now, 115, 48, 0.13, "square", 0.34, this.rifleGain!);
        break;
      case "reload":
        this.noise(now, 0.035, 0.18, this.effects!, 2400);
        this.noise(now + 0.25, 0.04, 0.2, this.effects!, 1700);
        this.noise(now + 0.64, 0.05, 0.25, this.effects!, 2800);
        this.tone(now + 0.68, 240, 150, 0.06, "square", 0.1, this.effects!);
        break;
      case "empty":
        this.noise(now, 0.025, 0.15, this.effects!, 3000);
        break;
      case "crow":
        this.caw(now, 0.16);
        this.caw(now + 0.22, 0.13);
        break;
      case "subscriber":
        [523.25, 659.25, 783.99, 1046.5].forEach((frequency, index) => {
          this.tone(now + index * 0.09, frequency, frequency, 0.3, "sine", 0.18, this.notification!);
        });
        break;
      case "member":
        [392, 523.25, 659.25].forEach((frequency, index) => {
          this.tone(now + index * 0.1, frequency, frequency, 0.32, "triangle", 0.18, this.notification!);
        });
        break;
      case "like":
        this.tone(now, 660, 880, 0.11, "sine", 0.2, this.notification!);
        this.tone(now + 0.08, 880, 1100, 0.15, "sine", 0.14, this.notification!);
        break;
      case "eliminate":
        this.noise(now, 0.18, 0.2, this.effects!, 650);
        this.tone(now, 360, 90, 0.2, "triangle", 0.13, this.effects!);
        break;
    }
  }

  private caw(start: number, duration: number): void {
    if (!this.context || !this.effects) return;
    const oscillator = this.context.createOscillator();
    const gain = this.context.createGain();
    const filter = this.context.createBiquadFilter();
    oscillator.type = "sawtooth";
    oscillator.frequency.setValueAtTime(720, start);
    oscillator.frequency.exponentialRampToValueAtTime(390, start + duration);
    filter.type = "bandpass";
    filter.frequency.value = 900;
    filter.Q.value = 1.8;
    gain.gain.setValueAtTime(0.001, start);
    gain.gain.exponentialRampToValueAtTime(0.12, start + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
    oscillator.connect(filter);
    filter.connect(gain);
    gain.connect(this.effects);
    oscillator.start(start);
    oscillator.stop(start + duration + 0.02);
  }

  private tone(
    start: number,
    from: number,
    to: number,
    duration: number,
    type: OscillatorType,
    volume: number,
    destination: AudioNode
  ): void {
    if (!this.context) return;
    const oscillator = this.context.createOscillator();
    const gain = this.context.createGain();
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(Math.max(1, from), start);
    oscillator.frequency.exponentialRampToValueAtTime(Math.max(1, to), start + duration);
    gain.gain.setValueAtTime(Math.max(0.001, volume), start);
    gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
    oscillator.connect(gain);
    gain.connect(destination);
    oscillator.start(start);
    oscillator.stop(start + duration + 0.02);
  }

  private noise(
    start: number,
    duration: number,
    volume: number,
    destination: AudioNode,
    frequency: number
  ): void {
    if (!this.context) return;
    const length = Math.max(1, Math.floor(this.context.sampleRate * duration));
    const buffer = this.context.createBuffer(1, length, this.context.sampleRate);
    const data = buffer.getChannelData(0);
    for (let index = 0; index < length; index += 1) {
      data[index] = (Math.random() * 2 - 1) * (1 - index / length);
    }
    const source = this.context.createBufferSource();
    const filter = this.context.createBiquadFilter();
    const gain = this.context.createGain();
    filter.type = "lowpass";
    filter.frequency.value = frequency;
    gain.gain.setValueAtTime(volume, start);
    gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
    source.buffer = buffer;
    source.connect(filter);
    filter.connect(gain);
    gain.connect(destination);
    source.start(start);
  }

  private startAmbience(): void {
    if (!this.context || !this.ambience || this.ambienceSource) return;
    const length = this.context.sampleRate * 3;
    const buffer = this.context.createBuffer(1, length, this.context.sampleRate);
    const data = buffer.getChannelData(0);
    let last = 0;
    for (let index = 0; index < length; index += 1) {
      last = last * 0.985 + (Math.random() * 2 - 1) * 0.015;
      data[index] = last;
    }
    const source = this.context.createBufferSource();
    const filter = this.context.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 420;
    source.buffer = buffer;
    source.loop = true;
    source.connect(filter);
    filter.connect(this.ambience);
    source.start();
    this.ambienceSource = source;
  }

  dispose(): void {
    this.ambienceSource?.stop();
    this.ambienceSource = null;
    void this.context?.close();
    this.context = null;
  }
}

export const audio = new AudioEngine();
