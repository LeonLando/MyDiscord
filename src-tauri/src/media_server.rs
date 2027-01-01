use crate::storage::Storage;
use std::path::Path;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub struct MediaServer {
    pub port: u16,
    pub token: String,
}

impl MediaServer {
    pub fn start(storage: Arc<Storage>) -> Self {
        let mut token_bytes = [0u8; 24];
        rand::fill(&mut token_bytes);
        let token = hex::encode(token_bytes);

        let std_listener = std::net::TcpListener::bind("127.0.0.1:0")
            .expect("Failed to bind local media server");
        std_listener
            .set_nonblocking(true)
            .expect("Failed to set nonblocking");
        let port = std_listener.local_addr().map(|a| a.port()).unwrap_or(0);

        let token_bg = token.clone();
        tauri::async_runtime::spawn(async move {
            let Ok(listener) = TcpListener::from_std(std_listener) else {
                return;
            };
            while let Ok((stream, _)) = listener.accept().await {
                let st = storage.clone();
                let tk = token_bg.clone();
                tokio::spawn(async move {
                    let _ = handle_conn(stream, st, tk).await;
                });
            }
        });

        Self { port, token }
    }

    pub fn url_for(&self, attachment_id: &str) -> String {
        format!("http://127.0.0.1:{}/media/{}/{}", self.port, self.token, attachment_id)
    }
}

async fn send_simple(stream: &mut TcpStream, status: &str, body: &str) -> std::io::Result<()> {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(resp.as_bytes()).await
}

async fn handle_conn(
    mut stream: TcpStream,
    storage: Arc<Storage>,
    expected_token: String,
) -> std::io::Result<()> {
    let mut header_buf = vec![0u8; 8192];
    let n = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        stream.read(&mut header_buf),
    )
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "timeout"))??;
    if n == 0 {
        return Ok(());
    }
    let req_str = String::from_utf8_lossy(&header_buf[..n]);
    let mut lines = req_str.lines();
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");
    if method != "GET" && method != "HEAD" {
        return send_simple(&mut stream, "405 Method Not Allowed", "method").await;
    }

    // Expected: /media/<token>/<attachment_id>
    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() != 3 || segs[0] != "media" || segs[1] != expected_token {
        return send_simple(&mut stream, "403 Forbidden", "forbidden").await;
    }
    let att_id = segs[2];
    if !att_id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return send_simple(&mut stream, "400 Bad Request", "bad id").await;
    }

    let att = match storage.get_attachment(att_id).ok().flatten() {
        Some(a) => a,
        None => return send_simple(&mut stream, "404 Not Found", "not found").await,
    };
    let Some(local_path) = att.local_path else {
        return send_simple(&mut stream, "404 Not Found", "missing file").await;
    };
    let file_path = Path::new(&local_path);
    if !storage.is_path_inside_storage(file_path) || !file_path.exists() {
        return send_simple(&mut stream, "403 Forbidden", "path denied").await;
    }

    let meta = tokio::fs::metadata(file_path).await?;
    let total = meta.len();
    if total == 0 {
        return send_simple(&mut stream, "404 Not Found", "empty").await;
    }

    let mime = if att.mime_type.is_empty() {
        "application/octet-stream".to_string()
    } else {
        att.mime_type
    };

    // Parse optional Range header: bytes=start-end
    let mut range_header: Option<(u64, u64)> = None;
    for line in lines {
        if let Some(val) = line.strip_prefix("Range:").or_else(|| line.strip_prefix("range:")) {
            if let Some(spec) = val.trim().strip_prefix("bytes=") {
                let mut bounds = spec.split('-');
                let s = bounds.next().unwrap_or("").trim();
                let e = bounds.next().unwrap_or("").trim();
                if let Ok(start) = s.parse::<u64>() {
                    let end = if e.is_empty() {
                        total - 1
                    } else {
                        e.parse::<u64>().unwrap_or(total - 1).min(total - 1)
                    };
                    if start <= end && start < total {
                        range_header = Some((start, end));
                    }
                }
            }
        }
    }

    let (status, start, end) = match range_header {
        Some((s, e)) => ("206 Partial Content", s, e),
        None => ("200 OK", 0, total - 1),
    };
    let content_len = end - start + 1;
    let headers = if range_header.is_some() {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {content_len}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
        )
    } else {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nAccept-Ranges: bytes\r\nContent-Length: {content_len}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
        )
    };
    stream.write_all(headers.as_bytes()).await?;
    if method == "HEAD" {
        return Ok(());
    }

    let mut file = tokio::fs::File::open(file_path).await?;
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let mut remaining = content_len;
    let mut buf = vec![0u8; 64 * 1024];
    while remaining > 0 {
        let to_read = remaining.min(buf.len() as u64) as usize;
        let read = file.read(&mut buf[..to_read]).await?;
        if read == 0 {
            break;
        }
        stream.write_all(&buf[..read]).await?;
        remaining -= read as u64;
    }
    Ok(())
}
