use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserProfile {
    pub id: String,
    pub name: String,
    pub color: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerEndpointInfo {
    pub peer_id: String,
    pub name: String,
    pub color: String,
    pub relay_url: Option<String>,
    pub direct_addrs: Vec<String>,
    pub last_seen_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomConfig {
    pub room_id: String,
    pub room_name: String,
    pub secret: String,
    pub bootstrap_peers: Vec<PeerEndpointInfo>,
    pub custom_relay_url: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IceServerSetting {
    pub urls: String,
    pub username: Option<String>,
    pub credential: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettings {
    // Audio
    pub mic_device_id: String,
    pub speaker_device_id: String,
    pub noise_suppression: bool,
    pub noise_suppression_mode: String, // "rnnoise" | "browser" | "off"
    pub echo_cancellation: bool,
    pub auto_gain_control: bool,
    pub input_mode: String, // "vad" | "ptt"
    pub ptt_key: String,    // e.g. "Space", "KeyV", "ControlLeft"
    pub vad_threshold: f32, // 0.001..0.15
    pub mic_gain: f32,      // 0.5..4.0 (1.0 = 100%)
    pub peer_volumes: HashMap<String, f32>, // peer_id -> 0.0..2.0

    // Video / Screen share
    pub screen_resolution: String, // "720p" | "1080p" | "source"
    pub screen_fps: u32,           // 15 | 30 | 60
    pub screen_share_audio: bool,
    pub show_stream_stats: bool,

    // Network & Reliability
    pub network_mode: String, // "auto" | "lan_only" | "relay_preferred"
    pub enable_lan_discovery: bool,
    pub custom_relay_url: String, // optional custom ntfy signaling server URL (empty = https://ntfy.sh)
    pub stun_servers: Vec<String>,
    pub turn_server: Option<IceServerSetting>,
    pub auto_reconnect: bool,

    // Security & Access Control
    pub require_approval: bool,

    // Updates
    pub auto_check_updates: bool,
    pub update_priority: String, // "p2p_first" | "github_only" | "p2p_only"
    pub github_repo: String,     // "LeonLando/MyDiscord"
    pub share_updates_p2p: bool,

    // Behavior & UI
    pub notify_messages: bool,
    pub notify_peer_join: bool,
    pub compact_mode: bool,
    pub sound_effects: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            mic_device_id: String::new(),
            speaker_device_id: String::new(),
            noise_suppression: true,
            noise_suppression_mode: "rnnoise".to_string(),
            echo_cancellation: true,
            auto_gain_control: true,
            input_mode: "vad".to_string(),
            ptt_key: "KeyV".to_string(),
            vad_threshold: 0.06,
            mic_gain: 1.0,
            peer_volumes: HashMap::new(),

            screen_resolution: "1080p".to_string(),
            screen_fps: 30,
            screen_share_audio: true,
            show_stream_stats: false,

            network_mode: "auto".to_string(),
            enable_lan_discovery: true,
            custom_relay_url: String::new(),
            stun_servers: vec![
                "stun:stun.l.google.com:19302".to_string(),
                "stun:stun1.l.google.com:19302".to_string(),
                "stun:stun.cloudflare.com:3478".to_string(),
                "stun:stun.sipnet.ru:3478".to_string(),
            ],
            turn_server: None,
            auto_reconnect: true,

            require_approval: true,

            auto_check_updates: true,
            update_priority: "p2p_first".to_string(),
            github_repo: "LeonLando/MyDiscord".to_string(),
            share_updates_p2p: true,

            notify_messages: true,
            notify_peer_join: true,
            compact_mode: false,
            sound_effects: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentInfo {
    pub id: String,
    pub message_id: String,
    pub file_name: String,
    pub file_size: u64,
    pub mime_type: String,
    pub sha256: String,
    pub source_peer_id: String,
    pub local_path: Option<String>,
    pub is_image: bool,
    pub download_progress: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReactionInfo {
    pub message_id: String,
    pub emoji: String,
    pub author_id: String,
    pub author_name: String,
    pub updated_at: i64,
    pub removed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: String,
    pub room_id: String,
    pub author_id: String,
    pub author_name: String,
    pub author_color: String,
    pub content: String,
    pub reply_to_id: Option<String>,
    pub created_at: i64,
    pub attachments: Vec<AttachmentInfo>,
    pub reactions: Vec<ReactionInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUpdateArtifact {
    pub version: String,
    pub file_name: String,
    pub file_size: u64,
    pub sha256: String,
    pub local_path: String,
    pub notes: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerStatus {
    pub peer_id: String,
    pub name: String,
    pub color: String,
    pub connected: bool,
    pub connection_kind: String, // "lan" | "direct" | "relay" | "reconnecting" | "offline"
    pub rtt_ms: Option<u32>,
    pub is_coordinator: bool,
    pub in_voice: bool,
    pub muted: bool,
    pub deafened: bool,
    pub screen_sharing: bool,
    pub app_version: String,
    pub has_update_version: Option<String>,
    pub joined_at: i64,
    pub last_seen_at: i64,
    pub relay_url: Option<String>,
    pub direct_addrs: Vec<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkDiagnostics {
    pub local_peer_id: String,
    pub local_relay_url: Option<String>,
    pub local_addrs: Vec<String>,
    pub has_ipv6: bool,
    pub lan_discovery_active: bool,
    pub relay_connected: bool,
    pub coordinator_peer_id: Option<String>,
    pub connected_count: usize,
    pub total_known_peers: usize,
    pub peers: Vec<PeerStatus>,
    pub recent_logs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub update_available: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub source: Option<String>, // "p2p" | "github"
    pub source_peer_id: Option<String>,
    pub source_peer_name: Option<String>,
    pub download_url: Option<String>,
    pub file_name: Option<String>,
    pub file_size: Option<u64>,
    pub sha256: Option<String>,
    pub release_notes: Option<String>,
    pub p2p_checked_peers: usize,
    pub fallback_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPeerRequest {
    pub peer_id: String,
    pub name: String,
    pub color: String,
    pub requested_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockedPeer {
    pub peer_id: String,
    pub name: String,
    pub blocked_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapState {
    pub app_version: String,
    pub profile: Option<UserProfile>,
    pub room: Option<RoomConfig>,
    #[serde(default)]
    pub rooms: Vec<RoomConfig>,
    pub settings: AppSettings,
    pub invite_code: Option<String>,
    pub local_peer_id: String,
    pub local_update_artifact: Option<LocalUpdateArtifact>,
    pub messages: Vec<ChatMessage>,
    pub peers: Vec<PeerStatus>,
    pub coordinator_peer_id: Option<String>,
    pub pending_requests: Vec<PendingPeerRequest>,
    pub blocked_peers: Vec<BlockedPeer>,
}

// ==========================================
// Wire protocol messages over iroh QUIC
// ==========================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WireMessage {
    Hello {
        room_id: String,
        room_secret: String,
        peer_id: String,
        name: String,
        color: String,
        joined_at: i64,
        app_version: String,
        update_offer: Option<UpdateOffer>,
        in_voice: bool,
        muted: bool,
        deafened: bool,
        screen_sharing: bool,
        relay_url: Option<String>,
        direct_addrs: Vec<String>,
    },
    WaitingApproval {
        peer_id: String,
        name: String,
    },
    HelloAck {
        ok: bool,
        reason: Option<String>,
        peer_id: String,
        name: String,
        color: String,
        joined_at: i64,
        app_version: String,
        update_offer: Option<UpdateOffer>,
        in_voice: bool,
        muted: bool,
        deafened: bool,
        screen_sharing: bool,
        relay_url: Option<String>,
        direct_addrs: Vec<String>,
        known_peers: Vec<PeerEndpointInfo>,
    },
    Ping {
        nonce: u64,
        sent_at_ms: i64,
    },
    Pong {
        nonce: u64,
        sent_at_ms: i64,
    },
    PeerState {
        peer_id: String,
        name: String,
        color: String,
        in_voice: bool,
        muted: bool,
        deafened: bool,
        screen_sharing: bool,
        joined_at: i64,
    },
    PeerList {
        peers: Vec<PeerEndpointInfo>,
    },
    ChatMessage {
        message: ChatMessage,
    },
    Reaction {
        reaction: ReactionInfo,
    },
    SyncRequest {
        since_ts: i64,
        known_message_ids: Vec<String>,
    },
    SyncResponse {
        messages: Vec<ChatMessage>,
        reactions: Vec<ReactionInfo>,
    },
    RtcSignal {
        from_peer_id: String,
        to_peer_id: String,
        payload: serde_json::Value,
    },
    UpdateOfferBroadcast {
        offer: UpdateOffer,
    },
    Leave {
        peer_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOffer {
    pub version: String,
    pub file_name: String,
    pub file_size: u64,
    pub sha256: String,
    pub notes: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StreamRequest {
    GetFile {
        room_secret: String,
        attachment_id: String,
        sha256: String,
    },
    GetUpdate {
        room_secret: String,
        version: String,
        sha256: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamResponseHeader {
    pub ok: bool,
    pub error: Option<String>,
    pub file_name: Option<String>,
    pub file_size: u64,
    pub sha256: Option<String>,
}
