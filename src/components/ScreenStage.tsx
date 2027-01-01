import { useEffect, useRef, useState } from "react";
import { Maximize2, Monitor, Volume2, VolumeX, X } from "lucide-react";
import type { StreamStats } from "../hooks/useMesh";

export interface StreamSourceItem {
  id: string;
  label: string;
  stream: MediaStream;
  isSelf: boolean;
  stats?: StreamStats;
}

interface ScreenStageProps {
  streams: StreamSourceItem[];
  activeId: string | null;
  showStats: boolean;
  initialVolume?: number;
  onVolumeChange?: (volume: number) => void;
  onSelect: (id: string) => void;
  onClose: () => void;
}

export function ScreenStage({
  streams,
  activeId,
  showStats,
  initialVolume = 0.8,
  onVolumeChange,
  onSelect,
  onClose,
}: ScreenStageProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(initialVolume);

  const active = streams.find((s) => s.id === activeId) || streams[0];

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !active) return;
    el.srcObject = active.stream;
    el.muted = active.isSelf || muted;
    el.volume = volume;
    el.play().catch(() => {});
  }, [active, muted, volume]);

  if (!active) return null;

  const enterFullscreen = () => {
    const el = videoRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      el.requestFullscreen?.().catch(() => {});
    }
  };

  return (
    <div className="stage-container">
      <div className="stage-video-wrap">
        <video ref={videoRef} className="stage-video" autoPlay playsInline />
        <div className="stage-overlay-top">
          <div className="stage-badge">
            <span style={{ width: 8, height: 8, borderRadius: "50%", background: "var(--red)" }} />
            <span>{active.label}</span>
            {showStats && active.stats && active.stats.width > 0 && (
              <span style={{ color: "var(--text-subtle)", fontWeight: 500 }}>
                • {active.stats.width}×{active.stats.height} {active.stats.fps} fps • {active.stats.bitrateKbps} кбит/с
              </span>
            )}
          </div>
          <button
            className="stage-badge"
            style={{ color: "#fff" }}
            onClick={onClose}
            title="Скрыть экран"
          >
            <X size={14} />
          </button>
        </div>

        <div className="stage-overlay-bottom">
          {!active.isSelf && (
            <>
              <button
                className="icon-btn"
                style={{ width: 28, height: 28, color: "#fff" }}
                onClick={() => setMuted((m) => !m)}
                title={muted ? "Включить звук потока" : "Выключить звук потока"}
              >
                {muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  setVolume(v);
                  onVolumeChange?.(v);
                  if (v > 0 && muted) setMuted(false);
                }}
                style={{ width: 76, accentColor: "#5865f2" }}
              />
            </>
          )}
          <button
            className="icon-btn"
            style={{ width: 28, height: 28, color: "#fff" }}
            onClick={enterFullscreen}
            title="На весь экран"
          >
            <Maximize2 size={15} />
          </button>
        </div>
      </div>

      {streams.length > 1 && (
        <div className="stage-switcher">
          {streams.map((s) => (
            <button
              key={s.id}
              className={`stage-tab ${s.id === active.id ? "active" : ""}`}
              onClick={() => onSelect(s.id)}
            >
              <Monitor size={13} />
              <span>{s.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
