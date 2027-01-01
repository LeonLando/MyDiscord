mod hotkeys;
mod media_server;
mod models;
mod signaling;
mod storage;
mod updater;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use hotkeys::HotkeyConfig;
use models::{
    AppSettings, AttachmentInfo, BlockedPeer, BootstrapState, ChatMessage, LocalUpdateArtifact,
    NetworkDiagnostics, PeerEndpointInfo, PeerStatus, ReactionInfo, RoomConfig, UpdateCheckResult,
    UpdateOffer, UserProfile, APP_VERSION,
};
use sha2::{Digest, Sha256};
use signaling::{decode_invite, encode_invite, SignalingClient, DEFAULT_SIGNALING_URL};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::RwLock;

struct IncomingTransfer {
    tmp_path: PathBuf,
    dest_path: PathBuf,
    file_name: String,
    expected_sha256: String,
    is_update: bool,
    version: String,
    notes: String,
    file_size: u64,
}

struct AppState {
    storage: Arc<storage::Storage>,
    local_peer_id: String,
    signaling: RwLock<Option<Arc<SignalingClient>>>,
    recent_logs: Arc<RwLock<Vec<String>>>,
    incoming_transfers: RwLock<HashMap<String, IncomingTransfer>>,
    hotkey_config: Arc<RwLock<HotkeyConfig>>,
    media_server: Arc<media_server::MediaServer>,
    quitting: AtomicBool,
}

fn sanitize_id(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(96)
        .collect()
}

fn resolve_local_peer_id(storage: &storage::Storage) -> String {
    if let Ok(Some(profile)) = storage.get_profile() {
        if !profile.id.is_empty() {
            return profile.id;
        }
    }
    if let Ok(key) = storage.load_or_create_secret_key() {
        return hex::encode(key);
    }
    uuid::Uuid::new_v4().to_string().replace('-', "")
}

async fn start_or_restart_signaling(
    state: &AppState,
    app: &AppHandle,
) -> Option<Arc<SignalingClient>> {
    if let Some(old) = state.signaling.write().await.take() {
        old.stop();
    }
    let room = state.storage.get_room().ok().flatten()?;
    let settings = state.storage.get_settings().unwrap_or_default();
    let custom_url = if !settings.custom_relay_url.trim().is_empty() {
        settings.custom_relay_url.trim().to_string()
    } else {
        room.custom_relay_url.clone().unwrap_or_default()
    };
    let client = SignalingClient::start(
        state.local_peer_id.clone(),
        room,
        &custom_url,
        settings.backup_relay_urls.clone(),
        state.storage.clone(),
        app.clone(),
        state.recent_logs.clone(),
    );
    *state.signaling.write().await = Some(client.clone());
    Some(client)
}

#[tauri::command]
async fn get_bootstrap_state(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
) -> Result<BootstrapState, String> {
    let profile = state.storage.get_profile().map_err(|e| e.to_string())?;
    let room = state.storage.get_room().map_err(|e| e.to_string())?;
    let rooms = state.storage.list_rooms().unwrap_or_default();
    let settings = state.storage.get_settings().map_err(|e| e.to_string())?;
    let local_update = updater::load_local_update_artifact(&state.storage);

    if room.is_some() && state.signaling.read().await.is_none() {
        start_or_restart_signaling(&state, &app).await;
    }

    let messages = if let Some(r) = &room {
        state
            .storage
            .list_messages(&r.room_id, 300)
            .unwrap_or_default()
    } else {
        vec![]
    };

    let invite_code = room.as_ref().and_then(|r| encode_invite(r).ok());

    let peers: Vec<PeerStatus> = room
        .as_ref()
        .map(|r| state.storage.list_trusted_peers_in_room(&r.room_id).unwrap_or_default())
        .unwrap_or_default()
        .into_iter()
        .filter(|kp| kp.peer_id != state.local_peer_id && !state.storage.is_peer_blocked(&kp.peer_id))
        .map(|kp| PeerStatus {
            peer_id: kp.peer_id,
            name: kp.name,
            color: kp.color,
            connected: false,
            connection_kind: "offline".to_string(),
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
            last_error: None,
        })
        .collect();

    let blocked_peers = state.storage.list_blocked_peers().unwrap_or_default();

    Ok(BootstrapState {
        app_version: APP_VERSION.to_string(),
        profile,
        room,
        rooms,
        settings,
        invite_code,
        local_peer_id: state.local_peer_id.clone(),
        local_update_artifact: local_update,
        messages,
        peers,
        coordinator_peer_id: Some(state.local_peer_id.clone()),
        pending_requests: vec![],
        blocked_peers,
    })
}

#[tauri::command]
async fn save_profile(
    state: State<'_, Arc<AppState>>,
    name: String,
    color: String,
) -> Result<UserProfile, String> {
    let clean = name.trim();
    if clean.is_empty() {
        return Err("Введите имя".to_string());
    }
    let existing = state.storage.get_profile().unwrap_or(None);
    let profile = UserProfile {
        id: state.local_peer_id.clone(),
        name: clean.chars().take(32).collect(),
        color: if color.is_empty() {
            "#5865F2".to_string()
        } else {
            color
        },
        created_at: existing
            .map(|p| p.created_at)
            .unwrap_or_else(|| chrono::Utc::now().timestamp_millis()),
    };
    state
        .storage
        .save_profile(&profile)
        .map_err(|e| e.to_string())?;
    Ok(profile)
}

#[tauri::command]
async fn create_room(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    room_name: String,
) -> Result<serde_json::Value, String> {
    let clean = room_name.trim();
    if clean.is_empty() {
        return Err("Введите название комнаты".to_string());
    }
    let _profile = state
        .storage
        .get_profile()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Сначала создайте профиль".to_string())?;
    let settings = state.storage.get_settings().unwrap_or_default();

    let mut secret_bytes = [0u8; 24];
    rand::fill(&mut secret_bytes);
    let custom_relay = if settings.custom_relay_url.trim().is_empty() {
        None
    } else {
        Some(settings.custom_relay_url.trim().to_string())
    };
    let room = RoomConfig {
        room_id: uuid::Uuid::new_v4().to_string(),
        room_name: clean.chars().take(40).collect(),
        secret: hex::encode(secret_bytes),
        bootstrap_peers: vec![],
        custom_relay_url: custom_relay,
        color: None,
        created_at: chrono::Utc::now().timestamp_millis(),
    };
    state.storage.save_room(&room).map_err(|e| e.to_string())?;
    start_or_restart_signaling(&state, &app).await;
    let invite = encode_invite(&room).map_err(|e| e.to_string())?;
    let rooms = state.storage.list_rooms().unwrap_or_default();
    Ok(serde_json::json!({ "room": room, "rooms": rooms, "inviteCode": invite }))
}

#[tauri::command]
async fn join_room_by_invite(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    invite_code: String,
) -> Result<serde_json::Value, String> {
    let _profile = state
        .storage
        .get_profile()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Сначала создайте профиль".to_string())?;
    let room = decode_invite(&invite_code).map_err(|e| e.to_string())?;

    // If invite specifies a custom ntfy signaling server, adopt it only if it looks like an https:// URL
    // (ignore old iroh relay URLs from legacy MYDC1: codes).
    if let Some(ref url) = room.custom_relay_url {
        let mut settings = state.storage.get_settings().unwrap_or_default();
        if settings.custom_relay_url.trim().is_empty()
            && url.starts_with("https://")
            && !url.contains("iroh.link")
        {
            settings.custom_relay_url = url.clone();
            let _ = state.storage.save_settings(&settings);
        }
    }

    state.storage.save_room(&room).map_err(|e| e.to_string())?;
    for p in &room.bootstrap_peers {
        if p.peer_id != state.local_peer_id {
            let _ = state.storage.upsert_known_peer(p);
        }
    }

    start_or_restart_signaling(&state, &app).await;
    let invite = encode_invite(&room).map_err(|e| e.to_string())?;
    let messages = state
        .storage
        .list_messages(&room.room_id, 300)
        .unwrap_or_default();
    let rooms = state.storage.list_rooms().unwrap_or_default();

    Ok(serde_json::json!({
        "room": room,
        "rooms": rooms,
        "inviteCode": invite,
        "messages": messages,
    }))
}

#[tauri::command]
async fn switch_room(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    room_id: String,
) -> Result<serde_json::Value, String> {
    let rooms = state.storage.list_rooms().map_err(|e| e.to_string())?;
    let room = rooms
        .iter()
        .find(|r| r.room_id == room_id)
        .cloned()
        .ok_or_else(|| "Комната не найдена".to_string())?;
    state.storage.save_room(&room).map_err(|e| e.to_string())?;
    start_or_restart_signaling(&state, &app).await;
    let invite = encode_invite(&room).map_err(|e| e.to_string())?;
    let messages = state
        .storage
        .list_messages(&room.room_id, 300)
        .unwrap_or_default();
    Ok(serde_json::json!({
        "room": room,
        "rooms": rooms,
        "inviteCode": invite,
        "messages": messages,
    }))
}

#[tauri::command]
async fn remove_room(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    room_id: String,
) -> Result<serde_json::Value, String> {
    let active_id = state.storage.get_room().ok().flatten().map(|r| r.room_id);
    let rooms = state
        .storage
        .remove_room_entry(&room_id)
        .map_err(|e| e.to_string())?;

    let next_room = if active_id.as_deref() == Some(&room_id) {
        if let Some(first) = rooms.first().cloned() {
            state.storage.save_room(&first).map_err(|e| e.to_string())?;
            start_or_restart_signaling(&state, &app).await;
            Some(first)
        } else {
            if let Some(old) = state.signaling.write().await.take() {
                old.stop();
            }
            let _ = state.storage.clear_active_room();
            None
        }
    } else {
        state.storage.get_room().ok().flatten()
    };

    let invite = next_room.as_ref().and_then(|r| encode_invite(r).ok());
    let messages = next_room
        .as_ref()
        .map(|r| state.storage.list_messages(&r.room_id, 300).unwrap_or_default())
        .unwrap_or_default();

    Ok(serde_json::json!({
        "room": next_room,
        "rooms": rooms,
        "inviteCode": invite,
        "messages": messages,
    }))
}

#[tauri::command]
async fn get_invite_code(state: State<'_, Arc<AppState>>) -> Result<String, String> {
    let room = state
        .storage
        .get_room()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Комната не создана".to_string())?;
    encode_invite(&room).map_err(|e| e.to_string())
}

#[tauri::command]
async fn send_signal(
    state: State<'_, Arc<AppState>>,
    to_peer_id: Option<String>,
    kind: String,
    payload: serde_json::Value,
) -> Result<(), String> {
    let client = state
        .signaling
        .read()
        .await
        .clone()
        .ok_or_else(|| "Сигналинг не запущен".to_string())?;
    client
        .publish(to_peer_id, kind, payload)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn upsert_known_peer(
    state: State<'_, Arc<AppState>>,
    peer_id: String,
    name: String,
    color: String,
) -> Result<(), String> {
    if peer_id == state.local_peer_id || state.storage.is_peer_blocked(&peer_id) {
        return Ok(());
    }
    let info = PeerEndpointInfo {
        peer_id: peer_id.clone(),
        name: name.clone(),
        color: color.clone(),
        relay_url: None,
        direct_addrs: vec![],
        last_seen_at: chrono::Utc::now().timestamp_millis(),
    };
    state
        .storage
        .upsert_known_peer(&info)
        .map_err(|e| e.to_string())?;
    // Room-scoped trust: approval in Room A never grants access to Room B
    if let Ok(Some(room)) = state.storage.get_room() {
        let _ = state
            .storage
            .upsert_trusted_peer_in_room(&room.room_id, &peer_id, &name, &color);
    }
    Ok(())
}

#[tauri::command]
async fn is_peer_trusted(state: State<'_, Arc<AppState>>, peer_id: String) -> Result<bool, String> {
    if state.storage.is_peer_blocked(&peer_id) {
        return Ok(false);
    }
    let room = match state.storage.get_room().map_err(|e| e.to_string())? {
        Some(r) => r,
        None => return Ok(false),
    };
    Ok(state.storage.is_peer_trusted_in_room(&room.room_id, &peer_id))
}

#[tauri::command]
async fn is_peer_blocked(state: State<'_, Arc<AppState>>, peer_id: String) -> Result<bool, String> {
    Ok(state.storage.is_peer_blocked(&peer_id))
}

#[tauri::command]
async fn log_network_event(state: State<'_, Arc<AppState>>, message: String) -> Result<(), String> {
    let ts = chrono::Local::now().format("%H:%M:%S");
    let line = format!("[{ts}] {message}");
    {
        let mut logs = state.recent_logs.write().await;
        if logs.len() >= 80 {
            logs.remove(0);
        }
        logs.push(line.clone());
    }
    if let Some(parent) = state.storage.files_dir.parent() {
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
            use std::io::Write;
            let _ = writeln!(f, "{line}");
        }
    }
    Ok(())
}

#[tauri::command]
async fn send_message(
    state: State<'_, Arc<AppState>>,
    content: String,
    reply_to_id: Option<String>,
    file_paths: Vec<String>,
) -> Result<ChatMessage, String> {
    let room = state
        .storage
        .get_room()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Комната не выбрана".to_string())?;
    let profile = state
        .storage
        .get_profile()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Профиль не создан".to_string())?;

    let trimmed = content.trim().to_string();
    if trimmed.is_empty() && file_paths.is_empty() {
        return Err("Пустое сообщение".to_string());
    }

    let msg_id = uuid::Uuid::new_v4().to_string();
    let mut attachments = Vec::new();
    for raw_path in file_paths {
        let src = Path::new(&raw_path);
        if !src.exists() {
            continue;
        }
        let att_id = uuid::Uuid::new_v4().to_string();
        let file_name = src
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("file")
            .to_string();
        let dest = state
            .storage
            .files_dir
            .join(format!("{}_{}", &att_id[..8], file_name));
        std::fs::copy(src, &dest).map_err(|e| format!("Не удалось скопировать файл: {e}"))?;
        let file_size = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
        let sha256 = updater::compute_sha256_file(&dest).map_err(|e| e.to_string())?;
        let mime = mime_guess::from_path(&dest)
            .first_or_octet_stream()
            .to_string();
        let is_image = mime.starts_with("image/");
        attachments.push(AttachmentInfo {
            id: att_id,
            message_id: msg_id.clone(),
            file_name,
            file_size,
            mime_type: mime,
            sha256,
            source_peer_id: state.local_peer_id.clone(),
            local_path: Some(dest.to_string_lossy().to_string()),
            is_image,
            download_progress: None,
            keep_forever: false,
        });
    }

    let msg = ChatMessage {
        id: msg_id,
        room_id: room.room_id,
        author_id: state.local_peer_id.clone(),
        author_name: profile.name,
        author_color: profile.color,
        content: trimmed,
        reply_to_id,
        created_at: chrono::Utc::now().timestamp_millis(),
        edited_at: None,
        deleted: false,
        pinned: false,
        delivered: false,
        attachments,
        reactions: vec![],
    };

    state
        .storage
        .insert_message(&msg)
        .map_err(|e| e.to_string())?;

    Ok(msg)
}

#[tauri::command]
async fn persist_incoming_message(
    state: State<'_, Arc<AppState>>,
    message: ChatMessage,
    from_sync: Option<bool>,
) -> Result<bool, String> {
    let room = match state.storage.get_room().map_err(|e| e.to_string())? {
        Some(r) => r,
        None => return Ok(false),
    };
    if message.room_id != room.room_id || state.storage.is_peer_blocked(&message.author_id) {
        return Ok(false);
    }
    let settings = state.storage.get_settings().unwrap_or_default();
    // For live messages enforce author trust; for sync_res from an already-trusted peer allow room history!
    if !from_sync.unwrap_or(false)
        && settings.require_approval
        && message.author_id != state.local_peer_id
        && !state
            .storage
            .is_peer_trusted_in_room(&room.room_id, &message.author_id)
    {
        return Ok(false);
    }
    let mut clean = message;
    for att in &mut clean.attachments {
        att.local_path = None;
    }
    state
        .storage
        .insert_message(&clean)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn persist_incoming_reaction(
    state: State<'_, Arc<AppState>>,
    reaction: ReactionInfo,
) -> Result<bool, String> {
    if state.storage.is_peer_blocked(&reaction.author_id) {
        return Ok(false);
    }
    let settings = state.storage.get_settings().unwrap_or_default();
    if settings.require_approval && reaction.author_id != state.local_peer_id {
        if let Ok(Some(room)) = state.storage.get_room() {
            if !state
                .storage
                .is_peer_trusted_in_room(&room.room_id, &reaction.author_id)
            {
                return Ok(false);
            }
        }
    }
    state
        .storage
        .upsert_reaction(&reaction)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn edit_message(
    state: State<'_, Arc<AppState>>,
    message_id: String,
    content: String,
    author_id: Option<String>,
    edited_at: Option<i64>,
) -> Result<bool, String> {
    let ts = edited_at.unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    let author = author_id.unwrap_or_else(|| state.local_peer_id.clone());
    state
        .storage
        .edit_message(&message_id, &author, content.trim(), ts)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn delete_message(
    state: State<'_, Arc<AppState>>,
    message_id: String,
    author_id: Option<String>,
) -> Result<bool, String> {
    let author = author_id.unwrap_or_else(|| state.local_peer_id.clone());
    state
        .storage
        .delete_message(&message_id, &author)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_room_trusted_peers(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<PeerEndpointInfo>, String> {
    let room = match state.storage.get_room().map_err(|e| e.to_string())? {
        Some(r) => r,
        None => return Ok(vec![]),
    };
    state
        .storage
        .list_trusted_peers_in_room(&room.room_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn pin_message(
    state: State<'_, Arc<AppState>>,
    message_id: String,
    pinned: bool,
) -> Result<(), String> {
    state
        .storage
        .pin_message(&message_id, pinned)
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn set_attachment_keep_forever(
    state: State<'_, Arc<AppState>>,
    attachment_id: String,
    keep_forever: bool,
) -> Result<(), String> {
    state
        .storage
        .set_attachment_keep_forever(&attachment_id, keep_forever)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_storage_stats(
    state: State<'_, Arc<AppState>>,
) -> Result<models::StorageStats, String> {
    state.storage.get_storage_stats().map_err(|e| e.to_string())
}

#[tauri::command]
async fn clear_media_cache(
    state: State<'_, Arc<AppState>>,
    force_all: bool,
) -> Result<u64, String> {
    let settings = state.storage.get_settings().unwrap_or_default();
    let max_bytes = settings.cache_max_mb.saturating_mul(1024 * 1024);
    let freed = state
        .storage
        .cleanup_media_cache(max_bytes, settings.cache_max_days, force_all);
    Ok(freed)
}

#[tauri::command]
async fn cleanup_old_updates_cmd(state: State<'_, Arc<AppState>>) -> Result<u64, String> {
    Ok(state.storage.cleanup_old_updates(None))
}

#[tauri::command]
async fn mark_message_delivered(
    state: State<'_, Arc<AppState>>,
    message_id: String,
) -> Result<(), String> {
    state
        .storage
        .mark_message_delivered(&message_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_room_color(
    state: State<'_, Arc<AppState>>,
    room_id: String,
    color: String,
) -> Result<Vec<RoomConfig>, String> {
    let mut rooms = state.storage.list_rooms().map_err(|e| e.to_string())?;
    if let Some(r) = rooms.iter_mut().find(|r| r.room_id == room_id) {
        r.color = Some(color);
        let cloned = r.clone();
        let active_id = state.storage.get_room().ok().flatten().map(|x| x.room_id);
        if active_id.as_deref() == Some(&room_id) {
            state.storage.save_room(&cloned).map_err(|e| e.to_string())?;
        } else {
            state.storage.upsert_room(&cloned).map_err(|e| e.to_string())?;
        }
    }
    state.storage.list_rooms().map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_media_stream_url(
    state: State<'_, Arc<AppState>>,
    attachment_id: String,
) -> Result<Option<String>, String> {
    let att = state
        .storage
        .get_attachment(&attachment_id)
        .map_err(|e| e.to_string())?;
    let Some(a) = att else { return Ok(None); };
    let Some(lp) = a.local_path else { return Ok(None); };
    if !Path::new(&lp).exists() {
        return Ok(None);
    }
    Ok(Some(state.media_server.url_for(&a.id)))
}

#[tauri::command]
async fn read_video_data_url(
    state: State<'_, Arc<AppState>>,
    attachment_id: String,
) -> Result<Option<String>, String> {
    let att = match state
        .storage
        .get_attachment(&attachment_id)
        .map_err(|e| e.to_string())?
    {
        Some(a) => a,
        None => return Ok(None),
    };
    let path = match att.local_path {
        Some(p) if Path::new(&p).exists() => p,
        _ => return Ok(None),
    };
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.len() > 40 * 1024 * 1024 {
        return Ok(None);
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    Ok(Some(format!(
        "data:{};base64,{}",
        att.mime_type,
        STANDARD.encode(bytes)
    )))
}

#[tauri::command]
async fn get_sync_manifest(state: State<'_, Arc<AppState>>) -> Result<Vec<String>, String> {
    let room = match state.storage.get_room().map_err(|e| e.to_string())? {
        Some(r) => r,
        None => return Ok(vec![]),
    };
    state
        .storage
        .list_message_ids(&room.room_id, 500)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_sync_bundle(
    state: State<'_, Arc<AppState>>,
    known_ids: Vec<String>,
) -> Result<serde_json::Value, String> {
    let room = match state.storage.get_room().map_err(|e| e.to_string())? {
        Some(r) => r,
        None => return Ok(serde_json::json!({ "messages": [], "reactions": [] })),
    };
    let mut messages = state
        .storage
        .list_missing_messages(&room.room_id, &known_ids)
        .unwrap_or_default();
    for m in &mut messages {
        for att in &mut m.attachments {
            att.local_path = None;
        }
    }
    let reactions = state
        .storage
        .list_all_reactions(&room.room_id)
        .unwrap_or_default();
    Ok(serde_json::json!({ "messages": messages, "reactions": reactions }))
}

#[tauri::command]
async fn send_clipboard_image(
    state: State<'_, Arc<AppState>>,
    base64_data: String,
    mime_type: String,
    content: String,
) -> Result<ChatMessage, String> {
    let ext = if mime_type.contains("jpeg") || mime_type.contains("jpg") {
        "jpg"
    } else if mime_type.contains("webp") {
        "webp"
    } else {
        "png"
    };
    let bytes = STANDARD
        .decode(base64_data.trim())
        .map_err(|e| format!("Ошибка картинки: {e}"))?;
    let file_name = format!(
        "screenshot_{}.{}",
        chrono::Local::now().format("%Y%m%d_%H%M%S"),
        ext
    );
    let tmp_path = state.storage.files_dir.join(&file_name);
    std::fs::write(&tmp_path, bytes).map_err(|e| e.to_string())?;
    send_message(
        state,
        content,
        None,
        vec![tmp_path.to_string_lossy().to_string()],
    )
    .await
}

#[tauri::command]
async fn toggle_reaction(
    state: State<'_, Arc<AppState>>,
    message_id: String,
    emoji: String,
    remove: bool,
) -> Result<ReactionInfo, String> {
    let profile = state
        .storage
        .get_profile()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Профиль не создан".to_string())?;
    let reaction = ReactionInfo {
        message_id,
        emoji,
        author_id: state.local_peer_id.clone(),
        author_name: profile.name,
        updated_at: chrono::Utc::now().timestamp_millis(),
        removed: remove,
    };
    state
        .storage
        .upsert_reaction(&reaction)
        .map_err(|e| e.to_string())?;
    Ok(reaction)
}

#[tauri::command]
async fn search_messages(
    state: State<'_, Arc<AppState>>,
    query: String,
) -> Result<Vec<ChatMessage>, String> {
    let room = match state.storage.get_room().map_err(|e| e.to_string())? {
        Some(r) => r,
        None => return Ok(vec![]),
    };
    if query.trim().is_empty() {
        return Ok(vec![]);
    }
    state
        .storage
        .search_messages(&room.room_id, &query, 50)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn read_image_data_url(
    state: State<'_, Arc<AppState>>,
    attachment_id: String,
) -> Result<Option<String>, String> {
    let att = match state
        .storage
        .get_attachment(&attachment_id)
        .map_err(|e| e.to_string())?
    {
        Some(a) => a,
        None => return Ok(None),
    };
    let path = match att.local_path {
        Some(p) if Path::new(&p).exists() => p,
        _ => return Ok(None),
    };
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    if bytes.len() > 15 * 1024 * 1024 {
        return Ok(None);
    }
    Ok(Some(format!(
        "data:{};base64,{}",
        att.mime_type,
        STANDARD.encode(bytes)
    )))
}

// ---- Chunked P2P file & update transfer helpers over WebRTC DataChannel ----
#[tauri::command]
async fn get_file_source_meta(
    state: State<'_, Arc<AppState>>,
    kind: String, // "attachment" | "update"
    id: String,
) -> Result<Option<serde_json::Value>, String> {
    if kind == "attachment" {
        let att = state.storage.get_attachment(&id).map_err(|e| e.to_string())?;
        if let Some(a) = att {
            if let Some(lp) = a.local_path {
                if Path::new(&lp).exists() {
                    let size = std::fs::metadata(&lp).map(|m| m.len()).unwrap_or(a.file_size);
                    return Ok(Some(serde_json::json!({
                        "fileName": a.file_name,
                        "fileSize": size,
                        "sha256": a.sha256,
                    })));
                }
            }
        }
        Ok(None)
    } else {
        if let Some(art) = updater::load_local_update_artifact(&state.storage) {
            if art.version == id && Path::new(&art.local_path).exists() {
                return Ok(Some(serde_json::json!({
                    "fileName": art.file_name,
                    "fileSize": art.file_size,
                    "sha256": art.sha256,
                })));
            }
        }
        Ok(None)
    }
}

#[tauri::command]
async fn read_source_chunk(
    state: State<'_, Arc<AppState>>,
    kind: String,
    id: String,
    offset: u64,
    length: usize,
) -> Result<serde_json::Value, String> {
    let path_str = if kind == "attachment" {
        state
            .storage
            .get_attachment(&id)
            .map_err(|e| e.to_string())?
            .and_then(|a| a.local_path)
            .ok_or_else(|| "Файл не найден локально".to_string())?
    } else {
        let art = updater::load_local_update_artifact(&state.storage)
            .ok_or_else(|| "Установщик не найден".to_string())?;
        if art.version != id {
            return Err("Версия установщика не совпала".to_string());
        }
        art.local_path
    };

    let len = length.min(64 * 1024);
    let mut file = tokio::fs::File::open(&path_str)
        .await
        .map_err(|e| e.to_string())?;
    file.seek(std::io::SeekFrom::Start(offset))
        .await
        .map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; len];
    let n = file.read(&mut buf).await.map_err(|e| e.to_string())?;
    buf.truncate(n);
    Ok(serde_json::json!({
        "dataBase64": STANDARD.encode(&buf),
        "bytesRead": n,
        "eof": n == 0,
    }))
}

#[tauri::command]
async fn get_partial_file_size(
    state: State<'_, Arc<AppState>>,
    kind: String,
    id: String,
    file_name: String,
) -> Result<u64, String> {
    let safe_name = Path::new(&file_name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file.bin");
    let safe_id = sanitize_id(&id);
    let tmp_path = if kind == "update" {
        state.storage.updates_dir.join(format!("{safe_name}.part"))
    } else {
        state.storage.files_dir.join(format!("att_{safe_id}.part"))
    };
    Ok(std::fs::metadata(&tmp_path).map(|m| m.len()).unwrap_or(0))
}

#[tauri::command]
async fn begin_incoming_file(
    state: State<'_, Arc<AppState>>,
    transfer_id: String,
    file_name: String,
    file_size: u64,
    sha256: String,
    is_update: bool,
    version: String,
    notes: String,
    attachment_id: Option<String>,
    resume_offset: Option<u64>,
) -> Result<u64, String> {
    let safe_name = Path::new(&file_name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file.bin");
    let safe_tid = sanitize_id(&transfer_id);
    let (tmp_path, dest_path) = if is_update {
        (
            state.storage.updates_dir.join(format!("{safe_name}.part")),
            state.storage.updates_dir.join(safe_name),
        )
    } else {
        let part_name = if let Some(ref aid) = attachment_id {
            format!("att_{}.part", sanitize_id(aid))
        } else {
            format!("{safe_tid}.part")
        };
        (
            state.storage.files_dir.join(part_name),
            state
                .storage
                .files_dir
                .join(format!("{}_{}", &safe_tid[..8.min(safe_tid.len())], safe_name)),
        )
    };
    let req_offset = resume_offset.unwrap_or(0);
    let existing_len = std::fs::metadata(&tmp_path).map(|m| m.len()).unwrap_or(0);
    let effective_offset = if req_offset > 0 && existing_len == req_offset && existing_len < file_size {
        existing_len
    } else {
        let f = tokio::fs::File::create(&tmp_path)
            .await
            .map_err(|e| e.to_string())?;
        drop(f);
        0
    };
    state.incoming_transfers.write().await.insert(
        transfer_id,
        IncomingTransfer {
            tmp_path,
            dest_path,
            file_name: safe_name.to_string(),
            expected_sha256: sha256,
            is_update,
            version,
            notes,
            file_size,
        },
    );
    Ok(effective_offset)
}

#[tauri::command]
async fn append_incoming_file_chunk(
    state: State<'_, Arc<AppState>>,
    transfer_id: String,
    data_base64: String,
) -> Result<(), String> {
    let (tmp_path, max_size) = {
        let map = state.incoming_transfers.read().await;
        map.get(&transfer_id)
            .map(|t| (t.tmp_path.clone(), t.file_size))
            .ok_or_else(|| "Передача не найдена".to_string())?
    };
    let bytes = STANDARD
        .decode(data_base64.trim())
        .map_err(|e| e.to_string())?;
    // Enforce declared file size so a malicious peer cannot fill up the disk!
    let cur_len = std::fs::metadata(&tmp_path).map(|m| m.len()).unwrap_or(0);
    if max_size > 0 && cur_len.saturating_add(bytes.len() as u64) > max_size {
        let _ = std::fs::remove_file(&tmp_path);
        state.incoming_transfers.write().await.remove(&transfer_id);
        return Err("Получено больше данных, чем заявленный размер файла".to_string());
    }
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&tmp_path)
        .await
        .map_err(|e| e.to_string())?;
    file.write_all(&bytes).await.map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn finish_incoming_file(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    transfer_id: String,
    attachment_id: Option<String>,
) -> Result<String, String> {
    let tr = state
        .incoming_transfers
        .write()
        .await
        .remove(&transfer_id)
        .ok_or_else(|| "Передача не найдена".to_string())?;

    let mut file = std::fs::File::open(&tr.tmp_path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher).map_err(|e| e.to_string())?;
    drop(file);
    let actual_sha = hex::encode(hasher.finalize());

    if tr.is_update && tr.expected_sha256.trim().is_empty() {
        let _ = std::fs::remove_file(&tr.tmp_path);
        return Err("Отсутствует контрольная сумма SHA-256 для обновления".to_string());
    }
    if !tr.expected_sha256.is_empty() && !actual_sha.eq_ignore_ascii_case(&tr.expected_sha256) {
        let _ = std::fs::remove_file(&tr.tmp_path);
        return Err("Контрольная сумма файла не совпала".to_string());
    }

    // Windows rename fails if destination already exists
    let _ = std::fs::remove_file(&tr.dest_path);
    std::fs::rename(&tr.tmp_path, &tr.dest_path).map_err(|e| e.to_string())?;

    if tr.is_update {
        let _ = updater::save_downloaded_update_metadata(
            &state.storage,
            &tr.dest_path,
            &tr.version,
            &actual_sha,
            &tr.notes,
        );
        let _ = (tr.file_name, tr.file_size);
        updater::launch_installer_and_exit(&tr.dest_path).map_err(|e| e.to_string())?;
        if let Some(sig) = state.signaling.read().await.clone() {
            sig.stop();
        }
        app.exit(0);
    } else if let Some(att_id) = attachment_id {
        state
            .storage
            .set_attachment_local_path(&att_id, &tr.dest_path)
            .map_err(|e| e.to_string())?;
    }

    Ok(tr.dest_path.to_string_lossy().to_string())
}

#[tauri::command]
async fn get_local_update_offer(
    state: State<'_, Arc<AppState>>,
) -> Result<Option<UpdateOffer>, String> {
    let settings = state.storage.get_settings().unwrap_or_default();
    if !settings.share_updates_p2p {
        return Ok(None);
    }
    Ok(updater::load_local_update_artifact(&state.storage)
        .map(|a| updater::artifact_to_offer(&a)))
}

#[tauri::command]
async fn save_settings(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    let prev = state.storage.get_settings().unwrap_or_default();
    state
        .storage
        .save_settings(&settings)
        .map_err(|e| e.to_string())?;
    *state.hotkey_config.write().await = HotkeyConfig::from_settings(&settings);
    if prev.custom_relay_url.trim() != settings.custom_relay_url.trim()
        || prev.backup_relay_urls != settings.backup_relay_urls
    {
        start_or_restart_signaling(&state, &app).await;
    }
    Ok(settings)
}

#[tauri::command]
async fn set_overlay_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    if !visible {
        if let Some(win) = app.get_webview_window("overlay") {
            let _ = win.hide();
        }
        return Ok(());
    }
    if let Some(win) = app.get_webview_window("overlay") {
        let _ = win.show();
        return Ok(());
    }
    let win = WebviewWindowBuilder::new(
        &app,
        "overlay",
        WebviewUrl::App("index.html?mode=overlay".into()),
    )
    .title("MyDiscord Overlay")
    .inner_size(240.0, 220.0)
    .position(18.0, 18.0)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .build()
    .map_err(|e| e.to_string())?;
    let _ = win.set_ignore_cursor_events(true);
    Ok(())
}

#[tauri::command]
async fn update_overlay_state(app: AppHandle, items: serde_json::Value) -> Result<(), String> {
    let _ = app.emit("overlay-speaking", items);
    Ok(())
}

#[tauri::command]
async fn quit_app(state: State<'_, Arc<AppState>>, app: AppHandle) -> Result<(), String> {
    state.quitting.store(true, Ordering::Relaxed);
    if let Some(sig) = state.signaling.read().await.clone() {
        let _ = tokio::time::timeout(
            std::time::Duration::from_millis(350),
            sig.publish(None, "leave".to_string(), serde_json::json!({})),
        )
        .await;
        sig.stop();
    }
    app.exit(0);
    Ok(())
}

#[tauri::command]
async fn get_network_diagnostics(
    state: State<'_, Arc<AppState>>,
) -> Result<NetworkDiagnostics, String> {
    let sig = state.signaling.read().await.clone();
    let (relay_connected, relay_url) = match sig {
        Some(s) => (s.is_connected(), Some(s.base_url.clone())),
        None => (false, Some(DEFAULT_SIGNALING_URL.to_string())),
    };
    let recent_logs = state.recent_logs.read().await.clone();
    Ok(NetworkDiagnostics {
        local_peer_id: state.local_peer_id.clone(),
        local_relay_url: relay_url,
        local_addrs: vec![],
        has_ipv6: false,
        lan_discovery_active: true,
        relay_connected,
        coordinator_peer_id: Some(state.local_peer_id.clone()),
        connected_count: 0,
        total_known_peers: state.storage.list_known_peers().map(|l| l.len()).unwrap_or(0),
        peers: vec![],
        recent_logs,
    })
}

#[tauri::command]
async fn check_for_updates(
    state: State<'_, Arc<AppState>>,
    peer_offers: Option<Vec<serde_json::Value>>,
) -> Result<UpdateCheckResult, String> {
    let settings = state.storage.get_settings().unwrap_or_default();
    let mut fallback_reason: Option<String> = None;
    let mut p2p_checked = 0usize;

    // 1. P2P FIRST (from connected WebRTC friends advertising a newer installer)
    if settings.update_priority != "github_only" {
        if let Some(offers) = peer_offers {
            p2p_checked = offers.len();
            let mut best: Option<(String, String, UpdateOffer)> = None;
            for item in offers {
                let peer_id = item.get("peerId").and_then(|v| v.as_str()).unwrap_or("");
                let peer_name = item.get("peerName").and_then(|v| v.as_str()).unwrap_or("Друг");
                let offer_val = match item.get("offer") {
                    Some(v) => v.clone(),
                    None => continue,
                };
                if let Ok(offer) = serde_json::from_value::<UpdateOffer>(offer_val) {
                    if updater::is_newer_version(&offer.version, APP_VERSION) {
                        let better = match &best {
                            None => true,
                            Some((_, _, b)) => updater::is_newer_version(&offer.version, &b.version),
                        };
                        if better {
                            best = Some((peer_id.to_string(), peer_name.to_string(), offer));
                        }
                    }
                }
            }
            if let Some((peer_id, peer_name, offer)) = best {
                return Ok(UpdateCheckResult {
                    update_available: true,
                    current_version: APP_VERSION.to_string(),
                    latest_version: Some(offer.version),
                    source: Some("p2p".to_string()),
                    source_peer_id: Some(peer_id),
                    source_peer_name: Some(peer_name),
                    download_url: None,
                    file_name: Some(offer.file_name),
                    file_size: Some(offer.file_size),
                    sha256: Some(offer.sha256),
                    release_notes: Some(offer.notes),
                    p2p_checked_peers: p2p_checked,
                    fallback_reason: None,
                });
            }
        }
        if settings.update_priority == "p2p_only" {
            return Ok(UpdateCheckResult {
                update_available: false,
                current_version: APP_VERSION.to_string(),
                latest_version: None,
                source: Some("p2p".to_string()),
                source_peer_id: None,
                source_peer_name: None,
                download_url: None,
                file_name: None,
                file_size: None,
                sha256: None,
                release_notes: None,
                p2p_checked_peers: p2p_checked,
                fallback_reason: Some("У друзей в сети нет более новой версии".to_string()),
            });
        }
        fallback_reason = Some(if p2p_checked == 0 {
            "Нет друзей в сети — проверяем GitHub".to_string()
        } else {
            "У друзей нет новой версии — проверяем GitHub".to_string()
        });
    }

    // 2. GitHub Releases fallback
    match updater::check_github_release(&settings.github_repo).await {
        Ok(mut res) => {
            res.p2p_checked_peers = p2p_checked;
            res.fallback_reason = fallback_reason;
            Ok(res)
        }
        Err(e) => Err(format!(
            "{} (GitHub: {e})",
            fallback_reason.unwrap_or_else(|| "Ошибка проверки обновлений".to_string())
        )),
    }
}

#[tauri::command]
async fn download_and_install_github_update(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    info: UpdateCheckResult,
) -> Result<(), String> {
    let settings = state.storage.get_settings().unwrap_or_default();
    let version = info
        .latest_version
        .clone()
        .ok_or_else(|| "Не указана версия".to_string())?;
    let file_name = info
        .file_name
        .clone()
        .unwrap_or_else(|| format!("MyDiscord_{version}_x64-setup.exe"));
    let notes = info.release_notes.clone().unwrap_or_default();

    let (url, expected_sha) = if let Some(u) = info.download_url.clone() {
        (u, info.sha256.clone())
    } else {
        let gh = updater::check_github_release(&settings.github_repo)
            .await
            .map_err(|e| e.to_string())?;
        let u = gh
            .download_url
            .ok_or_else(|| format!("На GitHub пока нет релиза v{version}"))?;
        (u, gh.sha256)
    };

    let app_c = app.clone();
    let installer_path = updater::download_github_update(
        state.storage.clone(),
        &url,
        &file_name,
        expected_sha.as_deref(),
        &version,
        &notes,
        move |received, total| {
            let _ = app_c.emit(
                "update-download-progress",
                serde_json::json!({
                    "id": "github",
                    "received": received,
                    "total": total,
                    "percent": if total > 0 { (received as f64 / total as f64) * 100.0 } else { 0.0 }
                }),
            );
        },
    )
    .await
    .map_err(|e| e.to_string())?;

    updater::launch_installer_and_exit(&installer_path).map_err(|e| e.to_string())?;
    if let Some(sig) = state.signaling.read().await.clone() {
        sig.stop();
    }
    app.exit(0);
    Ok(())
}

#[tauri::command]
async fn register_local_update_installer(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    file_path: String,
    version: String,
    notes: String,
) -> Result<LocalUpdateArtifact, String> {
    let art = updater::register_local_installer(&state.storage, Path::new(&file_path), version, notes)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("local-update-changed", &art);
    Ok(art)
}

#[tauri::command]
async fn reset_peer_pubkey(
    state: State<'_, Arc<AppState>>,
    peer_id: String,
) -> Result<(), String> {
    state
        .storage
        .clear_peer_pubkey(&peer_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn block_peer(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    peer_id: String,
    name: String,
) -> Result<Vec<BlockedPeer>, String> {
    state
        .storage
        .block_peer(&peer_id, &name)
        .map_err(|e| e.to_string())?;
    let list = state.storage.list_blocked_peers().unwrap_or_default();
    let _ = app.emit("blocked-peers-updated", &list);
    Ok(list)
}

#[tauri::command]
async fn unblock_peer(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    peer_id: String,
) -> Result<Vec<BlockedPeer>, String> {
    state
        .storage
        .unblock_peer(&peer_id)
        .map_err(|e| e.to_string())?;
    let list = state.storage.list_blocked_peers().unwrap_or_default();
    let _ = app.emit("blocked-peers-updated", &list);
    Ok(list)
}

#[tauri::command]
async fn list_blocked_peers(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<BlockedPeer>, String> {
    state
        .storage
        .list_blocked_peers()
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn rotate_room_secret(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
) -> Result<serde_json::Value, String> {
    let mut room = state
        .storage
        .get_room()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Комната не создана".to_string())?;

    let mut secret_bytes = [0u8; 24];
    rand::fill(&mut secret_bytes);
    room.secret = hex::encode(secret_bytes);
    state.storage.save_room(&room).map_err(|e| e.to_string())?;
    start_or_restart_signaling(&state, &app).await;
    let invite = encode_invite(&room).map_err(|e| e.to_string())?;
    let rooms = state.storage.list_rooms().unwrap_or_default();
    Ok(serde_json::json!({ "room": room, "rooms": rooms, "inviteCode": invite }))
}

#[tauri::command]
async fn reveal_in_folder(state: State<'_, Arc<AppState>>, path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !state.storage.is_path_inside_storage(p) {
        return Err("Доступ к пути вне хранилища MyDiscord запрещён".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .args(["/select,", &path])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn open_file_default(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    path: String,
) -> Result<(), String> {
    let p = Path::new(&path);
    if !state.storage.is_path_inside_storage(p) {
        return Err("Доступ к пути вне хранилища MyDiscord запрещён".to_string());
    }
    // Safe open via tauri-plugin-opener (no cmd.exe shell interpolation!)
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(&path, None::<&str>)
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim();
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "Некорректная ссылка".to_string())?;
    match parsed.scheme() {
        "http" | "https" => {}
        _ => return Err("Разрешены только http:// и https:// ссылки".to_string()),
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let storage = Arc::new(storage::Storage::open().expect("Failed to initialize SQLite storage"));
    let local_peer_id = resolve_local_peer_id(&storage);
    let init_settings = storage.get_settings().unwrap_or_default();
    // Automatic startup cleanup: keep only latest update installer, remove stale .part files, enforce cache limits
    let _ = storage.cleanup_old_updates(None);
    let _ = storage.cleanup_stale_parts();
    let _ = storage.cleanup_media_cache(
        init_settings.cache_max_mb.saturating_mul(1024 * 1024),
        init_settings.cache_max_days,
        false,
    );
    let hotkey_config = Arc::new(RwLock::new(HotkeyConfig::from_settings(&init_settings)));
    let media_server = Arc::new(media_server::MediaServer::start(storage.clone()));
    let app_state = Arc::new(AppState {
        storage,
        local_peer_id,
        signaling: RwLock::new(None),
        recent_logs: Arc::new(RwLock::new(Vec::new())),
        incoming_transfers: RwLock::new(HashMap::new()),
        hotkey_config: hotkey_config.clone(),
        media_server,
        quitting: AtomicBool::new(false),
    });

    let state_for_exit = app_state.clone();
    let state_for_tray = app_state.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            get_bootstrap_state,
            save_profile,
            create_room,
            join_room_by_invite,
            switch_room,
            remove_room,
            set_room_color,
            get_invite_code,
            send_signal,
            upsert_known_peer,
            is_peer_trusted,
            is_peer_blocked,
            log_network_event,
            send_message,
            persist_incoming_message,
            persist_incoming_reaction,
            edit_message,
            delete_message,
            list_room_trusted_peers,
            pin_message,
            set_attachment_keep_forever,
            get_storage_stats,
            clear_media_cache,
            cleanup_old_updates_cmd,
            mark_message_delivered,
            get_sync_manifest,
            get_sync_bundle,
            send_clipboard_image,
            toggle_reaction,
            search_messages,
            read_image_data_url,
            read_video_data_url,
            get_media_stream_url,
            get_file_source_meta,
            read_source_chunk,
            get_partial_file_size,
            begin_incoming_file,
            append_incoming_file_chunk,
            finish_incoming_file,
            get_local_update_offer,
            save_settings,
            set_overlay_visible,
            update_overlay_state,
            quit_app,
            get_network_diagnostics,
            check_for_updates,
            download_and_install_github_update,
            register_local_update_installer,
            reset_peer_pubkey,
            block_peer,
            unblock_peer,
            list_blocked_peers,
            rotate_room_secret,
            reveal_in_folder,
            open_file_default,
            open_external_url,
        ])
        .on_window_event(move |window, event| {
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let st = state_for_exit.clone();
                let close_to_tray = st.storage.get_settings().map(|s| s.close_to_tray).unwrap_or(true);
                if close_to_tray && !st.quitting.load(Ordering::Relaxed) {
                    api.prevent_close();
                    let _ = window.hide();
                } else {
                    tauri::async_runtime::spawn(async move {
                        if let Some(sig) = st.signaling.read().await.clone() {
                            let _ = tokio::time::timeout(
                                std::time::Duration::from_millis(500),
                                sig.publish(None, "leave".to_string(), serde_json::json!({})),
                            )
                            .await;
                            sig.stop();
                        }
                    });
                }
            }
        })
        .setup(move |app| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_title(&format!("MyDiscord v{APP_VERSION}"));
            }

            // Start Windows global hotkey listener (Mute / Deafen / Push-to-Talk over games)
            hotkeys::spawn_global_hotkeys(app.handle().clone(), hotkey_config.clone());

            // Setup system tray icon & menu
            let open_i = MenuItemBuilder::with_id("open", "Открыть MyDiscord").build(app)?;
            let mute_i = MenuItemBuilder::with_id("toggle_mute", "Вкл / Выкл микрофон").build(app)?;
            let leave_i = MenuItemBuilder::with_id("leave_voice", "Выйти из голоса").build(app)?;
            let quit_i = MenuItemBuilder::with_id("quit", "Закрыть полностью").build(app)?;
            let menu = MenuBuilder::new(app)
                .items(&[&open_i, &mute_i, &leave_i])
                .separator()
                .item(&quit_i)
                .build()?;

            let tray_st = state_for_tray.clone();
            let mut builder = TrayIconBuilder::new()
                .tooltip("MyDiscord")
                .menu(&menu)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                    "toggle_mute" => {
                        let _ = app.emit("tray-action", serde_json::json!({ "action": "toggle_mute" }));
                    }
                    "leave_voice" => {
                        let _ = app.emit("tray-action", serde_json::json!({ "action": "leave_voice" }));
                    }
                    "quit" => {
                        tray_st.quitting.store(true, Ordering::Relaxed);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(w) = tray.app_handle().get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                });
            if let Some(icon) = app.default_window_icon().cloned() {
                builder = builder.icon(icon);
            }
            let _ = builder.build(app)?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running MyDiscord");
}
