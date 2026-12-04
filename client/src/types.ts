// Shared with the client via `client/src/types.ts` — keep in sync.
export type GameEventType = "subscriber" | "like" | "member" | "system" | "gift" | "follow" | "chat";
export type EventSource =
  | "youtube-chat"
  | "youtube-like-count"
  | "youtube-subscriber-count"
  | "tiktok-gift"
  | "tiktok-gift-test"
  | "tiktok-follow"
  | "tiktok-like"
  | "tiktok-chat"
  | "test"
  | "system";

export type PlatformMode = "youtube" | "tiktok";

export interface GiftMappingEntry {
  minCoins: number;
  maxCoins: number | null;
  shots: number;
  effect: "single" | "shotgun" | "storm" | "slowmo_storm";
  label: string;
}

export const DEFAULT_GIFT_MAPPING: GiftMappingEntry[] = [
  { minCoins: 1, maxCoins: 1, shots: 1, effect: "single", label: "Rose — single shot" },
  { minCoins: 2, maxCoins: 4, shots: 3, effect: "single", label: "Small gift — 3 shots" },
  { minCoins: 5, maxCoins: 20, shots: 5, effect: "shotgun", label: "5+ coins — shotgun" },
  { minCoins: 21, maxCoins: 99, shots: 12, effect: "storm", label: "Big gift — storm" },
  { minCoins: 100, maxCoins: null, shots: 30, effect: "slowmo_storm", label: "Whale — screen clear + slow-mo" },
];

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
  coinValue?: number | null;
  giftName?: string | null;
  giftImageUrl?: string | null;
  comboCount?: number | null;
  extra?: Record<string, unknown> | null;
}

export interface AppSettings {
  platform: PlatformMode;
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
  tiktokUsername: string | null;
  giftMapping: GiftMappingEntry[];
  bossEvery: number;
  comboWindowMs: number;
  levelThreshold: number;
}

export interface Stats {
  crowsEliminated: number;
  subscriberCount: number | null;
  likeCount: number | null;
  eventsProcessed: number;
  lastSubscriberName: string | null;
  giftsTotal: number;
  giftsTotalCoins: number;
  combo: number;
  comboExpiresAt: number | null;
  bossProgress: number;
  level: number;
  giftsThisLevel: number;
  topGifter: { name: string; avatar: string | null; coins: number } | null;
  highWaterSub: number | null;
  highWaterLike: number | null;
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
  state: "disconnected" | "connecting" | "connected" | "reconnecting" | "error" | "offline";
  lastPollAt: number | null;
  lastError: string | null;
  reconnectAttempt: number;
  chatAvailable: boolean;
  likeCountAvailable: boolean;
  subscriberCountAvailable: boolean;
  subscriberIdentityAvailable: false;
  note: string;
  highWaterSub?: number | null;
  highWaterSubDecayIn?: number | null;
  highWaterLike?: number | null;
  highWaterLikeDecayIn?: number | null;
}

export interface TikTokConnectionStatus {
  enabled: boolean;
  connected: boolean;
  username: string | null;
  roomId: string | null;
  state: "disconnected" | "connecting" | "connected" | "reconnecting" | "error" | "offline";
  viewerCount: number | null;
  lastEventAt: number | null;
  lastError: string | null;
  reconnectAttempt: number;
  isLive: boolean | null;
  note: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  platform: "youtube",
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
  tiktokUsername: null,
  giftMapping: DEFAULT_GIFT_MAPPING,
  bossEvery: 25,
  comboWindowMs: 6000,
  levelThreshold: 50,
};

export const NOTE =
  "YouTube does not expose new-subscriber identities through the Live Chat API. Subscriber effects use visible channel subscriber-count increases when available; usernames are never invented. Channel memberships (newSponsorEvent) are a separate event.";

export const TIKTOK_NOTE =
  "TikTok LIVE uses an unofficial WebCast API behind a replaceable adapter (tiktok-live-connector). No login required for public rooms. Gift events scale shots by coin value — configurable below. Handles offline/rate-limit/reconnect gracefully.";

export interface ActivityEntry {
  id: number;
  level: string;
  message: string;
  createdAt: number;
}

export interface EventRecord extends GameEvent {
  status: "pending" | "active" | "done" | "failed";
}

export interface AppState {
  settings: AppSettings;
  stats: Stats;
  connection: ConnectionStatus;
  tiktok: TikTokConnectionStatus;
  queueDepth: number;
  recentEvents: EventRecord[];
  activity: ActivityEntry[];
  security: { adminRequired: boolean };
  testEventsAllowed: boolean;
  serverTime: number;
}

export interface BroadcastListItem extends StreamInfo {
  hasChat: boolean;
  privacyStatus: string;
}
