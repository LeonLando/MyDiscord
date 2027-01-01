use crate::models::{
    AppSettings, AttachmentInfo, BlockedPeer, ChatMessage, PeerEndpointInfo, ReactionInfo,
    RoomConfig, UserProfile,
};
use anyhow::{Context, Result};
use directories::ProjectDirs;
use rusqlite::{params, Connection};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct Storage {
    conn: Mutex<Connection>,
    pub files_dir: PathBuf,
    pub updates_dir: PathBuf,
}

impl Storage {
    pub fn open() -> Result<Self> {
        let proj = ProjectDirs::from("com", "leonlando", "MyDiscord")
            .context("Failed to resolve application data directory")?;
        let data_dir = proj.data_local_dir().to_path_buf();
        let files_dir = data_dir.join("files");
        let updates_dir = data_dir.join("updates");

        std::fs::create_dir_all(&data_dir)?;
        std::fs::create_dir_all(&files_dir)?;
        std::fs::create_dir_all(&updates_dir)?;

        let db_path = data_dir.join("mydiscord.db");
        let conn = Connection::open(db_path)?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")?;

        let storage = Self {
            conn: Mutex::new(conn),
            files_dir,
            updates_dir,
        };
        storage.init_schema()?;
        Ok(storage)
    }

    fn init_schema(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS kv (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS known_peers (
                peer_id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                relay_url TEXT,
                direct_addrs_json TEXT NOT NULL,
                last_seen_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY,
                room_id TEXT NOT NULL,
                author_id TEXT NOT NULL,
                author_name TEXT NOT NULL,
                author_color TEXT NOT NULL,
                content TEXT NOT NULL,
                reply_to_id TEXT,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_messages_room_time ON messages(room_id, created_at);

            CREATE TABLE IF NOT EXISTS attachments (
                id TEXT PRIMARY KEY,
                message_id TEXT NOT NULL,
                file_name TEXT NOT NULL,
                file_size INTEGER NOT NULL,
                mime_type TEXT NOT NULL,
                sha256 TEXT NOT NULL,
                source_peer_id TEXT NOT NULL,
                local_path TEXT,
                is_image INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS reactions (
                message_id TEXT NOT NULL,
                emoji TEXT NOT NULL,
                author_id TEXT NOT NULL,
                author_name TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                removed INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(message_id, emoji, author_id)
            );

            CREATE TABLE IF NOT EXISTS blocked_peers (
                peer_id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                blocked_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS room_trusted_peers (
                room_id TEXT NOT NULL,
                peer_id TEXT NOT NULL,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                approved_at INTEGER NOT NULL,
                PRIMARY KEY(room_id, peer_id)
            );

            CREATE TABLE IF NOT EXISTS peer_pubkeys (
                peer_id TEXT PRIMARY KEY,
                pub_key TEXT NOT NULL,
                first_seen_at INTEGER NOT NULL
            );
            "#,
        )?;
        // Idempotent column migrations for edit/delete/pin/delivery tracking & keep_forever
        let _ = conn.execute("ALTER TABLE messages ADD COLUMN edited_at INTEGER", []);
        let _ = conn.execute("ALTER TABLE messages ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0", []);
        let _ = conn.execute("ALTER TABLE messages ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0", []);
        let _ = conn.execute("ALTER TABLE messages ADD COLUMN delivered INTEGER NOT NULL DEFAULT 0", []);
        let _ = conn.execute("ALTER TABLE attachments ADD COLUMN keep_forever INTEGER NOT NULL DEFAULT 0", []);

        // One-time migration: copy existing known_peers into active room's trusted list
        let trusted_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM room_trusted_peers", [], |r| r.get(0))
            .unwrap_or(0);
        if trusted_count == 0 {
            if let Ok(room_json) = conn.query_row("SELECT value FROM kv WHERE key = 'room'", [], |r| r.get::<_, String>(0)) {
                if let Ok(room) = serde_json::from_str::<RoomConfig>(&room_json) {
                    let now = chrono::Utc::now().timestamp_millis();
                    let _ = conn.execute(
                        "INSERT OR IGNORE INTO room_trusted_peers(room_id, peer_id, name, color, approved_at) SELECT ?1, peer_id, name, color, ?2 FROM known_peers",
                        params![room.room_id, now],
                    );
                }
            }
        }
        Ok(())
    }

    // ---- KV helpers ----
    fn get_kv(&self, key: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT value FROM kv WHERE key = ?1")?;
        let mut rows = stmt.query(params![key])?;
        if let Some(row) = rows.next()? {
            Ok(Some(row.get(0)?))
        } else {
            Ok(None)
        }
    }

    fn set_kv(&self, key: &str, value: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO kv(key, value) VALUES(?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn load_or_create_secret_key(&self) -> Result<[u8; 32]> {
        if let Some(hex_key) = self.get_kv("iroh_secret_key")? {
            if let Ok(bytes) = hex::decode(hex_key.trim()) {
                if bytes.len() == 32 {
                    let mut arr = [0u8; 32];
                    arr.copy_from_slice(&bytes);
                    return Ok(arr);
                }
            }
        }
        let mut arr = [0u8; 32];
        rand::fill(&mut arr);
        self.set_kv("iroh_secret_key", &hex::encode(arr))?;
        Ok(arr)
    }

    pub fn get_profile(&self) -> Result<Option<UserProfile>> {
        match self.get_kv("profile")? {
            Some(s) => Ok(Some(serde_json::from_str(&s)?)),
            None => Ok(None),
        }
    }

    pub fn save_profile(&self, profile: &UserProfile) -> Result<()> {
        self.set_kv("profile", &serde_json::to_string(profile)?)
    }

    pub fn get_room(&self) -> Result<Option<RoomConfig>> {
        match self.get_kv("room")? {
            Some(s) => Ok(Some(serde_json::from_str(&s)?)),
            None => Ok(None),
        }
    }

    pub fn list_rooms(&self) -> Result<Vec<RoomConfig>> {
        let mut rooms: Vec<RoomConfig> = match self.get_kv("rooms")? {
            Some(s) => serde_json::from_str(&s).unwrap_or_default(),
            None => vec![],
        };
        if let Some(active) = self.get_room()? {
            if !rooms.iter().any(|r| r.room_id == active.room_id) {
                rooms.push(active);
                let _ = self.set_kv("rooms", &serde_json::to_string(&rooms)?);
            }
        }
        Ok(rooms)
    }

    pub fn upsert_room(&self, room: &RoomConfig) -> Result<Vec<RoomConfig>> {
        let mut rooms: Vec<RoomConfig> = match self.get_kv("rooms")? {
            Some(s) => serde_json::from_str(&s).unwrap_or_default(),
            None => vec![],
        };
        if let Some(existing) = rooms.iter_mut().find(|r| r.room_id == room.room_id) {
            *existing = room.clone();
        } else {
            rooms.push(room.clone());
        }
        self.set_kv("rooms", &serde_json::to_string(&rooms)?)?;
        Ok(rooms)
    }

    pub fn remove_room_entry(&self, room_id: &str) -> Result<Vec<RoomConfig>> {
        let mut rooms = self.list_rooms()?;
        rooms.retain(|r| r.room_id != room_id);
        self.set_kv("rooms", &serde_json::to_string(&rooms)?)?;
        Ok(rooms)
    }

    pub fn clear_active_room(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM kv WHERE key = 'room'", [])?;
        Ok(())
    }

    pub fn save_room(&self, room: &RoomConfig) -> Result<()> {
        self.set_kv("room", &serde_json::to_string(room)?)?;
        let _ = self.upsert_room(room);
        Ok(())
    }

    pub fn get_settings(&self) -> Result<AppSettings> {
        match self.get_kv("settings")? {
            Some(s) => Ok(serde_json::from_str(&s).unwrap_or_default()),
            None => Ok(AppSettings::default()),
        }
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<()> {
        self.set_kv("settings", &serde_json::to_string(settings)?)
    }

    // ---- Known peers ----
    pub fn upsert_known_peer(&self, peer: &PeerEndpointInfo) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let addrs_json = serde_json::to_string(&peer.direct_addrs)?;
        conn.execute(
            r#"
            INSERT INTO known_peers(peer_id, name, color, relay_url, direct_addrs_json, last_seen_at)
            VALUES(?1, ?2, ?3, ?4, ?5, ?6)
            ON CONFLICT(peer_id) DO UPDATE SET
                name = excluded.name,
                color = excluded.color,
                relay_url = COALESCE(excluded.relay_url, known_peers.relay_url),
                direct_addrs_json = CASE
                    WHEN excluded.direct_addrs_json != '[]' THEN excluded.direct_addrs_json
                    ELSE known_peers.direct_addrs_json
                END,
                last_seen_at = MAX(known_peers.last_seen_at, excluded.last_seen_at)
            "#,
            params![
                peer.peer_id,
                peer.name,
                peer.color,
                peer.relay_url,
                addrs_json,
                peer.last_seen_at
            ],
        )?;
        Ok(())
    }

    pub fn list_known_peers(&self) -> Result<Vec<PeerEndpointInfo>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT peer_id, name, color, relay_url, direct_addrs_json, last_seen_at FROM known_peers ORDER BY last_seen_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            let addrs_json: String = row.get(4)?;
            let direct_addrs: Vec<String> =
                serde_json::from_str(&addrs_json).unwrap_or_default();
            Ok(PeerEndpointInfo {
                peer_id: row.get(0)?,
                name: row.get(1)?,
                color: row.get(2)?,
                relay_url: row.get(3)?,
                direct_addrs,
                last_seen_at: row.get(5)?,
            })
        })?;
        let mut list = Vec::new();
        for r in rows {
            list.push(r?);
        }
        Ok(list)
    }

    pub fn load_or_create_ed25519_key(&self) -> Result<[u8; 32]> {
        if let Some(hex_key) = self.get_kv("ed25519_signing_key")? {
            if let Ok(bytes) = hex::decode(hex_key.trim()) {
                if bytes.len() == 32 {
                    let mut arr = [0u8; 32];
                    arr.copy_from_slice(&bytes);
                    return Ok(arr);
                }
            }
        }
        let mut arr = [0u8; 32];
        rand::fill(&mut arr);
        self.set_kv("ed25519_signing_key", &hex::encode(arr))?;
        Ok(arr)
    }

    /// Trust-On-First-Use (TOFU) public key pinning.
    /// Returns true if key matches existing pin or was freshly pinned; false on key mismatch (spoof attempt!).
    pub fn verify_or_pin_peer_pubkey(&self, peer_id: &str, pub_key_hex: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        let existing: Option<String> = conn
            .query_row(
                "SELECT pub_key FROM peer_pubkeys WHERE peer_id = ?1",
                params![peer_id],
                |r| r.get(0),
            )
            .ok();
        match existing {
            Some(pinned) => pinned.eq_ignore_ascii_case(pub_key_hex),
            None => {
                let now = chrono::Utc::now().timestamp_millis();
                conn.execute(
                    "INSERT OR IGNORE INTO peer_pubkeys(peer_id, pub_key, first_seen_at) VALUES(?1, ?2, ?3)",
                    params![peer_id, pub_key_hex, now],
                )
                .is_ok()
            }
        }
    }

    pub fn clear_peer_pubkey(&self, peer_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM peer_pubkeys WHERE peer_id = ?1", params![peer_id])?;
        Ok(())
    }

    pub fn is_path_inside_storage(&self, target: &Path) -> bool {
        let Ok(canon_target) = std::fs::canonicalize(target) else {
            return false;
        };
        for base in [&self.files_dir, &self.updates_dir] {
            if let Ok(canon_base) = std::fs::canonicalize(base) {
                if canon_target.starts_with(&canon_base) {
                    return true;
                }
            }
        }
        false
    }

    pub fn upsert_trusted_peer_in_room(
        &self,
        room_id: &str,
        peer_id: &str,
        name: &str,
        color: &str,
    ) -> Result<()> {
        let now = chrono::Utc::now().timestamp_millis();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT INTO room_trusted_peers(room_id, peer_id, name, color, approved_at)
            VALUES(?1, ?2, ?3, ?4, ?5)
            ON CONFLICT(room_id, peer_id) DO UPDATE SET
                name = excluded.name,
                color = excluded.color
            "#,
            params![room_id, peer_id, name, color, now],
        )?;
        Ok(())
    }

    pub fn is_peer_trusted_in_room(&self, room_id: &str, peer_id: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(
            "SELECT 1 FROM room_trusted_peers WHERE room_id = ?1 AND peer_id = ?2 LIMIT 1",
        ) {
            Ok(s) => s,
            Err(_) => return false,
        };
        stmt.exists(params![room_id, peer_id]).unwrap_or(false)
    }

    pub fn list_trusted_peers_in_room(&self, room_id: &str) -> Result<Vec<PeerEndpointInfo>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT peer_id, name, color, approved_at FROM room_trusted_peers WHERE room_id = ?1 ORDER BY approved_at DESC",
        )?;
        let rows = stmt.query_map(params![room_id], |row| {
            Ok(PeerEndpointInfo {
                peer_id: row.get(0)?,
                name: row.get(1)?,
                color: row.get(2)?,
                relay_url: None,
                direct_addrs: vec![],
                last_seen_at: row.get(3)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    // ---- Blocked peers ----
    pub fn block_peer(&self, peer_id: &str, name: &str) -> Result<()> {
        let now = chrono::Utc::now().timestamp_millis();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT INTO blocked_peers(peer_id, name, blocked_at)
            VALUES(?1, ?2, ?3)
            ON CONFLICT(peer_id) DO UPDATE SET name = excluded.name, blocked_at = excluded.blocked_at
            "#,
            params![peer_id, name, now],
        )?;
        conn.execute("DELETE FROM known_peers WHERE peer_id = ?1", params![peer_id])?;
        conn.execute("DELETE FROM room_trusted_peers WHERE peer_id = ?1", params![peer_id])?;
        Ok(())
    }

    pub fn unblock_peer(&self, peer_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM blocked_peers WHERE peer_id = ?1", params![peer_id])?;
        Ok(())
    }

    pub fn is_peer_blocked(&self, peer_id: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare("SELECT 1 FROM blocked_peers WHERE peer_id = ?1 LIMIT 1") {
            Ok(s) => s,
            Err(_) => return false,
        };
        stmt.exists(params![peer_id]).unwrap_or(false)
    }

    pub fn list_blocked_peers(&self) -> Result<Vec<BlockedPeer>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT peer_id, name, blocked_at FROM blocked_peers ORDER BY blocked_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(BlockedPeer {
                peer_id: row.get(0)?,
                name: row.get(1)?,
                blocked_at: row.get(2)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    // ---- Messages & Attachments ----
    pub fn insert_message(&self, msg: &ChatMessage) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let changed = tx.execute(
            r#"
            INSERT OR IGNORE INTO messages(id, room_id, author_id, author_name, author_color, content, reply_to_id, created_at, edited_at, deleted, pinned, delivered)
            VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
            "#,
            params![
                msg.id,
                msg.room_id,
                msg.author_id,
                msg.author_name,
                msg.author_color,
                msg.content,
                msg.reply_to_id,
                msg.created_at,
                msg.edited_at,
                if msg.deleted { 1 } else { 0 },
                if msg.pinned { 1 } else { 0 },
                if msg.delivered { 1 } else { 0 }
            ],
        )?;

        for att in &msg.attachments {
            tx.execute(
                r#"
                INSERT OR IGNORE INTO attachments(id, message_id, file_name, file_size, mime_type, sha256, source_peer_id, local_path, is_image)
                VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                "#,
                params![
                    att.id,
                    msg.id,
                    att.file_name,
                    att.file_size as i64,
                    att.mime_type,
                    att.sha256,
                    att.source_peer_id,
                    att.local_path,
                    if att.is_image { 1 } else { 0 }
                ],
            )?;
        }

        for r in &msg.reactions {
            tx.execute(
                r#"
                INSERT INTO reactions(message_id, emoji, author_id, author_name, updated_at, removed)
                VALUES(?1, ?2, ?3, ?4, ?5, ?6)
                ON CONFLICT(message_id, emoji, author_id) DO UPDATE SET
                    author_name = excluded.author_name,
                    updated_at = excluded.updated_at,
                    removed = excluded.removed
                WHERE excluded.updated_at >= reactions.updated_at
                "#,
                params![
                    r.message_id,
                    r.emoji,
                    r.author_id,
                    r.author_name,
                    r.updated_at,
                    if r.removed { 1 } else { 0 }
                ],
            )?;
        }

        tx.commit()?;
        Ok(changed > 0)
    }

    pub fn upsert_reaction(&self, r: &ReactionInfo) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            r#"
            INSERT INTO reactions(message_id, emoji, author_id, author_name, updated_at, removed)
            VALUES(?1, ?2, ?3, ?4, ?5, ?6)
            ON CONFLICT(message_id, emoji, author_id) DO UPDATE SET
                author_name = excluded.author_name,
                updated_at = excluded.updated_at,
                removed = excluded.removed
            WHERE excluded.updated_at > reactions.updated_at
            "#,
            params![
                r.message_id,
                r.emoji,
                r.author_id,
                r.author_name,
                r.updated_at,
                if r.removed { 1 } else { 0 }
            ],
        )?;
        Ok(changed > 0)
    }

    pub fn set_attachment_local_path(&self, attachment_id: &str, path: &Path) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE attachments SET local_path = ?1 WHERE id = ?2",
            params![path.to_string_lossy().to_string(), attachment_id],
        )?;
        Ok(())
    }

    pub fn get_attachment(&self, attachment_id: &str) -> Result<Option<AttachmentInfo>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, message_id, file_name, file_size, mime_type, sha256, source_peer_id, local_path, is_image, keep_forever FROM attachments WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![attachment_id])?;
        if let Some(row) = rows.next()? {
            Ok(Some(AttachmentInfo {
                id: row.get(0)?,
                message_id: row.get(1)?,
                file_name: row.get(2)?,
                file_size: row.get::<_, i64>(3)? as u64,
                mime_type: row.get(4)?,
                sha256: row.get(5)?,
                source_peer_id: row.get(6)?,
                local_path: row.get(7)?,
                is_image: row.get::<_, i64>(8)? != 0,
                download_progress: None,
                keep_forever: row.get::<_, i64>(9)? != 0,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn set_attachment_keep_forever(&self, attachment_id: &str, keep: bool) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE attachments SET keep_forever = ?1 WHERE id = ?2",
            params![if keep { 1 } else { 0 }, attachment_id],
        )?;
        Ok(())
    }

    pub fn get_storage_stats(&self) -> Result<crate::models::StorageStats> {
        let mut files_bytes = 0u64;
        let mut files_count = 0usize;
        let mut protected_bytes = 0u64;
        let mut protected_count = 0usize;
        {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn.prepare(
                "SELECT local_path, keep_forever FROM attachments WHERE local_path IS NOT NULL",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? != 0))
            })?;
            for row in rows {
                if let Ok((p, keep)) = row {
                    if let Ok(meta) = std::fs::metadata(&p) {
                        let len = meta.len();
                        files_bytes += len;
                        files_count += 1;
                        if keep {
                            protected_bytes += len;
                            protected_count += 1;
                        }
                    }
                }
            }
        }
        let mut updates_bytes = 0u64;
        let mut updates_count = 0usize;
        if let Ok(rd) = std::fs::read_dir(&self.updates_dir) {
            for entry in rd.flatten() {
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        updates_bytes += meta.len();
                        updates_count += 1;
                    }
                }
            }
        }
        Ok(crate::models::StorageStats {
            files_bytes,
            files_count,
            protected_bytes,
            protected_count,
            updates_bytes,
            updates_count,
        })
    }

    /// Removes old update installers/checksums, keeping only `keep_file_name` (+ local-update.json).
    pub fn cleanup_old_updates(&self, keep_file_name: Option<&str>) -> u64 {
        let mut freed = 0u64;
        let keep_name = keep_file_name.map(|s| s.to_string()).or_else(|| {
            let meta_path = self.updates_dir.join("local-update.json");
            let raw = std::fs::read_to_string(meta_path).ok()?;
            let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
            v.get("fileName").and_then(|x| x.as_str()).map(|s| s.to_string())
        });
        if let Ok(rd) = std::fs::read_dir(&self.updates_dir) {
            for entry in rd.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if name == "local-update.json" {
                    continue;
                }
                if let Some(ref k) = keep_name {
                    if name == k || name == format!("{k}.sha256") {
                        continue;
                    }
                }
                let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
                if std::fs::remove_file(&path).is_ok() {
                    freed += sz;
                }
            }
        }
        freed
    }

    /// Removes abandoned `.part` download files older than 24 hours.
    pub fn cleanup_stale_parts(&self) -> u64 {
        let mut freed = 0u64;
        let cutoff = std::time::SystemTime::now()
            .checked_sub(std::time::Duration::from_secs(24 * 3600))
            .unwrap_or(std::time::UNIX_EPOCH);
        for dir in [&self.files_dir, &self.updates_dir] {
            if let Ok(rd) = std::fs::read_dir(dir) {
                for entry in rd.flatten() {
                    let path = entry.path();
                    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
                    if !name.ends_with(".part") {
                        continue;
                    }
                    if let Ok(meta) = entry.metadata() {
                        let old = meta.modified().map(|m| m < cutoff).unwrap_or(false);
                        if old && std::fs::remove_file(&path).is_ok() {
                            freed += meta.len();
                        }
                    }
                }
            }
        }
        freed
    }

    /// Cleans non-protected downloaded media files (never touches `keep_forever = 1`).
    /// Message history stays intact so cleaned files can be re-downloaded over P2P anytime.
    pub fn cleanup_media_cache(&self, max_bytes: u64, max_days: u32, force_all: bool) -> u64 {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let cutoff_ms = if max_days > 0 {
            now_ms - (max_days as i64) * 24 * 3600 * 1000
        } else {
            0
        };
        let mut candidates: Vec<(String, String, i64, u64)> = Vec::new();
        let mut total_unprotected = 0u64;
        {
            let conn = self.conn.lock().unwrap();
            let mut stmt = match conn.prepare(
                r#"
                SELECT a.id, a.local_path, m.created_at
                FROM attachments a
                JOIN messages m ON m.id = a.message_id
                WHERE a.local_path IS NOT NULL AND a.keep_forever = 0
                ORDER BY m.created_at ASC
                "#,
            ) {
                Ok(s) => s,
                Err(_) => return 0,
            };
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
            }) {
                for row in rows.flatten() {
                    let len = std::fs::metadata(&row.1).map(|m| m.len()).unwrap_or(0);
                    total_unprotected += len;
                    candidates.push((row.0, row.1, row.2, len));
                }
            };
        }

        let mut freed = 0u64;
        let mut to_clear: Vec<String> = Vec::new();

        for (id, path, created_at, len) in candidates {
            let over_age = cutoff_ms > 0 && created_at < cutoff_ms;
            let over_size = max_bytes > 0 && (total_unprotected.saturating_sub(freed)) > max_bytes;
            if force_all || over_age || over_size {
                if std::fs::remove_file(&path).is_ok() || !Path::new(&path).exists() {
                    freed += len;
                    to_clear.push(id);
                }
            }
        }

        if !to_clear.is_empty() {
            let conn = self.conn.lock().unwrap();
            for id in to_clear {
                let _ = conn.execute(
                    "UPDATE attachments SET local_path = NULL WHERE id = ?1",
                    params![id],
                );
            }
        }
        freed
    }

    pub fn edit_message(
        &self,
        message_id: &str,
        author_id: &str,
        content: &str,
        edited_at: i64,
    ) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE messages SET content = ?1, edited_at = ?2 WHERE id = ?3 AND author_id = ?4 AND deleted = 0",
            params![content, edited_at, message_id, author_id],
        )?;
        Ok(changed > 0)
    }

    pub fn delete_message(&self, message_id: &str, author_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE messages SET content = '', deleted = 1, pinned = 0 WHERE id = ?1 AND author_id = ?2",
            params![message_id, author_id],
        )?;
        Ok(changed > 0)
    }

    pub fn pin_message(&self, message_id: &str, pinned: bool) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE messages SET pinned = ?1 WHERE id = ?2 AND deleted = 0",
            params![if pinned { 1 } else { 0 }, message_id],
        )?;
        Ok(changed > 0)
    }

    pub fn mark_message_delivered(&self, message_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE messages SET delivered = 1 WHERE id = ?1",
            params![message_id],
        )?;
        Ok(())
    }

    pub fn list_messages(&self, room_id: &str, limit: usize) -> Result<Vec<ChatMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            r#"
            SELECT id, room_id, author_id, author_name, author_color, content, reply_to_id, created_at, edited_at, deleted, pinned, delivered
            FROM messages
            WHERE room_id = ?1
            ORDER BY created_at DESC
            LIMIT ?2
            "#,
        )?;
        let rows = stmt.query_map(params![room_id, limit as i64], |row| {
            Ok(ChatMessage {
                id: row.get(0)?,
                room_id: row.get(1)?,
                author_id: row.get(2)?,
                author_name: row.get(3)?,
                author_color: row.get(4)?,
                content: row.get(5)?,
                reply_to_id: row.get(6)?,
                created_at: row.get(7)?,
                edited_at: row.get(8)?,
                deleted: row.get::<_, i64>(9)? != 0,
                pinned: row.get::<_, i64>(10)? != 0,
                delivered: row.get::<_, i64>(11)? != 0,
                attachments: Vec::new(),
                reactions: Vec::new(),
            })
        })?;
        let mut msgs: Vec<ChatMessage> = rows.collect::<std::result::Result<_, _>>()?;
        msgs.reverse();
        drop(stmt);

        if msgs.is_empty() {
            return Ok(msgs);
        }

        // Load attachments and reactions for this room
        let mut att_map: HashMap<String, Vec<AttachmentInfo>> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                r#"
                SELECT a.id, a.message_id, a.file_name, a.file_size, a.mime_type, a.sha256, a.source_peer_id, a.local_path, a.is_image, a.keep_forever
                FROM attachments a
                JOIN messages m ON m.id = a.message_id
                WHERE m.room_id = ?1
                "#,
            )?;
            let rows = stmt.query_map(params![room_id], |row| {
                let local_path: Option<String> = row.get(7)?;
                let verified_path = local_path.filter(|p| Path::new(p).exists());
                Ok(AttachmentInfo {
                    id: row.get(0)?,
                    message_id: row.get(1)?,
                    file_name: row.get(2)?,
                    file_size: row.get::<_, i64>(3)? as u64,
                    mime_type: row.get(4)?,
                    sha256: row.get(5)?,
                    source_peer_id: row.get(6)?,
                    local_path: verified_path,
                    is_image: row.get::<_, i64>(8)? != 0,
                    download_progress: None,
                    keep_forever: row.get::<_, i64>(9)? != 0,
                })
            })?;
            for r in rows {
                let att = r?;
                att_map.entry(att.message_id.clone()).or_default().push(att);
            }
        }

        let mut react_map: HashMap<String, Vec<ReactionInfo>> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                r#"
                SELECT r.message_id, r.emoji, r.author_id, r.author_name, r.updated_at, r.removed
                FROM reactions r
                JOIN messages m ON m.id = r.message_id
                WHERE m.room_id = ?1
                "#,
            )?;
            let rows = stmt.query_map(params![room_id], |row| {
                Ok(ReactionInfo {
                    message_id: row.get(0)?,
                    emoji: row.get(1)?,
                    author_id: row.get(2)?,
                    author_name: row.get(3)?,
                    updated_at: row.get(4)?,
                    removed: row.get::<_, i64>(5)? != 0,
                })
            })?;
            for r in rows {
                let react = r?;
                react_map
                    .entry(react.message_id.clone())
                    .or_default()
                    .push(react);
            }
        }

        for msg in &mut msgs {
            if let Some(atts) = att_map.remove(&msg.id) {
                msg.attachments = atts;
            }
            if let Some(rs) = react_map.remove(&msg.id) {
                msg.reactions = rs;
            }
        }

        Ok(msgs)
    }

    pub fn search_messages(&self, room_id: &str, query: &str, limit: usize) -> Result<Vec<ChatMessage>> {
        let q = format!("%{}%", query.trim().to_lowercase());
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            r#"
            SELECT DISTINCT m.id, m.room_id, m.author_id, m.author_name, m.author_color, m.content, m.reply_to_id, m.created_at, m.edited_at, m.deleted, m.pinned, m.delivered
            FROM messages m
            LEFT JOIN attachments a ON a.message_id = m.id
            WHERE m.room_id = ?1 AND m.deleted = 0
              AND (LOWER(m.content) LIKE ?2 OR LOWER(m.author_name) LIKE ?2 OR LOWER(COALESCE(a.file_name, '')) LIKE ?2)
            ORDER BY m.created_at DESC
            LIMIT ?3
            "#,
        )?;
        let rows = stmt.query_map(params![room_id, q, limit as i64], |row| {
            Ok(ChatMessage {
                id: row.get(0)?,
                room_id: row.get(1)?,
                author_id: row.get(2)?,
                author_name: row.get(3)?,
                author_color: row.get(4)?,
                content: row.get(5)?,
                reply_to_id: row.get(6)?,
                created_at: row.get(7)?,
                edited_at: row.get(8)?,
                deleted: row.get::<_, i64>(9)? != 0,
                pinned: row.get::<_, i64>(10)? != 0,
                delivered: row.get::<_, i64>(11)? != 0,
                attachments: Vec::new(),
                reactions: Vec::new(),
            })
        })?;
        let mut out: Vec<ChatMessage> = rows.collect::<std::result::Result<_, _>>()?;
        out.reverse();
        Ok(out)
    }

    pub fn list_message_ids(&self, room_id: &str, limit: usize) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id FROM messages WHERE room_id = ?1 ORDER BY created_at DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![room_id, limit as i64], |r| r.get(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn list_all_reactions(&self, room_id: &str) -> Result<Vec<ReactionInfo>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            r#"
            SELECT r.message_id, r.emoji, r.author_id, r.author_name, r.updated_at, r.removed
            FROM reactions r
            JOIN messages m ON m.id = r.message_id
            WHERE m.room_id = ?1
            "#,
        )?;
        let rows = stmt.query_map(params![room_id], |row| {
            Ok(ReactionInfo {
                message_id: row.get(0)?,
                emoji: row.get(1)?,
                author_id: row.get(2)?,
                author_name: row.get(3)?,
                updated_at: row.get(4)?,
                removed: row.get::<_, i64>(5)? != 0,
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn list_missing_messages(
        &self,
        room_id: &str,
        known_ids: &[String],
    ) -> Result<Vec<ChatMessage>> {
        let all = self.list_messages(room_id, 500)?;
        let known_set: std::collections::HashSet<&str> =
            known_ids.iter().map(|s| s.as_str()).collect();
        Ok(all
            .into_iter()
            .filter(|m| !known_set.contains(m.id.as_str()))
            .collect())
    }
}
