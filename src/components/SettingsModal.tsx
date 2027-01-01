import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  Bell,
  Download,
  KeyRound,
  Mic,
  Monitor,
  Network,
  RefreshCw,
  Shield,
  Upload,
  User,
  X,
} from "lucide-react";
import {
  AVATAR_COLORS,
  connectionLabel,
  formatFileSize,
  type AppSettings,
  type BlockedPeer,
  type LocalUpdateArtifact,
  type NetworkDiagnostics,
  type PeerStatus,
  type PendingPeerRequest,
  type StorageStats,
  type UpdateCheckResult,
  type UserProfile,
} from "../types";
import {
  createVoicePipeline,
  openMicStream,
  resolveNoiseMode,
  type NoiseSuppressionMode,
  type VoicePipeline,
} from "../lib/voicePipeline";

type TabId = "profile" | "audio" | "video" | "network" | "security" | "updates" | "ui";

interface SettingsModalProps {
  profile: UserProfile;
  settings: AppSettings;
  appVersion: string;
  localUpdate: LocalUpdateArtifact | null;
  updateCheck: UpdateCheckResult | null;
  checkingUpdate: boolean;
  pendingRequests: PendingPeerRequest[];
  blockedPeers: BlockedPeer[];
  peers: PeerStatus[];
  onSaveProfile: (name: string, color: string) => Promise<void>;
  onSaveSettings: (next: AppSettings) => Promise<void>;
  onCheckUpdates: () => Promise<void>;
  onInstallUpdate: (info: UpdateCheckResult) => Promise<void>;
  onLocalUpdateChanged: (art: LocalUpdateArtifact) => void;
  onReconnectAll: () => Promise<void>;
  onResolvePending: (peerId: string, action: "approve" | "reject" | "block") => Promise<void>;
  onUnblockPeer: (peerId: string) => Promise<void>;
  onRotateRoomSecret: () => Promise<void>;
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
  pendingRequests,
  blockedPeers,
  peers,
  onSaveProfile,
  onSaveSettings,
  onCheckUpdates,
  onInstallUpdate,
  onLocalUpdateChanged,
  onReconnectAll,
  onResolvePending,
  onUnblockPeer,
  onRotateRoomSecret,
  onToast,
  onClose,
}: SettingsModalProps) {
  const [tab, setTab] = useState<TabId>("audio");
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [name, setName] = useState(profile.name);
  const [color, setColor] = useState(profile.color);
  const [stunText, setStunText] = useState(settings.stunServers.join("\n"));
  const [backupRelayText, setBackupRelayText] = useState(
    (settings.backupRelayUrls || ["https://ntfy.envs.net"]).join("\n")
  );
  const [turnUrls, setTurnUrls] = useState(settings.turnServer?.urls || "");
  const [turnUser, setTurnUser] = useState(settings.turnServer?.username || "");
  const [turnPass, setTurnPass] = useState(settings.turnServer?.credential || "");

  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [speakers, setSpeakers] = useState<MediaDeviceInfo[]>([]);
  const [audioPermError, setAudioPermError] = useState("");
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [testingMic, setTestingMic] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [gateOpen, setGateOpen] = useState(false);
  const [activeNoiseMode, setActiveNoiseMode] = useState<NoiseSuppressionMode>("rnnoise");
  const [activeMicLabel, setActiveMicLabel] = useState("");
  const [micFellBack, setMicFellBack] = useState(false);
  const [monitorSelf, setMonitorSelf] = useState(false);
  const [bindingKey, setBindingKey] = useState<"ptt" | "mute" | "deafen" | null>(null);
  const [diag, setDiag] = useState<NetworkDiagnostics | null>(null);
  const [loadingDiag, setLoadingDiag] = useState(false);
  const [storageStats, setStorageStats] = useState<StorageStats | null>(null);
  const [seedVersion, setSeedVersion] = useState(appVersion);
  const [seedNotes, setSeedNotes] = useState("");
  const micTestRef = useRef<{
    stream: MediaStream;
    pipeline: VoicePipeline;
    monitorEl: HTMLAudioElement;
    raf: number;
  } | null>(null);

  useEffect(() => {
    if (micTestRef.current) {
      micTestRef.current.pipeline.setMicGain(draft.micGain ?? 1.0);
    }
  }, [draft.micGain]);

  useEffect(() => {
    if (micTestRef.current) {
      micTestRef.current.pipeline.setGate(draft.vadThreshold, draft.inputMode !== "ptt");
    }
  }, [draft.vadThreshold, draft.inputMode]);

  useEffect(() => {
    if (micTestRef.current) {
      const el = micTestRef.current.monitorEl;
      el.muted = !monitorSelf;
      if (monitorSelf) {
        if (draft.speakerDeviceId && "setSinkId" in el) {
          (el as unknown as { setSinkId: (id: string) => Promise<void> })
            .setSinkId(draft.speakerDeviceId)
            .catch(() => {});
        }
        el.play().catch(() => {});
      }
    }
  }, [monitorSelf, draft.speakerDeviceId]);

  const loadAudioDevices = async (requestPermission = false) => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setAudioPermError("WebView2 не предоставил доступ к списку аудиоустройств.");
      return;
    }
    setLoadingDevices(true);
    setAudioPermError("");
    try {
      let list = await navigator.mediaDevices.enumerateDevices();
      const hasLabels = list.some((d) => (d.kind === "audioinput" || d.kind === "audiooutput") && d.label.trim().length > 0);
      if (!hasLabels && requestPermission) {
        // WebView2/Chromium hides real device names & IDs until microphone permission is granted once
        try {
          const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true });
          tempStream.getTracks().forEach((t) => t.stop());
          list = await navigator.mediaDevices.enumerateDevices();
        } catch (err) {
          setAudioPermError(
            "Чтобы увидеть названия микрофонов и наушников, разрешите доступ к микрофону для MyDiscord (Параметры Windows → Конфиденциальность → Микрофон)."
          );
        }
      }
      const dedupe = (items: MediaDeviceInfo[]) => {
        const seen = new Set<string>();
        return items.filter((d) => {
          if (!d.deviceId || d.deviceId === "default" || d.deviceId === "communications") {
            return false;
          }
          if (seen.has(d.deviceId)) return false;
          seen.add(d.deviceId);
          return true;
        });
      };
      setMics(dedupe(list.filter((d) => d.kind === "audioinput")));
      setSpeakers(dedupe(list.filter((d) => d.kind === "audiooutput")));
    } catch {
      setAudioPermError("Не удалось прочитать список аудиоустройств.");
    } finally {
      setLoadingDevices(false);
    }
  };

  useEffect(() => {
    loadAudioDevices(true);
    const onChange = () => {
      loadAudioDevices(false);
    };
    navigator.mediaDevices?.addEventListener?.("devicechange", onChange);
    return () => {
      navigator.mediaDevices?.removeEventListener?.("devicechange", onChange);
    };
  }, []);

  const stopMicTest = () => {
    if (micTestRef.current) {
      cancelAnimationFrame(micTestRef.current.raf);
      micTestRef.current.monitorEl.pause();
      micTestRef.current.monitorEl.srcObject = null;
      micTestRef.current.monitorEl.remove();
      micTestRef.current.pipeline.destroy();
      micTestRef.current.stream.getTracks().forEach((t) => t.stop());
      micTestRef.current = null;
    }
    setTestingMic(false);
    setMicLevel(0);
    setGateOpen(false);
    setActiveMicLabel("");
    setMicFellBack(false);
  };

  useEffect(() => {
    return () => {
      stopMicTest();
    };
  }, []);

  useEffect(() => {
    if (!bindingKey) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (bindingKey === "ptt") setDraft((d) => ({ ...d, pttKey: e.code }));
      else if (bindingKey === "mute") setDraft((d) => ({ ...d, globalMuteKey: e.code }));
      else if (bindingKey === "deafen") setDraft((d) => ({ ...d, globalDeafenKey: e.code }));
      setBindingKey(null);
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

  const loadStorageStats = () => {
    invoke<StorageStats>("get_storage_stats")
      .then(setStorageStats)
      .catch(() => {});
  };

  useEffect(() => {
    if (tab === "network") {
      loadDiagnostics();
    } else if (tab === "ui") {
      loadStorageStats();
    }
  }, [tab]);

  const startMicTest = async (overrideDraft = draft) => {
    stopMicTest();
    try {
      const requestedMode = resolveNoiseMode(overrideDraft.noiseSuppressionMode, overrideDraft.noiseSuppression);
      const micRes = await openMicStream(requestedMode, {
        micDeviceId: overrideDraft.micDeviceId,
        micDeviceLabel: overrideDraft.micDeviceLabel,
        echoCancellation: overrideDraft.echoCancellation,
        autoGainControl: overrideDraft.autoGainControl,
      });
      setActiveMicLabel(micRes.actualLabel);
      setMicFellBack(micRes.fellBack);
      if (micRes.fellBack) {
        onToast(`Выбранный микрофон недоступен — открыт «${micRes.actualLabel}»`, "warn");
      }
      const pipeline = await createVoicePipeline(micRes.stream, {
        noiseSuppressionMode: requestedMode,
        micGain: overrideDraft.micGain ?? 1.0,
        vadThreshold: overrideDraft.vadThreshold,
        gateEnabled: overrideDraft.inputMode !== "ptt",
        onGateChange: (open) => setGateOpen(open),
      });
      setActiveNoiseMode(pipeline.activeMode);

      const monitorEl = document.createElement("audio");
      monitorEl.autoplay = true;
      monitorEl.srcObject = pipeline.outputStream;
      monitorEl.muted = !monitorSelf;
      monitorEl.style.display = "none";
      document.body.appendChild(monitorEl);
      if (overrideDraft.speakerDeviceId && "setSinkId" in monitorEl) {
        (monitorEl as unknown as { setSinkId: (id: string) => Promise<void> })
          .setSinkId(overrideDraft.speakerDeviceId)
          .catch(() => {});
      }
      if (monitorSelf) monitorEl.play().catch(() => {});

      const data = new Uint8Array(pipeline.preGateAnalyser.frequencyBinCount);
      const loop = () => {
        if (pipeline.ctx.state === "suspended") pipeline.ctx.resume().catch(() => {});
        pipeline.preGateAnalyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sum += v * v;
        }
        setMicLevel(Math.sqrt(sum / data.length));
        setGateOpen(pipeline.isGateOpen());
        if (micTestRef.current) {
          micTestRef.current.raf = requestAnimationFrame(loop);
        }
      };
      micTestRef.current = { stream: micRes.stream, pipeline, monitorEl, raf: 0 };
      micTestRef.current.raf = requestAnimationFrame(loop);
      setTestingMic(true);
      loadAudioDevices(false);
    } catch (e) {
      onToast(`Не удалось открыть микрофон: ${String(e)}`, "error");
    }
  };

  const toggleMicTest = async () => {
    if (testingMic) {
      stopMicTest();
      return;
    }
    await startMicTest(draft);
  };

  const handleSave = async () => {
    const cleanStuns = stunText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const cleanBackups = backupRelayText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const next: AppSettings = {
      ...draft,
      stunServers: cleanStuns,
      backupRelayUrls: cleanBackups,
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
            <button className={`settings-nav-btn ${tab === "security" ? "active" : ""}`} onClick={() => setTab("security")}>
              <Shield size={16} /> Безопасность
              {pendingRequests.length > 0 && (
                <span style={{ marginLeft: "auto", background: "var(--red)", color: "#fff", borderRadius: 99, padding: "0 6px", fontSize: 11, fontWeight: 700 }}>
                  {pendingRequests.length}
                </span>
              )}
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
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <h3 className="settings-section-title" style={{ margin: 0 }}>Голос и аудиоустройства</h3>
                  <button
                    className="btn btn-secondary"
                    style={{ padding: "5px 10px", fontSize: 12 }}
                    onClick={() => loadAudioDevices(true)}
                    disabled={loadingDevices}
                  >
                    <RefreshCw size={13} /> {loadingDevices ? "Загрузка..." : "Обновить устройства"}
                  </button>
                </div>

                {audioPermError && (
                  <div className="info-box" style={{ borderColor: "var(--yellow)", color: "#f9d678" }}>
                    {audioPermError}
                  </div>
                )}

                <div className="field">
                  <label>Микрофон</label>
                  <select
                    className="select"
                    value={draft.micDeviceId}
                    onChange={(e) => {
                      const id = e.target.value;
                      const found = mics.find((m) => m.deviceId === id);
                      const next = {
                        ...draft,
                        micDeviceId: id,
                        micDeviceLabel: found?.label || "",
                      };
                      setDraft(next);
                      if (testingMic) startMicTest(next);
                    }}
                  >
                    <option value="">По умолчанию (как в Windows)</option>
                    {mics.map((m, i) => (
                      <option key={m.deviceId} value={m.deviceId}>
                        {m.label || `Микрофон ${i + 1}`}
                      </option>
                    ))}
                  </select>
                  {testingMic && activeMicLabel && (
                    <span style={{ fontSize: 11.5, color: micFellBack ? "#f27a7d" : "var(--green)" }}>
                      {micFellBack ? `⚠ Не открылся выбранный — работает: ${activeMicLabel}` : `Открыт: ${activeMicLabel}`}
                    </span>
                  )}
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
                      <option key={s.deviceId} value={s.deviceId}>
                        {s.label || `Выход ${i + 1}`}
                      </option>
                    ))}
                  </select>
                  {speakers.length === 0 && !audioPermError && (
                    <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                      Нажмите «Обновить устройства» или «Проверить», чтобы WebView2 показал список наушников и колонок.
                    </span>
                  )}
                </div>

                <div className="info-box" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <strong>Проверка микрофона</strong>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <button
                        className={`btn ${monitorSelf ? "btn-primary" : "btn-secondary"}`}
                        style={{ padding: "5px 10px", fontSize: 12 }}
                        onClick={() => setMonitorSelf((v) => !v)}
                        title="Включает прослушивание вашего голоса после шумодава и усиления"
                      >
                        {monitorSelf ? "Слышу себя: ВКЛ" : "Слышать себя"}
                      </button>
                      <button className={`btn ${testingMic ? "btn-danger" : "btn-secondary"}`} style={{ padding: "5px 12px", fontSize: 12.5 }} onClick={toggleMicTest}>
                        {testingMic ? "Остановить" : "Проверить"}
                      </button>
                    </div>
                  </div>
                  <div className="mic-meter">
                    <div
                      className="mic-meter-fill"
                      style={{
                        width: `${Math.min(100, Math.round(micLevel * 600))}%`,
                        background: micLevel > draft.vadThreshold ? "var(--green)" : "#5865f2",
                      }}
                    />
                    <div
                      className="mic-threshold-mark"
                      style={{ left: `${Math.min(98, Math.round(draft.vadThreshold * 600))}%` }}
                    />
                  </div>
                  <div className="field" style={{ gap: 4 }}>
                    <label style={{ fontSize: 11, display: "flex", justifyContent: "space-between" }}>
                      <span>Усиление микрофона (если друзья слышат тихо)</span>
                      <span>{Math.round((draft.micGain ?? 1.0) * 100)}%</span>
                    </label>
                    <input
                      type="range"
                      min={0.5}
                      max={4.0}
                      step={0.1}
                      value={draft.micGain ?? 1.0}
                      onChange={(e) => setDraft({ ...draft, micGain: parseFloat(e.target.value) })}
                      style={{ accentColor: "#23a55a" }}
                    />
                  </div>
                  {testingMic && micLevel > 0.001 && micLevel < 0.015 && (draft.micGain ?? 1.0) < 2.0 && (
                    <span style={{ fontSize: 11.5, color: "#f9d678" }}>
                      Сигнал микрофона тихий ({micLevel.toFixed(3)}) — попробуйте поднять усиление до 200–350%.
                    </span>
                  )}
                  <div className="field" style={{ gap: 4 }}>
                    <label style={{ fontSize: 11, display: "flex", justifyContent: "space-between" }}>
                      <span>Порог шумодава (ниже — полная тишина другу)</span>
                      <span style={{ color: gateOpen ? "var(--green)" : "var(--text-muted)" }}>
                        {testingMic
                          ? `${gateOpen ? "ОТКРЫТ" : "ЗАКРЫТ"} · уровень ${micLevel.toFixed(3)} · `
                          : ""}
                        порог {draft.vadThreshold.toFixed(3)}
                      </span>
                    </label>
                    <input
                      type="range"
                      min={0.001}
                      max={0.15}
                      step={0.001}
                      value={draft.vadThreshold}
                      onChange={(e) => setDraft({ ...draft, vadThreshold: parseFloat(e.target.value) })}
                      style={{ accentColor: "#5865f2" }}
                    />
                  </div>
                  {testingMic && (
                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      Активный шумодав: {activeNoiseMode === "gtcrn" ? "ИИ GTCRN" : activeNoiseMode === "rnnoise" ? "ИИ RNNoise (48 кГц)" : activeNoiseMode === "browser" ? "Стандартный (WebRTC)" : "Выключен"} · гейт закрывает паузы плавно (без шорохов)
                    </span>
                  )}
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
                  <>
                    <div className="toggle-row">
                      <div className="toggle-meta">
                        <strong>Клавиша разговора</strong>
                        <span>Удерживайте её, чтобы друзья вас слышали</span>
                      </div>
                      <button className="btn btn-secondary" onClick={() => setBindingKey("ptt")}>
                        {bindingKey === "ptt" ? "Нажмите клавишу..." : draft.pttKey}
                      </button>
                    </div>
                    <Toggle
                      title="Глобальный Push-to-Talk (поверх игр)"
                      desc="Работает даже когда окно свёрнуто или открыта игра"
                      checked={draft.globalPttEnabled !== false}
                      onChange={(v) => setDraft({ ...draft, globalPttEnabled: v })}
                    />
                  </>
                )}

                <div className="toggle-row">
                  <div className="toggle-meta">
                    <strong>Глобальная клавиша Mute</strong>
                    <span>Вкл/выкл микрофон поверх игр (правый клик не нужен)</span>
                  </div>
                  <button className="btn btn-secondary" onClick={() => setBindingKey("mute")}>
                    {bindingKey === "mute" ? "Нажмите..." : draft.globalMuteKey || "Нет"}
                  </button>
                </div>
                <div className="toggle-row">
                  <div className="toggle-meta">
                    <strong>Глобальная клавиша Deafen</strong>
                    <span>Вкл/выкл звук поверх игр</span>
                  </div>
                  <button className="btn btn-secondary" onClick={() => setBindingKey("deafen")}>
                    {bindingKey === "deafen" ? "Нажмите..." : draft.globalDeafenKey || "Нет"}
                  </button>
                </div>
                <Toggle
                  title="Оверлей говорящих поверх игр"
                  desc="Полупрозрачная плашка слева сверху с никами тех, кто говорит"
                  checked={!!draft.showOverlay}
                  onChange={(v) => {
                    setDraft({ ...draft, showOverlay: v });
                    invoke("set_overlay_visible", { visible: v }).catch(() => {});
                  }}
                />
                {(() => {
                  const binds = [
                    draft.inputMode === "ptt" && draft.pttKey ? { label: "PTT", key: draft.pttKey } : null,
                    draft.globalMuteKey ? { label: "Mute", key: draft.globalMuteKey } : null,
                    draft.globalDeafenKey ? { label: "Deafen", key: draft.globalDeafenKey } : null,
                  ].filter(Boolean) as Array<{ label: string; key: string }>;
                  const seen = new Map<string, string>();
                  const conflicts: string[] = [];
                  for (const b of binds) {
                    const prev = seen.get(b.key);
                    if (prev) conflicts.push(`${prev} и ${b.label} (${b.key})`);
                    else seen.set(b.key, b.label);
                  }
                  if (conflicts.length === 0) return null;
                  return (
                    <div className="info-box" style={{ borderColor: "var(--yellow)", color: "#f9d678", fontSize: 12 }}>
                      Конфликт клавиш: {conflicts.join(", ")} — лучше назначить разные кнопки.
                    </div>
                  );
                })()}

                <div className="field">
                  <label>Шумоподавление</label>
                  <select
                    className="select"
                    value={resolveNoiseMode(draft.noiseSuppressionMode, draft.noiseSuppression)}
                    onChange={(e) => {
                      const mode = e.target.value as NoiseSuppressionMode;
                      setDraft({
                        ...draft,
                        noiseSuppressionMode: mode,
                        noiseSuppression: mode !== "off",
                      });
                    }}
                  >
                    <option value="rnnoise">ИИ RNNoise (лёгкий, для любого ПК)</option>
                    <option value="gtcrn">ИИ GTCRN (тяжелее, лучше режет клавиатуру)</option>
                    <option value="browser">Стандартный (WebRTC)</option>
                    <option value="off">Выключено (для студийных микрофонов)</option>
                  </select>
                  <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    ИИ-шумодав убирает шорохи, клавиатуру, кулер и шипение даже во время речи. Изменение применяется на лету прямо во время разговора!
                  </span>
                </div>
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
                  Как работает связь <strong>без Radmin и без платного VPS</strong>: для поиска друзей используется зашифрованный канал сигналинга (по умолчанию <strong>ntfy.sh</strong>, всё шифруется ключом комнаты <strong>AES-256-GCM</strong>), а чат, файлы, голос и показ экрана идут <strong>напрямую между ПК через WebRTC</strong> (с российским и мировыми STUN-серверами). Если прямой NAT вдруг не пробьётся, сообщения всё равно доходят через зашифрованный канал.
                </div>

                <div className="diag-grid">
                  <div className="diag-stat">
                    <div className="diag-stat-label">Транспорт</div>
                    <div className="diag-stat-value" style={{ color: "var(--green)" }}>
                      WebRTC P2P
                    </div>
                  </div>
                  <div className="diag-stat">
                    <div className="diag-stat-label">Канал сигналинга (E2E)</div>
                    <div className="diag-stat-value" style={{ color: diag?.relayConnected ? "var(--green)" : "var(--yellow)" }}>
                      {diag ? (diag.relayConnected ? "Подключён" : "Нет связи") : "..."}
                    </div>
                  </div>
                  <div className="diag-stat">
                    <div className="diag-stat-label">Сервер сигналинга</div>
                    <div className="diag-stat-value" style={{ color: "var(--text-subtle)", fontSize: 13 }}>
                      {diag?.localRelayUrl || "https://ntfy.sh"}
                    </div>
                  </div>
                  <div className="diag-stat">
                    <div className="diag-stat-label">Друзья в сети</div>
                    <div className="diag-stat-value">
                      {`${peers.filter((p) => p.connected).length} / ${peers.length}`}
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

                {peers.length > 0 && (
                  <div className="info-box" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <strong style={{ marginBottom: 2 }}>Статус связи с друзьями</strong>
                    {peers.map((p) => {
                      const c = connectionLabel(p.connectionKind);
                      return (
                        <div key={p.peerId} style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 12.5 }}>
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                            <span>{p.name} {p.isCoordinator ? "👑" : ""}</span>
                            <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                              <span className="conn-badge" style={{ color: c.color }}>{c.label}</span>
                              {p.rttMs !== null && <span style={{ color: "var(--text-muted)" }}>{p.rttMs} мс</span>}
                            </span>
                          </div>
                          {p.lastError && !p.connected && (
                            <span style={{ fontSize: 11.5, color: "#f27a7d" }}>Причина: {p.lastError}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {diag && diag.recentLogs && diag.recentLogs.length > 0 && (
                  <div className="info-box" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <strong style={{ marginBottom: 2 }}>Журнал подключений</strong>
                    <div style={{ fontFamily: "Consolas, monospace", fontSize: 11, color: "var(--text-subtle)", maxHeight: 140, overflowY: "auto", display: "flex", flexDirection: "column", gap: 2 }}>
                      {diag.recentLogs.map((line, i) => (
                        <div key={i}>{line}</div>
                      ))}
                    </div>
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
                  <label>Свой сервер сигналинга ntfy (необязательно)</label>
                  <input
                    className="input"
                    placeholder="https://ntfy.sh (оставьте пустым для встроенного)"
                    value={draft.customRelayUrl}
                    onChange={(e) => setDraft({ ...draft, customRelayUrl: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label>Резервные серверы сигналинга (по одному в строке)</label>
                  <textarea
                    className="textarea"
                    style={{ minHeight: 54 }}
                    placeholder="https://ntfy.envs.net"
                    value={backupRelayText}
                    onChange={(e) => setBackupRelayText(e.target.value)}
                  />
                  <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    При сбое основного сервера MyDiscord автоматически переключится на запасной.
                  </span>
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

            {tab === "security" && (
              <>
                <h3 className="settings-section-title">Безопасность и защита от чужих</h3>
                <div className="info-box" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <strong style={{ color: "var(--green)" }}>Что защищает вас от случайных людей с GitHub:</strong>
                  <span>• У каждой комнаты свой скрытый сетевой ключ — чужое приложение MyDiscord даже не сможет начать разговор с вашим ПК.</span>
                  <span>• Файлы и P2P-обновления отдаются <strong>только</strong> подтверждённым участникам вашей комнаты.</span>
                  <span>• Никакие коды приглашения и ключи не хранятся на GitHub — они есть только у вас и ваших друзей.</span>
                </div>

                <Toggle
                  title="Подтверждать новых друзей вручную"
                  desc="Даже если код приглашения случайно утечёт, новый человек не попадёт в комнату без вашего нажатия «Принять» (уже знакомые друзья входят сразу)"
                  checked={draft.requireApproval}
                  onChange={(v) => setDraft({ ...draft, requireApproval: v })}
                />

                {pendingRequests.length > 0 && (
                  <div className="info-box" style={{ borderColor: "var(--yellow)", display: "flex", flexDirection: "column", gap: 8 }}>
                    <strong>Ожидают подтверждения ({pendingRequests.length})</strong>
                    {pendingRequests.map((req) => (
                      <div key={req.peerId} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <div className="avatar sm" style={{ background: req.color }}>
                            {req.name.charAt(0).toUpperCase()}
                          </div>
                          <div>
                            <div style={{ fontWeight: 600 }}>{req.name}</div>
                            <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                              {req.peerId.slice(0, 16)}...
                            </div>
                          </div>
                        </div>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button className="btn btn-success" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => onResolvePending(req.peerId, "approve")}>
                            Принять
                          </button>
                          <button className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => onResolvePending(req.peerId, "reject")}>
                            Отклонить
                          </button>
                          <button className="btn btn-danger" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => onResolvePending(req.peerId, "block")}>
                            Бан
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <Toggle
                  title="Принимать только подписанные пакеты (Ed25519)"
                  desc="Полностью блокирует старых клиентов без криптоподписи (включайте, когда все друзья на v0.4+)"
                  checked={!!draft.requireSignedSignals}
                  onChange={(v) => setDraft({ ...draft, requireSignedSignals: v })}
                />

                {peers.length > 0 && (
                  <div className="info-box" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <strong>Ключи подписи друзей (Ed25519 TOFU)</strong>
                    <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                      Если друг перенёс профиль на новый ПК без ключа и не подключается — сбросьте его пин здесь.
                    </span>
                    {peers.map((p) => (
                      <div key={p.peerId} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <span style={{ fontSize: 12.5 }}>{p.name} <span style={{ color: "var(--text-muted)", fontSize: 11 }}>({p.peerId.slice(0, 8)}...)</span></span>
                        <button
                          className="btn btn-secondary"
                          style={{ padding: "3px 9px", fontSize: 11.5 }}
                          onClick={async () => {
                            await invoke("reset_peer_pubkey", { peerId: p.peerId }).catch(() => {});
                            onToast(`Ключ подписи для «${p.name}» сброшен`, "info");
                          }}
                        >
                          Сбросить ключ
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="info-box" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <strong>Сбросить код приглашения (если код утёк)</strong>
                  <span>Создаёт новый секретный ключ комнаты. Старые коды перестанут работать мгновенно — нужно будет отправить друзьям новый код.</span>
                  <button
                    className="btn btn-secondary"
                    onClick={onRotateRoomSecret}
                    style={{ alignSelf: "flex-start" }}
                  >
                    <KeyRound size={14} /> Перевыпустить код комнаты
                  </button>
                </div>

                <div className="info-box" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <strong>Чёрный список ({blockedPeers.length})</strong>
                  {blockedPeers.length === 0 ? (
                    <span style={{ color: "var(--text-muted)" }}>Заблокированных пользователей нет.</span>
                  ) : (
                    blockedPeers.map((b) => (
                      <div key={b.peerId} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <div>
                          <div style={{ fontWeight: 600 }}>{b.name}</div>
                          <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>{b.peerId.slice(0, 18)}...</div>
                        </div>
                        <button className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => onUnblockPeer(b.peerId)}>
                          Разблокировать
                        </button>
                      </div>
                    ))
                  )}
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
                  title="Сворачивать в трей при закрытии"
                  desc="Крестик прячет окно в трей, чтобы не выкидывало из голоса"
                  checked={draft.closeToTray !== false}
                  onChange={(v) => setDraft({ ...draft, closeToTray: v })}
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
                <h3 className="settings-section-title" style={{ marginTop: 12 }}>Хранилище и кэш</h3>
                <div className="info-box" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5 }}>
                    <span>Медиа и файлы в кэше:</span>
                    <strong>{storageStats ? `${formatFileSize(storageStats.filesBytes)} (${storageStats.filesCount} шт.)` : "..."}</strong>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5 }}>
                    <span>Защищено («Хранить всегда»):</span>
                    <strong style={{ color: "#f0b232" }}>{storageStats ? `${formatFileSize(storageStats.protectedBytes)} (${storageStats.protectedCount} шт.)` : "..."}</strong>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5 }}>
                    <span>Обновления (для P2P-раздачи):</span>
                    <strong>{storageStats ? `${formatFileSize(storageStats.updatesBytes)} (${storageStats.updatesCount} шт.)` : "..."}</strong>
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                    <button
                      className="btn btn-secondary"
                      style={{ padding: "5px 10px", fontSize: 12 }}
                      onClick={async () => {
                        const freed = await invoke<number>("clear_media_cache", { forceAll: true }).catch(() => 0);
                        loadStorageStats();
                        onToast(`Освобождено ${formatFileSize(freed)} (файлы «Хранить всегда» сохранены)`, "success");
                      }}
                    >
                      Очистить кэш
                    </button>
                    <button
                      className="btn btn-secondary"
                      style={{ padding: "5px 10px", fontSize: 12 }}
                      onClick={async () => {
                        const freed = await invoke<number>("cleanup_old_updates_cmd").catch(() => 0);
                        loadStorageStats();
                        onToast(`Удалено старых установщиков: ${formatFileSize(freed)}`, "success");
                      }}
                    >
                      Удалить старые обновления
                    </button>
                  </div>
                  <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    Нажмите <strong>ПКМ</strong> по любому фото, видео или файлу → <strong>«Хранить всегда»</strong>, чтобы автоочистка никогда его не удаляла.
                  </span>
                </div>

                <div className="field">
                  <label>Максимальный размер кэша</label>
                  <select
                    className="select"
                    value={draft.cacheMaxMb ?? 1024}
                    onChange={(e) => setDraft({ ...draft, cacheMaxMb: parseInt(e.target.value, 10) })}
                  >
                    <option value={512}>512 МБ</option>
                    <option value={1024}>1 ГБ (рекомендуется)</option>
                    <option value={2048}>2 ГБ</option>
                    <option value={5120}>5 ГБ</option>
                    <option value={0}>Без лимита</option>
                  </select>
                </div>

                <div className="field">
                  <label>Автоматически чистить файлы старше</label>
                  <select
                    className="select"
                    value={draft.cacheMaxDays ?? 30}
                    onChange={(e) => setDraft({ ...draft, cacheMaxDays: parseInt(e.target.value, 10) })}
                  >
                    <option value={7}>7 дней</option>
                    <option value={30}>30 дней (рекомендуется)</option>
                    <option value={90}>90 дней</option>
                    <option value={0}>Не удалять по сроку</option>
                  </select>
                </div>

                <div className="field">
                  <label>Автозагрузка фото в чате (крупнее — по клику)</label>
                  <select
                    className="select"
                    value={draft.autoDownloadImageMaxMb ?? 8}
                    onChange={(e) => setDraft({ ...draft, autoDownloadImageMaxMb: parseInt(e.target.value, 10) })}
                  >
                    <option value={0}>Выключить автозагрузку</option>
                    <option value={2}>До 2 МБ</option>
                    <option value={5}>До 5 МБ</option>
                    <option value={8}>До 8 МБ (рекомендуется)</option>
                    <option value={15}>До 15 МБ</option>
                    <option value={25}>До 25 МБ</option>
                  </select>
                </div>

                <Toggle
                  title="Сжимать фото/скриншоты перед отправкой"
                  desc="Уменьшает скриншоты в 5–10 раз (WebP/JPEG до 1600px), экономит диск и трафик"
                  checked={draft.autoCompressImages !== false}
                  onChange={(v) => setDraft({ ...draft, autoCompressImages: v })}
                />

                <div className="info-box">
                  При включённом сворачивании в трей программа остаётся в фоне, чтобы не выкидывало из голоса. Полный выход — ПКМ по иконке в трее → <strong>«Закрыть полностью»</strong>.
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
