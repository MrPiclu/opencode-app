//! Custom composer Send / Stop button icons from the page's `OcDecor` decor layer
//! (`apps/web/boot.js`): a still image or an animated GIF, drawn natively inside the button.
//!
//! `OcDecor.getActionMeta(kind)` reports the current frame version and, for a GIF, the delay
//! until the next frame; `OcDecor.getActionRgba(kind)` hands over that frame's 64×64 RGBA
//! pixels. [`poll`] runs from the shell's `decor.poll` schedule: it arms a keyed wake only
//! while an animated icon was actually drawn on the last frame, so nothing wakes when no GIF
//! is shown. Clearing the slot (`getActionRgba` → null) restores the default glyph.

/// The composer action button a custom image belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Send,
    Stop,
}

impl Action {
    pub const ALL: [Action; 2] = [Action::Send, Action::Stop];

    pub fn key(self) -> &'static str {
        match self {
            Action::Send => "send",
            Action::Stop => "stop",
        }
    }

    fn index(self) -> usize {
        match self {
            Action::Send => 0,
            Action::Stop => 1,
        }
    }
}

#[cfg(target_arch = "wasm32")]
mod web {
    use super::Action;
    use rune::{El, el};
    use std::cell::RefCell;
    use wasm_bindgen::{JsCast, JsValue};

    /// Keyed, cancellable wake for animated Send/Stop GIF frames (`"act_icon"`, even LSB).
    const ACTION_WAKE_KEY: rune::WakeKey = rune::WakeKey::new(0x6163_745f_6963_6f6e);
    /// While a decode is running, poll again this soon to pick up the finished frames.
    const LOADING_POLL_MS: f64 = 150.0;

    struct PixelsCache {
        version: u32,
        pixels: Option<rune::Pixels>,
    }

    struct PollState {
        epoch: u32,
        last_version: [u32; 2],
        rendered_epoch: [u32; 2],
        armed_due: Option<f64>,
    }

    thread_local! {
        static CACHE: RefCell<[PixelsCache; 2]> = const {
            RefCell::new([
                PixelsCache { version: 0, pixels: None },
                PixelsCache { version: 0, pixels: None },
            ])
        };
        static POLL: RefCell<PollState> = const {
            RefCell::new(PollState {
                epoch: 0,
                last_version: [0; 2],
                rendered_epoch: [u32::MAX; 2],
                armed_due: None,
            })
        };
    }

    fn decor_fn(name: &str) -> Option<(JsValue, js_sys::Function)> {
        let win = js_sys::global();
        let decor = js_sys::Reflect::get(&win, &JsValue::from_str("OcDecor")).ok()?;
        if !decor.is_object() {
            return None;
        }
        let f = js_sys::Reflect::get(&decor, &JsValue::from_str(name)).ok()?;
        let func = f.dyn_into::<js_sys::Function>().ok()?;
        Some((decor, func))
    }

    fn prop_f64(v: &JsValue, name: &str) -> Option<f64> {
        js_sys::Reflect::get(v, &JsValue::from_str(name)).ok().and_then(|x| x.as_f64())
    }

    fn prop_bool(v: &JsValue, name: &str) -> bool {
        js_sys::Reflect::get(v, &JsValue::from_str(name)).ok().and_then(|x| x.as_bool()).unwrap_or(false)
    }

    /// The custom image element for `kind`, sized `size`×`size` with `radius` corners, if the
    /// page has one ready. `None` leaves the button's own default glyph.
    pub fn icon(kind: Action, size: f32, radius: f32) -> Option<El> {
        let (decor, f) = decor_fn("getActionRgba")?;
        let val = f.call1(&decor, &JsValue::from_str(kind.key())).ok()?;
        if val.is_null() || val.is_undefined() {
            return None;
        }
        let version = prop_f64(&val, "version").unwrap_or(0.0) as u32;
        let idx = kind.index();
        // The button is on screen this epoch: keep its GIF animation armed.
        POLL.with(|p| {
            let mut p = p.borrow_mut();
            let epoch = p.epoch;
            p.rendered_epoch[idx] = epoch;
        });
        let cached = CACHE.with(|c| {
            let c = c.borrow();
            if c[idx].version == version && version != 0 { c[idx].pixels.clone() } else { None }
        });
        let px = match cached {
            Some(px) => px,
            None => {
                let w = prop_f64(&val, "w")? as u32;
                let h = prop_f64(&val, "h")? as u32;
                let rgba = js_sys::Reflect::get(&val, &JsValue::from_str("rgba")).ok()?;
                let arr = rgba.dyn_into::<js_sys::Uint8Array>().ok()?;
                let expected = (w as usize).saturating_mul(h as usize).saturating_mul(4);
                if w == 0 || h == 0 || arr.length() as usize != expected {
                    return None;
                }
                let px = rune::Pixels::from_rgba(w, h, arr.to_vec());
                CACHE.with(|c| {
                    let mut c = c.borrow_mut();
                    c[idx].version = version;
                    c[idx].pixels = Some(px.clone());
                });
                px
            }
        };
        Some(
            el()
                .size(size, size)
                .radius(radius)
                .pixels_fit(&px, rune::SurfaceFit::Fill)
                .a11y_hidden(),
        )
    }

    struct Meta {
        version: u32,
        animated: bool,
        loading: bool,
        interval: f64,
    }

    fn action_meta(kind: Action) -> Option<Meta> {
        let (decor, f) = decor_fn("getActionMeta")?;
        let v = f.call1(&decor, &JsValue::from_str(kind.key())).ok()?;
        if v.is_null() || v.is_undefined() {
            return None;
        }
        Some(Meta {
            version: prop_f64(&v, "version")? as u32,
            animated: prop_bool(&v, "animated"),
            loading: prop_bool(&v, "loading"),
            interval: prop_f64(&v, "interval").unwrap_or(0.0),
        })
    }

    /// Reads the decor layer's action-icon state; returns true when a custom Send/Stop icon
    /// changed (a new image arrived, a GIF frame advanced, or the slot was cleared) and the view
    /// must build again. Arms a keyed wake only while something is decoding or an animated icon
    /// was drawn on the previous frame.
    pub fn poll(tx: &mut rune::Tx) -> bool {
        let now = tx.clock();
        let epoch = POLL.with(|p| {
            let mut p = p.borrow_mut();
            let next = p.epoch.wrapping_add(1);
            p.epoch = next;
            next
        });
        let mut changed = false;
        let mut interval_ms: Option<f64> = None;
        for kind in Action::ALL {
            let idx = kind.index();
            match action_meta(kind) {
                None => {
                    let was = POLL.with(|p| {
                        let mut p = p.borrow_mut();
                        let was = p.last_version[idx] != 0 || p.rendered_epoch[idx] != u32::MAX;
                        p.last_version[idx] = 0;
                        p.rendered_epoch[idx] = u32::MAX;
                        was
                    });
                    if was {
                        changed = true;
                    }
                }
                Some(m) => {
                    let version_changed = POLL.with(|p| {
                        let mut p = p.borrow_mut();
                        if p.last_version[idx] == m.version {
                            false
                        } else {
                            p.last_version[idx] = m.version;
                            true
                        }
                    });
                    if version_changed {
                        changed = true;
                    }
                    let rendered_last = POLL.with(|p| p.borrow().rendered_epoch[idx] == epoch.wrapping_sub(1));
                    if m.loading {
                        interval_ms = Some(interval_ms.map_or(LOADING_POLL_MS, |x: f64| x.min(LOADING_POLL_MS)));
                    } else if m.animated && (rendered_last || version_changed) {
                        let d = m.interval.clamp(16.0, 1000.0);
                        interval_ms = Some(interval_ms.map_or(d, |x: f64| x.min(d)));
                    }
                }
            }
        }
        let due = interval_ms.map(|ms| now + ms / 1000.0);
        let prev = POLL.with(|p| p.borrow().armed_due);
        match (due, prev) {
            (Some(d), Some(p)) if p > now + 0.001 && p <= d + 0.01 => {}
            (Some(d), _) => {
                tx.wake_at_key(ACTION_WAKE_KEY, d.max(now + 0.008));
                POLL.with(|p| p.borrow_mut().armed_due = Some(d));
            }
            (None, Some(_)) => {
                tx.cancel_wake(ACTION_WAKE_KEY);
                POLL.with(|p| p.borrow_mut().armed_due = None);
            }
            (None, None) => {}
        }
        changed
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod web {
    use super::Action;
    use rune::{El, Tx};

    pub fn icon(_kind: Action, _size: f32, _radius: f32) -> Option<El> {
        None
    }

    pub fn poll(_tx: &mut Tx) -> bool {
        false
    }
}

pub use web::{icon, poll};
