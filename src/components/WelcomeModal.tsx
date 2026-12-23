import { useState } from "react";
import { Plus, Users, Radio } from "lucide-react";
import { AVATAR_COLORS } from "../types";

interface WelcomeModalProps {
  initialName?: string;
  initialColor?: string;
  onCreate: (name: string, color: string, roomName: string) => Promise<void>;
  onJoin: (name: string, color: string, inviteCode: string) => Promise<void>;
}

export function WelcomeModal({ initialName = "", initialColor, onCreate, onJoin }: WelcomeModalProps) {
  const [mode, setMode] = useState<"create" | "join">("create");
  const [name, setName] = useState(initialName);
  const [color, setColor] = useState(initialColor || AVATAR_COLORS[0]);
  const [roomName, setRoomName] = useState("Наша комната");
  const [inviteCode, setInviteCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const handleSubmit = async () => {
    setError("");
    if (!name.trim()) {
      setError("Введите своё имя");
      return;
    }
    setBusy(true);
    try {
      if (mode === "create") {
        if (!roomName.trim()) {
          setError("Введите название комнаты");
          setBusy(false);
          return;
        }
        await onCreate(name.trim(), color, roomName.trim());
      } else {
        if (!inviteCode.trim()) {
          setError("Вставьте код приглашения от друга");
          setBusy(false);
          return;
        }
        await onJoin(name.trim(), color, inviteCode.trim());
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card">
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div className="room-logo" style={{ width: 34, height: 34 }}>
              <Radio size={18} color="#fff" />
            </div>
            <div>
              <h2>Добро пожаловать в MyDiscord</h2>
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Лёгкая связь, экран и чат для друзей без лишних аккаунтов
              </div>
            </div>
          </div>
        </div>

        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div className="tabs-row" style={{ marginBottom: 0 }}>
            <button
              className={`tab-btn ${mode === "create" ? "active" : ""}`}
              onClick={() => setMode("create")}
            >
              <Plus size={14} style={{ verticalAlign: "-2px", marginRight: 5 }} />
              Создать комнату
            </button>
            <button
              className={`tab-btn ${mode === "join" ? "active" : ""}`}
              onClick={() => setMode("join")}
            >
              <Users size={14} style={{ verticalAlign: "-2px", marginRight: 5 }} />
              Войти по коду
            </button>
          </div>

          <div className="field">
            <label>Ваше имя</label>
            <input
              className="input"
              placeholder="Например, Лёха"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={32}
              autoFocus
            />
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
                  title={c}
                />
              ))}
            </div>
          </div>

          {mode === "create" ? (
            <div className="field">
              <label>Название комнаты</label>
              <input
                className="input"
                placeholder="Например, Вечерний сквад"
                value={roomName}
                onChange={(e) => setRoomName(e.target.value)}
                maxLength={40}
              />
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                После создания появится код приглашения — просто отправь его друзьям.
              </span>
            </div>
          ) : (
            <div className="field">
              <label>Код приглашения от друга</label>
              <textarea
                className="textarea"
                placeholder="MYDC1:..."
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
              />
            </div>
          )}

          {error && (
            <div style={{ color: "#ff9b9e", fontSize: 13, background: "rgba(218,55,60,0.16)", padding: "8px 12px", borderRadius: 6 }}>
              {error}
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn btn-primary" onClick={handleSubmit} disabled={busy} style={{ width: "100%" }}>
            {busy ? "Запуск..." : mode === "create" ? "Создать и войти" : "Подключиться к друзьям"}
          </button>
        </div>
      </div>
    </div>
  );
}
