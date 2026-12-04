import {
  Activity,
  AlertTriangle,
  Bird,
  CheckCircle2,
  Copy,
  ExternalLink,
  ImagePlus,
  KeyRound,
  Link2,
  ListVideo,
  LoaderCircle,
  LogOut,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldCheck,
  Sparkles,
  ThumbsUp,
  Upload,
  UserPlus,
  Volume2,
  XCircle
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { GameCanvas } from "../components/GameCanvas";
import type { AppSettings, BroadcastListItem } from "../types";
import { api, getAdminToken, idempotencyKey, setAdminToken } from "../lib/api";
import { useRealtime } from "../lib/useRealtime";

export function Dashboard() {
  const { state, gameEvent, send, socketStatus } = useRealtime("dashboard");
  const [searchParams, setSearchParams] = useSearchParams();
  const [draft, setDraft] = useState<AppSettings | null>(null);
  const [streams, setStreams] = useState<BroadcastListItem[]>([]);
  const [selectedBroadcast, setSelectedBroadcast] = useState("");
  const [testName, setTestName] = useState("Test Subscriber");
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: "success" | "error" | "info"; text: string } | null>(null);
  const [authPrompt, setAuthPrompt] = useState(false);
  const [adminInput, setAdminInput] = useState("");
  const [activeTab, setActiveTab] = useState<"events" | "activity">("events");
  const dirty = useRef(false);
  const saveTimer = useRef<number | undefined>(undefined);
  const pendingPatch = useRef<Partial<AppSettings>>({});
  const draftRef = useRef<AppSettings | null>(null);

  useEffect(() => {
    if (state?.settings && !dirty.current) {
      setDraft(state.settings);
      draftRef.current = state.settings;
    }
  }, [state?.settings]);

  useEffect(() => {
    const listener = () => setAuthPrompt(true);
    window.addEventListener("crow-admin-required", listener);
    return () => window.removeEventListener("crow-admin-required", listener);
  }, []);

  useEffect(() => {
    const auth = searchParams.get("auth");
    if (!auth) return;
    if (auth === "success") notify("success", "YouTube account connected successfully");
    else notify("error", searchParams.get("message") ?? "YouTube authorization failed");
    searchParams.delete("auth");
    searchParams.delete("message");
    setSearchParams(searchParams, { replace: true });
  }, [searchParams, setSearchParams]);

  const notify = useCallback((kind: "success" | "error" | "info", text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => setToast(null), 5000);
  }, []);

  const loadStreams = useCallback(async () => {
    try {
      setBusy("streams");
      const result = await api<BroadcastListItem[]>("/api/streams");
      setStreams(result);
      if (result.length === 1) setSelectedBroadcast(result[0].broadcastId);
    } catch (error) {
      notify("error", errorMessage(error));
    } finally {
      setBusy(null);
    }
  }, [notify]);

  useEffect(() => {
    if (state?.connection.connected && getAdminTokenOrOpen()) void loadStreams();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.connection.connected]);

  function getAdminTokenOrOpen(): boolean {
    if (state?.security.adminRequired && !getAdminToken()) {
      setAuthPrompt(true);
      return false;
    }
    return true;
  }

  function updateSetting<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void {
    setDraft((previous) => {
      if (!previous) return previous;
      const next = { ...previous, [key]: value };
      draftRef.current = next;
      dirty.current = true;
      pendingPatch.current = { ...pendingPatch.current, [key]: value };
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => void saveSettings(), 350);
      return next;
    });
  }

  async function saveSettings(): Promise<void> {
    const patch = pendingPatch.current;
    pendingPatch.current = {};
    try {
      const saved = await api<AppSettings>("/api/settings", {
        method: "PUT",
        body: JSON.stringify(patch)
      });
      dirty.current = false;
      setDraft(saved);
      draftRef.current = saved;
    } catch (error) {
      dirty.current = false;
      notify("error", errorMessage(error));
    }
  }

  async function run<T>(name: string, action: () => Promise<T>, success?: string): Promise<T | null> {
    try {
      setBusy(name);
      const result = await action();
      if (success) notify("success", success);
      return result;
    } catch (error) {
      notify("error", errorMessage(error));
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function connectYouTube(): Promise<void> {
    const result = await run("connect", () => api<{ url: string }>("/api/auth/url"));
    if (result?.url) window.location.href = result.url;
  }

  async function selectStream(): Promise<void> {
    if (!selectedBroadcast) return;
    const stream = await run(
      "select",
      () =>
        api("/api/streams/select", {
          method: "POST",
          body: JSON.stringify({ broadcastId: selectedBroadcast })
        }),
      "Livestream selected — event baselines established"
    );
    if (stream) void loadStreams();
  }

  async function uploadLogo(file: File | undefined): Promise<void> {
    if (!file) return;
    const form = new FormData();
    form.append("logo", file);
    await run("logo", () => api("/api/logo", { method: "POST", body: form }), "Channel logo updated");
  }

  async function testSubscriber(): Promise<void> {
    await run(
      "test-subscriber",
      () =>
        api("/api/test/subscriber", {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey() },
          body: JSON.stringify({ name: testName })
        }),
      "Test subscriber queued: exactly 3 eliminations"
    );
  }

  async function testLike(): Promise<void> {
    await run(
      "test-like",
      () =>
        api("/api/test/like", {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey() },
          body: JSON.stringify({ count: 1 })
        }),
      "Test like queued: exactly 1 elimination"
    );
  }

  async function saveAdminToken(): Promise<void> {
    setAdminToken(adminInput.trim());
    try {
      await api("/api/admin/verify");
      setAuthPrompt(false);
      setAdminInput("");
      notify("success", "Dashboard unlocked");
      if (state?.connection.connected) void loadStreams();
    } catch (error) {
      notify("error", errorMessage(error));
    }
  }

  if (!state || !draft) {
    return (
      <div className="dashboard-loading">
        <LoaderCircle className="spin" size={34} />
        <strong>Starting CROW HUNTER control room…</strong>
      </div>
    );
  }

  const connection = state.connection;
  const mustAuthenticate = state.security.adminRequired && !getAdminToken();
  const overlayUrl = `${window.location.origin}/overlay`;

  return (
    <div className="dashboard-shell">
      <header className="dashboard-header">
        <div className="dashboard-logo">
          <div className="dashboard-logo-mark"><Bird size={30} /></div>
          <div>
            <strong>CROW HUNTER</strong>
            <span>LIVESTREAM CONTROL ROOM</span>
          </div>
        </div>
        <div className="header-actions">
          <span className={`socket-status ${socketStatus}`}>
            <i /> {socketStatus === "open" ? "REALTIME CONNECTED" : socketStatus.toUpperCase()}
          </span>
          <a className="button ghost" href="/overlay" target="_blank" rel="noreferrer">
            <ExternalLink size={16} /> Open overlay
          </a>
        </div>
      </header>

      {toast && (
        <div className={`toast ${toast.kind}`}>
          {toast.kind === "success" ? <CheckCircle2 size={19} /> : toast.kind === "error" ? <XCircle size={19} /> : <Activity size={19} />}
          {toast.text}
        </div>
      )}

      {(authPrompt || mustAuthenticate) && (
        <div className="modal-backdrop">
          <div className="auth-modal">
            <KeyRound size={34} />
            <h2>Dashboard protected</h2>
            <p>Enter the ADMIN_TOKEN configured on this CROW HUNTER server.</p>
            <input
              type="password"
              autoFocus
              value={adminInput}
              onChange={(event) => setAdminInput(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && void saveAdminToken()}
              placeholder="Admin token"
            />
            <button className="button primary" onClick={() => void saveAdminToken()}>
              <ShieldCheck size={17} /> Unlock dashboard
            </button>
          </div> 
        </div>
      )}

      <main className="dashboard-main">
        <section className="preview-section panel">
          <div className="section-heading">
            <div>
              <span className="eyebrow">LIVE PREVIEW</span>
              <h1>The cornfield is ready.</h1>
            </div>
            <span className={`mode-pill ${draft.mode}`}>
              {draft.mode === "test" ? "TEST MODE" : "PRODUCTION"}
            </span>
          </div>
          <div className="preview-frame">
            <GameCanvas
              settings={draft}
              stats={state.stats}
              connection={connection}
              gameEvent={gameEvent}
              send={send}
              variant="preview"
            />
          </div>
          <div className="preview-footer">
            <span><i className="green-dot" /> This preview uses the same renderer as OBS.</span>
            <button
              className="text-button"
              onClick={() => {
                void navigator.clipboard.writeText(overlayUrl);
                notify("success", "OBS overlay URL copied");
              }}
            >
              <Copy size={14} /> {overlayUrl}
            </button>
          </div>
        </section>

        <div className="dashboard-grid">
          <section className="panel connection-panel">
            <PanelTitle icon={<Link2 />} eyebrow="YOUTUBE" title="Connection" />
            {!connection.oauthConfigured ? (
              <div className="setup-warning">
                <AlertTriangle size={22} />
                <div>
                  <strong>OAuth credentials required</strong>
                  <p>Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to <code>.env</code>, then restart the server.</p>
                </div>
              </div>
            ) : (
              <>
                <div className={`connection-card ${connection.state}`}>
                  {connection.channel?.thumbnailUrl ? (
                    <img src={connection.channel.thumbnailUrl} alt="" />
                  ) : (
                    <div className="channel-fallback"><UserPlus /></div>
                  )}
                  <div>
                    <span className="status-label"><i /> {connection.state.toUpperCase()}</span>
                    <strong>{connection.channel?.title ?? "No YouTube account connected"}</strong>
                    <small>
                      {connection.lastPollAt
                        ? `Last verified ${new Date(connection.lastPollAt).toLocaleTimeString()}`
                        : "OAuth tokens stay on the server"}
                    </small>
                  </div>
                </div>
                <div className="button-row">
                  {!connection.connected ? (
                    <button className="button primary" disabled={busy === "connect"} onClick={() => void connectYouTube()}>
                      {busy === "connect" ? <LoaderCircle className="spin" size={16} /> : <Link2 size={16} />} Connect YouTube
                    </button>
                  ) : (
                    <>
                      <button className="button" onClick={() => void run("verify", () => api("/api/streams/verify", { method: "POST" }), "YouTube connection verified")}>
                        <ShieldCheck size={16} /> Verify
                      </button>
                      <button className="button" onClick={() => void run("reconnect", () => api("/api/streams/reconnect", { method: "POST" }), "Reconnected to livestream")}>
                        <RefreshCw size={16} /> Reconnect
                      </button>
                      <button className="button danger" onClick={() => void run("disconnect", () => api("/api/auth/disconnect", { method: "POST" }), "YouTube disconnected")}>
                        <LogOut size={16} /> Disconnect
                      </button>
                    </>
                  )}
                </div>
              </>
            )}

            {connection.connected && (
              <div className="stream-picker">
                <label>Active livestream</label>
                <div>
                  <select value={selectedBroadcast} onChange={(event) => setSelectedBroadcast(event.target.value)}>
                    <option value="">Choose a broadcast…</option>
                    {streams.map((stream) => (
                      <option key={stream.broadcastId} value={stream.broadcastId} disabled={!stream.hasChat}>
                        {stream.title} • {stream.status}{!stream.hasChat ? " (no chat)" : ""}
                      </option>
                    ))}
                  </select>
                  <button className="icon-button" title="Refresh broadcasts" onClick={() => void loadStreams()}>
                    <RefreshCw size={17} className={busy === "streams" ? "spin" : ""} />
                  </button>
                </div>
                <button className="button primary full" disabled={!selectedBroadcast || busy === "select"} onClick={() => void selectStream()}>
                  <ListVideo size={16} /> Use selected livestream
                </button>
                {connection.stream && (
                  <div className="active-stream">
                    <span>ACTIVE STREAM</span>
                    <strong>{connection.stream.title}</strong>
                    <small>{connection.stream.status} {connection.stream.concurrentViewers !== null ? `• ${connection.stream.concurrentViewers.toLocaleString()} watching` : ""}</small>
                  </div>
                )}
              </div>
            )}

            <div className="capability-list">
              <Capability ok={connection.chatAvailable} label="Live chat polling" />
              <Capability ok={connection.likeCountAvailable} label="Cumulative like-count deltas" />
              <Capability ok={connection.subscriberCountAvailable} label="Subscriber-count deltas" />
              <Capability ok={false} label="Subscriber identities / individual like events" />
            </div>
            <p className="api-note"><AlertTriangle size={15} /> {connection.note}</p>
            {connection.lastError && <p className="error-note">{connection.lastError}</p>}
          </section>

          <section className="panel test-panel">
            <PanelTitle icon={<Sparkles />} eyebrow="REHEARSAL" title="Test the hunt" />
            <p className="panel-intro">Simulated events are always labelled. They never count as real YouTube activity.</p>
            <label className="field-label">Test subscriber display name</label>
            <input value={testName} maxLength={60} onChange={(event) => setTestName(event.target.value)} />
            <div className="test-buttons">
              <button className="test-button subscriber" disabled={!state.testEventsAllowed || busy === "test-subscriber"} onClick={() => void testSubscriber()}>
                <UserPlus size={24} />
                <span><strong>Test subscriber</strong><small>Exactly 3 eliminations</small></span>
              </button>
              <button className="test-button like" disabled={!state.testEventsAllowed || busy === "test-like"} onClick={() => void testLike()}>
                <ThumbsUp size={23} />
                <span><strong>Test like</strong><small>Exactly 1 elimination</small></span>
              </button>
            </div>
            {!state.testEventsAllowed && <p className="error-note">Test events are disabled in production mode.</p>}
            <div className="queue-card">
              <Activity size={21} />
              <div><strong>{state.queueDepth}</strong><span>events waiting / performing</span></div>
              <button className="button danger subtle" onClick={() => {
                if (window.confirm("Reset crow eliminations and event statistics? Current YouTube counters are preserved.")) {
                  void run("reset", () => api("/api/stats/reset", { method: "POST" }), "Statistics reset");
                }
              }}>
                <RotateCcw size={15} /> Reset stats
              </button>
            </div>
          </section>

          <section className="panel branding-panel">
            <PanelTitle icon={<ImagePlus />} eyebrow="IDENTITY" title="Channel logo" />
            <div className="logo-upload-row">
              <div className="dashboard-logo-preview">
                {draft.logoPath ? <img src={`/uploads/${encodeURIComponent(draft.logoPath)}`} alt="Channel logo preview" /> : <Bird size={48} />}
              </div>
              <div>
                <strong>{draft.logoOriginalName ?? "No channel logo uploaded"}</strong>
                <p>PNG, JPEG, WebP, or GIF. Maximum 5 MB. The original aspect ratio is always preserved.</p>
                <div className="button-row">
                  <label className="button primary upload-button">
                    <Upload size={16} /> Upload logo
                    <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(event) => void uploadLogo(event.target.files?.[0])} />
                  </label>
                  {draft.logoPath && <button className="button danger" onClick={() => void run("remove-logo", () => api("/api/logo", { method: "DELETE" }), "Logo removed")}>Remove</button>}
                </div>
              </div>
            </div>
          </section>

          <section className="panel settings-panel">
            <PanelTitle icon={<Settings2 />} eyebrow="GAMEPLAY" title="Game settings" />
            <div className="settings-columns">
              <div>
                <Range label="Master volume" value={draft.masterVolume} min={0} max={1} step={0.01} onChange={(value) => updateSetting("masterVolume", value)} />
                <Range label="Rifle & effects" value={draft.rifleVolume} min={0} max={1} step={0.01} onChange={(value) => updateSetting("rifleVolume", value)} />
                <Range label="Elimination effects" value={draft.effectsVolume} min={0} max={1} step={0.01} onChange={(value) => updateSetting("effectsVolume", value)} />
                <Range label="Notifications" value={draft.notificationVolume} min={0} max={1} step={0.01} onChange={(value) => updateSetting("notificationVolume", value)} />
                <Range label="Wind ambience" value={draft.ambienceVolume} min={0} max={1} step={0.01} onChange={(value) => updateSetting("ambienceVolume", value)} />
              </div>
              <div>
                <Range label="Animation speed" value={draft.animationSpeed} min={0.5} max={2} step={0.05} suffix="×" onChange={(value) => updateSetting("animationSpeed", value)} />
                <Range label="Maximum active crows" value={draft.maxActiveCrows} min={1} max={20} step={1} onChange={(value) => updateSetting("maxActiveCrows", value)} />
                <Toggle label="Subscriber effects" checked={draft.subscriberEffects} onChange={(value) => updateSetting("subscriberEffects", value)} />
                <Toggle label="Like effects" checked={draft.likeEffects} onChange={(value) => updateSetting("likeEffects", value)} />
                <Toggle label="Membership effects" checked={draft.membershipEffects} onChange={(value) => updateSetting("membershipEffects", value)} />
                <Toggle label="Show HUD" checked={draft.showHud} onChange={(value) => updateSetting("showHud", value)} />
                <Toggle label="Transparent sky (OBS)" checked={draft.transparentBackground} onChange={(value) => updateSetting("transparentBackground", value)} />
                <label className="field-label">Operating mode</label>
                <select value={draft.mode} onChange={(event) => updateSetting("mode", event.target.value as "test" | "production")}>
                  <option value="test">Test — simulated events enabled</option>
                  <option value="production">Production — simulated events disabled</option>
                </select>
              </div>
            </div>
          </section>

          <section className="panel log-panel">
            <div className="log-heading">
              <PanelTitle icon={<Activity />} eyebrow="LIVE TELEMETRY" title="Event activity" />
              <div className="tabs">
                <button className={activeTab === "events" ? "active" : ""} onClick={() => setActiveTab("events")}>Events</button>
                <button className={activeTab === "activity" ? "active" : ""} onClick={() => setActiveTab("activity")}>System log</button>
              </div>
            </div>
            <div className="event-log">
              {activeTab === "events" ? (
                state.recentEvents.length === 0 ? <EmptyLog text="No events yet. Run a test or connect a livestream." /> : (
                  state.recentEvents.slice(0, 40).map((event) => (
                    <div className="event-row" key={event.id}>
                      <span className={`event-type ${event.type}`}>{event.type === "like" ? <ThumbsUp size={15} /> : <UserPlus size={15} />}</span>
                      <div>
                        <strong>{event.actorName ?? labelForEvent(event.type)}</strong>
                        <small>{event.source} • {new Date(event.createdAt).toLocaleTimeString()}</small>
                      </div>
                      <span className="event-count">×{event.count}</span>
                      <span className={`event-status ${event.status}`}>{event.status}</span>
                    </div>
                  ))
                )
              ) : (
                state.activity.length === 0 ? <EmptyLog text="No system activity yet." /> : (
                  state.activity.slice(0, 60).map((entry) => (
                    <div className={`activity-row ${entry.level}`} key={entry.id}>
                      <time>{new Date(entry.createdAt).toLocaleTimeString()}</time>
                      <span>{entry.message}</span>
                    </div>
                  ))
                )
              )}
            </div>
          </section>

          <section className="panel obs-panel">
            <PanelTitle icon={<Volume2 />} eyebrow="BROADCAST" title="OBS setup" />
            <ol className="obs-steps">
              <li><strong>Add a Browser source</strong><span>Set the URL to <code>{overlayUrl}</code></span></li>
              <li><strong>Use a 1920 × 1080 canvas</strong><span>Width 1920, height 1080, and 60 FPS.</span></li>
              <li><strong>Enable audio intentionally</strong><span>Use “Control audio via OBS”, or launch OBS with autoplay permitted.</span></li>
              <li><strong>Keep this server running</strong><span>The backend polls YouTube and queues events even if the overlay reloads.</span></li>
            </ol>
          </section>
        </div>
      </main>
      <footer className="dashboard-footer">CROW HUNTER • Real events only. Simulated tests are always labelled.</footer>
    </div>
  );
}

function PanelTitle({ icon, eyebrow, title }: { icon: React.ReactNode; eyebrow: string; title: string }) {
  return (
    <div className="panel-title">
      <div className="panel-icon">{icon}</div>
      <div><span>{eyebrow}</span><h2>{title}</h2></div>
    </div>
  );
}

function Capability({ ok, label }: { ok: boolean; label: string }) {
  return <div className={`capability ${ok ? "ok" : ""}`}>{ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}<span>{label}</span></div>;
}

function Range({ label, value, min, max, step, suffix = "", onChange }: { label: string; value: number; min: number; max: number; step: number; suffix?: string; onChange: (value: number) => void }) {
  return (
    <label className="range-field">
      <span>{label}<output>{step < 1 ? value.toFixed(2) : value}{suffix}</output></span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} />
    </label>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <label className="toggle-field">
      <span>{label}</span>
      <button type="button" className={checked ? "toggle on" : "toggle"} onClick={() => onChange(!checked)} aria-pressed={checked}><i /></button>
    </label>
  );
}

function EmptyLog({ text }: { text: string }) {
  return <div className="empty-log"><Bird size={28} /><span>{text}</span></div>;
}

function labelForEvent(type: string): string {
  if (type === "subscriber") return "Subscriber count increased";
  if (type === "member") return "New channel member";
  if (type === "like") return "Like count increased";
  return "System event";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
