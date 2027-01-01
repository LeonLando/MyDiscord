export interface UserProfile {
  id: string;
  name: string;
  color: string;
  createdAt: number;
}

export interface PeerEndpointInfo {
  peerId: string;
  name: string;
  color: string;
  relayUrl: string | null;
  directAddrs: string[];
  lastSeenAt: number;
}

export interface RoomConfig {
  roomId: string;
  roomName: string;
  secret: string;
  bootstrapPeers: PeerEndpointInfo[];
  customRelayUrl: string | null;
  color?: string | null;
  createdAt: number;
}

export interface IceServerSetting {
  urls: string;
  username?: string | null;
  credential?: string | null;
}

export interface AppSettings {
  micDeviceId: string;
  micDeviceLabel?: string;
  speakerDeviceId: string;
  noiseSuppression: boolean;
  noiseSuppressionMode?: "rnnoise" | "gtcrn" | "browser" | "off" | string;
  echoCancellation: boolean;
  autoGainControl: boolean;
  inputMode: "vad" | "ptt" | string;
  pttKey: string;
  globalPttEnabled?: boolean;
  globalMuteKey?: string;
  globalDeafenKey?: string;
  vadThreshold: number;
  micGain?: number;
  peerVolumes: Record<string, number>;

  screenResolution: "720p" | "1080p" | "source" | string;
  screenFps: number;
  screenShareAudio: boolean;
  showStreamStats: boolean;
  streamVolume?: number;

  networkMode: "auto" | "lan_only" | "relay_preferred" | string;
  enableLanDiscovery: boolean;
  customRelayUrl: string;
  backupRelayUrls?: string[];
  stunServers: string[];
  turnServer: IceServerSetting | null;
  autoReconnect: boolean;

  requireApproval: boolean;
  requireSignedSignals?: boolean;

  autoCheckUpdates: boolean;
  updatePriority: "p2p_first" | "github_only" | "p2p_only" | string;
  githubRepo: string;
  shareUpdatesP2p: boolean;

  notifyMessages: boolean;
  notifyPeerJoin: boolean;
  compactMode: boolean;
  soundEffects: boolean;
  closeToTray?: boolean;
  showOverlay?: boolean;

  cacheMaxMb?: number;
  cacheMaxDays?: number;
  autoCompressImages?: boolean;
  autoDownloadImageMaxMb?: number;
}

export interface StorageStats {
  filesBytes: number;
  filesCount: number;
  protectedBytes: number;
  protectedCount: number;
  updatesBytes: number;
  updatesCount: number;
}

export interface AttachmentInfo {
  id: string;
  messageId: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  sha256: string;
  sourcePeerId: string;
  localPath: string | null;
  isImage: boolean;
  downloadProgress?: number | null;
  keepForever?: boolean;
}

export interface ReactionInfo {
  messageId: string;
  emoji: string;
  authorId: string;
  authorName: string;
  updatedAt: number;
  removed: boolean;
}

export interface ChatMessage {
  id: string;
  roomId: string;
  authorId: string;
  authorName: string;
  authorColor: string;
  content: string;
  replyToId: string | null;
  createdAt: number;
  editedAt?: number | null;
  deleted?: boolean;
  pinned?: boolean;
  delivered?: boolean;
  attachments: AttachmentInfo[];
  reactions: ReactionInfo[];
}

export interface LocalUpdateArtifact {
  version: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  localPath: string;
  notes: string;
}

export interface UpdateOffer {
  version: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  notes: string;
}

export interface PeerStatus {
  peerId: string;
  name: string;
  color: string;
  connected: boolean;
  connectionKind: "lan" | "direct" | "relay" | "reconnecting" | "offline" | string;
  rttMs: number | null;
  isCoordinator: boolean;
  inVoice: boolean;
  muted: boolean;
  deafened: boolean;
  screenSharing: boolean;
  appVersion: string;
  hasUpdateVersion: string | null;
  joinedAt: number;
  lastSeenAt: number;
  relayUrl: string | null;
  directAddrs: string[];
  lastError?: string | null;
}

export interface NetworkDiagnostics {
  localPeerId: string;
  localRelayUrl: string | null;
  localAddrs: string[];
  hasIpv6: boolean;
  lanDiscoveryActive: boolean;
  relayConnected: boolean;
  coordinatorPeerId: string | null;
  connectedCount: number;
  totalKnownPeers: number;
  peers: PeerStatus[];
  recentLogs?: string[];
}

export interface UpdateCheckResult {
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion: string | null;
  source: "p2p" | "github" | string | null;
  sourcePeerId: string | null;
  sourcePeerName: string | null;
  downloadUrl: string | null;
  fileName: string | null;
  fileSize: number | null;
  sha256: string | null;
  releaseNotes: string | null;
  p2pCheckedPeers: number;
  fallbackReason: string | null;
}

export interface PendingPeerRequest {
  peerId: string;
  name: string;
  color: string;
  requestedAt: number;
}

export interface BlockedPeer {
  peerId: string;
  name: string;
  blockedAt: number;
}

export interface BootstrapState {
  appVersion: string;
  profile: UserProfile | null;
  room: RoomConfig | null;
  rooms?: RoomConfig[];
  settings: AppSettings;
  inviteCode: string | null;
  localPeerId: string;
  localUpdateArtifact: LocalUpdateArtifact | null;
  messages: ChatMessage[];
  peers: PeerStatus[];
  coordinatorPeerId: string | null;
  pendingRequests: PendingPeerRequest[];
  blockedPeers: BlockedPeer[];
}

export interface ToastNotice {
  id: string;
  text: string;
  kind: "info" | "success" | "warn" | "error";
}

export const AVATAR_COLORS = [
  "#5865F2",
  "#57F287",
  "#FEE75C",
  "#EB459E",
  "#ED4245",
  "#3BA55C",
  "#F47B67",
  "#9B59B6",
  "#1ABC9C",
  "#E67E22",
];

export const QUICK_EMOJIS = ["👍", "❤️", "😂", "🔥", "😮", "😢", "🎮", "👀"];

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

export function formatTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  if (sameDay) return `Сегодня в ${time}`;
  const date = d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
  return `${date} в ${time}`;
}

export function connectionLabel(kind: string): { label: string; color: string } {
  switch (kind) {
    case "lan":
      return { label: "LAN", color: "#23a55a" };
    case "direct":
      return { label: "P2P", color: "#23a55a" };
    case "relay":
      return { label: "Relay", color: "#f0b232" };
    case "waiting_approval":
      return { label: "Ждём одобрения", color: "#f0b232" };
    case "reconnecting":
      return { label: "Подключение...", color: "#f0b232" };
    default:
      return { label: "Офлайн", color: "#80848e" };
  }
}
