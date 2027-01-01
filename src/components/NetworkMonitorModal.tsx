import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Activity, Check, Copy, Crown, RefreshCw, Server, X } from "lucide-react";
import { connectionLabel, formatFileSize, type NetworkDiagnostics } from "../types";

export interface PeerTrafficSnapshot {
  peerId: string;
  name: string;
  color: string;
  connected: boolean;
  isCoordinator: boolean;
  connectionKind: string;
  rttMs: number | null;
  iceState: string;
  pcState: string;
  sigState: string;
  chatDcState: string;
  filesDcState: string;
  localPairType: string;
  remotePairType: string;
  localAddr: string;
  remoteAddr: string;
  offerCandidates: string;
  audioBytesSent: number;
  audioBytesRecv: number;
  audioPacketsRecv: number;
  audioPacketsLost: number;
  audioLevel: number;
  audioDir: string;
  appVersion: string;
  videoBytesSent: number;
  videoBytesRecv: number;
  dcBytesSent: number;
  dcBytesRecv: number;
  inVoice: boolean;
  muted: boolean;
  lastError: string | null;
}

export interface RoomTrafficSnapshot {
  signalingOnline: boolean;
  coordinatorPeerId: string;
  coordinatorName: string;
  localPeerId: string;
  localName: string;
  localInVoice: boolean;
  localMicLevel: number;
  localMicGain: number;
  localMicLabel?: string;
  peers: PeerTrafficSnapshot[];
}

interface NetworkMonitorModalProps {
  getSnapshot: () => Promise<RoomTrafficSnapshot>;
  onReconnectAll: () => Promise<void>;
  onRestartPeer: (peerId: string) => void;
  onToast: (text: string, kind?: "info" | "success" | "warn" | "error") => void;
  onClose: () => void;
}

function dcColor(state: string): string {
  if (state === "open") return "var(--green)";
  if (state === "connecting") return "var(--yellow)";
  return "var(--text-muted)";
}

function iceColor(state: string): string {
  if (state === "connected" || state === "completed") return "var(--green)";
  if (state === "checking" || state === "new") return "var(--yellow)";
  if (state === "failed" || state === "disconnected") return "var(--red)";
  return "var(--text-muted)";
}

export function NetworkMonitorModal({
  getSnapshot,
  onReconnectAll,
  onRestartPeer,
  onToast,
  onClose,
}: NetworkMonitorModalProps) {
  const [snap, setSnap] = useState<RoomTrafficSnapshot | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [relayUrl, setRelayUrl] = useState("https://ntfy.sh");
  const [channelTag, setChannelTag] = useState("");
  const [copied, setCopied] = useState(false);

  const refresh = async () => {
    try {
      const [s, d] = await Promise.all([
        getSnapshot(),
        invoke<NetworkDiagnostics>("get_network_diagnostics").catch(() => null),
      ]);
      setSnap(s);
      if (d) {
        const recent = d.recentLogs || [];
        setLogs(recent);
        if (d.localRelayUrl) setRelayUrl(d.localRelayUrl);
        for (let i = recent.length - 1; i >= 0; i--) {
          const m = recent[i].match(/канал\s+(mydc_[a-zA-Z0-9]+)/);
          if (m) {
            setChannelTag(m[1]);
            break;
          }
        }
      }
    } catch {}
  };

  useEffect(() => {
    refresh();
    const id = window.setInterval(refresh, 1000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const copyReport = async () => {
    if (!snap) return;
    const lines: string[] = [
      `MyDiscord Сеть и обмен`,
      `Вы: ${snap.localName} (${snap.localPeerId.slice(0, 8)}) | в голосе: ${snap.localInVoice ? "да" : "нет"} | микрофон: ${snap.localMicLabel || "-"} (level=${snap.localMicLevel.toFixed(4)}, усиление=${Math.round(snap.localMicGain * 100)}%)`,
      `Сигналинг: ${snap.signalingOnline ? "подключён" : "нет"} (${relayUrl}${channelTag ? `, канал ${channelTag}` : ""})`,
      `Координатор комнаты: ${snap.coordinatorName}`,
      ``,
    ];
    for (const p of snap.peers) {
      lines.push(
        `• ${p.name} (v${p.appVersion || "?"}): ${p.connected ? "В СЕТИ" : "ОФЛАЙН"} | kind=${p.connectionKind} | ping=${p.rttMs ?? "-"}мс | voice=${p.inVoice ? "да" : "нет"}`
      );
      lines.push(
        `  ICE=${p.iceState} PC=${p.pcState} SIG=${p.sigState} | audioDir=${p.audioDir} | chat=${p.chatDcState} files=${p.filesDcState}`
      );
      lines.push(
        `  Пара: ${p.localPairType || "-"} (${p.localAddr || "-"}) <-> ${p.remotePairType || "-"} (${p.remoteAddr || "-"}) | кандидаты: ${p.offerCandidates || "-"}`
      );
      lines.push(
        `  Голос RTP: ↑${formatFileSize(p.audioBytesSent)} ↓${formatFileSize(p.audioBytesRecv)} (пакетов ↓${p.audioPacketsRecv}, потерь ${p.audioPacketsLost}, level=${p.audioLevel.toFixed(3)})`
      );
      lines.push(
        `  Видео: ↑${formatFileSize(p.videoBytesSent)} ↓${formatFileSize(p.videoBytesRecv)} | DC: ↑${formatFileSize(p.dcBytesSent)} ↓${formatFileSize(p.dcBytesRecv)}`
      );
      if (p.lastError) lines.push(`  Ошибка: ${p.lastError}`);
    }
    lines.push("", "Последние события:");
    lines.push(...logs.slice(-25));
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      onToast("Отчёт об обмене скопирован", "success");
      setTimeout(() => setCopied(false), 1800);
    } catch {}
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide" style={{ maxWidth: 820 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Activity size={18} color="#8b95ff" />
            <h2>Обмен данными и состояние сети</h2>
          </div>
          <button className="icon-btn" onClick={onClose} title="Закрыть">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 12, maxHeight: "74vh", overflowY: "auto" }}>
          {/* Summary bar */}
          <div className="diag-grid" style={{ gridTemplateColumns: "repeat(3, 1fr)" }}>
            <div className="diag-stat">
              <div className="diag-stat-label">Сигналинг (E2E)</div>
              <div className="diag-stat-value" style={{ color: snap?.signalingOnline ? "var(--green)" : "var(--red)" }}>
                {snap ? (snap.signalingOnline ? "Подключён" : "Нет связи") : "..."}
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                {relayUrl}{channelTag ? ` · ${channelTag}` : ""}
              </div>
            </div>
            <div className="diag-stat">
              <div className="diag-stat-label">Держит комнату (автоперенос)</div>
              <div className="diag-stat-value" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 14 }}>
                <Crown size={14} color="#f0b232" />
                {snap?.coordinatorName || "..."}
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                При выходе перескочит на другого
              </div>
            </div>
            <div className="diag-stat">
              <div className="diag-stat-label">Прямые каналы P2P</div>
              <div className="diag-stat-value">
                {snap ? `${snap.peers.filter((p) => p.connected).length} / ${snap.peers.length}` : "..."}
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                Обновляется каждую секунду
              </div>
            </div>
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              className="btn btn-secondary"
              style={{ padding: "6px 12px", fontSize: 12.5 }}
              onClick={async () => {
                await onReconnectAll();
                onToast("Запущено переподключение ко всем участникам", "info");
                setTimeout(refresh, 400);
              }}
            >
              <RefreshCw size={14} /> Переподключить всех
            </button>
            <button
              className="btn btn-primary"
              style={{ padding: "6px 12px", fontSize: 12.5 }}
              onClick={copyReport}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? "Скопировано!" : "Скопировать отчёт"}
            </button>
          </div>

          {/* Per-peer live cards */}
          {snap && snap.peers.length === 0 ? (
            <div className="info-box" style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Server size={16} color="var(--text-muted)" />
              <span>Пока нет других участников в комнате. Когда друг подключится, здесь появится обмен пакетами.</span>
            </div>
          ) : (
            snap?.peers.map((p) => {
              const badge = connectionLabel(p.connectionKind);
              return (
                <div key={p.peerId} className="info-box" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <div className="avatar sm" style={{ background: p.color }}>
                        {p.name.charAt(0).toUpperCase()}
                      </div>
                      <strong>{p.name}</strong>
                      {p.isCoordinator && <Crown size={13} color="#f0b232" />}
                      <span className="conn-badge" style={{ color: badge.color }}>{badge.label}</span>
                      {p.rttMs !== null && (
                        <span style={{ fontSize: 12, color: "var(--text-subtle)" }}>{p.rttMs} мс</span>
                      )}
                    </div>
                    <button
                      className="btn btn-secondary"
                      style={{ padding: "4px 9px", fontSize: 11.5 }}
                      onClick={() => onRestartPeer(p.peerId)}
                    >
                      <RefreshCw size={12} /> Сбросить связь
                    </button>
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8, fontSize: 12 }}>
                    <div>
                      <div style={{ color: "var(--text-muted)", fontSize: 11 }}>ICE / PC / SDP</div>
                      <div>
                        <span style={{ color: iceColor(p.iceState), fontWeight: 600 }}>{p.iceState}</span>
                        {" / "}
                        <span>{p.pcState}</span>
                        {" / "}
                        <span>{p.sigState}</span>
                      </div>
                    </div>
                    <div>
                      <div style={{ color: "var(--text-muted)", fontSize: 11 }}>Каналы (чат / файлы)</div>
                      <div>
                        <span style={{ color: dcColor(p.chatDcState), fontWeight: 600 }}>{p.chatDcState}</span>
                        {" / "}
                        <span style={{ color: dcColor(p.filesDcState), fontWeight: 600 }}>{p.filesDcState}</span>
                      </div>
                    </div>
                    <div>
                      <div style={{ color: "var(--text-muted)", fontSize: 11 }}>Голос (RTP) · {p.audioDir}</div>
                      <div>
                        ↑{formatFileSize(p.audioBytesSent)} / ↓{formatFileSize(p.audioBytesRecv)}
                      </div>
                      <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                        пак ↓{p.audioPacketsRecv} · потерь {p.audioPacketsLost} · lvl {p.audioLevel.toFixed(3)}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: "var(--text-muted)", fontSize: 11 }}>Чат / Файлы / Видео</div>
                      <div>
                        DC ↑{formatFileSize(p.dcBytesSent)} / ↓{formatFileSize(p.dcBytesRecv)}
                      </div>
                      <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                        видео ↑{formatFileSize(p.videoBytesSent)} / ↓{formatFileSize(p.videoBytesRecv)}
                      </div>
                    </div>
                  </div>

                  <div style={{ fontSize: 11.5, color: "var(--text-subtle)", fontFamily: "Consolas, monospace" }}>
                    Путь: {p.localPairType || "—"} ({p.localAddr || "—"}) ↔ {p.remotePairType || "—"} ({p.remoteAddr || "—"})
                    {p.offerCandidates ? ` | кандидаты: ${p.offerCandidates}` : ""}
                    {p.appVersion ? ` | v${p.appVersion}` : ""}
                  </div>

                  {snap.localInVoice && p.connected && p.audioBytesSent === 0 && (
                    <div style={{ fontSize: 11.5, color: "#f0b232" }}>
                      Ваш голос пока не уходит к {p.name} (0 Б отправлено, направление: {p.audioDir}).
                    </div>
                  )}
                  {snap.localInVoice && p.connected && p.inVoice && p.audioBytesRecv === 0 && (
                    <div style={{ fontSize: 11.5, color: "#f0b232" }}>
                      Нет входящего голоса от {p.name} (0 Б получено).
                    </div>
                  )}

                  {p.lastError && (
                    <div style={{ fontSize: 11.5, color: "#f27a7d" }}>Причина: {p.lastError}</div>
                  )}
                </div>
              );
            })
          )}

          {/* Live event log */}
          <div className="info-box" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <strong>Журнал событий (живой)</strong>
            <div
              style={{
                fontFamily: "Consolas, monospace",
                fontSize: 11,
                color: "var(--text-subtle)",
                maxHeight: 170,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: 2,
              }}
            >
              {logs.length === 0 ? (
                <span style={{ color: "var(--text-muted)" }}>Событий пока нет.</span>
              ) : (
                [...logs].reverse().map((line, i) => <div key={i}>{line}</div>)
              )}
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn btn-secondary" onClick={onClose}>
            Закрыть
          </button>
        </div>
      </div>
    </div>
  );
}
