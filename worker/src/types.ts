// Shared with the client via `client/src/types.ts` — keep in sync.
export type GameEventType = "subscriber" | "like" | "member" | "system";
export type EventSource =
  | "youtube-chat"
  | "youtube-like-count"
  | "youtube-subscriber-count"
  | "test"
  | "system";

export interface GameEvent {
  id: string;
  type: GameEventType;
  actorName: string | null;
  actorImage: string | null;
  count: number;
  source: EventSource;
  simulated: boolean;
  message: string | null;
  createdAt: number;
}

export interface AppSettings {
  masterVolume: number;
  effectsVolume: number;
  rifleVolume: number;
  notificationVolume: number;
  ambienceVolume: number;
  animationSpeed: number;
  maxActiveCrows: number;
  subscriberEffects: boolean;
  likeEffects: boolean;
  membershipEffects: boolean;
  transparentBackground: boolean;
  showHud: boolean;
  logoPath: string | null;
  logoOriginalName: string | null;
  mode: "test" | "production";
}

export interface Stats {
  crowsEliminated: number;
  subscriberCount: number | null;
  likeCount: number | null;
  eventsProcessed: number;
  lastSubscriberName: string | null;
}

export interface StreamInfo {
  broadcastId: string;
  videoId: string;
  liveChatId: string;
  title: string;
  status: string;
  thumbnailUrl: string | null;
  scheduledStartTime: string | null;
  actualStartTime: string | null;
  concurrentViewers: number | null;
}

export interface ConnectionStatus {
  oauthConfigured: boolean;
  connected: boolean;
  channel: { id: string; title: string; thumbnailUrl: string | null } | null;
  stream: StreamInfo | null;
  state: "disconnected" | "connecting" | "connected" | "reconnecting" | "error";
  lastPollAt: number | null;
  lastError: string | null;
  reconnectAttempt: number;
  chatAvailable: boolean;
  likeCountAvailable: boolean;
  subscriberCountAvailable: boolean;
  subscriberIdentityAvailable: false;
  note: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  masterVolume: 0.8,
  effectsVolume: 0.8,
  rifleVolume: 0.75,
  notificationVolume: 0.8,
  ambienceVolume: 0.15,
  animationSpeed: 1,
  maxActiveCrows: 8,
  subscriberEffects: true,
  likeEffects: true,
  membershipEffects: true,
  transparentBackground: false,
  showHud: true,
  logoPath: null,
  logoOriginalName: null,
  mode: "test",
};

export const NOTE =
  "YouTube does not expose new-subscriber identities through the Live Chat API. Subscriber effects use visible channel subscriber-count increases when available; usernames are never invented. Channel memberships (newSponsorEvent) are a separate event.";
