use crate::models::AppSettings;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::sync::RwLock;

#[derive(Debug, Clone, Default)]
pub struct HotkeyConfig {
    pub ptt_enabled: bool,
    pub ptt_key: String,
    pub mute_key: String,
    pub deafen_key: String,
}

impl HotkeyConfig {
    pub fn from_settings(s: &AppSettings) -> Self {
        Self {
            ptt_enabled: s.global_ptt_enabled && s.input_mode == "ptt",
            ptt_key: s.ptt_key.clone(),
            mute_key: s.global_mute_key.clone(),
            deafen_key: s.global_deafen_key.clone(),
        }
    }
}

#[cfg(target_os = "windows")]
extern "system" {
    fn GetAsyncKeyState(vKey: i32) -> i16;
}

#[cfg(target_os = "windows")]
fn is_vk_down(vk: i32) -> bool {
    if vk <= 0 {
        return false;
    }
    unsafe { (GetAsyncKeyState(vk) as u16) & 0x8000 != 0 }
}

#[cfg(not(target_os = "windows"))]
fn is_vk_down(_vk: i32) -> bool {
    false
}

/// Maps DOM `KeyboardEvent.code` strings (e.g. "KeyV", "F9", "ControlRight", "Space")
/// to Windows virtual-key codes.
pub fn code_to_vk(code: &str) -> Option<i32> {
    let c = code.trim();
    if c.is_empty() {
        return None;
    }
    if let Some(letter) = c.strip_prefix("Key") {
        if letter.len() == 1 {
            let b = letter.as_bytes()[0].to_ascii_uppercase();
            if b.is_ascii_uppercase() {
                return Some(b as i32);
            }
        }
    }
    if let Some(digit) = c.strip_prefix("Digit") {
        if digit.len() == 1 {
            let b = digit.as_bytes()[0];
            if b.is_ascii_digit() {
                return Some(b as i32);
            }
        }
    }
    if let Some(fnum) = c.strip_prefix('F') {
        if let Ok(n) = fnum.parse::<i32>() {
            if (1..=12).contains(&n) {
                return Some(0x6F + n); // VK_F1 = 0x70
            }
        }
    }
    match c {
        "Space" => Some(0x20),
        "Tab" => Some(0x09),
        "Enter" => Some(0x0D),
        "Backquote" => Some(0xC0),
        "CapsLock" => Some(0x14),
        "ShiftLeft" => Some(0xA0),
        "ShiftRight" => Some(0xA1),
        "ControlLeft" => Some(0xA2),
        "ControlRight" => Some(0xA3),
        "AltLeft" => Some(0xA4),
        "AltRight" => Some(0xA5),
        "Insert" => Some(0x2D),
        "Delete" => Some(0x2E),
        "Home" => Some(0x24),
        "End" => Some(0x23),
        "PageUp" => Some(0x21),
        "PageDown" => Some(0x22),
        "Pause" => Some(0x13),
        "ScrollLock" => Some(0x91),
        "Numpad0" => Some(0x60),
        "Numpad1" => Some(0x61),
        "Numpad2" => Some(0x62),
        "Numpad3" => Some(0x63),
        "Numpad4" => Some(0x64),
        "Numpad5" => Some(0x65),
        "Numpad6" => Some(0x66),
        "Numpad7" => Some(0x67),
        "Numpad8" => Some(0x68),
        "Numpad9" => Some(0x69),
        "NumpadAdd" => Some(0x6B),
        "NumpadSubtract" => Some(0x6D),
        "NumpadMultiply" => Some(0x6A),
        "NumpadDivide" => Some(0x6F),
        "Minus" => Some(0xBD),
        "Equal" => Some(0xBB),
        "BracketLeft" => Some(0xDB),
        "BracketRight" => Some(0xDD),
        "MouseBack" => Some(0x05),
        "MouseForward" => Some(0x06),
        _ => None,
    }
}

pub fn spawn_global_hotkeys(app: AppHandle, config: Arc<RwLock<HotkeyConfig>>) {
    tauri::async_runtime::spawn(async move {
        let mut ptt_was_down = false;
        let mut mute_was_down = false;
        let mut deaf_was_down = false;
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(35)).await;
            let cfg = config.read().await.clone();

            if cfg.ptt_enabled {
                let down = code_to_vk(&cfg.ptt_key).map(is_vk_down).unwrap_or(false);
                if down != ptt_was_down {
                    ptt_was_down = down;
                    let _ = app.emit(
                        "global-hotkey",
                        serde_json::json!({ "action": "ptt", "pressed": down }),
                    );
                }
            } else if ptt_was_down {
                ptt_was_down = false;
                let _ = app.emit(
                    "global-hotkey",
                    serde_json::json!({ "action": "ptt", "pressed": false }),
                );
            }

            let mute_down = code_to_vk(&cfg.mute_key).map(is_vk_down).unwrap_or(false);
            if mute_down && !mute_was_down {
                let _ = app.emit("global-hotkey", serde_json::json!({ "action": "mute" }));
            }
            mute_was_down = mute_down;

            let deaf_down = code_to_vk(&cfg.deafen_key).map(is_vk_down).unwrap_or(false);
            if deaf_down && !deaf_was_down {
                let _ = app.emit("global-hotkey", serde_json::json!({ "action": "deafen" }));
            }
            deaf_was_down = deaf_down;
        }
    });
}
