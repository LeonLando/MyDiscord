import { useState } from "react";
import { KeyRound, Plus, X } from "lucide-react";

interface AddRoomModalProps {
  initialTab?: "join" | "create";
  onJoin: (code: string) => Promise<void>;
  onCreate: (roomName: string) => Promise<void>;
  onClose: () => void;
}

export function AddRoomModal({
  initialTab = "join",
  onJoin,
  onCreate,
  onClose,
}: AddRoomModalProps) {
  const [tab, setTab] = useState<"join" | "create">(initialTab);
  const [code, setCode] = useState("");
  const [roomName, setRoomName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submitJoin = async () => {
    const clean = code.trim();
    if (!clean) {
      setError("Вставьте код приглашения от друга (начинается с MYDC2:...)");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onJoin(clean);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const submitCreate = async () => {
    const clean = roomName.trim();
    if (!clean) {
      setError("Введите название комнаты");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onCreate(clean);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Добавить комнату</h2>
          <button className="icon-btn" onClick={onClose} title="Закрыть">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div className="tabs-row" style={{ marginBottom: 0 }}>
            <button
              className={`tab-btn ${tab === "join" ? "active" : ""}`}
              onClick={() => {
                setTab("join");
                setError("");
              }}
            >
              <KeyRound size={14} style={{ marginRight: 6, verticalAlign: -2 }} />
              Войти по коду
            </button>
            <button
              className={`tab-btn ${tab === "create" ? "active" : ""}`}
              onClick={() => {
                setTab("create");
                setError("");
              }}
            >
              <Plus size={14} style={{ marginRight: 6, verticalAlign: -2 }} />
              Создать комнату
            </button>
          </div>

          {tab === "join" ? (
            <>
              <div className="field">
                <label>Код приглашения от друга</label>
                <textarea
                  className="textarea"
                  placeholder="Вставьте сюда код MYDC2:..."
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  autoFocus
                  style={{ minHeight: 86, fontFamily: "Consolas, monospace", fontSize: 12 }}
                />
                <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  Новая комната появится слева в списке (старые комнаты останутся на месте). Если код от уже добавленной комнаты — её ключ обновится.
                </span>
              </div>
              {error && <div style={{ color: "#f27a7d", fontSize: 12.5 }}>{error}</div>}
              <button
                className="btn btn-primary"
                style={{ width: "100%", padding: "10px 14px", fontWeight: 600 }}
                disabled={busy || !code.trim()}
                onClick={submitJoin}
              >
                {busy ? "Подключение..." : "Подключиться к комнате"}
              </button>
            </>
          ) : (
            <>
              <div className="field">
                <label>Название комнаты</label>
                <input
                  className="input"
                  placeholder="Например: Вечерние игры"
                  value={roomName}
                  onChange={(e) => setRoomName(e.target.value)}
                  maxLength={40}
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === "Enter") submitCreate();
                  }}
                />
                <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  После создания сразу откроется код приглашения — отправьте его друзьям.
                </span>
              </div>
              {error && <div style={{ color: "#f27a7d", fontSize: 12.5 }}>{error}</div>}
              <button
                className="btn btn-primary"
                style={{ width: "100%", padding: "10px 14px", fontWeight: 600 }}
                disabled={busy || !roomName.trim()}
                onClick={submitCreate}
              >
                {busy ? "Создание..." : "Создать комнату"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
