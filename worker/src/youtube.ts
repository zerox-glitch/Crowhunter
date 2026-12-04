// Fetch-based YouTube polling for Workers (replaces googleapis).
// Polling is driven by the DO alarm chain, not setInterval.

import type { Db, StoredStreamState } from "./db.js";
import type { ConnectionStatus, GameEvent, StreamInfo } from "./types.js";
import { NOTE } from "./types.js";

const SCOPES = ["https://www.googleapis.com/auth/youtube.readonly"];

interface YouTubeEnv {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REDIRECT_URI?: string;
  APP_BASE_URL?: string;
}

interface BroadcastListItem extends StreamInfo {
  hasChat: boolean;
  privacyStatus: string;
}

type AlarmKind = "chat" | "stats" | "highWaterDecay" | "tiktokReconnect" | "pump" | "renderTimeout";

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const maybe = error as Error & { response?: { data?: { error?: { message?: string } } } };
    return maybe.response?.data?.error?.message ?? error.message;
  }
  return String(error);
}

function backoff(attempt: number): number {
  return Math.min(300_000, 2 ** Math.min(attempt, 8) * 1000 + Math.floor(Math.random() * 750));
}

function randomState(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function mapBroadcast(item: YouTubeBroadcast): BroadcastListItem {
  return {
    broadcastId: item.id ?? "",
    videoId: item.id ?? "",
    liveChatId: item.snippet?.liveChatId ?? "",
    title: item.snippet?.title ?? "Untitled broadcast",
    status: item.status?.lifeCycleStatus ?? item.status?.privacyStatus ?? "unknown",
    thumbnailUrl: item.snippet?.thumbnails?.medium?.url ?? item.snippet?.thumbnails?.default?.url ?? null,
    scheduledStartTime: item.snippet?.scheduledStartTime ?? null,
    actualStartTime: item.snippet?.actualStartTime ?? null,
    concurrentViewers: null,
    hasChat: Boolean(item.snippet?.liveChatId),
    privacyStatus: item.status?.privacyStatus ?? "unknown",
  };
}

export function createYouTube(
  db: Db,
  env: YouTubeEnv,
  opts: {
    getAccessToken: () => Promise<string | null>;
    setAccessToken: (tokens: TokenBundle) => Promise<void>;
    enqueue: (event: GameEvent) => boolean;
    addActivity: (level: "info" | "warn" | "error", msg: string) => void;
    scheduleAlarm: (delayMs: number, kind: AlarmKind) => Promise<void>;
    cancelAlarms: () => Promise<void>;
  },
) {
  const oauthConfigured = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

  let channel: { id: string; title: string; thumbnailUrl: string | null } | null = null;
  let stream: StreamInfo | null = null;
  let state: ConnectionStatus["state"] = "disconnected";
  let lastPollAt: number | null = null;
  let lastError: string | null = null;
  let reconnectAttempt = 0;
  let chatAvailable = false;
  let likeCountAvailable = false;
  let subscriberCountAvailable = false;
  let chatFailures = 0;
  let statsFailures = 0;
  let pageToken: string | null = null;
  let chatInitialized = false;
  let streamState: StoredStreamState | null = null;
  let lastChannelPoll = 0;
  // OAuth state is stored durably in DO SQLite (oauth_states table) — the old in-memory Map
  // lost entries when the DO hibernated/evicted between the redirect to Google and the
  // callback, causing "Invalid or expired OAuth state".

  let _getTokens: () => Promise<TokenBundle | null> = async () => null;
  let _saveTokens: (b: TokenBundle) => Promise<void> = async () => {};

  function restoreFromDb() {
    const stored = db.loadOAuth();
    if (stored?.channel) channel = stored.channel;
    const selected = db.loadSelectedStream();
    if (selected) {
      stream = selected;
      const ss = db.getStreamState(selected.broadcastId);
      if (ss) {
        streamState = ss;
        pageToken = ss.pageToken;
        chatInitialized = Boolean(pageToken);
      }
      state = "connecting";
    }
    if (channel) {
      // Account is authenticated — show CONNECTED even if no livestream
      // is selected yet. Polling will only resume if a stream was
      // persisted; otherwise we verify the token in the background and
      // settle lastPollAt so banner/card don't stay on CONNECTING forever.
      state = "connected";
      if (!lastPollAt) lastPollAt = Date.now();
    } else if (!stream) {
      state = "disconnected";
    }
  }

  async function fetchWithAuth(url: string, token: string, init?: RequestInit): Promise<Response> {
    const res = await fetch(url, {
      ...init,
      headers: { ...(init?.headers ?? {}), Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      const refreshed = await refreshAccessToken();
      if (refreshed) {
        return fetch(url, {
          ...init,
          headers: { ...(init?.headers ?? {}), Authorization: `Bearer ${refreshed}` },
        });
      }
    }
    return res;
  }

  async function doRefreshChannel(accessToken?: string): Promise<void> {
    const token = accessToken ?? (await _getTokens())?.access_token;
    if (!token) throw new Error("No access token");
    const url = `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true`;
    const res = await fetchWithAuth(url, token);
    if (!res.ok) throw new Error(`channels.list failed: ${await res.text()}`);
    const data = (await res.json()) as { items?: Array<{ id: string; snippet?: { title?: string; thumbnails?: { default?: { url?: string } } }; statistics?: { hiddenSubscriberCount?: boolean; subscriberCount?: string } }> };
    const item = data.items?.[0];
    if (!item?.id) throw new Error("No YouTube channel found for this Google account");
    channel = {
      id: item.id,
      title: item.snippet?.title ?? "YouTube channel",
      thumbnailUrl: item.snippet?.thumbnails?.default?.url ?? null,
    };
    subscriberCountAvailable = !item.statistics?.hiddenSubscriberCount;
    if (item.statistics?.subscriberCount !== undefined && subscriberCountAvailable) {
      db.setSubscriberCount(Number(item.statistics.subscriberCount));
    }
    // Persist channel durably — saveTokens may have stored null channel initially
    try {
      db.updateOAuthChannel(channel);
    } catch {}
    // eslint-disable-next-line no-console
    console.log(`[youtube] refreshed channel ${channel.id} ${channel.title}`);
  }

  async function refreshAccessToken(): Promise<string | null> {
    const bundle = await _getTokens();
    if (!bundle?.refresh_token) return null;
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID ?? "",
        client_secret: env.GOOGLE_CLIENT_SECRET ?? "",
        refresh_token: bundle.refresh_token,
        grant_type: "refresh_token",
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { access_token: string; expires_in: number };
    const merged = { ...bundle, access_token: data.access_token, expiry_date: Date.now() + data.expires_in * 1000 };
    await _saveTokens(merged);
    return data.access_token;
  }

  function handlePollError(area: string, error: unknown, delay: number) {
    const msg = errorMessage(error);
    lastError = `${area}: ${msg}`;
    state = "reconnecting";
    reconnectAttempt += 1;
    opts.addActivity("warn", `YouTube ${area} error; retrying in ${Math.round(delay / 1000)}s: ${msg}`);
    if (/invalid_grant|invalid credentials|unauthorized/i.test(msg)) {
      state = "error";
      void opts.cancelAlarms();
      opts.addActivity("error", "YouTube authorization expired. Reconnect the account in the dashboard.");
    }
  }

  async function pollChat(): Promise<number> {
    if (!stream || !streamState) return 10_000;
    const token = (await _getTokens())?.access_token;
    if (!token) throw new Error("No access token");
    const firstBaseline = !chatInitialized && !pageToken;
    let url = `https://www.googleapis.com/youtube/v3/liveChat/messages?liveChatId=${encodeURIComponent(stream.liveChatId)}&part=id,snippet,authorDetails&maxResults=200`;
    if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
    let res: Response;
    try {
      res = await fetchWithAuth(url, token);
    } catch (e) {
      throw e;
    }
    if (!res.ok) {
      const text = await res.text();
      if (pageToken && /pageToken|invalid argument|expired/i.test(text)) {
        pageToken = null;
        chatInitialized = false;
        if (streamState) {
          streamState.pageToken = null;
          db.saveStreamState(streamState);
        }
        return 1_000;
      }
      throw new Error(`liveChatMessages.list failed: ${text}`);
    }
    const data = (await res.json()) as {
      items?: Array<{ id?: string; snippet?: { type?: string; publishedAt?: string }; authorDetails?: { displayName?: string; profileImageUrl?: string } }>;
      nextPageToken?: string;
      pollingIntervalMillis?: number;
    };
    const messages = data.items ?? [];
    if (!firstBaseline) {
      for (const m of messages) processChatMessage(m);
    }
    pageToken = data.nextPageToken ?? null;
    chatInitialized = true;
    if (streamState) {
      streamState.pageToken = pageToken;
      db.saveStreamState(streamState);
    }
    chatAvailable = true;
    const rec = Number(data.pollingIntervalMillis ?? 5000);
    return Math.max(3000, Math.min(rec, 30000));
  }

  function processChatMessage(message: { id?: string; snippet?: { type?: string; publishedAt?: string }; authorDetails?: { displayName?: string; profileImageUrl?: string } }) {
    if (!message.id) return;
    if (message.snippet?.type !== "newSponsorEvent") return;
    const event: GameEvent = {
      id: `yt:chat:${message.id}`,
      type: "member",
      actorName: message.authorDetails?.displayName ?? null,
      actorImage: message.authorDetails?.profileImageUrl ?? null,
      count: 1,
      source: "youtube-chat",
      simulated: false,
      message: "New channel member (YouTube membership, not a new subscriber)",
      createdAt: message.snippet?.publishedAt ? new Date(message.snippet.publishedAt).getTime() : Date.now(),
    };
    opts.enqueue(event);
  }

  async function pollCounters(): Promise<void> {
    if (!stream || !streamState) return;
    const token = (await _getTokens())?.access_token;
    if (!token) throw new Error("No access token");
    const shouldPollChannel = Date.now() - lastChannelPoll > 55_000;
    const videoUrl = `https://www.googleapis.com/youtube/v3/videos?part=statistics,liveStreamingDetails&id=${encodeURIComponent(stream.videoId)}`;
    const videoRes = await fetchWithAuth(videoUrl, token);
    if (!videoRes.ok) throw new Error(`videos.list failed: ${await videoRes.text()}`);
    const videoData = (await videoRes.json()) as { items?: Array<{ statistics?: { likeCount?: string }; liveStreamingDetails?: { concurrentViewers?: string } }> };
    const video = videoData.items?.[0];
    if (!video) throw new Error("The selected video is no longer available");
    likeCountAvailable = video.statistics?.likeCount !== undefined;
    const currentLikes = likeCountAvailable ? Number(video.statistics?.likeCount) : null;
    if (video.liveStreamingDetails?.concurrentViewers !== undefined) {
      stream.concurrentViewers = Number(video.liveStreamingDetails.concurrentViewers);
    }
    let currentSubs = streamState.subscriberCount;
    if (shouldPollChannel) {
      lastChannelPoll = Date.now();
      const channelUrl = `https://www.googleapis.com/youtube/v3/channels?part=statistics&mine=true`;
      const channelRes = await fetchWithAuth(channelUrl, token);
      if (!channelRes.ok) throw new Error(`channels.list failed: ${await channelRes.text()}`);
      const channelData = (await channelRes.json()) as { items?: Array<{ statistics?: { hiddenSubscriberCount?: boolean; subscriberCount?: string } }> };
      const ch = channelData.items?.[0];
      subscriberCountAvailable = !ch?.statistics?.hiddenSubscriberCount;
      currentSubs = subscriberCountAvailable && ch?.statistics?.subscriberCount !== undefined ? Number(ch.statistics.subscriberCount) : null;
    }

    const prevLikes = streamState.likeCount;
    const prevSubs = streamState.subscriberCount;
    const generation = (streamState.generation ?? 0) + 1;
    let changed = false;

    if (currentLikes !== prevLikes) {
      db.setLikeCount(currentLikes);
      const hwLike = db.getHighWater("like");
      if (hwLike.value === null) {
        db.setHighWater("like", currentLikes);
      } else if (currentLikes !== null && currentLikes > (hwLike.value ?? -1)) {
        const delta = currentLikes - (hwLike.value ?? currentLikes);
        if (delta > 0) {
          opts.enqueue({
            id: `yt:likes:${stream.videoId}:${generation}`,
            type: "like",
            actorName: null,
            actorImage: null,
            count: delta,
            source: "youtube-like-count",
            simulated: false,
            message: `Public like count increased by ${delta} (high-water ${hwLike.value} → ${currentLikes}). YouTube does not identify individual likers.`,
            createdAt: Date.now(),
          });
          db.setHighWater("like", currentLikes);
        }
      }
      streamState.likeCount = currentLikes;
      changed = true;
    }
    if (currentSubs !== prevSubs) {
      db.setSubscriberCount(currentSubs);
      const hwSub = db.getHighWater("sub");
      if (hwSub.value === null) {
        db.setHighWater("sub", currentSubs);
      } else if (currentSubs !== null && currentSubs > (hwSub.value ?? -1)) {
        const delta = currentSubs - (hwSub.value ?? currentSubs);
        if (delta > 0) {
          opts.enqueue({
            id: `yt:subscribers:${channel?.id ?? "channel"}:${generation}`,
            type: "subscriber",
            actorName: null,
            actorImage: null,
            count: delta,
            source: "youtube-subscriber-count",
            simulated: false,
            message: `Subscriber count increased by ${delta} (high-water ${hwSub.value} → ${currentSubs}). YouTube does not expose the subscriber's identity.`,
            createdAt: Date.now(),
          });
          db.setHighWater("sub", currentSubs);
        }
      }
      streamState.subscriberCount = currentSubs;
      changed = true;
    }
    if (changed) {
      streamState.generation = generation;
      db.saveStreamState(streamState);
    }
  }

  async function selectStreamInternal(broadcastId: string, resuming: boolean): Promise<StreamInfo> {
    if (!channel) throw new Error("Connect a YouTube account first");
    const token = (await _getTokens())?.access_token;
    if (!token) throw new Error("No access token");
    state = "connecting";
    lastError = null;

    const bcUrl = `https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet,status,contentDetails&id=${encodeURIComponent(broadcastId)}`;
    const bcRes = await fetchWithAuth(bcUrl, token);
    if (!bcRes.ok) throw new Error(`liveBroadcasts.list failed: ${await bcRes.text()}`);
    const bcData = (await bcRes.json()) as { items?: YouTubeBroadcast[] };
    const broadcast = bcData.items?.[0];
    if (!broadcast?.id || !broadcast.snippet?.liveChatId) {
      state = "error";
      throw new Error("This broadcast has no accessible live chat. Choose an active or upcoming livestream.");
    }
    const mapped = mapBroadcast(broadcast);
    stream = mapped;
    db.saveSelectedStream(mapped);

    const videoUrl = `https://www.googleapis.com/youtube/v3/videos?part=statistics,liveStreamingDetails,snippet&id=${encodeURIComponent(mapped.videoId)}`;
    const channelUrl = `https://www.googleapis.com/youtube/v3/channels?part=statistics&mine=true`;
    const [videoRes, channelRes] = await Promise.all([fetchWithAuth(videoUrl, token), fetchWithAuth(channelUrl, token)]);
    if (!videoRes.ok) throw new Error(`videos.list failed: ${await videoRes.text()}`);
    if (!channelRes.ok) throw new Error(`channels.list failed: ${await channelRes.text()}`);
    const videoData = (await videoRes.json()) as { items?: Array<{ statistics?: { likeCount?: string }; liveStreamingDetails?: { concurrentViewers?: string } }> };
    const channelData = (await channelRes.json()) as { items?: Array<{ statistics?: { hiddenSubscriberCount?: boolean; subscriberCount?: string } }> };
    const video = videoData.items?.[0];
    const ch = channelData.items?.[0];
    likeCountAvailable = video?.statistics?.likeCount !== undefined;
    const currentLikes = likeCountAvailable ? Number(video?.statistics?.likeCount) : null;
    subscriberCountAvailable = !ch?.statistics?.hiddenSubscriberCount;
    const currentSubs = subscriberCountAvailable && ch?.statistics?.subscriberCount !== undefined ? Number(ch.statistics.subscriberCount) : null;
    stream.concurrentViewers = video?.liveStreamingDetails?.concurrentViewers ? Number(video.liveStreamingDetails.concurrentViewers) : null;
    db.setLikeCount(currentLikes);
    db.setSubscriberCount(currentSubs);

    const previous = db.getStreamState(mapped.broadcastId);
    const hadHighWaterSub = db.getHighWater("sub").value !== null;
    const hadHighWaterLike = db.getHighWater("like").value !== null;
    streamState = previous ?? {
      broadcastId: mapped.broadcastId,
      videoId: mapped.videoId,
      liveChatId: mapped.liveChatId,
      likeCount: currentLikes,
      subscriberCount: currentSubs,
      pageToken: null,
      generation: 0,
    };
    if (!resuming || !previous) {
      streamState.likeCount = currentLikes;
      streamState.subscriberCount = currentSubs;
      streamState.pageToken = null;
      if (!hadHighWaterSub && currentSubs !== null) {
        db.setHighWater("sub", currentSubs);
        opts.addActivity("info", `Baseline subscriber high-water set to ${currentSubs} (no replay of existing subs)`);
      }
      if (!hadHighWaterLike && currentLikes !== null) {
        db.setHighWater("like", currentLikes);
        opts.addActivity("info", `Baseline like high-water set to ${currentLikes} (no replay)`);
      }
      await (opts.scheduleAlarm as (d:number,k:string)=>Promise<void>)(60_000, "highWaterDecay");
    }
    pageToken = streamState.pageToken;
    chatInitialized = Boolean(pageToken);
    db.saveStreamState(streamState);

    chatFailures = 0;
    statsFailures = 0;
    chatAvailable = true;
    state = "connected";
    reconnectAttempt = 0;

    opts.addActivity("info", `${resuming ? "Resumed" : "Selected"} livestream: ${mapped.title} (baseline likes=${currentLikes ?? "unavailable"}, subscribers=${currentSubs ?? "unavailable"})`);

    await opts.scheduleAlarm(500, "chat");
    await opts.scheduleAlarm(2000, "stats");
    return mapped;
  }

  return {
    oauthConfigured,
    setTokenAccessors(getTokens: () => Promise<TokenBundle | null>, saveTokens: (b: TokenBundle) => Promise<void>) {
      _getTokens = getTokens;
      _saveTokens = saveTokens;
    },

    restoreFromDb,

    createAuthUrl(): string {
      if (!oauthConfigured) throw new Error("Google OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.");
      const state = randomState();
      db.saveOAuthState(state, Date.now() + 10 * 60_000);
      const redirect = env.GOOGLE_REDIRECT_URI ?? `${env.APP_BASE_URL ?? ""}/api/auth/google/callback`;
      const params = new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID ?? "",
        redirect_uri: redirect,
        response_type: "code",
        access_type: "offline",
        prompt: "consent",
        scope: SCOPES.join(" "),
        state,
        include_granted_scopes: "true",
      });
      return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
    },

    async handleCallback(code: string, stateParam: string): Promise<void> {
      const expiry = db.loadOAuthState(stateParam);
      // consume single-use state regardless of outcome — prevents replay
      if (expiry !== null) db.deleteOAuthState(stateParam);
      if (!expiry || expiry < Date.now()) throw new Error("Invalid or expired OAuth state");
      const redirect = env.GOOGLE_REDIRECT_URI ?? `${env.APP_BASE_URL ?? ""}/api/auth/google/callback`;
      const res = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: env.GOOGLE_CLIENT_ID ?? "",
          client_secret: env.GOOGLE_CLIENT_SECRET ?? "",
          redirect_uri: redirect,
          grant_type: "authorization_code",
        }),
      });
      if (!res.ok) {
        const err = await res.text();
        throw new Error(`OAuth token exchange failed: ${err.slice(0, 300)}`);
      }
      const tokens = (await res.json()) as TokenBundle;
      await _saveTokens(tokens);
      await doRefreshChannel(tokens.access_token);
      // Re-save after channel is known so restoreFromDb sees it
      try {
        await _saveTokens(tokens);
      } catch {}
      state = "connected";
      lastError = null;
      opts.addActivity("info", `YouTube connected: ${channel?.title ?? "channel"}`);
    },

    refreshChannel: doRefreshChannel,

    async disconnect(): Promise<void> {
      await opts.cancelAlarms();
      const tokens = await _getTokens();
      const revokeToken = tokens?.refresh_token ?? tokens?.access_token;
      if (revokeToken) {
        try {
          await fetch(`https://oauth2.googleapis.com/revoke?token=${revokeToken}`, { method: "POST" });
        } catch {}
      }
      channel = null;
      stream = null;
      state = "disconnected";
      lastPollAt = null;
      lastError = null;
      chatAvailable = false;
      likeCountAvailable = false;
      subscriberCountAvailable = false;
      chatFailures = 0;
      statsFailures = 0;
      pageToken = null;
      chatInitialized = false;
      streamState = null;
      db.clearOAuth();
      db.saveSelectedStream(null);
      opts.addActivity("info", "YouTube account disconnected and stored tokens removed");
    },

    async listStreams(): Promise<BroadcastListItem[]> {
      if (!channel) throw new Error("Connect a YouTube account first");
      const token = (await _getTokens())?.access_token;
      if (!token) throw new Error("No access token");
      const url = `https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet,status,contentDetails&mine=true&maxResults=50`;
      const res = await fetchWithAuth(url, token);
      if (!res.ok) {
        const text = await res.text();
        if (res.status === 403 && /not enabled|insufficient.*permission|accessNotConfigured/i.test(text)) {
          opts.addActivity("warn", `YouTube live streaming not enabled for this account — live discovery unavailable, but subscriber/like triggers still work. Details: ${text.slice(0, 200)}`);
          return [];
        }
        throw new Error(`liveBroadcasts.list failed: ${text}`);
      }
      const data = (await res.json()) as { items?: Array<YouTubeBroadcast> };
      return (data.items ?? []).map(mapBroadcast);
    },

    async verify(): Promise<ConnectionStatus> {
      if (!channel) throw new Error("Connect a YouTube account first");
      try {
        await doRefreshChannel();
        state = "connected";
        lastError = null;
        lastPollAt = Date.now();
        opts.addActivity("info", `YouTube verified: ${channel?.title ?? "channel"} — connection healthy`);
      } catch (e) {
        const msg = errorMessage(e);
        lastError = `Verify: ${msg}`;
        opts.addActivity("warn", `Verify check: ${msg} — account remains connected; only explicit Disconnect clears tokens`);
      }
      return this.getStatus();
    },

    async selectStream(broadcastId: string, resuming = false): Promise<StreamInfo> {
      try {
        return await selectStreamInternal(broadcastId, resuming);
      } catch (e) {
        await opts.cancelAlarms();
        state = "error";
        lastError = errorMessage(e);
        opts.addActivity("error", `Could not connect livestream: ${lastError}`);
        throw e;
      }
    },

    async reconnect(): Promise<void> {
      if (!stream) {
        const selected = db.loadSelectedStream();
        if (!selected) throw new Error("No livestream is selected");
        await this.selectStream(selected.broadcastId, true);
        return;
      }
      reconnectAttempt += 1;
      await this.selectStream(stream.broadcastId, true);
    },

    async handleChatAlarm(): Promise<number> {
      if (!stream || !streamState) return 0;
      try {
        const delay = await pollChat();
        chatFailures = 0;
        reconnectAttempt = 0;
        state = "connected";
        lastError = null;
        lastPollAt = Date.now();
        return delay;
      } catch (e) {
        chatFailures += 1;
        const delay = backoff(chatFailures);
        handlePollError("live chat", e, delay);
        return delay;
      }
    },

    async handleStatsAlarm(): Promise<number> {
      if (!stream || !streamState) return 0;
      try {
        await pollCounters();
        statsFailures = 0;
        lastPollAt = Date.now();
        return 30_000;
      } catch (e) {
        statsFailures += 1;
        const delay = backoff(statsFailures);
        handlePollError("livestream statistics", e, delay);
        return delay;
      }
    },

    async handleHighWaterDecay(): Promise<number> {
      if (!streamState) return 0;
      const curLikes = db.getStats().likeCount;
      const curSubs = db.getStats().subscriberCount;
      db.decayHighWaterIfNeeded("like", curLikes);
      db.decayHighWaterIfNeeded("sub", curSubs);
      return streamState ? 60_000 : 0;
    },

    getStatus(): ConnectionStatus {
      const hwSub = db.getHighWater("sub");
      const hwLike = db.getHighWater("like");
      const now = Date.now();
      const decayInSub = hwSub.updatedAt ? Math.max(0, 60_000 - (now - hwSub.updatedAt)) : null;
      const decayInLike = hwLike.updatedAt ? Math.max(0, 60_000 - (now - hwLike.updatedAt)) : null;
      return {
        oauthConfigured,
        connected: Boolean(channel),
        channel,
        stream,
        state,
        lastPollAt,
        lastError,
        reconnectAttempt,
        chatAvailable,
        likeCountAvailable,
        subscriberCountAvailable,
        subscriberIdentityAvailable: false,
        note: NOTE,
        highWaterSub: hwSub.value,
        highWaterSubDecayIn: decayInSub,
        highWaterLike: hwLike.value,
        highWaterLikeDecayIn: decayInLike,
      };
    },

    get currentCounters() {
      return { likeCount: streamState?.likeCount ?? null, subscriberCount: streamState?.subscriberCount ?? null };
    },

    get streamStateRef() {
      return streamState;
    },

    setPageToken(t: string | null) {
      pageToken = t;
      if (streamState) {
        streamState.pageToken = t;
        db.saveStreamState(streamState);
      }
      chatInitialized = true;
    },
  };
}

type TokenBundle = {
  access_token: string;
  refresh_token?: string;
  expiry_date?: number;
  token_type?: string;
  scope?: string;
};

type YouTubeBroadcast = {
  id?: string;
  snippet?: { liveChatId?: string; title?: string; thumbnails?: { medium?: { url?: string }; default?: { url?: string } }; scheduledStartTime?: string; actualStartTime?: string };
  status?: { lifeCycleStatus?: string; privacyStatus?: string };
  contentDetails?: unknown;
};
