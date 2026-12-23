import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AppSettings, PeerStatus } from "../types";

export interface StreamStats {
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
}

export interface PeerMediaState {
  peerId: string;
  audioStream: MediaStream | null;
  screenStream: MediaStream | null;
  iceState: RTCIceConnectionState;
  candidateKind: string; // "host" | "srflx" | "relay" | ""
  speaking: boolean;
}

interface UseWebRTCOptions {
  localPeerId: string;
  peers: PeerStatus[];
  settings: AppSettings;
  onToast: (text: string, kind?: "info" | "success" | "warn" | "error") => void;
}

interface RtcPeerEntry {
  pc: RTCPeerConnection;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  audioCtx?: AudioContext;
  gainNode?: GainNode;
  audioEl?: HTMLAudioElement;
  analyser?: AnalyserNode;
  remoteAudioStream: MediaStream;
  remoteScreenStream: MediaStream;
  iceRestartTimer?: number;
}

function buildIceConfig(settings: AppSettings): RTCConfiguration {
  const servers: RTCIceServer[] = [];
  if (settings.networkMode !== "lan_only") {
    for (const raw of settings.stunServers) {
      const s = raw.trim();
      if (s) servers.push({ urls: s });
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
    iceCandidatePoolSize: 6,
    iceTransportPolicy: settings.networkMode === "relay_preferred" ? "relay" : "all",
  };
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

export function useWebRTC({ localPeerId, peers, settings, onToast }: UseWebRTCOptions) {
  const [inVoice, setInVoice] = useState(false);
  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [screenSharing, setScreenSharing] = useState(false);
  const [localSpeaking, setLocalSpeaking] = useState(false);
  const [localScreenStream, setLocalScreenStream] = useState<MediaStream | null>(null);
  const [remoteScreens, setRemoteScreens] = useState<Record<string, MediaStream>>({});
  const [speakingPeers, setSpeakingPeers] = useState<Record<string, boolean>>({});
  const [iceStates, setIceStates] = useState<Record<string, { state: string; kind: string }>>({});
  const [streamStats, setStreamStats] = useState<Record<string, StreamStats>>({});

  const localAudioRef = useRef<MediaStream | null>(null);
  const localScreenRef = useRef<MediaStream | null>(null);
  const localAnalyserRef = useRef<{ ctx: AudioContext; analyser: AnalyserNode } | null>(null);
  const rtcPeersRef = useRef<Map<string, RtcPeerEntry>>(new Map());
  const pttPressedRef = useRef(false);
  const settingsRef = useRef(settings);
  const inVoiceRef = useRef(inVoice);
  const mutedRef = useRef(muted);
  const deafenedRef = useRef(deafened);
  const screenSharingRef = useRef(screenSharing);
  const prevBytesRef = useRef<Map<string, { bytes: number; ts: number }>>(new Map());

  settingsRef.current = settings;
  inVoiceRef.current = inVoice;
  mutedRef.current = muted;
  deafenedRef.current = deafened;
  screenSharingRef.current = screenSharing;

  const pushVoiceState = useCallback(
    (iv: boolean, m: boolean, d: boolean, s: boolean) => {
      invoke("set_voice_state", {
        inVoice: iv,
        muted: m,
        deafened: d,
        screenSharing: s,
      }).catch(() => {});
    },
    []
  );

  const applyLocalAudioEnabled = useCallback(() => {
    const stream = localAudioRef.current;
    if (!stream) return;
    const s = settingsRef.current;
    const effectivelyMuted =
      mutedRef.current || deafenedRef.current || (s.inputMode === "ptt" && !pttPressedRef.current);
    for (const track of stream.getAudioTracks()) {
      track.enabled = !effectivelyMuted;
    }
  }, []);

  const destroyPeerEntry = useCallback((peerId: string) => {
    const entry = rtcPeersRef.current.get(peerId);
    if (!entry) return;
    if (entry.iceRestartTimer) window.clearTimeout(entry.iceRestartTimer);
    try {
      entry.pc.close();
    } catch {}
    if (entry.audioEl) {
      entry.audioEl.pause();
      entry.audioEl.srcObject = null;
    }
    if (entry.audioCtx) {
      entry.audioCtx.close().catch(() => {});
    }
    rtcPeersRef.current.delete(peerId);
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
  }, []);

  const attachRemoteAudio = useCallback((peerId: string, entry: RtcPeerEntry, stream: MediaStream) => {
    try {
      if (!entry.audioCtx) {
        const ctx = new AudioContext();
        const src = ctx.createMediaStreamSource(stream);
        const gain = ctx.createGain();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;

        const dest = ctx.createMediaStreamDestination();
        src.connect(gain);
        gain.connect(analyser);
        gain.connect(dest);

        const vol = settingsRef.current.peerVolumes[peerId] ?? 1.0;
        gain.gain.value = deafenedRef.current ? 0 : vol;

        const audioEl = new Audio();
        audioEl.autoplay = true;
        audioEl.srcObject = dest.stream;
        const sinkId = settingsRef.current.speakerDeviceId;
        if (sinkId && "setSinkId" in audioEl) {
          (audioEl as unknown as { setSinkId: (id: string) => Promise<void> })
            .setSinkId(sinkId)
            .catch(() => {});
        }
        audioEl.play().catch(() => {});

        entry.audioCtx = ctx;
        entry.gainNode = gain;
        entry.analyser = analyser;
        entry.audioEl = audioEl;
      }
    } catch {
      const audioEl = new Audio();
      audioEl.autoplay = true;
      audioEl.srcObject = stream;
      audioEl.muted = deafenedRef.current;
      audioEl.volume = Math.min(1, settingsRef.current.peerVolumes[peerId] ?? 1.0);
      audioEl.play().catch(() => {});
      entry.audioEl = audioEl;
    }
  }, []);

  const ensurePeerConnection = useCallback(
    (peerId: string): RtcPeerEntry => {
      const existing = rtcPeersRef.current.get(peerId);
      if (existing) return existing;

      const pc = new RTCPeerConnection(buildIceConfig(settingsRef.current));
      const entry: RtcPeerEntry = {
        pc,
        makingOffer: false,
        ignoreOffer: false,
        isSettingRemoteAnswerPending: false,
        remoteAudioStream: new MediaStream(),
        remoteScreenStream: new MediaStream(),
      };
      rtcPeersRef.current.set(peerId, entry);

      // Attach local audio track if already in voice
      if (localAudioRef.current) {
        for (const track of localAudioRef.current.getAudioTracks()) {
          pc.addTrack(track, localAudioRef.current);
        }
      }
      // Attach local screen tracks if sharing
      if (localScreenRef.current) {
        for (const track of localScreenRef.current.getTracks()) {
          const sender = pc.addTrack(track, localScreenRef.current);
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

      pc.onicecandidate = (ev) => {
        if (ev.candidate) {
          invoke("send_rtc_signal", {
            toPeerId: peerId,
            payload: { type: "candidate", candidate: ev.candidate },
          }).catch(() => {});
        }
      };

      pc.onnegotiationneeded = async () => {
        try {
          entry.makingOffer = true;
          await pc.setLocalDescription();
          await invoke("send_rtc_signal", {
            toPeerId: peerId,
            payload: { type: "description", description: pc.localDescription },
          });
        } catch {
          // ignore transient negotiation errors
        } finally {
          entry.makingOffer = false;
        }
      };

      pc.ontrack = (ev) => {
        const track = ev.track;
        if (track.kind === "audio") {
          // Distinguish screen share audio vs mic audio by stream id or existing video tracks
          const incomingStream = ev.streams[0];
          const isScreenAudio = incomingStream && incomingStream.getVideoTracks().length > 0;
          if (isScreenAudio) {
            entry.remoteScreenStream.addTrack(track);
            setRemoteScreens((prev) => ({ ...prev, [peerId]: new MediaStream(entry.remoteScreenStream.getTracks()) }));
          } else {
            entry.remoteAudioStream.addTrack(track);
            attachRemoteAudio(peerId, entry, entry.remoteAudioStream);
          }
        } else if (track.kind === "video") {
          entry.remoteScreenStream = ev.streams[0] || new MediaStream([track]);
          const cloned = new MediaStream(entry.remoteScreenStream.getTracks());
          setRemoteScreens((prev) => ({ ...prev, [peerId]: cloned }));

          track.onended = () => {
            entry.remoteScreenStream.removeTrack(track);
            setRemoteScreens((prev) => {
              const next = { ...prev };
              if (entry.remoteScreenStream.getVideoTracks().length === 0) {
                delete next[peerId];
              } else {
                next[peerId] = new MediaStream(entry.remoteScreenStream.getTracks());
              }
              return next;
            });
          };
        }
      };

      pc.oniceconnectionstatechange = () => {
        const st = pc.iceConnectionState;
        setIceStates((prev) => ({
          ...prev,
          [peerId]: { state: st, kind: prev[peerId]?.kind || "" },
        }));

        if (st === "connected" || st === "completed") {
          if (entry.iceRestartTimer) {
            window.clearTimeout(entry.iceRestartTimer);
            entry.iceRestartTimer = undefined;
          }
          // Inspect active candidate pair kind
          pc.getStats()
            .then((stats) => {
              let kind = "";
              let activePair: Record<string, unknown> | null = null;
              stats.forEach((report) => {
                if (report.type === "candidate-pair" && report.state === "succeeded" && report.nominated) {
                  activePair = report as Record<string, unknown>;
                }
              });
              if (activePair && typeof activePair["remoteCandidateId"] === "string") {
                const rc = stats.get(activePair["remoteCandidateId"] as string) as
                  | { candidateType?: string }
                  | undefined;
                if (rc?.candidateType) kind = rc.candidateType;
              }
              setIceStates((prev) => ({ ...prev, [peerId]: { state: st, kind } }));
            })
            .catch(() => {});
        } else if (st === "disconnected" || st === "failed") {
          // Automatic ICE restart for maximum reliability on unstable internet
          if (!entry.iceRestartTimer) {
            entry.iceRestartTimer = window.setTimeout(() => {
              entry.iceRestartTimer = undefined;
              if (pc.connectionState !== "closed" && typeof pc.restartIce === "function") {
                pc.restartIce();
              }
            }, 2500);
          }
        }
      };

      return entry;
    },
    [attachRemoteAudio]
  );

  // Sync peer connections whenever voice participants change
  useEffect(() => {
    if (!inVoice) {
      for (const id of Array.from(rtcPeersRef.current.keys())) {
        destroyPeerEntry(id);
      }
      return;
    }

    const activeVoiceIds = new Set(
      peers.filter((p) => p.connected && p.inVoice).map((p) => p.peerId)
    );

    // Tear down disconnected peers
    for (const id of Array.from(rtcPeersRef.current.keys())) {
      if (!activeVoiceIds.has(id)) {
        destroyPeerEntry(id);
      }
    }

    // Create connections to active voice peers (lower peerId initiates smoothly via polite peer)
    for (const id of activeVoiceIds) {
      if (!rtcPeersRef.current.has(id)) {
        ensurePeerConnection(id);
      }
    }
  }, [inVoice, peers, destroyPeerEntry, ensurePeerConnection]);

  // Listen to WebRTC signaling messages over iroh
  useEffect(() => {
    const unlisten = listen<{ fromPeerId: string; payload: any }>("rtc-signal", async (ev) => {
      const { fromPeerId, payload } = ev.payload;
      if (!inVoiceRef.current) return;

      const entry = ensurePeerConnection(fromPeerId);
      const pc = entry.pc;
      const polite = localPeerId > fromPeerId;

      try {
        if (payload.type === "description" && payload.description) {
          const desc: RTCSessionDescriptionInit = payload.description;
          const readyForOffer =
            !entry.makingOffer &&
            (pc.signalingState === "stable" || entry.isSettingRemoteAnswerPending);
          const offerCollision = desc.type === "offer" && !readyForOffer;
          entry.ignoreOffer = !polite && offerCollision;
          if (entry.ignoreOffer) return;

          entry.isSettingRemoteAnswerPending = desc.type === "answer";
          await pc.setRemoteDescription(desc);
          entry.isSettingRemoteAnswerPending = false;

          if (desc.type === "offer") {
            await pc.setLocalDescription();
            await invoke("send_rtc_signal", {
              toPeerId: fromPeerId,
              payload: { type: "description", description: pc.localDescription },
            });
          }
        } else if (payload.type === "candidate" && payload.candidate) {
          try {
            await pc.addIceCandidate(payload.candidate);
          } catch (e) {
            if (!entry.ignoreOffer) console.warn("ICE candidate error", e);
          }
        }
      } catch (e) {
        console.warn("RTC signal handling failed", e);
      }
    });

    return () => {
      unlisten.then((fn) => fn());
    };
  }, [localPeerId, ensurePeerConnection]);

  // Apply per-peer volume and deafen live
  useEffect(() => {
    for (const [peerId, entry] of rtcPeersRef.current.entries()) {
      const vol = settings.peerVolumes[peerId] ?? 1.0;
      if (entry.gainNode) {
        entry.gainNode.gain.value = deafened ? 0 : vol;
      } else if (entry.audioEl) {
        entry.audioEl.muted = deafened;
        entry.audioEl.volume = Math.min(1, vol);
      }
      if (entry.audioEl && settings.speakerDeviceId && "setSinkId" in entry.audioEl) {
        (entry.audioEl as unknown as { setSinkId: (id: string) => Promise<void> })
          .setSinkId(settings.speakerDeviceId)
          .catch(() => {});
      }
    }
  }, [settings.peerVolumes, settings.speakerDeviceId, deafened]);

  // Update microphone constraints/PTT live
  useEffect(() => {
    applyLocalAudioEnabled();
  }, [muted, deafened, settings.inputMode, applyLocalAudioEnabled]);

  // Push-to-Talk key listener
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
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
    };
  }, [inVoice, settings.inputMode, settings.pttKey, applyLocalAudioEnabled]);

  // Speaking detector loop (local + remote peers)
  useEffect(() => {
    if (!inVoice) {
      setLocalSpeaking(false);
      return;
    }
    const id = window.setInterval(() => {
      // Local mic level
      if (localAnalyserRef.current && !mutedRef.current && !deafenedRef.current) {
        const { analyser } = localAnalyserRef.current;
        const buf = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / buf.length);
        const speaking =
          settingsRef.current.inputMode === "ptt"
            ? pttPressedRef.current && rms > 0.015
            : rms > settingsRef.current.vadThreshold;
        setLocalSpeaking(speaking);
      } else {
        setLocalSpeaking(false);
      }

      // Remote speaking levels
      const next: Record<string, boolean> = {};
      for (const [peerId, entry] of rtcPeersRef.current.entries()) {
        if (!entry.analyser) continue;
        const buf = new Uint8Array(entry.analyser.frequencyBinCount);
        entry.analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / buf.length);
        next[peerId] = rms > 0.035;
      }
      setSpeakingPeers(next);
    }, 120);
    return () => window.clearInterval(id);
  }, [inVoice]);

  // Optional stream stats polling
  useEffect(() => {
    if (!inVoice || !settings.showStreamStats) return;
    const id = window.setInterval(async () => {
      const next: Record<string, StreamStats> = {};
      for (const [peerId, entry] of rtcPeersRef.current.entries()) {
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

  const joinVoice = useCallback(async () => {
    try {
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: settingsRef.current.echoCancellation,
        noiseSuppression: settingsRef.current.noiseSuppression,
        autoGainControl: settingsRef.current.autoGainControl,
      };
      if (settingsRef.current.micDeviceId) {
        audioConstraints.deviceId = { ideal: settingsRef.current.micDeviceId };
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
      localAudioRef.current = stream;

      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      localAnalyserRef.current = { ctx, analyser };

      setInVoice(true);
      inVoiceRef.current = true;
      applyLocalAudioEnabled();
      pushVoiceState(true, mutedRef.current, deafenedRef.current, screenSharingRef.current);
      onToast("Вы вошли в голосовой канал", "success");
    } catch (e) {
      onToast(`Нет доступа к микрофону: ${String(e)}`, "error");
    }
  }, [applyLocalAudioEnabled, pushVoiceState, onToast]);

  const stopScreenShare = useCallback(() => {
    const stream = localScreenRef.current;
    if (stream) {
      for (const track of stream.getTracks()) {
        for (const entry of rtcPeersRef.current.values()) {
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
    pushVoiceState(inVoiceRef.current, mutedRef.current, deafenedRef.current, false);
  }, [pushVoiceState]);

  const leaveVoice = useCallback(() => {
    if (screenSharingRef.current) stopScreenShare();
    if (localAudioRef.current) {
      for (const track of localAudioRef.current.getTracks()) track.stop();
      localAudioRef.current = null;
    }
    if (localAnalyserRef.current) {
      localAnalyserRef.current.ctx.close().catch(() => {});
      localAnalyserRef.current = null;
    }
    for (const id of Array.from(rtcPeersRef.current.keys())) {
      destroyPeerEntry(id);
    }
    setInVoice(false);
    inVoiceRef.current = false;
    setLocalSpeaking(false);
    pushVoiceState(false, mutedRef.current, deafenedRef.current, false);
  }, [destroyPeerEntry, pushVoiceState, stopScreenShare]);

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    setMuted(next);
    mutedRef.current = next;
    applyLocalAudioEnabled();
    pushVoiceState(inVoiceRef.current, next, deafenedRef.current, screenSharingRef.current);
  }, [applyLocalAudioEnabled, pushVoiceState]);

  const toggleDeafen = useCallback(() => {
    const next = !deafenedRef.current;
    setDeafened(next);
    deafenedRef.current = next;
    applyLocalAudioEnabled();
    pushVoiceState(inVoiceRef.current, mutedRef.current, next, screenSharingRef.current);
  }, [applyLocalAudioEnabled, pushVoiceState]);

  const toggleScreenShare = useCallback(async () => {
    if (screenSharingRef.current) {
      stopScreenShare();
      onToast("Показ экрана остановлен", "info");
      return;
    }
    if (!inVoiceRef.current) {
      await joinVoice();
      if (!inVoiceRef.current) return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: resolutionConstraints(settingsRef.current.screenResolution, settingsRef.current.screenFps),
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
        for (const entry of rtcPeersRef.current.values()) {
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
      pushVoiceState(true, mutedRef.current, deafenedRef.current, true);
      onToast("Показ экрана запущен", "success");
    } catch (e) {
      onToast(`Не удалось запустить показ экрана`, "warn");
    }
  }, [joinVoice, stopScreenShare, pushVoiceState, onToast]);

  const restartPeerIce = useCallback((peerId: string) => {
    const entry = rtcPeersRef.current.get(peerId);
    if (entry && typeof entry.pc.restartIce === "function") {
      entry.pc.restartIce();
      onToast("Переподключаем голос...", "info");
    }
  }, [onToast]);

  return {
    inVoice,
    muted,
    deafened,
    screenSharing,
    localSpeaking,
    localScreenStream,
    remoteScreens,
    speakingPeers,
    iceStates,
    streamStats,
    joinVoice,
    leaveVoice,
    toggleMute,
    toggleDeafen,
    toggleScreenShare,
    stopScreenShare,
    restartPeerIce,
  };
}
