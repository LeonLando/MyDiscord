import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  CornerUpLeft,
  Download,
  ExternalLink,
  File as FileIcon,
  FolderOpen,
  SmilePlus,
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
}

function renderHighlighted(text: string, query?: string) {
  const q = query?.trim();
  if (!q) return text;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${escaped})`, "gi"));
  return parts.map((part, i) =>
    part.toLowerCase() === q.toLowerCase() ? (
      <mark key={i} className="search-hl">
        {part}
      </mark>
    ) : (
      part
    )
  );
}

function AttachmentView({
  att,
  progress,
  onDownload,
}: {
  att: AttachmentInfo;
  progress?: number;
  onDownload: (att: AttachmentInfo) => void;
}) {
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);

  useEffect(() => {
    if (att.isImage && att.localPath) {
      invoke<string | null>("read_image_data_url", { attachmentId: att.id })
        .then((url) => setImgUrl(url))
        .catch(() => {});
    }
  }, [att.id, att.isImage, att.localPath]);

  const openFile = () => {
    if (att.localPath) {
      invoke("open_file_default", { path: att.localPath }).catch(() => {});
    }
  };
  const revealFile = () => {
    if (att.localPath) {
      invoke("reveal_in_folder", { path: att.localPath }).catch(() => {});
    }
  };

  if (att.isImage && imgUrl) {
    return (
      <>
        <div className="image-attachment" onClick={() => setPreviewOpen(true)} title={att.fileName}>
          <img src={imgUrl} alt={att.fileName} />
        </div>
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
    <div className="file-card">
      <div className="file-card-icon">
        <FileIcon size={18} />
      </div>
      <div className="file-card-meta">
        <div className="file-card-name" title={att.fileName}>
          {att.fileName}
        </div>
        <div className="file-card-size">
          {formatFileSize(att.fileSize)}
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
}: MessageItemProps) {
  const [pickerOpen, setPickerOpen] = useState(false);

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
          </div>
        )}

        {message.content && (
          <div className="msg-text">{renderHighlighted(message.content, highlightQuery)}</div>
        )}

        {message.attachments.length > 0 && (
          <div className="attachments-col">
            {message.attachments.map((att) => (
              <AttachmentView
                key={att.id}
                att={att}
                progress={downloadProgress[att.id]}
                onDownload={onDownloadAttachment}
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
