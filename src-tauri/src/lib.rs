mod models;
mod network;
mod storage;
mod updater;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use models::{
    AppSettings, AttachmentInfo, BootstrapState, ChatMessage, NetworkDiagnostics, ReactionInfo,
    RoomConfig, UpdateCheckResult, UserProfile, APP_VERSION,
};
use network::{decode_invite, encode_invite, P2PNode};
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::RwLock;

struct AppState {
    storage: Arc<storage::Storage>,
    node: RwLock<Option<Arc<P2PNode>>>,
}

async fn ensure_node(state: &AppState, app: &AppHandle) -> Result<Arc<P2PNode>, String> {
    if let Some(existing) = state.node.read().await.clone() {
        return Ok(existing);
    }
    let settings = state.storage.get_settings().unwrap_or_default();
    let node = P2PNode::start(state.storage.clone(), app.clone(), &settings)
        .await
        .map_err(|e| e.to_string())?;
    *state.node.write().await = Some(node.clone());
    Ok(node)
}

async fn restart_node(state: &AppState, app: &AppHandle) -> Result<Arc<P2PNode>, String> {
    if let Some(old) = state.node.write().await.take() {
        old.shutdown().await;
    }
    let settings = state.storage.get_settings().unwrap_or_default();
    let node = P2PNode::start(state.storage.clone(), app.clone(), &settings)
        .await
        .map_err(|e| e.to_string())?;
    *state.node.write().await = Some(node.clone());
    Ok(node)
}

#[tauri::command]
async fn get_bootstrap_state(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
) -> Result<BootstrapState, String> {
    let profile = state.storage.get_profile().map_err(|e| e.to_string())?;
    let room = state.storage.get_room().map_err(|e| e.to_string())?;
    let settings = state.storage.get_settings().map_err(|e| e.to_string())?;
    let local_update = updater::load_local_update_artifact(&state.storage);

    let node = ensure_node(&state, &app).await?;
    let local_peer_id = node.local_peer_id.clone();

    let messages = if let Some(r) = &room {
        state
            .storage
            .list_messages(&r.room_id, 300)
            .unwrap_or_default()
    } else {
        vec![]
    };

    let invite_code = match (&room, &profile) {
        (Some(r), Some(p)) => {
            let known = state.storage.list_known_peers().unwrap_or_default();
            encode_invite(r, Some(node.self_endpoint_info(p)), &known).ok()
        }
        _ => None,
    };

    let (peers, coord) = node.build_peers_snapshot().await;
    let pending_requests = node.list_pending_requests().await;
    let blocked_peers = state.storage.list_blocked_peers().unwrap_or_default();

    Ok(BootstrapState {
        app_version: APP_VERSION.to_string(),
        profile,
        room,
        settings,
        invite_code,
        local_peer_id,
        local_update_artifact: local_update,
        messages,
        peers,
        coordinator_peer_id: coord,
        pending_requests,
        blocked_peers,
    })
}

#[tauri::command]
async fn save_profile(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    name: String,
    color: String,
) -> Result<UserProfile, String> {
    let clean = name.trim();
    if clean.is_empty() {
        return Err("Введите имя".to_string());
    }
    let node = ensure_node(&state, &app).await?;
    let existing = state.storage.get_profile().unwrap_or(None);
    let profile = UserProfile {
        id: node.local_peer_id.clone(),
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
    node.emit_peers_snapshot().await;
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
    let profile = state
        .storage
        .get_profile()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Сначала создайте профиль".to_string())?;
    let settings = state.storage.get_settings().unwrap_or_default();
    let node = ensure_node(&state, &app).await?;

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
        bootstrap_peers: vec![node.self_endpoint_info(&profile)],
        custom_relay_url: custom_relay,
        created_at: chrono::Utc::now().timestamp_millis(),
    };
    let _ = state.storage.clear_known_peers();
    state.storage.save_room(&room).map_err(|e| e.to_string())?;
    // Restart endpoint so it binds the new private room-derived ALPN
    let node = restart_node(&state, &app).await?;
    let mut updated_room = room;
    updated_room.bootstrap_peers = vec![node.self_endpoint_info(&profile)];
    state
        .storage
        .save_room(&updated_room)
        .map_err(|e| e.to_string())?;
    let invite = encode_invite(&updated_room, Some(node.self_endpoint_info(&profile)), &[])
        .map_err(|e| e.to_string())?;
    node.emit_peers_snapshot().await;
    Ok(serde_json::json!({ "room": updated_room, "inviteCode": invite }))
}

#[tauri::command]
async fn join_room_by_invite(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    invite_code: String,
) -> Result<serde_json::Value, String> {
    let profile = state
        .storage
        .get_profile()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Сначала создайте профиль".to_string())?;
    let room = decode_invite(&invite_code).map_err(|e| e.to_string())?;

    // If invite specifies a custom relay and user hasn't set one, adopt it automatically
    if let Some(ref relay) = room.custom_relay_url {
        let mut settings = state.storage.get_settings().unwrap_or_default();
        if settings.custom_relay_url.trim().is_empty() && !relay.trim().is_empty() {
            settings.custom_relay_url = relay.clone();
            let _ = state.storage.save_settings(&settings);
        }
    }

    state.storage.save_room(&room).map_err(|e| e.to_string())?;
    for p in &room.bootstrap_peers {
        let _ = state.storage.upsert_known_peer(p);
    }

    // Restart endpoint with this room's private derived ALPN
    let node = restart_node(&state, &app).await?;
    for bp in room.bootstrap_peers.clone() {
        let n = node.clone();
        tokio::spawn(async move {
            let _ = n.connect_to_peer(bp).await;
        });
    }

    let invite = encode_invite(
        &room,
        Some(node.self_endpoint_info(&profile)),
        &room.bootstrap_peers,
    )
    .map_err(|e| e.to_string())?;
    node.emit_peers_snapshot().await;

    let messages = state
        .storage
        .list_messages(&room.room_id, 300)
        .unwrap_or_default();

    Ok(serde_json::json!({
        "room": room,
        "inviteCode": invite,
        "messages": messages,
    }))
}

#[tauri::command]
async fn get_invite_code(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
) -> Result<String, String> {
    let room = state
        .storage
        .get_room()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Комната не создана".to_string())?;
    let profile = state
        .storage
        .get_profile()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Профиль не создан".to_string())?;
    let node = ensure_node(&state, &app).await?;
    let known = state.storage.list_known_peers().unwrap_or_default();
    encode_invite(&room, Some(node.self_endpoint_info(&profile)), &known)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn send_message(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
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
    let node = ensure_node(&state, &app).await?;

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
            source_peer_id: node.local_peer_id.clone(),
            local_path: Some(dest.to_string_lossy().to_string()),
            is_image,
            download_progress: None,
        });
    }

    let msg = ChatMessage {
        id: msg_id,
        room_id: room.room_id,
        author_id: node.local_peer_id.clone(),
        author_name: profile.name,
        author_color: profile.color,
        content: trimmed,
        reply_to_id,
        created_at: chrono::Utc::now().timestamp_millis(),
        attachments,
        reactions: vec![],
    };

    state
        .storage
        .insert_message(&msg)
        .map_err(|e| e.to_string())?;

    // Broadcast to connected friends without local filesystem paths
    let mut wire_msg = msg.clone();
    for att in &mut wire_msg.attachments {
        att.local_path = None;
    }
    node.broadcast(models::WireMessage::ChatMessage { message: wire_msg })
        .await;

    Ok(msg)
}

#[tauri::command]
async fn send_clipboard_image(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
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
        app,
        content,
        None,
        vec![tmp_path.to_string_lossy().to_string()],
    )
    .await
}

#[tauri::command]
async fn toggle_reaction(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    message_id: String,
    emoji: String,
    remove: bool,
) -> Result<ReactionInfo, String> {
    let profile = state
        .storage
        .get_profile()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Профиль не создан".to_string())?;
    let node = ensure_node(&state, &app).await?;
    let reaction = ReactionInfo {
        message_id,
        emoji,
        author_id: node.local_peer_id.clone(),
        author_name: profile.name,
        updated_at: chrono::Utc::now().timestamp_millis(),
        removed: remove,
    };
    state
        .storage
        .upsert_reaction(&reaction)
        .map_err(|e| e.to_string())?;
    node.broadcast(models::WireMessage::Reaction {
        reaction: reaction.clone(),
    })
    .await;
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
async fn download_attachment(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    attachment_id: String,
) -> Result<String, String> {
    let node = ensure_node(&state, &app).await?;
    let path = node
        .download_file_from_peers(&attachment_id)
        .await
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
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

#[tauri::command]
async fn send_rtc_signal(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    to_peer_id: String,
    payload: serde_json::Value,
) -> Result<(), String> {
    let node = ensure_node(&state, &app).await?;
    node.send_rtc_signal(&to_peer_id, payload)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_voice_state(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    in_voice: bool,
    muted: bool,
    deafened: bool,
    screen_sharing: bool,
) -> Result<(), String> {
    let node = ensure_node(&state, &app).await?;
    node.update_local_voice_state(in_voice, muted, deafened, screen_sharing)
        .await;
    Ok(())
}

#[tauri::command]
async fn save_settings(
    state: State<'_, Arc<AppState>>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    state
        .storage
        .save_settings(&settings)
        .map_err(|e| e.to_string())?;
    Ok(settings)
}

#[tauri::command]
async fn get_network_diagnostics(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
) -> Result<NetworkDiagnostics, String> {
    let node = ensure_node(&state, &app).await?;
    Ok(node.get_diagnostics().await)
}

#[tauri::command]
async fn reconnect_all_peers(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
) -> Result<(), String> {
    let node = ensure_node(&state, &app).await?;
    let mut list = state.storage.list_known_peers().unwrap_or_default();
    if let Some(room) = state.storage.get_room().unwrap_or(None) {
        for bp in room.bootstrap_peers {
            if !list.iter().any(|c| c.peer_id == bp.peer_id) {
                list.push(bp);
            }
        }
    }
    for p in list {
        if p.peer_id == node.local_peer_id {
            continue;
        }
        let n = node.clone();
        tokio::spawn(async move {
            let _ = n.connect_to_peer(p).await;
        });
    }
    Ok(())
}

#[tauri::command]
async fn check_for_updates(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
) -> Result<UpdateCheckResult, String> {
    let settings = state.storage.get_settings().unwrap_or_default();
    let node = ensure_node(&state, &app).await?;

    let mut fallback_reason: Option<String> = None;
    let mut p2p_checked = 0usize;

    // 1. P2P FIRST (if enabled)
    if settings.update_priority != "github_only" {
        let (checked, best) = node.find_best_p2p_update().await;
        p2p_checked = checked;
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
                p2p_checked_peers: checked,
                fallback_reason: None,
            });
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
                p2p_checked_peers: checked,
                fallback_reason: Some(if checked == 0 {
                    "Сейчас нет друзей в сети для проверки P2P-обновлений".to_string()
                } else {
                    "У друзей в сети нет более новой версии".to_string()
                }),
            });
        }
        fallback_reason = Some(if checked == 0 {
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
async fn download_and_install_update(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    info: UpdateCheckResult,
) -> Result<(), String> {
    let version = info
        .latest_version
        .clone()
        .ok_or_else(|| "Не указана версия".to_string())?;
    let file_name = info
        .file_name
        .clone()
        .unwrap_or_else(|| format!("MyDiscord_{version}_x64-setup.exe"));
    let notes = info.release_notes.clone().unwrap_or_default();
    let expected_sha = info.sha256.clone().unwrap_or_default();

    let node = ensure_node(&state, &app).await?;
    let mut downloaded_path = None;
    let mut last_error: Option<String> = None;

    // Try P2P first if available
    if info.source.as_deref() == Some("p2p") {
        if let Some(peer_id) = &info.source_peer_id {
            match node
                .download_update_from_peer(peer_id, &version, &expected_sha, &file_name, &notes)
                .await
            {
                Ok(p) => downloaded_path = Some(p),
                Err(p2p_err) => {
                    last_error = Some(format!("P2P: {p2p_err}"));
                    // Fallback to GitHub automatically if P2P transfer broke
                    let settings = state.storage.get_settings().unwrap_or_default();
                    if settings.update_priority != "p2p_only" {
                        let _ = app.emit(
                            "update-fallback",
                            serde_json::json!({ "reason": p2p_err.to_string() }),
                        );
                        match updater::check_github_release(&settings.github_repo).await {
                            Ok(gh) => {
                                if let Some(url) = gh.download_url {
                                    let app_c = app.clone();
                                    let p = updater::download_github_update(
                                        state.storage.clone(),
                                        &url,
                                        gh.file_name.as_deref().unwrap_or(&file_name),
                                        gh.sha256.as_deref(),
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
                                    .map_err(|e| format!("P2P: {p2p_err} | GitHub: {e}"))?;
                                    downloaded_path = Some(p);
                                } else {
                                    last_error = Some(format!("P2P: {p2p_err} | На GitHub ещё нет релиза v{version}"));
                                }
                            }
                            Err(gh_err) => {
                                last_error = Some(format!("P2P: {p2p_err} | GitHub: {gh_err}"));
                            }
                        }
                    } else {
                        return Err(p2p_err.to_string());
                    }
                }
            }
        }
    } else if let Some(url) = &info.download_url {
        let app_c = app.clone();
        let p = updater::download_github_update(
            state.storage.clone(),
            url,
            &file_name,
            if expected_sha.is_empty() {
                None
            } else {
                Some(&expected_sha)
            },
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
        downloaded_path = Some(p);
    }

    let installer_path = downloaded_path
        .ok_or_else(|| last_error.unwrap_or_else(|| "Не удалось скачать обновление".to_string()))?;
    updater::launch_installer_and_exit(&installer_path).map_err(|e| e.to_string())?;
    node.shutdown().await;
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
) -> Result<models::LocalUpdateArtifact, String> {
    let art = updater::register_local_installer(&state.storage, Path::new(&file_path), version, notes)
        .map_err(|e| e.to_string())?;
    if let Some(node) = state.node.read().await.clone() {
        node.broadcast(models::WireMessage::UpdateOfferBroadcast {
            offer: updater::artifact_to_offer(&art),
        })
        .await;
    }
    let _ = app.emit("local-update-changed", &art);
    Ok(art)
}

#[tauri::command]
async fn resolve_pending_peer(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    peer_id: String,
    action: String,
) -> Result<bool, String> {
    let node = ensure_node(&state, &app).await?;
    Ok(node.resolve_pending_request(&peer_id, &action).await)
}

#[tauri::command]
async fn block_peer(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    peer_id: String,
    name: String,
) -> Result<Vec<models::BlockedPeer>, String> {
    let node = ensure_node(&state, &app).await?;
    node.block_and_disconnect_peer(&peer_id, &name).await;
    let list = state.storage.list_blocked_peers().unwrap_or_default();
    let _ = app.emit("blocked-peers-updated", &list);
    Ok(list)
}

#[tauri::command]
async fn unblock_peer(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    peer_id: String,
) -> Result<Vec<models::BlockedPeer>, String> {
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
) -> Result<Vec<models::BlockedPeer>, String> {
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
    let profile = state
        .storage
        .get_profile()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Профиль не создан".to_string())?;

    let mut secret_bytes = [0u8; 24];
    rand::fill(&mut secret_bytes);
    room.secret = hex::encode(secret_bytes);
    state.storage.save_room(&room).map_err(|e| e.to_string())?;

    // Restart endpoint so old ALPN & old invite codes immediately stop working
    let node = restart_node(&state, &app).await?;
    let known = state.storage.list_known_peers().unwrap_or_default();
    let invite = encode_invite(&room, Some(node.self_endpoint_info(&profile)), &known)
        .map_err(|e| e.to_string())?;
    node.emit_peers_snapshot().await;
    Ok(serde_json::json!({ "room": room, "inviteCode": invite }))
}

#[tauri::command]
async fn reveal_in_folder(path: String) -> Result<(), String> {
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
async fn open_file_default(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", &path])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let storage = Arc::new(storage::Storage::open().expect("Failed to initialize SQLite storage"));
    let app_state = Arc::new(AppState {
        storage,
        node: RwLock::new(None),
    });

    let state_for_exit = app_state.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            get_bootstrap_state,
            save_profile,
            create_room,
            join_room_by_invite,
            get_invite_code,
            send_message,
            send_clipboard_image,
            toggle_reaction,
            search_messages,
            download_attachment,
            read_image_data_url,
            send_rtc_signal,
            set_voice_state,
            save_settings,
            get_network_diagnostics,
            reconnect_all_peers,
            check_for_updates,
            download_and_install_update,
            register_local_update_installer,
            resolve_pending_peer,
            block_peer,
            unblock_peer,
            list_blocked_peers,
            rotate_room_secret,
            reveal_in_folder,
            open_file_default,
        ])
        .on_window_event({
            let exiting = Arc::new(std::sync::atomic::AtomicBool::new(false));
            move |window, event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    if !exiting.swap(true, std::sync::atomic::Ordering::SeqCst) {
                        api.prevent_close();
                        let st = state_for_exit.clone();
                        let win = window.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Some(node) = st.node.read().await.clone() {
                                let _ = tokio::time::timeout(
                                    std::time::Duration::from_millis(600),
                                    node.shutdown(),
                                )
                                .await;
                            }
                            let _ = win.close();
                        });
                    }
                }
            }
        })
        .setup(|app| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_title(&format!("MyDiscord v{APP_VERSION}"));
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running MyDiscord");
}
