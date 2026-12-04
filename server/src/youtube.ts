import { google, type Auth, type youtube_v3 } from "googleapis";
import crypto from "node:crypto";
import { config, oauthConfigured } from "./config.js";
import { open, seal } from "./crypto.js";
import {
  addActivity,
  clearOAuth,
  getStreamState,
  loadOAuth,
  loadSelectedStream,
  saveOAuth,
  saveSelectedStream,
  saveStreamState,
  setLikeCount,
  setSubscriberCount,
  type ConnectionChannel,
  type StoredStreamState
} from "./db.js";
import { eventService } from "./events.js";
import { logger } from "./logger.js";
import type { ConnectionStatus, GameEvent, StreamInfo } from "./types.js";

const SCOPES = ["https://www.googleapis.com/auth/youtube.readonly"];

const NOTE =
  "YouTube does not expose new-subscriber identities through the Live Chat API. Subscriber effects use visible channel subscriber-count increases when available; usernames are never invented. Channel memberships (newSponsorEvent) are a separate event.";

interface BroadcastListItem extends StreamInfo {
  hasChat: boolean;
  privacyStatus: string;
}

class YouTubeService {
  private oauth: Auth.OAuth2Client | null = null;
  private channel: ConnectionChannel | null = null;
  private stream: StreamInfo | null = null;
  private state: ConnectionStatus["state"] = "disconnected";
  private lastPollAt: number | null = null;
  private lastError: string | null = null;
  private reconnectAttempt = 0;
  private chatAvailable = false;
  private likeCountAvailable = false;
  private subscriberCountAvailable = false;
  private chatTimer: NodeJS.Timeout | null = null;
  private statsTimer: NodeJS.Timeout | null = null;
  private running = false;
  private runId = 0;
  private chatFailures = 0;
  private statsFailures = 0;
  private pageToken: string | null = null;
  private chatInitialized = false;
  private streamState: StoredStreamState | null = null;
  private oauthStates = new Map<string, number>();
  private lastChannelPoll = 0;

  constructor() {
    if (!oauthConfigured) return;
    this.oauth = new google.auth.OAuth2(
      config.googleClientId,
      config.googleClientSecret,
      config.googleRedirectUri
    );
    this.oauth.on("tokens", (tokens) => {
      const current = this.oauth?.credentials ?? {};
      const merged = { ...current, ...tokens };
      this.persistTokens(merged);
    });
  }

  async initialize(): Promise<void> {
    if (!this.oauth) return;
    const stored = loadOAuth();
    if (!stored) return;
    try {
      const tokens = JSON.parse(open(stored.tokens));
      this.oauth.setCredentials(tokens);
      this.channel = stored.channel;
      this.state = "connecting";
      await this.refreshChannel();
      const selected = loadSelectedStream();
      if (selected) {
        await this.selectStream(selected.broadcastId, true);
      }
      addActivity("info", "YouTube authorization restored from secure server storage");
    } catch (error) {
      this.state = "error";
      this.lastError = errorMessage(error);
      logger.error({ err: this.lastError }, "Could not restore YouTube authorization");
      addActivity("error", `Could not restore YouTube authorization: ${this.lastError}`);
    }
  }

  private persistTokens(tokens: Auth.Credentials): void {
    try {
      saveOAuth(seal(JSON.stringify(tokens)), this.channel);
    } catch (error) {
      logger.error({ err: errorMessage(error) }, "Failed to persist OAuth tokens");
    }
  }

  createAuthUrl(): string {
    if (!this.oauth) throw new Error("Google OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.");
    const state = crypto.randomBytes(24).toString("base64url");
    this.oauthStates.set(state, Date.now() + 10 * 60_000);
    for (const [key, expiry] of this.oauthStates) {
      if (expiry < Date.now()) this.oauthStates.delete(key);
    }
    return this.oauth.generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      scope: SCOPES,
      state,
      include_granted_scopes: true
    });
  }

  async handleCallback(code: string, state: string): Promise<void> {
    if (!this.oauth) throw new Error("OAuth is not configured");
    const expiry = this.oauthStates.get(state);
    this.oauthStates.delete(state);
    if (!expiry || expiry < Date.now()) throw new Error("Invalid or expired OAuth state");
    const { tokens } = await this.oauth.getToken(code);
    const previous = this.oauth.credentials;
    this.oauth.setCredentials({ ...previous, ...tokens });
    await this.refreshChannel();
    this.persistTokens(this.oauth.credentials);
    this.state = "connected";
    this.lastError = null;
    addActivity("info", `YouTube connected: ${this.channel?.title ?? "channel"}`);
  }

  private async refreshChannel(): Promise<void> {
    if (!this.oauth) return;
    const youtube = google.youtube({ version: "v3", auth: this.oauth });
    const response = await youtube.channels.list({
      part: ["snippet", "statistics"],
      mine: true
    });
    const channel = response.data.items?.[0];
    if (!channel?.id) throw new Error("No YouTube channel was found for this Google account");
    this.channel = {
      id: channel.id,
      title: channel.snippet?.title ?? "YouTube channel",
      thumbnailUrl: channel.snippet?.thumbnails?.default?.url ?? null
    };
    this.subscriberCountAvailable = !channel.statistics?.hiddenSubscriberCount;
    if (channel.statistics?.subscriberCount !== undefined && this.subscriberCountAvailable) {
      setSubscriberCount(Number(channel.statistics.subscriberCount));
    }
  }

  async disconnect(): Promise<void> {
    this.stop();
    if (this.oauth) {
      const token =
        this.oauth.credentials.refresh_token ?? this.oauth.credentials.access_token;
      this.oauth.setCredentials({});
      if (token) {
        try {
          await this.oauth.revokeToken(token);
        } catch {
          // Local credentials are still cleared if Google revocation is unavailable.
        }
      }
    }
    this.channel = null;
    this.stream = null;
    this.state = "disconnected";
    this.lastPollAt = null;
    this.lastError = null;
    this.chatAvailable = false;
    this.likeCountAvailable = false;
    this.subscriberCountAvailable = false;
    clearOAuth();
    saveSelectedStream(null);
    addActivity("info", "YouTube account disconnected and stored tokens removed");
  }

  async listStreams(): Promise<BroadcastListItem[]> {
    if (!this.oauth || !this.channel) throw new Error("Connect a YouTube account first");
    const youtube = google.youtube({ version: "v3", auth: this.oauth });
    const response = await youtube.liveBroadcasts.list({
      part: ["id", "snippet", "status", "contentDetails"],
      mine: true,
      maxResults: 50
    });
    return (response.data.items ?? []).map((item) => this.mapBroadcast(item));
  }

  private mapBroadcast(item: youtube_v3.Schema$LiveBroadcast): BroadcastListItem {
    return {
      broadcastId: item.id ?? "",
      videoId: item.id ?? "",
      liveChatId: item.snippet?.liveChatId ?? "",
      title: item.snippet?.title ?? "Untitled broadcast",
      status: item.status?.lifeCycleStatus ?? item.status?.privacyStatus ?? "unknown",
      thumbnailUrl:
        item.snippet?.thumbnails?.medium?.url ?? item.snippet?.thumbnails?.default?.url ?? null,
      scheduledStartTime: item.snippet?.scheduledStartTime ?? null,
      actualStartTime: item.snippet?.actualStartTime ?? null,
      concurrentViewers: null,
      hasChat: Boolean(item.snippet?.liveChatId),
      privacyStatus: item.status?.privacyStatus ?? "unknown"
    };
  }

  async selectStream(broadcastId: string, resuming = false): Promise<StreamInfo> {
    try {
      return await this.selectStreamInternal(broadcastId, resuming);
    } catch (error) {
      this.stop();
      this.state = "error";
      this.lastError = errorMessage(error);
      addActivity("error", `Could not connect livestream: ${this.lastError}`);
      throw error;
    }
  }

  private async selectStreamInternal(broadcastId: string, resuming: boolean): Promise<StreamInfo> {
    if (!this.oauth || !this.channel) throw new Error("Connect a YouTube account first");
    this.stop();
    const runId = this.runId;
    this.state = "connecting";
    this.lastError = null;
    const youtube = google.youtube({ version: "v3", auth: this.oauth });
    const response = await youtube.liveBroadcasts.list({
      part: ["id", "snippet", "status", "contentDetails"],
      id: [broadcastId]
    });
    const broadcast = response.data.items?.[0];
    if (!broadcast?.id || !broadcast.snippet?.liveChatId) {
      this.state = "error";
      throw new Error("This broadcast has no accessible live chat. Choose an active or upcoming livestream.");
    }
    const stream = this.mapBroadcast(broadcast);
    this.stream = stream;
    saveSelectedStream(stream);

    const [videoResponse, channelResponse] = await Promise.all([
      youtube.videos.list({
        part: ["statistics", "liveStreamingDetails", "snippet"],
        id: [stream.videoId]
      }),
      youtube.channels.list({ part: ["statistics"], mine: true })
    ]);
    const video = videoResponse.data.items?.[0];
    const channel = channelResponse.data.items?.[0];
    this.likeCountAvailable = video?.statistics?.likeCount !== undefined;
    const currentLikes = this.likeCountAvailable ? Number(video?.statistics?.likeCount) : null;
    this.subscriberCountAvailable = !channel?.statistics?.hiddenSubscriberCount;
    const currentSubscribers =
      this.subscriberCountAvailable && channel?.statistics?.subscriberCount !== undefined
        ? Number(channel.statistics.subscriberCount)
        : null;
    stream.concurrentViewers = video?.liveStreamingDetails?.concurrentViewers
      ? Number(video.liveStreamingDetails.concurrentViewers)
      : null;
    this.stream = stream;
    setLikeCount(currentLikes);
    setSubscriberCount(currentSubscribers);

    const previous = getStreamState(stream.broadcastId);
    this.streamState = previous ?? {
      broadcastId: stream.broadcastId,
      videoId: stream.videoId,
      liveChatId: stream.liveChatId,
      likeCount: currentLikes,
      subscriberCount: currentSubscribers,
      pageToken: null
    };
    // A newly selected stream always starts at the current counters. Historic likes/subscribers
    // are not replayed. A resumed stream uses the persisted baselines.
    if (!resuming || !previous) {
      this.streamState.likeCount = currentLikes;
      this.streamState.subscriberCount = currentSubscribers;
      this.streamState.pageToken = null;
    }
    this.pageToken = this.streamState.pageToken;
    this.chatInitialized = Boolean(this.pageToken);
    saveStreamState(this.streamState);
    this.running = true;
    this.state = "connected";
    this.reconnectAttempt = 0;
    this.chatFailures = 0;
    this.statsFailures = 0;
    this.chatAvailable = true;
    addActivity(
      "info",
      `${resuming ? "Resumed" : "Selected"} livestream: ${stream.title} (baseline likes=${currentLikes ?? "unavailable"}, subscribers=${currentSubscribers ?? "unavailable"})`
    );
    this.scheduleChat(500, runId);
    this.scheduleStats(2_000, runId);
    return stream;
  }

  async reconnect(): Promise<void> {
    if (!this.stream) {
      const selected = loadSelectedStream();
      if (!selected) throw new Error("No livestream is selected");
      await this.selectStream(selected.broadcastId, true);
      return;
    }
    this.reconnectAttempt += 1;
    await this.selectStream(this.stream.broadcastId, true);
  }

  private stop(): void {
    this.running = false;
    this.runId += 1;
    if (this.chatTimer) clearTimeout(this.chatTimer);
    if (this.statsTimer) clearTimeout(this.statsTimer);
    this.chatTimer = null;
    this.statsTimer = null;
  }

  private scheduleChat(delay: number, runId: number): void {
    if (!this.running || runId !== this.runId) return;
    if (this.chatTimer) clearTimeout(this.chatTimer);
    this.chatTimer = setTimeout(() => void this.chatLoop(runId), delay);
  }

  private scheduleStats(delay: number, runId: number): void {
    if (!this.running || runId !== this.runId) return;
    if (this.statsTimer) clearTimeout(this.statsTimer);
    this.statsTimer = setTimeout(() => void this.statsLoop(runId), delay);
  }

  private async chatLoop(runId: number): Promise<void> {
    if (!this.running || !this.stream || runId !== this.runId) return;
    try {
      const delay = await this.pollChat(runId);
      if (runId !== this.runId) return;
      if (this.chatFailures > 0) {
        addActivity("info", "YouTube live chat connection recovered");
      }
      this.chatFailures = 0;
      this.reconnectAttempt = 0;
      this.state = "connected";
      this.lastError = null;
      this.lastPollAt = Date.now();
      this.scheduleChat(delay, runId);
    } catch (error) {
      if (runId !== this.runId) return;
      this.chatFailures += 1;
      const delay = backoff(this.chatFailures);
      this.handlePollError("live chat", error, delay);
      this.scheduleChat(delay, runId);
    }
  }

  private async statsLoop(runId: number): Promise<void> {
    if (!this.running || !this.stream || runId !== this.runId) return;
    try {
      await this.pollCounters(runId);
      if (runId !== this.runId) return;
      if (this.statsFailures > 0) addActivity("info", "YouTube livestream statistics recovered");
      this.statsFailures = 0;
      this.lastPollAt = Date.now();
      this.scheduleStats(30_000, runId);
    } catch (error) {
      if (runId !== this.runId) return;
      this.statsFailures += 1;
      const delay = backoff(this.statsFailures);
      this.handlePollError("livestream statistics", error, delay);
      this.scheduleStats(delay, runId);
    }
  }

  private handlePollError(area: string, error: unknown, delay: number): void {
    const message = errorMessage(error);
    this.lastError = `${area}: ${message}`;
    this.state = "reconnecting";
    this.reconnectAttempt += 1;
    logger.warn({ area, err: message, delay }, "YouTube polling failed");
    addActivity("warn", `YouTube ${area} error; retrying in ${Math.round(delay / 1000)}s: ${message}`);
    if (/invalid_grant|invalid credentials|unauthorized/i.test(message)) {
      this.state = "error";
      this.stop();
      addActivity("error", "YouTube authorization expired. Reconnect the account in the dashboard.");
    }
  }

  private async pollChat(runId: number): Promise<number> {
    if (!this.oauth || !this.stream) return 10_000;
    const youtube = google.youtube({ version: "v3", auth: this.oauth });
    const firstBaseline = !this.chatInitialized && !this.pageToken;
    let response;
    try {
      response = await youtube.liveChatMessages.list({
        liveChatId: this.stream.liveChatId,
        part: ["id", "snippet", "authorDetails"],
        pageToken: this.pageToken ?? undefined,
        maxResults: 200
      });
    } catch (error) {
      // Expired page tokens must not cause an old chat backlog to be replayed.
      if (this.pageToken && /pageToken|invalid argument|expired/i.test(errorMessage(error))) {
        this.pageToken = null;
        this.chatInitialized = false;
        if (this.streamState) {
          this.streamState.pageToken = null;
          saveStreamState(this.streamState);
        }
        return 1_000;
      }
      throw error;
    }
    const data = response.data;
    if (runId !== this.runId) return 10_000;
    const messages = data.items ?? [];
    if (!firstBaseline) {
      for (const message of messages) this.processChatMessage(message);
    } else {
      logger.info(
        { skippedBacklog: messages.length, stream: this.stream.broadcastId },
        "Established live chat baseline without replaying history"
      );
    }
    this.pageToken = data.nextPageToken ?? null;
    this.chatInitialized = true;
    if (this.streamState) {
      this.streamState.pageToken = this.pageToken;
      saveStreamState(this.streamState);
    }
    this.chatAvailable = true;
    const recommended = Number(data.pollingIntervalMillis ?? 5_000);
    return Math.max(3_000, Math.min(recommended, 30_000));
  }

  private processChatMessage(message: youtube_v3.Schema$LiveChatMessage): void {
    if (!message.id) return;
    const type = message.snippet?.type;
    if (type !== "newSponsorEvent") return;
    const event: GameEvent = {
      id: `yt:chat:${message.id}`,
      type: "member",
      actorName: message.authorDetails?.displayName ?? null,
      actorImage: message.authorDetails?.profileImageUrl ?? null,
      count: 1,
      source: "youtube-chat",
      simulated: false,
      message: "New channel member (YouTube membership, not a new subscriber)",
      createdAt: message.snippet?.publishedAt
        ? new Date(message.snippet.publishedAt).getTime()
        : Date.now()
    };
    eventService.enqueue(event);
  }

  private async pollCounters(runId: number): Promise<void> {
    if (!this.oauth || !this.stream || !this.streamState) return;
    const youtube = google.youtube({ version: "v3", auth: this.oauth });
    const shouldPollChannel = Date.now() - this.lastChannelPoll > 55_000;
    const [videoResponse, channelResponse] = await Promise.all([
      youtube.videos.list({
        part: ["statistics", "liveStreamingDetails"],
        id: [this.stream.videoId]
      }),
      shouldPollChannel
        ? youtube.channels.list({ part: ["statistics"], mine: true })
        : Promise.resolve(null)
    ]);
    if (runId !== this.runId) return;
    const video = videoResponse.data.items?.[0];
    if (!video) throw new Error("The selected video is no longer available");
    this.likeCountAvailable = video.statistics?.likeCount !== undefined;
    const currentLikes = this.likeCountAvailable ? Number(video.statistics?.likeCount) : null;
    if (video.liveStreamingDetails?.concurrentViewers !== undefined) {
      this.stream.concurrentViewers = Number(video.liveStreamingDetails.concurrentViewers);
    }
    let currentSubscribers = this.streamState.subscriberCount;
    if (channelResponse) {
      this.lastChannelPoll = Date.now();
      const channel = channelResponse.data.items?.[0];
      this.subscriberCountAvailable = !channel?.statistics?.hiddenSubscriberCount;
      currentSubscribers =
        this.subscriberCountAvailable && channel?.statistics?.subscriberCount !== undefined
          ? Number(channel.statistics.subscriberCount)
          : null;
    }

    const previousLikes = this.streamState.likeCount;
    const previousSubscribers = this.streamState.subscriberCount;
    const generation = (this.streamState.generation ?? 0) + 1;
    let changed = false;

    if (currentLikes !== previousLikes) {
      setLikeCount(currentLikes);
      if (currentLikes !== null && previousLikes !== null && currentLikes > previousLikes) {
        const count = currentLikes - previousLikes;
        this.enqueueCounterEvent({
          id: `yt:likes:${this.stream.videoId}:${generation}`,
          type: "like",
          actorName: null,
          actorImage: null,
          count,
          source: "youtube-like-count",
          simulated: false,
          message: `Public like count increased by ${count}. YouTube does not identify individual likers.`,
          createdAt: Date.now()
        });
      }
      this.streamState.likeCount = currentLikes;
      changed = true;
    }

    if (currentSubscribers !== previousSubscribers) {
      setSubscriberCount(currentSubscribers);
      if (
        currentSubscribers !== null &&
        previousSubscribers !== null &&
        currentSubscribers > previousSubscribers
      ) {
        const count = currentSubscribers - previousSubscribers;
        this.enqueueCounterEvent({
          id: `yt:subscribers:${this.channel?.id ?? "channel"}:${generation}`,
          type: "subscriber",
          actorName: null,
          actorImage: null,
          count,
          source: "youtube-subscriber-count",
          simulated: false,
          message:
            "Subscriber count increased. YouTube does not expose the subscriber's identity through this API.",
          createdAt: Date.now()
        });
      }
      this.streamState.subscriberCount = currentSubscribers;
      changed = true;
    }

    if (changed) {
      this.streamState.generation = generation;
      saveStreamState(this.streamState);
    }
  }

  private enqueueCounterEvent(event: GameEvent): void {
    eventService.enqueue(event);
  }

  async verify(): Promise<ConnectionStatus> {
    if (!this.oauth || !this.channel) throw new Error("YouTube is not connected");
    await this.refreshChannel();
    if (this.stream) {
      const youtube = google.youtube({ version: "v3", auth: this.oauth });
      const response = await youtube.liveBroadcasts.list({
        part: ["id", "snippet", "status"],
        id: [this.stream.broadcastId]
      });
      if (!response.data.items?.[0]) throw new Error("Selected broadcast is no longer accessible");
    }
    this.lastPollAt = Date.now();
    return this.getStatus();
  }

  get currentCounters(): { likeCount: number | null; subscriberCount: number | null } {
    return {
      likeCount: this.streamState?.likeCount ?? null,
      subscriberCount: this.streamState?.subscriberCount ?? null
    };
  }

  getStatus(): ConnectionStatus {
    return {
      oauthConfigured,
      connected: Boolean(this.oauth && this.channel),
      channel: this.channel,
      stream: this.stream,
      state: this.state,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      reconnectAttempt: this.reconnectAttempt,
      chatAvailable: this.chatAvailable,
      likeCountAvailable: this.likeCountAvailable,
      subscriberCountAvailable: this.subscriberCountAvailable,
      subscriberIdentityAvailable: false,
      note: NOTE
    };
  }
}

function backoff(attempt: number): number {
  return Math.min(300_000, 2 ** Math.min(attempt, 8) * 1000 + Math.floor(Math.random() * 750));
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const maybe = error as Error & { response?: { data?: { error?: { message?: string } } } };
    return maybe.response?.data?.error?.message ?? error.message;
  }
  return String(error);
}

export const youtube = new YouTubeService();
