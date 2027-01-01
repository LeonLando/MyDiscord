import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  CheckCheck,
  CornerUpLeft,
  Download,
  ExternalLink,
  File as FileIcon,
  FolderOpen,
  Lock,
  Pencil,
  Pin,
  SmilePlus,
  Trash2,
} from "lucide-react";
import {
  formatFileSize,
  formatTime,
  QUICK_EMOJIS,
  type AttachmentInfo,
  type ChatMessage,
} from "../types";

interface MessageItemProps {
  message: ChatMessage;
  grouped: boolean;
  compact: boolean;
  localPeerId: string;
  replyTarget?: ChatMessage;
  highlightQuery?: string;
  isHighlighted?: boolean;
  downloadProgress: Record<string, number>;
  onReply: (msg: ChatMessage) => void;
  onJumpToMessage: (id: string) => void;
  onToggleReaction: (messageId: string, emoji: string, remove: boolean) => void;
  onDownloadAttachment: (att: AttachmentInfo) => void;
  onEditMessage?: (messageId: string, content: string) => void;
  onDeleteMessage?: (messageId: string) => void;
  onTogglePin?: (messageId: string, pinned: boolean) => void;
  onToggleKeepForever?: (attachmentId: string, keep: boolean) => void;
}

function renderSearchMatches(text: string, query?: string, keyPrefix = "") {
  const q = query?.trim();
  if (!q) return text;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${escaped})`, "gi"));
  return parts.map((part, i) =>
    part.toLowerCase() === q.toLowerCase() ? (
      <mark key={`${keyPrefix}m${i}`} className="search-hl">
        {part}
      </mark>
    ) : (
      part
    )
  );
}

function renderHighlighted(text: string, query?: string) {
  const urlRe = /(https?:\/\/[^\s<>]+)/gi;
  const parts = text.split(urlRe);
  return parts.map((part, i) => {
    if (/^https?:\/\//i.test(part)) {
      let cleanUrl = part;
      let trailing = "";
      while (/[.,;:!?'"\]]$/.test(cleanUrl)) {
        trailing = cleanUrl.slice(-1) + trailing;
        cleanUrl = cleanUrl.slice(0, -1);
      }
      while (cleanUrl.endsWith(")")) {
        const opens = (cleanUrl.match(/\(/g) || []).length;
        const closes = (cleanUrl.match(/\)/g) || []).length;
        if (closes > opens) {
          trailing = ")" + trailing;
          cleanUrl = cleanUrl.slice(0, -1);
        } else {
          break;
        }
      }
      return (
        <span key={`u${i}`}>
          <a
            href={cleanUrl}
            className="msg-link"
            title={`Открыть в браузере: ${cleanUrl}`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              invoke("open_external_url", { url: cleanUrl }).catch(() => {});
            }}
          >
            {renderSearchMatches(cleanUrl, query, `u${i}-`)}
          </a>
          {trailing ? renderSearchMatches(trailing, query, `t${i}-`) : null}
        </span>
      );
    }
    return <span key={`p${i}`}>{renderSearchMatches(part, query, `p${i}-`)}</span>;
  });
}

function AttachmentView({
  att,
  progress,
  onDownload,
  onToggleKeepForever,
}: {
  att: AttachmentInfo;
  progress?: number;
  onDownload: (att: AttachmentInfo) => void;
  onToggleKeepForever?: (attachmentId: string, keep: boolean) => void;
}) {
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [dangerOpen, setDangerOpen] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [inView, setInView] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const isVideo = att.mimeType.startsWith("video/") || /\.(mp4|webm|mov)$/i.test(att.fileName);
  const isDangerousFile = /\.(exe|msi|bat|cmd|ps1|vbs|vbe|js|jse|scr|reg|hta|pif|com)$/i.test(
    att.fileName
  );

  // Lazy-load media only when near the viewport to keep WebView2 RAM usage low
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || (!att.isImage && !isVideo)) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setInView(true);
        } else if (isVideo) {
          setInView(false);
        }
      },
      { rootMargin: "420px" }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [att.isImage, isVideo]);

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [ctxMenu]);

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu({ x: e.clientX, y: e.clientY });
  };

  useEffect(() => {
    if (!inView || !att.localPath) {
      if (isVideo && !inView) setVideoUrl(null);
      return;
    }
    if (att.isImage && !imgUrl) {
      invoke<string | null>("read_image_data_url", { attachmentId: att.id })
        .then((url) => setImgUrl(url))
        .catch(() => {});
    } else if (isVideo && !videoUrl) {
      // Stream locally over authenticated HTTP Range server (zero base64 RAM spike!)
      invoke<string | null>("get_media_stream_url", { attachmentId: att.id })
        .then((url) => setVideoUrl(url))
        .catch(() => {});
    }
  }, [inView, att.id, att.isImage, att.localPath, att.fileSize, isVideo, imgUrl, videoUrl]);

  const openFile = () => {
    if (!att.localPath) return;
    if (isDangerousFile) {
      setDangerOpen(true);
      return;
    }
    invoke("open_file_default", { path: att.localPath }).catch(() => {});
  };
  const revealFile = () => {
    if (att.localPath) {
      invoke("reveal_in_folder", { path: att.localPath }).catch(() => {});
    }
  };

  const renderCtxMenu = () => (
    <>
      {dangerOpen && att.localPath && (
        <div className="modal-backdrop" onClick={() => setDangerOpen(false)}>
          <div className="modal-card" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Осторожно: исполняемый файл</h2>
            </div>
            <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <p style={{ margin: 0, color: "var(--text-subtle)", lineHeight: 1.5 }}>
                Файл <strong>«{att.fileName}»</strong> является программой или скриптом. Запускайте его только если полностью доверяете отправителю.
              </p>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button className="btn btn-secondary" onClick={() => setDangerOpen(false)}>
                  Отмена
                </button>
                <button
                  className="btn btn-danger"
                  onClick={() => {
                    const p = att.localPath!;
                    setDangerOpen(false);
                    invoke("open_file_default", { path: p }).catch(() => {});
                  }}
                >
                  Всё равно открыть
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {ctxMenu ? (
      <div
        className="room-ctx-menu"
        style={{
          left: Math.min(window.innerWidth - 224, ctxMenu.x),
          top: Math.min(window.innerHeight - 130, ctxMenu.y),
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {onToggleKeepForever && (
          <button
            className="room-ctx-item"
            onClick={() => {
              onToggleKeepForever(att.id, !att.keepForever);
              setCtxMenu(null);
            }}
          >
            <Lock size={14} color={att.keepForever ? "#f0b232" : undefined} />
            {att.keepForever ? "Убрать «Хранить всегда»" : "Хранить всегда (не удалять)"}
          </button>
        )}
        {att.localPath && (
          <>
            <button
              className="room-ctx-item"
              onClick={() => {
                openFile();
                setCtxMenu(null);
              }}
            >
              <ExternalLink size={14} /> Открыть
            </button>
            <button
              className="room-ctx-item"
              onClick={() => {
                revealFile();
                setCtxMenu(null);
              }}
            >
              <FolderOpen size={14} /> Показать в папке
            </button>
          </>
        )}
      </div>
      ) : null}
    </>
  );

  if (att.isImage && att.localPath && !imgUrl) {
    return (
      <div ref={wrapRef} className="file-card" style={{ minWidth: 200, color: "var(--text-muted)", fontSize: 12 }}>
        Загрузка превью {att.fileName}...
      </div>
    );
  }

  if (att.isImage && imgUrl) {
    return (
      <>
        <div
          ref={wrapRef}
          className="image-attachment"
          onClick={() => setPreviewOpen(true)}
          onContextMenu={handleContextMenu}
          title={`${att.fileName} (ПКМ — меню)`}
          style={{ position: "relative" }}
        >
          <img src={imgUrl} alt={att.fileName} loading="lazy" />
          {att.keepForever && (
            <span
              title="Хранить всегда (защищено от автоочистки)"
              style={{
                position: "absolute",
                top: 6,
                right: 6,
                background: "rgba(0,0,0,0.68)",
                borderRadius: 99,
                padding: "3px 6px",
                display: "flex",
                alignItems: "center",
                gap: 3,
                fontSize: 10.5,
                color: "#f0b232",
              }}
            >
              <Lock size={11} />
            </span>
          )}
        </div>
        {renderCtxMenu()}
        {previewOpen && (
          <div className="modal-backdrop" onClick={() => setPreviewOpen(false)}>
            <div
              onClick={(e) => e.stopPropagation()}
              style={{ maxWidth: "92vw", maxHeight: "92vh", display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}
            >
              <img
                src={imgUrl}
                alt={att.fileName}
                style={{ maxWidth: "90vw", maxHeight: "82vh", borderRadius: 10, boxShadow: "var(--shadow-lg)" }}
              />
              <div style={{ display: "flex", gap: 8 }}>
                <button className="btn btn-secondary" onClick={openFile}>
                  <ExternalLink size={14} /> Открыть
                </button>
                <button className="btn btn-secondary" onClick={revealFile}>
                  <FolderOpen size={14} /> В папке
                </button>
              </div>
            </div>
          </div>
        )}
      </>
    );
  }

  if (isVideo && att.localPath && !videoUrl) {
    return (
      <div ref={wrapRef} className="file-card" style={{ minWidth: 240, color: "var(--text-muted)", fontSize: 12 }}>
        Подготовка видео {att.fileName}...
      </div>
    );
  }

  if (isVideo && videoUrl) {
    return (
      <div
        ref={wrapRef}
        style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420 }}
        onContextMenu={handleContextMenu}
      >
        <video
          src={videoUrl}
          controls
          preload="metadata"
          style={{ width: "100%", maxHeight: 300, borderRadius: 10, background: "#000" }}
        />
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: "var(--text-muted)" }}>
          {att.keepForever && <span title="Хранить всегда"><Lock size={11} color="#f0b232" /></span>}
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{att.fileName}</span>
          <span>({formatFileSize(att.fileSize)})</span>
          <button className="icon-btn" style={{ width: 22, height: 22 }} onClick={revealFile} title="В папке">
            <FolderOpen size={12} />
          </button>
        </div>
        {renderCtxMenu()}
      </div>
    );
  }

  if (att.isImage && !att.localPath && progress !== undefined && progress < 100) {
    return (
      <div
        className="file-card"
        style={{ minWidth: 240, maxWidth: 340, flexDirection: "column", alignItems: "stretch", gap: 6 }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "var(--text-subtle)" }}>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{att.fileName}</span>
          <span>{Math.round(progress)}%</span>
        </div>
        <div className="progress-track" style={{ width: "100%" }}>
          <div className="progress-fill" style={{ width: `${progress}%` }} />
        </div>
        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>Загрузка фото ({formatFileSize(att.fileSize)})...</span>
      </div>
    );
  }

  return (
    <div className="file-card" onContextMenu={handleContextMenu} title="ПКМ — меню файла">
      <div className="file-card-icon">
        <FileIcon size={18} />
      </div>
      <div className="file-card-meta">
        <div className="file-card-name" title={att.fileName} style={{ display: "flex", alignItems: "center", gap: 5 }}>
          {att.keepForever && <span title="Хранить всегда"><Lock size={12} color="#f0b232" /></span>}
          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{att.fileName}</span>
        </div>
        <div className="file-card-size">
          {formatFileSize(att.fileSize)}
          {att.keepForever ? " • навсегда" : ""}
          {progress !== undefined && progress < 100 && ` • ${Math.round(progress)}%`}
        </div>
        {progress !== undefined && progress < 100 && (
          <div className="progress-track" style={{ width: "100%", marginTop: 4 }}>
            <div className="progress-fill" style={{ width: `${progress}%` }} />
          </div>
        )}
      </div>
      {att.localPath ? (
        <div style={{ display: "flex", gap: 2 }}>
          <button className="icon-btn" onClick={openFile} title="Открыть файл">
            <ExternalLink size={15} />
          </button>
          <button className="icon-btn" onClick={revealFile} title="Показать в папке">
            <FolderOpen size={15} />
          </button>
        </div>
      ) : (
        <button
          className="btn btn-secondary"
          style={{ padding: "5px 10px", fontSize: 12 }}
          onClick={() => onDownload(att)}
          disabled={progress !== undefined && progress < 100}
        >
          <Download size={14} />
          Скачать
        </button>
      )}
      {renderCtxMenu()}
    </div>
  );
}

export function MessageItem({
  message,
  grouped,
  compact,
  localPeerId,
  replyTarget,
  highlightQuery,
  isHighlighted,
  downloadProgress,
  onReply,
  onJumpToMessage,
  onToggleReaction,
  onDownloadAttachment,
  onEditMessage,
  onDeleteMessage,
  onTogglePin,
  onToggleKeepForever,
}: MessageItemProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState(message.content);
  const isMine = message.authorId === localPeerId;

  // Aggregate active reactions by emoji
  const activeReactions = new Map<string, { emoji: string; count: number; mine: boolean; users: string[] }>();
  for (const r of message.reactions) {
    if (r.removed) continue;
    const prev = activeReactions.get(r.emoji) || {
      emoji: r.emoji,
      count: 0,
      mine: false,
      users: [],
    };
    prev.count += 1;
    if (r.authorId === localPeerId) prev.mine = true;
    prev.users.push(r.authorName);
    activeReactions.set(r.emoji, prev);
  }
  const reactionList = Array.from(activeReactions.values());

  const initial = (message.authorName || "?").charAt(0).toUpperCase();

  return (
    <div
      id={`msg-${message.id}`}
      className={`msg-row ${grouped && !replyTarget ? "" : "with-header"} ${compact ? "compact" : ""} ${
        isHighlighted ? "highlighted" : ""
      }`}
      onMouseLeave={() => setPickerOpen(false)}
    >
      {!message.deleted && (
        <div className={`msg-hover-actions ${pickerOpen ? "force-show" : ""}`}>
          <button
            className="msg-action-btn"
            title="Поставить реакцию"
            onClick={() => setPickerOpen((v) => !v)}
          >
            <SmilePlus size={15} />
          </button>
          <button className="msg-action-btn" title="Ответить" onClick={() => onReply(message)}>
            <CornerUpLeft size={15} />
          </button>
          {onTogglePin && (
            <button
              className="msg-action-btn"
              title={message.pinned ? "Открепить" : "Закрепить"}
              onClick={() => onTogglePin(message.id, !message.pinned)}
            >
              <Pin size={14} color={message.pinned ? "#f0b232" : undefined} />
            </button>
          )}
          {isMine && onEditMessage && (
            <button
              className="msg-action-btn"
              title="Редактировать"
              onClick={() => {
                setDraftText(message.content);
                setEditing(true);
              }}
            >
              <Pencil size={14} />
            </button>
          )}
          {isMine && onDeleteMessage && (
            <button
              className="msg-action-btn"
              title="Удалить"
              onClick={() => onDeleteMessage(message.id)}
            >
              <Trash2 size={14} color="#f27a7d" />
            </button>
          )}

          {pickerOpen && (
            <div className="emoji-popover">
              {QUICK_EMOJIS.map((em) => {
                const mine = activeReactions.get(em)?.mine ?? false;
                return (
                  <button
                    key={em}
                    className="emoji-choice"
                    onClick={() => {
                      onToggleReaction(message.id, em, mine);
                      setPickerOpen(false);
                    }}
                  >
                    {em}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="msg-avatar-col">
        {!grouped || replyTarget ? (
          <div className="avatar lg" style={{ background: message.authorColor }}>
            {initial}
          </div>
        ) : null}
      </div>

      <div className="msg-body">
        {replyTarget && (
          <div className="msg-reply-ref" onClick={() => onJumpToMessage(replyTarget.id)}>
            <CornerUpLeft size={12} />
            <strong style={{ color: replyTarget.authorColor }}>{replyTarget.authorName}</strong>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 360 }}>
              {replyTarget.content || "Вложение"}
            </span>
          </div>
        )}

        {(!grouped || replyTarget) && (
          <div className="msg-header">
            <span className="msg-author" style={{ color: message.authorColor }}>
              {message.authorName}
            </span>
            <span className="msg-time">{formatTime(message.createdAt)}</span>
            {message.pinned && !message.deleted && (
              <span title="Закреплено" style={{ color: "#f0b232", display: "inline-flex", alignItems: "center" }}>
                <Pin size={11} />
              </span>
            )}
            {isMine && !message.deleted && (
              <span
                title={message.delivered ? "Доставлено" : "Отправлено"}
                style={{ color: message.delivered ? "var(--green)" : "var(--text-muted)", display: "inline-flex", alignItems: "center" }}
              >
                {message.delivered ? <CheckCheck size={13} /> : <Check size={13} />}
              </span>
            )}
          </div>
        )}

        {message.deleted ? (
          <div className="msg-text" style={{ color: "var(--text-muted)", fontStyle: "italic" }}>
            Сообщение удалено
          </div>
        ) : editing ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
            <input
              className="input"
              value={draftText}
              autoFocus
              onChange={(e) => setDraftText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  const next = draftText.trim();
                  if (next) onEditMessage?.(message.id, next);
                  setEditing(false);
                } else if (e.key === "Escape") {
                  setEditing(false);
                }
              }}
            />
            <div style={{ display: "flex", gap: 6, fontSize: 11.5 }}>
              <button
                className="btn btn-primary"
                style={{ padding: "3px 10px", fontSize: 12 }}
                onClick={() => {
                  const next = draftText.trim();
                  if (next) onEditMessage?.(message.id, next);
                  setEditing(false);
                }}
              >
                Сохранить
              </button>
              <button
                className="btn btn-secondary"
                style={{ padding: "3px 10px", fontSize: 12 }}
                onClick={() => setEditing(false)}
              >
                Отмена
              </button>
            </div>
          </div>
        ) : (
          message.content && (
            <div className="msg-text">
              {renderHighlighted(message.content, highlightQuery)}
              {message.editedAt && (
                <span style={{ fontSize: 10.5, color: "var(--text-muted)", marginLeft: 6 }}>(изм.)</span>
              )}
            </div>
          )
        )}

        {!message.deleted && message.attachments.length > 0 && (
          <div className="attachments-col">
            {message.attachments.map((att) => (
              <AttachmentView
                key={att.id}
                att={att}
                progress={downloadProgress[att.id]}
                onDownload={onDownloadAttachment}
                onToggleKeepForever={onToggleKeepForever}
              />
            ))}
          </div>
        )}

        {reactionList.length > 0 && (
          <div className="reactions-row">
            {reactionList.map((r) => (
              <button
                key={r.emoji}
                className={`reaction-pill ${r.mine ? "mine" : ""}`}
                title={r.users.join(", ")}
                onClick={() => onToggleReaction(message.id, r.emoji, r.mine)}
              >
                <span>{r.emoji}</span>
                <span style={{ fontWeight: 700, fontSize: 12 }}>{r.count}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
