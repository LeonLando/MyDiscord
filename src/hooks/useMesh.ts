import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  AppSettings,
  ChatMessage,
  PendingPeerRequest,
  PeerStatus,
  ReactionInfo,
  UpdateOffer,
  UserProfile,
} from "../types";
import type { PeerTrafficSnapshot, RoomTrafficSnapshot } from "../components/NetworkMonitorModal";
import {
  createVoicePipeline,
  openMicStream,
  resolveNoiseMode,
  tuneOpusSdp,
  type VoicePipeline,
} from "../lib/voicePipeline";
import { sounds } from "../lib/sounds";

export interface VoiceQuality {
  rttMs: number | null;
  lossPct: number;
}

export interface StreamStats {
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
}

interface SignalingEnvelope {
  id: string;
  roomId: string;
  fromPeerId: string;
  toPeerId: string | null;
  kind: string;
  payload: any;
  ts: number;
}

interface UseMeshOptions {
  localPeerId: string;
  appVersion: string;
  profile: UserProfile | null;
  roomId: string | null;
  settings: AppSettings;
  initialPeers: PeerStatus[];
  onChatMessage: (msg: ChatMessage) => void;
  onReaction: (reaction: ReactionInfo) => void;
  onMessageEdited?: (messageId: string, content: string, editedAt: number) => void;
  onMessageDeleted?: (messageId: string) => void;
  onMessagePinned?: (messageId: string, pinned: boolean) => void;
  onMessageDelivered?: (messageId: string) => void;
  onTyping?: (peerId: string, name: string) => void;
  onFileProgress: (id: string, percent: number) => void;
  onUpdateProgress: (percent: number) => void;
  onPeerUpdateOffer: (peerId: string, peerName: string, offer: UpdateOffer) => void;
  onToast: (text: string, kind?: "info" | "success" | "warn" | "error") => void;
}

interface PendingFileWaiter {
  transferId: string;
  peerId: string;
  kind: "attachment" | "update";
  id: string;
  fileName: string;
  fileSize: number;
  expectedSha: string;
  received: number;
  version: string;
  notes: string;
  resolve: (path: string) => void;
  reject: (err: Error) => void;
}

interface PeerConnEntry {
  peerId: string;
  name: string;
  color: string;
  pc: RTCPeerConnection;
  chatDc: RTCDataChannel | null;
  filesDc: RTCDataChannel | null;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  audioCtx?: AudioContext;
  gainNode?: GainNode;
  audioEl?: HTMLAudioElement;
  analyser?: AnalyserNode;
  remoteSourceNode?: MediaStreamAudioSourceNode;
  remoteAudioStream: MediaStream;
  remoteScreenStream: MediaStream;
  remoteVoiceTrack?: MediaStreamTrack;
  dcOpenedAt?: number;
  voiceBridgeCapable: boolean;
  voiceLinksCount: number;
  directVoicePeers: Set<string>;
  bridgedSenders: Map<string, { sender: RTCRtpSender; streamId: string; track: MediaStreamTrack }>;
  incomingBridgeMap: Map<string, { sourcePeerId: string; sourceName: string; trackId?: string }>;
  incomingBridgeTrackMap: Map<string, { sourcePeerId: string; sourceName: string; streamId: string }>;
  relayedAudioEls: Map<
    string,
    {
      audioEl: HTMLAudioElement;
      sourcePeerId: string;
      analyser?: AnalyserNode;
      sourceNode?: MediaStreamAudioSourceNode;
    }
  >;
  iceRestartTimer?: number;
  lastVoiceRenegAt?: number;
  lastAudioBytesSent?: number;
  lastAudioSentActiveAt?: number;
  pingSentAt?: number;
  offerId?: string;
  offerStartedAt?: number;
  offerCandidatesSummary?: string;
  joinedAt: number;
  appVersion: string;
  updateOffer: UpdateOffer | null;
  inVoice: boolean;
  muted: boolean;
  deafened: boolean;
  screenSharing: boolean;
  rttMs: number | null;
  connectionKind: string;
  lastError: string | null;
  lastSeenAt: number;
}

function buildIceConfig(settings: AppSettings): RTCConfiguration {
  const servers: RTCIceServer[] = [];
  if (settings.networkMode !== "lan_only") {
    const ordered: string[] = [];
    // Always prioritize direct non-Cloudflare STUN first so fake-ip/WARP tunnels
    // (198.18.0.0/15 -> 104.28.x.x) do not drown out the real ISP srflx candidate.
    for (const direct of ["stun:stun.sipnet.ru:3478", "stun:stun.sipnet.net:3478"]) {
      ordered.push(direct);
    }
    for (const raw of settings.stunServers) {
      const s = raw.trim();
      if (s && !s.includes("nextcloud.com") && !ordered.includes(s)) {
        ordered.push(s);
      }
    }
    for (const fallback of ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"]) {
      if (!ordered.includes(fallback)) ordered.push(fallback);
    }
    for (const s of ordered) {
      servers.push({ urls: s });
    }
    if (settings.turnServer && settings.turnServer.urls.trim()) {
      servers.push({
        urls: settings.turnServer.urls.trim(),
        username: settings.turnServer.username || undefined,
        credential: settings.turnServer.credential || undefined,
      });
    }
  }
  return {
    iceServers: servers,
    iceCandidatePoolSize: 4,
    iceTransportPolicy: settings.networkMode === "relay_preferred" ? "relay" : "all",
  };
}

function waitForIceGather(pc: RTCPeerConnection, timeoutMs = 3500): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let graceTimer: number | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      pc.removeEventListener("icegatheringstatechange", onChange);
      pc.removeEventListener("icecandidate", onCand);
      window.clearTimeout(timer);
      if (graceTimer) window.clearTimeout(graceTimer);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    // As soon as a real non-WARP srflx candidate arrives (e.g. from stun.sipnet.ru in ~80ms),
    // wait just 400ms for extra host/srflx candidates instead of stalling 3.5s on both Offer & Answer!
    const onCand = (ev: RTCPeerConnectionIceEvent) => {
      const c = ev.candidate?.candidate || "";
      if (!c) return;
      const m = c.match(/\s(\d+\.\d+\.\d+\.\d+)\s+\d+\s+typ srflx/);
      if (m && !isWarpOrFakeIp(m[1]) && !graceTimer) {
        graceTimer = window.setTimeout(finish, 400);
      }
    };
    const timer = window.setTimeout(finish, timeoutMs);
    pc.addEventListener("icegatheringstatechange", onChange);
    pc.addEventListener("icecandidate", onCand);
  });
}

function resolutionConstraints(res: string, fps: number): MediaTrackConstraints {
  const base: MediaTrackConstraints = { frameRate: { ideal: fps, max: fps } };
  if (res === "720p") {
    base.width = { ideal: 1280, max: 1280 };
    base.height = { ideal: 720, max: 720 };
  } else if (res === "1080p") {
    base.width = { ideal: 1920, max: 1920 };
    base.height = { ideal: 1080, max: 1080 };
  }
  return base;
}

function isWarpOrFakeIp(ip: string): boolean {
  return ip.startsWith("104.28.") || ip.startsWith("198.18.") || ip.startsWith("198.19.");
}

function stripHijackedSrflx(sdp?: string | null): { sdp: string; dropped: number } {
  if (!sdp) return { sdp: sdp || "", dropped: 0 };
  const lines = sdp.split("\r\n");
  const srflxIps: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("a=candidate:") || !line.includes(" typ srflx ")) continue;
    const parts = line.split(/\s+/);
    if (parts[4]) srflxIps.push(parts[4]);
  }
  const hasRealSrflx = srflxIps.some((ip) => !isWarpOrFakeIp(ip));
  if (!hasRealSrflx) return { sdp, dropped: 0 };
  let dropped = 0;
  const kept = lines.filter((line) => {
    if (line.startsWith("a=candidate:") && line.includes(" typ srflx ")) {
      const ip = line.split(/\s+/)[4] || "";
      if (isWarpOrFakeIp(ip)) {
        dropped++;
        return false;
      }
    }
    return true;
  });
  return { sdp: kept.join("\r\n"), dropped };
}

function summarizeCandidates(sdp?: string | null): string {
  if (!sdp) return "0";
  const host = (sdp.match(/typ host/g) || []).length;
  const srflxMatches = Array.from(sdp.matchAll(/a=candidate:[^\r\n]+\s(\d+\.\d+\.\d+\.\d+)\s+\d+\s+typ srflx/g));
  const srflxIps = Array.from(new Set(srflxMatches.map((m) => m[1])));
  const relay = (sdp.match(/typ relay/g) || []).length;
  const srflxStr = srflxIps.length > 0 ? `${srflxMatches.length}[${srflxIps.join(",")}]` : `${srflxMatches.length}`;
  return `host=${host} srflx=${srflxStr} relay=${relay}`;
}

function summarizeAudioDir(pc: RTCPeerConnection): string {
  const dirs = pc
    .getTransceivers()
    .filter((t) => t.receiver.track?.kind === "audio" || t.sender.track?.kind === "audio")
    .map((t) => `${t.currentDirection || t.direction}(tx=${t.sender.track ? "1" : "0"})`);
  return dirs.length > 0 ? dirs.join(",") : "none";
}

function tuneDesc(desc: RTCSessionDescription | RTCSessionDescriptionInit | null): RTCSessionDescriptionInit | null {
  if (!desc) return null;
  const tuned = tuneOpusSdp(desc.sdp);
  const cleaned = stripHijackedSrflx(tuned);
  return { type: desc.type, sdp: cleaned.sdp };
}

function netLog(msg: string) {
  invoke("log_network_event", { message: msg }).catch(() => {});
}

export function useMesh({
  localPeerId,
  appVersion,
  profile,
  roomId,
  settings,
  initialPeers,
  onChatMessage,
  onReaction,
  onMessageEdited,
  onMessageDeleted,
  onMessagePinned,
  onMessageDelivered,
  onTyping,
  onFileProgress,
  onUpdateProgress,
  onPeerUpdateOffer,
  onToast,
}: UseMeshOptions) {
  const [peers, setPeers] = useState<PeerStatus[]>(initialPeers);
  const [pendingRequests, setPendingRequests] = useState<PendingPeerRequest[]>([]);
  const [waitingApproval, setWaitingApproval] = useState(false);
  const [signalingOnline, setSignalingOnline] = useState(false);

  const [inVoice, setInVoice] = useState(false);
  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [screenSharing, setScreenSharing] = useState(false);
  const [localSpeaking, setLocalSpeaking] = useState(false);
  const [localGateOpen, setLocalGateOpen] = useState(false);
  const [localSendingRtp, setLocalSendingRtp] = useState(false);
  const [localScreenStream, setLocalScreenStream] = useState<MediaStream | null>(null);
  const [remoteScreens, setRemoteScreens] = useState<Record<string, MediaStream>>({});
  const [speakingPeers, setSpeakingPeers] = useState<Record<string, boolean>>({});
  const [iceStates, setIceStates] = useState<Record<string, { state: string; kind: string }>>({});
  const [streamStats, setStreamStats] = useState<Record<string, StreamStats>>({});
  const [voiceQuality, setVoiceQuality] = useState<VoiceQuality>({ rttMs: null, lossPct: 0 });
  const [activeNoiseMode, setActiveNoiseMode] = useState<string>("rnnoise");
  const activeMicSigRef = useRef<string>("");

  const entriesRef = useRef<Map<string, PeerConnEntry>>(new Map());
  const knownPeersRef = useRef<Map<string, PeerStatus>>(new Map());
  const pendingRef = useRef<Map<string, { req: PendingPeerRequest; remoteMeta: any }>>(new Map());
  const fileWaitersRef = useRef<Map<string, PendingFileWaiter>>(new Map());
  const localUpdateOfferRef = useRef<UpdateOffer | null>(null);
  const localJoinedAtRef = useRef<number>(Date.now());
  const localAudioRef = useRef<MediaStream | null>(null);
  const localRawAudioRef = useRef<MediaStream | null>(null);
  const localScreenRef = useRef<MediaStream | null>(null);
  const voicePipelineRef = useRef<VoicePipeline | null>(null);
  const localGateOpenRef = useRef<boolean>(false);
  const localSendingRtpRef = useRef<boolean>(false);
  const localMicLevelRef = useRef<number>(0);
  const localMicLabelRef = useRef<string>("");
  const pttPressedRef = useRef(false);
  const prevBytesRef = useRef<Map<string, { bytes: number; ts: number }>>(new Map());
  const announcedRoomRef = useRef<string | null>(null);

  const settingsRef = useRef(settings);
  const profileRef = useRef(profile);
  const roomIdRef = useRef(roomId);
  const localPeerIdRef = useRef(localPeerId);
  const inVoiceRef = useRef(inVoice);
  const waitingApprovalRef = useRef(false);
  const mutedRef = useRef(muted);
  const deafenedRef = useRef(deafened);
  const screenSharingRef = useRef(screenSharing);
  const callbacksRef = useRef({
    onChatMessage,
    onReaction,
    onMessageEdited,
    onMessageDeleted,
    onMessagePinned,
    onMessageDelivered,
    onTyping,
    onFileProgress,
    onUpdateProgress,
    onPeerUpdateOffer,
    onToast,
  });

  settingsRef.current = settings;
  profileRef.current = profile;
  roomIdRef.current = roomId;
  localPeerIdRef.current = localPeerId;
  inVoiceRef.current = inVoice;
  mutedRef.current = muted;
  deafenedRef.current = deafened;
  screenSharingRef.current = screenSharing;
  callbacksRef.current = {
    onChatMessage,
    onReaction,
    onMessageEdited,
    onMessageDeleted,
    onMessagePinned,
    onMessageDelivered,
    onTyping,
    onFileProgress,
    onUpdateProgress,
    onPeerUpdateOffer,
    onToast,
  };

  // Seed known peers from SQLite bootstrap
  useEffect(() => {
    for (const p of initialPeers) {
      if (p.peerId !== localPeerId && !knownPeersRef.current.has(p.peerId)) {
        knownPeersRef.current.set(p.peerId, p);
      }
    }
    if (initialPeers.length > 0 && entriesRef.current.size === 0) {
      setPeers(initialPeers);
    }
  }, [initialPeers, localPeerId]);

  // Load local update offer for P2P seeding
  useEffect(() => {
    invoke<UpdateOffer | null>("get_local_update_offer")
      .then((o) => {
        localUpdateOfferRef.current = o;
      })
      .catch(() => {});
    const un = listen("local-update-changed", () => {
      invoke<UpdateOffer | null>("get_local_update_offer")
        .then((o) => {
          localUpdateOfferRef.current = o;
          if (o) {
            for (const entry of entriesRef.current.values()) {
              if (entry.chatDc?.readyState === "open") {
                entry.chatDc.send(JSON.stringify({ type: "update_offer", offer: o }));
              }
            }
          }
        })
        .catch(() => {});
    });
    return () => {
      un.then((fn) => fn()).catch(() => {});
    };
  }, []);

  const syncPeersUI = useCallback(() => {
    const map = new Map<string, PeerStatus>();
    for (const [id, kp] of knownPeersRef.current.entries()) {
      if (id === localPeerIdRef.current) continue;
      map.set(id, { ...kp, connected: false, isCoordinator: false });
    }
    const candidates: Array<{ joinedAt: number; id: string }> = [
      { joinedAt: localJoinedAtRef.current, id: localPeerIdRef.current },
    ];
    for (const [id, e] of entriesRef.current.entries()) {
      const ice = e.pc.iceConnectionState;
      const pcs = e.pc.connectionState;
      const alive =
        ice !== "failed" &&
        ice !== "disconnected" &&
        ice !== "closed" &&
        pcs !== "failed" &&
        pcs !== "closed";
      const connected = alive && e.chatDc?.readyState === "open";
      if (connected) candidates.push({ joinedAt: e.joinedAt || Date.now(), id });
      map.set(id, {
        peerId: id,
        name: e.name,
        color: e.color,
        connected,
        connectionKind: connected ? e.connectionKind : e.connectionKind || "reconnecting",
        rttMs: connected ? e.rttMs : null,
        isCoordinator: false,
        inVoice: connected ? e.inVoice : false,
        muted: connected ? e.muted : false,
        deafened: connected ? e.deafened : false,
        screenSharing: connected ? e.screenSharing : false,
        appVersion: e.appVersion,
        hasUpdateVersion: e.updateOffer?.version || null,
        joinedAt: e.joinedAt,
        lastSeenAt: e.lastSeenAt,
        relayUrl: null,
        directAddrs: [],
        lastError: e.lastError,
      });
    }
    candidates.sort((a, b) => a.joinedAt - b.joinedAt || a.id.localeCompare(b.id));
    const coordId = candidates[0]?.id || localPeerIdRef.current;

    const list = Array.from(map.values()).map((p) => ({
      ...p,
      isCoordinator: p.peerId === coordId,
    }));
    list.sort((a, b) => {
      if (a.connected !== b.connected) return a.connected ? -1 : 1;
      if (a.inVoice !== b.inVoice) return a.inVoice ? -1 : 1;
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });
    setPeers(list);
  }, []);

  const applyLocalAudioEnabled = useCallback(() => {
    const s = settingsRef.current;
    const effectivelyMuted =
      mutedRef.current || deafenedRef.current || (s.inputMode === "ptt" && !pttPressedRef.current);
    for (const stream of [localRawAudioRef.current, localAudioRef.current]) {
      if (!stream) continue;
      for (const track of stream.getAudioTracks()) {
        track.enabled = !effectivelyMuted;
      }
    }
  }, []);

  const sendOverChatDc = useCallback((entry: PeerConnEntry, msg: any): boolean => {
    if (entry.chatDc && entry.chatDc.readyState === "open") {
      try {
        entry.chatDc.send(JSON.stringify(msg));
        return true;
      } catch {}
    }
    return false;
  }, []);

  const sendSignalSafe = useCallback(async (toPeerId: string | null, kind: string, payload: any) => {
    try {
      await invoke("send_signal", { toPeerId, kind, payload });
    } catch {
      // Exact HTTP / failover errors are already logged in Rust signaling.rs
    }
  }, []);

  const myHelloPayload = useCallback(() => {
    const p = profileRef.current;
    return {
      peerId: localPeerIdRef.current,
      name: p?.name || "Друг",
      color: p?.color || "#5865F2",
      joinedAt: localJoinedAtRef.current,
      appVersion,
      updateOffer: localUpdateOfferRef.current,
      inVoice: inVoiceRef.current,
      muted: mutedRef.current,
      deafened: deafenedRef.current,
      screenSharing: screenSharingRef.current,
      voiceBridge: true,
    };
  }, [appVersion]);

  const sendAnnounce = useCallback(
    async (toPeerId: string | null = null, kind = "announce") => {
      if (!profileRef.current || !roomIdRef.current) return;
      await sendSignalSafe(toPeerId, kind, myHelloPayload());
    },
    [myHelloPayload, sendSignalSafe]
  );

  const destroyPeerEntry = useCallback(
    (peerId: string, emitToast = false) => {
      const entry = entriesRef.current.get(peerId);
      if (!entry) return;
      const wasConnected = entry.chatDc?.readyState === "open";
      const name = entry.name;
      if (entry.iceRestartTimer) window.clearTimeout(entry.iceRestartTimer);
      try {
        if (entry.chatDc) {
          entry.chatDc.onclose = null;
          entry.chatDc.close();
        }
      } catch {}
      try {
        if (entry.filesDc) {
          entry.filesDc.onclose = null;
          entry.filesDc.close();
        }
      } catch {}
      try {
        entry.pc.close();
      } catch {}
      if (entry.audioEl) {
        entry.audioEl.pause();
        entry.audioEl.srcObject = null;
        entry.audioEl.remove();
      }
      for (const rel of entry.relayedAudioEls.values()) {
        try {
          rel.sourceNode?.disconnect();
        } catch {}
        rel.audioEl.pause();
        rel.audioEl.srcObject = null;
        rel.audioEl.remove();
      }
      entry.relayedAudioEls.clear();
      entry.incomingBridgeMap.clear();
      entry.incomingBridgeTrackMap.clear();
      entry.bridgedSenders.clear();
      entry.directVoicePeers.clear();
      entry.remoteVoiceTrack = undefined;
      if (entry.audioCtx) {
        entry.audioCtx.close().catch(() => {});
      }
      entriesRef.current.delete(peerId);
      // Stop bridging this departed peer's voice to any remaining peers immediately
      for (const other of entriesRef.current.values()) {
        const b = other.bridgedSenders.get(peerId);
        if (b) {
          try {
            other.pc.removeTrack(b.sender);
          } catch {}
          if (other.chatDc?.readyState === "open") {
            other.chatDc.send(JSON.stringify({ type: "bridge_stop", streamId: b.streamId, trackId: b.track.id }));
          }
          other.bridgedSenders.delete(peerId);
        }
        other.directVoicePeers.delete(peerId);
      }
      setRemoteScreens((prev) => {
        if (!(peerId in prev)) return prev;
        const next = { ...prev };
        delete next[peerId];
        return next;
      });
      setSpeakingPeers((prev) => {
        if (!(peerId in prev)) return prev;
        const next = { ...prev };
        delete next[peerId];
        return next;
      });
      setIceStates((prev) => {
        if (!(peerId in prev)) return prev;
        const next = { ...prev };
        delete next[peerId];
        return next;
      });
      syncPeersUI();
      if (wasConnected && emitToast && settingsRef.current.notifyPeerJoin) {
        callbacksRef.current.onToast(`${name} вышел`, "info");
      }
    },
    [syncPeersUI]
  );

  const attachRemoteAudio = useCallback((peerId: string, entry: PeerConnEntry, stream: MediaStream) => {
    const vol = settingsRef.current.peerVolumes[peerId] ?? 1.0;
    const deaf = deafenedRef.current;
    const canHear = inVoiceRef.current && !deaf;

    // IMPORTANT (Chromium/WebView2 bug #933677):
    // A remote WebRTC MediaStream produces silence inside WebAudio unless it is also attached
    // to a live <audio> DOM element. Play directly via <audio> (0-100%) for rock-solid voice,
    // and only route through GainNode (to ctx.destination) when boosted above 100%.
    if (!entry.audioEl) {
      const audioEl = document.createElement("audio");
      audioEl.autoplay = true;
      (audioEl as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
      audioEl.style.display = "none";
      document.body.appendChild(audioEl);
      entry.audioEl = audioEl;
    }
    const audioEl = entry.audioEl;
    audioEl.srcObject = stream;
    audioEl.muted = !canHear || vol > 1.0;
    audioEl.volume = Math.min(1, Math.max(0, vol));
    const sinkId = settingsRef.current.speakerDeviceId;
    if (sinkId && "setSinkId" in audioEl) {
      (audioEl as unknown as { setSinkId: (id: string) => Promise<void> })
        .setSinkId(sinkId)
        .catch(() => {});
    }
    if (canHear) {
      audioEl.play().catch((err) => {
        netLog(`Не удалось запустить воспроизведение голоса (${entry.name}): ${String(err)}`);
      });
    } else {
      audioEl.pause();
    }

    // Separate WebAudio chain purely for speaking ring (AnalyserNode) + optional >100% boost
    try {
      if (!entry.audioCtx) {
        const ctx = new AudioContext();
        const boostGain = ctx.createGain();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        boostGain.gain.value = canHear && vol > 1.0 ? vol : 0;
        boostGain.connect(ctx.destination);
        entry.audioCtx = ctx;
        entry.gainNode = boostGain;
        entry.analyser = analyser;
      }
      entry.audioCtx.resume().catch(() => {});
      if (entry.remoteSourceNode) {
        try {
          entry.remoteSourceNode.disconnect();
        } catch {}
      }
      const src = entry.audioCtx.createMediaStreamSource(stream);
      entry.remoteSourceNode = src;
      if (entry.analyser) src.connect(entry.analyser);
      if (entry.gainNode) {
        entry.gainNode.gain.value = canHear && vol > 1.0 ? vol : 0;
        src.connect(entry.gainNode);
      }
    } catch {}
  }, []);

  // File sender handler over WebRTC DataChannel("files")
  const handleFileRequest = useCallback(async (entry: PeerConnEntry, msg: any) => {
    const dc = entry.filesDc;
    if (!dc || dc.readyState !== "open") return;
    if (settingsRef.current.requireApproval) {
      const trusted = await invoke<boolean>("is_peer_trusted", { peerId: entry.peerId }).catch(
        () => false
      );
      if (!trusted) {
        dc.send(
          JSON.stringify({
            type: "file_err",
            transferId: msg.transferId,
            error: "Доступ к файлам закрыт до одобрения",
          })
        );
        return;
      }
    }
    const { transferId, kind, id, offset: reqOffset } = msg;
    try {
      const meta = await invoke<{ fileName: string; fileSize: number; sha256: string } | null>(
        "get_file_source_meta",
        { kind, id }
      );
      if (!meta) {
        dc.send(JSON.stringify({ type: "file_err", transferId, error: "Файл отсутствует у друга" }));
        return;
      }
      const startOffset =
        typeof reqOffset === "number" && reqOffset > 0 && reqOffset < meta.fileSize ? reqOffset : 0;
      dc.send(
        JSON.stringify({
          type: "file_meta",
          transferId,
          fileName: meta.fileName,
          fileSize: meta.fileSize,
          sha256: meta.sha256,
          resumeOffset: startOffset,
        })
      );

      let offset = startOffset;
      const chunkSize = 32 * 1024;
      while (offset < meta.fileSize && dc.readyState === "open") {
        // Basic backpressure control so DataChannel buffer never overflows
        if (dc.bufferedAmount > 512 * 1024) {
          await new Promise((r) => setTimeout(r, 20));
          continue;
        }
        const chunk = await invoke<{ dataBase64: string; bytesRead: number; eof: boolean }>(
          "read_source_chunk",
          { kind, id, offset, length: chunkSize }
        );
        if (chunk.eof || chunk.bytesRead === 0) break;
        dc.send(JSON.stringify({ type: "file_chunk", transferId, data: chunk.dataBase64 }));
        offset += chunk.bytesRead;
      }
      if (dc.readyState === "open") {
        dc.send(JSON.stringify({ type: "file_done", transferId }));
      }
    } catch (e) {
      if (dc.readyState === "open") {
        dc.send(JSON.stringify({ type: "file_err", transferId, error: String(e) }));
      }
    }
  }, []);

  const wireFilesDc = useCallback(
    (entry: PeerConnEntry, dc: RTCDataChannel) => {
      entry.filesDc = dc;
      // Strict FIFO queue so file_meta -> file_chunk(1..N) -> file_done never race in WebView2!
      let queue: Promise<void> = Promise.resolve();

      dc.onclose = () => {
        for (const [tid, w] of fileWaitersRef.current.entries()) {
          if (w.peerId === entry.peerId) {
            fileWaitersRef.current.delete(tid);
            w.reject(new Error("Соединение с другом прервалось"));
          }
        }
      };

      dc.onmessage = (ev) => {
        let msg: any;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.type === "file_req") {
          handleFileRequest(entry, msg);
          return;
        }
        queue = queue.then(async () => {
          const waiter = fileWaitersRef.current.get(msg.transferId);
          if (!waiter) return;

          if (msg.type === "file_meta") {
            waiter.fileName = msg.fileName;
            waiter.fileSize = msg.fileSize;
            waiter.expectedSha = msg.sha256 || waiter.expectedSha;
            try {
              const effectiveOffset = await invoke<number>("begin_incoming_file", {
                transferId: waiter.transferId,
                fileName: waiter.fileName,
                fileSize: waiter.fileSize,
                sha256: waiter.expectedSha,
                isUpdate: waiter.kind === "update",
                version: waiter.version,
                notes: waiter.notes,
                attachmentId: waiter.kind === "attachment" ? waiter.id : null,
                resumeOffset: typeof msg.resumeOffset === "number" ? msg.resumeOffset : 0,
              });
              waiter.received = effectiveOffset || 0;
            } catch (e) {
              fileWaitersRef.current.delete(msg.transferId);
              waiter.reject(new Error(String(e)));
            }
          } else if (msg.type === "file_chunk") {
            try {
              await invoke("append_incoming_file_chunk", {
                transferId: waiter.transferId,
                dataBase64: msg.data,
              });
              const approxBytes = Math.floor((msg.data.length * 3) / 4);
              waiter.received += approxBytes;
              const pct =
                waiter.fileSize > 0
                  ? Math.min(99, (waiter.received / waiter.fileSize) * 100)
                  : 50;
              if (waiter.kind === "update") {
                callbacksRef.current.onUpdateProgress(pct);
              } else {
                callbacksRef.current.onFileProgress(waiter.id, pct);
              }
            } catch (e) {
              fileWaitersRef.current.delete(msg.transferId);
              waiter.reject(new Error(String(e)));
            }
          } else if (msg.type === "file_done") {
            fileWaitersRef.current.delete(msg.transferId);
            try {
              const path = await invoke<string>("finish_incoming_file", {
                transferId: waiter.transferId,
                attachmentId: waiter.kind === "attachment" ? waiter.id : null,
              });
              if (waiter.kind === "update") {
                callbacksRef.current.onUpdateProgress(100);
              } else {
                callbacksRef.current.onFileProgress(waiter.id, 100);
              }
              waiter.resolve(path);
            } catch (e) {
              waiter.reject(new Error(String(e)));
            }
          } else if (msg.type === "file_err") {
            fileWaitersRef.current.delete(msg.transferId);
            waiter.reject(new Error(msg.error || "Ошибка передачи файла"));
          }
        });
      };
    },
    [handleFileRequest]
  );

  const clearRemoteScreen = useCallback((peerId: string, entry?: PeerConnEntry) => {
    if (entry) {
      for (const t of entry.remoteScreenStream.getTracks()) {
        entry.remoteScreenStream.removeTrack(t);
      }
    }
    setRemoteScreens((prev) => {
      if (!(peerId in prev)) return prev;
      const next = { ...prev };
      delete next[peerId];
      return next;
    });
    setStreamStats((prev) => {
      if (!(peerId in prev)) return prev;
      const next = { ...prev };
      delete next[peerId];
      return next;
    });
  }, []);

  const wireChatDc = useCallback(
    (entry: PeerConnEntry, dc: RTCDataChannel) => {
      entry.chatDc = dc;
      dc.onopen = async () => {
        netLog(`P2P канал открыт с ${entry.name}`);
        entry.dcOpenedAt = Date.now();
        entry.lastError = null;
        entry.lastSeenAt = Date.now();
        if (waitingApprovalRef.current) {
          waitingApprovalRef.current = false;
          setWaitingApproval(false);
        }
        if (entry.connectionKind === "reconnecting" || entry.connectionKind === "offline") {
          entry.connectionKind = "direct";
        }
        sendOverChatDc(entry, { type: "hello", ...myHelloPayload() });
        // Catch up voice/screen tracks added while DataChannel was still opening
        if (localAudioRef.current) {
          let added = false;
          for (const track of localAudioRef.current.getAudioTracks()) {
            if (!entry.pc.getSenders().some((s) => s.track === track)) {
              entry.pc.addTrack(track, localAudioRef.current);
              added = true;
            }
          }
          const needsAudioReneg =
            !added &&
            entry.pc.signalingState === "stable" &&
            entry.pc.getTransceivers().some(
              (t) =>
                t.sender.track?.kind === "audio" &&
                t.currentDirection !== "sendrecv" &&
                t.currentDirection !== "sendonly"
            );
          if (needsAudioReneg && !entry.makingOffer) {
            entry.makingOffer = true;
            entry.pc
              .setLocalDescription()
              .then(() => {
                sendOverChatDc(entry, { type: "rtc_desc", description: tuneDesc(entry.pc.localDescription) });
                netLog(`Отправлен SDP offer (догон голоса) → ${entry.name}`);
              })
              .catch(() => {})
              .finally(() => {
                entry.makingOffer = false;
              });
          }
        }
        try {
          const knownIds = await invoke<string[]>("get_sync_manifest");
          sendOverChatDc(entry, { type: "sync_req", knownIds });
        } catch {}
        syncPeersUI();
        if (settingsRef.current.notifyPeerJoin) {
          callbacksRef.current.onToast(`${entry.name} подключился`, "success");
        }
      };

      dc.onclose = () => {
        netLog(`P2P канал закрыт с ${entry.name}`);
        syncPeersUI();
      };

      dc.onmessage = async (ev) => {
        let msg: any;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        entry.lastSeenAt = Date.now();

        if (msg.type === "hello" || msg.type === "state") {
          const prevInVoice = entry.inVoice;
          if (msg.name) entry.name = msg.name;
          if (msg.color) entry.color = msg.color;
          if (typeof msg.joinedAt === "number") entry.joinedAt = msg.joinedAt;
          if (msg.appVersion) entry.appVersion = msg.appVersion;
          if (typeof msg.inVoice === "boolean") {
            entry.inVoice = msg.inVoice;
            if (!msg.inVoice) {
              entry.voiceLinksCount = 0;
              entry.directVoicePeers.clear();
            }
            if (msg.type === "state" && msg.inVoice !== prevInVoice && settingsRef.current.soundEffects) {
              if (msg.inVoice) sounds.peerJoin();
              else sounds.peerLeave();
            }
          }
          if (typeof msg.muted === "boolean") entry.muted = msg.muted;
          if (typeof msg.deafened === "boolean") entry.deafened = msg.deafened;
          if (msg.voiceBridge === true) entry.voiceBridgeCapable = true;
          if (typeof msg.screenSharing === "boolean") {
            entry.screenSharing = msg.screenSharing;
            if (!msg.screenSharing) {
              clearRemoteScreen(entry.peerId, entry);
            }
          }
          if (msg.updateOffer) {
            entry.updateOffer = msg.updateOffer;
            callbacksRef.current.onPeerUpdateOffer(entry.peerId, entry.name, msg.updateOffer);
          }
          knownPeersRef.current.set(entry.peerId, {
            ...(knownPeersRef.current.get(entry.peerId) || ({} as PeerStatus)),
            peerId: entry.peerId,
            name: entry.name,
            color: entry.color,
            connected: true,
            connectionKind: entry.connectionKind,
            rttMs: entry.rttMs,
            isCoordinator: false,
            inVoice: entry.inVoice,
            muted: entry.muted,
            deafened: entry.deafened,
            screenSharing: entry.screenSharing,
            appVersion: entry.appVersion,
            hasUpdateVersion: entry.updateOffer?.version || null,
            joinedAt: entry.joinedAt,
            lastSeenAt: entry.lastSeenAt,
            relayUrl: null,
            directAddrs: [],
          });
          invoke("upsert_known_peer", {
            peerId: entry.peerId,
            name: entry.name,
            color: entry.color,
          }).catch(() => {});
          syncPeersUI();
        } else if (msg.type === "ping") {
          sendOverChatDc(entry, { type: "pong", sentAt: msg.sentAt });
        } else if (msg.type === "pong") {
          if (typeof msg.sentAt === "number") {
            entry.rttMs = Math.max(1, Date.now() - msg.sentAt);
            syncPeersUI();
          }
        } else if (msg.type === "chat" && msg.message) {
          if (waitingApprovalRef.current) return;
          // SECURITY: prevent author spoofing — live message authorId MUST match the DataChannel sender!
          if (msg.message.authorId !== entry.peerId) {
            netLog(`БЛОК: попытка подмены authorId от ${entry.name}`);
            return;
          }
          const added = await invoke<boolean>("persist_incoming_message", {
            message: msg.message,
            fromSync: false,
          }).catch(() => false);
          if (added) callbacksRef.current.onChatMessage(msg.message);
          // Send delivery confirmation so sender gets double checkmark!
          sendOverChatDc(entry, { type: "msg_ack", messageId: msg.message.id });
        } else if (msg.type === "msg_ack" && msg.messageId) {
          invoke("mark_message_delivered", { messageId: msg.messageId }).catch(() => {});
          callbacksRef.current.onMessageDelivered?.(msg.messageId);
        } else if (msg.type === "edit_msg" && msg.messageId && typeof msg.content === "string") {
          const ts = typeof msg.editedAt === "number" ? msg.editedAt : Date.now();
          // SECURITY: only the original author can edit their message!
          const ok = await invoke<boolean>("edit_message", {
            messageId: msg.messageId,
            content: msg.content,
            authorId: entry.peerId,
            editedAt: ts,
          }).catch(() => false);
          if (ok) callbacksRef.current.onMessageEdited?.(msg.messageId, msg.content, ts);
        } else if (msg.type === "delete_msg" && msg.messageId) {
          // SECURITY: only the original author can delete their message!
          const ok = await invoke<boolean>("delete_message", {
            messageId: msg.messageId,
            authorId: entry.peerId,
          }).catch(() => false);
          if (ok) callbacksRef.current.onMessageDeleted?.(msg.messageId);
        } else if (msg.type === "pin_msg" && msg.messageId) {
          await invoke("pin_message", {
            messageId: msg.messageId,
            pinned: !!msg.pinned,
          }).catch(() => {});
          callbacksRef.current.onMessagePinned?.(msg.messageId, !!msg.pinned);
        } else if (msg.type === "typing") {
          callbacksRef.current.onTyping?.(entry.peerId, entry.name);
        } else if (msg.type === "reaction" && msg.reaction) {
          const added = await invoke<boolean>("persist_incoming_reaction", {
            reaction: msg.reaction,
          }).catch(() => false);
          if (added) callbacksRef.current.onReaction(msg.reaction);
        } else if (msg.type === "sync_req") {
          // Never send chat history to unapproved peers!
          if (settingsRef.current.requireApproval) {
            const trusted = await invoke<boolean>("is_peer_trusted", { peerId: entry.peerId }).catch(
              () => false
            );
            if (!trusted) return;
          }
          const bundle = await invoke<{ messages: ChatMessage[]; reactions: ReactionInfo[] }>(
            "get_sync_bundle",
            { knownIds: msg.knownIds || [] }
          ).catch(() => ({ messages: [], reactions: [] }));
          // Send in small chunks so sync never hits WebRTC SCTP single-message limits
          for (const m of bundle.messages) {
            sendOverChatDc(entry, { type: "sync_res", messages: [m], reactions: [] });
          }
          for (let i = 0; i < bundle.reactions.length; i += 40) {
            sendOverChatDc(entry, {
              type: "sync_res",
              messages: [],
              reactions: bundle.reactions.slice(i, i + 40),
            });
          }
          // Share current room's trusted peer list so newly approved 4th+ members see everyone
          const trustedList = await invoke<Array<{ peerId: string; name: string; color: string }>>(
            "list_room_trusted_peers"
          ).catch(() => []);
          for (const tp of trustedList) {
            if (tp.peerId !== entry.peerId && tp.peerId !== localPeerIdRef.current) {
              sendOverChatDc(entry, {
                type: "peer_approved",
                peerId: tp.peerId,
                name: tp.name,
                color: tp.color,
              });
            }
          }
        } else if (msg.type === "sync_res") {
          if (waitingApprovalRef.current) return;
          for (const m of msg.messages || []) {
            const added = await invoke<boolean>("persist_incoming_message", {
              message: m,
              fromSync: true,
            }).catch(() => false);
            if (added) callbacksRef.current.onChatMessage(m);
          }
          for (const r of msg.reactions || []) {
            const added = await invoke<boolean>("persist_incoming_reaction", {
              reaction: r,
            }).catch(() => false);
            if (added) callbacksRef.current.onReaction(r);
          }
        } else if (msg.type === "update_offer" && msg.offer) {
          entry.updateOffer = msg.offer;
          callbacksRef.current.onPeerUpdateOffer(entry.peerId, entry.name, msg.offer);
          syncPeersUI();
        } else if (msg.type === "rtc_desc" && msg.description) {
          // Fast renegotiation for voice & screen share directly over P2P DataChannel!
          await handleRemoteDescription(entry, msg.description);
        } else if (msg.type === "rtc_ice" && msg.candidate) {
          try {
            await entry.pc.addIceCandidate(msg.candidate);
          } catch {}
        } else if (msg.type === "voice_links") {
          entry.voiceBridgeCapable = true;
          entry.voiceLinksCount += 1;
          const list = Array.isArray(msg.peerIds) ? msg.peerIds : [];
          entry.directVoicePeers = new Set(list.filter((id: unknown) => typeof id === "string"));
        } else if (msg.type === "bridge_map" && typeof msg.streamId === "string" && typeof msg.sourcePeerId === "string") {
          const info = {
            sourcePeerId: msg.sourcePeerId,
            sourceName: typeof msg.sourceName === "string" ? msg.sourceName : "Друг",
            trackId: typeof msg.trackId === "string" ? msg.trackId : undefined,
          };
          entry.incomingBridgeMap.set(msg.streamId, info);
          if (info.trackId) {
            entry.incomingBridgeTrackMap.set(info.trackId, {
              sourcePeerId: info.sourcePeerId,
              sourceName: info.sourceName,
              streamId: msg.streamId,
            });
          }
        } else if (msg.type === "bridge_stop" && typeof msg.streamId === "string") {
          const prevMap = entry.incomingBridgeMap.get(msg.streamId);
          entry.incomingBridgeMap.delete(msg.streamId);
          if (prevMap?.trackId) entry.incomingBridgeTrackMap.delete(prevMap.trackId);
          if (typeof msg.trackId === "string") entry.incomingBridgeTrackMap.delete(msg.trackId);
          const rel = entry.relayedAudioEls.get(msg.streamId);
          if (rel) {
            try {
              rel.sourceNode?.disconnect();
            } catch {}
            rel.audioEl.pause();
            rel.audioEl.srcObject = null;
            rel.audioEl.remove();
            entry.relayedAudioEls.delete(msg.streamId);
          }
        } else if (msg.type === "screen_stop") {
          entry.screenSharing = false;
          clearRemoteScreen(entry.peerId, entry);
          syncPeersUI();
        } else if (msg.type === "peer_approved" && msg.peerId) {
          const apId = msg.peerId as string;
          const apName = (msg.name as string) || "Друг";
          const apColor = (msg.color as string) || "#5865F2";
          if (pendingRef.current.has(apId)) {
            pendingRef.current.delete(apId);
            setPendingRequests(Array.from(pendingRef.current.values()).map((v) => v.req));
          }
          await invoke("upsert_known_peer", { peerId: apId, name: apName, color: apColor }).catch(() => {});
          if (apId !== localPeerIdRef.current && !isEntryHealthy(entriesRef.current.get(apId))) {
            netLog(`${entry.name} одобрил «${apName}» — подключаемся`);
            sendAnnounce(apId, "announce_ack");
            if (localPeerIdRef.current < apId) {
              initiateBundledOffer(apId, apName, apColor);
            }
          }
        } else if (msg.type === "peer_rejected" && msg.peerId) {
          const rjId = msg.peerId as string;
          if (pendingRef.current.has(rjId)) {
            pendingRef.current.delete(rjId);
            setPendingRequests(Array.from(pendingRef.current.values()).map((v) => v.req));
          }
          if (msg.action === "block") {
            destroyPeerEntry(rjId, false);
          }
        } else if (msg.type === "leave") {
          destroyPeerEntry(entry.peerId, true);
        }
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [destroyPeerEntry, myHelloPayload, sendOverChatDc, syncPeersUI]
  );

  const handleRemoteDescription = useCallback(
    async (entry: PeerConnEntry, desc: RTCSessionDescriptionInit) => {
      const pc = entry.pc;
      const polite = localPeerIdRef.current > entry.peerId;
      try {
        const readyForOffer =
          !entry.makingOffer &&
          (pc.signalingState === "stable" || entry.isSettingRemoteAnswerPending);
        const offerCollision = desc.type === "offer" && !readyForOffer;
        entry.ignoreOffer = !polite && offerCollision;
        netLog(
          `Получен SDP ${desc.type} от ${entry.name} (sig=${pc.signalingState}, dir=${summarizeAudioDir(pc)}${offerCollision ? `, коллизия polite=${polite} ignore=${entry.ignoreOffer}` : ""})`
        );
        if (entry.ignoreOffer) {
          // Never leave voice stuck after a collision — watchdog will re-check once stable
          if (inVoiceRef.current) {
            window.setTimeout(() => {
              if (
                inVoiceRef.current &&
                entriesRef.current.get(entry.peerId) === entry &&
                entry.chatDc?.readyState === "open" &&
                entry.pc.signalingState === "stable"
              ) {
                const audioOk = entry.pc
                  .getTransceivers()
                  .some(
                    (t) =>
                      t.sender.track?.kind === "audio" &&
                      (t.currentDirection === "sendrecv" || t.currentDirection === "sendonly")
                  );
                if (!audioOk && !entry.makingOffer) {
                  entry.makingOffer = true;
                  entry.pc
                    .setLocalDescription()
                    .then(() => {
                      sendOverChatDc(entry, { type: "rtc_desc", description: tuneDesc(entry.pc.localDescription) });
                      netLog(`Повтор SDP offer после коллизии → ${entry.name}`);
                    })
                    .catch(() => {})
                    .finally(() => {
                      entry.makingOffer = false;
                    });
                }
              }
            }, 600);
          }
          return;
        }

        if (desc.type === "answer" && pc.signalingState !== "have-local-offer") {
          netLog(`Пропущен дубликат/устаревший SDP answer от ${entry.name} (sig=${pc.signalingState})`);
          return;
        }
        entry.isSettingRemoteAnswerPending = desc.type === "answer";
        await pc.setRemoteDescription(desc);
        entry.isSettingRemoteAnswerPending = false;

        if (desc.type === "offer") {
          await pc.setLocalDescription();
          if (entry.chatDc?.readyState === "open") {
            sendOverChatDc(entry, { type: "rtc_desc", description: tuneDesc(pc.localDescription) });
            netLog(`Отправлен SDP answer (голос/экран) → ${entry.name} (dir=${summarizeAudioDir(pc)})`);
          } else {
            await waitForIceGather(pc, 1800);
            await sendSignalSafe(entry.peerId, "rtc_answer", {
              description: tuneDesc(pc.localDescription),
            });
          }
        }
      } catch (e) {
        netLog(`SDP ошибка (${entry.name}): ${String(e)}`);
      }
    },
    [sendOverChatDc, sendSignalSafe]
  );

  const ensurePeerEntry = useCallback(
    (peerId: string, name = "Друг", color = "#5865F2", isInitiator = false): PeerConnEntry => {
      const existing = entriesRef.current.get(peerId);
      if (existing) {
        if (name && name !== "Друг") existing.name = name;
        if (color) existing.color = color;
        return existing;
      }

      const pc = new RTCPeerConnection(buildIceConfig(settingsRef.current));
      const entry: PeerConnEntry = {
        peerId,
        name,
        color,
        pc,
        chatDc: null,
        filesDc: null,
        makingOffer: false,
        ignoreOffer: false,
        isSettingRemoteAnswerPending: false,
        remoteAudioStream: new MediaStream(),
        remoteScreenStream: new MediaStream(),
        voiceBridgeCapable: false,
        voiceLinksCount: 0,
        directVoicePeers: new Set(),
        bridgedSenders: new Map(),
        incomingBridgeMap: new Map(),
        incomingBridgeTrackMap: new Map(),
        relayedAudioEls: new Map(),
        joinedAt: Date.now(),
        appVersion: "",
        updateOffer: null,
        inVoice: false,
        muted: false,
        deafened: false,
        screenSharing: false,
        rttMs: null,
        connectionKind: "reconnecting",
        lastError: null,
        lastSeenAt: Date.now(),
      };
      entriesRef.current.set(peerId, entry);

      // Attach local audio/screen tracks if already active
      if (localAudioRef.current) {
        for (const track of localAudioRef.current.getAudioTracks()) {
          pc.addTrack(track, localAudioRef.current);
        }
      }
      if (localScreenRef.current) {
        for (const track of localScreenRef.current.getTracks()) {
          pc.addTrack(track, localScreenRef.current);
        }
      }

      if (isInitiator) {
        wireChatDc(entry, pc.createDataChannel("chat", { ordered: true }));
        wireFilesDc(entry, pc.createDataChannel("files", { ordered: true }));
      } else {
        pc.ondatachannel = (ev) => {
          if (ev.channel.label === "chat") wireChatDc(entry, ev.channel);
          else if (ev.channel.label === "files") wireFilesDc(entry, ev.channel);
        };
      }

      // Send trickle ICE only when DataChannel is already open (zero ntfy spam!)
      pc.onicecandidate = (ev) => {
        if (ev.candidate && entry.chatDc?.readyState === "open") {
          sendOverChatDc(entry, { type: "rtc_ice", candidate: ev.candidate });
        }
      };

      pc.onnegotiationneeded = async () => {
        // Initial connection offer is handled explicitly with bundled ICE over signaling
        if (!entry.chatDc || entry.chatDc.readyState !== "open") return;
        if (entry.makingOffer) return;
        if (
          pc.iceConnectionState === "failed" ||
          pc.iceConnectionState === "disconnected" ||
          pc.connectionState === "failed" ||
          pc.connectionState === "closed"
        ) {
          return;
        }
        try {
          entry.makingOffer = true;
          await pc.setLocalDescription();
          sendOverChatDc(entry, { type: "rtc_desc", description: tuneDesc(pc.localDescription) });
          netLog(`Отправлен SDP offer (голос/экран) → ${entry.name}`);
        } catch (e) {
          netLog(`Ошибка ренегоциации с ${entry.name}: ${String(e)}`);
        } finally {
          entry.makingOffer = false;
        }
      };

      pc.ontrack = (ev) => {
        const track = ev.track;
        netLog(`Получен ${track.kind}-трек от ${entry.name}`);
        if (track.kind === "audio") {
          const incomingStream = ev.streams[0];
          const isScreenAudio = incomingStream && incomingStream.getVideoTracks().length > 0;
          const byStream = incomingStream ? entry.incomingBridgeMap.get(incomingStream.id) : undefined;
          const byTrack = entry.incomingBridgeTrackMap.get(track.id);
          const bridgeInfo = byStream || byTrack;
          const bridgeKey = incomingStream?.id || byTrack?.streamId || track.id;
          if (isScreenAudio) {
            entry.remoteScreenStream.addTrack(track);
            setRemoteScreens((prev) => ({
              ...prev,
              [peerId]: new MediaStream(entry.remoteScreenStream.getTracks()),
            }));
          } else if (bridgeInfo) {
            // Relayed 1-hop voice track from a friend who cannot reach us directly.
            // NEVER store in entry.remoteVoiceTrack (prevents multi-hop echo loops).
            const existingRel = entry.relayedAudioEls.get(bridgeKey);
            if (existingRel) {
              try {
                existingRel.sourceNode?.disconnect();
              } catch {}
              existingRel.audioEl.pause();
              existingRel.audioEl.srcObject = null;
              existingRel.audioEl.remove();
            }
            const relStream = new MediaStream([track]);
            const audioEl = document.createElement("audio");
            audioEl.autoplay = true;
            (audioEl as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
            audioEl.style.display = "none";
            document.body.appendChild(audioEl);
            audioEl.srcObject = relStream;
            const canHear = inVoiceRef.current && !deafenedRef.current;
            const vol = settingsRef.current.peerVolumes[bridgeInfo.sourcePeerId] ?? 1.0;
            audioEl.muted = !canHear;
            audioEl.volume = Math.min(1, Math.max(0, vol));
            const sinkId = settingsRef.current.speakerDeviceId;
            if (sinkId && "setSinkId" in audioEl) {
              (audioEl as unknown as { setSinkId: (id: string) => Promise<void> })
                .setSinkId(sinkId)
                .catch(() => {});
            }
            if (canHear) {
              audioEl.play().catch(() => {});
            }
            let relAnalyser: AnalyserNode | undefined;
            let relSource: MediaStreamAudioSourceNode | undefined;
            try {
              if (!entry.audioCtx) {
                entry.audioCtx = new AudioContext();
              }
              entry.audioCtx.resume().catch(() => {});
              relSource = entry.audioCtx.createMediaStreamSource(relStream);
              relAnalyser = entry.audioCtx.createAnalyser();
              relAnalyser.fftSize = 256;
              relSource.connect(relAnalyser);
            } catch {}
            entry.relayedAudioEls.set(bridgeKey, {
              audioEl,
              sourcePeerId: bridgeInfo.sourcePeerId,
              analyser: relAnalyser,
              sourceNode: relSource,
            });
            track.onended = () => {
              const cur = entry.relayedAudioEls.get(bridgeKey);
              if (cur && cur.audioEl === audioEl) {
                try {
                  cur.sourceNode?.disconnect();
                } catch {}
                audioEl.pause();
                audioEl.srcObject = null;
                audioEl.remove();
                entry.relayedAudioEls.delete(bridgeKey);
              }
            };
            netLog(`Получен голос через мост: ${bridgeInfo.sourceName} (через ${entry.name})`);
          } else {
            // Replace ended tracks on voice rejoin so Chromium always plays the active mic track
            for (const old of entry.remoteAudioStream.getAudioTracks()) {
              if (old.readyState === "ended" || old.id !== track.id) {
                entry.remoteAudioStream.removeTrack(old);
              }
            }
            entry.remoteAudioStream.addTrack(track);
            entry.remoteVoiceTrack = track;
            track.onended = () => {
              if (entry.remoteVoiceTrack === track) {
                entry.remoteVoiceTrack = undefined;
              }
            };
            attachRemoteAudio(peerId, entry, new MediaStream([track]));
          }
        } else if (track.kind === "video") {
          entry.remoteScreenStream = ev.streams[0] || new MediaStream([track]);
          setRemoteScreens((prev) => ({
            ...prev,
            [peerId]: new MediaStream(entry.remoteScreenStream.getTracks()),
          }));
          track.onended = () => {
            entry.screenSharing = false;
            clearRemoteScreen(peerId, entry);
          };
          track.onmute = () => {
            if (!entry.screenSharing || track.readyState === "ended") {
              clearRemoteScreen(peerId, entry);
            }
          };
        }
      };

      pc.oniceconnectionstatechange = () => {
        const st = pc.iceConnectionState;
        netLog(`ICE ${entry.name}: ${st}`);
        setIceStates((prev) => ({
          ...prev,
          [peerId]: { state: st, kind: prev[peerId]?.kind || "" },
        }));

        if (st === "connected" || st === "completed") {
          if (entry.iceRestartTimer) {
            window.clearTimeout(entry.iceRestartTimer);
            entry.iceRestartTimer = undefined;
          }
          entry.lastError = null;
          pc.getStats()
            .then((stats) => {
              let candType = "";
              let activePair: Record<string, unknown> | null = null;
              stats.forEach((report) => {
                if (report.type === "candidate-pair" && report.state === "succeeded" && report.nominated) {
                  activePair = report as Record<string, unknown>;
                }
              });
              if (activePair && typeof activePair["remoteCandidateId"] === "string") {
                const rc = stats.get(activePair["remoteCandidateId"] as string) as
                  | { candidateType?: string; address?: string }
                  | undefined;
                if (rc?.candidateType) candType = rc.candidateType;
                if (rc?.candidateType === "relay") entry.connectionKind = "relay";
                else if (rc?.candidateType === "host") entry.connectionKind = "lan";
                else entry.connectionKind = "direct";
              } else {
                entry.connectionKind = "direct";
              }
              setIceStates((prev) => ({ ...prev, [peerId]: { state: st, kind: candType } }));
              syncPeersUI();
            })
            .catch(() => {});
        } else if (st === "failed" || st === "disconnected") {
          if (st === "failed") {
            entry.lastError = "Прямое соединение разорвано — переподключаемся...";
            entry.connectionKind = "reconnecting";
            netLog(`ICE failed для ${entry.name} — сброс зомби-соединения`);
            syncPeersUI();
            if (entry.iceRestartTimer) window.clearTimeout(entry.iceRestartTimer);
            entry.iceRestartTimer = window.setTimeout(() => {
              entry.iceRestartTimer = undefined;
              destroyPeerEntry(peerId, false);
              sendAnnounce(peerId, "announce");
            }, 1500);
          } else if (!entry.iceRestartTimer) {
            entry.connectionKind = "reconnecting";
            syncPeersUI();
            // If still disconnected after 5s, the peer likely restarted/reloaded -> destroy zombie PC and re-announce!
            entry.iceRestartTimer = window.setTimeout(() => {
              entry.iceRestartTimer = undefined;
              if (
                pc.iceConnectionState === "disconnected" ||
                pc.iceConnectionState === "failed" ||
                pc.connectionState === "failed"
              ) {
                netLog(`Долгий обрыв с ${entry.name} — перезапуск P2P`);
                destroyPeerEntry(peerId, false);
                sendAnnounce(peerId, "announce");
              }
            }, 5000);
          }
        }
      };

      syncPeersUI();
      return entry;
    },
    [attachRemoteAudio, sendOverChatDc, syncPeersUI, wireChatDc, wireFilesDc]
  );

  const isEntryHealthy = (entry: PeerConnEntry | undefined): boolean => {
    if (!entry) return false;
    const ice = entry.pc.iceConnectionState;
    const pcs = entry.pc.connectionState;
    if (ice === "failed" || ice === "disconnected" || ice === "closed") return false;
    if (pcs === "failed" || pcs === "disconnected" || pcs === "closed") return false;
    return entry.chatDc?.readyState === "open";
  };

  const initiateBundledOffer = useCallback(
    async (peerId: string, name: string, color: string) => {
      const existing = entriesRef.current.get(peerId);
      // Avoid killing a healthy open or freshly-started connecting attempt
      if (existing) {
        if (isEntryHealthy(existing)) return;
        const ice = existing.pc.iceConnectionState;
        const pcs = existing.pc.connectionState;
        const isDead =
          ice === "failed" ||
          ice === "disconnected" ||
          ice === "closed" ||
          pcs === "failed" ||
          pcs === "closed";
        const age = Date.now() - (existing.offerStartedAt || 0);
        const maxWait = ice === "checking" ? 25000 : 12000;
        if (!isDead && age < maxWait) {
          return;
        }
      }

      destroyPeerEntry(peerId, false);
      const entry = ensurePeerEntry(peerId, name, color, true);
      const offerId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      entry.offerId = offerId;
      entry.offerStartedAt = Date.now();
      try {
        entry.makingOffer = true;
        const offer = await entry.pc.createOffer();
        await entry.pc.setLocalDescription(offer);
        await waitForIceGather(entry.pc, 3500);
        // Check if this entry was superseded while gathering ICE
        if (entriesRef.current.get(peerId) !== entry || entry.offerId !== offerId) return;
        const cleanedOffer = stripHijackedSrflx(entry.pc.localDescription?.sdp);
        const candSum = `${summarizeCandidates(cleanedOffer.sdp)}${cleanedOffer.dropped > 0 ? ` (без ${cleanedOffer.dropped} warp)` : ""}`;
        entry.offerCandidatesSummary = candSum;
        netLog(`Отправлен WebRTC Offer → ${name} (${candSum})`);
        await sendSignalSafe(peerId, "rtc_offer", {
          offerId,
          description: tuneDesc(entry.pc.localDescription),
          meta: myHelloPayload(),
        });
      } catch (e) {
        netLog(`Ошибка создания Offer для ${name}: ${String(e)}`);
        entry.lastError = String(e);
        syncPeersUI();
      } finally {
        entry.makingOffer = false;
      }
    },
    [destroyPeerEntry, ensurePeerEntry, myHelloPayload, sendSignalSafe, syncPeersUI]
  );

  // Listen to backend E2E encrypted signaling events (ntfy.sh)
  useEffect(() => {
    const u1 = listen<{ connected: boolean }>("signaling-status", (ev) => {
      setSignalingOnline(ev.payload.connected);
      if (!ev.payload.connected) {
        // Force fresh announce once signaling reconnects!
        announcedRoomRef.current = null;
      } else if (roomIdRef.current && announcedRoomRef.current !== roomIdRef.current) {
        announcedRoomRef.current = roomIdRef.current;
        sendAnnounce(null, "announce");
      }
    });

    const u2 = listen<SignalingEnvelope>("signal-message", async (ev) => {
      const env = ev.payload;
      const fromId = env.fromPeerId;
      if (!fromId || fromId === localPeerIdRef.current) return;

      const blocked = await invoke<boolean>("is_peer_blocked", { peerId: fromId }).catch(() => false);
      if (blocked) return;

      if (env.kind === "announce" || env.kind === "announce_ack") {
        const meta = env.payload || {};
        const name = meta.name || "Друг";
        const color = meta.color || "#5865F2";

        const trusted = await invoke<boolean>("is_peer_trusted", { peerId: fromId }).catch(() => false);
        // SECURITY FIX: check BOTH announce AND announce_ack so unapproved peers cannot bypass approval!
        if (!trusted && settingsRef.current.requireApproval) {
          netLog(`Запрос на вход от «${name}» (${env.kind}) — ждём подтверждения`);
          const req: PendingPeerRequest = {
            peerId: fromId,
            name,
            color,
            requestedAt: Date.now(),
          };
          pendingRef.current.set(fromId, { req, remoteMeta: meta });
          setPendingRequests(Array.from(pendingRef.current.values()).map((v) => v.req));
          await sendSignalSafe(fromId, "waiting_approval", {
            name: profileRef.current?.name || "Участник комнаты",
            color: profileRef.current?.color || "#5865F2",
          });
          return;
        }

        await invoke("upsert_known_peer", { peerId: fromId, name, color }).catch(() => {});
        knownPeersRef.current.set(fromId, {
          ...(knownPeersRef.current.get(fromId) || ({} as PeerStatus)),
          peerId: fromId,
          name,
          color,
          connected: false,
          connectionKind: "reconnecting",
          rttMs: null,
          isCoordinator: false,
          inVoice: !!meta.inVoice,
          muted: !!meta.muted,
          deafened: !!meta.deafened,
          screenSharing: !!meta.screenSharing,
          appVersion: meta.appVersion || "",
          hasUpdateVersion: meta.updateOffer?.version || null,
          joinedAt: meta.joinedAt || Date.now(),
          lastSeenAt: Date.now(),
          relayUrl: null,
          directAddrs: [],
        });
        syncPeersUI();

        if (env.kind === "announce") {
          await sendAnnounce(fromId, "announce_ack");
        }

        // Deterministic single initiator avoids dual-dial collision!
        const existing = entriesRef.current.get(fromId);
        if (!isEntryHealthy(existing)) {
          if (env.kind === "announce") {
            netLog(`Получен announce от ${name} (v${meta.appVersion || "?"})`);
          }
          if (localPeerIdRef.current < fromId) {
            await initiateBundledOffer(fromId, name, color);
          }
        }
      } else if (env.kind === "waiting_approval") {
        // Block voice/screen immediately until ANY room member approves us
        waitingApprovalRef.current = true;
        setWaitingApproval(true);
        if (inVoiceRef.current) {
          leaveVoice();
          callbacksRef.current.onToast("Дождитесь одобрения участников комнаты, чтобы зайти в голос", "warn");
        }
        const existing = knownPeersRef.current.get(fromId);
        const meta = env.payload || {};
        knownPeersRef.current.set(fromId, {
          ...(existing || {
            peerId: fromId,
            rttMs: null,
            isCoordinator: false,
            inVoice: false,
            muted: false,
            deafened: false,
            screenSharing: false,
            appVersion: "",
            hasUpdateVersion: null,
            joinedAt: Date.now(),
            relayUrl: null,
            directAddrs: [],
          }),
          name: meta.name || existing?.name || "Комната",
          color: meta.color || existing?.color || "#5865F2",
          connected: false,
          connectionKind: "waiting_approval",
          lastSeenAt: Date.now(),
        });
        syncPeersUI();
      } else if (env.kind === "approval_granted") {
        // Ignore self-approval attempts from unapproved newcomers
        if (pendingRef.current.has(fromId)) return;
        if (waitingApprovalRef.current) {
          waitingApprovalRef.current = false;
          setWaitingApproval(false);
          callbacksRef.current.onToast("Вас одобрили в комнате! Теперь можно пользоваться чатом и голосом", "success");
        }
        await invoke("upsert_known_peer", {
          peerId: fromId,
          name: env.payload?.name || "Участник",
          color: env.payload?.color || "#5865F2",
        }).catch(() => {});
        sendAnnounce(fromId, "announce_ack");
      } else if (env.kind === "approval_rejected") {
        waitingApprovalRef.current = true;
        setWaitingApproval(true);
        if (inVoiceRef.current) leaveVoice();
        callbacksRef.current.onToast("Участник комнаты отклонил ваш запрос на вход", "warn");
      } else if (env.kind === "rtc_offer" && env.payload?.description) {
        const meta = env.payload.meta || {};
        const name = meta.name || knownPeersRef.current.get(fromId)?.name || "Друг";
        const color = meta.color || knownPeersRef.current.get(fromId)?.color || "#5865F2";
        const trusted = await invoke<boolean>("is_peer_trusted", { peerId: fromId }).catch(
          () => false
        );
        if (!trusted && settingsRef.current.requireApproval) {
          netLog(`Offer от неподтверждённого пира «${name}» отложен до одобрения`);
          const req: PendingPeerRequest = {
            peerId: fromId,
            name,
            color,
            requestedAt: Date.now(),
          };
          pendingRef.current.set(fromId, { req, remoteMeta: meta });
          setPendingRequests(Array.from(pendingRef.current.values()).map((v) => v.req));
          await sendSignalSafe(fromId, "waiting_approval", {
            name: profileRef.current?.name || "Владелец комнаты",
            color: profileRef.current?.color || "#5865F2",
          });
          return;
        }
        await invoke("upsert_known_peer", { peerId: fromId, name, color }).catch(() => {});
        const existing = entriesRef.current.get(fromId);
        const healthyOpen = isEntryHealthy(existing);
        const isDeadZombie =
          !!existing &&
          (existing.pc.iceConnectionState === "failed" ||
            existing.pc.iceConnectionState === "disconnected" ||
            existing.pc.iceConnectionState === "closed" ||
            existing.pc.connectionState === "failed" ||
            existing.pc.connectionState === "closed");
        const incomingOfferId = env.payload.offerId || "";
        const sameOfferId = !!incomingOfferId && existing?.offerId === incomingOfferId;
        const recentlyConnecting =
          !!existing &&
          !isDeadZombie &&
          Date.now() - (existing.offerStartedAt || 0) <
            (existing.pc.iceConnectionState === "checking" ? 25000 : 12000);

        netLog(`Получен WebRTC Offer от ${name}`);
        // Always replace dead/disconnected zombie PCs immediately!
        if (sameOfferId || healthyOpen || recentlyConnecting) {
          netLog(`Пропущен повторный Offer от ${name} (уже подключаемся)`);
          return;
        }

        destroyPeerEntry(fromId, false);
        const entry = ensurePeerEntry(fromId, name, color, false);
        entry.offerId = incomingOfferId;
        entry.offerStartedAt = Date.now();
        try {
          await entry.pc.setRemoteDescription(env.payload.description);
          await entry.pc.setLocalDescription();
          await waitForIceGather(entry.pc, 3500);
          if (entriesRef.current.get(fromId) !== entry) return;
          const cleanedAns = stripHijackedSrflx(entry.pc.localDescription?.sdp);
          const candSum = `${summarizeCandidates(cleanedAns.sdp)}${cleanedAns.dropped > 0 ? ` (без ${cleanedAns.dropped} warp)` : ""}`;
          entry.offerCandidatesSummary = candSum;
          netLog(`Отправлен WebRTC Answer → ${name} (${candSum})`);
          await sendSignalSafe(fromId, "rtc_answer", {
            offerId: incomingOfferId,
            description: tuneDesc(entry.pc.localDescription),
            meta: myHelloPayload(),
          });
        } catch (e) {
          netLog(`Ошибка обработки Offer от ${name}: ${String(e)}`);
          entry.lastError = String(e);
          syncPeersUI();
        }
      } else if (env.kind === "rtc_answer" && env.payload?.description) {
        const entry = entriesRef.current.get(fromId);
        const ansOfferId = env.payload.offerId || "";
        if (entry && entry.offerId && ansOfferId && entry.offerId !== ansOfferId) {
          netLog(`Пропущен устаревший Answer от ${entry.name}`);
          return;
        }
        if (entry && entry.pc.signalingState === "have-local-offer") {
          netLog(`Получен WebRTC Answer от ${entry.name}`);
          await entry.pc.setRemoteDescription(env.payload.description).catch((e) => {
            netLog(`Ошибка установки Answer: ${String(e)}`);
          });
        }
      } else if (env.kind === "chat_fallback" && env.payload?.message) {
        if (waitingApprovalRef.current) return;
        if (settingsRef.current.requireApproval) {
          const trusted = await invoke<boolean>("is_peer_trusted", { peerId: fromId }).catch(
            () => false
          );
          if (!trusted) {
            netLog(`Отклонено fallback-сообщение от неодобренного пира ${fromId.slice(0, 8)}`);
            return;
          }
        }
        const added = await invoke<boolean>("persist_incoming_message", {
          message: env.payload.message,
        }).catch(() => false);
        if (added) callbacksRef.current.onChatMessage(env.payload.message);
      } else if (env.kind === "reaction_fallback" && env.payload?.reaction) {
        if (waitingApprovalRef.current) return;
        if (settingsRef.current.requireApproval) {
          const trusted = await invoke<boolean>("is_peer_trusted", { peerId: fromId }).catch(
            () => false
          );
          if (!trusted) return;
        }
        const added = await invoke<boolean>("persist_incoming_reaction", {
          reaction: env.payload.reaction,
        }).catch(() => false);
        if (added) callbacksRef.current.onReaction(env.payload.reaction);
      } else if (env.kind === "leave") {
        destroyPeerEntry(fromId, true);
      }
    });

    return () => {
      u1.then((fn) => fn()).catch(() => {});
      u2.then((fn) => fn()).catch(() => {});
    };
  }, [
    destroyPeerEntry,
    ensurePeerEntry,
    initiateBundledOffer,
    myHelloPayload,
    sendAnnounce,
    sendSignalSafe,
    syncPeersUI,
  ]);

  // Ensure announce always fires once both roomId/profile and signaling are ready (no join race!)
  useEffect(() => {
    if (signalingOnline && roomId && profile?.id && announcedRoomRef.current !== roomId) {
      announcedRoomRef.current = roomId;
      sendAnnounce(null, "announce");
    }
  }, [signalingOnline, roomId, profile?.id, sendAnnounce]);

  // Send a best-effort "leave" when the window closes so friends immediately drop our dead PC
  // instead of waiting for ICE disconnected timeout on restart.
  useEffect(() => {
    const onBeforeUnload = () => {
      for (const entry of entriesRef.current.values()) {
        sendOverChatDc(entry, { type: "leave" });
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [sendOverChatDc]);

  // Self-healing periodic retry with exponential backoff:
  // Sends ONE broadcast announce per retry (instead of 1 per offline peer) to conserve relay quotas!
  useEffect(() => {
    if (!signalingOnline || !roomId || !profile?.id) return;
    let lastRetryAt = Date.now();
    let retryStep = 0;
    const delays = [20_000, 30_000, 60_000, 120_000, 300_000];
    const id = window.setInterval(() => {
      if (waitingApprovalRef.current) return;
      const now = Date.now();
      const offlinePeers = Array.from(knownPeersRef.current.values()).filter((kp) => {
        if (kp.peerId === localPeerIdRef.current) return false;
        if (pendingRef.current.has(kp.peerId)) return false;
        const entry = entriesRef.current.get(kp.peerId);
        if (isEntryHealthy(entry)) return false;
        if (entry && entry.offerStartedAt) {
          const ice = entry.pc.iceConnectionState;
          const waitLimit = ice === "checking" ? 25000 : 12000;
          if (now - entry.offerStartedAt < waitLimit && ice !== "failed" && ice !== "disconnected" && ice !== "closed") {
            return false;
          }
        }
        return true;
      });
      if (offlinePeers.length === 0) {
        retryStep = 0;
        return;
      }
      const waitMs = delays[Math.min(retryStep, delays.length - 1)];
      if (now - lastRetryAt >= waitMs) {
        lastRetryAt = now;
        retryStep = Math.min(retryStep + 1, delays.length - 1);
        sendAnnounce(null, "announce");
      }
    }, 5000);
    return () => window.clearInterval(id);
  }, [signalingOnline, roomId, profile?.id, sendAnnounce]);

  // Ping loop over direct WebRTC DataChannel (zero ntfy traffic!)
  useEffect(() => {
    const id = window.setInterval(() => {
      const now = Date.now();
      for (const entry of entriesRef.current.values()) {
        if (entry.chatDc?.readyState === "open") {
          entry.chatDc.send(JSON.stringify({ type: "ping", sentAt: now }));
        }
      }
    }, 4000);
    return () => window.clearInterval(id);
  }, []);

  // Apply per-peer volume, deafen, AND inVoice state live:
  // when you leave voice, remote audio MUST stop playing immediately even if friends are still in voice!
  useEffect(() => {
    const canHear = inVoice && !deafened;
    for (const [peerId, entry] of entriesRef.current.entries()) {
      const vol = settings.peerVolumes[peerId] ?? 1.0;
      if (entry.audioEl) {
        entry.audioEl.muted = !canHear || vol > 1.0;
        entry.audioEl.volume = Math.min(1, Math.max(0, vol));
        if (settings.speakerDeviceId && "setSinkId" in entry.audioEl) {
          (entry.audioEl as unknown as { setSinkId: (id: string) => Promise<void> })
            .setSinkId(settings.speakerDeviceId)
            .catch(() => {});
        }
        if (canHear && entry.audioEl.srcObject) {
          entry.audioEl.play().catch(() => {});
        } else {
          entry.audioEl.pause();
        }
      }
      if (entry.gainNode) {
        entry.gainNode.gain.value = canHear && vol > 1.0 ? vol : 0;
      }
      for (const rel of entry.relayedAudioEls.values()) {
        const relVol = settings.peerVolumes[rel.sourcePeerId] ?? 1.0;
        rel.audioEl.muted = !canHear;
        rel.audioEl.volume = Math.min(1, Math.max(0, relVol));
        if (settings.speakerDeviceId && "setSinkId" in rel.audioEl) {
          (rel.audioEl as unknown as { setSinkId: (id: string) => Promise<void> })
            .setSinkId(settings.speakerDeviceId)
            .catch(() => {});
        }
        if (canHear && rel.audioEl.srcObject) {
          rel.audioEl.play().catch(() => {});
        } else {
          rel.audioEl.pause();
        }
      }
    }
  }, [settings.peerVolumes, settings.speakerDeviceId, deafened, inVoice]);

  // Automatic 1-hop Mesh Voice Bridge (SFU-lite):
  // If friends B and C are both in voice with us (A) but cannot connect directly to each other,
  // A transparently forwards B's voice track to C (and C's to B) with zero echo and zero servers.
  useEffect(() => {
    if (!inVoice) return;
    const id = window.setInterval(() => {
      if (!inVoiceRef.current) return;
      const now = Date.now();
      const healthyEntries = Array.from(entriesRef.current.values()).filter((e) =>
        isEntryHealthy(e)
      );

      // 1) Share which peers we directly hear in voice
      const directIds = healthyEntries
        .filter((e) => e.inVoice && e.remoteVoiceTrack?.readyState === "live")
        .map((e) => e.peerId);
      for (const e of healthyEntries) {
        sendOverChatDc(e, { type: "voice_links", peerIds: directIds });
      }

      // 2) Reconcile needed 1-hop bridges (only between bridge-capable peers!)
      // Guard signalingState === "stable" && !makingOffer and perform at most 1 mutation
      // per target per tick so SDP renegotiation never silently drops a bridge offer!
      const activeVoice = healthyEntries.filter((e) => e.inVoice);
      for (const target of healthyEntries) {
        if (target.pc.signalingState !== "stable" || target.makingOffer) continue;
        let mutatedTarget = false;

        // Remove stale/unneeded bridges on this target
        for (const [srcId, b] of Array.from(target.bridgedSenders.entries())) {
          const src = entriesRef.current.get(srcId);
          const stillNeeded =
            target.inVoice &&
            target.voiceBridgeCapable &&
            src &&
            isEntryHealthy(src) &&
            src.inVoice &&
            src.remoteVoiceTrack === b.track &&
            b.track.readyState === "live" &&
            !target.directVoicePeers.has(srcId);
          // Single-bridge election: if another peer with lower peerId also sees both, yield
          const higherPeerExists =
            stillNeeded &&
            src &&
            activeVoice.some(
              (x) =>
                x.peerId !== srcId &&
                x.peerId !== target.peerId &&
                x.voiceBridgeCapable &&
                x.directVoicePeers.has(srcId) &&
                x.directVoicePeers.has(target.peerId) &&
                x.peerId < localPeerIdRef.current
            );
          if (!stillNeeded || higherPeerExists) {
            try {
              target.pc.removeTrack(b.sender);
            } catch {}
            sendOverChatDc(target, { type: "bridge_stop", streamId: b.streamId, trackId: b.track.id });
            target.bridgedSenders.delete(srcId);
            netLog(`Голосовой мост остановлен: ${src?.name || srcId.slice(0, 8)} → ${target.name}`);
            mutatedTarget = true;
            break;
          }
          // Self-heal if a glare collision left this bridged sender unnegotiated
          const tr = target.pc.getTransceivers().find((t) => t.sender === b.sender);
          if (tr && tr.currentDirection !== "sendonly" && tr.currentDirection !== "sendrecv") {
            target.makingOffer = true;
            target.pc
              .setLocalDescription()
              .then(() => {
                sendOverChatDc(target, { type: "rtc_desc", description: tuneDesc(target.pc.localDescription) });
                netLog(`Автоповтор SDP (мост ${src?.name || srcId.slice(0, 8)} → ${target.name})`);
              })
              .catch(() => {})
              .finally(() => {
                target.makingOffer = false;
              });
            mutatedTarget = true;
            break;
          }
        }
        if (mutatedTarget) continue;

        if (!target.inVoice || !target.voiceBridgeCapable || target.voiceLinksCount < 2) continue;
        for (const src of activeVoice) {
          if (src.peerId === target.peerId) continue;
          const track = src.remoteVoiceTrack;
          if (!track || track.readyState !== "live") continue;
          if (target.directVoicePeers.has(src.peerId)) continue;
          if (target.bridgedSenders.has(src.peerId)) continue;
          // 4s grace so direct P2P gets first chance to connect without temporary bridging
          const newestDc = Math.max(src.dcOpenedAt || 0, target.dcOpenedAt || 0);
          if (newestDc > 0 && now - newestDc < 4000) continue;
          const yieldToOther = activeVoice.some(
            (x) =>
              x.peerId !== src.peerId &&
              x.peerId !== target.peerId &&
              x.voiceBridgeCapable &&
              x.directVoicePeers.has(src.peerId) &&
              x.directVoicePeers.has(target.peerId) &&
              x.peerId < localPeerIdRef.current
          );
          if (yieldToOther) continue;

          try {
            const relayStream = new MediaStream([track]);
            // Send bridge_map BEFORE addTrack so target maps streamId before ontrack fires!
            sendOverChatDc(target, {
              type: "bridge_map",
              streamId: relayStream.id,
              trackId: track.id,
              sourcePeerId: src.peerId,
              sourceName: src.name,
            });
            const sender = target.pc.addTrack(track, relayStream);
            target.bridgedSenders.set(src.peerId, {
              sender,
              streamId: relayStream.id,
              track,
            });
            netLog(`Голосовой мост: ${src.name} → ${target.name} (прямой P2P между ними недоступен)`);
            break;
          } catch (err) {
            netLog(`Ошибка голосового моста (${src.name} → ${target.name}): ${String(err)}`);
          }
        }
      }
    }, 3000);
    return () => window.clearInterval(id);
  }, [inVoice, sendOverChatDc]);

  useEffect(() => {
    applyLocalAudioEnabled();
  }, [muted, deafened, settings.inputMode, applyLocalAudioEnabled]);

  // Hot-swap microphone & noise suppressor (RNNoise <-> GTCRN <-> WebRTC <-> Off) live during call!
  useEffect(() => {
    if (!inVoice) return;
    const requestedMode = resolveNoiseMode(settings.noiseSuppressionMode, settings.noiseSuppression);
    const sig = `${settings.micDeviceId}|${requestedMode}|${settings.echoCancellation}|${settings.autoGainControl}`;
    if (!activeMicSigRef.current || sig === activeMicSigRef.current) return;
    activeMicSigRef.current = sig;

    let cancelled = false;
    (async () => {
      try {
        const micRes = await openMicStream(
          requestedMode,
          {
            micDeviceId: settings.micDeviceId,
            micDeviceLabel: settings.micDeviceLabel,
            echoCancellation: settings.echoCancellation,
            autoGainControl: settings.autoGainControl,
          },
          netLog
        );
        if (cancelled || !inVoiceRef.current) {
          micRes.stream.getTracks().forEach((t) => t.stop());
          return;
        }
        const pipeline = await createVoicePipeline(micRes.stream, {
          noiseSuppressionMode: requestedMode,
          micGain: settings.micGain ?? 1.0,
          vadThreshold: settings.vadThreshold,
          gateEnabled: settings.inputMode !== "ptt",
          onLog: netLog,
        });
        const newTrack = pipeline.outputStream.getAudioTracks()[0];
        const oldTrack = localAudioRef.current?.getAudioTracks()[0];
        if (newTrack && oldTrack) {
          for (const entry of entriesRef.current.values()) {
            // Strictly match oldTrack so we NEVER accidentally replace screen-share audio!
            const sender = entry.pc.getSenders().find((s) => s.track === oldTrack);
            if (sender) {
              await sender.replaceTrack(newTrack).catch(() => {});
            }
          }
        }
        voicePipelineRef.current?.destroy();
        localRawAudioRef.current?.getTracks().forEach((t) => t.stop());
        voicePipelineRef.current = pipeline;
        localRawAudioRef.current = micRes.stream;
        localAudioRef.current = pipeline.outputStream;
        localMicLabelRef.current = micRes.actualLabel;
        setActiveNoiseMode(pipeline.activeMode);
        applyLocalAudioEnabled();
        // Auto-recover if USB headset is unplugged mid-call
        const rawT = micRes.stream.getAudioTracks()[0];
        if (rawT) {
          rawT.onended = () => {
            if (inVoiceRef.current) {
              callbacksRef.current.onToast("Микрофон отключился — пробуем переключиться...", "warn");
              activeMicSigRef.current = "unplugged";
            }
          };
        }
        netLog(`Микрофон/шумодав обновлён на лету: ${micRes.actualLabel} (${pipeline.activeMode})`);
      } catch (e) {
        netLog(`Ошибка переключения микрофона: ${String(e)}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    inVoice,
    settings.micDeviceId,
    settings.micDeviceLabel,
    settings.noiseSuppressionMode,
    settings.noiseSuppression,
    settings.echoCancellation,
    settings.autoGainControl,
    applyLocalAudioEnabled,
  ]);

  useEffect(() => {
    if (voicePipelineRef.current) {
      voicePipelineRef.current.setMicGain(settings.micGain ?? 1.0);
    }
  }, [settings.micGain]);

  useEffect(() => {
    if (voicePipelineRef.current) {
      voicePipelineRef.current.setGate(settings.vadThreshold, settings.inputMode !== "ptt");
    }
  }, [settings.vadThreshold, settings.inputMode]);

  // Push-to-Talk key listener (also resets on window blur so Alt-Tab never sticks mic open!)
  useEffect(() => {
    if (!inVoice || settings.inputMode !== "ptt") return;
    const onDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.code === settings.pttKey && !pttPressedRef.current) {
        pttPressedRef.current = true;
        applyLocalAudioEnabled();
      }
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.code === settings.pttKey) {
        pttPressedRef.current = false;
        applyLocalAudioEnabled();
      }
    };
    const onBlur = () => {
      if (pttPressedRef.current) {
        pttPressedRef.current = false;
        applyLocalAudioEnabled();
      }
    };
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [inVoice, settings.inputMode, settings.pttKey, applyLocalAudioEnabled]);

  // Network-verified speaking detector loop:
  // Your own green glow lights up ONLY when:
  //   1) Mic isn't muted/deafened and noise gate (or PTT) is open, AND
  //   2) Voice RTP bytes are ACTUALLY leaving over the network to at least one connected peer!
  useEffect(() => {
    if (!inVoice) {
      setLocalSpeaking(false);
      setLocalGateOpen(false);
      setLocalSendingRtp(false);
      localGateOpenRef.current = false;
      localSendingRtpRef.current = false;
      localMicLevelRef.current = 0;
      return;
    }
    let localHoldUntil = 0;
    const peerHoldUntil: Record<string, number> = {};

    const id = window.setInterval(() => {
      const now = Date.now();
      const pipeline = voicePipelineRef.current;
      if (pipeline && !mutedRef.current && !deafenedRef.current) {
        if (pipeline.ctx.state === "suspended") pipeline.ctx.resume().catch(() => {});
        const buf = new Uint8Array(pipeline.preGateAnalyser.frequencyBinCount);
        pipeline.preGateAnalyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / buf.length);
        localMicLevelRef.current = rms;

        const isPtt = settingsRef.current.inputMode === "ptt";
        const gateOpen = isPtt ? pttPressedRef.current : pipeline.isGateOpen();
        localGateOpenRef.current = gateOpen;
        setLocalGateOpen(gateOpen);

        const sendingNow = gateOpen && localSendingRtpRef.current;
        if (sendingNow) localHoldUntil = now + 220;
        setLocalSpeaking(now < localHoldUntil);
      } else {
        localMicLevelRef.current = 0;
        localGateOpenRef.current = false;
        setLocalGateOpen(false);
        setLocalSpeaking(false);
      }

      const next: Record<string, boolean> = {};
      for (const [peerId, entry] of entriesRef.current.entries()) {
        if (entry.audioCtx && entry.audioCtx.state === "suspended") {
          entry.audioCtx.resume().catch(() => {});
        }
        if (entry.analyser && entry.inVoice && !entry.muted && !entry.deafened) {
          const buf = new Uint8Array(entry.analyser.frequencyBinCount);
          entry.analyser.getByteTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) {
            const v = (buf[i] - 128) / 128;
            sum += v * v;
          }
          if (Math.sqrt(sum / buf.length) > 0.008) {
            peerHoldUntil[peerId] = now + 220;
          }
        }
        next[peerId] = now < (peerHoldUntil[peerId] || 0);
        // Also detect speaking activity on any 1-hop bridged voice streams!
        for (const rel of entry.relayedAudioEls.values()) {
          if (!rel.analyser) continue;
          const buf = new Uint8Array(rel.analyser.frequencyBinCount);
          rel.analyser.getByteTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) {
            const v = (buf[i] - 128) / 128;
            sum += v * v;
          }
          if (Math.sqrt(sum / buf.length) > 0.008) {
            peerHoldUntil[rel.sourcePeerId] = now + 220;
          }
          if (now < (peerHoldUntil[rel.sourcePeerId] || 0)) {
            next[rel.sourcePeerId] = true;
          }
        }
      }
      setSpeakingPeers(next);
    }, 75);

    // Real outbound RTP byte monitor (every 350ms): proves packets are leaving to friends!
    const rtpMonitor = window.setInterval(async () => {
      if (!inVoiceRef.current) return;
      const now = Date.now();
      let anySending = false;
      let bestRtt: number | null = null;
      let totalRecvPkts = 0;
      let totalLostPkts = 0;
      for (const entry of entriesRef.current.values()) {
        if (!isEntryHealthy(entry)) continue;
        if (entry.rttMs !== null) {
          bestRtt = bestRtt === null ? entry.rttMs : Math.max(bestRtt, entry.rttMs);
        }
        const dirOk = entry.pc
          .getTransceivers()
          .some(
            (t) =>
              t.sender.track?.kind === "audio" &&
              (t.currentDirection === "sendrecv" || t.currentDirection === "sendonly")
          );
        try {
          const stats = await entry.pc.getStats();
          let sent = 0;
          stats.forEach((r: any) => {
            if (r.type === "outbound-rtp" && r.kind === "audio") sent += r.bytesSent || 0;
            if (r.type === "inbound-rtp" && r.kind === "audio") {
              totalRecvPkts += r.packetsReceived || 0;
              totalLostPkts += r.packetsLost || 0;
            }
          });
          if (dirOk) {
            if (typeof entry.lastAudioBytesSent === "number" && sent > entry.lastAudioBytesSent) {
              entry.lastAudioSentActiveAt = now;
            }
            entry.lastAudioBytesSent = sent;
            if (entry.lastAudioSentActiveAt && now - entry.lastAudioSentActiveAt < 1400) {
              anySending = true;
            }
          }
        } catch {}
      }
      localSendingRtpRef.current = anySending;
      setLocalSendingRtp(anySending);
      const totalPkts = totalRecvPkts + totalLostPkts;
      const lossPct = totalPkts > 0 ? Math.min(100, Math.round((totalLostPkts / totalPkts) * 1000) / 10) : 0;
      setVoiceQuality({ rttMs: bestRtt, lossPct });
    }, 350);

    // Self-healing voice watchdog: ensures every open peer actually has an active sendrecv/sendonly audio track
    const watchdog = window.setInterval(() => {
      const stream = localAudioRef.current;
      if (!stream || !inVoiceRef.current) return;
      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState !== "live") return;
      const now = Date.now();
      for (const entry of entriesRef.current.values()) {
        if (!isEntryHealthy(entry)) continue;
        if (entry.pc.signalingState !== "stable" || entry.makingOffer) continue;
        if (now - (entry.lastVoiceRenegAt || 0) < 4000) continue;

        const hasSender = entry.pc.getSenders().some((s) => s.track === track);
        const audioDirOk = entry.pc
          .getTransceivers()
          .some(
            (t) =>
              t.sender.track === track &&
              (t.currentDirection === "sendrecv" || t.currentDirection === "sendonly")
          );
        if (!hasSender || !audioDirOk) {
          entry.lastVoiceRenegAt = now;
          const prevDir = summarizeAudioDir(entry.pc);
          if (!hasSender) {
            const reusable = entry.pc
              .getTransceivers()
              .find(
                (t) =>
                  t.currentDirection !== "stopped" &&
                  t.receiver.track?.kind === "audio" &&
                  !t.sender.track
              );
            if (reusable) {
              reusable.direction = "sendrecv";
              reusable.sender.replaceTrack(track).catch(() => {});
            } else {
              entry.pc.addTrack(track, stream);
            }
          }
          entry.makingOffer = true;
          entry.pc
            .setLocalDescription()
            .then(() => {
              sendOverChatDc(entry, { type: "rtc_desc", description: tuneDesc(entry.pc.localDescription) });
              netLog(`Автоповтор SDP (голос, было ${prevDir}) → ${entry.name}`);
            })
            .catch((e) => {
              netLog(`Ошибка автоповтора голоса (${entry.name}): ${String(e)}`);
            })
            .finally(() => {
              entry.makingOffer = false;
            });
        }
      }
    }, 3000);

    return () => {
      window.clearInterval(id);
      window.clearInterval(rtpMonitor);
      window.clearInterval(watchdog);
    };
  }, [inVoice, sendOverChatDc]);

  // Optional stream stats
  useEffect(() => {
    if (!inVoice || !settings.showStreamStats) return;
    const id = window.setInterval(async () => {
      const next: Record<string, StreamStats> = {};
      for (const [peerId, entry] of entriesRef.current.entries()) {
        try {
          const report = await entry.pc.getStats();
          report.forEach((stat: any) => {
            if (stat.type === "inbound-rtp" && stat.kind === "video") {
              const now = performance.now();
              const prev = prevBytesRef.current.get(peerId);
              let bitrate = 0;
              if (prev && now > prev.ts) {
                bitrate = Math.round(((stat.bytesReceived - prev.bytes) * 8) / (now - prev.ts));
              }
              prevBytesRef.current.set(peerId, { bytes: stat.bytesReceived || 0, ts: now });
              next[peerId] = {
                width: stat.frameWidth || 0,
                height: stat.frameHeight || 0,
                fps: Math.round(stat.framesPerSecond || 0),
                bitrateKbps: bitrate,
              };
            }
          });
        } catch {}
      }
      setStreamStats(next);
    }, 1000);
    return () => window.clearInterval(id);
  }, [inVoice, settings.showStreamStats]);

  // Public actions
  const broadcastChatMessage = useCallback(
    (message: ChatMessage) => {
      const wire = {
        ...message,
        attachments: message.attachments.map((a) => ({ ...a, localPath: null })),
      };
      let anyDirect = false;
      for (const entry of entriesRef.current.values()) {
        if (sendOverChatDc(entry, { type: "chat", message: wire })) {
          anyDirect = true;
        }
      }
      // SECURITY: Never broadcast message plaintext over ntfy.sh when requireApproval is ON
      // (a newcomer with the invite code could otherwise eavesdrop before being approved).
      if (!anyDirect && !settingsRef.current.requireApproval) {
        sendSignalSafe(null, "chat_fallback", { message: wire });
      }
    },
    [sendOverChatDc, sendSignalSafe]
  );

  const broadcastEditMessage = useCallback(
    (messageId: string, content: string, editedAt: number) => {
      for (const entry of entriesRef.current.values()) {
        sendOverChatDc(entry, { type: "edit_msg", messageId, content, editedAt });
      }
    },
    [sendOverChatDc]
  );

  const broadcastDeleteMessage = useCallback(
    (messageId: string) => {
      for (const entry of entriesRef.current.values()) {
        sendOverChatDc(entry, { type: "delete_msg", messageId });
      }
    },
    [sendOverChatDc]
  );

  const broadcastPinMessage = useCallback(
    (messageId: string, pinned: boolean) => {
      for (const entry of entriesRef.current.values()) {
        sendOverChatDc(entry, { type: "pin_msg", messageId, pinned });
      }
    },
    [sendOverChatDc]
  );

  const broadcastTyping = useCallback(() => {
    for (const entry of entriesRef.current.values()) {
      sendOverChatDc(entry, { type: "typing" });
    }
  }, [sendOverChatDc]);

  const broadcastReaction = useCallback(
    (reaction: ReactionInfo) => {
      let anyDirect = false;
      for (const entry of entriesRef.current.values()) {
        if (sendOverChatDc(entry, { type: "reaction", reaction })) {
          anyDirect = true;
        }
      }
      if (!anyDirect && !settingsRef.current.requireApproval) {
        sendSignalSafe(null, "reaction_fallback", { reaction });
      }
    },
    [sendOverChatDc, sendSignalSafe]
  );

  const broadcastVoiceState = useCallback(() => {
    const payload = { type: "state", ...myHelloPayload() };
    for (const entry of entriesRef.current.values()) {
      sendOverChatDc(entry, payload);
    }
  }, [myHelloPayload, sendOverChatDc]);

  const reconnectAll = useCallback(async () => {
    // Clear stale failed/stuck offer guards when user explicitly presses Refresh
    for (const [id, entry] of entriesRef.current.entries()) {
      if (entry.chatDc?.readyState !== "open") {
        destroyPeerEntry(id, false);
      }
    }
    announcedRoomRef.current = roomIdRef.current;
    await sendAnnounce(null, "announce");
  }, [destroyPeerEntry, sendAnnounce]);

  const resolvePending = useCallback(
    async (peerId: string, action: "approve" | "reject" | "block") => {
      const item = pendingRef.current.get(peerId);
      pendingRef.current.delete(peerId);
      setPendingRequests(Array.from(pendingRef.current.values()).map((v) => v.req));
      if (!item) return;

      if (action === "approve") {
        await invoke("upsert_known_peer", {
          peerId,
          name: item.req.name,
          color: item.req.color,
        }).catch(() => {});
        knownPeersRef.current.set(peerId, {
          ...(knownPeersRef.current.get(peerId) || ({} as PeerStatus)),
          peerId,
          name: item.req.name,
          color: item.req.color,
          connected: false,
          connectionKind: "reconnecting",
          rttMs: null,
          isCoordinator: false,
          inVoice: !!item.remoteMeta?.inVoice,
          muted: !!item.remoteMeta?.muted,
          deafened: !!item.remoteMeta?.deafened,
          screenSharing: !!item.remoteMeta?.screenSharing,
          appVersion: item.remoteMeta?.appVersion || "",
          hasUpdateVersion: item.remoteMeta?.updateOffer?.version || null,
          joinedAt: item.remoteMeta?.joinedAt || Date.now(),
          lastSeenAt: Date.now(),
          relayUrl: null,
          directAddrs: [],
        });
        syncPeersUI();
        // Notify the approved newcomer AND every other connected member so any member can approve once!
        await sendSignalSafe(peerId, "approval_granted", {
          name: profileRef.current?.name || "Участник",
          color: profileRef.current?.color || "#5865F2",
        });
        for (const entry of entriesRef.current.values()) {
          sendOverChatDc(entry, {
            type: "peer_approved",
            peerId,
            name: item.req.name,
            color: item.req.color,
          });
        }
        await sendAnnounce(peerId, "announce_ack");
        if (localPeerIdRef.current < peerId) {
          // Give friend a moment to process announce_ack and mark us trusted before rtc_offer arrives
          await new Promise((r) => setTimeout(r, 450));
          await initiateBundledOffer(peerId, item.req.name, item.req.color);
        }
      } else if (action === "block") {
        await invoke("block_peer", { peerId, name: item.req.name }).catch(() => {});
        await sendSignalSafe(peerId, "approval_rejected", {});
        for (const entry of entriesRef.current.values()) {
          sendOverChatDc(entry, { type: "peer_rejected", peerId, action: "block" });
        }
        destroyPeerEntry(peerId, false);
      } else {
        await sendSignalSafe(peerId, "approval_rejected", {});
        for (const entry of entriesRef.current.values()) {
          sendOverChatDc(entry, { type: "peer_rejected", peerId, action: "reject" });
        }
      }
    },
    [destroyPeerEntry, initiateBundledOffer, sendAnnounce, sendSignalSafe, syncPeersUI]
  );

  const disconnectPeer = useCallback(
    (peerId: string) => {
      destroyPeerEntry(peerId, false);
      knownPeersRef.current.delete(peerId);
      syncPeersUI();
    },
    [destroyPeerEntry, syncPeersUI]
  );

  const downloadViaP2P = useCallback(
    (
      peerId: string,
      kind: "attachment" | "update",
      id: string,
      fileName: string,
      fileSize: number,
      expectedSha: string,
      version = "",
      notes = ""
    ): Promise<string> => {
      const entry = entriesRef.current.get(peerId);
      if (!entry || !entry.filesDc || entry.filesDc.readyState !== "open") {
        return Promise.reject(new Error("Прямой P2P-канал с другом не открыт"));
      }
      const transferId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      return new Promise((resolve, reject) => {
        invoke<number>("get_partial_file_size", { kind, id, fileName })
          .catch(() => 0)
          .then((offset) => {
            if (!entry.filesDc || entry.filesDc.readyState !== "open") {
              reject(new Error("Прямой P2P-канал с другом закрылся"));
              return;
            }
            fileWaitersRef.current.set(transferId, {
              transferId,
              peerId,
              kind,
              id,
              fileName,
              fileSize,
              expectedSha,
              received: offset || 0,
              version,
              notes,
              resolve,
              reject,
            });
            entry.filesDc.send(
              JSON.stringify({ type: "file_req", transferId, kind, id, offset: offset || 0 })
            );
          });
      });
    },
    []
  );

  const downloadAttachment = useCallback(
    async (att: { id: string; sourcePeerId: string; fileName: string; fileSize: number; sha256: string }) => {
      // Try original sender first, then any open peer
      const candidates = [
        att.sourcePeerId,
        ...Array.from(entriesRef.current.keys()).filter((id) => id !== att.sourcePeerId),
      ];
      let lastErr = new Error("Никто из друзей с этим файлом сейчас не в сети");
      for (const pid of candidates) {
        const entry = entriesRef.current.get(pid);
        if (!entry || entry.filesDc?.readyState !== "open") continue;
        try {
          return await downloadViaP2P(
            pid,
            "attachment",
            att.id,
            att.fileName,
            att.fileSize,
            att.sha256
          );
        } catch (e) {
          lastErr = e instanceof Error ? e : new Error(String(e));
        }
      }
      throw lastErr;
    },
    [downloadViaP2P]
  );

  const getPeerUpdateOffers = useCallback(() => {
    const out: Array<{ peerId: string; peerName: string; offer: UpdateOffer }> = [];
    for (const [id, entry] of entriesRef.current.entries()) {
      if (entry.chatDc?.readyState === "open" && entry.updateOffer) {
        out.push({ peerId: id, peerName: entry.name, offer: entry.updateOffer });
      }
    }
    return out;
  }, []);

  const joinVoice = useCallback(async () => {
    if (waitingApprovalRef.current) {
      callbacksRef.current.onToast("Сначала дождитесь одобрения участников комнаты", "warn");
      return;
    }
    let rawStream: MediaStream | null = null;
    let pipeline: VoicePipeline | null = null;
    try {
      const s = settingsRef.current;
      const requestedMode = resolveNoiseMode(s.noiseSuppressionMode, s.noiseSuppression);
      const micRes = await openMicStream(
        requestedMode,
        {
          micDeviceId: s.micDeviceId,
          micDeviceLabel: s.micDeviceLabel,
          echoCancellation: s.echoCancellation,
          autoGainControl: s.autoGainControl,
        },
        netLog
      );
      rawStream = micRes.stream;
      localMicLabelRef.current = micRes.actualLabel;

      pipeline = await createVoicePipeline(rawStream, {
        noiseSuppressionMode: requestedMode,
        micGain: s.micGain ?? 1.0,
        vadThreshold: s.vadThreshold,
        gateEnabled: s.inputMode !== "ptt",
        onLog: netLog,
      });

      // Clean up any previous pipeline just in case
      voicePipelineRef.current?.destroy();
      voicePipelineRef.current = pipeline;
      localRawAudioRef.current = rawStream;
      setActiveNoiseMode(pipeline.activeMode);
      activeMicSigRef.current = `${s.micDeviceId}|${requestedMode}|${s.echoCancellation}|${s.autoGainControl}`;

      const rawT = rawStream.getAudioTracks()[0];
      if (rawT) {
        rawT.onended = () => {
          if (inVoiceRef.current) {
            callbacksRef.current.onToast(
              "Микрофон отключился — выберите другой в настройках",
              "warn"
            );
          }
        };
      }

      const stream = pipeline.outputStream;
      localAudioRef.current = stream;

      setInVoice(true);
      inVoiceRef.current = true;
      applyLocalAudioEnabled();

      // Add mic track to all already-open peer connections (renegotiates over DataChannel!)
      netLog(
        `Вход в голос (микрофон: ${micRes.actualLabel}${micRes.fellBack ? " [FALLBACK!]" : ""}, шумодав: ${pipeline.activeMode}, усиление: ${Math.round((s.micGain ?? 1.0) * 100)}%)`
      );
      if (micRes.fellBack) {
        callbacksRef.current.onToast(
          `Выбранный микрофон не открылся — используется «${micRes.actualLabel}»`,
          "warn"
        );
      }
      for (const entry of entriesRef.current.values()) {
        for (const track of stream.getAudioTracks()) {
          const reusable = entry.pc
            .getTransceivers()
            .find(
              (t) =>
                t.currentDirection !== "stopped" &&
                t.receiver.track?.kind === "audio" &&
                !t.sender.track
            );
          if (reusable) {
            // Set makingOffer BEFORE mutating direction so onnegotiationneeded does not fire a duplicate offer!
            const canNegotiate =
              entry.chatDc?.readyState === "open" && entry.pc.signalingState === "stable";
            if (canNegotiate) entry.makingOffer = true;
            try {
              reusable.direction = "sendrecv";
              await reusable.sender.replaceTrack(track).catch(() => {
                entry.pc.addTrack(track, stream);
              });
              if (canNegotiate) {
                await entry.pc.setLocalDescription();
                sendOverChatDc(entry, { type: "rtc_desc", description: tuneDesc(entry.pc.localDescription) });
                netLog(`Отправлен SDP offer (голос, reuse) → ${entry.name}`);
              }
            } catch (err) {
              netLog(`Ошибка ренегоциации (reuse) с ${entry.name}: ${String(err)}`);
            } finally {
              if (canNegotiate) entry.makingOffer = false;
            }
          } else {
            entry.pc.addTrack(track, stream);
          }
        }
      }
      broadcastVoiceState();
      if (settingsRef.current.soundEffects) sounds.voiceJoin();
      callbacksRef.current.onToast(
        pipeline.activeMode === "rnnoise"
          ? "Вы в голосе (ИИ-шумодав RNNoise активен)"
          : "Вы вошли в голосовой канал",
        "success"
      );

      // One-shot diagnostic check 3.5s after joining voice so network.log proves RTP direction
      window.setTimeout(async () => {
        if (!inVoiceRef.current) return;
        for (const entry of entriesRef.current.values()) {
          if (!isEntryHealthy(entry)) continue;
          try {
            const stats = await entry.pc.getStats();
            let sent = 0;
            let recv = 0;
            let inLvl = 0;
            stats.forEach((r: any) => {
              if (r.type === "outbound-rtp" && r.kind === "audio") sent += r.bytesSent || 0;
              if (r.type === "inbound-rtp" && r.kind === "audio") {
                recv += r.bytesReceived || 0;
                if (typeof r.audioLevel === "number") inLvl = Math.max(inLvl, r.audioLevel);
              }
            });
            netLog(
              `Диагностика голоса (${entry.name}): dir=${summarizeAudioDir(entry.pc)} send=${sent}Б recv=${recv}Б inLvl=${inLvl.toFixed(3)} micLvl=${localMicLevelRef.current.toFixed(4)}`
            );
          } catch {}
        }
      }, 3500);
    } catch (e) {
      pipeline?.destroy();
      rawStream?.getTracks().forEach((t) => t.stop());
      callbacksRef.current.onToast(`Нет доступа к микрофону: ${String(e)}`, "error");
    }
  }, [applyLocalAudioEnabled, broadcastVoiceState, sendOverChatDc]);

  const stopScreenShare = useCallback(() => {
    const stream = localScreenRef.current;
    if (stream) {
      for (const track of stream.getTracks()) {
        for (const entry of entriesRef.current.values()) {
          const sender = entry.pc.getSenders().find((s) => s.track === track);
          if (sender) {
            try {
              entry.pc.removeTrack(sender);
            } catch {}
          }
        }
        track.stop();
      }
    }
    localScreenRef.current = null;
    setLocalScreenStream(null);
    setScreenSharing(false);
    screenSharingRef.current = false;
    // Explicit signal immediately closes black video on every friend's screen
    for (const entry of entriesRef.current.values()) {
      sendOverChatDc(entry, { type: "screen_stop" });
    }
    broadcastVoiceState();
  }, [broadcastVoiceState, sendOverChatDc]);

  const leaveVoice = useCallback(() => {
    if (screenSharingRef.current) stopScreenShare();
    if (localAudioRef.current) {
      for (const track of localAudioRef.current.getTracks()) {
        for (const entry of entriesRef.current.values()) {
          const sender = entry.pc.getSenders().find((s) => s.track === track);
          if (sender) {
            try {
              entry.pc.removeTrack(sender);
            } catch {}
          }
        }
        track.stop();
      }
      localAudioRef.current = null;
    }
    if (localRawAudioRef.current) {
      for (const track of localRawAudioRef.current.getTracks()) {
        track.stop();
      }
      localRawAudioRef.current = null;
    }
    if (voicePipelineRef.current) {
      voicePipelineRef.current.destroy();
      voicePipelineRef.current = null;
    }
    localMicLevelRef.current = 0;
    localMicLabelRef.current = "";
    localGateOpenRef.current = false;
    localSendingRtpRef.current = false;
    setInVoice(false);
    inVoiceRef.current = false;
    setLocalSpeaking(false);
    setLocalGateOpen(false);
    setLocalSendingRtp(false);
    setSpeakingPeers({});
    // Immediately silence & pause every remote peer's audio playback on leave, and tear down bridges
    for (const entry of entriesRef.current.values()) {
      for (const b of entry.bridgedSenders.values()) {
        try {
          entry.pc.removeTrack(b.sender);
        } catch {}
        sendOverChatDc(entry, { type: "bridge_stop", streamId: b.streamId, trackId: b.track.id });
      }
      entry.bridgedSenders.clear();
      for (const rel of entry.relayedAudioEls.values()) {
        rel.audioEl.muted = true;
        rel.audioEl.pause();
      }
      if (entry.audioEl) {
        entry.audioEl.muted = true;
        entry.audioEl.pause();
      }
      if (entry.gainNode) {
        entry.gainNode.gain.value = 0;
      }
    }
    broadcastVoiceState();
    if (settingsRef.current.soundEffects) sounds.voiceLeave();
    netLog("Выход из голоса");
  }, [broadcastVoiceState, sendOverChatDc, stopScreenShare]);

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    setMuted(next);
    mutedRef.current = next;
    applyLocalAudioEnabled();
    broadcastVoiceState();
    if (settingsRef.current.soundEffects) sounds.muteToggle(next);
  }, [applyLocalAudioEnabled, broadcastVoiceState]);

  const toggleDeafen = useCallback(() => {
    const next = !deafenedRef.current;
    setDeafened(next);
    deafenedRef.current = next;
    applyLocalAudioEnabled();
    broadcastVoiceState();
    if (settingsRef.current.soundEffects) sounds.muteToggle(next);
  }, [applyLocalAudioEnabled, broadcastVoiceState]);

  // Listen to Windows global hotkeys (works over full-screen games & minimized to tray)
  useEffect(() => {
    const u1 = listen<{ action: string; pressed?: boolean }>("global-hotkey", (ev) => {
      if (!inVoiceRef.current) return;
      const { action, pressed } = ev.payload || {};
      if (action === "mute") {
        toggleMute();
      } else if (action === "deafen") {
        toggleDeafen();
      } else if (action === "ptt" && settingsRef.current.inputMode === "ptt") {
        pttPressedRef.current = !!pressed;
        applyLocalAudioEnabled();
      }
    });
    const u2 = listen<{ action: string }>("tray-action", (ev) => {
      const action = ev.payload?.action;
      if (action === "toggle_mute") {
        toggleMute();
      } else if (action === "leave_voice" && inVoiceRef.current) {
        leaveVoice();
      }
    });
    return () => {
      u1.then((fn) => fn()).catch(() => {});
      u2.then((fn) => fn()).catch(() => {});
    };
  }, [applyLocalAudioEnabled, leaveVoice, toggleDeafen, toggleMute]);

  // Push active speakers to the always-on-top game overlay window
  useEffect(() => {
    if (!settings.showOverlay) return;
    const list: Array<{ peerId: string; name: string; color: string; speaking: boolean; muted: boolean }> = [];
    if (inVoice && profile) {
      list.push({
        peerId: localPeerId,
        name: profile.name,
        color: profile.color,
        speaking: localSpeaking,
        muted,
      });
    }
    for (const p of peers) {
      if (p.connected && p.inVoice) {
        list.push({
          peerId: p.peerId,
          name: p.name,
          color: p.color,
          speaking: !!speakingPeers[p.peerId],
          muted: p.muted,
        });
      }
    }
    invoke("update_overlay_state", { items: list }).catch(() => {});
  }, [settings.showOverlay, inVoice, profile, localPeerId, localSpeaking, muted, peers, speakingPeers]);

  const toggleScreenShare = useCallback(async () => {
    if (screenSharingRef.current) {
      stopScreenShare();
      callbacksRef.current.onToast("Показ экрана остановлен", "info");
      return;
    }
    if (!inVoiceRef.current) {
      await joinVoice();
      if (!inVoiceRef.current) return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: resolutionConstraints(
          settingsRef.current.screenResolution,
          settingsRef.current.screenFps
        ),
        audio: settingsRef.current.screenShareAudio,
      });
      localScreenRef.current = stream;
      setLocalScreenStream(stream);
      setScreenSharing(true);
      screenSharingRef.current = true;

      for (const track of stream.getTracks()) {
        if (track.kind === "video") {
          track.onended = () => stopScreenShare();
        }
        for (const entry of entriesRef.current.values()) {
          const sender = entry.pc.addTrack(track, stream);
          if (track.kind === "video") {
            const params = sender.getParameters();
            if (!params.encodings || params.encodings.length === 0) {
              params.encodings = [{}];
            }
            params.encodings[0].maxBitrate =
              settingsRef.current.screenResolution === "720p" ? 3_000_000 : 6_000_000;
            sender.setParameters(params).catch(() => {});
          }
        }
      }
      broadcastVoiceState();
      if (settingsRef.current.soundEffects) sounds.voiceJoin();
      callbacksRef.current.onToast("Показ экрана запущен", "success");
    } catch {
      callbacksRef.current.onToast("Не удалось запустить показ экрана", "warn");
    }
  }, [broadcastVoiceState, joinVoice, stopScreenShare]);

  const restartPeerIce = useCallback((peerId: string) => {
    const entry = entriesRef.current.get(peerId);
    if (entry && typeof entry.pc.restartIce === "function") {
      entry.pc.restartIce();
      callbacksRef.current.onToast("Переподключаем голос...", "info");
    } else {
      sendAnnounce(null, "announce");
    }
  }, [sendAnnounce]);

  const resetForRoom = useCallback(() => {
    for (const id of Array.from(entriesRef.current.keys())) {
      destroyPeerEntry(id, false);
    }
    knownPeersRef.current.clear();
    pendingRef.current.clear();
    setPendingRequests([]);
    waitingApprovalRef.current = false;
    setWaitingApproval(false);
    setPeers([]);
    announcedRoomRef.current = null;
  }, [destroyPeerEntry]);

  const getTrafficSnapshot = useCallback(async (): Promise<RoomTrafficSnapshot> => {
    const candidates: Array<{ joinedAt: number; id: string; name: string }> = [
      {
        joinedAt: localJoinedAtRef.current,
        id: localPeerIdRef.current,
        name: profileRef.current?.name || "Вы",
      },
    ];
    for (const [id, entry] of entriesRef.current.entries()) {
      if (entry.chatDc?.readyState === "open") {
        candidates.push({ joinedAt: entry.joinedAt || Date.now(), id, name: entry.name });
      }
    }
    candidates.sort((a, b) => a.joinedAt - b.joinedAt || a.id.localeCompare(b.id));
    const coord = candidates[0];

    const peerIds = new Set<string>([
      ...knownPeersRef.current.keys(),
      ...entriesRef.current.keys(),
    ]);
    peerIds.delete(localPeerIdRef.current);

    const outPeers: PeerTrafficSnapshot[] = [];
    for (const pid of peerIds) {
      const entry = entriesRef.current.get(pid);
      const known = knownPeersRef.current.get(pid);
      if (!entry) {
        outPeers.push({
          peerId: pid,
          name: known?.name || "Друг",
          color: known?.color || "#5865F2",
          connected: false,
          isCoordinator: coord?.id === pid,
          connectionKind: known?.connectionKind || "offline",
          rttMs: null,
          iceState: "closed",
          pcState: "closed",
          sigState: "closed",
          chatDcState: "closed",
          filesDcState: "closed",
          localPairType: "",
          remotePairType: "",
          localAddr: "",
          remoteAddr: "",
          offerCandidates: "",
          audioBytesSent: 0,
          audioBytesRecv: 0,
          audioPacketsRecv: 0,
          audioPacketsLost: 0,
          audioLevel: 0,
          audioDir: "none",
          appVersion: known?.appVersion || "",
          videoBytesSent: 0,
          videoBytesRecv: 0,
          dcBytesSent: 0,
          dcBytesRecv: 0,
          inVoice: false,
          muted: false,
          lastError: known?.lastError || null,
        });
        continue;
      }

      let localPairType = "";
      let remotePairType = "";
      let localAddr = "";
      let remoteAddr = "";
      let audioBytesSent = 0;
      let audioBytesRecv = 0;
      let audioPacketsRecv = 0;
      let audioPacketsLost = 0;
      let audioLevel = 0;
      let videoBytesSent = 0;
      let videoBytesRecv = 0;
      let dcBytesSent = 0;
      let dcBytesRecv = 0;

      try {
        const stats = await entry.pc.getStats();
        let activePair: any = null;
        stats.forEach((r: any) => {
          if (r.type === "candidate-pair" && r.nominated && (r.state === "succeeded" || !activePair)) {
            activePair = r;
          } else if (r.type === "outbound-rtp" && r.kind === "audio") {
            audioBytesSent += r.bytesSent || 0;
          } else if (r.type === "inbound-rtp" && r.kind === "audio") {
            audioBytesRecv += r.bytesReceived || 0;
            audioPacketsRecv += r.packetsReceived || 0;
            audioPacketsLost += r.packetsLost || 0;
            if (typeof r.audioLevel === "number") audioLevel = Math.max(audioLevel, r.audioLevel);
          } else if (r.type === "outbound-rtp" && r.kind === "video") {
            videoBytesSent += r.bytesSent || 0;
          } else if (r.type === "inbound-rtp" && r.kind === "video") {
            videoBytesRecv += r.bytesReceived || 0;
          } else if (r.type === "data-channel") {
            dcBytesSent += r.bytesSent || 0;
            dcBytesRecv += r.bytesReceived || 0;
          }
        });
        if (activePair) {
          const lc: any = stats.get(activePair.localCandidateId);
          const rc: any = stats.get(activePair.remoteCandidateId);
          if (lc) {
            localPairType = lc.candidateType || "";
            localAddr = `${lc.address || lc.ip || ""}:${lc.port || ""}`;
          }
          if (rc) {
            remotePairType = rc.candidateType || "";
            remoteAddr = `${rc.address || rc.ip || ""}:${rc.port || ""}`;
          }
        }
      } catch {}

      outPeers.push({
        peerId: pid,
        name: entry.name,
        color: entry.color,
        connected: isEntryHealthy(entry),
        isCoordinator: coord?.id === pid,
        connectionKind: entry.connectionKind,
        rttMs: entry.rttMs,
        iceState: entry.pc.iceConnectionState,
        pcState: entry.pc.connectionState || "new",
        sigState: entry.pc.signalingState,
        chatDcState: entry.chatDc?.readyState || "closed",
        filesDcState: entry.filesDc?.readyState || "closed",
        localPairType,
        remotePairType,
        localAddr,
        remoteAddr,
        offerCandidates: entry.offerCandidatesSummary || "",
        audioBytesSent,
        audioBytesRecv,
        audioPacketsRecv,
        audioPacketsLost,
        audioLevel,
        audioDir: summarizeAudioDir(entry.pc),
        appVersion: entry.appVersion || "",
        videoBytesSent,
        videoBytesRecv,
        dcBytesSent,
        dcBytesRecv,
        inVoice: entry.inVoice,
        muted: entry.muted,
        lastError: entry.lastError,
      });
    }

    return {
      signalingOnline,
      coordinatorPeerId: coord?.id || localPeerIdRef.current,
      coordinatorName: coord?.name || profileRef.current?.name || "Вы",
      localPeerId: localPeerIdRef.current,
      localName: profileRef.current?.name || "Вы",
      localInVoice: inVoiceRef.current,
      localMicLevel: localMicLevelRef.current,
      localMicGain: settingsRef.current.micGain ?? 1.0,
      localMicLabel: localMicLabelRef.current,
      peers: outPeers,
    };
  }, [signalingOnline]);

  return {
    peers,
    pendingRequests,
    waitingApproval,
    signalingOnline,
    inVoice,
    muted,
    deafened,
    screenSharing,
    localSpeaking,
    localGateOpen,
    localSendingRtp,
    localScreenStream,
    remoteScreens,
    speakingPeers,
    iceStates,
    streamStats,
    voiceQuality,
    activeNoiseMode,
    joinVoice,
    leaveVoice,
    toggleMute,
    toggleDeafen,
    toggleScreenShare,
    stopScreenShare,
    restartPeerIce,
    broadcastChatMessage,
    broadcastEditMessage,
    broadcastDeleteMessage,
    broadcastPinMessage,
    broadcastTyping,
    broadcastReaction,
    reconnectAll,
    resolvePending,
    disconnectPeer,
    downloadViaP2P,
    downloadAttachment,
    getPeerUpdateOffers,
    getTrafficSnapshot,
    resetForRoom,
  };
}
