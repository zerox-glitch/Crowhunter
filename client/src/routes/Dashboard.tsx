import {
  Activity,
  AlertTriangle,
  Bird,
  CheckCircle2,
  Copy,
  Crown,
  ExternalLink,
  Flame,
  Gift,
  Heart,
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
  XCircle,
  Zap,
  Trophy,
  Target,
  Users
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { GameCanvas } from "../components/GameCanvas";
import type { AppSettings, BroadcastListItem, GiftMappingEntry } from "../types";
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
  const [tiktokInput, setTiktokInput] = useState("");
  const [giftCoins, setGiftCoins] = useState(5);
  const [giftName, setGiftName] = useState("Rose");
  const [giftSender, setGiftSender] = useState("Test Gifter");
  const dirty = useRef(false);
  const saveTimer = useRef<number | undefined>(undefined);
  const pendingPatch = useRef<Partial<AppSettings>>({});
  const draftRef = useRef<AppSettings | null>(null);

  useEffect(() => {
    if (state?.settings && !dirty.current) {
      setDraft(state.settings);
      draftRef.current = state.settings;
      if (state.settings.tiktokUsername) setTiktokInput(state.settings.tiktokUsername);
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
      const saved = await api<AppSettings>("/api/settings", { method: "PUT", body: JSON.stringify(patch) });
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

  async function switchPlatform(platform: "youtube" | "tiktok"): Promise<void> {
    if (draft?.platform === platform) return;
    const result = await run("mode", () => api<AppSettings>("/api/mode", { method: "POST", body: JSON.stringify({ platform }) }), `Switched to ${platform.toUpperCase()} mode — overlay will now follow ${platform} events`);
    if (result) { setDraft(result); draftRef.current = result; }
  }

  async function connectYouTube(): Promise<void> {
    const result = await run("connect", () => api<{ url: string }>("/api/auth/url"));
    if (result?.url) window.location.href = result.url;
  }

  async function connectTikTok(): Promise<void> {
    if (!tiktokInput.trim()) { notify("error", "Enter a TikTok username (e.g. @vyce)"); return; }
    await run("tiktok-connect", () => api("/api/tiktok/connect", { method: "POST", body: JSON.stringify({ username: tiktokInput.trim() }) }), `TikTok connecting to @${tiktokInput.trim().replace(/^@/, "")} — gifts will fire crow eliminations`);
  }

  async function selectStream(): Promise<void> {
    if (!selectedBroadcast) return;
    const stream = await run("select", () => api("/api/streams/select", { method: "POST", body: JSON.stringify({ broadcastId: selectedBroadcast }) }), "Livestream selected — event baselines established (high-water set, no replay)");
    if (stream) void loadStreams();
  }

  async function uploadLogo(file: File | undefined): Promise<void> {
    if (!file) return;
    const form = new FormData();
    form.append("logo", file);
    await run("logo", () => api("/api/logo", { method: "POST", body: form }), "Channel logo updated");
  }

  async function testSubscriber(): Promise<void> {
    await run("test-subscriber", () => api("/api/test/subscriber", { method: "POST", headers: { "Idempotency-Key": idempotencyKey() }, body: JSON.stringify({ name: testName }) }), "Test subscriber queued: exactly 3 eliminations");
  }

  async function testLike(): Promise<void> {
    await run("test-like", () => api("/api/test/like", { method: "POST", headers: { "Idempotency-Key": idempotencyKey() }, body: JSON.stringify({ count: 1 }) }), "Test like queued: exactly 1 elimination");
  }

  async function testGift(): Promise<void> {
    await run("test-gift", () => api("/api/tiktok/test-gift", { method: "POST", headers: { "Idempotency-Key": idempotencyKey() }, body: JSON.stringify({ coins: giftCoins, giftName, sender: giftSender }) }), `Test gift queued: ${giftName} (${giftCoins} coins) → scaled shots`);
  }

  async function saveAdminToken(): Promise<void> {
    setAdminToken(adminInput.trim());
    try {
      await api("/api/admin/verify");
      setAuthPrompt(false);
      setAdminInput("");
      notify("success", "Dashboard unlocked");
      if (state?.connection.connected) void loadStreams();
    } catch (error) { notify("error", errorMessage(error)); }
  }

  function updateGiftMapping(index: number, patch: Partial<GiftMappingEntry>): void {
    if (!draft) return;
    const next = [...draft.giftMapping];
    next[index] = { ...next[index], ...patch };
    updateSetting("giftMapping", next);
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
  const tiktok = state.tiktok;
  const stats = state.stats;
  const isYouTubeMode = draft.platform === "youtube";
  const isTikTokMode = draft.platform === "tiktok";
  const mustAuthenticate = state.security.adminRequired && !getAdminToken();
  const overlayUrl = `${window.location.origin}/overlay`;

  return (
    <div className="dashboard-shell cinematic">
      <header className="dashboard-header">
        <div className="dashboard-logo">
          <div className="dashboard-logo-mark"><Bird size={30} /></div>
          <div><strong>CROW HUNTER</strong><span>LIVESTREAM CONTROL ROOM — DUAL PLATFORM</span></div>
        </div>
        <div className="header-actions">
          <span className={`socket-status ${socketStatus}`}><i /> {socketStatus === "open" ? "REALTIME CONNECTED" : socketStatus.toUpperCase()}</span>
          <a className="button ghost" href="/overlay" target="_blank" rel="noreferrer"><ExternalLink size={16} /> Open overlay</a>
        </div>
      </header>

      {toast && <div className={`toast ${toast.kind}`}>{toast.kind === "success" ? <CheckCircle2 size={19} /> : toast.kind === "error" ? <XCircle size={19} /> : <Activity size={19} />}{toast.text}</div>}
      {(authPrompt || mustAuthenticate) && (
        <div className="modal-backdrop">
          <div className="auth-modal"><KeyRound size={34} /><h2>Dashboard protected</h2><p>Enter the ADMIN_TOKEN configured on this CROW HUNTER server.</p>
            <input type="password" autoFocus value={adminInput} onChange={(event) => setAdminInput(event.target.value)} onKeyDown={(event) => event.key === "Enter" && void saveAdminToken()} placeholder="Admin token" />
            <button className="button primary" onClick={() => void saveAdminToken()}><ShieldCheck size={17} /> Unlock dashboard</button>
          </div>
        </div>
      )}

      <main className="dashboard-main">
        <section className="panel mode-switch-panel">
          <div className="mode-switch-heading">
            <div className="panel-icon"><Zap size={18} /></div>
            <div><span className="eyebrow">PLATFORM MODE</span><h2>One overlay, one engine — choose your hunt</h2></div>
          </div>
          <div className="mode-switch-row">
            <button className={`mode-button youtube ${isYouTubeMode ? "active" : ""}`} onClick={() => void switchPlatform("youtube")} disabled={busy === "mode"}>
              <div className="mode-icon"><Users size={22} /></div><div><strong>YOUTUBE</strong><small>Subs (3 shots) • Likes (1) • Anti-farming high-water</small></div>{isYouTubeMode && <CheckCircle2 size={18} className="mode-check" />}
            </button>
            <button className={`mode-button tiktok ${isTikTokMode ? "active" : ""}`} onClick={() => void switchPlatform("tiktok")} disabled={busy === "mode"}>
              <div className="mode-icon"><Gift size={22} /></div><div><strong>TIKTOK LIVE</strong><small>Gifts scaled by coins • Combo • Boss crow</small></div>{isTikTokMode && <CheckCircle2 size={18} className="mode-check" />}
            </button>
          </div>
          <p className="mode-note">
            {isYouTubeMode
              ? `YouTube mode: ${connection.connected ? `${connection.channel?.title ?? "YouTube"} is connected via OAuth` : "not connected — Connect YouTube below"} • Sub counts use high-water mark (decays 1/60s, no farming). Overlay follows YouTube events.`
              : `TikTok mode: ${tiktok.connected ? `@${tiktok.username} LIVE` : "connect a TikTok LIVE username"} — gifts drive crow eliminations, combo & boss crow active. Same overlay URL.`}
          </p>
        </section>

        <section className="preview-section panel">
          <div className="section-heading">
            <div>
              <span className="eyebrow">
                {isYouTubeMode
                  ? connection.stream
                    ? `● LIVE • ${connection.stream.concurrentViewers != null ? `${connection.stream.concurrentViewers.toLocaleString()} watching` : "LIVE"}`
                    : connection.connected
                      ? `● ${connection.state.toUpperCase()} • ${connection.channel?.title ?? "YouTube"}`
                      : `${connection.state.toUpperCase()} • Connect YouTube`
                  : tiktok.connected && tiktok.isLive
                    ? `● LIVE • @${tiktok.username} • ${tiktok.viewerCount != null ? `${tiktok.viewerCount} watching` : "LIVE"}`
                    : tiktok.connected
                      ? `● ${tiktok.state.toUpperCase()} • @${tiktok.username}`
                      : `${tiktok.state.toUpperCase()} • Connect TikTok`}
              </span>
              <h1>
                {isYouTubeMode
                  ? connection.stream?.title ?? (connection.connected ? `Ready — ${connection.channel?.title ?? "select a livestream"}` : "The cornfield is ready.")
                  : tiktok.connected
                    ? `@${tiktok.username} — TikTok hunt`
                    : "The cornfield is ready."}
              </h1>
            </div>
            <div className="preview-meta"><span className={`mode-pill ${draft.mode}`}>{draft.mode === "test" ? "TEST MODE" : "PRODUCTION"}</span><span className={`platform-pill ${draft.platform}`}>{draft.platform.toUpperCase()}</span></div>
          </div>
          <div className="preview-frame"><GameCanvas settings={draft} stats={state.stats} connection={connection} gameEvent={gameEvent} send={send} variant="preview" /></div>
          <div className="stats-bar">
            <div className="stat-chip"><Trophy size={14} /> Eliminated <strong>{stats.crowsEliminated}</strong></div>
            <div className="stat-chip"><Gift size={14} /> Gifts <strong>{stats.giftsTotal}</strong> ({stats.giftsTotalCoins} coins)</div>
            <div className={`stat-chip combo ${stats.combo > 1 ? "hot" : ""}`}><Flame size={14} /> Combo <strong>{stats.combo}x</strong> {stats.comboExpiresAt ? `(${Math.max(0, Math.ceil(((stats.comboExpiresAt ?? 0) - Date.now()) / 1000))}s)` : ""}</div>
            <div className="stat-chip"><Target size={14} /> Boss <strong>{stats.bossProgress}/{draft.bossEvery}</strong></div>
            <div className="stat-chip"><Crown size={14} /> Top: <strong>{stats.topGifter?.name ?? "—"}</strong> {stats.topGifter ? `(${stats.topGifter.coins} coins)` : ""}</div>
            <div className="stat-chip"><Sparkles size={14} /> Lv <strong>{stats.level}</strong> ({stats.giftsThisLevel}/{draft.levelThreshold})</div>
          </div>
          <div className="preview-footer"><span><i className="green-dot" /> This preview uses the same renderer as OBS.</span><button className="text-button" onClick={() => { void navigator.clipboard.writeText(overlayUrl); notify("success", "OBS overlay URL copied"); }}><Copy size={14} /> {overlayUrl}</button></div>
        </section>

        <div className="dashboard-grid">
          <section className={`panel connection-panel ${!isYouTubeMode ? "dimmed" : ""}`}>
            <PanelTitle icon={<Link2 />} eyebrow="YOUTUBE" title={isYouTubeMode ? "YouTube Connection — ACTIVE" : "YouTube Connection"} />
            {!connection.oauthConfigured ? (
              <div className="setup-warning"><AlertTriangle size={22} /><div><strong>OAuth credentials required</strong><p>Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to env, then restart.</p></div></div>
            ) : (
              <>
                <div className={`connection-card ${connection.state}`}>
                  {connection.channel?.thumbnailUrl ? <img src={connection.channel.thumbnailUrl} alt="" /> : <div className="channel-fallback"><UserPlus /></div>}
                  <div><span className="status-label"><i /> {connection.state.toUpperCase()}</span><strong>{connection.channel?.title ?? "No YouTube account connected"}</strong><small>{connection.lastPollAt ? `Last verified ${new Date(connection.lastPollAt).toLocaleTimeString()}` : "OAuth tokens stay on the server"}</small></div>
                </div>
                <div className="highwater-grid">
                  <div className="highwater-card"><strong>Subs: {stats.subscriberCount ?? "—"}</strong><small>High-water: {connection.highWaterSub ?? stats.highWaterSub ?? "—"}</small>{connection.highWaterSubDecayIn != null && <small className="decay">Decay in {Math.ceil((connection.highWaterSubDecayIn ?? 0) / 1000)}s (−1/min)</small>}<small className="hint">Only fires when count exceeds high-water. Unsub/resub below mark = 0 shots.</small></div>
                  <div className="highwater-card"><strong>Likes: {stats.likeCount ?? "—"}</strong><small>High-water: {connection.highWaterLike ?? stats.highWaterLike ?? "—"}</small>{connection.highWaterLikeDecayIn != null && <small className="decay">Decay in {Math.ceil((connection.highWaterLikeDecayIn ?? 0) / 1000)}s</small>}</div>
                </div>
                <div className="button-row">
                  {!connection.connected ? (
                    <button className="button primary" disabled={busy === "connect"} onClick={() => void connectYouTube()}>{busy === "connect" ? <LoaderCircle className="spin" size={16} /> : <Link2 size={16} />} Connect YouTube</button>
                  ) : (
                    <>
                      <button className="button" onClick={() => void run("verify", () => api("/api/streams/verify", { method: "POST" }), "YouTube verified — account still connected (read-only check)")}> <ShieldCheck size={16} /> Verify</button>
                      <button className="button" onClick={() => void run("reconnect", () => api("/api/streams/reconnect", { method: "POST" }), "Reconnected to livestream")}><RefreshCw size={16} /> Reconnect</button>
                      <button className="button danger" onClick={() => void run("disconnect", () => api("/api/auth/disconnect", { method: "POST" }), "YouTube disconnected")}><LogOut size={16} /> Disconnect</button>
                    </>
                  )}
                </div>
              </>
            )}
            {connection.connected && (
              <div className="stream-picker"><label>Active livestream</label><div><select value={selectedBroadcast} onChange={(event) => setSelectedBroadcast(event.target.value)}><option value="">Choose a broadcast…</option>{streams.map((stream) => <option key={stream.broadcastId} value={stream.broadcastId} disabled={!stream.hasChat}>{stream.title} • {stream.status}{!stream.hasChat ? " (no chat)" : ""}</option>)}</select><button className="icon-button" title="Refresh broadcasts" onClick={() => void loadStreams()}><RefreshCw size={17} className={busy === "streams" ? "spin" : ""} /></button></div><button className="button primary full" disabled={!selectedBroadcast || busy === "select"} onClick={() => void selectStream()}><ListVideo size={16} /> Use selected livestream</button>{connection.stream && <div className="active-stream"><span>ACTIVE STREAM</span><strong>{connection.stream.title}</strong><small>{connection.stream.status} {connection.stream.concurrentViewers !== null ? `• ${connection.stream.concurrentViewers.toLocaleString()} watching` : ""}</small></div>}</div>
            )}
            <div className="capability-list"><Capability ok={connection.chatAvailable} label="Live chat polling" /><Capability ok={connection.likeCountAvailable} label="Cumulative like-count deltas" /><Capability ok={connection.subscriberCountAvailable} label="Subscriber-count deltas" /><Capability ok={false} label="Subscriber identities / individual like events" /></div>
            <p className="api-note"><AlertTriangle size={15} /> {connection.note}</p>
            {connection.lastError && <p className="error-note">{connection.lastError}</p>}
          </section>

          <section className={`panel connection-panel tiktok ${!isTikTokMode ? "dimmed" : ""}`}>
            <PanelTitle icon={<Gift />} eyebrow="TIKTOK LIVE" title={isTikTokMode ? "TikTok LIVE — ACTIVE" : "TikTok LIVE"} />
            <div className={`connection-card ${tiktok.state}`}>
              <div className="channel-fallback tiktok"><Gift size={22} /></div>
              <div><span className="status-label"><i /> {tiktok.state.toUpperCase()}</span><strong>{tiktok.username ? `@${tiktok.username}` : "No TikTok room connected"}</strong><small>{tiktok.connected ? `Room ${tiktok.roomId ?? "?"} • ${tiktok.viewerCount ?? "?"} viewers • ${tiktok.isLive ? "LIVE" : "checking live status"}` : tiktok.lastError ?? "Connect by @username — unofficial WebCast adapter (no login)"}</small></div>
            </div>
            <div className="button-row"><input placeholder="@username (e.g. @vyce)" value={tiktokInput} onChange={(e) => setTiktokInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void connectTikTok()} style={{ flex: 1 }} />{!tiktok.connected ? <button className="button primary" disabled={busy === "tiktok-connect"} onClick={() => void connectTikTok()}>{busy === "tiktok-connect" ? <LoaderCircle className="spin" size={16} /> : <Gift size={16} />} Connect</button> : <button className="button danger" onClick={() => void run("tiktok-disconnect", () => api("/api/tiktok/disconnect", { method: "POST" }), "TikTok disconnected")}><LogOut size={16} /> Disconnect</button>}</div>
            <p className="api-note"><AlertTriangle size={15} /> {tiktok.note}</p>
            {tiktok.lastError && <p className="error-note">{tiktok.lastError}</p>}
            <div className="tiktok-test-row"><h4>Test gift (always works — simulates a LIVE gift)</h4><div className="gift-inputs"><input placeholder="Gift name" value={giftName} onChange={(e) => setGiftName(e.target.value)} /><input type="number" min={1} max={10000} value={giftCoins} onChange={(e) => setGiftCoins(Number(e.target.value) || 1)} style={{ width: 90 }} /><span>coins</span><input placeholder="Sender" value={giftSender} onChange={(e) => setGiftSender(e.target.value)} style={{ width: 140 }} /><button className="button primary" disabled={busy === "test-gift"} onClick={() => void testGift()}><Gift size={16} /> Fire gift</button></div><small>1 coin = 1 shot • 5 coins shotgun (5) • 100+ coins storm (30) + slow-mo — editable below</small></div>
          </section>

          <section className="panel settings-panel">
            <PanelTitle icon={<Trophy />} eyebrow="TIKTOK" title="Gift scaling & progress" />
            <p className="panel-intro">Edit coin thresholds — changes apply instantly to next gift. Combo window {draft.comboWindowMs / 1000}s, boss every {draft.bossEvery} kills, level every {draft.levelThreshold} gifts.</p>
            <div className="gift-table">
              <div className="gift-table-head"><span>Coins</span><span>Shots</span><span>Effect</span><span>Label</span></div>
              {draft.giftMapping.map((entry, idx) => (
                <div key={idx} className="gift-table-row">
                  <span><input type="number" min={1} value={entry.minCoins} onChange={(e) => updateGiftMapping(idx, { minCoins: Number(e.target.value) })} style={{ width: 60 }} /> — <input type="number" value={entry.maxCoins ?? ""} placeholder="∞" onChange={(e) => updateGiftMapping(idx, { maxCoins: e.target.value === "" ? null : Number(e.target.value) })} style={{ width: 60 }} /></span>
                  <span><input type="number" min={1} max={100} value={entry.shots} onChange={(e) => updateGiftMapping(idx, { shots: Number(e.target.value) })} style={{ width: 60 }} /></span>
                  <span><select value={entry.effect} onChange={(e) => updateGiftMapping(idx, { effect: e.target.value as GiftMappingEntry["effect"] })}><option value="single">single</option><option value="shotgun">shotgun</option><option value="storm">storm</option><option value="slowmo_storm">slow-mo storm</option></select></span>
                  <span><input value={entry.label} onChange={(e) => updateGiftMapping(idx, { label: e.target.value })} style={{ width: 160 }} /></span>
                </div>
              ))}
            </div>
            <div className="settings-columns" style={{ marginTop: 16 }}>
              <Range label="Boss every X kills" value={draft.bossEvery} min={5} max={100} step={1} onChange={(v) => updateSetting("bossEvery", v)} />
              <Range label="Combo window" value={draft.comboWindowMs} min={2000} max={15000} step={500} suffix="ms" onChange={(v) => updateSetting("comboWindowMs", v)} />
              <Range label="Level threshold" value={draft.levelThreshold} min={10} max={200} step={5} suffix=" gifts" onChange={(v) => updateSetting("levelThreshold", v)} />
            </div>
            <div className="progress-preview"><div className="progress-bar"><div className="progress-fill" style={{ width: `${Math.min(100, (stats.giftsThisLevel / draft.levelThreshold) * 100)}%` }} /></div><small>Level {stats.level} — {stats.giftsThisLevel}/{draft.levelThreshold} to next • Top gifter: {stats.topGifter?.name ?? "—"} ({stats.topGifter?.coins ?? 0} coins) • Boss {stats.bossProgress}/{draft.bossEvery}</small></div>
          </section>

          <section className="panel test-panel">
            <PanelTitle icon={<Sparkles />} eyebrow="REHEARSAL" title="Test the hunt" />
            <p className="panel-intro">Simulated events are always labelled. They never count as real activity.</p>
            <label className="field-label">Test subscriber display name</label><input value={testName} maxLength={60} onChange={(event) => setTestName(event.target.value)} />
            <div className="test-buttons">
              <button className="test-button subscriber" disabled={!state.testEventsAllowed || busy === "test-subscriber"} onClick={() => void testSubscriber()}><UserPlus size={24} /><span><strong>Test subscriber</strong><small>Exactly 3 eliminations</small></span></button>
              <button className="test-button like" disabled={!state.testEventsAllowed || busy === "test-like"} onClick={() => void testLike()}><ThumbsUp size={23} /><span><strong>Test like</strong><small>Exactly 1 elimination</small></span></button>
            </div>
            {!state.testEventsAllowed && <p className="error-note">Test events are disabled in production mode.</p>}
            <div className="queue-card"><Activity size={21} /><div><strong>{state.queueDepth}</strong><span>events waiting / performing</span></div><button className="button danger subtle" onClick={() => { if (window.confirm("Reset crow eliminations and event statistics? Current YouTube counters & TikTok totals are preserved unless you reset fully.")) { void run("reset", () => api("/api/stats/reset", { method: "POST" }), "Statistics reset"); } }}><RotateCcw size={15} /> Reset stats</button></div>
          </section>

          <section className="panel branding-panel">
            <PanelTitle icon={<ImagePlus />} eyebrow="IDENTITY" title="Channel logo" />
            <div className="logo-upload-row"><div className="dashboard-logo-preview">{draft.logoPath ? <img src={`/uploads/${encodeURIComponent(draft.logoPath)}`} alt="Channel logo preview" /> : <Bird size={48} />}</div><div><strong>{draft.logoOriginalName ?? "No channel logo uploaded"}</strong><p>PNG, JPEG, WebP, or GIF. Maximum 5 MB. The original aspect ratio is always preserved.</p><div className="button-row"><label className="button primary upload-button"><Upload size={16} /> Upload logo<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(event) => void uploadLogo(event.target.files?.[0])} /></label>{draft.logoPath && <button className="button danger" onClick={() => void run("remove-logo", () => api("/api/logo", { method: "DELETE" }), "Logo removed")}>Remove</button>}</div></div></div>
          </section>

          <section className="panel settings-panel">
            <PanelTitle icon={<Settings2 />} eyebrow="GAMEPLAY" title="Game settings" />
            <div className="settings-columns">
              <div><Range label="Master volume" value={draft.masterVolume} min={0} max={1} step={0.01} onChange={(value) => updateSetting("masterVolume", value)} /><Range label="Rifle & effects" value={draft.rifleVolume} min={0} max={1} step={0.01} onChange={(value) => updateSetting("rifleVolume", value)} /><Range label="Elimination effects" value={draft.effectsVolume} min={0} max={1} step={0.01} onChange={(value) => updateSetting("effectsVolume", value)} /><Range label="Notifications" value={draft.notificationVolume} min={0} max={1} step={0.01} onChange={(value) => updateSetting("notificationVolume", value)} /><Range label="Wind ambience" value={draft.ambienceVolume} min={0} max={1} step={0.01} onChange={(value) => updateSetting("ambienceVolume", value)} /></div>
              <div><Range label="Animation speed" value={draft.animationSpeed} min={0.5} max={2} step={0.05} suffix="×" onChange={(value) => updateSetting("animationSpeed", value)} /><Range label="Maximum active crows" value={draft.maxActiveCrows} min={1} max={20} step={1} onChange={(value) => updateSetting("maxActiveCrows", value)} /><Toggle label="Subscriber effects" checked={draft.subscriberEffects} onChange={(value) => updateSetting("subscriberEffects", value)} /><Toggle label="Like effects" checked={draft.likeEffects} onChange={(value) => updateSetting("likeEffects", value)} /><Toggle label="Membership effects" checked={draft.membershipEffects} onChange={(value) => updateSetting("membershipEffects", value)} /><Toggle label="Show HUD" checked={draft.showHud} onChange={(value) => updateSetting("showHud", value)} /><Toggle label="Transparent sky (OBS)" checked={draft.transparentBackground} onChange={(value) => updateSetting("transparentBackground", value)} /><label className="field-label">Operating mode</label><select value={draft.mode} onChange={(event) => updateSetting("mode", event.target.value as "test" | "production")}><option value="test">Test — simulated events enabled</option><option value="production">Production — simulated events disabled</option></select></div>
            </div>
          </section>

          <section className="panel log-panel">
            <div className="log-heading"><PanelTitle icon={<Activity />} eyebrow="LIVE TELEMETRY" title="Event activity" /><div className="tabs"><button className={activeTab === "events" ? "active" : ""} onClick={() => setActiveTab("events")}>Events</button><button className={activeTab === "activity" ? "active" : ""} onClick={() => setActiveTab("activity")}>System log</button></div></div>
            <div className="event-log">
              {activeTab === "events" ? (state.recentEvents.length === 0 ? <EmptyLog text="No events yet. Run a test or connect a livestream." /> : state.recentEvents.slice(0, 40).map((event) => <div className="event-row" key={event.id}><span className={`event-type ${event.type}`}>{iconForEvent(event.type)}</span><div><strong>{event.actorName ?? labelForEvent(event.type)}</strong><small>{event.source} • {new Date(event.createdAt).toLocaleTimeString()} {event.coinValue ? `• ${event.coinValue} coins` : ""}</small></div><span className="event-count">×{event.count}</span><span className={`event-status ${event.status}`}>{event.status}</span></div>)) : (state.activity.length === 0 ? <EmptyLog text="No system activity yet." /> : state.activity.slice(0, 60).map((entry) => <div className={`activity-row ${entry.level}`} key={entry.id}><time>{new Date(entry.createdAt).toLocaleTimeString()}</time><span>{entry.message}</span></div>))}
            </div>
          </section>

          <section className="panel obs-panel">
            <PanelTitle icon={<Volume2 />} eyebrow="BROADCAST" title="OBS setup" />
            <ol className="obs-steps"><li><strong>Add a Browser source</strong><span>Set the URL to <code>{overlayUrl}</code></span></li><li><strong>Use a 1920 × 1080 canvas</strong><span>Width 1920, height 1080, and 60 FPS.</span></li><li><strong>Enable audio intentionally</strong><span>Use “Control audio via OBS”, or launch OBS with autoplay permitted.</span></li><li><strong>Keep this server running</strong><span>Backend polls YouTube / listens to TikTok — overlay works in both modes via same URL.</span></li></ol>
          </section>
        </div>
      </main>
      <footer className="dashboard-footer">CROW HUNTER • Dual-platform: YouTube + TikTok LIVE • Same overlay, same crows.</footer>
    </div>
  );
}

function PanelTitle({ icon, eyebrow, title }: { icon: React.ReactNode; eyebrow: string; title: string }) {
  return <div className="panel-title"><div className="panel-icon">{icon}</div><div><span>{eyebrow}</span><h2>{title}</h2></div></div>;
}
function Capability({ ok, label }: { ok: boolean; label: string }) {
  return <div className={`capability ${ok ? "ok" : ""}`}>{ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}<span>{label}</span></div>;
}
function Range({ label, value, min, max, step, suffix = "", onChange }: { label: string; value: number; min: number; max: number; step: number; suffix?: string; onChange: (value: number) => void }) {
  return <label className="range-field"><span>{label}<output>{step < 1 ? value.toFixed(2) : value}{suffix}</output></span><input type="range" min={min} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} /></label>;
}
function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return <label className="toggle-field"><span>{label}</span><button type="button" className={checked ? "toggle on" : "toggle"} onClick={() => onChange(!checked)} aria-pressed={checked}><i /></button></label>;
}
function EmptyLog({ text }: { text: string }) { return <div className="empty-log"><Bird size={28} /><span>{text}</span></div>; }
function iconForEvent(type: string): React.ReactNode {
  if (type === "gift") return <Gift size={15} />;
  if (type === "like") return <ThumbsUp size={15} />;
  if (type === "follow") return <Heart size={15} />;
  if (type === "subscriber") return <UserPlus size={15} />;
  return <Sparkles size={15} />;
}
function labelForEvent(type: string): string {
  if (type === "subscriber") return "Subscriber count increased";
  if (type === "member") return "New channel member";
  if (type === "like") return "Like count increased";
  if (type === "gift") return "TikTok gift";
  if (type === "follow") return "New follower";
  if (type === "chat") return "Chat message";
  return "System event";
}
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
