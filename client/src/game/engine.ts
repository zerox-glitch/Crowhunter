import type { AppSettings, GameEvent, Stats } from "../types";
import { audio } from "./audio";

export const GAME_WIDTH = 1920;
export const GAME_HEIGHT = 1080;

export interface Announcement {
  id: string;
  title: string;
  subtitle: string;
  kind: "subscriber" | "like" | "member" | "system";
}

interface EngineBridge {
  eliminated: (eventId: string, eliminationId: string) => void;
  completed: (eventId: string) => void;
  announce: (announcement: Announcement) => void;
}

type CrowState = "flying" | "landing" | "perched" | "dying";

interface Crow {
  id: string;
  x: number;
  y: number;
  baseY: number;
  vx: number;
  scale: number;
  phase: number;
  flap: number;
  state: CrowState;
  perchTimer: number;
  targetY: number;
  deathTimer: number;
  rotation: number;
  seed: number;
  vy: number;
}

interface Particle {
  kind: "feather" | "puff" | "shell";
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  rotation: number;
  spin: number;
  color: string;
}

interface Cloud {
  x: number;
  y: number;
  speed: number;
  scale: number;
  alpha: number;
}

interface Stalk {
  x: number;
  y: number;
  scale: number;
  phase: number;
  lean: number;
}

interface Performance {
  event: GameEvent;
  killsRemaining: number;
  totalKills: number;
  shotIndex: number;
  phase: "intro" | "combat" | "outro";
  timer: number;
}

let crowSequence = 0;

export class GameEngine {
  private ctx: CanvasRenderingContext2D;
  private settings: AppSettings;
  private bridge: EngineBridge;
  private animationFrame = 0;
  private fallbackTimer: number | null = null;
  private lastTime = 0;
  private elapsed = 0;
  private crows: Crow[] = [];
  private particles: Particle[] = [];
  private clouds: Cloud[] = [];
  private stalks: Stalk[] = [];
  private performances: Performance[] = [];
  private current: Performance | null = null;
  private completedEventIds = new Set<string>();
  private target: Crow | null = null;
  private ambientTimer = 0;
  private crowSoundTimer = 4;
  private aimAngle = -0.35;
  private recoil = 0;
  private muzzleTimer = 0;
  private fireCooldown = 0;
  private ammo = 6;
  private reloadTimer = 0;
  private readonly magazineSize = 6;
  private shake = 0;
  private destroyed = false;

  constructor(canvas: HTMLCanvasElement, settings: AppSettings, bridge: EngineBridge) {
    const context = canvas.getContext("2d", { alpha: true });
    if (!context) throw new Error("Canvas 2D is not available");
    this.ctx = context;
    this.settings = settings;
    this.bridge = bridge;
    (window as unknown as { __CROW_ENGINE__: GameEngine }).__CROW_ENGINE__ = this;
    // Also expose a simple tick helper for any embedding page that wants to drive the loop externally (e.g. headless tests).
    (window as unknown as { __CROW_TICK__: (now: number) => boolean }).__CROW_TICK__ = (now: number) => this.tickExternal(now);
    canvas.width = GAME_WIDTH;
    canvas.height = GAME_HEIGHT;
    this.buildField();
    this.clouds = Array.from({ length: 6 }, (_, index) => ({
      x: index * 360 + Math.random() * 200,
      y: 80 + Math.random() * 230,
      speed: 7 + Math.random() * 12,
      scale: 0.55 + Math.random() * 0.9,
      alpha: 0.5 + Math.random() * 0.35
    }));
    for (let index = 0; index < Math.min(4, settings.maxActiveCrows); index += 1) {
      this.spawnCrow(true);
    }
    this.animationFrame = requestAnimationFrame(this.frame);
    // Headless Chromium throttles rAF for background/offscreen canvases; the
    // fallback interval keeps the simulation advancing even if rAF stalls. In
    // OBS Browser Source (real Chromium Embedded) this never fires.
    this.fallbackTimer = window.setInterval(() => {
      if (this.destroyed) return;
      const now = performance.now();
      if (now - this.lastTime > 120) this.frame(now);
    }, 80);
  }

  updateSettings(settings: AppSettings): void {
    this.settings = settings;
    while (this.crows.filter((crow) => crow.state !== "dying").length > settings.maxActiveCrows) {
      const ambient = this.crows.find((crow) => crow.state === "perched") ?? this.crows[0];
      if (!ambient || ambient === this.target) break;
      this.crows.splice(this.crows.indexOf(ambient), 1);
    }
  }

  updateStats(_stats: Stats): void {
    // Stats are rendered by the React HUD; keeping this method makes the engine API explicit.
  }

  handleEvent(event: GameEvent, alreadyCompleted = 0): void {
    if (this.completedEventIds.has(event.id)) {
      this.bridge.completed(event.id);
      return;
    }
    if (
      this.current?.event.id === event.id ||
      this.performances.some((performance) => performance.event.id === event.id)
    ) {
      return;
    }
    const enabled =
      event.type === "subscriber"
        ? this.settings.subscriberEffects
        : event.type === "like"
          ? this.settings.likeEffects
          : event.type === "member"
            ? this.settings.membershipEffects
            : false;
    if (!enabled) {
      this.completedEventIds.add(event.id);
      this.bridge.completed(event.id);
      return;
    }
    const kills =
      event.type === "like"
        ? Math.max(1, event.count)
        : event.type === "subscriber" || event.type === "member"
          ? Math.max(1, event.count) * 3
          : 0;
    const completed = Math.min(kills, Math.max(0, alreadyCompleted));
    if (completed >= kills) {
      // All eliminations were durably recorded before a reconnect; only the final
      // acknowledgement was lost. Do not replay shots that already happened.
      this.completedEventIds.add(event.id);
      this.bridge.completed(event.id);
      return;
    }
    this.performances.push({
      event,
      killsRemaining: kills - completed,
      totalKills: kills,
      shotIndex: completed,
      phase: "intro",
      timer: completed > 0 ? 0.25 : 0.75
    });
    this.pumpPerformance();
  }

  private pumpPerformance(): void {
    if (this.current || this.performances.length === 0) return;
    this.current = this.performances.shift() ?? null;
    if (!this.current) return;
    const { event, totalKills } = this.current;
    const name = event.actorName ?? (event.type === "subscriber" ? "NEW SUBSCRIBER" : "");
    if (event.type === "subscriber") {
      audio.play("subscriber");
      this.bridge.announce({
        id: event.id,
        title: name || "NEW SUBSCRIBER",
        subtitle: `+${totalKills} CROWS${event.simulated ? " • TEST EVENT" : ""}`,
        kind: "subscriber"
      });
      const desired = Math.min(3, this.settings.maxActiveCrows);
      for (let index = this.activeCrowCount(); index < desired; index += 1) this.spawnCrow(false);
    } else if (event.type === "member") {
      audio.play("member");
      this.bridge.announce({
        id: event.id,
        title: name || "NEW CHANNEL MEMBER",
        subtitle: `MEMBERSHIP • +${totalKills} CROWS${event.simulated ? " • TEST" : ""}`,
        kind: "member"
      });
    } else {
      audio.play("like");
      this.bridge.announce({
        id: event.id,
        title: event.count > 1 ? `${event.count} NEW LIKES` : "NEW LIKE",
        subtitle: `+${totalKills} CROW${totalKills === 1 ? "" : "S"}${event.simulated ? " • TEST EVENT" : ""}`,
        kind: "like"
      });
    }
    if (this.current.totalKills === 0) this.current.phase = "outro";
  }

  private frame = (timestamp: number): void => {
    if (this.destroyed) return;
    if (!this.lastTime) this.lastTime = timestamp;
    const rawDelta = Math.min(0.05, Math.max(0, (timestamp - this.lastTime) / 1000));
    this.lastTime = timestamp;
    const speed = this.settings.animationSpeed;
    const dt = rawDelta * speed;
    this.elapsed += dt;
    this.update(dt, rawDelta);
    this.render();
    this.animationFrame = requestAnimationFrame(this.frame);
  };

  /** Exposed for headless verification: drive the engine even when rAF is throttled. */
  public tickExternal(now: number): boolean {
    if (this.destroyed) return false;
    // If rAF recently fired, skip to avoid double-stepping. Throttling threshold 80ms.
    if (now - this.lastTime < 70) return false;
    this.frame(now);
    return true;
  }

  private update(dt: number, rawDelta: number): void {
    for (const cloud of this.clouds) {
      cloud.x += cloud.speed * rawDelta;
      if (cloud.x > GAME_WIDTH + 260) cloud.x = -320;
    }

    this.ambientTimer -= dt;
    const ambientTarget = Math.min(4, this.settings.maxActiveCrows);
    if (this.ambientTimer <= 0) {
      this.ambientTimer = 1.5 + Math.random() * 2;
      if (this.activeCrowCount() < ambientTarget) this.spawnCrow(true);
    }

    this.crowSoundTimer -= rawDelta;
    if (this.crowSoundTimer <= 0) {
      this.crowSoundTimer = 6 + Math.random() * 10;
      if (this.crows.some((crow) => crow.state !== "dying")) audio.play("crow");
    }

    this.updateCrows(dt);
    this.updateParticles(dt);
    this.updatePerformance(dt);

    this.recoil = Math.max(0, this.recoil - dt * 7);
    this.muzzleTimer = Math.max(0, this.muzzleTimer - dt);
    this.fireCooldown = Math.max(0, this.fireCooldown - dt);
    this.shake = Math.max(0, this.shake - rawDelta * 24);
    if (this.reloadTimer > 0) {
      this.reloadTimer -= dt;
      if (this.reloadTimer <= 0) {
        this.reloadTimer = 0;
        this.ammo = this.magazineSize;
      }
    }
  }

  private updateCrows(dt: number): void {
    const target = this.target;
    for (const crow of this.crows) {
      crow.phase += dt;
      if (crow.state === "dying") {
        crow.deathTimer += dt;
        crow.vy = (crow.vy ?? 0) + 620 * dt;
        crow.y += crow.vy * dt;
        crow.x += crow.vx * dt * 0.3;
        crow.rotation += dt * 5;
        continue;
      }
      crow.flap += dt * (crow.state === "flying" ? 11 : 3);
      if (crow.state === "perched") {
        crow.perchTimer -= dt;
        if (crow.perchTimer <= 0) {
          crow.state = "flying";
          crow.baseY = Math.max(180, crow.y - 130 - Math.random() * 100);
          crow.vx = (Math.random() > 0.5 ? 1 : -1) * (80 + Math.random() * 80);
        }
      } else if (crow.state === "landing") {
        crow.x += crow.vx * dt * 0.28;
        crow.y += (crow.targetY - crow.y) * Math.min(1, dt * 1.7);
        if (Math.abs(crow.targetY - crow.y) < 3) {
          crow.y = crow.targetY;
          crow.state = "perched";
          crow.perchTimer = 2 + Math.random() * 5;
        }
      } else {
        crow.x += crow.vx * dt;
        crow.y = crow.baseY + Math.sin(crow.phase * 2.1 + crow.seed) * 28;
        if (crow !== target && Math.random() < dt * 0.08) {
          if (Math.random() < 0.45) crow.vx *= -1;
          else {
            crow.state = "landing";
            crow.targetY = 620 + Math.random() * 120;
          }
        }
        if (crow === target) {
          if (crow.x < 560) crow.vx = Math.abs(crow.vx);
          if (crow.x > 1740) crow.vx = -Math.abs(crow.vx);
          crow.x = Math.max(520, Math.min(1780, crow.x));
        } else if (crow.x < -180 || crow.x > GAME_WIDTH + 180) {
          crow.x = crow.vx > 0 ? -120 : GAME_WIDTH + 120;
          crow.baseY = 150 + Math.random() * 400;
        }
      }
    }
    this.crows = this.crows.filter(
      (crow) => crow.state !== "dying" || (crow.deathTimer < 1.8 && crow.y < GAME_HEIGHT + 150)
    );
  }

  private updateParticles(dt: number): void {
    for (const particle of this.particles) {
      particle.life -= dt;
      particle.vy += (particle.kind === "puff" ? -20 : particle.kind === "shell" ? 680 : 230) * dt;
      particle.x += particle.vx * dt;
      particle.y += particle.vy * dt;
      particle.rotation += particle.spin * dt;
      if (particle.kind === "shell" && particle.y > 918) {
        particle.y = 918;
        particle.vy *= -0.28;
        particle.vx *= 0.65;
      }
    }
    this.particles = this.particles.filter((particle) => particle.life > 0);
    if (this.particles.length > 350) this.particles.splice(0, this.particles.length - 350);
  }

  private updatePerformance(dt: number): void {
    const performance = this.current;
    if (!performance) {
      this.target = null;
      this.pumpPerformance();
      return;
    }
    performance.timer -= dt;
    if (performance.phase === "intro") {
      if (performance.timer <= 0) {
        performance.phase = "combat";
        performance.timer = 0;
      }
      return;
    }
    if (performance.phase === "outro") {
      this.target = null;
      if (performance.timer <= 0) {
        this.completedEventIds.add(performance.event.id);
        if (this.completedEventIds.size > 100) {
          const first = this.completedEventIds.values().next().value;
          if (first) this.completedEventIds.delete(first);
        }
        if (new URLSearchParams(window.location.search).has("debug")) {
          console.log("CROW_DEBUG engine completing", performance.event.id);
        }
        this.bridge.completed(performance.event.id);
        this.current = null;
        this.target = null;
        this.fireCooldown = Math.max(this.fireCooldown, 0.3);
        this.pumpPerformance();
      }
      return;
    }

    if (performance.killsRemaining <= 0) {
      performance.phase = "outro";
      performance.timer = 0.65;
      this.target = null;
      return;
    }

    if (!this.target || this.target.state === "dying" || !this.crows.includes(this.target)) {
      this.target = this.selectTarget();
      if (!this.target) {
        if (this.activeCrowCount() < this.settings.maxActiveCrows) this.spawnCrow(false);
        return;
      }
    }

    const shoulder = this.shoulderPosition();
    const desired = Math.atan2(
      this.target.y - shoulder.y,
      this.target.x - shoulder.x
    );
    const clamped = Math.max(-1.25, Math.min(1.15, desired));
    const difference = normalizeAngle(clamped - this.aimAngle);
    this.aimAngle += difference * Math.min(1, dt * 8);

    if (this.reloadTimer > 0) return;
    if (this.ammo <= 0) {
      this.startReload();
      return;
    }
    if (Math.abs(difference) < 0.075 && this.fireCooldown <= 0) {
      this.fire(performance);
      if (this.ammo <= 0 && performance.killsRemaining > 0) this.startReload();
    }
  }

  private selectTarget(): Crow | null {
    const available = this.crows.filter((crow) => crow.state !== "dying");
    if (available.length === 0) return null;
    const preferred = available.filter((crow) => crow.x > 520);
    const pool = preferred.length > 0 ? preferred : available;
    return pool.sort((a, b) => {
      const aDistance = Math.hypot(a.x - 650, a.y - 500);
      const bDistance = Math.hypot(b.x - 650, b.y - 500);
      return aDistance - bDistance;
    })[0];
  }

  private fire(performance: Performance): void {
    if (!this.target) return;
    const crow = this.target;
    this.ammo -= 1;
    this.recoil = 1;
    this.muzzleTimer = 0.075;
    this.fireCooldown = 0.62;
    this.shake = 3.5;
    audio.play("rifle");
    const shoulder = this.shoulderPosition();
    this.particles.push({
      kind: "shell",
      x: shoulder.x + Math.cos(this.aimAngle) * 60,
      y: shoulder.y + Math.sin(this.aimAngle) * 60,
      vx: 100 + Math.random() * 120,
      vy: -260 - Math.random() * 100,
      life: 2,
      maxLife: 2,
      size: 8,
      rotation: 0,
      spin: 10,
      color: "#e7b84b"
    });
    this.eliminateCrow(crow, performance);
    this.target = null;
    performance.killsRemaining -= 1;
    performance.shotIndex += 1;
    if (performance.killsRemaining <= 0) {
      performance.phase = "outro";
      performance.timer = 0.7;
    }
    }

  private eliminateCrow(crow: Crow, performance: Performance): void {
    crow.state = "dying";
    crow.deathTimer = 0;
    crow.vy = -80;
    crow.rotation = 0;
    audio.play("eliminate");
    for (let index = 0; index < 16; index += 1) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 70 + Math.random() * 240;
      this.particles.push({
        kind: "feather",
        x: crow.x,
        y: crow.y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 80,
        life: 0.8 + Math.random() * 0.9,
        maxLife: 1.7,
        size: 7 + Math.random() * 9,
        rotation: angle,
        spin: (Math.random() - 0.5) * 10,
        color: Math.random() > 0.35 ? "#20252b" : "#f2d16b"
      });
    }
    for (let index = 0; index < 5; index += 1) {
      this.particles.push({
        kind: "puff",
        x: crow.x + (Math.random() - 0.5) * 25,
        y: crow.y + (Math.random() - 0.5) * 25,
        vx: (Math.random() - 0.5) * 90,
        vy: -30 - Math.random() * 60,
        life: 0.45 + Math.random() * 0.25,
        maxLife: 0.7,
        size: 20 + Math.random() * 25,
        rotation: 0,
        spin: 0,
        color: "#fff4cf"
      });
    }
    this.bridge.eliminated(
      performance.event.id,
      `${performance.event.id}:shot:${performance.shotIndex}`
    );
  }

  private startReload(): void {
    if (this.reloadTimer > 0) return;
    this.reloadTimer = 1.15;
    audio.play("reload");
  }

  private activeCrowCount(): number {
    return this.crows.filter((crow) => crow.state !== "dying").length;
  }

  private spawnCrow(initial: boolean): void {
    if (this.activeCrowCount() >= this.settings.maxActiveCrows) return;
    const fromLeft = Math.random() > 0.45;
    const x = initial ? 500 + Math.random() * 1250 : fromLeft ? -80 : GAME_WIDTH + 80;
    const baseY = 150 + Math.random() * 410;
    const direction = initial ? (Math.random() > 0.5 ? 1 : -1) : fromLeft ? 1 : -1;
    this.crows.push({
      id: `crow-${Date.now()}-${crowSequence++}`,
      x,
      y: baseY,
      baseY,
      vx: direction * (85 + Math.random() * 100),
      scale: 0.65 + Math.random() * 0.45,
      phase: Math.random() * Math.PI * 2,
      flap: Math.random() * 10,
      state: "flying",
      perchTimer: 0,
      targetY: 0,
      deathTimer: 0,
      rotation: 0,
      seed: Math.random() * 10,
      vy: 0
    });
  }

  private shoulderPosition(): { x: number; y: number } {
    return { x: 440, y: 565 + Math.sin(this.elapsed * 2) * 2 };
  }

  private buildField(): void {
    let seed = 9234;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    const rows = [
      { y: 540, count: 30, scale: 0.43 },
      { y: 625, count: 26, scale: 0.58 },
      { y: 735, count: 22, scale: 0.78 },
      { y: 880, count: 18, scale: 1.0 },
      { y: 1050, count: 15, scale: 1.22 }
    ];
    for (const row of rows) {
      for (let index = 0; index < row.count; index += 1) {
        this.stalks.push({
          x: (index / (row.count - 1)) * GAME_WIDTH + (random() - 0.5) * 55,
          y: row.y + (random() - 0.5) * 24,
          scale: row.scale * (0.85 + random() * 0.3),
          phase: random() * Math.PI * 2,
          lean: (random() - 0.5) * 24
        });
      }
    }
  }

  private render(): void {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, GAME_WIDTH, GAME_HEIGHT);
    ctx.save();
    if (this.shake > 0) {
      ctx.translate((Math.random() - 0.5) * this.shake, (Math.random() - 0.5) * this.shake);
    }
    if (!this.settings.transparentBackground) this.drawSky(ctx);
    this.drawField(ctx);
    for (const stalk of this.stalks) this.drawStalk(ctx, stalk);
    const sortedCrows = [...this.crows].sort((a, b) => a.y - b.y);
    for (const crow of sortedCrows) this.drawCrow(ctx, crow);
    this.drawSoldier(ctx);
    this.drawParticles(ctx);
    ctx.restore();
  }

  private drawSky(ctx: CanvasRenderingContext2D): void {
    const sky = ctx.createLinearGradient(0, 0, 0, 620);
    sky.addColorStop(0, "#69c8f2");
    sky.addColorStop(0.62, "#b9e8f7");
    sky.addColorStop(1, "#ffe2a0");
    ctx.fillStyle = sky;
    ctx.fillRect(-10, -10, GAME_WIDTH + 20, 650);
    const sun = ctx.createRadialGradient(1540, 160, 15, 1540, 160, 150);
    sun.addColorStop(0, "rgba(255,252,210,1)");
    sun.addColorStop(0.25, "rgba(255,226,126,.9)");
    sun.addColorStop(1, "rgba(255,218,112,0)");
    ctx.fillStyle = sun;
    ctx.fillRect(1370, 0, 340, 340);
    for (const cloud of this.clouds) this.drawCloud(ctx, cloud);
    ctx.fillStyle = "#8bbf72";
    ctx.beginPath();
    ctx.moveTo(0, 520);
    for (let x = 0; x <= GAME_WIDTH; x += 120) {
      ctx.lineTo(x, 475 + Math.sin(x * 0.006) * 35);
    }
    ctx.lineTo(GAME_WIDTH, 650);
    ctx.lineTo(0, 650);
    ctx.closePath();
    ctx.fill();
  }

  private drawCloud(ctx: CanvasRenderingContext2D, cloud: Cloud): void {
    ctx.save();
    ctx.translate(cloud.x, cloud.y);
    ctx.scale(cloud.scale, cloud.scale);
    ctx.fillStyle = `rgba(255,255,255,${cloud.alpha})`;
    ctx.beginPath();
    ctx.ellipse(0, 20, 100, 31, 0, 0, Math.PI * 2);
    ctx.ellipse(-55, 0, 54, 40, 0, 0, Math.PI * 2);
    ctx.ellipse(5, -19, 70, 57, 0, 0, Math.PI * 2);
    ctx.ellipse(68, 5, 52, 40, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawField(ctx: CanvasRenderingContext2D): void {
    const field = ctx.createLinearGradient(0, 500, 0, GAME_HEIGHT);
    field.addColorStop(0, "#8dbd4c");
    field.addColorStop(0.45, "#5d9635");
    field.addColorStop(1, "#294f27");
    ctx.fillStyle = field;
    ctx.fillRect(-10, 520, GAME_WIDTH + 20, GAME_HEIGHT - 510);
    ctx.strokeStyle = "rgba(242,198,79,.24)";
    ctx.lineWidth = 4;
    for (let row = 0; row < 8; row += 1) {
      const y = 560 + row * 72;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.quadraticCurveTo(GAME_WIDTH / 2, y - 55, GAME_WIDTH, y + 10);
      ctx.stroke();
    }
    const glow = ctx.createRadialGradient(980, 590, 20, 980, 590, 750);
    glow.addColorStop(0, "rgba(255,220,113,.22)");
    glow.addColorStop(1, "rgba(255,220,113,0)");
    ctx.fillStyle = glow;
    ctx.fillRect(200, 480, 1550, 600);
  }

  private drawStalk(ctx: CanvasRenderingContext2D, stalk: Stalk): void {
    const sway = Math.sin(this.elapsed * 1.5 + stalk.phase) * 7 + Math.sin(this.elapsed * 0.55) * 3;
    const height = 170 * stalk.scale;
    const topX = stalk.x + stalk.lean + sway;
    const topY = stalk.y - height;
    ctx.save();
    ctx.lineCap = "round";
    ctx.strokeStyle = stalk.scale > 0.8 ? "#3f7d31" : "#5c983c";
    ctx.lineWidth = Math.max(3, 8 * stalk.scale);
    ctx.beginPath();
    ctx.moveTo(stalk.x, stalk.y);
    ctx.quadraticCurveTo(stalk.x - sway * 0.2, stalk.y - height * 0.55, topX, topY);
    ctx.stroke();

    const leaves = 4;
    for (let index = 0; index < leaves; index += 1) {
      const t = 0.25 + index * 0.16;
      const x = stalk.x + (topX - stalk.x) * t;
      const y = stalk.y + (topY - stalk.y) * t;
      const side = index % 2 === 0 ? -1 : 1;
      const length = (55 - index * 5) * stalk.scale;
      ctx.fillStyle = index % 2 === 0 ? "#4b8c35" : "#65a63e";
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.quadraticCurveTo(
        x + side * length * 0.75,
        y - length * 0.45 + sway * 0.2,
        x + side * length,
        y - length * 0.08 + sway * 0.25
      );
      ctx.quadraticCurveTo(x + side * length * 0.45, y + 8 * stalk.scale, x, y);
      ctx.fill();
    }

    const cobX = stalk.x + (topX - stalk.x) * 0.67 + 8 * stalk.scale;
    const cobY = stalk.y + (topY - stalk.y) * 0.67;
    ctx.save();
    ctx.translate(cobX, cobY);
    ctx.rotate(-0.25 + sway * 0.006);
    ctx.fillStyle = "#e7b844";
    ctx.beginPath();
    ctx.ellipse(0, 0, 10 * stalk.scale, 28 * stalk.scale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(151,102,25,.45)";
    ctx.lineWidth = Math.max(1, 1.5 * stalk.scale);
    for (let line = -1; line <= 1; line += 1) {
      ctx.beginPath();
      ctx.moveTo(line * 4 * stalk.scale, -20 * stalk.scale);
      ctx.lineTo(line * 4 * stalk.scale, 20 * stalk.scale);
      ctx.stroke();
    }
    ctx.fillStyle = "#6a9c3b";
    ctx.beginPath();
    ctx.moveTo(-11 * stalk.scale, 12 * stalk.scale);
    ctx.quadraticCurveTo(0, 39 * stalk.scale, 12 * stalk.scale, 10 * stalk.scale);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.restore();
  }

  private drawCrow(ctx: CanvasRenderingContext2D, crow: Crow): void {
    ctx.save();
    ctx.translate(crow.x, crow.y);
    ctx.rotate(crow.state === "dying" ? crow.rotation : Math.sin(crow.phase * 2) * 0.04);
    const direction = crow.vx >= 0 ? 1 : -1;
    ctx.scale(direction * crow.scale, crow.scale);
    if (crow.state === "dying") ctx.globalAlpha = Math.max(0, 1 - crow.deathTimer / 1.7);
    const wing = Math.sin(crow.flap) * (crow.state === "flying" ? 0.9 : 0.12);
    ctx.fillStyle = "rgba(0,0,0,.16)";
    if (crow.state === "perched" || crow.state === "landing") {
      ctx.beginPath();
      ctx.ellipse(0, crow.state === "perched" ? 34 : 70, 37, 9, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = "#171b23";
    ctx.strokeStyle = "#171b23";
    ctx.lineCap = "round";
    ctx.lineWidth = 9;
    ctx.beginPath();
    ctx.moveTo(-16, 0);
    ctx.quadraticCurveTo(-42, -8, -57, 4 + wing * 4);
    ctx.quadraticCurveTo(-37, 12, -12, 11);
    ctx.fill();
    ctx.save();
    ctx.translate(-5, -2);
    ctx.rotate(-wing);
    ctx.beginPath();
    ctx.moveTo(-8, 0);
    ctx.quadraticCurveTo(-28, -48 - wing * 20, -64, -50 - wing * 24);
    ctx.quadraticCurveTo(-50, -14, -21, 12);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.save();
    ctx.translate(-2, 0);
    ctx.rotate(wing * 0.75);
    ctx.fillStyle = "#242b36";
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.quadraticCurveTo(12, -46 + wing * 18, 42, -54 + wing * 25);
    ctx.quadraticCurveTo(35, -15, 17, 10);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.fillStyle = "#171b23";
    ctx.beginPath();
    ctx.ellipse(0, 0, 35, 25, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(29, -17, 20, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#f3b63f";
    ctx.beginPath();
    ctx.moveTo(45, -21);
    ctx.lineTo(70, -13);
    ctx.lineTo(44, -7);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "white";
    ctx.beginPath();
    ctx.arc(34, -22, 6.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#111";
    ctx.beginPath();
    ctx.arc(36, -22, 3, 0, Math.PI * 2);
    ctx.fill();
    if (crow.state === "perched") {
      ctx.strokeStyle = "#6f5130";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(-9, 20);
      ctx.lineTo(-11, 34);
      ctx.moveTo(9, 20);
      ctx.lineTo(10, 34);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawSoldier(ctx: CanvasRenderingContext2D): void {
    const x = 440;
    const groundY = 915;
    const breathe = Math.sin(this.elapsed * 2) * 2;
    const shoulderY = 565 + breathe;
    const facing = Math.cos(this.aimAngle) >= 0 ? 1 : -1;
    ctx.save();
    ctx.fillStyle = "rgba(16,31,20,.3)";
    ctx.beginPath();
    ctx.ellipse(x, groundY + 10, 115, 24, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#111419";
    ctx.fillStyle = "#111419";
    ctx.lineCap = "round";
    ctx.lineWidth = 18;
    ctx.beginPath();
    ctx.moveTo(x, 738);
    ctx.lineTo(x - 52, groundY - 10);
    ctx.moveTo(x, 738);
    ctx.lineTo(x + 59, groundY - 10);
    ctx.stroke();
    ctx.lineWidth = 15;
    ctx.beginPath();
    ctx.moveTo(x - 56, groundY - 8);
    ctx.lineTo(x - 30, groundY - 8);
    ctx.moveTo(x + 57, groundY - 8);
    ctx.lineTo(x + 84, groundY - 8);
    ctx.stroke();
    ctx.lineWidth = 20;
    ctx.beginPath();
    ctx.moveTo(x, shoulderY + 36);
    ctx.lineTo(x, 742);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, 493 + breathe, 50, 0, Math.PI * 2);
    ctx.fill();

    const eyeY = 483 + breathe;
    const lookX = Math.cos(this.aimAngle) * 4;
    const lookY = Math.sin(this.aimAngle) * 3;
    for (const eyeX of [x - 17, x + 17]) {
      ctx.fillStyle = "white";
      ctx.beginPath();
      ctx.ellipse(eyeX, eyeY, 11, 14, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#15191e";
      ctx.beginPath();
      ctx.arc(eyeX + lookX, eyeY + lookY, 4.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.strokeStyle = "rgba(255,255,255,.75)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(x + facing * 4, 510 + breathe, 13, 0.2, Math.PI - 0.2);
    ctx.stroke();

    ctx.save();
    ctx.translate(x, shoulderY);
    const reloadProgress = this.reloadTimer > 0 ? 1 - this.reloadTimer / 1.15 : 0;
    const reloadDip = this.reloadTimer > 0 ? Math.sin(reloadProgress * Math.PI) * 0.65 : 0;
    ctx.rotate(this.aimAngle + reloadDip);
    ctx.translate(-this.recoil * 13, 0);
    ctx.strokeStyle = "#111419";
    ctx.lineWidth = 15;
    ctx.beginPath();
    ctx.moveTo(-4, 8);
    ctx.lineTo(54, 27 + reloadDip * 18);
    ctx.lineTo(100, 7);
    ctx.moveTo(-2, 10);
    ctx.lineTo(42, -15);
    ctx.lineTo(86, 4);
    ctx.stroke();
    this.drawRifle(ctx, reloadProgress);
    if (this.muzzleTimer > 0 && this.reloadTimer <= 0) this.drawMuzzleFlash(ctx);
    ctx.restore();

    if (this.reloadTimer > 0) {
      ctx.fillStyle = "rgba(12,20,25,.78)";
      roundRect(ctx, x - 81, 390, 162, 38, 19);
      ctx.fill();
      ctx.fillStyle = "#ffe083";
      ctx.font = "700 18px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("RELOADING", x, 416);
    }
    ctx.restore();
  }

  private drawRifle(ctx: CanvasRenderingContext2D, reloadProgress: number): void {
    ctx.fillStyle = "#24282c";
    roundRect(ctx, -24, -15, 106, 28, 7);
    ctx.fill();
    ctx.fillStyle = "#70452b";
    ctx.beginPath();
    ctx.moveTo(-25, -12);
    ctx.lineTo(-78, -3);
    ctx.lineTo(-79, 18);
    ctx.lineTo(-22, 14);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#9a6437";
    roundRect(ctx, 45, -12, 47, 18, 5);
    ctx.fill();
    ctx.fillStyle = "#15191c";
    ctx.fillRect(88, -8, 63, 9);
    ctx.fillRect(139, -6, 25, 5);
    ctx.fillStyle = "#2c3135";
    ctx.fillRect(18, -21, 28, 8);
    ctx.fillStyle = "#16191c";
    ctx.beginPath();
    ctx.moveTo(20, 11);
    ctx.lineTo(41, 11);
    ctx.lineTo(35, 28);
    ctx.lineTo(20, 28);
    ctx.closePath();
    ctx.fill();
    ctx.save();
    const magazineDrop = this.reloadTimer > 0 ? Math.sin(reloadProgress * Math.PI) * 30 : 0;
    ctx.translate(0, magazineDrop);
    ctx.fillStyle = "#30363a";
    ctx.beginPath();
    ctx.moveTo(54, 11);
    ctx.quadraticCurveTo(61, 49, 88, 55);
    ctx.quadraticCurveTo(94, 29, 82, 10);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "#50585d";
    ctx.lineWidth = 2;
    for (let ridge = 0; ridge < 3; ridge += 1) {
      ctx.beginPath();
      ctx.moveTo(62 + ridge * 8, 18);
      ctx.quadraticCurveTo(67 + ridge * 8, 37, 83 + ridge * 3, 43);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawMuzzleFlash(ctx: CanvasRenderingContext2D): void {
    ctx.save();
    ctx.translate(165, -3);
    ctx.fillStyle = "rgba(255,239,139,.95)";
    ctx.beginPath();
    for (let index = 0; index < 16; index += 1) {
      const angle = (index / 16) * Math.PI * 2;
      const radius = index % 2 === 0 ? 40 + Math.random() * 14 : 13;
      ctx.lineTo(Math.cos(angle) * radius, Math.sin(angle) * radius);
    }
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "white";
    ctx.beginPath();
    ctx.arc(0, 0, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawParticles(ctx: CanvasRenderingContext2D): void {
    for (const particle of this.particles) {
      const alpha = Math.max(0, Math.min(1, particle.life / Math.min(0.35, particle.maxLife)));
      ctx.save();
      ctx.translate(particle.x, particle.y);
      ctx.rotate(particle.rotation);
      ctx.globalAlpha = alpha;
      if (particle.kind === "feather") {
        ctx.fillStyle = particle.color;
        ctx.beginPath();
        ctx.ellipse(0, 0, particle.size * 0.38, particle.size, 0.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "rgba(255,255,255,.35)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, -particle.size);
        ctx.lineTo(0, particle.size);
        ctx.stroke();
      } else if (particle.kind === "puff") {
        ctx.fillStyle = particle.color;
        ctx.beginPath();
        ctx.arc(0, 0, particle.size * (1.2 - alpha * 0.2), 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = particle.color;
        ctx.fillRect(-particle.size, -particle.size * 0.35, particle.size * 2, particle.size * 0.7);
      }
      ctx.restore();
    }
  }

  destroy(): void {
    this.destroyed = true;
    cancelAnimationFrame(this.animationFrame);
    if (this.fallbackTimer !== null) clearInterval(this.fallbackTimer);
    this.crows = [];
    this.particles = [];
    this.performances = [];
    this.current = null;
  }
}

function normalizeAngle(angle: number): number {
  while (angle > Math.PI) angle -= Math.PI * 2;
  while (angle < -Math.PI) angle += Math.PI * 2;
  return angle;
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
): void {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
}
