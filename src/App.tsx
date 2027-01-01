import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  Activity,
  Check,
  Copy,
  Crown,
  Download,
  Hash,
  Headphones,
  HeadphoneOff,
  Image as ImageIcon,
  Layers,
  Mic,
  MicOff,
  Monitor,
  MonitorOff,
  Paperclip,
  Phone,
  PhoneOff,
  Pin,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Send,
  Settings,
  ShieldAlert,
  Trash2,
  UserPlus,
  Volume2,
  X,
} from "lucide-react";
import {
  AVATAR_COLORS,
  connectionLabel,
  formatTime,
  type AppSettings,
  type AttachmentInfo,
  type BlockedPeer,
  type BootstrapState,
  type ChatMessage,
  type LocalUpdateArtifact,
  type PeerStatus,
  type ReactionInfo,
  type RoomConfig,
  type ToastNotice,
  type UpdateCheckResult,
  type UserProfile,
} from "./types";
import { useMesh } from "./hooks/useMesh";
import { WelcomeModal } from "./components/WelcomeModal";
import { SettingsModal } from "./components/SettingsModal";
import { ScreenStage, type StreamSourceItem } from "./components/ScreenStage";
import { MessageItem } from "./components/MessageItem";
import { NetworkMonitorModal } from "./components/NetworkMonitorModal";
import { AddRoomModal } from "./components/AddRoomModal";
import { MediaGalleryModal } from "./components/MediaGalleryModal";

function roomAvatarColor(roomId: string): string {
  const palette = ["#5865F2", "#3BA55C", "#9B59B6", "#E67E22", "#1ABC9C", "#EB459E", "#3498DB", "#F47B67"];
  let hash = 0;
  for (let i = 0; i < roomId.length; i++) {
    hash = (hash * 31 + roomId.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length];
}

function roomInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "M";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

function playBeep(freq = 540, duration = 0.08) {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = freq;
    gain.gain.value = 0.05;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + duration);
    setTimeout(() => ctx.close().catch(() => {}), 200);
  } catch {}
}

export default function App() {
  const [loading, setLoading] = useState(true);
  const [appVersion, setAppVersion] = useState("0.1.0");
  const [localPeerId, setLocalPeerId] = useState("");
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [room, setRoom] = useState<RoomConfig | null>(null);
  const [rooms, setRooms] = useState<RoomConfig[]>([]);
  const [inviteCode, setInviteCode] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [peers, setPeers] = useState<PeerStatus[]>([]);
  const [coordinatorPeerId, setCoordinatorPeerId] = useState<string | null>(null);
  const [localUpdate, setLocalUpdate] = useState<LocalUpdateArtifact | null>(null);
  const [blockedPeers, setBlockedPeers] = useState<BlockedPeer[]>([]);

  const [composerText, setComposerText] = useState("");
  const [pendingFiles, setPendingFiles] = useState<string[]>([]);
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [dragOver, setDragOver] = useState(false);

  // Search
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<ChatMessage[]>([]);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);

  // Modals / Popovers
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [monitorOpen, setMonitorOpen] = useState(false);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  const [addRoomOpen, setAddRoomOpen] = useState(false);
  const [roomCtxMenu, setRoomCtxMenu] = useState<{ room: RoomConfig; x: number; y: number } | null>(null);
  const [confirmRemoveRoom, setConfirmRemoveRoom] = useState<RoomConfig | null>(null);
  const [unreadByRoom, setUnreadByRoom] = useState<Record<string, number>>({});
  const [typingPeers, setTypingPeers] = useState<Record<string, { name: string; until: number }>>({});
  const lastTypingSentRef = useRef<number>(0);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [joinOtherCode, setJoinOtherCode] = useState("");
  const [volumePopover, setVolumePopover] = useState<{ peer: PeerStatus; x: number; y: number } | null>(null);

  // Screen stage
  const [stageVisible, setStageVisible] = useState(true);
  const [activeStageId, setActiveStageId] = useState<string | null>(null);

  // Downloads & updates
  const [fileProgress, setFileProgress] = useState<Record<string, number>>({});
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<number | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);

  const [toasts, setToasts] = useState<ToastNotice[]>([]);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const sendingMsgRef = useRef(false);
  const autoImageTriedRef = useRef<Set<string>>(new Set());
  const settingsRef = useRef<AppSettings | null>(null);
  settingsRef.current = settings;

  const pushToast = useCallback((text: string, kind: "info" | "success" | "warn" | "error" = "info") => {
    const id = `${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev.slice(-4), { id, text, kind }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4200);
  }, []);

  const defaultSettings: AppSettings = useMemo(
    () => ({
      micDeviceId: "",
      micDeviceLabel: "",
      speakerDeviceId: "",
      noiseSuppression: true,
      noiseSuppressionMode: "rnnoise",
      echoCancellation: true,
      autoGainControl: true,
      inputMode: "vad",
      pttKey: "KeyV",
      globalPttEnabled: true,
      globalMuteKey: "F9",
      globalDeafenKey: "F10",
      vadThreshold: 0.06,
      micGain: 1.0,
      peerVolumes: {},
      screenResolution: "1080p",
      screenFps: 30,
      screenShareAudio: true,
      showStreamStats: false,
      streamVolume: 0.8,
      networkMode: "auto",
      enableLanDiscovery: true,
      customRelayUrl: "",
      backupRelayUrls: ["https://ntfy.envs.net"],
      stunServers: [
        "stun:stun.l.google.com:19302",
        "stun:stun1.l.google.com:19302",
        "stun:stun.cloudflare.com:3478",
        "stun:stun.sipnet.ru:3478",
      ],
      turnServer: null,
      autoReconnect: true,
      requireApproval: true,
      requireSignedSignals: false,
      autoCheckUpdates: true,
      updatePriority: "p2p_first",
      githubRepo: "LeonLando/MyDiscord",
      shareUpdatesP2p: true,
      notifyMessages: true,
      notifyPeerJoin: true,
      compactMode: false,
      soundEffects: true,
      closeToTray: true,
      showOverlay: false,
      cacheMaxMb: 1024,
      cacheMaxDays: 30,
      autoCompressImages: true,
      autoDownloadImageMaxMb: 8,
    }),
    []
  );

  const [initialPeers, setInitialPeers] = useState<PeerStatus[]>([]);
  const handleCheckUpdatesRef = useRef<(silent?: boolean) => Promise<void>>(async () => {});

  const handleIncomingChat = useCallback(
    (msg: ChatMessage) => {
      setMessages((prev) => {
        if (prev.some((m) => m.id === msg.id)) return prev;
        return [...prev, msg].sort((a, b) => a.createdAt - b.createdAt);
      });
      if (document.hidden && settingsRef.current?.notifyMessages) {
        const preview = msg.content || "Файл";
        pushToast(`${msg.authorName}: ${preview}`, "info");
        setUnreadByRoom((prev) => ({ ...prev, [msg.roomId]: (prev[msg.roomId] || 0) + 1 }));
        if (typeof Notification !== "undefined") {
          if (Notification.permission === "granted") {
            new Notification(msg.authorName, { body: preview });
          } else if (Notification.permission === "default") {
            Notification.requestPermission().catch(() => {});
          }
        }
      }
      if (settingsRef.current?.soundEffects) playBeep(460, 0.06);
    },
    [pushToast]
  );

  const handleMessageEdited = useCallback((messageId: string, content: string, editedAt: number) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === messageId ? { ...m, content, editedAt } : m))
    );
  }, []);

  const handleMessageDeleted = useCallback((messageId: string) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === messageId ? { ...m, content: "", deleted: true, pinned: false } : m))
    );
  }, []);

  const handleMessagePinned = useCallback((messageId: string, pinned: boolean) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === messageId ? { ...m, pinned } : m))
    );
  }, []);

  const handleMessageDelivered = useCallback((messageId: string) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === messageId ? { ...m, delivered: true } : m))
    );
  }, []);

  const handleTyping = useCallback((peerId: string, name: string) => {
    setTypingPeers((prev) => ({ ...prev, [peerId]: { name, until: Date.now() + 3800 } }));
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => {
      const now = Date.now();
      setTypingPeers((prev) => {
        const next: Record<string, { name: string; until: number }> = {};
        let changed = false;
        for (const [pid, info] of Object.entries(prev)) {
          if (info.until > now) next[pid] = info;
          else changed = true;
        }
        return changed ? next : prev;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  // Clear unread count for active room when window regains focus
  useEffect(() => {
    const onFocus = () => {
      if (room?.roomId) {
        setUnreadByRoom((prev) => {
          if (!prev[room.roomId]) return prev;
          const next = { ...prev };
          delete next[room.roomId];
          return next;
        });
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [room?.roomId]);

  const handleIncomingReaction = useCallback((r: ReactionInfo) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== r.messageId) return m;
        const filtered = m.reactions.filter(
          (old) => !(old.emoji === r.emoji && old.authorId === r.authorId)
        );
        return { ...m, reactions: [...filtered, r] };
      })
    );
  }, []);

  const handleFileProgress = useCallback((id: string, percent: number) => {
    setFileProgress((prev) => ({ ...prev, [id]: percent }));
  }, []);

  const handleUpdateProgress = useCallback((percent: number) => {
    setUpdateProgress(percent);
  }, []);

  const handlePeerUpdateOffer = useCallback(() => {
    if (settingsRef.current?.autoCheckUpdates) {
      handleCheckUpdatesRef.current(true);
    }
  }, []);

  const rtc = useMesh({
    localPeerId,
    appVersion,
    profile,
    roomId: room?.roomId || null,
    settings: settings || defaultSettings,
    initialPeers,
    onChatMessage: handleIncomingChat,
    onReaction: handleIncomingReaction,
    onMessageEdited: handleMessageEdited,
    onMessageDeleted: handleMessageDeleted,
    onMessagePinned: handleMessagePinned,
    onMessageDelivered: handleMessageDelivered,
    onTyping: handleTyping,
    onFileProgress: handleFileProgress,
    onUpdateProgress: handleUpdateProgress,
    onPeerUpdateOffer: handlePeerUpdateOffer,
    onToast: pushToast,
  });

  const pendingRequests = rtc.pendingRequests;

  useEffect(() => {
    setPeers(rtc.peers);
    const coord = rtc.peers.find((p) => p.isCoordinator);
    setCoordinatorPeerId(coord ? coord.peerId : localPeerId || null);
  }, [rtc.peers, localPeerId]);

  const handleCheckUpdates = useCallback(
    async (silent = false) => {
      setCheckingUpdate(true);
      try {
        const res = await invoke<UpdateCheckResult>("check_for_updates", {
          peerOffers: rtc.getPeerUpdateOffers(),
        });
        setUpdateCheck(res);
        if (res.updateAvailable) {
          setUpdateBannerDismissed(false);
          if (!silent) {
            pushToast(
              `Доступно обновление v${res.latestVersion} (${res.source === "p2p" ? "P2P" : "GitHub"})`,
              "success"
            );
          }
        } else if (!silent) {
          pushToast("У вас последняя версия", "info");
        }
      } catch (e) {
        if (!silent) pushToast(String(e), "warn");
      } finally {
        setCheckingUpdate(false);
      }
    },
    [pushToast, rtc.getPeerUpdateOffers]
  );

  handleCheckUpdatesRef.current = handleCheckUpdates;

  // Bootstrap app state on launch
  useEffect(() => {
    invoke<BootstrapState>("get_bootstrap_state")
      .then((st) => {
        setAppVersion(st.appVersion);
        setLocalPeerId(st.localPeerId);
        setProfile(st.profile);
        setRoom(st.room);
        setRooms(st.rooms && st.rooms.length > 0 ? st.rooms : st.room ? [st.room] : []);
        setInviteCode(st.inviteCode);
        setSettings(st.settings);
        setLocalUpdate(st.localUpdateArtifact);
        setMessages(st.messages);
        setInitialPeers(st.peers);
        setPeers(st.peers);
        setCoordinatorPeerId(st.coordinatorPeerId);
        setBlockedPeers(st.blockedPeers || []);
        setLoading(false);

        if (st.settings.autoCheckUpdates) {
          setTimeout(() => {
            handleCheckUpdates(true);
          }, 2200);
        }
      })
      .catch((e) => {
        pushToast(`Ошибка запуска: ${String(e)}`, "error");
        setLoading(false);
      });
  }, [handleCheckUpdates, pushToast]);

  // Subscribe to backend events (peer/chat events are handled directly inside useMesh)
  useEffect(() => {
    const unlisteners: Promise<() => void>[] = [];

    unlisteners.push(
      listen<{ percent: number }>("update-download-progress", (ev) => {
        setUpdateProgress(ev.payload.percent);
      })
    );

    unlisteners.push(
      listen<LocalUpdateArtifact>("local-update-changed", (ev) => {
        setLocalUpdate(ev.payload);
      })
    );

    unlisteners.push(
      listen<BlockedPeer[]>("blocked-peers-updated", (ev) => {
        setBlockedPeers(ev.payload);
      })
    );

    // Tauri native drag-and-drop files
    const webview = getCurrentWebview();
    unlisteners.push(
      webview.onDragDropEvent((event) => {
        if (event.payload.type === "over") {
          setDragOver(true);
        } else if (event.payload.type === "leave") {
          setDragOver(false);
        } else if (event.payload.type === "drop") {
          setDragOver(false);
          const paths = event.payload.paths;
          if (paths && paths.length > 0) {
            setPendingFiles((prev) => [...prev, ...paths]);
          }
        }
      })
    );

    return () => {
      for (const p of unlisteners) p.then((fn) => fn()).catch(() => {});
    };
  }, [handleCheckUpdates, pushToast]);

  // Ctrl+F focuses chat search bar
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Auto-scroll to bottom on new messages (only when not searching)
  useEffect(() => {
    if (!searchQuery.trim()) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages.length, searchQuery]);

  // Live debounced search via SQLite
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults([]);
      return;
    }
    const t = window.setTimeout(() => {
      invoke<ChatMessage[]>("search_messages", { query: q })
        .then(setSearchResults)
        .catch(() => {});
    }, 180);
    return () => window.clearTimeout(t);
  }, [searchQuery]);

  // Screen stage sources (only show live streams whose owner is actively screenSharing!)
  const streamSources: StreamSourceItem[] = useMemo(() => {
    const list: StreamSourceItem[] = [];
    for (const [peerId, stream] of Object.entries(rtc.remoteScreens)) {
      const p = peers.find((x) => x.peerId === peerId);
      const hasLiveVideo = stream.getVideoTracks().some((t) => t.readyState === "live");
      if (!p?.screenSharing || !hasLiveVideo) continue;
      list.push({
        id: peerId,
        label: `Экран: ${p.name || "Друг"}`,
        stream,
        isSelf: false,
        stats: rtc.streamStats[peerId],
      });
    }
    if (rtc.localScreenStream) {
      list.push({
        id: "self",
        label: "Ваш экран (предпросмотр)",
        stream: rtc.localScreenStream,
        isSelf: true,
      });
    }
    return list;
  }, [rtc.remoteScreens, rtc.localScreenStream, rtc.streamStats, peers]);

  useEffect(() => {
    if (streamSources.length > 0 && !activeStageId) {
      setActiveStageId(streamSources[0].id);
      setStageVisible(true);
    } else if (streamSources.length === 0) {
      setActiveStageId(null);
    }
  }, [streamSources, activeStageId]);

  // Handlers
  const handleCreateRoom = async (name: string, color: string, roomName: string) => {
    if (rtc.inVoice) rtc.leaveVoice();
    const p = await invoke<UserProfile>("save_profile", { name, color });
    setProfile(p);
    const res = await invoke<{ room: RoomConfig; rooms?: RoomConfig[]; inviteCode: string }>("create_room", { roomName });
    rtc.resetForRoom();
    setRoom(res.room);
    if (res.rooms) setRooms(res.rooms);
    setInviteCode(res.inviteCode);
    setMessages([]);
    setInviteModalOpen(true);
    pushToast("Комната создана! Скопируйте код и отправьте друзьям", "success");
  };

  const handleJoinRoom = async (name: string, color: string, code: string) => {
    if (rtc.inVoice) rtc.leaveVoice();
    const p = await invoke<UserProfile>("save_profile", { name, color });
    setProfile(p);
    const res = await invoke<{ room: RoomConfig; rooms?: RoomConfig[]; inviteCode: string; messages: ChatMessage[] }>(
      "join_room_by_invite",
      { inviteCode: code }
    );
    rtc.resetForRoom();
    setRoom(res.room);
    if (res.rooms) setRooms(res.rooms);
    setInviteCode(res.inviteCode);
    setMessages(res.messages);
    pushToast(`Подключаемся к комнате «${res.room.roomName}»...`, "success");
  };

  const handleSwitchRoom = async (targetRoomId: string) => {
    if (targetRoomId === room?.roomId) return;
    try {
      if (rtc.inVoice) rtc.leaveVoice();
      const res = await invoke<{ room: RoomConfig; rooms: RoomConfig[]; inviteCode: string; messages: ChatMessage[] }>(
        "switch_room",
        { roomId: targetRoomId }
      );
      rtc.resetForRoom();
      setRoom(res.room);
      setRooms(res.rooms);
      setInviteCode(res.inviteCode);
      setMessages(res.messages);
      setSearchQuery("");
      setReplyTo(null);
      setTypingPeers({});
      setPendingFiles([]);
      setUnreadByRoom((prev) => {
        const next = { ...prev };
        delete next[targetRoomId];
        return next;
      });
      pushToast(`Комната: «${res.room.roomName}»`, "info");
    } catch (e) {
      pushToast(`Не удалось переключить комнату: ${String(e)}`, "error");
    }
  };

  const handleRemoveRoom = (target: RoomConfig) => {
    setRoomCtxMenu(null);
    setConfirmRemoveRoom(target);
  };

  const confirmRemoveRoomNow = async () => {
    const target = confirmRemoveRoom;
    setConfirmRemoveRoom(null);
    if (!target) return;
    try {
      if (target.roomId === room?.roomId && rtc.inVoice) rtc.leaveVoice();
      const res = await invoke<{ room: RoomConfig | null; rooms: RoomConfig[]; inviteCode: string | null; messages: ChatMessage[] }>(
        "remove_room",
        { roomId: target.roomId }
      );
      if (target.roomId === room?.roomId) {
        rtc.resetForRoom();
        setRoom(res.room);
        setInviteCode(res.inviteCode);
        setMessages(res.messages);
      }
      setRooms(res.rooms);
      pushToast(`Вы вышли из «${target.roomName}»`, "info");
    } catch (e) {
      pushToast(String(e), "error");
    }
  };

  const handleSendMessage = async () => {
    const text = composerText.trim();
    if ((!text && pendingFiles.length === 0) || sendingMsgRef.current) return;
    sendingMsgRef.current = true;
    try {
      const msg = await invoke<ChatMessage>("send_message", {
        content: text,
        replyToId: replyTo?.id || null,
        filePaths: pendingFiles,
      });
      setMessages((prev) => [...prev, msg]);
      rtc.broadcastChatMessage(msg);
      setComposerText("");
      setPendingFiles([]);
      setReplyTo(null);
      if (composerRef.current) {
        composerRef.current.style.height = "auto";
        composerRef.current.focus();
      }
    } catch (e) {
      pushToast(`Не удалось отправить: ${String(e)}`, "error");
    } finally {
      sendingMsgRef.current = false;
    }
  };

  const handlePickFiles = async () => {
    try {
      const sel = await openDialog({ multiple: true });
      if (!sel) return;
      const arr = Array.isArray(sel) ? sel : [sel];
      setPendingFiles((prev) => [...prev, ...arr]);
    } catch {}
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith("image/")) {
        e.preventDefault();
        const file = item.getAsFile();
        if (!file) continue;
        const reader = new FileReader();
        reader.onload = async () => {
          const rawDataUrl = String(reader.result || "");
          let finalDataUrl = rawDataUrl;
          let finalMime = file.type;
          // Compress pasted screenshots/photos (max 1600px WebP, ~5-10x smaller than raw PNG)
          if (settingsRef.current?.autoCompressImages !== false) {
            try {
              const img = new Image();
              await new Promise<void>((res, rej) => {
                img.onload = () => res();
                img.onerror = () => rej();
                img.src = rawDataUrl;
              });
              const maxDim = 1600;
              let w = img.naturalWidth || img.width;
              let h = img.naturalHeight || img.height;
              if (w > maxDim || h > maxDim) {
                const scale = maxDim / Math.max(w, h);
                w = Math.round(w * scale);
                h = Math.round(h * scale);
              }
              const canvas = document.createElement("canvas");
              canvas.width = w;
              canvas.height = h;
              const ctx = canvas.getContext("2d");
              if (ctx) {
                ctx.drawImage(img, 0, 0, w, h);
                const webp = canvas.toDataURL("image/webp", 0.84);
                if (webp.startsWith("data:image/webp") && webp.length < rawDataUrl.length) {
                  finalDataUrl = webp;
                  finalMime = "image/webp";
                } else {
                  const jpg = canvas.toDataURL("image/jpeg", 0.84);
                  if (jpg.length < rawDataUrl.length) {
                    finalDataUrl = jpg;
                    finalMime = "image/jpeg";
                  }
                }
              }
            } catch {}
          }
          const base64 = finalDataUrl.split(",")[1];
          if (!base64) return;
          try {
            const msg = await invoke<ChatMessage>("send_clipboard_image", {
              base64Data: base64,
              mimeType: finalMime,
              content: composerText.trim(),
            });
            setMessages((prev) => [...prev, msg]);
            rtc.broadcastChatMessage(msg);
            setComposerText("");
            pushToast("Скриншот отправлен", "success");
          } catch (err) {
            pushToast(`Ошибка отправки скриншота: ${String(err)}`, "error");
          }
        };
        reader.readAsDataURL(file);
        return;
      }
    }
  };

  const handleEditMessage = async (messageId: string, content: string) => {
    try {
      const editedAt = await invoke<number>("edit_message", { messageId, content });
      handleMessageEdited(messageId, content, editedAt);
      rtc.broadcastEditMessage(messageId, content, editedAt);
    } catch (e) {
      pushToast(String(e), "error");
    }
  };

  const handleDeleteMessage = async (messageId: string) => {
    try {
      await invoke("delete_message", { messageId });
      handleMessageDeleted(messageId);
      rtc.broadcastDeleteMessage(messageId);
    } catch (e) {
      pushToast(String(e), "error");
    }
  };

  const handleTogglePin = async (messageId: string, pinned: boolean) => {
    try {
      await invoke("pin_message", { messageId, pinned });
      handleMessagePinned(messageId, pinned);
      rtc.broadcastPinMessage(messageId, pinned);
    } catch (e) {
      pushToast(String(e), "error");
    }
  };

  const handleToggleReaction = async (messageId: string, emoji: string, remove: boolean) => {
    try {
      const r = await invoke<ReactionInfo>("toggle_reaction", { messageId, emoji, remove });
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== r.messageId) return m;
          const filtered = m.reactions.filter(
            (old) => !(old.emoji === r.emoji && old.authorId === r.authorId)
          );
          return { ...m, reactions: [...filtered, r] };
        })
      );
      rtc.broadcastReaction(r);
    } catch (e) {
      pushToast(`Ошибка реакции: ${String(e)}`, "error");
    }
  };

  const handleDownloadAttachment = useCallback(
    async (att: AttachmentInfo, silent = false) => {
      setFileProgress((prev) => ({ ...prev, [att.id]: 1 }));
      try {
        const path = await rtc.downloadAttachment(att);
        setFileProgress((prev) => ({ ...prev, [att.id]: 100 }));
        setMessages((prev) =>
          prev.map((m) => ({
            ...m,
            attachments: m.attachments.map((a) =>
              a.id === att.id ? { ...a, localPath: path } : a
            ),
          }))
        );
        if (!silent) pushToast(`Скачано: ${att.fileName}`, "success");
      } catch (e) {
        setFileProgress((prev) => {
          const next = { ...prev };
          delete next[att.id];
          return next;
        });
        if (!silent) pushToast(`Не удалось скачать файл: ${String(e)}`, "error");
      }
    },
    [pushToast, rtc.downloadAttachment]
  );

  const handleToggleKeepForever = useCallback(
    async (attachmentId: string, keep: boolean) => {
      try {
        await invoke("set_attachment_keep_forever", { attachmentId, keepForever: keep });
        setMessages((prev) =>
          prev.map((m) => ({
            ...m,
            attachments: m.attachments.map((a) =>
              a.id === attachmentId ? { ...a, keepForever: keep } : a
            ),
          }))
        );
        pushToast(
          keep
            ? "Файл защищён от автоочистки («Хранить всегда»)"
            : "Защита снята — файл будет участвовать в автоочистке",
          "success"
        );
      } catch (e) {
        pushToast(String(e), "error");
      }
    },
    [pushToast]
  );

  // Telegram-style auto-download for incoming images (up to configured limit, default 8 MB)
  const connectedPeerCount = peers.filter((p) => p.connected).length;
  useEffect(() => {
    if (connectedPeerCount === 0 || rtc.waitingApproval) {
      autoImageTriedRef.current.clear();
      return;
    }
    const maxBytes = (settings?.autoDownloadImageMaxMb ?? 8) * 1024 * 1024;
    for (const m of messages) {
      for (const att of m.attachments) {
        if (!att.isImage || att.localPath) continue;
        if (att.fileSize > maxBytes) continue;
        if (autoImageTriedRef.current.has(att.id)) continue;
        autoImageTriedRef.current.add(att.id);
        handleDownloadAttachment(att, true);
      }
    }
  }, [messages, connectedPeerCount, rtc.waitingApproval, settings?.autoDownloadImageMaxMb, handleDownloadAttachment]);

  const handleJumpToMessage = (id: string) => {
    const el = document.getElementById(`msg-${id}`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      setHighlightedMsgId(id);
      setTimeout(() => setHighlightedMsgId(null), 1700);
    }
  };

  const handleSaveSettings = async (next: AppSettings) => {
    const saved = await invoke<AppSettings>("save_settings", { settings: next });
    setSettings(saved);
  };

  const handleSaveProfile = async (name: string, color: string) => {
    const saved = await invoke<UserProfile>("save_profile", { name, color });
    setProfile(saved);
  };

  const handleCopyInvite = async () => {
    try {
      const fresh = await invoke<string>("get_invite_code");
      setInviteCode(fresh);
      await navigator.clipboard.writeText(fresh);
      setCopiedInvite(true);
      pushToast("Код приглашения скопирован!", "success");
      setTimeout(() => setCopiedInvite(false), 2000);
    } catch (e) {
      pushToast(String(e), "error");
    }
  };

  const handleInstallUpdate = async (info: UpdateCheckResult) => {
    setUpdateProgress(1);
    pushToast(
      `Скачиваем обновление v${info.latestVersion} (${
        info.source === "p2p" ? "напрямую от друга" : "с GitHub"
      })...`,
      "info"
    );
    try {
      if (info.source === "p2p" && info.sourcePeerId && info.latestVersion && info.fileName) {
        try {
          await rtc.downloadViaP2P(
            info.sourcePeerId,
            "update",
            info.latestVersion,
            info.fileName,
            info.fileSize || 0,
            info.sha256 || "",
            info.latestVersion,
            info.releaseNotes || ""
          );
          return;
        } catch (p2pErr) {
          if (settings?.updatePriority === "p2p_only") {
            throw p2pErr;
          }
          pushToast("P2P-передача прервалась — переключаемся на GitHub...", "warn");
        }
      }
      await invoke("download_and_install_github_update", { info });
    } catch (e) {
      setUpdateProgress(null);
      pushToast(`Ошибка обновления: ${String(e)}`, "error");
    }
  };

  const handlePeerVolumeChange = async (peerId: string, volume: number) => {
    if (!settings) return;
    const next: AppSettings = {
      ...settings,
      peerVolumes: { ...settings.peerVolumes, [peerId]: volume },
    };
    setSettings(next);
    invoke("save_settings", { settings: next }).catch(() => {});
  };

  const localIsCoordinator = coordinatorPeerId === localPeerId;
  const connectedPeers = peers.filter((p) => p.connected);
  const voicePeers = connectedPeers.filter((p) => p.inVoice);
  const offlinePeers = peers.filter((p) => !p.connected);
  const msgById = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);

  if (loading || !settings) {
    return (
      <div className="app-shell" style={{ alignItems: "center", justifyContent: "center", flexDirection: "column", gap: 12 }}>
        <div className="room-logo" style={{ width: 48, height: 48 }}>
          <Radio size={24} color="#fff" />
        </div>
        <div style={{ color: "var(--text-subtle)", fontWeight: 600 }}>Запуск MyDiscord...</div>
      </div>
    );
  }

  return (
    <div
      className="app-shell"
      onClick={() => {
        if (volumePopover) setVolumePopover(null);
        if (roomCtxMenu) setRoomCtxMenu(null);
      }}
    >
      {dragOver && (
        <div className="drop-overlay">
          <div className="drop-overlay-box">
            <Paperclip size={40} color="#8b95ff" />
            <h3>Отпустите файлы для отправки</h3>
            <p>Они добавятся в текущее сообщение</p>
          </div>
        </div>
      )}

      {(!profile || !room) && (
        <WelcomeModal
          initialName={profile?.name}
          initialColor={profile?.color}
          onCreate={handleCreateRoom}
          onJoin={handleJoinRoom}
        />
      )}

      {/* Full lockdown screen for unapproved newcomers — zero chat, voice, peer list, or media visible! */}
      {rtc.waitingApproval && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            left: 68,
            zIndex: 850,
            background: "var(--bg-primary)",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 14,
            padding: 32,
            textAlign: "center",
          }}
        >
          <div
            style={{
              width: 60,
              height: 60,
              borderRadius: "50%",
              background: "rgba(240, 178, 50, 0.16)",
              border: "2px solid rgba(240, 178, 50, 0.5)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <ShieldAlert size={28} color="#f0b232" />
          </div>
          <h2 style={{ margin: 0, fontSize: 21 }}>Ожидание одобрения</h2>
          <p style={{ margin: 0, maxWidth: 420, color: "var(--text-subtle)", lineHeight: 1.5 }}>
            Запрос на вход в комнату <strong>«{room?.roomName || "MyDiscord"}»</strong> отправлен.
            Пока кто-то из участников комнаты не нажмёт <strong>«Принять»</strong>, чат, голос,
            список участников и файлы полностью скрыты.
          </p>
        </div>
      )}

      {/* DISCORD-STYLE ROOM RAIL */}
      <nav className="rooms-rail" aria-label="Комнаты">
        {rooms.map((r) => {
          const isActive = r.roomId === room?.roomId;
          const rColor = r.color || roomAvatarColor(r.roomId);
          const unread = unreadByRoom[r.roomId] || 0;
          return (
            <div key={r.roomId} className={`room-rail-wrap ${isActive ? "active" : ""}`}>
              <span className="room-rail-pill" />
              <button
                className="room-rail-btn"
                style={{ background: isActive ? rColor : undefined }}
                title={`${r.roomName} (ПКМ — меню и цвет)`}
                onClick={() => handleSwitchRoom(r.roomId)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setRoomCtxMenu({ room: r, x: e.clientX, y: e.clientY });
                }}
                onMouseEnter={(e) => {
                  if (!isActive) e.currentTarget.style.background = rColor;
                }}
                onMouseLeave={(e) => {
                  if (!isActive) e.currentTarget.style.background = "";
                }}
              >
                {roomInitials(r.roomName)}
              </button>
              {isActive && pendingRequests.length > 0 && (
                <span
                  title={`Запросы на вход: ${pendingRequests.length}`}
                  style={{
                    position: "absolute",
                    right: 8,
                    top: 0,
                    width: 12,
                    height: 12,
                    borderRadius: "50%",
                    background: "var(--yellow)",
                    border: "2px solid var(--bg-tertiary)",
                    pointerEvents: "none",
                  }}
                />
              )}
              {unread > 0 && (
                <span
                  style={{
                    position: "absolute",
                    right: 8,
                    bottom: 0,
                    minWidth: 18,
                    height: 18,
                    borderRadius: 99,
                    background: "var(--red)",
                    color: "#fff",
                    fontSize: 10.5,
                    fontWeight: 700,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    padding: "0 4px",
                    border: "2px solid var(--bg-tertiary)",
                    pointerEvents: "none",
                  }}
                >
                  {unread > 99 ? "99+" : unread}
                </span>
              )}
            </div>
          );
        })}

        <div className="room-rail-sep" />

        <div className="room-rail-wrap">
          <button
            className="room-rail-add"
            title="Добавить или создать комнату"
            onClick={() => setAddRoomOpen(true)}
          >
            <Plus size={22} />
          </button>
        </div>
      </nav>

      {/* SIDEBAR */}
      <aside className="sidebar">
        <div className="sidebar-header">
          <div className="room-title-wrap">
            <div className="room-logo">
              <Radio size={15} color="#fff" />
            </div>
            <span className="room-title">{room?.roomName || "MyDiscord"}</span>
          </div>
          <button
            className="icon-btn"
            title="Пригласить друга"
            onClick={async () => {
              setInviteModalOpen(true);
              if (room) {
                invoke<string>("get_invite_code").then(setInviteCode).catch(() => {});
              }
            }}
          >
            <UserPlus size={17} />
          </button>
        </div>

        <div className="sidebar-scroll">
          {/* Voice section */}
          <div>
            <div className="section-header">
              <span>Голосовой канал</span>
              <span>{voicePeers.length + (rtc.inVoice ? 1 : 0)}</span>
            </div>

            <div className="voice-card">
              {rtc.waitingApproval ? (
                <button
                  className="voice-action-btn"
                  disabled
                  style={{ opacity: 0.75, background: "rgba(240, 178, 50, 0.16)", color: "#f9d678" }}
                  title="Участники комнаты должны одобрить ваш вход"
                >
                  <ShieldAlert size={15} />
                  Ждём одобрения…
                </button>
              ) : !rtc.inVoice ? (
                <button className="voice-action-btn join" onClick={rtc.joinVoice}>
                  <Phone size={15} />
                  Войти в голос
                </button>
              ) : (
                <button className="voice-action-btn leave" onClick={rtc.leaveVoice}>
                  <PhoneOff size={15} />
                  Выйти из голоса
                </button>
              )}

              {(rtc.inVoice || voicePeers.length > 0) && (
                <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 8 }}>
                  {rtc.inVoice && profile && (
                    <div className={`peer-row ${rtc.localSpeaking ? "speaking" : ""}`}>
                      <div
                        className={`avatar sm ${rtc.localSpeaking ? "speaking" : ""}`}
                        style={{ background: profile.color }}
                        title={
                          rtc.localSpeaking
                            ? "Голос уходит друзьям по сети"
                            : rtc.localGateOpen && connectedPeers.length > 0 && !rtc.localSendingRtp
                            ? "Микрофон открыт, но звук пока не уходит по сети"
                            : undefined
                        }
                      >
                        {profile.name.charAt(0).toUpperCase()}
                      </div>
                      <div className="peer-info">
                        <div className="peer-name-line">
                          <span className="peer-name">{profile.name} (вы)</span>
                          {localIsCoordinator && (
                            <span title="Вы сейчас координатор комнаты" style={{ display: "flex" }}>
                              <Crown size={12} color="#f0b232" />
                            </span>
                          )}
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        {rtc.screenSharing && (
                          <span
                            className="live-pill"
                            onClick={() => {
                              setActiveStageId("self");
                              setStageVisible(true);
                            }}
                          >
                            ЭФИР
                          </span>
                        )}
                        {rtc.localGateOpen && connectedPeers.length > 0 && !rtc.localSendingRtp && !rtc.muted && !rtc.deafened && (
                          <span
                            title="Голос пока не уходит друзьям по сети"
                            style={{ fontSize: 10, color: "#f0b232", fontWeight: 600 }}
                          >
                            нет RTP
                          </span>
                        )}
                        {rtc.muted && <MicOff size={13} color="var(--red)" />}
                        {rtc.deafened && <HeadphoneOff size={13} color="var(--red)" />}
                      </div>
                    </div>
                  )}

                  {voicePeers.map((p) => {
                    const speaking = !!rtc.speakingPeers[p.peerId];
                    const ice = rtc.iceStates[p.peerId];
                    return (
                      <div
                        key={p.peerId}
                        className={`peer-row ${speaking ? "speaking" : ""}`}
                        style={{ cursor: "pointer" }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setVolumePopover({ peer: p, x: e.clientX, y: e.clientY });
                        }}
                        title="Клик — громкость этого друга"
                      >
                        <div
                          className={`avatar sm ${speaking ? "speaking" : ""}`}
                          style={{ background: p.color }}
                        >
                          {p.name.charAt(0).toUpperCase()}
                        </div>
                        <div className="peer-info">
                          <div className="peer-name-line">
                            <span className="peer-name">{p.name}</span>
                            {p.isCoordinator && <Crown size={12} color="#f0b232" />}
                          </div>
                          {ice && (
                            <div className="peer-sub">
                              <span style={{ color: ice.state === "connected" || ice.state === "completed" ? "var(--green)" : "var(--yellow)" }}>
                                {ice.state === "connected" || ice.state === "completed"
                                  ? ice.kind === "relay"
                                    ? "Через Relay"
                                    : "Голос напрямую"
                                  : "Соединение..."}
                              </span>
                            </div>
                          )}
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                          {p.screenSharing && (
                            <span
                              className="live-pill"
                              onClick={(e) => {
                                e.stopPropagation();
                                setActiveStageId(p.peerId);
                                setStageVisible(true);
                              }}
                            >
                              ЭФИР
                            </span>
                          )}
                          {p.muted && <MicOff size={13} color="var(--red)" />}
                          {p.deafened && <HeadphoneOff size={13} color="var(--red)" />}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Online friends */}
          <div>
            <div className="section-header">
              <span>В сети — {connectedPeers.length + 1}</span>
              <button
                className="icon-btn"
                style={{ width: 20, height: 20 }}
                title="Переподключить друзей"
                onClick={() => rtc.reconnectAll().then(() => pushToast("Пробуем переподключиться к друзьям...", "info"))}
              >
                <RefreshCw size={12} />
              </button>
            </div>

            {profile && (
              <div className="peer-row">
                <div className="avatar" style={{ background: profile.color }}>
                  {profile.name.charAt(0).toUpperCase()}
                  <span className="status-dot" style={{ background: "var(--green)" }} />
                </div>
                <div className="peer-info">
                  <div className="peer-name-line">
                    <span className="peer-name">{profile.name}</span>
                    {localIsCoordinator && <Crown size={12} color="#f0b232" />}
                  </div>
                  <div className="peer-sub">Вы • v{appVersion}</div>
                </div>
              </div>
            )}

            {connectedPeers.map((p) => {
              const c = connectionLabel(p.connectionKind);
              return (
                <div
                  key={p.peerId}
                  className="peer-row"
                  style={{ cursor: "pointer" }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setVolumePopover({ peer: p, x: e.clientX, y: e.clientY });
                  }}
                >
                  <div className="avatar" style={{ background: p.color }}>
                    {p.name.charAt(0).toUpperCase()}
                    <span className="status-dot" style={{ background: c.color }} />
                  </div>
                  <div className="peer-info">
                    <div className="peer-name-line">
                      <span className="peer-name">{p.name}</span>
                      {p.isCoordinator && <Crown size={12} color="#f0b232" />}
                    </div>
                    <div className="peer-sub">
                      <span className="conn-badge" style={{ color: c.color }}>
                        {c.label}
                      </span>
                      {p.rttMs !== null && <span>{p.rttMs} мс</span>}
                      {p.appVersion && (
                        <span
                          title={
                            p.appVersion !== appVersion
                              ? `Версия отличается от вашей (v${appVersion})`
                              : undefined
                          }
                          style={{
                            fontSize: 10.5,
                            color: p.appVersion !== appVersion ? "#f0b232" : "var(--text-muted)",
                          }}
                        >
                          v{p.appVersion}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Offline friends */}
          {offlinePeers.length > 0 && (
            <div>
              <div className="section-header">
                <span>Не в сети — {offlinePeers.length}</span>
              </div>
              {offlinePeers.map((p) => {
                const c = connectionLabel(p.connectionKind);
                return (
                  <div
                    key={p.peerId}
                    className={`peer-row ${p.connectionKind === "offline" ? "offline" : ""}`}
                    title={p.lastError || undefined}
                  >
                    <div className="avatar" style={{ background: p.color }}>
                      {p.name.charAt(0).toUpperCase()}
                      <span className="status-dot" style={{ background: c.color }} />
                    </div>
                    <div className="peer-info">
                      <div className="peer-name-line">
                        <span className="peer-name">{p.name}</span>
                      </div>
                      <div className="peer-sub" style={{ color: p.connectionKind !== "offline" ? c.color : undefined }}>
                        {c.label}
                      </div>
                      {p.lastError && p.connectionKind === "offline" && (
                        <div style={{ fontSize: 10.5, color: "#f27a7d", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                          {p.lastError}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Active voice bar */}
        {rtc.inVoice && (
          <div className="voice-status-bar">
            <div className="voice-status-top">
              <span className="voice-status-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    background:
                      rtc.voiceQuality.rttMs === null
                        ? "var(--green)"
                        : rtc.voiceQuality.rttMs > 180 || rtc.voiceQuality.lossPct > 5
                        ? "var(--red)"
                        : rtc.voiceQuality.rttMs > 90 || rtc.voiceQuality.lossPct > 1
                        ? "var(--yellow)"
                        : "var(--green)",
                  }}
                />
                <span>
                  {rtc.voiceQuality.rttMs !== null
                    ? `${rtc.voiceQuality.rttMs} мс${rtc.voiceQuality.lossPct > 0 ? ` · -${rtc.voiceQuality.lossPct}%` : ""}`
                    : "В голосе"}
                  {rtc.activeNoiseMode === "gtcrn"
                    ? " · GTCRN"
                    : rtc.activeNoiseMode === "rnnoise"
                    ? " · RNNoise"
                    : ""}
                </span>
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
                <button
                  className="icon-btn"
                  style={{
                    width: 24,
                    height: 24,
                    color: settings.showOverlay ? "var(--green)" : undefined,
                  }}
                  title="Оверлей говорящих поверх игр"
                  onClick={async () => {
                    const nextVis = !settings.showOverlay;
                    const next = { ...settings, showOverlay: nextVis };
                    setSettings(next);
                    invoke("save_settings", { settings: next }).catch(() => {});
                    invoke("set_overlay_visible", { visible: nextVis }).catch(() => {});
                  }}
                >
                  <Layers size={13} />
                </button>
                <button className="icon-btn danger" style={{ width: 26, height: 26 }} onClick={rtc.leaveVoice} title="Отключиться">
                  <PhoneOff size={14} />
                </button>
              </div>
            </div>
            <div className="voice-controls-row">
              <button
                className={`mini-ctrl-btn ${rtc.screenSharing ? "active-green" : ""}`}
                onClick={rtc.toggleScreenShare}
              >
                {rtc.screenSharing ? <MonitorOff size={14} /> : <Monitor size={14} />}
                {rtc.screenSharing ? "Стоп экран" : "Экран"}
              </button>
              <button
                className="mini-ctrl-btn"
                onClick={() => setStageVisible((v) => !v)}
                disabled={streamSources.length === 0}
              >
                <Monitor size={14} />
                Сцена ({streamSources.length})
              </button>
            </div>
          </div>
        )}

        {/* User panel */}
        <div className="user-panel">
          <div className="user-panel-profile">
            <div
              className={`avatar ${rtc.localSpeaking ? "speaking" : ""}`}
              style={{ background: profile?.color || "#5865F2" }}
            >
              {(profile?.name || "?").charAt(0).toUpperCase()}
              <span className="status-dot" style={{ background: "var(--green)" }} />
            </div>
            <div className="user-panel-text">
              <div className="user-panel-name">{profile?.name || "Гость"}</div>
              <div className="user-panel-sub" title={rtc.signalingOnline ? "Канал связи активен (E2E)" : "Подключение к каналу связи..."}>
                {rtc.muted
                  ? "Микрофон выкл."
                  : rtc.deafened
                  ? "Звук выкл."
                  : rtc.signalingOnline
                  ? "В сети"
                  : "Поиск сети..."}
              </div>
            </div>
          </div>
          <div className="user-panel-actions">
            <button
              className={`icon-btn ${rtc.muted ? "danger" : rtc.localSpeaking ? "mic-speaking" : ""}`}
              onClick={rtc.toggleMute}
              title={rtc.muted ? "Включить микрофон" : "Выключить микрофон"}
            >
              {rtc.muted ? <MicOff size={17} /> : <Mic size={17} />}
            </button>
            <button
              className={`icon-btn ${rtc.deafened ? "danger" : ""}`}
              onClick={rtc.toggleDeafen}
              title={rtc.deafened ? "Включить звук" : "Выключить звук"}
            >
              {rtc.deafened ? <HeadphoneOff size={17} /> : <Headphones size={17} />}
            </button>
            <button className="icon-btn" onClick={() => setSettingsOpen(true)} title="Настройки">
              <Settings size={17} />
            </button>
          </div>
        </div>
      </aside>

      {/* MAIN AREA */}
      <main className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <Hash size={19} color="var(--text-muted)" />
            <span className="topbar-title">общий-чат</span>
            <span className="topbar-subtitle">
              • {connectedPeers.length > 0 ? `${connectedPeers.length} друзей в сети` : "Ждём друзей (сообщения сохраняются локально)"}
            </span>
          </div>

          <div className="topbar-right" style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              className="btn btn-secondary"
              style={{ padding: "5px 10px", fontSize: 12, display: "flex", alignItems: "center", gap: 5, whiteSpace: "nowrap" }}
              onClick={() => setGalleryOpen(true)}
              title="Все фото, видео и файлы этой комнаты"
            >
              <ImageIcon size={13} />
              Медиа
            </button>
            <button
              className="btn btn-secondary"
              style={{
                padding: "5px 10px",
                fontSize: 12,
                display: "flex",
                alignItems: "center",
                gap: 6,
                whiteSpace: "nowrap",
              }}
              onClick={() => setMonitorOpen(true)}
              title="Отслеживать состояние сети, пакетов и обмена данными"
            >
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  background:
                    connectedPeers.length > 0
                      ? "var(--green)"
                      : rtc.signalingOnline
                      ? "var(--yellow)"
                      : "var(--red)",
                }}
              />
              <Activity size={13} />
              Сеть
            </button>
            <div className="search-box">
              <Search size={14} className="search-icon-left" />
              <input
                ref={searchInputRef}
                className="search-input"
                placeholder="Поиск по чату... (Ctrl+F)"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setSearchQuery("");
                }}
              />
              {searchQuery && (
                <button className="search-clear-btn" onClick={() => setSearchQuery("")}>
                  <X size={13} />
                </button>
              )}
            </div>
          </div>
        </header>

        {/* Pinned message strip */}
        {(() => {
          const pinned = [...messages].reverse().find((m) => m.pinned && !m.deleted);
          if (!pinned) return null;
          return (
            <div
              onClick={() => handleJumpToMessage(pinned.id)}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                padding: "6px 16px",
                background: "rgba(240, 178, 50, 0.08)",
                borderBottom: "1px solid var(--border)",
                cursor: "pointer",
                fontSize: 12.5,
              }}
            >
              <Pin size={13} color="#f0b232" />
              <strong style={{ color: pinned.authorColor }}>{pinned.authorName}:</strong>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-subtle)", flex: 1 }}>
                {pinned.content || "Вложение"}
              </span>
            </div>
          );
        })()}

        {/* Pending approval requests banner */}
        {pendingRequests.map((req) => (
          <div
            key={req.peerId}
            className="update-banner"
            style={{ background: "rgba(240, 178, 50, 0.16)", borderBottomColor: "rgba(240, 178, 50, 0.45)" }}
          >
            <div className="update-banner-left">
              <ShieldAlert size={16} color="#f0b232" />
              <span>
                <strong>{req.name}</strong> просится в комнату ({req.peerId.slice(0, 10)}...)
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button
                className="btn btn-success"
                style={{ padding: "4px 10px", fontSize: 12 }}
                onClick={async () => {
                  await rtc.resolvePending(req.peerId, "approve");
                  pushToast(`${req.name} принят в комнату`, "success");
                }}
              >
                Принять
              </button>
              <button
                className="btn btn-secondary"
                style={{ padding: "4px 10px", fontSize: 12 }}
                onClick={async () => {
                  await rtc.resolvePending(req.peerId, "reject");
                  pushToast(`Запрос от ${req.name} отклонён`, "info");
                }}
              >
                Отклонить
              </button>
              <button
                className="btn btn-danger"
                style={{ padding: "4px 10px", fontSize: 12 }}
                onClick={async () => {
                  await rtc.resolvePending(req.peerId, "block");
                  pushToast(`${req.name} заблокирован`, "warn");
                }}
              >
                В бан
              </button>
            </div>
          </div>
        ))}

        {/* Auto-update banner */}
        {updateCheck?.updateAvailable && !updateBannerDismissed && (
          <div className="update-banner">
            <div className="update-banner-left">
              <Download size={16} color="#8b95ff" />
              <span>
                Доступно обновление <strong>v{updateCheck.latestVersion}</strong>{" "}
                <span style={{ color: "var(--text-subtle)" }}>
                  ({updateCheck.source === "p2p"
                    ? `напрямую от ${updateCheck.sourcePeerName || "друга"}`
                    : "с GitHub Releases"})
                </span>
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {updateProgress !== null ? (
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div className="progress-track">
                    <div className="progress-fill" style={{ width: `${updateProgress}%` }} />
                  </div>
                  <span style={{ fontSize: 12 }}>{Math.round(updateProgress)}%</span>
                </div>
              ) : (
                <>
                  <button
                    className="btn btn-success"
                    style={{ padding: "5px 12px", fontSize: 12.5 }}
                    onClick={() => handleInstallUpdate(updateCheck)}
                  >
                    Обновить
                  </button>
                  <button className="icon-btn" style={{ width: 26, height: 26 }} onClick={() => setUpdateBannerDismissed(true)}>
                    <X size={14} />
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {/* Screen share stage */}
        {stageVisible && streamSources.length > 0 && (
          <ScreenStage
            streams={streamSources}
            activeId={activeStageId}
            showStats={settings.showStreamStats}
            initialVolume={settings.streamVolume ?? 0.8}
            onVolumeChange={(v) => {
              const next = { ...settings, streamVolume: v };
              setSettings(next);
              invoke("save_settings", { settings: next }).catch(() => {});
            }}
            onSelect={setActiveStageId}
            onClose={() => setStageVisible(false)}
          />
        )}

        {/* Search results drawer */}
        {searchQuery.trim() && (
          <div className="search-results-drawer">
            <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginBottom: 4 }}>
              Найдено: {searchResults.length}
            </div>
            {searchResults.length === 0 ? (
              <div style={{ fontSize: 13, color: "var(--text-muted)", padding: "6px 0" }}>
                Ничего не найдено по запросу «{searchQuery}»
              </div>
            ) : (
              searchResults.map((res) => (
                <div
                  key={res.id}
                  className="search-result-item"
                  onClick={() => handleJumpToMessage(res.id)}
                >
                  <div style={{ display: "flex", gap: 8, fontSize: 12 }}>
                    <strong style={{ color: res.authorColor }}>{res.authorName}</strong>
                    <span style={{ color: "var(--text-muted)" }}>{formatTime(res.createdAt)}</span>
                  </div>
                  <div style={{ fontSize: 13, color: "var(--text-normal)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {res.content || "Файл / вложение"}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {/* Messages list */}
        <div className="messages-scroll">
          {messages.length === 0 ? (
            <div className="empty-chat">
              <div className="room-logo" style={{ width: 52, height: 52, margin: "0 auto" }}>
                <Hash size={26} color="#fff" />
              </div>
              <h3>Добро пожаловать в «{room?.roomName || "MyDiscord"}»</h3>
              <p>
                Пишите сообщения, перетаскивайте файлы или вставляйте скриншоты через <strong>Ctrl+V</strong>.
                <br />
                Чтобы позвать друзей — нажмите иконку человечка с плюсом вверху слева.
              </p>
            </div>
          ) : (
            messages.map((msg, i) => {
              const prev = i > 0 ? messages[i - 1] : undefined;
              const grouped =
                !!prev &&
                prev.authorId === msg.authorId &&
                msg.createdAt - prev.createdAt < 5 * 60 * 1000;
              return (
                <MessageItem
                  key={msg.id}
                  message={msg}
                  grouped={grouped}
                  compact={settings.compactMode}
                  localPeerId={localPeerId}
                  replyTarget={msg.replyToId ? msgById.get(msg.replyToId) : undefined}
                  highlightQuery={searchQuery}
                  isHighlighted={highlightedMsgId === msg.id}
                  downloadProgress={fileProgress}
                  onReply={(m) => {
                    setReplyTo(m);
                    composerRef.current?.focus();
                  }}
                  onJumpToMessage={handleJumpToMessage}
                  onToggleReaction={handleToggleReaction}
                  onDownloadAttachment={handleDownloadAttachment}
                  onEditMessage={handleEditMessage}
                  onDeleteMessage={handleDeleteMessage}
                  onTogglePin={handleTogglePin}
                  onToggleKeepForever={handleToggleKeepForever}
                />
              );
            })
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Typing indicator */}
        {Object.keys(typingPeers).length > 0 && (
          <div style={{ padding: "0 20px 2px", fontSize: 11.5, color: "var(--text-muted)", fontStyle: "italic" }}>
            {Object.values(typingPeers).map((t) => t.name).join(", ")} печатает...
          </div>
        )}

        {/* Composer */}
        <div className="composer-wrap">
          {replyTo && (
            <div className="reply-bar">
              <span>
                Ответ для <strong style={{ color: replyTo.authorColor }}>{replyTo.authorName}</strong>:{" "}
                {(replyTo.content || "Вложение").slice(0, 60)}
              </span>
              <button className="icon-btn" style={{ width: 22, height: 22 }} onClick={() => setReplyTo(null)}>
                <X size={13} />
              </button>
            </div>
          )}

          {pendingFiles.length > 0 && (
            <div className="pending-files" style={replyTo ? { borderRadius: 0 } : undefined}>
              {pendingFiles.map((fp, idx) => {
                const name = fp.split(/[\\/]/).pop() || fp;
                return (
                  <div key={`${fp}-${idx}`} className="pending-file-chip">
                    <span title={fp}>{name}</span>
                    <button
                      onClick={() => setPendingFiles((prev) => prev.filter((_, i) => i !== idx))}
                      style={{ color: "var(--text-muted)", display: "flex" }}
                    >
                      <X size={13} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className={`composer-box ${replyTo || pendingFiles.length > 0 ? "has-top" : ""}`}>
            <button className="icon-btn" onClick={handlePickFiles} title="Прикрепить файл">
              <Paperclip size={18} />
            </button>
            <textarea
              ref={composerRef}
              className="composer-input"
              rows={1}
              placeholder="Написать сообщение... (Enter — отправить, Ctrl+V — скриншот)"
              value={composerText}
              onChange={(e) => {
                setComposerText(e.target.value);
                e.currentTarget.style.height = "auto";
                e.currentTarget.style.height = `${Math.min(120, e.currentTarget.scrollHeight)}px`;
                const now = Date.now();
                if (now - lastTypingSentRef.current > 2000 && e.target.value.trim()) {
                  lastTypingSentRef.current = now;
                  rtc.broadcastTyping();
                }
              }}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleSendMessage();
                }
              }}
            />
            <button className="composer-send-btn" onClick={handleSendMessage} title="Отправить">
              <Send size={16} />
            </button>
          </div>
        </div>
      </main>

      {/* Per-peer volume popover */}
      {volumePopover && (
        <div
          className="volume-popover"
          style={{
            left: Math.min(window.innerWidth - 236, volumePopover.x),
            top: Math.min(window.innerHeight - 140, volumePopover.y),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
            <strong style={{ fontSize: 13 }}>{volumePopover.peer.name}</strong>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {Math.round((settings.peerVolumes[volumePopover.peer.peerId] ?? 1) * 100)}%
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Volume2 size={15} color="var(--text-muted)" />
            <input
              type="range"
              min={0}
              max={2}
              step={0.05}
              value={settings.peerVolumes[volumePopover.peer.peerId] ?? 1}
              onChange={(e) =>
                handlePeerVolumeChange(volumePopover.peer.peerId, parseFloat(e.target.value))
              }
              style={{ flex: 1, accentColor: "#5865f2" }}
            />
          </div>
          {rtc.inVoice && volumePopover.peer.inVoice && (
            <button
              className="btn btn-secondary"
              style={{ width: "100%", marginTop: 10, padding: "5px 10px", fontSize: 12 }}
              onClick={() => {
                rtc.restartPeerIce(volumePopover.peer.peerId);
                setVolumePopover(null);
              }}
            >
              <RefreshCw size={12} /> Переподключить голос
            </button>
          )}
          <button
            className="btn btn-danger"
            style={{ width: "100%", marginTop: 6, padding: "5px 10px", fontSize: 12 }}
            onClick={async () => {
              const target = volumePopover.peer;
              setVolumePopover(null);
              const list = await invoke<BlockedPeer[]>("block_peer", {
                peerId: target.peerId,
                name: target.name,
              });
              rtc.disconnectPeer(target.peerId);
              setBlockedPeers(list);
              pushToast(`${target.name} заблокирован и отключён`, "warn");
            }}
          >
            <ShieldAlert size={12} /> Заблокировать
          </button>
        </div>
      )}

      {/* Invite / switch room modal */}
      {inviteModalOpen && (
        <div className="modal-backdrop" onClick={() => setInviteModalOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Пригласить друзей</h2>
              <button className="icon-btn" onClick={() => setInviteModalOpen(false)}>
                <X size={18} />
              </button>
            </div>
            <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div className="field">
                <label>Код вашей комнаты (отправьте друзьям)</label>
                <textarea className="textarea" readOnly value={inviteCode || "Создание кода..."} />
                <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  Друг нажимает зелёный <strong>«+»</strong> слева → <strong>«Войти по коду»</strong> и вставляет этот код.
                </span>
                <button className="btn btn-primary" onClick={handleCopyInvite}>
                  {copiedInvite ? <Check size={15} /> : <Copy size={15} />}
                  {copiedInvite ? "Скопировано!" : "Скопировать код"}
                </button>
              </div>
              <div style={{ borderTop: "1px solid var(--border)", paddingTop: 14 }} className="field">
                <label>Или войти в другую комнату по коду</label>
                <textarea
                  className="textarea"
                  placeholder="MYDC2:..."
                  value={joinOtherCode}
                  onChange={(e) => setJoinOtherCode(e.target.value)}
                />
                <button
                  className="btn btn-secondary"
                  disabled={!joinOtherCode.trim()}
                  onClick={async () => {
                    if (!profile) return;
                    try {
                      await handleJoinRoom(profile.name, profile.color, joinOtherCode.trim());
                      setJoinOtherCode("");
                      setInviteModalOpen(false);
                    } catch (e) {
                      pushToast(String(e), "error");
                    }
                  }}
                >
                  Перейти в комнату
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Network & Traffic Monitor modal */}
      {monitorOpen && (
        <NetworkMonitorModal
          getSnapshot={rtc.getTrafficSnapshot}
          onReconnectAll={rtc.reconnectAll}
          onRestartPeer={(pid) => rtc.restartPeerIce(pid)}
          onToast={pushToast}
          onClose={() => setMonitorOpen(false)}
        />
      )}

      {/* Settings modal */}
      {settingsOpen && profile && (
        <SettingsModal
          profile={profile}
          settings={settings}
          appVersion={appVersion}
          localUpdate={localUpdate}
          updateCheck={updateCheck}
          checkingUpdate={checkingUpdate}
          pendingRequests={pendingRequests}
          blockedPeers={blockedPeers}
          onSaveProfile={handleSaveProfile}
          onSaveSettings={handleSaveSettings}
          onCheckUpdates={() => handleCheckUpdates(false)}
          onInstallUpdate={handleInstallUpdate}
          onLocalUpdateChanged={setLocalUpdate}
          onReconnectAll={async () => {
            await rtc.reconnectAll();
            pushToast("Запущено переподключение ко всем друзьям", "info");
          }}
          onResolvePending={async (peerId, action) => {
            await rtc.resolvePending(peerId, action);
            if (action === "approve") pushToast("Друг принят в комнату", "success");
            else if (action === "block") pushToast("Пользователь заблокирован", "warn");
            else pushToast("Запрос отклонён", "info");
          }}
          onUnblockPeer={async (peerId) => {
            const list = await invoke<BlockedPeer[]>("unblock_peer", { peerId });
            setBlockedPeers(list);
            pushToast("Пользователь разблокирован", "info");
          }}
          onRotateRoomSecret={async () => {
            const res = await invoke<{ room: RoomConfig; inviteCode: string }>("rotate_room_secret");
            rtc.resetForRoom();
            setRoom(res.room);
            setRooms((prev) =>
              prev.map((r) => (r.roomId === res.room.roomId ? res.room : r))
            );
            setInviteCode(res.inviteCode);
            await navigator.clipboard.writeText(res.inviteCode).catch(() => {});
            pushToast("Новый код комнаты создан и скопирован! Старые коды больше не работают.", "success");
          }}
          peers={peers}
          onToast={pushToast}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {/* Right-click context menu for room rail */}
      {roomCtxMenu && (
        <div
          className="room-ctx-menu"
          style={{
            left: Math.min(window.innerWidth - 210, roomCtxMenu.x),
            top: Math.min(window.innerHeight - 120, roomCtxMenu.y),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text-muted)", padding: "4px 10px 6px", textTransform: "uppercase" }}>
            {roomCtxMenu.room.roomName}
          </div>
          <div style={{ padding: "4px 10px 6px", display: "flex", gap: 4, flexWrap: "wrap" }}>
            {AVATAR_COLORS.slice(0, 8).map((c) => (
              <button
                key={c}
                title="Цвет иконки комнаты"
                style={{
                  width: 16,
                  height: 16,
                  borderRadius: "50%",
                  background: c,
                  border: (roomCtxMenu.room.color || "") === c ? "2px solid #fff" : "1px solid rgba(255,255,255,0.2)",
                }}
                onClick={async () => {
                  const target = roomCtxMenu.room;
                  const updated = await invoke<RoomConfig[]>("set_room_color", {
                    roomId: target.roomId,
                    color: c,
                  });
                  setRooms(updated);
                  if (target.roomId === room?.roomId) {
                    setRoom((prev) => (prev ? { ...prev, color: c } : prev));
                  }
                  setRoomCtxMenu(null);
                }}
              />
            ))}
          </div>
          <button
            className="room-ctx-item"
            onClick={async () => {
              const target = roomCtxMenu.room;
              setRoomCtxMenu(null);
              if (target.roomId !== room?.roomId) {
                await handleSwitchRoom(target.roomId);
              }
              setInviteModalOpen(true);
              invoke<string>("get_invite_code").then(setInviteCode).catch(() => {});
            }}
          >
            <UserPlus size={14} /> Пригласить друзей
          </button>
          <button
            className="room-ctx-item danger"
            onClick={() => handleRemoveRoom(roomCtxMenu.room)}
          >
            <Trash2 size={14} /> Выйти из комнаты
          </button>
        </div>
      )}

      {/* Media & files gallery */}
      {galleryOpen && (
        <MediaGalleryModal
          messages={messages}
          downloadProgress={fileProgress}
          onDownload={(att) => handleDownloadAttachment(att)}
          onJumpToMessage={handleJumpToMessage}
          onToggleKeepForever={handleToggleKeepForever}
          onClose={() => setGalleryOpen(false)}
        />
      )}

      {/* Add / join room modal (+ button on left rail) */}
      {addRoomOpen && profile && (
        <AddRoomModal
          initialTab="join"
          onJoin={(code) => handleJoinRoom(profile.name, profile.color, code)}
          onCreate={(name) => handleCreateRoom(profile.name, profile.color, name)}
          onClose={() => setAddRoomOpen(false)}
        />
      )}

      {/* Styled confirm modal for leaving/removing a room */}
      {confirmRemoveRoom && (
        <div className="modal-backdrop" onClick={() => setConfirmRemoveRoom(null)}>
          <div className="modal-card" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Выйти из комнаты?</h2>
              <button className="icon-btn" onClick={() => setConfirmRemoveRoom(null)}>
                <X size={18} />
              </button>
            </div>
            <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <p style={{ margin: 0, color: "var(--text-subtle)", lineHeight: 1.5 }}>
                Вы действительно хотите убрать комнату <strong>«{confirmRemoveRoom.roomName}»</strong> из списка слева?
                Вернуться можно в любой момент по коду приглашения.
              </p>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button className="btn btn-secondary" onClick={() => setConfirmRemoveRoom(null)}>
                  Отмена
                </button>
                <button className="btn btn-danger" onClick={confirmRemoveRoomNow}>
                  Выйти
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Toasts */}
      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
