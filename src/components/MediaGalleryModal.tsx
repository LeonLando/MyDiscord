import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Download, ExternalLink, File as FileIcon, Film, FolderOpen, Image as ImageIcon, Lock, X } from "lucide-react";
import { formatFileSize, formatTime, type AttachmentInfo, type ChatMessage } from "../types";

interface MediaGalleryModalProps {
  messages: ChatMessage[];
  downloadProgress: Record<string, number>;
  onDownload: (att: AttachmentInfo) => void;
  onJumpToMessage: (messageId: string) => void;
  onToggleKeepForever?: (attachmentId: string, keep: boolean) => void;
  onClose: () => void;
}

type GalleryTab = "images" | "videos" | "files";

function isVideoAtt(att: AttachmentInfo): boolean {
  return att.mimeType.startsWith("video/") || /\.(mp4|webm|mov|mkv)$/i.test(att.fileName);
}

function ImageThumb({ att }: { att: AttachmentInfo }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (att.localPath) {
      invoke<string | null>("read_image_data_url", { attachmentId: att.id })
        .then(setUrl)
        .catch(() => {});
    }
  }, [att.id, att.localPath]);
  if (!url) {
    return (
      <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: 11 }}>
        <ImageIcon size={22} />
      </div>
    );
  }
  return <img src={url} alt={att.fileName} style={{ width: "100%", height: "100%", objectFit: "cover" }} />;
}

export function MediaGalleryModal({
  messages,
  downloadProgress,
  onDownload,
  onJumpToMessage,
  onToggleKeepForever,
  onClose,
}: MediaGalleryModalProps) {
  const [tab, setTab] = useState<GalleryTab>("images");
  const [ctx, setCtx] = useState<{ att: AttachmentInfo; x: number; y: number } | null>(null);

  const items: Array<{ att: AttachmentInfo; msg: ChatMessage }> = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.deleted) continue;
    for (const att of m.attachments) {
      items.push({ att, msg: m });
    }
  }

  const images = items.filter((x) => x.att.isImage);
  const videos = items.filter((x) => !x.att.isImage && isVideoAtt(x.att));
  const files = items.filter((x) => !x.att.isImage && !isVideoAtt(x.att));

  return (
    <div className="modal-backdrop" onClick={() => { setCtx(null); onClose(); }}>
      <div className="modal-card wide" style={{ maxWidth: 760 }} onClick={(e) => { setCtx(null); e.stopPropagation(); }}>
        <div className="modal-header">
          <h2>Медиа и файлы комнаты</h2>
          <button className="icon-btn" onClick={onClose} title="Закрыть">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 12, maxHeight: "72vh", overflowY: "auto" }}>
          <div className="tabs-row" style={{ marginBottom: 0 }}>
            <button className={`tab-btn ${tab === "images" ? "active" : ""}`} onClick={() => setTab("images")}>
              <ImageIcon size={14} style={{ marginRight: 5, verticalAlign: -2 }} />
              Фото ({images.length})
            </button>
            <button className={`tab-btn ${tab === "videos" ? "active" : ""}`} onClick={() => setTab("videos")}>
              <Film size={14} style={{ marginRight: 5, verticalAlign: -2 }} />
              Видео ({videos.length})
            </button>
            <button className={`tab-btn ${tab === "files" ? "active" : ""}`} onClick={() => setTab("files")}>
              <FileIcon size={14} style={{ marginRight: 5, verticalAlign: -2 }} />
              Файлы ({files.length})
            </button>
          </div>

          {tab === "images" && (
            images.length === 0 ? (
              <div style={{ color: "var(--text-muted)", fontSize: 13, padding: 16 }}>Пока нет фотографий.</div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", gap: 8 }}>
                {images.map(({ att, msg }) => (
                  <div
                    key={att.id}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setCtx({ att, x: e.clientX, y: e.clientY });
                    }}
                    onClick={() => {
                      if (att.localPath) {
                        onJumpToMessage(msg.id);
                        onClose();
                      } else {
                        onDownload(att);
                      }
                    }}
                    title={`${att.fileName} • ${msg.authorName} (ПКМ — меню)`}
                    style={{
                      height: 124,
                      borderRadius: 8,
                      overflow: "hidden",
                      background: "var(--bg-tertiary)",
                      border: "1px solid var(--border)",
                      cursor: "pointer",
                      position: "relative",
                    }}
                  >
                    <ImageThumb att={att} />
                    {att.keepForever && (
                      <div style={{ position: "absolute", top: 4, right: 4, background: "rgba(0,0,0,0.68)", padding: "3px 5px", borderRadius: 99, color: "#f0b232", display: "flex" }}>
                        <Lock size={11} />
                      </div>
                    )}
                    {!att.localPath && (
                      <div style={{ position: "absolute", bottom: 4, right: 4, background: "rgba(0,0,0,0.65)", padding: "2px 6px", borderRadius: 4, fontSize: 10.5 }}>
                        <Download size={11} />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )
          )}

          {(tab === "videos" || tab === "files") && (
            (tab === "videos" ? videos : files).length === 0 ? (
              <div style={{ color: "var(--text-muted)", fontSize: 13, padding: 16 }}>
                {tab === "videos" ? "Пока нет видео." : "Пока нет файлов."}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {(tab === "videos" ? videos : files).map(({ att, msg }) => {
                  const prog = downloadProgress[att.id];
                  return (
                    <div
                      key={att.id}
                      className="file-card"
                      style={{ maxWidth: "100%" }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setCtx({ att, x: e.clientX, y: e.clientY });
                      }}
                    >
                      <div className="file-card-icon">
                        {tab === "videos" ? <Film size={18} /> : <FileIcon size={18} />}
                      </div>
                      <div className="file-card-meta">
                        <div className="file-card-name" title={att.fileName} style={{ display: "flex", alignItems: "center", gap: 5 }}>
                          {att.keepForever && <Lock size={12} color="#f0b232" />}
                          <span>{att.fileName}</span>
                        </div>
                        <div className="file-card-size">
                          {formatFileSize(att.fileSize)} • {msg.authorName} • {formatTime(msg.createdAt)}
                          {prog !== undefined && prog < 100 && ` • ${Math.round(prog)}%`}
                        </div>
                      </div>
                      {att.localPath ? (
                        <div style={{ display: "flex", gap: 2 }}>
                          <button className="icon-btn" title="Открыть" onClick={() => invoke("open_file_default", { path: att.localPath }).catch(() => {})}>
                            <ExternalLink size={15} />
                          </button>
                          <button className="icon-btn" title="Показать в папке" onClick={() => invoke("reveal_in_folder", { path: att.localPath }).catch(() => {})}>
                            <FolderOpen size={15} />
                          </button>
                        </div>
                      ) : (
                        <button className="btn btn-secondary" style={{ padding: "5px 10px", fontSize: 12 }} onClick={() => onDownload(att)}>
                          <Download size={14} /> Скачать
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )
          )}
        </div>
      </div>
      {ctx && onToggleKeepForever && (
        <div
          className="room-ctx-menu"
          style={{ left: Math.min(window.innerWidth - 224, ctx.x), top: Math.min(window.innerHeight - 100, ctx.y) }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            className="room-ctx-item"
            onClick={() => {
              onToggleKeepForever(ctx.att.id, !ctx.att.keepForever);
              setCtx(null);
            }}
          >
            <Lock size={14} color={ctx.att.keepForever ? "#f0b232" : undefined} />
            {ctx.att.keepForever ? "Убрать «Хранить всегда»" : "Хранить всегда (не удалять)"}
          </button>
        </div>
      )}
    </div>
  );
}
