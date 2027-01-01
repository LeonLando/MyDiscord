use crate::models::{PeerEndpointInfo, RoomConfig, APP_VERSION};
use crate::storage::Storage;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{anyhow, Context, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::sync::RwLock;

pub const DEFAULT_SIGNALING_URL: &str = "https://ntfy.adminforge.de";
const DEFAULT_SIGNALING_POOL: &[&str] = &[
    "https://ntfy.adminforge.de",
    "https://ntfy.tedomum.fr",
    "https://ntfy.hostux.net",
    "https://ntfy.sh",
];
const INVITE_PREFIX_V2: &str = "MYDC2:";
const INVITE_PREFIX_V1: &str = "MYDC1:";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InvitePayloadV2 {
    room_id: String,
    room_name: String,
    secret: String,
    #[serde(default)]
    custom_relay_url: Option<String>,
    #[serde(default)]
    peers: Vec<PeerEndpointInfo>,
}

pub fn encode_invite(room: &RoomConfig) -> Result<String> {
    let payload = InvitePayloadV2 {
        room_id: room.room_id.clone(),
        room_name: room.room_name.clone(),
        secret: room.secret.clone(),
        custom_relay_url: room.custom_relay_url.clone(),
        peers: vec![],
    };
    let json = serde_json::to_vec(&payload)?;
    Ok(format!("{INVITE_PREFIX_V2}{}", URL_SAFE_NO_PAD.encode(json)))
}

pub fn decode_invite(code: &str) -> Result<RoomConfig> {
    let trimmed = code.trim();
    let b64 = trimmed
        .strip_prefix(INVITE_PREFIX_V2)
        .or_else(|| trimmed.strip_prefix(INVITE_PREFIX_V1))
        .ok_or_else(|| anyhow!("Неверный формат кода приглашения (ожидается MYDC2:... или MYDC1:...)"))?;
    let bytes = URL_SAFE_NO_PAD
        .decode(b64)
        .context("Не удалось расшифровать код приглашения")?;
    let payload: InvitePayloadV2 =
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
        color: None,
        created_at: chrono::Utc::now().timestamp_millis(),
    })
}

pub fn derive_room_topic(room: &RoomConfig) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"mydiscord-topic-v2:");
    hasher.update(room.room_id.as_bytes());
    hasher.update(b":");
    hasher.update(room.secret.as_bytes());
    let hex_hash = hex::encode(hasher.finalize());
    format!("mydc_{}", &hex_hash[..28])
}

fn derive_room_key(room: &RoomConfig) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"mydiscord-e2e-v2:");
    hasher.update(room.room_id.as_bytes());
    hasher.update(b":");
    hasher.update(room.secret.as_bytes());
    let digest = hasher.finalize();
    let mut key = [0u8; 32];
    key.copy_from_slice(&digest);
    key
}

fn encrypt_payload(key: &[u8; 32], plaintext: &[u8]) -> Result<String> {
    // Gzip compress first so full SDP+ICE bundles fit easily inside ntfy's 4KB inline limit
    let mut gz = GzEncoder::new(Vec::new(), Compression::best());
    gz.write_all(plaintext)?;
    let compressed = gz.finish()?;

    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| anyhow!("Cipher init failed: {e}"))?;
    let mut nonce_bytes = [0u8; 12];
    rand::fill(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ct = cipher
        .encrypt(nonce, compressed.as_ref())
        .map_err(|e| anyhow!("Encrypt failed: {e}"))?;

    let mut out = Vec::with_capacity(12 + ct.len());
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ct);
    Ok(format!("E2:{}", URL_SAFE_NO_PAD.encode(out)))
}

fn decrypt_payload(key: &[u8; 32], encoded: &str) -> Result<Vec<u8>> {
    let b64 = encoded
        .trim()
        .strip_prefix("E2:")
        .ok_or_else(|| anyhow!("Not an E2E signaling frame"))?;
    let raw = URL_SAFE_NO_PAD.decode(b64)?;
    if raw.len() <= 12 {
        return Err(anyhow!("Frame too short"));
    }
    let (nonce_bytes, ct) = raw.split_at(12);
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| anyhow!("Cipher init failed: {e}"))?;
    let compressed = cipher
        .decrypt(Nonce::from_slice(nonce_bytes), ct)
        .map_err(|_| anyhow!("Wrong room key or corrupted frame"))?;

    // Bound decompression to 64 KB to block gzip-bomb DoS frames
    let dec = GzDecoder::new(&compressed[..]);
    let mut plaintext = Vec::new();
    dec.take(64 * 1024).read_to_end(&mut plaintext)?;
    Ok(plaintext)
}

#[derive(Debug, Deserialize)]
struct NtfyEvent {
    event: String,
    #[serde(default)]
    message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalingEnvelope {
    pub id: String,
    pub room_id: String,
    pub from_peer_id: String,
    pub to_peer_id: Option<String>, // None = broadcast to room
    pub kind: String,
    pub payload: serde_json::Value,
    pub ts: i64,
    #[serde(default)]
    pub pub_key: Option<String>,
    #[serde(default)]
    pub sig: Option<String>,
}

fn envelope_sign_bytes(env: &SignalingEnvelope) -> Vec<u8> {
    let to = env.to_peer_id.as_deref().unwrap_or("");
    let payload_str = serde_json::to_string(&env.payload).unwrap_or_default();
    format!(
        "mydc-sig-v1|{}|{}|{}|{}|{}|{}|{}",
        env.id, env.room_id, env.from_peer_id, to, env.kind, env.ts, payload_str
    )
    .into_bytes()
}

fn verify_envelope_signature(env: &SignalingEnvelope) -> Result<bool> {
    let (Some(pk_hex), Some(sig_hex)) = (&env.pub_key, &env.sig) else {
        // Legacy pre-0.4.0 unsigned frame
        return Ok(false);
    };
    let pk_bytes = hex::decode(pk_hex)?;
    let sig_bytes = hex::decode(sig_hex)?;
    if pk_bytes.len() != 32 || sig_bytes.len() != 64 {
        return Err(anyhow!("Invalid Ed25519 key/signature length"));
    }
    let pk_arr: [u8; 32] = pk_bytes.try_into().map_err(|_| anyhow!("Bad key"))?;
    let sig_arr: [u8; 64] = sig_bytes.try_into().map_err(|_| anyhow!("Bad sig"))?;
    let vk = VerifyingKey::from_bytes(&pk_arr)?;
    let sig = Signature::from_bytes(&sig_arr);
    vk.verify(&envelope_sign_bytes(env), &sig)?;
    Ok(true)
}

pub struct SignalingClient {
    pub local_peer_id: String,
    pub room: RoomConfig,
    pub base_url: String,
    pub backup_urls: Vec<String>,
    active_url: Arc<RwLock<String>>,
    connected_urls: Arc<RwLock<HashSet<String>>>,
    cooldown_until: Arc<RwLock<HashMap<String, i64>>>,
    pub topic: String,
    key: [u8; 32],
    signing_key: SigningKey,
    pub_key_hex: String,
    http: reqwest::Client,
    storage: Arc<Storage>,
    app: AppHandle,
    connected: AtomicBool,
    shutdown: AtomicBool,
    pub recent_logs: Arc<RwLock<Vec<String>>>,
    seen_ids: Arc<RwLock<HashMap<String, i64>>>,
    last_error: Arc<RwLock<Option<String>>>,
}

impl SignalingClient {
    pub fn start(
        local_peer_id: String,
        room: RoomConfig,
        custom_url: &str,
        backup_urls: Vec<String>,
        storage: Arc<Storage>,
        app: AppHandle,
        recent_logs: Arc<RwLock<Vec<String>>>,
    ) -> Arc<Self> {
        let base_url = {
            let trimmed = custom_url.trim().trim_end_matches('/');
            if trimmed.is_empty() || trimmed == "https://ntfy.sh" {
                DEFAULT_SIGNALING_URL.to_string()
            } else {
                trimmed.to_string()
            }
        };
        let mut urls = vec![base_url.clone()];
        for b in DEFAULT_SIGNALING_POOL {
            let t = b.to_string();
            if !urls.contains(&t) {
                urls.push(t);
            }
        }
        for b in backup_urls {
            let t = b.trim().trim_end_matches('/').to_string();
            // Skip known-dead default ntfy.envs.net unless user typed it as custom_relay_url
            if !t.is_empty() && t.starts_with("http") && t != "https://ntfy.envs.net" && !urls.contains(&t) {
                urls.push(t);
            }
        }
        urls.truncate(4);
        let topic = derive_room_topic(&room);
        let key = derive_room_key(&room);
        let ed_seed = match storage.load_or_create_ed25519_key() {
            Ok(seed) => seed,
            Err(_) => {
                let mut r = [0u8; 32];
                rand::fill(&mut r);
                r
            }
        };
        let signing_key = SigningKey::from_bytes(&ed_seed);
        let pub_key_hex = hex::encode(signing_key.verifying_key().to_bytes());

        let http = reqwest::Client::builder()
            .user_agent(format!("MyDiscord/{APP_VERSION}"))
            .connect_timeout(std::time::Duration::from_secs(10))
            .tcp_keepalive(std::time::Duration::from_secs(20))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        let client = Arc::new(Self {
            local_peer_id,
            room,
            base_url: base_url.clone(),
            backup_urls: urls.clone(),
            active_url: Arc::new(RwLock::new(base_url)),
            connected_urls: Arc::new(RwLock::new(HashSet::new())),
            cooldown_until: Arc::new(RwLock::new(HashMap::new())),
            topic,
            key,
            signing_key,
            pub_key_hex,
            http,
            storage,
            app,
            connected: AtomicBool::new(false),
            shutdown: AtomicBool::new(false),
            recent_logs,
            seen_ids: Arc::new(RwLock::new(HashMap::new())),
            last_error: Arc::new(RwLock::new(None)),
        });

        let c_log = client.clone();
        let topic_short = client.topic[..12].to_string();
        let pool_desc = urls.join(", ");
        tokio::spawn(async move {
            c_log
                .log_event(format!(
                    "Сигналинг v{APP_VERSION}: пул [{pool_desc}] (канал {topic_short})"
                ))
                .await;
        });

        // Parallel multi-relay listen: eliminates split-brain & 429 deadlocks!
        // seen_ids deduplicates frames across all active SSE streams.
        for u in urls {
            let c = client.clone();
            tokio::spawn(async move {
                c.listen_single_loop(u).await;
            });
        }

        client
    }

    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
    }

    #[allow(dead_code)]
    pub async fn get_last_error(&self) -> Option<String> {
        self.last_error.read().await.clone()
    }

    pub async fn log_event(&self, msg: impl Into<String>) {
        let ts = chrono::Local::now().format("%H:%M:%S");
        let line = format!("[{ts}] {}", msg.into());
        {
            let mut logs = self.recent_logs.write().await;
            if logs.len() >= 80 {
                logs.remove(0);
            }
            logs.push(line.clone());
        }
        if let Some(parent) = self.storage.files_dir.parent() {
            let log_path = parent.join("network.log");
            let too_big = std::fs::metadata(&log_path)
                .map(|m| m.len() > 120_000)
                .unwrap_or(false);
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .append(!too_big)
                .truncate(too_big)
                .open(&log_path)
            {
                let _ = writeln!(f, "{line}");
            }
        }
    }

    async fn listen_single_loop(self: Arc<Self>, cur_base: String) {
        // Use ?since=45s so messages sent during a brief SSE blip are not dropped (deduped by seen_ids)
        let mut backoff_secs = 2u64;
        let mut logged_once = false;

        while !self.shutdown.load(Ordering::Relaxed) {
            let url = format!("{}/{}/json?since=45s", cur_base, self.topic);
            let req = self.http.get(&url).send().await;

            match req {
                Ok(resp) if resp.status().is_success() => {
                    backoff_secs = 2;
                    let was_connected = self.connected.load(Ordering::Relaxed);
                    {
                        let mut set = self.connected_urls.write().await;
                        set.insert(cur_base.clone());
                    }
                    self.connected.store(true, Ordering::Relaxed);
                    *self.last_error.write().await = None;
                    if !was_connected {
                        let active = self.active_url.read().await.clone();
                        let _ = self.app.emit(
                            "signaling-status",
                            serde_json::json!({ "connected": true, "url": active }),
                        );
                    }
                    if !was_connected || !logged_once {
                        logged_once = true;
                        self.log_event(format!("Сигналинг подключён: {cur_base} (E2E AES-256-GCM)"))
                            .await;
                    }

                    let mut stream = resp.bytes_stream();
                    let mut buf = String::new();
                    while !self.shutdown.load(Ordering::Relaxed) {
                        let next_item =
                            tokio::time::timeout(std::time::Duration::from_secs(75), stream.next())
                                .await;
                        match next_item {
                            Ok(Some(Ok(chunk))) => {
                                buf.push_str(&String::from_utf8_lossy(&chunk));
                                if buf.len() > 64 * 1024 {
                                    buf.clear();
                                    continue;
                                }
                                while let Some(idx) = buf.find('\n') {
                                    let line = buf[..idx].trim().to_string();
                                    buf.drain(..=idx);
                                    if line.is_empty() {
                                        continue;
                                    }
                                    if let Ok(ev) = serde_json::from_str::<NtfyEvent>(&line) {
                                        if ev.event == "message" {
                                            if let Some(m) = ev.message {
                                                self.handle_raw_message(&m).await;
                                            }
                                        }
                                    }
                                }
                            }
                            Ok(Some(Err(_))) | Ok(None) | Err(_) => {
                                break;
                            }
                        }
                    }

                    let still_any = {
                        let mut set = self.connected_urls.write().await;
                        set.remove(&cur_base);
                        !set.is_empty()
                    };
                    self.connected.store(still_any, Ordering::Relaxed);
                    if !still_any {
                        let _ = self.app.emit(
                            "signaling-status",
                            serde_json::json!({ "connected": false, "url": cur_base }),
                        );
                    }
                }
                Ok(resp) => {
                    let status = resp.status();
                    if status.as_u16() == 429 {
                        self.log_event(format!("Сигналинг {cur_base}: HTTP 429 (пауза 60с)"))
                            .await;
                        backoff_secs = 60;
                    } else {
                        let msg = format!("Сервер сигналинга {cur_base} вернул HTTP {status}");
                        *self.last_error.write().await = Some(msg.clone());
                        self.log_event(msg).await;
                    }
                }
                Err(_) => {
                    // Only escalate when NO server is connected to avoid log spam from one flaky relay
                    if !self.connected.load(Ordering::Relaxed) {
                        let msg = format!("Сигналинг {cur_base} недоступен, повтор...");
                        *self.last_error.write().await = Some(msg);
                    }
                }
            }

            if self.shutdown.load(Ordering::Relaxed) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_secs(backoff_secs)).await;
            backoff_secs = (backoff_secs * 2).min(60);
        }
    }

    async fn handle_raw_message(&self, encoded: &str) {
        let plain = match decrypt_payload(&self.key, encoded) {
            Ok(p) => p,
            Err(_) => return, // Silently ignore non-matching / stranger frames
        };
        let env: SignalingEnvelope = match serde_json::from_slice(&plain) {
            Ok(e) => e,
            Err(_) => return,
        };
        if env.room_id != self.room.room_id {
            return;
        }
        if env.from_peer_id == self.local_peer_id {
            return;
        }
        if let Some(ref target) = env.to_peer_id {
            if target != &self.local_peer_id {
                return;
            }
        }
        if self.storage.is_peer_blocked(&env.from_peer_id) {
            return;
        }

        // Replay protection: drop envelopes older than 5 minutes (or > 5 minutes in the future)
        let now = chrono::Utc::now().timestamp_millis();
        let skew_ms = (now - env.ts).abs();
        if skew_ms > 5 * 60 * 1000 {
            self.log_event(format!(
                "Пропущен сигнал {} от {} (рассинхрон часов {}с)",
                env.kind,
                &env.from_peer_id[..8.min(env.from_peer_id.len())],
                skew_ms / 1000
            ))
            .await;
            return;
        }
        // Do not replay stale "leave" frames fetched via ?since=45s after a quick reconnect/restart
        if env.kind == "leave" && now - env.ts > 10_000 {
            return;
        }

        // Verify Ed25519 signature + TOFU public key pinning to prevent peer_id spoofing!
        let require_signed = self
            .storage
            .get_settings()
            .map(|s| s.require_signed_signals)
            .unwrap_or(false);
        match verify_envelope_signature(&env) {
            Ok(true) => {
                if let Some(ref pk_hex) = env.pub_key {
                    if !self
                        .storage
                        .verify_or_pin_peer_pubkey(&env.from_peer_id, pk_hex)
                    {
                        self.log_event(format!(
                            "БЛОК: несовпадение Ed25519 ключа для peer {} (попытка подмены!)",
                            &env.from_peer_id[..8.min(env.from_peer_id.len())]
                        ))
                        .await;
                        return;
                    }
                }
            }
            Ok(false) => {
                if require_signed {
                    self.log_event(format!(
                        "БЛОК: неподписанный конверт от {} (требуется Ed25519)",
                        &env.from_peer_id[..8.min(env.from_peer_id.len())]
                    ))
                    .await;
                    return;
                }
            }
            Err(_) => {
                self.log_event(format!(
                    "БЛОК: недействительная Ed25519 подпись от {}",
                    &env.from_peer_id[..8.min(env.from_peer_id.len())]
                ))
                .await;
                return;
            }
        }

        // Deduplicate messages
        {
            let mut seen = self.seen_ids.write().await;
            if seen.contains_key(&env.id) {
                return;
            }
            seen.insert(env.id.clone(), now);
            if seen.len() > 400 {
                let cutoff = now - 5 * 60 * 1000;
                seen.retain(|_, ts| *ts > cutoff);
            }
        }

        let _ = self.app.emit("signal-message", &env);
    }

    pub async fn publish(
        &self,
        to_peer_id: Option<String>,
        kind: String,
        payload: serde_json::Value,
    ) -> Result<()> {
        let mut env = SignalingEnvelope {
            id: uuid::Uuid::new_v4().to_string(),
            room_id: self.room.room_id.clone(),
            from_peer_id: self.local_peer_id.clone(),
            to_peer_id,
            kind: kind.clone(),
            payload,
            ts: chrono::Utc::now().timestamp_millis(),
            pub_key: Some(self.pub_key_hex.clone()),
            sig: None,
        };
        let msg_bytes = envelope_sign_bytes(&env);
        let signature = self.signing_key.sign(&msg_bytes);
        env.sig = Some(hex::encode(signature.to_bytes()));
        let json = serde_json::to_vec(&env)?;
        let encrypted = encrypt_payload(&self.key, &json)?;
        if encrypted.len() > 4000 {
            return Err(anyhow!(
                "Сигнальное сообщение слишком большое ({} байт)",
                encrypted.len()
            ));
        }

        // Try active server first, then failover across all servers in pool (handles HTTP 429 instantly!)
        let now = chrono::Utc::now().timestamp_millis();
        let active = self.active_url.read().await.clone();
        let cooldowns = self.cooldown_until.read().await.clone();

        let mut candidates: Vec<String> = Vec::with_capacity(self.backup_urls.len());
        if cooldowns.get(&active).copied().unwrap_or(0) <= now {
            candidates.push(active.clone());
        }
        for u in &self.backup_urls {
            if !candidates.contains(u) && cooldowns.get(u).copied().unwrap_or(0) <= now {
                candidates.push(u.clone());
            }
        }
        if candidates.is_empty() {
            // All servers in cooldown — try full pool anyway as last resort
            candidates = self.backup_urls.clone();
        }

        let mut last_err = String::from("Нет доступных серверов сигналинга");
        for base in candidates {
            let url = format!("{}/{}", base, self.topic);
            let res = self
                .http
                .post(&url)
                .header("Content-Type", "text/plain; charset=utf-8")
                .body(encrypted.clone())
                .timeout(std::time::Duration::from_secs(7))
                .send()
                .await;

            match res {
                Ok(resp) if resp.status().is_success() => {
                    if base != active {
                        *self.active_url.write().await = base.clone();
                        self.log_event(format!("Отправка сигналов переключена на {base}"))
                            .await;
                    }
                    return Ok(());
                }
                Ok(resp) => {
                    let status = resp.status();
                    let cd_secs = if status.as_u16() == 429 { 15 * 60 } else { 60 };
                    self.cooldown_until
                        .write()
                        .await
                        .insert(base.clone(), now + cd_secs * 1000);
                    last_err = format!("Ошибка отправки сигнала ({kind}) через {base}: HTTP {status}");
                    self.log_event(format!("{last_err} — пробуем резервный сервер"))
                        .await;
                }
                Err(e) => {
                    self.cooldown_until
                        .write()
                        .await
                        .insert(base.clone(), now + 60 * 1000);
                    last_err = format!("Ошибка отправки сигнала ({kind}) через {base}: {e}");
                    self.log_event(format!("{last_err} — пробуем резервный сервер"))
                        .await;
                }
            }
        }
        Err(anyhow!("{last_err}"))
    }

    pub fn stop(&self) {
        self.shutdown.store(true, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_room(secret: &str) -> RoomConfig {
        RoomConfig {
            room_id: "room-test-123".to_string(),
            room_name: "Тестовая комната".to_string(),
            secret: secret.to_string(),
            bootstrap_peers: vec![],
            custom_relay_url: None,
            color: None,
            created_at: 1700000000000,
        }
    }

    #[test]
    fn invite_roundtrip_v2_and_legacy_v1() {
        let room = sample_room("abcdef1234567890abcdef1234567890");
        let code_v2 = encode_invite(&room).unwrap();
        assert!(code_v2.starts_with("MYDC2:"));
        let decoded_v2 = decode_invite(&code_v2).unwrap();
        assert_eq!(decoded_v2.room_id, room.room_id);
        assert_eq!(decoded_v2.room_name, room.room_name);
        assert_eq!(decoded_v2.secret, room.secret);

        let code_v1 = code_v2.replacen("MYDC2:", "MYDC1:", 1);
        let decoded_v1 = decode_invite(&code_v1).unwrap();
        assert_eq!(decoded_v1.room_id, room.room_id);
        assert_eq!(decoded_v1.secret, room.secret);

        assert!(decode_invite("INVALID:123").is_err());
    }

    #[test]
    fn topic_changes_on_secret_rotation() {
        let r1 = sample_room("secret_one_123456");
        let r2 = sample_room("secret_two_654321");
        let t1 = derive_room_topic(&r1);
        let t1b = derive_room_topic(&r1);
        let t2 = derive_room_topic(&r2);
        assert_eq!(t1, t1b);
        assert_ne!(t1, t2);
        assert!(t1.starts_with("mydc_"));
    }

    #[test]
    fn aes_gcm_gzip_roundtrip_and_wrong_key_rejection() {
        let r1 = sample_room("secret_one_123456");
        let r2 = sample_room("secret_two_654321");
        let k1 = derive_room_key(&r1);
        let k2 = derive_room_key(&r2);

        let mut sdp = String::from("v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\n");
        for i in 0..15 {
            sdp.push_str(&format!(
                "a=candidate:{i} 1 udp 2122260223 192.168.1.{i} {p} typ host generation 0\r\n",
                p = 50000 + i
            ));
        }
        let plain = format!("{{\"kind\":\"rtc_offer\",\"text\":\"привет друзья\",\"sdp\":\"{}\"}}", sdp.replace("\r\n", "\\r\\n"));
        let enc = encrypt_payload(&k1, plain.as_bytes()).unwrap();
        assert!(enc.starts_with("E2:"));
        assert!(enc.len() < 4000, "Frame too large: {}", enc.len());

        let dec = decrypt_payload(&k1, &enc).unwrap();
        assert_eq!(String::from_utf8(dec).unwrap(), plain);

        // Stranger with another room key cannot decrypt
        assert!(decrypt_payload(&k2, &enc).is_err());
        // Tampered frame cannot decrypt
        let mut bad = enc.clone();
        bad.pop();
        bad.push(if enc.ends_with('A') { 'B' } else { 'A' });
        assert!(decrypt_payload(&k1, &bad).is_err());
    }

    #[test]
    fn ed25519_sign_verify_and_spoof_rejection() {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let pk_hex = hex::encode(sk.verifying_key().to_bytes());
        let mut env = SignalingEnvelope {
            id: "1".to_string(),
            room_id: "r1".to_string(),
            from_peer_id: "p1".to_string(),
            to_peer_id: None,
            kind: "announce".to_string(),
            payload: serde_json::json!({ "name": "Alice" }),
            ts: 1700000000000,
            pub_key: Some(pk_hex),
            sig: None,
        };
        let sig = sk.sign(&envelope_sign_bytes(&env));
        env.sig = Some(hex::encode(sig.to_bytes()));
        assert_eq!(verify_envelope_signature(&env).unwrap(), true);

        // Tampering with from_peer_id or payload must fail verification!
        let mut spoofed = env.clone();
        spoofed.from_peer_id = "victim".to_string();
        assert!(verify_envelope_signature(&spoofed).is_err());
    }

    #[test]
    fn signed_rtc_offer_fits_under_ntfy_limit() {
        let r = sample_room("secret_one_123456");
        let k = derive_room_key(&r);
        let sk = SigningKey::from_bytes(&[9u8; 32]);
        let pk_hex = hex::encode(sk.verifying_key().to_bytes());
        let mut sdp = String::from(
            "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0 1\r\n",
        );
        for i in 0..12 {
            sdp.push_str(&format!(
                "a=candidate:{i} 1 udp 2122260223 192.168.1.{i} {p} typ host generation 0 network-id 1 network-cost 10\r\n",
                p = 50000 + i
            ));
        }
        for i in 0..3 {
            sdp.push_str(&format!(
                "a=candidate:{} 1 udp 1686052607 95.161.22.{i} {p} typ srflx raddr 192.168.1.{i} rport {rp} generation 0\r\n",
                12 + i,
                p = 40000 + i,
                rp = 50000 + i
            ));
        }
        sdp.push_str("a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99\r\n");
        let mut env = SignalingEnvelope {
            id: uuid::Uuid::new_v4().to_string(),
            room_id: r.room_id.clone(),
            from_peer_id: "474030b6-1234-5678-9abc-def012345678".to_string(),
            to_peer_id: Some("c7972b36-1234-5678-9abc-def012345678".to_string()),
            kind: "rtc_offer".to_string(),
            payload: serde_json::json!({
                "offerId": "1798819900000-abcdef",
                "description": { "type": "offer", "sdp": sdp },
                "meta": {
                    "peerId": "474030b6-1234-5678-9abc-def012345678",
                    "name": "Женя",
                    "color": "#5865F2",
                    "appVersion": "0.4.3",
                    "inVoice": true,
                    "muted": false,
                    "deafened": false,
                    "screenSharing": false
                }
            }),
            ts: 1798819900000,
            pub_key: Some(pk_hex),
            sig: None,
        };
        let sig = sk.sign(&envelope_sign_bytes(&env));
        env.sig = Some(hex::encode(sig.to_bytes()));
        let json = serde_json::to_vec(&env).unwrap();
        let enc = encrypt_payload(&k, &json).unwrap();
        assert!(
            enc.len() <= 4000,
            "Signed rtc_offer exceeds 4000 bytes: {}",
            enc.len()
        );
    }
}
