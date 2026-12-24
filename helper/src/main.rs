// Pairvelo input helper.
//
// Reads newline-delimited JSON commands on stdin and injects real mouse /
// keyboard input with enigo. The command set is fixed and every field is
// range-checked here as well as in the Electron main process, so network
// input can never turn into arbitrary execution. Replies one JSON line per
// command: {"ok":true} or {"ok":false,"error":"..."}. On startup it prints
// {"event":"ready"} or {"event":"error","error":"..."} if no display /
// permission is available, and keeps answering honestly instead of
// pretending input worked.
use enigo::{Axis, Button, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};
use serde_json::{json, Value};
use std::io::{BufRead, Write};

fn key_for_code(code: &str) -> Option<Key> {
    Some(match code {
        "Escape" => Key::Escape,
        "Tab" => Key::Tab,
        "CapsLock" => Key::CapsLock,
        "Space" => Key::Space,
        "Enter" | "NumpadEnter" => Key::Return,
        "Backspace" => Key::Backspace,
        "Delete" => Key::Delete,
        "Home" => Key::Home,
        "End" => Key::End,
        "PageUp" => Key::PageUp,
        "PageDown" => Key::PageDown,
        "ArrowUp" => Key::UpArrow,
        "ArrowDown" => Key::DownArrow,
        "ArrowLeft" => Key::LeftArrow,
        "ArrowRight" => Key::RightArrow,
        "ShiftLeft" => Key::LShift,
        "ShiftRight" => Key::RShift,
        "ControlLeft" => Key::LControl,
        "ControlRight" => Key::RControl,
        "AltLeft" | "AltRight" => Key::Alt,
        "MetaLeft" | "MetaRight" => Key::Meta,
        "F1" => Key::F1, "F2" => Key::F2, "F3" => Key::F3, "F4" => Key::F4,
        "F5" => Key::F5, "F6" => Key::F6, "F7" => Key::F7, "F8" => Key::F8,
        "F9" => Key::F9, "F10" => Key::F10, "F11" => Key::F11, "F12" => Key::F12,
        "Numpad0" => Key::Numpad0, "Numpad1" => Key::Numpad1,
        "Numpad2" => Key::Numpad2, "Numpad3" => Key::Numpad3,
        "Numpad4" => Key::Numpad4, "Numpad5" => Key::Numpad5,
        "Numpad6" => Key::Numpad6, "Numpad7" => Key::Numpad7,
        "Numpad8" => Key::Numpad8, "Numpad9" => Key::Numpad9,
        "NumpadAdd" => Key::Add,
        "NumpadSubtract" => Key::Subtract,
        "NumpadMultiply" => Key::Multiply,
        "NumpadDivide" => Key::Divide,
        "NumpadDecimal" => Key::Decimal,
        "MediaPlayPause" => Key::MediaPlayPause,
        "MediaTrackNext" => Key::MediaNextTrack,
        "MediaTrackPrevious" => Key::MediaPrevTrack,
        "AudioVolumeUp" => Key::VolumeUp,
        "AudioVolumeDown" => Key::VolumeDown,
        "AudioVolumeMute" => Key::VolumeMute,
        // Printable keys: unshifted base character (Shift arrives as its own
        // key event), which keeps shortcuts like Ctrl+C working everywhere.
        _ => {
            let ch = base_char(code)?;
            Key::Unicode(ch)
        }
    })
}

fn base_char(code: &str) -> Option<char> {
    if let Some(rest) = code.strip_prefix("Key") {
        let mut chars = rest.chars();
        let c = chars.next()?;
        if chars.next().is_none() && c.is_ascii_uppercase() {
            return Some(c.to_ascii_lowercase());
        }
        return None;
    }
    if let Some(rest) = code.strip_prefix("Digit") {
        let mut chars = rest.chars();
        let c = chars.next()?;
        if chars.next().is_none() && c.is_ascii_digit() {
            return Some(c);
        }
        return None;
    }
    Some(match code {
        "Minus" => '-',
        "Equal" => '=',
        "BracketLeft" => '[',
        "BracketRight" => ']',
        "Backslash" | "IntlBackslash" => '\\',
        "Semicolon" => ';',
        "Quote" => '\'',
        "Backquote" => '`',
        "Comma" => ',',
        "Period" => '.',
        "Slash" => '/',
        _ => return None,
    })
}

fn get_i32(v: &Value, field: &str, min: i64, max: i64) -> Option<i32> {
    let n = v.get(field)?.as_i64()?;
    if n < min || n > max { None } else { Some(n as i32) }
}

struct Helper {
    enigo: Option<Enigo>,
    init_error: Option<String>,
    held_keys: Vec<String>,
    held_buttons: Vec<Button>,
}

impl Helper {
    fn new() -> Self {
        // catch_unwind: some platform backends panic instead of returning an
        // error when no display/permission is available; we must report that
        // honestly to the UI rather than crash.
        let attempt = std::panic::catch_unwind(|| Enigo::new(&Settings::default()));
        let attempt = match attempt {
            Ok(result) => result.map_err(|e| e.to_string()),
            Err(_) => Err("input backend failed to initialise".to_string()),
        };
        match attempt {
            Ok(e) => Helper { enigo: Some(e), init_error: None, held_keys: vec![], held_buttons: vec![] },
            Err(err) => Helper {
                enigo: None,
                init_error: Some(format!("input unavailable: {err}")),
                held_keys: vec![],
                held_buttons: vec![],
            },
        }
    }
    fn release_all(&mut self) -> Result<(), String> {
        let keys = std::mem::take(&mut self.held_keys);
        let buttons = std::mem::take(&mut self.held_buttons);
        if let Some(enigo) = self.enigo.as_mut() {
            for code in &keys {
                if let Some(key) = key_for_code(code) {
                    let _ = enigo.key(key, Direction::Release);
                }
            }
            for button in buttons {
                let _ = enigo.button(button, Direction::Release);
            }
        }
        Ok(())
    }
    fn handle(&mut self, v: &Value) -> Result<Value, String> {
        let cmd = v.get("cmd").and_then(Value::as_str).ok_or("missing cmd")?;
        if cmd == "ping" {
            return Ok(json!({
                "ok": true, "pong": true,
                "inputAvailable": self.enigo.is_some(),
                "error": self.init_error,
            }));
        }
        if cmd == "release-all" {
            self.release_all()?;
            return Ok(json!({"ok": true}));
        }
        let enigo = match self.enigo.as_mut() {
            Some(e) => e,
            None => return Err(self.init_error.clone().unwrap_or_else(|| "input unavailable".into())),
        };
        match cmd {
            "move" => {
                let x = get_i32(v, "x", -32768, 32767).ok_or("bad x")?;
                let y = get_i32(v, "y", -32768, 32767).ok_or("bad y")?;
                enigo.move_mouse(x, y, Coordinate::Abs).map_err(|e| e.to_string())?;
            }
            "button" => {
                let button = match v.get("button").and_then(Value::as_str) {
                    Some("left") => Button::Left,
                    Some("right") => Button::Right,
                    Some("middle") => Button::Middle,
                    _ => return Err("bad button".into()),
                };
                let down = v.get("down").and_then(Value::as_bool).ok_or("bad down")?;
                enigo.button(button, if down { Direction::Press } else { Direction::Release })
                    .map_err(|e| e.to_string())?;
                if down {
                    if !self.held_buttons.contains(&button) { self.held_buttons.push(button); }
                } else {
                    self.held_buttons.retain(|b| *b != button);
                }
            }
            "scroll" => {
                // dx/dy arrive in CSS pixels; enigo scrolls in wheel steps.
                let dx = get_i32(v, "dx", -2400, 2400).ok_or("bad dx")?;
                let dy = get_i32(v, "dy", -2400, 2400).ok_or("bad dy")?;
                let steps_y = (dy as f64 / 100.0).round() as i32;
                let steps_x = (dx as f64 / 100.0).round() as i32;
                if steps_y != 0 {
                    enigo.scroll(steps_y, Axis::Vertical).map_err(|e| e.to_string())?;
                }
                if steps_x != 0 {
                    enigo.scroll(steps_x, Axis::Horizontal).map_err(|e| e.to_string())?;
                }
            }
            "key" => {
                let code = v.get("code").and_then(Value::as_str).ok_or("bad code")?;
                if code.len() > 32 { return Err("bad code".into()); }
                let key = key_for_code(code).ok_or("unknown key code")?;
                let down = v.get("down").and_then(Value::as_bool).ok_or("bad down")?;
                enigo.key(key, if down { Direction::Press } else { Direction::Release })
                    .map_err(|e| e.to_string())?;
                if down {
                    if !self.held_keys.iter().any(|c| c == code) {
                        self.held_keys.push(code.to_string());
                    }
                } else {
                    self.held_keys.retain(|c| c != code);
                }
            }
            _ => return Err("unknown cmd".into()),
        }
        Ok(json!({"ok": true}))
    }
}

fn main() {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let mut helper = Helper::new();
    let ready = match &helper.init_error {
        None => json!({"event": "ready", "inputAvailable": true}),
        Some(err) => json!({"event": "error", "inputAvailable": false, "error": err}),
    };
    let _ = writeln!(out, "{ready}");
    let _ = out.flush();

    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let line = match line { Ok(l) => l, Err(_) => break };
        if line.trim().is_empty() { continue; }
        if line.len() > 4096 {
            let _ = writeln!(out, "{}", json!({"ok": false, "error": "command too large"}));
            let _ = out.flush();
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(v) => match helper.handle(&v) {
                Ok(r) => r,
                Err(e) => json!({"ok": false, "error": e}),
            },
            Err(_) => json!({"ok": false, "error": "bad json"}),
        };
        let _ = writeln!(out, "{reply}");
        let _ = out.flush();
    }
    let _ = helper.release_all();
}
