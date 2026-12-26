use crate::models::{
    AppSettings, NetworkDiagnostics, PeerEndpointInfo, PeerStatus, PendingPeerRequest,
    RoomConfig, StreamRequest, StreamResponseHeader, UpdateOffer, UserProfile, WireMessage,
    APP_VERSION,
};
use crate::storage::Storage;
use crate::updater;
use anyhow::{anyhow, Context, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use iroh::endpoint::{presets, Connection};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayConfig, RelayMap, RelayMode, SecretKey, TransportAddr};
use iroh_mdns_address_lookup::MdnsAddressLookup;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::RwLock;

const INVITE_PREFIX: &str = "MYDC1:";

const DEFAULT_FALLBACK_RELAYS: &[&str] = &[
    "https://euc1-1.relay.n0.iroh.link./",
    "https://use1-1.relay.n0.iroh.link./",
    "https://usw1-1.relay.n0.iroh.link./",
];

fn ct_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn derive_room_alpns(room: Option<&RoomConfig>) -> (Vec<u8>, Vec<u8>) {
    let hash_hex = match room {
        Some(r) => {
            let mut hasher = Sha256::new();
            hasher.update(b"mydiscord-alpn-v2:");
            hasher.update(r.room_id.as_bytes());
            hasher.update(b":");
            hasher.update(r.secret.as_bytes());
            hex::encode(hasher.finalize())
        }
        None => {
            // Throwaway private ALPN while not inside any room — zero stranger handshakes
            let mut rnd = [0u8; 16];
            rand::fill(&mut rnd);
            hex::encode(rnd)
        }
    };
    let tag = &hash_hex[..24];
    (
        format!("mydc-c-{tag}").into_bytes(),
        format!("mydc-s-{tag}").into_bytes(),
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InvitePayload {
    room_id: String,
    room_name: String,
    secret: String,
    custom_relay_url: Option<String>,
    peers: Vec<PeerEndpointInfo>,
}

pub fn encode_invite(room: &RoomConfig, self_info: Option<PeerEndpointInfo>, extra_peers: &[PeerEndpointInfo]) -> Result<String> {
    let mut map: HashMap<String, PeerEndpointInfo> = HashMap::new();
    for p in &room.bootstrap_peers {
        map.insert(p.peer_id.clone(), p.clone());
    }
    for p in extra_peers {
        map.insert(p.peer_id.clone(), p.clone());
    }
    if let Some(me) = self_info {
        map.insert(me.peer_id.clone(), me);
    }
    let mut peers: Vec<PeerEndpointInfo> = map.into_values().collect();
    peers.sort_by(|a, b| b.last_seen_at.cmp(&a.last_seen_at));
    peers.truncate(6);

    let payload = InvitePayload {
        room_id: room.room_id.clone(),
        room_name: room.room_name.clone(),
        secret: room.secret.clone(),
        custom_relay_url: room.custom_relay_url.clone(),
        peers,
    };
    let json = serde_json::to_vec(&payload)?;
    Ok(format!("{INVITE_PREFIX}{}", URL_SAFE_NO_PAD.encode(json)))
}

pub fn decode_invite(code: &str) -> Result<RoomConfig> {
    let trimmed = code.trim();
    let b64 = trimmed
        .strip_prefix(INVITE_PREFIX)
        .ok_or_else(|| anyhow!("Неверный формат кода приглашения (ожидается MYDC1:...)"))?;
    let bytes = URL_SAFE_NO_PAD
        .decode(b64)
        .context("Не удалось расшифровать код приглашения")?;
    let payload: InvitePayload =
        serde_json::from_slice(&bytes).context("Код приглашения повреждён")?;
    if payload.room_id.is_empty() || payload.secret.is_empty() {
        return Err(anyhow!("В коде приглашения отсутствуют данные комнаты"));
    }
    Ok(RoomConfig {
        room_id: payload.room_id,
        room_name: payload.room_name,
        secret: payload.secret,
        bootstrap_peers: payload.peers,
        custom_relay_url: payload.custom_relay_url,
        created_at: chrono::Utc::now().timestamp_millis(),
    })
}

fn is_lan_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_private() || v4.is_loopback() || v4.is_link_local() || (v4.octets()[0] == 26)
            // 26.x.x.x covers Radmin VPN virtual LAN range
        }
        IpAddr::V6(v6) => v6.is_loopback() || v6.is_unique_local() || v6.is_unicast_link_local(),
    }
}

fn classify_connection(conn: &Connection) -> (String, Option<u32>) {
    let mut rtt_ms: Option<u32> = None;
    let mut has_lan = false;
    let mut has_direct = false;
    let mut has_relay = false;

    let paths = conn.paths();
    for p in paths.iter() {
        if !p.is_selected() && (has_direct || has_lan) {
            continue;
        }
        let rtt = p.rtt().as_millis() as u32;
        if rtt_ms.is_none() || rtt < rtt_ms.unwrap() {
            rtt_ms = Some(rtt);
        }
        match p.remote_addr() {
            TransportAddr::Ip(sock) => {
                if is_lan_ip(sock.ip()) {
                    has_lan = true;
                } else {
                    has_direct = true;
                }
            }
            TransportAddr::Relay(_) => {
                has_relay = true;
            }
            _ => {}
        }
    }

    let kind = if has_lan {
        "lan"
    } else if has_direct {
        "direct"
    } else if has_relay {
        "relay"
    } else {
        "direct"
    };
    (kind.to_string(), rtt_ms)
}

fn build_endpoint_addr_candidates(
    info: &PeerEndpointInfo,
    custom_relay: Option<&str>,
) -> Result<Vec<EndpointAddr>> {
    let id = EndpointId::from_str(&info.peer_id).context("Invalid peer EndpointId")?;
    let mut direct_addrs: BTreeSet<TransportAddr> = BTreeSet::new();
    for s in &info.direct_addrs {
        if let Ok(sock) = s.parse::<SocketAddr>() {
            direct_addrs.insert(TransportAddr::Ip(sock));
        }
    }

    // Build ordered relay list: peer's own relay first, then custom relay, then EU-first defaults
    let mut relay_urls: Vec<String> = Vec::new();
    let mut push_unique = |raw: &str| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        let norm = trimmed.trim_end_matches('/').trim_end_matches('.');
        if !relay_urls
            .iter()
            .any(|existing| existing.trim_end_matches('/').trim_end_matches('.') == norm)
        {
            relay_urls.push(trimmed.to_string());
        }
    };

    if let Some(r) = &info.relay_url {
        push_unique(r);
    }
    if let Some(cr) = custom_relay {
        push_unique(cr);
    }
    for def in DEFAULT_FALLBACK_RELAYS {
        push_unique(def);
    }

    let mut out = Vec::new();
    // 1) Pure direct candidate FIRST (LAN / Radmin VPN 26.x / IPv6 / IPv4 — instant ~40ms, zero n0 relay needed!)
    if !direct_addrs.is_empty() {
        out.push(EndpointAddr {
            id,
            addrs: direct_addrs.clone(),
        });
    }

    // 2) Combined candidate: direct IPs + peer's primary relay (helps NAT hole-punching + same-relay fallback)
    let mut combined = direct_addrs;
    if let Some(first_relay) = relay_urls.first() {
        if let Ok(url) = url::Url::parse(first_relay) {
            combined.insert(TransportAddr::Relay(url.into()));
        }
    }
    out.push(EndpointAddr {
        id,
        addrs: combined,
    });

    // 3) Fallback candidates: hop across alternative relays (or custom Russian VPS relay)
    for relay_str in relay_urls.iter().skip(1) {
        if let Ok(url) = url::Url::parse(relay_str) {
            let mut addrs = BTreeSet::new();
            addrs.insert(TransportAddr::Relay(url.into()));
            out.push(EndpointAddr { id, addrs });
        }
    }

    Ok(out)
}

async fn write_frame(send: &mut iroh::endpoint::SendStream, data: &[u8]) -> Result<()> {
    let len = data.len() as u32;
    send.write_all(&len.to_be_bytes()).await?;
    send.write_all(data).await?;
    send.flush().await?;
    Ok(())
}

async fn read_frame(recv: &mut iroh::endpoint::RecvStream, max_bytes: usize) -> Result<Vec<u8>> {
    let mut len_buf = [0u8; 4];
    recv.read_exact(&mut len_buf).await?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len > max_bytes {
        return Err(anyhow!("Frame too large: {len} bytes"));
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf).await?;
    Ok(buf)
}

struct ActivePeer {
    conn_id: u64,
    conn: Connection,
    send_tx: tokio::sync::mpsc::UnboundedSender<WireMessage>,
    status: PeerStatus,
    update_offer: Option<UpdateOffer>,
}

pub struct LocalVoiceState {
    pub in_voice: AtomicBool,
    pub muted: AtomicBool,
    pub deafened: AtomicBool,
    pub screen_sharing: AtomicBool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ApprovalDecision {
    Approve,
    Reject,
    Block,
}

struct PendingEntry {
    info: PendingPeerRequest,
    tx: tokio::sync::oneshot::Sender<ApprovalDecision>,
}

pub struct P2PNode {
    pub endpoint: Endpoint,
    pub local_peer_id: String,
    pub alpn_chat: Vec<u8>,
    pub alpn_stream: Vec<u8>,
    pub storage: Arc<Storage>,
    app: AppHandle,
    joined_at: AtomicI64,
    ping_nonce: AtomicU64,
    voice: Arc<LocalVoiceState>,
    active_peers: Arc<RwLock<HashMap<String, ActivePeer>>>,
    pending_requests: Arc<RwLock<HashMap<String, PendingEntry>>>,
    dialing_peers: Arc<RwLock<HashSet<String>>>,
    peer_conn_state: Arc<RwLock<HashMap<String, String>>>,
    peer_errors: Arc<RwLock<HashMap<String, String>>>,
    recent_logs: Arc<RwLock<Vec<String>>>,
    last_alpn_warn_ms: AtomicI64,
    lan_discovery_active: AtomicBool,
    shutdown_flag: AtomicBool,
    preferred_coordinator: Arc<RwLock<Option<String>>>,
}

impl P2PNode {
    pub async fn start(
        storage: Arc<Storage>,
        app: AppHandle,
        settings: &AppSettings,
    ) -> Result<Arc<Self>> {
        let secret_bytes = storage.load_or_create_secret_key()?;
        let secret_key = SecretKey::from_bytes(&secret_bytes);
        let room = storage.get_room().ok().flatten();
        let (alpn_chat, alpn_stream) = derive_room_alpns(room.as_ref());

        // Keep ALL N0 relays available so iroh automatically picks the fastest REACHABLE relay
        // whether VPN is ON or OFF (and auto-hops if one region gets blocked/drops).
        let mut transport_builder = iroh::endpoint::QuicTransportConfig::builder()
            .keep_alive_interval(std::time::Duration::from_secs(3));
        if let Ok(idle) = std::time::Duration::from_secs(45).try_into() {
            transport_builder = transport_builder.max_idle_timeout(Some(idle));
        }

        let mut builder = Endpoint::builder(presets::N0)
            .secret_key(secret_key)
            .transport_config(transport_builder.build())
            .alpns(vec![alpn_chat.clone(), alpn_stream.clone()]);

        let custom_relay = settings.custom_relay_url.trim();
        if !custom_relay.is_empty() {
            if let Ok(parsed_url) = url::Url::parse(custom_relay) {
                let relay_url: iroh::RelayUrl = parsed_url.into();
                let relay_cfg = Arc::new(RelayConfig::new(relay_url.clone(), None));
                let relay_map = RelayMap::empty();
                relay_map.insert(relay_url, relay_cfg);
                builder = builder.relay_mode(RelayMode::Custom(relay_map));
            }
        } else if settings.network_mode == "lan_only" {
            builder = builder.relay_mode(RelayMode::Disabled);
        }

        let endpoint = builder
            .bind()
            .await
            .context("Не удалось запустить сетевой узел")?;

        if settings.network_mode != "lan_only" {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(4), endpoint.online()).await;
        }

        // Enable mDNS local network discovery (Wi-Fi / Ethernet / Radmin VPN)
        let mut lan_ok = false;
        if settings.enable_lan_discovery {
            if let Ok(mdns) = MdnsAddressLookup::builder().build(endpoint.id()) {
                if let Ok(lookup) = endpoint.address_lookup() {
                    lookup.add(mdns);
                    lan_ok = true;
                }
            }
        }

        let local_peer_id = endpoint.id().to_string();
        let node = Arc::new(Self {
            endpoint,
            local_peer_id,
            alpn_chat,
            alpn_stream,
            storage,
            app,
            joined_at: AtomicI64::new(chrono::Utc::now().timestamp_millis()),
            ping_nonce: AtomicU64::new(1),
            voice: Arc::new(LocalVoiceState {
                in_voice: AtomicBool::new(false),
                muted: AtomicBool::new(false),
                deafened: AtomicBool::new(false),
                screen_sharing: AtomicBool::new(false),
            }),
            active_peers: Arc::new(RwLock::new(HashMap::new())),
            pending_requests: Arc::new(RwLock::new(HashMap::new())),
            dialing_peers: Arc::new(RwLock::new(HashSet::new())),
            peer_conn_state: Arc::new(RwLock::new(HashMap::new())),
            peer_errors: Arc::new(RwLock::new(HashMap::new())),
            recent_logs: Arc::new(RwLock::new(Vec::new())),
            last_alpn_warn_ms: AtomicI64::new(0),
            lan_discovery_active: AtomicBool::new(lan_ok),
            shutdown_flag: AtomicBool::new(false),
            preferred_coordinator: Arc::new(RwLock::new(None)),
        });

        let (startup_relay, startup_addrs) = node.local_addr_snapshot();
        node.log_event(format!(
            "Старт v{APP_VERSION} | relay={:?} | addrs={:?}",
            startup_relay, startup_addrs
        ))
        .await;

        // Start accept loop
        let n_accept = node.clone();
        tokio::spawn(async move {
            n_accept.accept_loop().await;
        });

        // Start reconnect & heartbeat loop
        let n_bg = node.clone();
        tokio::spawn(async move {
            n_bg.maintenance_loop().await;
        });

        Ok(node)
    }

    pub async fn log_event(&self, msg: impl Into<String>) {
        let ts = chrono::Local::now().format("%H:%M:%S");
        let line = format!("[{ts}] {}", msg.into());
        {
            let mut logs = self.recent_logs.write().await;
            if logs.len() >= 60 {
                logs.remove(0);
            }
            logs.push(line.clone());
        }
        // Also persist to %LOCALAPPDATA%\leonlando\MyDiscord\data\network.log (auto-trimmed)
        if let Some(parent) = self.storage.files_dir.parent() {
            let log_path = parent.join("network.log");
            let too_big = std::fs::metadata(&log_path)
                .map(|m| m.len() > 120_000)
                .unwrap_or(false);
            let opts = std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .append(!too_big)
                .truncate(too_big)
                .open(&log_path);
            if let Ok(mut f) = opts {
                use std::io::Write;
                let _ = writeln!(f, "{line}");
            }
        }
    }

    pub fn local_addr_snapshot(&self) -> (Option<String>, Vec<String>) {
        let addr = self.endpoint.addr();
        let mut relay_url: Option<String> = None;
        let mut direct_addrs: Vec<String> = Vec::new();
        for a in &addr.addrs {
            match a {
                TransportAddr::Relay(r) => {
                    if relay_url.is_none() {
                        relay_url = Some(r.to_string());
                    }
                }
                TransportAddr::Ip(sock) => {
                    direct_addrs.push(sock.to_string());
                }
                _ => {}
            }
        }
        direct_addrs.sort();
        direct_addrs.dedup();
        (relay_url, direct_addrs)
    }

    fn local_host_ips(&self) -> Vec<String> {
        let (_, addrs) = self.local_addr_snapshot();
        let mut ips: Vec<String> = addrs
            .into_iter()
            .filter_map(|s| s.parse::<SocketAddr>().ok().map(|sa| sa.ip().to_string()))
            .collect();
        ips.sort();
        ips.dedup();
        ips
    }

    pub fn self_endpoint_info(&self, profile: &UserProfile) -> PeerEndpointInfo {
        let (relay_url, direct_addrs) = self.local_addr_snapshot();
        PeerEndpointInfo {
            peer_id: self.local_peer_id.clone(),
            name: profile.name.clone(),
            color: profile.color.clone(),
            relay_url,
            direct_addrs,
            last_seen_at: chrono::Utc::now().timestamp_millis(),
        }
    }

    fn current_update_offer(&self) -> Option<UpdateOffer> {
        let settings = self.storage.get_settings().ok()?;
        if !settings.share_updates_p2p {
            return None;
        }
        let art = updater::load_local_update_artifact(&self.storage)?;
        Some(updater::artifact_to_offer(&art))
    }

    async fn accept_loop(self: Arc<Self>) {
        while !self.shutdown_flag.load(Ordering::Relaxed) {
            let incoming = match self.endpoint.accept().await {
                Some(inc) => inc,
                None => break,
            };
            let this = self.clone();
            tokio::spawn(async move {
                let conn = match incoming.await {
                    Ok(c) => c,
                    Err(_) => return,
                };
                let alpn = conn.alpn();
                let remote_str = conn.remote_id().to_string();
                if this.storage.is_peer_blocked(&remote_str) {
                    conn.close(0u32.into(), b"blocked");
                    return;
                }
                if alpn == this.alpn_chat.as_slice() {
                    this.log_event(format!("Входящее подключение от {}...", &remote_str[..8.min(remote_str.len())])).await;
                    if let Err(e) = this.clone().handle_chat_connection(conn, false).await {
                        let err_str = e.to_string();
                        this.log_event(format!("Ошибка входящего {}: {err_str}", &remote_str[..8.min(remote_str.len())])).await;
                        // Don't spam toast popups on transient probe/half-open timeouts
                        if !err_str.to_lowercase().contains("timed out") {
                            let _ = this.app.emit(
                                "connection-error",
                                serde_json::json!({ "peerId": remote_str, "error": err_str }),
                            );
                        }
                    }
                } else if alpn == this.alpn_stream.as_slice() {
                    let _ = this.handle_stream_connection(conn).await;
                } else {
                    conn.close(0u32.into(), b"forbidden");
                    this.log_event(format!("Отклонён чужой/старый ALPN от {}...", &remote_str[..8.min(remote_str.len())])).await;
                    let now = chrono::Utc::now().timestamp_millis();
                    let prev = this.last_alpn_warn_ms.load(Ordering::Relaxed);
                    if now - prev > 15_000 {
                        this.last_alpn_warn_ms.store(now, Ordering::Relaxed);
                        let _ = this.app.emit(
                            "alpn-mismatch",
                            serde_json::json!({ "peerId": remote_str }),
                        );
                    }
                }
            });
        }
    }

    pub async fn connect_to_peer(self: Arc<Self>, info: PeerEndpointInfo) -> Result<()> {
        if info.peer_id == self.local_peer_id || self.storage.is_peer_blocked(&info.peer_id) {
            return Ok(());
        }
        if self.active_peers.read().await.contains_key(&info.peer_id) {
            return Ok(());
        }
        {
            let mut dialing = self.dialing_peers.write().await;
            if !dialing.insert(info.peer_id.clone()) {
                return Ok(());
            }
        }

        // Update UI immediately so friend sees "Подключение..." instead of "Офлайн"
        self.peer_conn_state
            .write()
            .await
            .insert(info.peer_id.clone(), "reconnecting".to_string());
        self.emit_peers_snapshot().await;

        let settings = self.storage.get_settings().unwrap_or_default();
        let custom_relay = if settings.custom_relay_url.trim().is_empty() {
            None
        } else {
            Some(settings.custom_relay_url.trim())
        };
        let candidates = match build_endpoint_addr_candidates(&info, custom_relay) {
            Ok(c) => c,
            Err(e) => {
                self.dialing_peers.write().await.remove(&info.peer_id);
                self.peer_conn_state.write().await.remove(&info.peer_id);
                self.peer_errors
                    .write()
                    .await
                    .insert(info.peer_id.clone(), e.to_string());
                self.emit_peers_snapshot().await;
                return Err(e);
            }
        };

        let mut last_err = anyhow!("Таймаут подключения к другу");
        let mut connected: Option<Connection> = None;
        for (idx, addr) in candidates.into_iter().enumerate() {
            if self.shutdown_flag.load(Ordering::Relaxed)
                || self.active_peers.read().await.contains_key(&info.peer_id)
            {
                self.dialing_peers.write().await.remove(&info.peer_id);
                return Ok(());
            }
            let timeout_secs = if idx == 0 { 6 } else if idx == 1 { 10 } else { 7 };
            match tokio::time::timeout(
                std::time::Duration::from_secs(timeout_secs),
                self.endpoint.connect(addr, &self.alpn_chat),
            )
            .await
            {
                Ok(Ok(conn)) => {
                    connected = Some(conn);
                    break;
                }
                Ok(Err(e)) => {
                    last_err = anyhow!("{e}");
                }
                Err(_) => {
                    last_err = anyhow!("Таймаут соединения (возможно, старый код, другая версия или сеть блокирует доступ)");
                }
            }
        }

        let Some(conn) = connected else {
            self.dialing_peers.write().await.remove(&info.peer_id);
            self.peer_conn_state.write().await.remove(&info.peer_id);
            self.peer_errors
                .write()
                .await
                .insert(info.peer_id.clone(), last_err.to_string());
            self.emit_peers_snapshot().await;
            return Err(last_err);
        };

        let peer_id = info.peer_id.clone();
        let this = self.clone();
        tokio::spawn(async move {
            let (kind, rtt) = classify_connection(&conn);
            this.log_event(format!(
                "Канал открыт → {}... ({kind}, {:?} мс)",
                &peer_id[..8.min(peer_id.len())],
                rtt
            ))
            .await;
            let res = this.clone().handle_chat_connection(conn, true).await;
            this.dialing_peers.write().await.remove(&peer_id);
            if let Err(e) = res {
                this.log_event(format!(
                    "Ошибка исходящего {}: {e}",
                    &peer_id[..8.min(peer_id.len())]
                ))
                .await;
                this.peer_conn_state.write().await.remove(&peer_id);
                this.peer_errors
                    .write()
                    .await
                    .insert(peer_id.clone(), e.to_string());
                this.emit_peers_snapshot().await;
            }
        });
        Ok(())
    }

    async fn maintenance_loop(self: Arc<Self>) {
        let mut tick: u64 = 0;
        let (mut last_relay, _) = self.local_addr_snapshot();
        let mut last_host_ips = self.local_host_ips();
        let mut no_relay_ticks: u64 = 0;
        let mut last_net_change = std::time::Instant::now()
            .checked_sub(std::time::Duration::from_secs(60))
            .unwrap_or_else(std::time::Instant::now);
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            if self.shutdown_flag.load(Ordering::Relaxed) {
                break;
            }
            tick += 1;

            // 0) Detect real VPN toggle / network switch (host IPs changed) or dropped relay
            let settings = self.storage.get_settings().unwrap_or_default();
            let (cur_relay, _) = self.local_addr_snapshot();
            let cur_host_ips = self.local_host_ips();
            let host_ips_changed = cur_host_ips != last_host_ips && !cur_host_ips.is_empty();
            let relay_changed = cur_relay != last_relay;

            if settings.network_mode != "lan_only" && cur_relay.is_none() {
                no_relay_ticks += 1;
            } else {
                no_relay_ticks = 0;
            }

            let cooldown_ok = last_net_change.elapsed() >= std::time::Duration::from_secs(25);
            if cooldown_ok && (host_ips_changed || no_relay_ticks >= 4) {
                no_relay_ticks = 0;
                last_net_change = std::time::Instant::now();
                self.log_event(if host_ips_changed {
                    "Смена сети/VPN — обновляем соединение".to_string()
                } else {
                    "Потерян релей — пробуем другой сервер".to_string()
                })
                .await;
                self.endpoint.network_change().await;
                let _ = tokio::time::timeout(
                    std::time::Duration::from_secs(3),
                    self.endpoint.online(),
                )
                .await;
                let (new_relay, _) = self.local_addr_snapshot();
                last_relay = new_relay;
                last_host_ips = self.local_host_ips();
                let _ = self.broadcast_peer_list().await;
            } else if relay_changed {
                last_relay = cur_relay;
                let _ = self.broadcast_peer_list().await;
            }

            // 1) Refresh RTT and connection path kind + send ping heartbeat
            let nonce = self.ping_nonce.fetch_add(1, Ordering::Relaxed);
            let now_ms = chrono::Utc::now().timestamp_millis();
            let mut changed = false;
            {
                let mut peers = self.active_peers.write().await;
                for ap in peers.values_mut() {
                    let (kind, rtt) = classify_connection(&ap.conn);
                    if ap.status.connection_kind != kind || ap.status.rtt_ms != rtt {
                        ap.status.connection_kind = kind;
                        ap.status.rtt_ms = rtt;
                        changed = true;
                    }
                    let _ = ap.send_tx.send(WireMessage::Ping {
                        nonce,
                        sent_at_ms: now_ms,
                    });
                }
            }
            if changed {
                self.emit_peers_snapshot().await;
            }

            // 2) Auto-reconnect to offline known peers with polite stagger so both sides don't collide
            if tick % 2 == 1 {
                if settings.auto_reconnect && self.storage.get_room().ok().flatten().is_some() {
                    let mut candidates = self.storage.list_known_peers().unwrap_or_default();
                    if let Some(room) = self.storage.get_room().ok().flatten() {
                        for bp in room.bootstrap_peers {
                            if !candidates.iter().any(|c| c.peer_id == bp.peer_id) {
                                candidates.push(bp);
                            }
                        }
                    }
                    let active_ids: Vec<String> =
                        self.active_peers.read().await.keys().cloned().collect();
                    for cand in candidates {
                        if cand.peer_id == self.local_peer_id
                            || active_ids.contains(&cand.peer_id)
                            || self.storage.is_peer_blocked(&cand.peer_id)
                        {
                            continue;
                        }
                        // Lower peer_id dials every 6s; higher peer_id only steps in every 18s
                        let is_primary_dialer = self.local_peer_id < cand.peer_id;
                        if !is_primary_dialer && tick % 6 != 3 {
                            continue;
                        }
                        let n = self.clone();
                        tokio::spawn(async move {
                            let _ = n.connect_to_peer(cand).await;
                        });
                    }
                }
            }
        }
    }

    async fn handle_chat_connection(self: Arc<Self>, conn: Connection, initiator: bool) -> Result<()> {
        let room = self
            .storage
            .get_room()?
            .ok_or_else(|| anyhow!("Комната не настроена"))?;
        let profile = self
            .storage
            .get_profile()?
            .ok_or_else(|| anyhow!("Профиль не настроен"))?;

        let (mut send, mut recv) = if initiator {
            tokio::time::timeout(std::time::Duration::from_secs(12), conn.open_bi())
                .await
                .context("Таймаут открытия канала (open_bi)")??
        } else {
            tokio::time::timeout(std::time::Duration::from_secs(15), conn.accept_bi())
                .await
                .context("Таймаут ожидания приветствия (accept_bi)")??
        };

        let (my_relay, my_addrs) = self.local_addr_snapshot();
        let my_update_offer = self.current_update_offer();

        let (remote_id, remote_name, remote_color, remote_joined, remote_ver, remote_update, remote_voice, remote_muted, remote_deaf, remote_screen, remote_relay, remote_addrs) =
            if initiator {
                let hello = WireMessage::Hello {
                    room_id: room.room_id.clone(),
                    room_secret: room.secret.clone(),
                    peer_id: self.local_peer_id.clone(),
                    name: profile.name.clone(),
                    color: profile.color.clone(),
                    joined_at: self.joined_at.load(Ordering::Relaxed),
                    app_version: APP_VERSION.to_string(),
                    update_offer: my_update_offer,
                    in_voice: self.voice.in_voice.load(Ordering::Relaxed),
                    muted: self.voice.muted.load(Ordering::Relaxed),
                    deafened: self.voice.deafened.load(Ordering::Relaxed),
                    screen_sharing: self.voice.screen_sharing.load(Ordering::Relaxed),
                    relay_url: my_relay,
                    direct_addrs: my_addrs,
                };
                write_frame(&mut send, &serde_json::to_vec(&hello)?).await?;

                let remote_key = conn.remote_id().to_string();
                self.log_event(format!("Отправлен Hello → {}...", &remote_key[..8.min(remote_key.len())])).await;

                // Wait for either WaitingApproval receipt (confirms host really saw our request!)
                // or immediate HelloAck.
                let ack = loop {
                    let ack_bytes = tokio::time::timeout(
                        std::time::Duration::from_secs(125),
                        read_frame(&mut recv, 1024 * 1024),
                    )
                    .await
                    .context("Друг не ответил (проверьте, что у него открыт MyDiscord)")??;
                    let msg: WireMessage = serde_json::from_slice(&ack_bytes)?;
                    match msg {
                        WireMessage::WaitingApproval { .. } => {
                            self.log_event("Хост получил запрос и должен нажать «Принять»".to_string()).await;
                            self.peer_conn_state
                                .write()
                                .await
                                .insert(remote_key.clone(), "waiting_approval".to_string());
                            self.emit_peers_snapshot().await;
                        }
                        other => break other,
                    }
                };
                match ack {
                    WireMessage::HelloAck {
                        ok,
                        reason,
                        peer_id,
                        name,
                        color,
                        joined_at,
                        app_version,
                        update_offer,
                        in_voice,
                        muted,
                        deafened,
                        screen_sharing,
                        relay_url,
                        direct_addrs,
                        known_peers,
                    } => {
                        if !ok {
                            return Err(anyhow!(
                                "Подключение отклонено: {}",
                                reason.unwrap_or_default()
                            ));
                        }
                        self.merge_discovered_peers(known_peers).await;
                        (
                            peer_id,
                            name,
                            color,
                            joined_at,
                            app_version,
                            update_offer,
                            in_voice,
                            muted,
                            deafened,
                            screen_sharing,
                            relay_url,
                            direct_addrs,
                        )
                    }
                    _ => return Err(anyhow!("Unexpected handshake reply")),
                }
            } else {
                let hello_bytes = read_frame(&mut recv, 1024 * 1024).await?;
                let hello: WireMessage = serde_json::from_slice(&hello_bytes)?;
                match hello {
                    WireMessage::Hello {
                        room_id,
                        room_secret,
                        peer_id,
                        name,
                        color,
                        joined_at,
                        app_version,
                        update_offer,
                        in_voice,
                        muted,
                        deafened,
                        screen_sharing,
                        relay_url,
                        direct_addrs,
                    } => {
                        let authenticated_peer_id = conn.remote_id().to_string();
                        if !ct_eq(&room_id, &room.room_id)
                            || !ct_eq(&room_secret, &room.secret)
                            || !ct_eq(&peer_id, &authenticated_peer_id)
                            || self.storage.is_peer_blocked(&authenticated_peer_id)
                        {
                            let deny = WireMessage::HelloAck {
                                ok: false,
                                reason: Some("Доступ запрещён".to_string()),
                                peer_id: self.local_peer_id.clone(),
                                name: profile.name.clone(),
                                color: profile.color.clone(),
                                joined_at: self.joined_at.load(Ordering::Relaxed),
                                app_version: APP_VERSION.to_string(),
                                update_offer: None,
                                in_voice: false,
                                muted: false,
                                deafened: false,
                                screen_sharing: false,
                                relay_url: None,
                                direct_addrs: vec![],
                                known_peers: vec![],
                            };
                            let _ = write_frame(&mut send, &serde_json::to_vec(&deny)?).await;
                            return Err(anyhow!("Room mismatch or blocked"));
                        }

                        // Manual approval gate for brand-new unknown peers
                        let settings = self.storage.get_settings().unwrap_or_default();
                        let already_trusted = self.storage.has_known_peer(&authenticated_peer_id);
                        if settings.require_approval && !already_trusted {
                            let (decision_tx, decision_rx) = tokio::sync::oneshot::channel();
                            let req_info = PendingPeerRequest {
                                peer_id: authenticated_peer_id.clone(),
                                name: name.clone(),
                                color: color.clone(),
                                requested_at: chrono::Utc::now().timestamp_millis(),
                            };
                            {
                                let mut pending = self.pending_requests.write().await;
                                pending.insert(
                                    authenticated_peer_id.clone(),
                                    PendingEntry {
                                        info: req_info,
                                        tx: decision_tx,
                                    },
                                );
                            }
                            self.log_event(format!("Запрос на вход от «{name}» — ждём подтверждения")).await;
                            // Confirm receipt back to v0.1.4+ friends (skip for older versions to stay compatible)
                            if updater::is_newer_version(&app_version, "0.1.3") {
                                let receipt = WireMessage::WaitingApproval {
                                    peer_id: self.local_peer_id.clone(),
                                    name: profile.name.clone(),
                                };
                                let _ = write_frame(&mut send, &serde_json::to_vec(&receipt)?).await;
                            }
                            self.emit_pending_requests().await;
                            self.emit_peers_snapshot().await;

                            let decision = tokio::time::timeout(
                                std::time::Duration::from_secs(120),
                                decision_rx,
                            )
                            .await;

                            {
                                let mut pending = self.pending_requests.write().await;
                                pending.remove(&authenticated_peer_id);
                            }
                            self.emit_pending_requests().await;

                            match decision {
                                Ok(Ok(ApprovalDecision::Approve)) => {
                                    // proceed and save as trusted known peer below
                                }
                                Ok(Ok(ApprovalDecision::Block)) => {
                                    let _ = self.storage.block_peer(&authenticated_peer_id, &name);
                                    let deny = WireMessage::HelloAck {
                                        ok: false,
                                        reason: Some("Вы заблокированы".to_string()),
                                        peer_id: self.local_peer_id.clone(),
                                        name: profile.name.clone(),
                                        color: profile.color.clone(),
                                        joined_at: self.joined_at.load(Ordering::Relaxed),
                                        app_version: APP_VERSION.to_string(),
                                        update_offer: None,
                                        in_voice: false,
                                        muted: false,
                                        deafened: false,
                                        screen_sharing: false,
                                        relay_url: None,
                                        direct_addrs: vec![],
                                        known_peers: vec![],
                                    };
                                    let _ = write_frame(&mut send, &serde_json::to_vec(&deny)?).await;
                                    return Err(anyhow!("Peer blocked by user"));
                                }
                                _ => {
                                    let deny = WireMessage::HelloAck {
                                        ok: false,
                                        reason: Some("Владелец комнаты отклонил запрос или не ответил".to_string()),
                                        peer_id: self.local_peer_id.clone(),
                                        name: profile.name.clone(),
                                        color: profile.color.clone(),
                                        joined_at: self.joined_at.load(Ordering::Relaxed),
                                        app_version: APP_VERSION.to_string(),
                                        update_offer: None,
                                        in_voice: false,
                                        muted: false,
                                        deafened: false,
                                        screen_sharing: false,
                                        relay_url: None,
                                        direct_addrs: vec![],
                                        known_peers: vec![],
                                    };
                                    let _ = write_frame(&mut send, &serde_json::to_vec(&deny)?).await;
                                    return Err(anyhow!("Peer rejected or timed out"));
                                }
                            }
                        }

                        let mut share_list = self.storage.list_known_peers().unwrap_or_default();
                        share_list.push(self.self_endpoint_info(&profile));

                        let ack = WireMessage::HelloAck {
                            ok: true,
                            reason: None,
                            peer_id: self.local_peer_id.clone(),
                            name: profile.name.clone(),
                            color: profile.color.clone(),
                            joined_at: self.joined_at.load(Ordering::Relaxed),
                            app_version: APP_VERSION.to_string(),
                            update_offer: my_update_offer,
                            in_voice: self.voice.in_voice.load(Ordering::Relaxed),
                            muted: self.voice.muted.load(Ordering::Relaxed),
                            deafened: self.voice.deafened.load(Ordering::Relaxed),
                            screen_sharing: self.voice.screen_sharing.load(Ordering::Relaxed),
                            relay_url: my_relay,
                            direct_addrs: my_addrs,
                            known_peers: share_list,
                        };
                        write_frame(&mut send, &serde_json::to_vec(&ack)?).await?;

                        (
                            peer_id,
                            name,
                            color,
                            joined_at,
                            app_version,
                            update_offer,
                            in_voice,
                            muted,
                            deafened,
                            screen_sharing,
                            relay_url,
                            direct_addrs,
                        )
                    }
                    _ => return Err(anyhow!("Expected Hello")),
                }
            };

        if remote_id == self.local_peer_id {
            return Ok(());
        }

        // Persist peer endpoint for future reconnects
        let now_ms = chrono::Utc::now().timestamp_millis();
        let peer_ep = PeerEndpointInfo {
            peer_id: remote_id.clone(),
            name: remote_name.clone(),
            color: remote_color.clone(),
            relay_url: remote_relay.clone(),
            direct_addrs: remote_addrs.clone(),
            last_seen_at: now_ms,
        };
        let _ = self.storage.upsert_known_peer(&peer_ep);

        let (conn_kind, rtt_ms) = classify_connection(&conn);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<WireMessage>();

        let status = PeerStatus {
            peer_id: remote_id.clone(),
            name: remote_name.clone(),
            color: remote_color.clone(),
            connected: true,
            connection_kind: conn_kind,
            rtt_ms,
            is_coordinator: false,
            in_voice: remote_voice,
            muted: remote_muted,
            deafened: remote_deaf,
            screen_sharing: remote_screen,
            app_version: remote_ver.clone(),
            has_update_version: remote_update.as_ref().map(|u| u.version.clone()),
            joined_at: remote_joined,
            last_seen_at: now_ms,
            relay_url: remote_relay,
            direct_addrs: remote_addrs,
            last_error: None,
        };

        self.peer_conn_state.write().await.remove(&remote_id);
        self.peer_errors.write().await.remove(&remote_id);
        self.dialing_peers.write().await.remove(&remote_id);

        let conn_id = self.ping_nonce.fetch_add(1, Ordering::Relaxed);
        {
            let mut peers = self.active_peers.write().await;
            if let Some(old) = peers.insert(
                remote_id.clone(),
                ActivePeer {
                    conn_id,
                    conn: conn.clone(),
                    send_tx: tx.clone(),
                    status,
                    update_offer: remote_update,
                },
            ) {
                old.conn.close(0u32.into(), b"replaced");
            }
        }

        // Broadcast updated peer list to everyone so mesh forms automatically
        let _ = self.broadcast_peer_list().await;
        self.emit_peers_snapshot().await;

        let _ = self.app.emit(
            "peer-connected",
            serde_json::json!({
                "peerId": remote_id,
                "name": remote_name,
                "initiator": initiator
            }),
        );

        // Request missing chat messages & reactions
        let known_ids = self.storage.list_message_ids(&room.room_id, 500).unwrap_or_default();
        let _ = tx.send(WireMessage::SyncRequest {
            since_ts: 0,
            known_message_ids: known_ids,
        });

        // Writer task
        let writer = tokio::spawn(async move {
            while let Some(msg) = rx.recv().await {
                if let Ok(bytes) = serde_json::to_vec(&msg) {
                    if write_frame(&mut send, &bytes).await.is_err() {
                        break;
                    }
                }
            }
            let _ = send.finish();
        });

        // Reader loop
        loop {
            let bytes = match read_frame(&mut recv, 8 * 1024 * 1024).await {
                Ok(b) => b,
                Err(_) => break,
            };
            let msg: WireMessage = match serde_json::from_slice(&bytes) {
                Ok(m) => m,
                Err(_) => continue,
            };
            let should_close = self.process_wire_message(&remote_id, &room.room_id, msg, &tx).await;
            if should_close {
                break;
            }
        }

        writer.abort();
        let removed_name = {
            let mut peers = self.active_peers.write().await;
            if peers.get(&remote_id).map(|p| p.conn_id) == Some(conn_id) {
                peers.remove(&remote_id).map(|p| p.status.name)
            } else {
                None
            }
        };
        if let Some(name) = removed_name {
            let _ = self.app.emit(
                "peer-disconnected",
                serde_json::json!({ "peerId": remote_id, "name": name }),
            );
        }
        self.emit_peers_snapshot().await;
        Ok(())
    }

    async fn process_wire_message(
        &self,
        from_peer_id: &str,
        room_id: &str,
        msg: WireMessage,
        reply_tx: &tokio::sync::mpsc::UnboundedSender<WireMessage>,
    ) -> bool {
        match msg {
            WireMessage::Ping { nonce, sent_at_ms } => {
                let _ = reply_tx.send(WireMessage::Pong { nonce, sent_at_ms });
            }
            WireMessage::Pong { sent_at_ms, .. } => {
                let now = chrono::Utc::now().timestamp_millis();
                let rtt = (now - sent_at_ms).max(0) as u32;
                let mut peers = self.active_peers.write().await;
                if let Some(ap) = peers.get_mut(from_peer_id) {
                    ap.status.rtt_ms = Some(rtt);
                    ap.status.last_seen_at = now;
                }
            }
            WireMessage::PeerState {
                peer_id,
                name,
                color,
                in_voice,
                muted,
                deafened,
                screen_sharing,
                joined_at,
            } => {
                {
                    let mut peers = self.active_peers.write().await;
                    if let Some(ap) = peers.get_mut(&peer_id) {
                        ap.status.name = name;
                        ap.status.color = color;
                        ap.status.in_voice = in_voice;
                        ap.status.muted = muted;
                        ap.status.deafened = deafened;
                        ap.status.screen_sharing = screen_sharing;
                        ap.status.joined_at = joined_at;
                        ap.status.last_seen_at = chrono::Utc::now().timestamp_millis();
                    }
                }
                self.emit_peers_snapshot().await;
            }
            WireMessage::PeerList { peers } => {
                self.merge_discovered_peers(peers).await;
            }
            WireMessage::ChatMessage { message } => {
                if message.room_id == room_id {
                    if self.storage.insert_message(&message).unwrap_or(false) {
                        let _ = self.app.emit("chat-message", &message);
                    }
                }
            }
            WireMessage::Reaction { reaction } => {
                if self.storage.upsert_reaction(&reaction).unwrap_or(false) {
                    let _ = self.app.emit("chat-reaction", &reaction);
                }
            }
            WireMessage::SyncRequest {
                known_message_ids, ..
            } => {
                let messages = self
                    .storage
                    .list_missing_messages(room_id, &known_message_ids)
                    .unwrap_or_default();
                let reactions = self.storage.list_all_reactions(room_id).unwrap_or_default();
                if !messages.is_empty() || !reactions.is_empty() {
                    let _ = reply_tx.send(WireMessage::SyncResponse {
                        messages,
                        reactions,
                    });
                }
            }
            WireMessage::SyncResponse {
                messages,
                reactions,
            } => {
                let mut any_new = false;
                for m in messages {
                    if m.room_id == room_id && self.storage.insert_message(&m).unwrap_or(false) {
                        let _ = self.app.emit("chat-message", &m);
                        any_new = true;
                    }
                }
                for r in reactions {
                    if self.storage.upsert_reaction(&r).unwrap_or(false) {
                        let _ = self.app.emit("chat-reaction", &r);
                        any_new = true;
                    }
                }
                if any_new {
                    let _ = self.app.emit("sync-updated", serde_json::json!({ "ok": true }));
                }
            }
            WireMessage::RtcSignal {
                from_peer_id: sig_from,
                to_peer_id,
                payload,
            } => {
                if to_peer_id == self.local_peer_id {
                    let _ = self.app.emit(
                        "rtc-signal",
                        serde_json::json!({
                            "fromPeerId": sig_from,
                            "payload": payload,
                        }),
                    );
                }
            }
            WireMessage::UpdateOfferBroadcast { offer } => {
                {
                    let mut peers = self.active_peers.write().await;
                    if let Some(ap) = peers.get_mut(from_peer_id) {
                        ap.status.has_update_version = Some(offer.version.clone());
                        ap.update_offer = Some(offer.clone());
                    }
                }
                self.emit_peers_snapshot().await;
                if updater::is_newer_version(&offer.version, APP_VERSION) {
                    let _ = self.app.emit("peer-update-available", &offer);
                }
            }
            WireMessage::Leave { .. } => {
                return true;
            }
            _ => {}
        }
        false
    }

    async fn merge_discovered_peers(&self, list: Vec<PeerEndpointInfo>) {
        for p in list {
            if p.peer_id == self.local_peer_id || self.storage.is_peer_blocked(&p.peer_id) {
                continue;
            }
            let _ = self.storage.upsert_known_peer(&p);
        }
    }

    pub async fn list_pending_requests(&self) -> Vec<PendingPeerRequest> {
        let map = self.pending_requests.read().await;
        map.values().map(|e| e.info.clone()).collect()
    }

    pub async fn emit_pending_requests(&self) {
        let list = self.list_pending_requests().await;
        let _ = self.app.emit("pending-requests-updated", &list);
    }

    pub async fn resolve_pending_request(&self, peer_id: &str, action: &str) -> bool {
        let entry = {
            let mut map = self.pending_requests.write().await;
            map.remove(peer_id)
        };
        if let Some(e) = entry {
            let decision = match action {
                "approve" => ApprovalDecision::Approve,
                "block" => ApprovalDecision::Block,
                _ => ApprovalDecision::Reject,
            };
            let _ = e.tx.send(decision);
            self.emit_pending_requests().await;
            true
        } else {
            false
        }
    }

    pub async fn block_and_disconnect_peer(&self, peer_id: &str, name: &str) {
        let _ = self.storage.block_peer(peer_id, name);
        let removed = {
            let mut peers = self.active_peers.write().await;
            peers.remove(peer_id)
        };
        if let Some(ap) = removed {
            ap.conn.close(0u32.into(), b"blocked");
        }
        self.emit_peers_snapshot().await;
    }

    async fn broadcast_peer_list(&self) -> Result<()> {
        let profile = match self.storage.get_profile()? {
            Some(p) => p,
            None => return Ok(()),
        };
        let mut list = self.storage.list_known_peers().unwrap_or_default();
        list.push(self.self_endpoint_info(&profile));
        self.broadcast(WireMessage::PeerList { peers: list }).await;
        Ok(())
    }

    pub async fn broadcast(&self, msg: WireMessage) {
        let peers = self.active_peers.read().await;
        for ap in peers.values() {
            let _ = ap.send_tx.send(msg.clone());
        }
    }

    pub async fn send_rtc_signal(&self, to_peer_id: &str, payload: serde_json::Value) -> Result<()> {
        let peers = self.active_peers.read().await;
        let ap = peers
            .get(to_peer_id)
            .ok_or_else(|| anyhow!("Друг сейчас не в сети"))?;
        ap.send_tx
            .send(WireMessage::RtcSignal {
                from_peer_id: self.local_peer_id.clone(),
                to_peer_id: to_peer_id.to_string(),
                payload,
            })
            .map_err(|_| anyhow!("Канал связи закрыт"))?;
        Ok(())
    }

    pub async fn update_local_voice_state(
        &self,
        in_voice: bool,
        muted: bool,
        deafened: bool,
        screen_sharing: bool,
    ) {
        self.voice.in_voice.store(in_voice, Ordering::Relaxed);
        self.voice.muted.store(muted, Ordering::Relaxed);
        self.voice.deafened.store(deafened, Ordering::Relaxed);
        self.voice
            .screen_sharing
            .store(screen_sharing, Ordering::Relaxed);

        if let Ok(Some(profile)) = self.storage.get_profile() {
            self.broadcast(WireMessage::PeerState {
                peer_id: self.local_peer_id.clone(),
                name: profile.name,
                color: profile.color,
                in_voice,
                muted,
                deafened,
                screen_sharing,
                joined_at: self.joined_at.load(Ordering::Relaxed),
            })
            .await;
        }
        self.emit_peers_snapshot().await;
    }

    pub async fn compute_coordinator_id(&self) -> Option<String> {
        let peers = self.active_peers.read().await;
        let mut candidates: Vec<(i64, String)> = Vec::new();
        candidates.push((
            self.joined_at.load(Ordering::Relaxed),
            self.local_peer_id.clone(),
        ));
        for ap in peers.values() {
            if ap.status.connected {
                candidates.push((ap.status.joined_at, ap.status.peer_id.clone()));
            }
        }
        if let Some(pref) = self.preferred_coordinator.read().await.clone() {
            if candidates.iter().any(|(_, id)| id == &pref) {
                return Some(pref);
            }
        }
        candidates.sort();
        candidates.first().map(|(_, id)| id.clone())
    }

    pub async fn build_peers_snapshot(&self) -> (Vec<PeerStatus>, Option<String>) {
        let coord = self.compute_coordinator_id().await;
        let conn_states = self.peer_conn_state.read().await.clone();
        let peer_errs = self.peer_errors.read().await.clone();
        let mut map: HashMap<String, PeerStatus> = HashMap::new();

        // Include known offline peers
        for kp in self.storage.list_known_peers().unwrap_or_default() {
            if kp.peer_id == self.local_peer_id {
                continue;
            }
            let state_kind = conn_states
                .get(&kp.peer_id)
                .cloned()
                .unwrap_or_else(|| "offline".to_string());
            let last_error = peer_errs.get(&kp.peer_id).cloned();
            map.insert(
                kp.peer_id.clone(),
                PeerStatus {
                    peer_id: kp.peer_id,
                    name: kp.name,
                    color: kp.color,
                    connected: false,
                    connection_kind: state_kind,
                    rtt_ms: None,
                    is_coordinator: false,
                    in_voice: false,
                    muted: false,
                    deafened: false,
                    screen_sharing: false,
                    app_version: String::new(),
                    has_update_version: None,
                    joined_at: 0,
                    last_seen_at: kp.last_seen_at,
                    relay_url: kp.relay_url,
                    direct_addrs: kp.direct_addrs,
                    last_error,
                },
            );
        }

        // Overlay active connected peers
        {
            let active = self.active_peers.read().await;
            for (id, ap) in active.iter() {
                let mut st = ap.status.clone();
                st.is_coordinator = coord.as_deref() == Some(id.as_str());
                map.insert(id.clone(), st);
            }
        }

        let mut list: Vec<PeerStatus> = map.into_values().collect();
        list.sort_by(|a, b| {
            b.connected
                .cmp(&a.connected)
                .then_with(|| b.in_voice.cmp(&a.in_voice))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        (list, coord)
    }

    pub async fn emit_peers_snapshot(&self) {
        let (peers, coord) = self.build_peers_snapshot().await;
        let pending = self.list_pending_requests().await;
        let _ = self.app.emit(
            "peers-updated",
            serde_json::json!({
                "peers": peers,
                "coordinatorPeerId": coord,
                "localIsCoordinator": coord.as_deref() == Some(self.local_peer_id.as_str()),
                "pendingRequests": pending,
            }),
        );
    }

    pub async fn get_diagnostics(&self) -> NetworkDiagnostics {
        let (relay_url, local_addrs) = self.local_addr_snapshot();
        let has_ipv6 = local_addrs.iter().any(|s| s.starts_with('['));
        let (peers, coord) = self.build_peers_snapshot().await;
        let connected_count = peers.iter().filter(|p| p.connected).count();
        let recent_logs = self.recent_logs.read().await.clone();
        NetworkDiagnostics {
            local_peer_id: self.local_peer_id.clone(),
            local_relay_url: relay_url.clone(),
            local_addrs,
            has_ipv6,
            lan_discovery_active: self.lan_discovery_active.load(Ordering::Relaxed),
            relay_connected: relay_url.is_some(),
            coordinator_peer_id: coord,
            connected_count,
            total_known_peers: peers.len(),
            peers,
            recent_logs,
        }
    }

    pub async fn find_best_p2p_update(&self) -> (usize, Option<(String, String, UpdateOffer)>) {
        let peers = self.active_peers.read().await;
        let mut checked = 0usize;
        let mut best: Option<(String, String, UpdateOffer)> = None;
        for (id, ap) in peers.iter() {
            checked += 1;
            if let Some(offer) = &ap.update_offer {
                if updater::is_newer_version(&offer.version, APP_VERSION) {
                    let is_better = match &best {
                        None => true,
                        Some((_, _, b)) => updater::is_newer_version(&offer.version, &b.version),
                    };
                    if is_better {
                        best = Some((id.clone(), ap.status.name.clone(), offer.clone()));
                    }
                }
            }
        }
        (checked, best)
    }

    // ---- Stream server (files + P2P updates) ----
    async fn handle_stream_connection(self: Arc<Self>, conn: Connection) -> Result<()> {
        let remote_id = conn.remote_id().to_string();
        if self.storage.is_peer_blocked(&remote_id)
            || !self.active_peers.read().await.contains_key(&remote_id)
        {
            conn.close(0u32.into(), b"unauthorized");
            return Ok(());
        }
        let room = self
            .storage
            .get_room()?
            .ok_or_else(|| anyhow!("No room"))?;
        let (mut send, mut recv) = conn.accept_bi().await?;
        let req_bytes = read_frame(&mut recv, 64 * 1024).await?;
        let req: StreamRequest = serde_json::from_slice(&req_bytes)?;

        match req {
            StreamRequest::GetFile {
                room_secret,
                attachment_id,
                ..
            } => {
                if !ct_eq(&room_secret, &room.secret) {
                    let hdr = StreamResponseHeader {
                        ok: false,
                        error: Some("Доступ запрещён".to_string()),
                        file_name: None,
                        file_size: 0,
                        sha256: None,
                    };
                    let _ = write_frame(&mut send, &serde_json::to_vec(&hdr)?).await;
                    return Ok(());
                }
                let att = self.storage.get_attachment(&attachment_id)?;
                let path = att
                    .as_ref()
                    .and_then(|a| a.local_path.as_ref())
                    .map(PathBuf::from)
                    .filter(|p| p.exists());

                match (att, path) {
                    (Some(a), Some(p)) => {
                        let size = std::fs::metadata(&p)?.len();
                        let hdr = StreamResponseHeader {
                            ok: true,
                            error: None,
                            file_name: Some(a.file_name),
                            file_size: size,
                            sha256: Some(a.sha256),
                        };
                        write_frame(&mut send, &serde_json::to_vec(&hdr)?).await?;
                        let mut file = tokio::fs::File::open(&p).await?;
                        let mut buf = vec![0u8; 64 * 1024];
                        loop {
                            let n = file.read(&mut buf).await?;
                            if n == 0 {
                                break;
                            }
                            send.write_all(&buf[..n]).await?;
                        }
                        send.finish()?;
                        let _ = tokio::time::timeout(
                            std::time::Duration::from_secs(15),
                            send.stopped(),
                        )
                        .await;
                    }
                    _ => {
                        let hdr = StreamResponseHeader {
                            ok: false,
                            error: Some("Файл отсутствует на этом ПК".to_string()),
                            file_name: None,
                            file_size: 0,
                            sha256: None,
                        };
                        write_frame(&mut send, &serde_json::to_vec(&hdr)?).await?;
                    }
                }
            }
            StreamRequest::GetUpdate {
                room_secret,
                version,
                ..
            } => {
                if !ct_eq(&room_secret, &room.secret) {
                    let hdr = StreamResponseHeader {
                        ok: false,
                        error: Some("Доступ запрещён".to_string()),
                        file_name: None,
                        file_size: 0,
                        sha256: None,
                    };
                    let _ = write_frame(&mut send, &serde_json::to_vec(&hdr)?).await;
                    return Ok(());
                }
                let offer = updater::load_local_update_artifact(&self.storage);
                match offer {
                    Some(art) if art.version == version && PathBuf::from(&art.local_path).exists() => {
                        let hdr = StreamResponseHeader {
                            ok: true,
                            error: None,
                            file_name: Some(art.file_name),
                            file_size: art.file_size,
                            sha256: Some(art.sha256),
                        };
                        write_frame(&mut send, &serde_json::to_vec(&hdr)?).await?;
                        self.log_event(format!("Передаём обновление v{version} другу ({} байт)", art.file_size)).await;
                        let mut file = tokio::fs::File::open(&art.local_path).await?;
                        let mut buf = vec![0u8; 64 * 1024];
                        loop {
                            let n = file.read(&mut buf).await?;
                            if n == 0 {
                                break;
                            }
                            send.write_all(&buf[..n]).await?;
                        }
                        send.finish()?;
                        let _ = tokio::time::timeout(
                            std::time::Duration::from_secs(15),
                            send.stopped(),
                        )
                        .await;
                    }
                    _ => {
                        let hdr = StreamResponseHeader {
                            ok: false,
                            error: Some("Установщик этой версии не найден".to_string()),
                            file_name: None,
                            file_size: 0,
                            sha256: None,
                        };
                        write_frame(&mut send, &serde_json::to_vec(&hdr)?).await?;
                    }
                }
            }
        }
        Ok(())
    }

    pub async fn download_file_from_peers(&self, attachment_id: &str) -> Result<PathBuf> {
        let room = self
            .storage
            .get_room()?
            .ok_or_else(|| anyhow!("Комната не настроена"))?;
        let att = self
            .storage
            .get_attachment(attachment_id)?
            .ok_or_else(|| anyhow!("Вложение не найдено"))?;

        if let Some(lp) = &att.local_path {
            let p = PathBuf::from(lp);
            if p.exists() {
                return Ok(p);
            }
        }

        // Try original sender first, then any other connected peer who might have cached it
        let mut candidates: Vec<PeerEndpointInfo> = Vec::new();
        {
            let peers = self.active_peers.read().await;
            let to_info = |id: &str, ap: &ActivePeer| PeerEndpointInfo {
                peer_id: id.to_string(),
                name: ap.status.name.clone(),
                color: ap.status.color.clone(),
                relay_url: ap.status.relay_url.clone(),
                direct_addrs: ap.status.direct_addrs.clone(),
                last_seen_at: ap.status.last_seen_at,
            };
            if let Some(ap) = peers.get(&att.source_peer_id) {
                candidates.push(to_info(&att.source_peer_id, ap));
            }
            for (id, ap) in peers.iter() {
                if id != &att.source_peer_id {
                    candidates.push(to_info(id, ap));
                }
            }
        }
        if candidates.is_empty() {
            return Err(anyhow!("Никто из друзей с этим файлом сейчас не в сети"));
        }

        let safe_name = std::path::Path::new(&att.file_name)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("file.bin");
        let dest = self
            .storage
            .files_dir
            .join(format!("{}_{}", &att.id[..8.min(att.id.len())], safe_name));
        let tmp = self.storage.files_dir.join(format!("{}.part", att.id));

        let mut last_err = anyhow!("Файл недоступен");
        for peer_info in candidates {
            let res = self
                .stream_request_to_file(
                    &peer_info,
                    StreamRequest::GetFile {
                        room_secret: room.secret.clone(),
                        attachment_id: att.id.clone(),
                        sha256: att.sha256.clone(),
                    },
                    &tmp,
                    Some(&att.sha256),
                    "file-download-progress",
                    &att.id,
                )
                .await;
            match res {
                Ok(_) => {
                    tokio::fs::rename(&tmp, &dest).await?;
                    self.storage.set_attachment_local_path(&att.id, &dest)?;
                    return Ok(dest);
                }
                Err(e) => {
                    last_err = e;
                    let _ = tokio::fs::remove_file(&tmp).await;
                }
            }
        }
        Err(last_err)
    }

    pub async fn download_update_from_peer(
        &self,
        peer_id: &str,
        version: &str,
        expected_sha256: &str,
        file_name: &str,
        notes: &str,
    ) -> Result<PathBuf> {
        let room = self
            .storage
            .get_room()?
            .ok_or_else(|| anyhow!("Комната не настроена"))?;
        let peer_info: PeerEndpointInfo = {
            let peers = self.active_peers.read().await;
            let ap = peers
                .get(peer_id)
                .ok_or_else(|| anyhow!("Друг отключился"))?;
            PeerEndpointInfo {
                peer_id: peer_id.to_string(),
                name: ap.status.name.clone(),
                color: ap.status.color.clone(),
                relay_url: ap.status.relay_url.clone(),
                direct_addrs: ap.status.direct_addrs.clone(),
                last_seen_at: ap.status.last_seen_at,
            }
        };

        let safe_name = std::path::Path::new(file_name)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("MyDiscord-Setup.exe");
        let dest = self.storage.updates_dir.join(safe_name);
        let tmp = self.storage.updates_dir.join(format!("{safe_name}.part"));

        let actual_sha = self
            .stream_request_to_file(
                &peer_info,
                StreamRequest::GetUpdate {
                    room_secret: room.secret.clone(),
                    version: version.to_string(),
                    sha256: expected_sha256.to_string(),
                },
                &tmp,
                if expected_sha256.is_empty() {
                    None
                } else {
                    Some(expected_sha256)
                },
                "update-download-progress",
                "p2p",
            )
            .await?;

        tokio::fs::rename(&tmp, &dest).await?;
        let _ = updater::save_downloaded_update_metadata(
            &self.storage,
            &dest,
            version,
            &actual_sha,
            notes,
        );
        Ok(dest)
    }

    async fn stream_request_to_file(
        &self,
        peer_info: &PeerEndpointInfo,
        req: StreamRequest,
        tmp_path: &PathBuf,
        expected_sha256: Option<&str>,
        progress_event: &str,
        item_id: &str,
    ) -> Result<String> {
        let settings = self.storage.get_settings().unwrap_or_default();
        let custom_relay = if settings.custom_relay_url.trim().is_empty() {
            None
        } else {
            Some(settings.custom_relay_url.trim())
        };
        let candidates = build_endpoint_addr_candidates(peer_info, custom_relay)?;
        let mut last_err = anyhow!("Не удалось открыть поток к другу");
        let mut connected: Option<Connection> = None;
        for (idx, addr) in candidates.into_iter().enumerate() {
            let secs = if idx == 0 { 10 } else { 7 };
            match tokio::time::timeout(
                std::time::Duration::from_secs(secs),
                self.endpoint.connect(addr, &self.alpn_stream),
            )
            .await
            {
                Ok(Ok(c)) => {
                    connected = Some(c);
                    break;
                }
                Ok(Err(e)) => last_err = anyhow!("{e}"),
                Err(_) => last_err = anyhow!("Таймаут соединения при скачивании"),
            }
        }
        let conn = connected.ok_or(last_err)?;
        let (mut send, mut recv) = conn.open_bi().await?;
        write_frame(&mut send, &serde_json::to_vec(&req)?).await?;
        send.finish()?;

        let hdr_bytes = read_frame(&mut recv, 64 * 1024).await?;
        let hdr: StreamResponseHeader = serde_json::from_slice(&hdr_bytes)?;
        if !hdr.ok {
            return Err(anyhow!(
                "{}",
                hdr.error.unwrap_or_else(|| "Ошибка передачи файла".to_string())
            ));
        }

        let mut file = tokio::fs::File::create(tmp_path).await?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 64 * 1024];
        let mut received: u64 = 0;
        let total = hdr.file_size;
        let mut last_emit = std::time::Instant::now();

        loop {
            match recv.read(&mut buf).await? {
                Some(n) if n > 0 => {
                    file.write_all(&buf[..n]).await?;
                    hasher.update(&buf[..n]);
                    received += n as u64;
                    if last_emit.elapsed().as_millis() >= 100 || received >= total {
                        last_emit = std::time::Instant::now();
                        let _ = self.app.emit(
                            progress_event,
                            serde_json::json!({
                                "id": item_id,
                                "received": received,
                                "total": total,
                                "percent": if total > 0 { (received as f64 / total as f64) * 100.0 } else { 0.0 }
                            }),
                        );
                    }
                }
                _ => break,
            }
        }
        file.flush().await?;
        drop(file);

        let actual = hex::encode(hasher.finalize());
        if let Some(exp) = expected_sha256 {
            if !exp.is_empty() && !actual.eq_ignore_ascii_case(exp) {
                return Err(anyhow!("Контрольная сумма файла не совпала"));
            }
        }
        Ok(actual)
    }

    pub async fn shutdown(&self) {
        self.shutdown_flag.store(true, Ordering::Relaxed);
        self.broadcast(WireMessage::Leave {
            peer_id: self.local_peer_id.clone(),
        })
        .await;
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        self.endpoint.close().await;
    }
}
