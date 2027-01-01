use crate::models::{LocalUpdateArtifact, UpdateCheckResult, UpdateOffer, APP_VERSION};
use crate::storage::Storage;
use anyhow::{anyhow, Context, Result};
use futures_util::StreamExt;
use semver::Version;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::AsyncWriteExt;

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    body: Option<String>,
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Deserialize)]
struct GitHubAsset {
    name: String,
    size: u64,
    browser_download_url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LatestMetaJson {
    version: String,
    file_name: String,
    sha256: Option<String>,
    // Tolerate either a string or an array of lines (older GH Actions PowerShell output)
    notes: Option<serde_json::Value>,
}

pub fn parse_version(v: &str) -> Option<Version> {
    let cleaned = v.trim().trim_start_matches(['v', 'V']);
    Version::parse(cleaned).ok()
}

pub fn is_newer_version(candidate: &str, current: &str) -> bool {
    match (parse_version(candidate), parse_version(current)) {
        (Some(c), Some(cur)) => c > cur,
        _ => false,
    }
}

pub fn compute_sha256_file(path: &Path) -> Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher)?;
    Ok(hex::encode(hasher.finalize()))
}

pub fn load_local_update_artifact(storage: &Storage) -> Option<LocalUpdateArtifact> {
    let meta_path = storage.updates_dir.join("local-update.json");
    if let Ok(raw) = std::fs::read_to_string(&meta_path) {
        if let Ok(artifact) = serde_json::from_str::<LocalUpdateArtifact>(&raw) {
            if Path::new(&artifact.local_path).exists() {
                return Some(artifact);
            }
        }
    }
    None
}

pub fn artifact_to_offer(artifact: &LocalUpdateArtifact) -> UpdateOffer {
    UpdateOffer {
        version: artifact.version.clone(),
        file_name: artifact.file_name.clone(),
        file_size: artifact.file_size,
        sha256: artifact.sha256.clone(),
        notes: artifact.notes.clone(),
    }
}

pub fn register_local_installer(
    storage: &Storage,
    source_path: &Path,
    version: String,
    notes: String,
) -> Result<LocalUpdateArtifact> {
    if !source_path.exists() {
        return Err(anyhow!("Файл установщика не найден"));
    }
    let file_name = source_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("MyDiscord-Setup.exe")
        .to_string();

    let dest = storage.updates_dir.join(&file_name);
    if source_path != dest {
        std::fs::copy(source_path, &dest)?;
    }
    let file_size = std::fs::metadata(&dest)?.len();
    let sha256 = compute_sha256_file(&dest)?;

    let artifact = LocalUpdateArtifact {
        version,
        file_name,
        file_size,
        sha256,
        local_path: dest.to_string_lossy().to_string(),
        notes,
    };
    let meta_path = storage.updates_dir.join("local-update.json");
    std::fs::write(meta_path, serde_json::to_string_pretty(&artifact)?)?;
    // Auto-cleanup older installers so data\updates never bloats on disk
    storage.cleanup_old_updates(Some(&artifact.file_name));
    Ok(artifact)
}

pub fn save_downloaded_update_metadata(
    storage: &Storage,
    path: &Path,
    version: &str,
    sha256: &str,
    notes: &str,
) -> Result<LocalUpdateArtifact> {
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("MyDiscord-Setup.exe")
        .to_string();
    let file_size = std::fs::metadata(path)?.len();
    let artifact = LocalUpdateArtifact {
        version: version.to_string(),
        file_name,
        file_size,
        sha256: sha256.to_string(),
        local_path: path.to_string_lossy().to_string(),
        notes: notes.to_string(),
    };
    let meta_path = storage.updates_dir.join("local-update.json");
    std::fs::write(meta_path, serde_json::to_string_pretty(&artifact)?)?;
    storage.cleanup_old_updates(Some(&artifact.file_name));
    Ok(artifact)
}

pub async fn check_github_release(repo: &str) -> Result<UpdateCheckResult> {
    let clean_repo = repo.trim().trim_matches('/');
    if clean_repo.is_empty() || !clean_repo.contains('/') {
        return Err(anyhow!("Некорректный адрес GitHub репозитория"));
    }

    let url = format!("https://api.github.com/repos/{clean_repo}/releases/latest");
    let client = reqwest::Client::builder()
        .user_agent(format!("MyDiscord/{APP_VERSION}"))
        .timeout(std::time::Duration::from_secs(12))
        .build()?;

    let resp = client.get(&url).send().await.context("Нет ответа от GitHub")?;
    if !resp.status().is_success() {
        return Err(anyhow!("GitHub вернул статус {}", resp.status()));
    }

    let release: GitHubRelease = resp.json().await.context("Ошибка разбора ответа GitHub")?;
    let latest_ver = release.tag_name.trim_start_matches(['v', 'V']).to_string();

    if !is_newer_version(&latest_ver, APP_VERSION) {
        return Ok(UpdateCheckResult {
            update_available: false,
            current_version: APP_VERSION.to_string(),
            latest_version: Some(latest_ver),
            source: Some("github".to_string()),
            source_peer_id: None,
            source_peer_name: None,
            download_url: None,
            file_name: None,
            file_size: None,
            sha256: None,
            release_notes: release.body,
            p2p_checked_peers: 0,
            fallback_reason: None,
        });
    }

    // Prefer latest-meta.json if present for exact filename & SHA-256
    let mut sha256: Option<String> = None;
    let mut preferred_name: Option<String> = None;
    let mut notes = release.body.clone().unwrap_or_default();

    if let Some(meta_asset) = release.assets.iter().find(|a| a.name == "latest-meta.json") {
        if let Ok(r) = client.get(&meta_asset.browser_download_url).send().await {
            if let Ok(meta) = r.json::<LatestMetaJson>().await {
                if parse_version(&meta.version).is_some() {
                    preferred_name = Some(meta.file_name);
                    sha256 = meta.sha256;
                    if let Some(n) = meta.notes {
                        let text = match n {
                            serde_json::Value::String(s) => s,
                            serde_json::Value::Array(arr) => arr
                                .into_iter()
                                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                                .collect::<Vec<_>>()
                                .join("\n"),
                            _ => String::new(),
                        };
                        if !text.trim().is_empty() {
                            notes = text.trim().to_string();
                        }
                    }
                }
            }
        }
    }

    let exe_asset = preferred_name
        .as_deref()
        .and_then(|n| release.assets.iter().find(|a| a.name == n))
        .or_else(|| {
            release
                .assets
                .iter()
                .find(|a| a.name.to_lowercase().ends_with(".exe"))
        })
        .ok_or_else(|| anyhow!("В релизе на GitHub не найден .exe установщик для Windows"))?;

    // Fallback: check companion .sha256 file if latest-meta.json didn't supply sha256
    if sha256.is_none() {
        let sha_name = format!("{}.sha256", exe_asset.name);
        if let Some(sha_asset) = release.assets.iter().find(|a| a.name == sha_name) {
            if let Ok(r) = client.get(&sha_asset.browser_download_url).send().await {
                if let Ok(txt) = r.text().await {
                    let first_tok = txt.split_whitespace().next().unwrap_or("").trim();
                    if first_tok.len() == 64 && first_tok.chars().all(|c| c.is_ascii_hexdigit()) {
                        sha256 = Some(first_tok.to_lowercase());
                    }
                }
            }
        }
    }

    Ok(UpdateCheckResult {
        update_available: true,
        current_version: APP_VERSION.to_string(),
        latest_version: Some(latest_ver),
        source: Some("github".to_string()),
        source_peer_id: None,
        source_peer_name: None,
        download_url: Some(exe_asset.browser_download_url.clone()),
        file_name: Some(exe_asset.name.clone()),
        file_size: Some(exe_asset.size),
        sha256,
        release_notes: Some(notes),
        p2p_checked_peers: 0,
        fallback_reason: None,
    })
}

pub async fn download_github_update<F>(
    storage: Arc<Storage>,
    url: &str,
    file_name: &str,
    expected_sha256: Option<&str>,
    version: &str,
    notes: &str,
    on_progress: F,
) -> Result<PathBuf>
where
    F: Fn(u64, u64) + Send + Sync,
{
    if !url.starts_with("https://github.com/")
        && !url.starts_with("https://objects.githubusercontent.com/")
    {
        return Err(anyhow!(
            "Недопустимый источник обновления (ожидается github.com)"
        ));
    }

    let expected_clean = expected_sha256
        .map(|s| s.trim())
        .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()))
        .ok_or_else(|| anyhow!("Отсутствует контрольная сумма SHA-256 для обновления"))?;

    let client = reqwest::Client::builder()
        .user_agent(format!("MyDiscord/{APP_VERSION}"))
        .timeout(std::time::Duration::from_secs(300))
        .build()?;

    let resp = client.get(url).send().await.context("Не удалось скачать с GitHub")?;
    if !resp.status().is_success() {
        return Err(anyhow!("Ошибка скачивания: HTTP {}", resp.status()));
    }

    let total = resp.content_length().unwrap_or(0);
    let safe_name = Path::new(file_name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("MyDiscord-Setup.exe");
    let dest = storage.updates_dir.join(safe_name);
    let tmp = storage.updates_dir.join(format!("{safe_name}.part"));

    let mut file = tokio::fs::File::create(&tmp).await?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut stream = resp.bytes_stream();

    while let Some(chunk) = stream.next().await {
        let bytes = chunk?;
        file.write_all(&bytes).await?;
        hasher.update(&bytes);
        received += bytes.len() as u64;
        on_progress(received, total);
    }
    file.flush().await?;
    drop(file);

    let actual_sha = hex::encode(hasher.finalize());
    if !actual_sha.eq_ignore_ascii_case(expected_clean) {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(anyhow!(
            "Контрольная сумма файла не совпала (файл повреждён)"
        ));
    }

    // Windows rename fails if dest already exists
    let _ = tokio::fs::remove_file(&dest).await;
    tokio::fs::rename(&tmp, &dest).await?;
    let _ = save_downloaded_update_metadata(&storage, &dest, version, &actual_sha, notes);
    Ok(dest)
}

pub fn launch_installer_and_exit(installer_path: &Path) -> Result<()> {
    if !installer_path.exists() {
        return Err(anyhow!("Файл установщика не найден"));
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        // NSIS /S installs silently and exits without relaunching the app.
        // Use PowerShell -EncodedCommand (UTF-16LE base64) so there is zero cmd.exe quote-escaping
        // bug (fixes: Windows не удается найти "\\") and works with spaces/Cyrillic in paths.
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine;
        let installer = installer_path.to_string_lossy().to_string();
        let fallback_exe = std::env::current_exe()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        let installed_exe = std::env::var("LOCALAPPDATA")
            .map(|base| PathBuf::from(base).join("MyDiscord").join("mydiscord.exe"))
            .ok()
            .filter(|p| p.exists())
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or(fallback_exe);
        let relaunch_target = installed_exe;

        let ps_escape = |s: &str| s.replace('\'', "''");
        let ps_script = format!(
            "Start-Sleep -Seconds 1; Start-Process -FilePath '{}' -ArgumentList '/S' -Wait; Start-Sleep -Seconds 1; Start-Process -FilePath '{}'",
            ps_escape(&installer),
            ps_escape(&relaunch_target)
        );
        let utf16: Vec<u8> = ps_script
            .encode_utf16()
            .flat_map(|c| c.to_le_bytes())
            .collect();
        let encoded = STANDARD.encode(&utf16);

        std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-EncodedCommand",
                &encoded,
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .context("Не удалось запустить установщик")?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::process::Command::new(installer_path)
            .spawn()
            .context("Не удалось запустить установщик")?;
    }
    Ok(())
}
