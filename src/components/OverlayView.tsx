import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";

export interface OverlaySpeaker {
  peerId: string;
  name: string;
  color: string;
  speaking: boolean;
  muted: boolean;
}

export function OverlayView() {
  const [items, setItems] = useState<OverlaySpeaker[]>([]);

  useEffect(() => {
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";
    const root = document.getElementById("root");
    if (root) root.style.background = "transparent";

    const un = listen<OverlaySpeaker[]>("overlay-speaking", (ev) => {
      if (Array.isArray(ev.payload)) {
        setItems(ev.payload);
      }
    });
    return () => {
      un.then((fn) => fn()).catch(() => {});
    };
  }, []);

  if (items.length === 0) return null;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        padding: 8,
        background: "transparent",
        pointerEvents: "none",
        userSelect: "none",
      }}
    >
      {items.map((p) => (
        <div
          key={p.peerId}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "4px 10px 4px 4px",
            borderRadius: 99,
            background: p.speaking ? "rgba(35, 165, 90, 0.24)" : "rgba(24, 25, 28, 0.72)",
            border: p.speaking ? "1.5px solid #23a55a" : "1px solid rgba(255,255,255,0.1)",
            boxShadow: p.speaking ? "0 0 10px rgba(35, 165, 90, 0.4)" : "0 2px 8px rgba(0,0,0,0.4)",
            width: "fit-content",
            maxWidth: 210,
          }}
        >
          <div
            style={{
              width: 24,
              height: 24,
              borderRadius: "50%",
              background: p.color,
              color: "#fff",
              fontSize: 11.5,
              fontWeight: 700,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            {p.name.charAt(0).toUpperCase()}
          </div>
          <span
            style={{
              fontSize: 12.5,
              fontWeight: 600,
              color: p.speaking ? "#7bf1a8" : "#f2f3f5",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              textDecoration: p.muted ? "line-through" : "none",
              opacity: p.muted ? 0.65 : 1,
            }}
          >
            {p.name}
          </span>
        </div>
      ))}
    </div>
  );
}
