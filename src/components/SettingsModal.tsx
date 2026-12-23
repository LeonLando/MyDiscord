import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  Bell,
  Download,
  Mic,
  Monitor,
  Network,
  RefreshCw,
  Upload,
  User,
  X,
} from "lucide-react";
import {
  AVATAR_COLORS,
  connectionLabel,
  formatFileSize,
  type AppSettings,
  type LocalUpdateArtifact,
  type NetworkDiagnostics,
  type UpdateCheckResult,
  type UserProfile,
} from "../types";

type TabId = "profile" | "audio" | "video" | "network" | "updates" | "ui";

interface SettingsModalProps {
  profile: UserProfile;
  settings: AppSettings;
  appVersion: string;
  localUpdate: LocalUpdateArtifact | null;
  updateCheck: UpdateCheckResult | null;
  checkingUpdate: boolean;
  onSaveProfile: (name: string, color: string) => Promise<void>;
  onSaveSettings: (next: AppSettings) => Promise<void>;
  onCheckUpdates: () => Promise<void>;
  onInstallUpdate: (info: UpdateCheckResult) => Promise<void>;
  onLocalUpdateChanged: (art: LocalUpdateArtifact) => void;
  onReconnectAll: () => Promise<void>;
  onToast: (text: string, kind?: "info" | "success" | "warn" | "error") => void;
  onClose: () => void;
}

export function SettingsModal({
  profile,
  settings,
  appVersion,
  localUpdate,
  updateCheck,
  checkingUpdate,
  onSaveProfile,
  onSaveSettings,
  onCheckUpdates,
  onInstallUpdate,
  onLocalUpdateChanged,
  onReconnectAll,
  onToast,
  onClose,
}: SettingsModalProps) {
  const [tab, setTab] = useState<TabId>("audio");
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [name, setName] = useState(profile.name);
  const [color, setColor] = useState(profile.color);
  const [stunText, setStunText] = useState(settings.stunServers.join("\n"));
  const [turnUrls, setTurnUrls] = useState(settings.turnServer?.urls || "");
  const [turnUser, setTurnUser] = useState(settings.turnServer?.username || "");
  const [turnPass, setTurnPass] = useState(settings.turnServer?.credential || "");

  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [speakers, setSpeakers] = useState<MediaDeviceInfo[]>([]);
  const [testingMic, setTestingMic] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [bindingKey, setBindingKey] = useState(false);
  const [diag, setDiag] = useState<NetworkDiagnostics | null>(null);
  const [loadingDiag, setLoadingDiag] = useState(false);
  const [seedVersion, setSeedVersion] = useState(appVersion);
  const [seedNotes, setSeedNotes] = useState("");
  const micTestRef = useRef<{ stream: MediaStream; ctx: AudioContext; raf: number } | null>(null);

  useEffect(() => {
    navigator.mediaDevices
      ?.enumerateDevices()
      .then((list) => {
        setMics(list.filter((d) => d.kind === "audioinput"));
        setSpeakers(list.filter((d) => d.kind === "audiooutput"));
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    return () => {
      if (micTestRef.current) {
        cancelAnimationFrame(micTestRef.current.raf);
        micTestRef.current.stream.getTracks().forEach((t) => t.stop());
        micTestRef.current.ctx.close().catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    if (!bindingKey) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDraft((d) => ({ ...d, pttKey: e.code }));
      setBindingKey(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [bindingKey]);

  const loadDiagnostics = async () => {
    setLoadingDiag(true);
    try {
      const res = await invoke<NetworkDiagnostics>("get_network_diagnostics");
      setDiag(res);
    } catch (e) {
      onToast(`Ошибка диагностики: ${String(e)}`, "error");
    } finally {
      setLoadingDiag(false);
    }
  };

  useEffect(() => {
    if (tab === "network") {
      loadDiagnostics();
    }
  }, [tab]);

  const toggleMicTest = async () => {
    if (testingMic) {
      if (micTestRef.current) {
        cancelAnimationFrame(micTestRef.current.raf);
        micTestRef.current.stream.getTracks().forEach((t) => t.stop());
        micTestRef.current.ctx.close().catch(() => {});
        micTestRef.current = null;
      }
      setTestingMic(false);
      setMicLevel(0);
      return;
    }
    try {
      const constraints: MediaTrackConstraints = {
        noiseSuppression: draft.noiseSuppression,
        echoCancellation: draft.echoCancellation,
        autoGainControl: draft.autoGainControl,
      };
      if (draft.micDeviceId) constraints.deviceId = { ideal: draft.micDeviceId };
      const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const loop = () => {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sum += v * v;
        }
        setMicLevel(Math.min(1, Math.sqrt(sum / data.length) * 2.6));
        if (micTestRef.current) {
          micTestRef.current.raf = requestAnimationFrame(loop);
        }
      };
      micTestRef.current = { stream, ctx, raf: 0 };
      micTestRef.current.raf = requestAnimationFrame(loop);
      setTestingMic(true);
    } catch (e) {
      onToast(`Не удалось открыть микрофон: ${String(e)}`, "error");
    }
  };

  const handleSave = async () => {
    const cleanStuns = stunText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const next: AppSettings = {
      ...draft,
      stunServers: cleanStuns,
      turnServer: turnUrls.trim()
        ? {
            urls: turnUrls.trim(),
            username: turnUser.trim() || null,
            credential: turnPass.trim() || null,
          }
        : null,
    };
    try {
      if (name.trim() && (name.trim() !== profile.name || color !== profile.color)) {
        await onSaveProfile(name.trim(), color);
      }
      await onSaveSettings(next);
      onToast("Настройки сохранены", "success");
      onClose();
    } catch (e) {
      onToast(`Ошибка сохранения: ${String(e)}`, "error");
    }
  };

  const handlePickInstaller = async () => {
    try {
      const selected = await openDialog({
        multiple: false,
        filters: [{ name: "Windows Installer", extensions: ["exe"] }],
      });
      if (!selected || Array.isArray(selected)) return;
      const art = await invoke<LocalUpdateArtifact>("register_local_update_installer", {
        filePath: selected,
        version: seedVersion.trim() || appVersion,
        notes: seedNotes.trim(),
      });
      onLocalUpdateChanged(art);
      onToast(`Установщик v${art.version} добавлен и раздаётся друзьям по P2P`, "success");
    } catch (e) {
      onToast(`Ошибка добавления установщика: ${String(e)}`, "error");
    }
  };

  const Toggle = ({
    title,
    desc,
    checked,
    onChange,
  }: {
    title: string;
    desc: string;
    checked: boolean;
    onChange: (v: boolean) => void;
  }) => (
    <div className="toggle-row">
      <div className="toggle-meta">
        <strong>{title}</strong>
        <span>{desc}</span>
      </div>
      <button className={`switch ${checked ? "on" : ""}`} onClick={() => onChange(!checked)} />
    </div>
  );

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Настройки</h2>
          <button className="icon-btn" onClick={onClose} title="Закрыть">
            <X size={18} />
          </button>
        </div>

        <div className="settings-layout">
          <div className="settings-nav">
            <button className={`settings-nav-btn ${tab === "profile" ? "active" : ""}`} onClick={() => setTab("profile")}>
              <User size={16} /> Профиль
            </button>
            <button className={`settings-nav-btn ${tab === "audio" ? "active" : ""}`} onClick={() => setTab("audio")}>
              <Mic size={16} /> Голос и звук
            </button>
            <button className={`settings-nav-btn ${tab === "video" ? "active" : ""}`} onClick={() => setTab("video")}>
              <Monitor size={16} /> Экран и видео
            </button>
            <button className={`settings-nav-btn ${tab === "network" ? "active" : ""}`} onClick={() => setTab("network")}>
              <Network size={16} /> Сеть и связь
            </button>
            <button className={`settings-nav-btn ${tab === "updates" ? "active" : ""}`} onClick={() => setTab("updates")}>
              <Download size={16} /> Обновления
            </button>
            <button className={`settings-nav-btn ${tab === "ui" ? "active" : ""}`} onClick={() => setTab("ui")}>
              <Bell size={16} /> Интерфейс
            </button>
          </div>

          <div className="settings-content">
            {tab === "profile" && (
              <>
                <h3 className="settings-section-title">Ваш профиль</h3>
                <div className="field">
                  <label>Отображаемое имя</label>
                  <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={32} />
                </div>
                <div className="field">
                  <label>Цвет аватара</label>
                  <div className="color-swatches">
                    {AVATAR_COLORS.map((c) => (
                      <button
                        key={c}
                        className={`color-swatch ${color === c ? "selected" : ""}`}
                        style={{ background: c }}
                        onClick={() => setColor(c)}
                      />
                    ))}
                  </div>
                </div>
                <div className="info-box">
                  <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 4 }}>
                    Ваш постоянный ID (вместо логина и пароля):
                  </div>
                  <code style={{ wordBreak: "break-all", fontSize: 11.5 }}>{profile.id}</code>
                </div>
              </>
            )}

            {tab === "audio" && (
              <>
                <h3 className="settings-section-title">Голос и аудиоустройства</h3>
                <div className="field">
                  <label>Микрофон</label>
                  <select
                    className="select"
                    value={draft.micDeviceId}
                    onChange={(e) => setDraft({ ...draft, micDeviceId: e.target.value })}
                  >
                    <option value="">По умолчанию (как в Windows)</option>
                    {mics.map((m, i) => (
                      <option key={m.deviceId || i} value={m.deviceId}>
                        {m.label || `Микрофон ${i + 1}`}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field">
                  <label>Динамики / Наушники</label>
                  <select
                    className="select"
                    value={draft.speakerDeviceId}
                    onChange={(e) => setDraft({ ...draft, speakerDeviceId: e.target.value })}
                  >
                    <option value="">По умолчанию (как в Windows)</option>
                    {speakers.map((s, i) => (
                      <option key={s.deviceId || i} value={s.deviceId}>
                        {s.label || `Выход ${i + 1}`}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="info-box" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <strong>Проверка микрофона</strong>
                    <button className={`btn ${testingMic ? "btn-danger" : "btn-secondary"}`} style={{ padding: "5px 12px", fontSize: 12.5 }} onClick={toggleMicTest}>
                      {testingMic ? "Остановить" : "Проверить"}
                    </button>
                  </div>
                  <div className="mic-meter">
                    <div className="mic-meter-fill" style={{ width: `${Math.round(micLevel * 100)}%` }} />
                    <div className="mic-threshold-mark" style={{ left: `${Math.min(98, Math.round(draft.vadThreshold * 260))}%` }} />
                  </div>
                  <div className="field" style={{ gap: 4 }}>
                    <label style={{ fontSize: 11 }}>Порог срабатывания голоса (индикатор зелёного кружка)</label>
                    <input
                      type="range"
                      min={0.01}
                      max={0.25}
                      step={0.005}
                      value={draft.vadThreshold}
                      onChange={(e) => setDraft({ ...draft, vadThreshold: parseFloat(e.target.value) })}
                      style={{ accentColor: "#5865f2" }}
                    />
                  </div>
                </div>

                <div className="field">
                  <label>Режим микрофона</label>
                  <div className="tabs-row" style={{ marginBottom: 0 }}>
                    <button
                      className={`tab-btn ${draft.inputMode === "vad" ? "active" : ""}`}
                      onClick={() => setDraft({ ...draft, inputMode: "vad" })}
                    >
                      По голосу
                    </button>
                    <button
                      className={`tab-btn ${draft.inputMode === "ptt" ? "active" : ""}`}
                      onClick={() => setDraft({ ...draft, inputMode: "ptt" })}
                    >
                      По кнопке (Push-to-Talk)
                    </button>
                  </div>
                </div>

                {draft.inputMode === "ptt" && (
                  <div className="toggle-row">
                    <div className="toggle-meta">
                      <strong>Клавиша разговора</strong>
                      <span>Удерживайте её, чтобы друзья вас слышали</span>
                    </div>
                    <button className="btn btn-secondary" onClick={() => setBindingKey(true)}>
                      {bindingKey ? "Нажмите клавишу..." : draft.pttKey}
                    </button>
                  </div>
                )}

                <Toggle
                  title="Шумоподавление"
                  desc="Убирает фоновый шум вентилятора и клавиатуры"
                  checked={draft.noiseSuppression}
                  onChange={(v) => setDraft({ ...draft, noiseSuppression: v })}
                />
                <Toggle
                  title="Эхоподавление"
                  desc="Помогает, если кто-то сидит без наушников"
                  checked={draft.echoCancellation}
                  onChange={(v) => setDraft({ ...draft, echoCancellation: v })}
                />
                <Toggle
                  title="Автоусиление"
                  desc="Выравнивает громкость микрофона"
                  checked={draft.autoGainControl}
                  onChange={(v) => setDraft({ ...draft, autoGainControl: v })}
                />
              </>
            )}

            {tab === "video" && (
              <>
                <h3 className="settings-section-title">Демонстрация экрана</h3>
                <div className="field">
                  <label>Разрешение потока</label>
                  <select
                    className="select"
                    value={draft.screenResolution}
                    onChange={(e) => setDraft({ ...draft, screenResolution: e.target.value })}
                  >
                    <option value="720p">720p (экономит интернет и нагрузку)</option>
                    <option value="1080p">1080p (рекомендуется)</option>
                    <option value="source">Исходное разрешение</option>
                  </select>
                </div>
                <div className="field">
                  <label>Частота кадров (FPS)</label>
                  <select
                    className="select"
                    value={draft.screenFps}
                    onChange={(e) => setDraft({ ...draft, screenFps: parseInt(e.target.value, 10) })}
                  >
                    <option value={15}>15 FPS (для текста / браузера)</option>
                    <option value={30}>30 FPS (сбалансированно)</option>
                    <option value={60}>60 FPS (плавно для игр, нужен быстрый интернет)</option>
                  </select>
                </div>
                <Toggle
                  title="Передавать звук вместе с экраном"
                  desc="Включает запрос звука при старте показа экрана"
                  checked={draft.screenShareAudio}
                  onChange={(v) => setDraft({ ...draft, screenShareAudio: v })}
                />
                <Toggle
                  title="Показывать статистику потока"
                  desc="Отображает разрешение, FPS и битрейт поверх видео"
                  checked={draft.showStreamStats}
                  onChange={(v) => setDraft({ ...draft, showStreamStats: v })}
                />
              </>
            )}

            {tab === "network" && (
              <>
                <h3 className="settings-section-title">Сеть, обход проблем и диагностика</h3>

                <div className="info-box">
                  Как программа держит связь максимально стабильно: сначала пробует <strong>прямо в локальной сети (или Radmin VPN)</strong>, затем <strong>напрямую через интернет (IPv6 / IPv4)</strong>, а если провайдер режет — автоматически переключается на <strong>Relay</strong> и умеет перезапускать голосовое соединение при сбое.
                </div>

                <div className="diag-grid">
                  <div className="diag-stat">
                    <div className="diag-stat-label">Локальный поиск (LAN)</div>
                    <div className="diag-stat-value" style={{ color: diag?.lanDiscoveryActive ? "var(--green)" : "var(--text-muted)" }}>
                      {diag ? (diag.lanDiscoveryActive ? "Активен" : "Выключен") : "..."}
                    </div>
                  </div>
                  <div className="diag-stat">
                    <div className="diag-stat-label">Резервный Relay</div>
                    <div className="diag-stat-value" style={{ color: diag?.relayConnected ? "var(--green)" : "var(--yellow)" }}>
                      {diag ? (diag.relayConnected ? "Подключён" : "Нет связи") : "..."}
                    </div>
                  </div>
                  <div className="diag-stat">
                    <div className="diag-stat-label">Поддержка IPv6</div>
                    <div className="diag-stat-value" style={{ color: diag?.hasIpv6 ? "var(--green)" : "var(--text-subtle)" }}>
                      {diag ? (diag.hasIpv6 ? "Есть (лучший пробой)" : "Не обнаружен") : "..."}
                    </div>
                  </div>
                  <div className="diag-stat">
                    <div className="diag-stat-label">Друзья в сети</div>
                    <div className="diag-stat-value">
                      {diag ? `${diag.connectedCount} / ${diag.totalKnownPeers}` : "..."}
                    </div>
                  </div>
                </div>

                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-secondary" onClick={loadDiagnostics} disabled={loadingDiag}>
                    <RefreshCw size={14} /> {loadingDiag ? "Проверка..." : "Обновить диагностику"}
                  </button>
                  <button
                    className="btn btn-secondary"
                    onClick={async () => {
                      await onReconnectAll();
                      setTimeout(loadDiagnostics, 1500);
                    }}
                  >
                    Переподключить всех
                  </button>
                </div>

                {diag && diag.peers.length > 0 && (
                  <div className="info-box" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <strong style={{ marginBottom: 2 }}>Статус связи с друзьями</strong>
                    {diag.peers.map((p) => {
                      const c = connectionLabel(p.connectionKind);
                      return (
                        <div key={p.peerId} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12.5 }}>
                          <span>{p.name} {p.isCoordinator ? "👑" : ""}</span>
                          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <span className="conn-badge" style={{ color: c.color }}>{c.label}</span>
                            {p.rttMs !== null && <span style={{ color: "var(--text-muted)" }}>{p.rttMs} мс</span>}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="field">
                  <label>Режим подключения</label>
                  <select
                    className="select"
                    value={draft.networkMode}
                    onChange={(e) => setDraft({ ...draft, networkMode: e.target.value })}
                  >
                    <option value="auto">Авто (LAN → напрямую → Relay) — рекомендуется</option>
                    <option value="lan_only">Только локальная сеть / Radmin VPN</option>
                    <option value="relay_preferred">Принудительно через Relay/TURN (если провайдер режет P2P)</option>
                  </select>
                </div>

                <Toggle
                  title="Автопоиск в локальной сети"
                  desc="Мгновенное подключение по Wi-Fi, кабелю или Radmin VPN без интернета"
                  checked={draft.enableLanDiscovery}
                  onChange={(v) => setDraft({ ...draft, enableLanDiscovery: v })}
                />
                <Toggle
                  title="Автопереподключение при обрыве"
                  desc="Сам восстанавливает связь, если моргнул интернет"
                  checked={draft.autoReconnect}
                  onChange={(v) => setDraft({ ...draft, autoReconnect: v })}
                />

                <div className="field">
                  <label>Свой Relay-сервер (необязательно, применяется после перезапуска)</label>
                  <input
                    className="input"
                    placeholder="https://relay.ваш-сервер.ru (оставьте пустым для встроенного)"
                    value={draft.customRelayUrl}
                    onChange={(e) => setDraft({ ...draft, customRelayUrl: e.target.value })}
                  />
                </div>

                <div className="field">
                  <label>STUN-серверы для голоса (по одному в строке)</label>
                  <textarea
                    className="textarea"
                    value={stunText}
                    onChange={(e) => setStunText(e.target.value)}
                  />
                </div>

                <div className="field">
                  <label>Свой TURN-сервер (необязательно, для самого жёсткого интернета)</label>
                  <input
                    className="input"
                    placeholder="turn:ваш-сервер.ru:3478"
                    value={turnUrls}
                    onChange={(e) => setTurnUrls(e.target.value)}
                  />
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 6 }}>
                    <input className="input" placeholder="Логин" value={turnUser} onChange={(e) => setTurnUser(e.target.value)} />
                    <input className="input" placeholder="Пароль" type="password" value={turnPass} onChange={(e) => setTurnPass(e.target.value)} />
                  </div>
                </div>
              </>
            )}

            {tab === "updates" && (
              <>
                <h3 className="settings-section-title">Автообновления (сначала P2P → потом GitHub)</h3>
                <div className="info-box" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                  <div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>Установлена версия</div>
                    <strong style={{ fontSize: 18 }}>v{appVersion}</strong>
                  </div>
                  <button className="btn btn-primary" onClick={onCheckUpdates} disabled={checkingUpdate}>
                    <RefreshCw size={14} /> {checkingUpdate ? "Проверка..." : "Проверить сейчас"}
                  </button>
                </div>

                {updateCheck && (
                  <div className="info-box" style={{ borderColor: updateCheck.updateAvailable ? "var(--green)" : "var(--border)" }}>
                    {updateCheck.updateAvailable ? (
                      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        <strong>
                          Найдена версия v{updateCheck.latestVersion} (источник:{" "}
                          {updateCheck.source === "p2p"
                            ? `P2P от ${updateCheck.sourcePeerName || "друга"}`
                            : "GitHub Releases"}
                          )
                        </strong>
                        {updateCheck.releaseNotes && (
                          <div style={{ fontSize: 12.5, whiteSpace: "pre-wrap" }}>{updateCheck.releaseNotes}</div>
                        )}
                        <button className="btn btn-success" onClick={() => onInstallUpdate(updateCheck)}>
                          <Download size={14} /> Скачать и установить
                        </button>
                      </div>
                    ) : (
                      <div>
                        У вас последняя версия.
                        {updateCheck.fallbackReason && (
                          <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4 }}>
                            {updateCheck.fallbackReason}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <Toggle
                  title="Проверять обновления при запуске"
                  desc="Автоматически ищет новую версию у друзей или на GitHub"
                  checked={draft.autoCheckUpdates}
                  onChange={(v) => setDraft({ ...draft, autoCheckUpdates: v })}
                />
                <Toggle
                  title="Раздавать скачанное обновление друзьям (P2P)"
                  desc="Чтобы друзья получали новую версию напрямую от вас"
                  checked={draft.shareUpdatesP2p}
                  onChange={(v) => setDraft({ ...draft, shareUpdatesP2p: v })}
                />

                <div className="field">
                  <label>Приоритет источника</label>
                  <select
                    className="select"
                    value={draft.updatePriority}
                    onChange={(e) => setDraft({ ...draft, updatePriority: e.target.value })}
                  >
                    <option value="p2p_first">Сначала напрямую от друзей (P2P), иначе GitHub</option>
                    <option value="github_only">Только GitHub Releases</option>
                    <option value="p2p_only">Только напрямую от друзей (P2P)</option>
                  </select>
                </div>

                <div className="field">
                  <label>GitHub репозиторий</label>
                  <input
                    className="input"
                    value={draft.githubRepo}
                    onChange={(e) => setDraft({ ...draft, githubRepo: e.target.value })}
                    placeholder="LeonLando/MyDiscord"
                  />
                </div>

                <div className="info-box" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <strong>Для автора: раздача своего установщика по P2P</strong>
                  {localUpdate ? (
                    <div style={{ fontSize: 12.5, color: "var(--green)" }}>
                      Сейчас раздаётся: <strong>v{localUpdate.version}</strong> ({localUpdate.fileName},{" "}
                      {formatFileSize(localUpdate.fileSize)})
                    </div>
                  ) : (
                    <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                      Локальный установщик не добавлен. Выберите собранный .exe, чтобы друзья обновились напрямую от вас даже без GitHub.
                    </div>
                  )}
                  <div style={{ display: "grid", gridTemplateColumns: "120px 1fr", gap: 8 }}>
                    <input
                      className="input"
                      placeholder="0.2.0"
                      value={seedVersion}
                      onChange={(e) => setSeedVersion(e.target.value)}
                    />
                    <input
                      className="input"
                      placeholder="Что нового (коротко)"
                      value={seedNotes}
                      onChange={(e) => setSeedNotes(e.target.value)}
                    />
                  </div>
                  <button className="btn btn-secondary" onClick={handlePickInstaller}>
                    <Upload size={14} /> Выбрать .exe установщик для раздачи
                  </button>
                </div>
              </>
            )}

            {tab === "ui" && (
              <>
                <h3 className="settings-section-title">Поведение и внешний вид</h3>
                <Toggle
                  title="Уведомления о новых сообщениях"
                  desc="Показывать всплывающее уведомление, когда окно свёрнуто"
                  checked={draft.notifyMessages}
                  onChange={(v) => setDraft({ ...draft, notifyMessages: v })}
                />
                <Toggle
                  title="Уведомления о входе/выходе друзей"
                  desc="Сообщать, когда кто-то подключился к комнате"
                  checked={draft.notifyPeerJoin}
                  onChange={(v) => setDraft({ ...draft, notifyPeerJoin: v })}
                />
                <Toggle
                  title="Звуковые сигналы"
                  desc="Короткие звуки при входе в голос и новых сообщениях"
                  checked={draft.soundEffects}
                  onChange={(v) => setDraft({ ...draft, soundEffects: v })}
                />
                <Toggle
                  title="Компактный режим чата"
                  desc="Уменьшает отступы между сообщениями"
                  checked={draft.compactMode}
                  onChange={(v) => setDraft({ ...draft, compactMode: v })}
                />
                <div className="info-box">
                  При закрытии окна программа <strong>полностью выключается</strong> и не висит в фоне (если вы были «главным», друзья автоматически переключатся на другого участника).
                </div>
              </>
            )}
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn btn-secondary" onClick={onClose}>
            Отмена
          </button>
          <button className="btn btn-primary" onClick={handleSave}>
            Сохранить настройки
          </button>
        </div>
      </div>
    </div>
  );
}
