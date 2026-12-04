import { useEffect, useRef, useState } from "react";
import { Bird, Crosshair, ThumbsUp, Users, Volume2 } from "lucide-react";
import type { AppSettings, ConnectionStatus, Stats } from "../types";
import { audio } from "../game/audio";
import { GameEngine, type Announcement } from "../game/engine";
import type { ReceivedGameEvent } from "../lib/useRealtime";

interface GameCanvasProps {
  settings: AppSettings;
  stats: Stats;
  connection: ConnectionStatus;
  gameEvent: ReceivedGameEvent | null;
  send: (message: unknown) => void;
  variant: "overlay" | "preview";
}

export function GameCanvas({
  settings,
  stats,
  connection,
  gameEvent,
  send,
  variant
}: GameCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<GameEngine | null>(null);
  const announcementTimer = useRef<number | undefined>(undefined);
  const [scale, setScale] = useState(1);
  const [announcement, setAnnouncement] = useState<Announcement | null>(null);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const observer = new ResizeObserver(([entry]) => {
      setScale(entry.contentRect.width / 1920);
    });
    observer.observe(viewport);
    setScale(viewport.clientWidth / 1920);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!canvasRef.current) return;
    const engine = new GameEngine(canvasRef.current, settings, {
      eliminated: (eventId, eliminationId) =>
        send({ type: "crow:eliminated", eventId, eliminationId }),
      completed: (eventId) => send({ type: "event:complete", eventId }),
      announce: (next) => {
        setAnnouncement(next);
        if (announcementTimer.current) clearTimeout(announcementTimer.current);
        announcementTimer.current = window.setTimeout(() => setAnnouncement(null), 3600);
      }
    });
    engineRef.current = engine;
    return () => {
      engine.destroy();
      engineRef.current = null;
      if (announcementTimer.current) clearTimeout(announcementTimer.current);
    };
    // The engine is intentionally created once per mounted game surface.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    engineRef.current?.updateSettings(settings);
    audio.configure(settings);
  }, [settings]);

  useEffect(() => {
    engineRef.current?.updateStats(stats);
  }, [stats]);

  useEffect(() => {
    if (gameEvent) {
      engineRef.current?.handleEvent(gameEvent.event, gameEvent.completedKills);
    }
  }, [gameEvent]);

  const logoUrl = settings.logoPath ? `/uploads/${encodeURIComponent(settings.logoPath)}` : null;
  const live = connection.connected && Boolean(connection.stream);

  return (
    <div
      ref={viewportRef}
      className={`game-viewport game-${variant} ${settings.transparentBackground ? "is-transparent" : ""}`}
    >
      <div className="game-stage" style={{ transform: `scale(${scale})` }}>
        <canvas ref={canvasRef} className="game-canvas" aria-label="CROW HUNTER animated game" />
        {settings.showHud && (
          <div className="hud">
            <div className="channel-brand">
              <div className="logo-frame">
                {logoUrl ? (
                  <img src={logoUrl} alt="YouTube channel logo" />
                ) : (
                  <div className="logo-placeholder">
                    <Bird size={55} strokeWidth={1.8} />
                    <span>CROW HUNTER</span>
                  </div>
                )}
              </div>
            </div>

            <div className="hud-stats">
              <StatCard icon={<Bird size={32} />} label="CROWS" value={stats.crowsEliminated} accent="gold" />
              <StatCard
                icon={<Users size={30} />}
                label="SUBSCRIBERS"
                value={stats.subscriberCount}
                accent="red"
              />
              <StatCard icon={<ThumbsUp size={30} />} label="LIKES" value={stats.likeCount} accent="blue" />
            </div>

            <div className="live-strip">
              <span className={`live-dot ${live ? "online" : ""}`}>{live ? "LIVE" : "OFFLINE"}</span>
              <span className="stream-title">
                {connection.stream?.title ?? "CROW HUNTER • READY FOR THE HUNT"}
              </span>
            </div>

            {stats.lastSubscriberName && (
              <div className="recent-subscriber">
                <Users size={23} />
                <span>
                  <small>LATEST REAL SUBSCRIBER INCREASE</small>
                  <strong>{stats.lastSubscriberName}</strong>
                </span>
              </div>
            )}

            {settings.mode === "test" && (
              <div className="mode-badge">
                <Volume2 size={20} /> TEST MODE
              </div>
            )}

            {announcement && (
              <>
                <div className={`event-banner ${announcement.kind}`} key={announcement.id}>
                  <div className="event-kicker">
                    {announcement.kind === "like" ? "HUNTER'S MARK" : "NEW SUPPORTER"}
                  </div>
                  <div className="event-title">{announcement.title}</div>
                </div>
                <div className="floating-callout" key={`${announcement.id}-float`}>
                  {announcement.subtitle}
                </div>
              </>
            )}

            <div className="corner-brand">
              <Crosshair size={21} /> CROW HUNTER
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function StatCard({
  icon,
  label,
  value,
  accent
}: {
  icon: React.ReactNode;
  label: string;
  value: number | null;
  accent: "gold" | "red" | "blue";
}) {
  return (
    <div className={`stat-card ${accent}`}>
      <div className="stat-icon">{icon}</div>
      <div>
        <span>{label}</span>
        <strong>{value === null ? "—" : value.toLocaleString()}</strong>
      </div>
    </div>
  );
}
