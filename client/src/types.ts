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
