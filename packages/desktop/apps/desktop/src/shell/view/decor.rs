//! Page decor bridge for the web build's `OcDecor` layer (`apps/web/boot.js`).
//!
//! - Reports whether the new-session wordmark is on screen — and where its box sits — as
//!   `window.OcWordmarkState`, so the 꾸미기 panel's drag overlay can anchor to it.
//! - Draws the logo sticker natively: `OcDecor.getLogoRgba()` hands over a square RGBA canvas
//!   (current GIF frame with size, rotation, corners and opacity baked in) and [`logo_sticker`]
//!   is painted inside the wordmark view (`egg::view::wordmark`), so the sticker lives at the
//!   real logo layer — under popups and menus, at the same scale/position as the wordmark, and
//!   never on screen while the page is still booting.
//! - Drives the custom composer Send / Stop button icons (`session_view::composer::action_icon`):
//!   their animated GIF frames refresh here, and the retained composer submit regions are
//!   invalidated so a new frame or a cleared icon paints there too.
//! - Reads the page's wallpaper layer state (`OcWallpaper.isActive()`): while a wallpaper
//!   (photo, GIF or looping video) is shown behind the canvas, the shell keeps its ground fills
//!   transparent (see [`wallpaper_active`] and `palette_sync`), so bubbles, text and attached
//!   photos stay opaque on top of it.

use rune::Tx;

use crate::App;

#[cfg(target_arch = "wasm32")]
mod wallpaper {
    use std::cell::Cell;
    use wasm_bindgen::{JsCast as _, JsValue};

    thread_local! {
        /// Whether the page's wallpaper layer is on screen (`OcWallpaper.isActive()`).
        static ACTIVE: Cell<bool> = const { Cell::new(false) };
        static LAST: Cell<Option<bool>> = const { Cell::new(None) };
    }

    fn page_active() -> bool {
        let win = js_sys::global();
        let Ok(obj) = js_sys::Reflect::get(&win, &JsValue::from_str("OcWallpaper")) else { return false };
        if !obj.is_object() {
            return false;
        }
        let Ok(f) = js_sys::Reflect::get(&obj, &JsValue::from_str("isActive")) else { return false };
        let Ok(func) = f.dyn_into::<js_sys::Function>() else { return false };
        func.call0(&obj).ok().and_then(|v| v.as_bool()).unwrap_or(false)
    }

    /// Reads `OcWallpaper.isActive()`; true when it changed since the last poll so the shell
    /// rebuilds its palette (transparent ground while a wallpaper is shown).
    pub(super) fn poll() -> bool {
        let active = page_active();
        ACTIVE.with(|c| c.set(active));
        LAST.with(|last| last.replace(Some(active))) != Some(active)
    }

    pub(super) fn active() -> bool {
        ACTIVE.with(|c| c.get())
    }
}

/// Whether a wallpaper is showing behind the canvas. When it is, the shell's ground colors
/// (`bg_deep`, `bg_base`) go transparent so the page layer behind the transparent canvas shows
/// through, while chat bubbles, text, attached photos, cards and menus keep their own opaque
/// fills on top. Not a page (native) is always `false`.
pub(crate) fn wallpaper_active() -> bool {
    #[cfg(target_arch = "wasm32")]
    {
        wallpaper::active()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        false
    }
}

/// The logo sticker the page's `OcDecor` holds for the new-session wordmark: a square RGBA
/// canvas (128×128, current GIF frame with size, rotation, corners and opacity already baked in)
/// plus where its centre sits inside the wordmark box, in percent (`x`, `y`).
#[cfg(target_arch = "wasm32")]
#[derive(Clone)]
pub(crate) struct LogoSticker {
    pub pixels: rune::Pixels,
    /// On-screen side length in points of the square canvas (the rotated bounding box).
    pub side: f32,
    pub x: f32,
    pub y: f32,
}

/// The page's logo sticker for the new-session wordmark, if one is set and loaded. Painted by
/// `egg::view::wordmark` inside the wordmark box, on `wasm32` only.
#[cfg(target_arch = "wasm32")]
pub(crate) fn logo_sticker() -> Option<LogoSticker> {
    logo::sticker()
}

/// Version of the native logo sticker: bumps when the page's logo sticker changes (new image,
/// GIF frame, moved/scaled, cleared) so the cached `draft` region rebuilds and repaints it.
pub(crate) fn logo_revision() -> u32 {
    #[cfg(target_arch = "wasm32")]
    {
        logo::revision()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0
    }
}

/// The page's custom new-session wordmark (`OcDecor` wordmark slot): a rectangular RGBA frame
/// (current GIF frame, opacity baked in) plus how much of the wordmark box it may fill (`size`
/// and `height` percentages; 100 fills the box preserving aspect ratio).
#[cfg(target_arch = "wasm32")]
#[derive(Clone)]
pub(crate) struct WordmarkImage {
    pub pixels: rune::Pixels,
    pub w: f32,
    pub h: f32,
    pub size: f32,
    pub height: f32,
}

/// The page's custom wordmark image, if one is set and loaded. Replaces the built-in vector
/// wordmark in `egg::view::wordmark` on `wasm32` only.
#[cfg(target_arch = "wasm32")]
pub(crate) fn wordmark_image() -> Option<WordmarkImage> {
    wordmark_bridge::image()
}

/// Version of the custom wordmark: bumps on a new image, GIF frame, size/opacity change, or
/// restore to the built-in wordmark, so the cached `draft` region repaints.
pub(crate) fn wordmark_revision() -> u32 {
    #[cfg(target_arch = "wasm32")]
    {
        wordmark_bridge::revision()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0
    }
}

#[cfg(target_arch = "wasm32")]
thread_local! {
    /// Screen rect `[x, y, w, h]` (points) of the new-session wordmark box, recorded by
    /// `egg::view::wordmark` from the layout pass and reported to the page as `OcWordmarkState`.
    static WORDMARK_RECT: std::cell::Cell<Option<[f32; 4]>> = const { std::cell::Cell::new(None) };
}

/// Records where the new-session wordmark box sits on screen (`[x, y, w, h]` in points), read
/// from the previous layout pass by `egg::view::wordmark`. `None` when the wordmark is not laid
/// out (other routes). The page's drag overlay anchors to this rectangle.
pub(crate) fn set_wordmark_rect(rect: Option<[f32; 4]>) {
    #[cfg(target_arch = "wasm32")]
    {
        WORDMARK_RECT.with(|c| c.set(rect));
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = rect;
    }
}

#[cfg(target_arch = "wasm32")]
mod logo {
    use std::cell::{Cell, RefCell};
    use wasm_bindgen::{JsCast as _, JsValue};

    /// Keyed wake that paces animated logo sticker GIF frames (`b"logoskr0"`, even LSB).
    const LOGO_WAKE_KEY: rune::WakeKey = rune::WakeKey::new(0x6c6f_676f_736b_7230);
    /// While a decode is running, poll again this soon to pick up the finished frames.
    const LOADING_POLL_MS: f64 = 150.0;

    thread_local! {
        static STICKER: RefCell<Option<super::LogoSticker>> = const { RefCell::new(None) };
        static LAST_VERSION: Cell<u32> = const { Cell::new(0) };
        static REVISION: Cell<u32> = const { Cell::new(0) };
        static ARMED_DUE: Cell<Option<f64>> = const { Cell::new(None) };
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

    struct Meta {
        version: u32,
        animated: bool,
        loading: bool,
        interval: f64,
    }

    fn read_meta() -> Option<Meta> {
        let (decor, f) = decor_fn("getLogoMeta")?;
        let v = f.call0(&decor).ok()?;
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

    fn fetch() -> Option<(super::LogoSticker, u32, bool, f64)> {
        let (decor, f) = decor_fn("getLogoRgba")?;
        let val = f.call0(&decor).ok()?;
        if val.is_null() || val.is_undefined() {
            return None;
        }
        let version = prop_f64(&val, "version").unwrap_or(0.0) as u32;
        let w = prop_f64(&val, "w")? as u32;
        let h = prop_f64(&val, "h")? as u32;
        let rgba = js_sys::Reflect::get(&val, &JsValue::from_str("rgba")).ok()?;
        let arr = rgba.dyn_into::<js_sys::Uint8Array>().ok()?;
        let expected = (w as usize).saturating_mul(h as usize).saturating_mul(4);
        if w == 0 || h == 0 || arr.length() as usize != expected {
            return None;
        }
        let side = prop_f64(&val, "side").unwrap_or(56.0).clamp(8.0, 512.0) as f32;
        let x = prop_f64(&val, "x").unwrap_or(50.0).clamp(0.0, 100.0) as f32;
        let y = prop_f64(&val, "y").unwrap_or(31.0).clamp(0.0, 100.0) as f32;
        let px = rune::Pixels::from_rgba(w, h, arr.to_vec());
        Some((
            super::LogoSticker { pixels: px, side, x, y },
            version,
            prop_bool(&val, "animated"),
            prop_f64(&val, "interval").unwrap_or(0.0),
        ))
    }

    pub(super) fn sticker() -> Option<super::LogoSticker> {
        STICKER.with(|c| c.borrow().clone())
    }

    pub(super) fn revision() -> u32 {
        REVISION.with(|r| r.get())
    }

    /// Reads the page's logo sticker state while the new-session wordmark is on screen (and only
    /// then: while hidden nothing is read and no wake is armed). Returns true when the sticker
    /// changed (new image, GIF frame advanced, moved/scaled, or cleared) so the view rebuilds.
    pub(super) fn poll(tx: &mut rune::Tx, visible: bool) -> bool {
        if !visible {
            if ARMED_DUE.with(|a| a.replace(None)).is_some() {
                tx.cancel_wake(LOGO_WAKE_KEY);
            }
            return false;
        }
        let now = tx.clock();
        let mut changed = false;
        let mut interval_ms: Option<f64> = None;
        match read_meta() {
            None => {
                let had = LAST_VERSION.with(|v| {
                    let prev = v.replace(0);
                    STICKER.with(|c| {
                        let mut slot = c.borrow_mut();
                        let some = slot.is_some();
                        if prev != 0 || some {
                            *slot = None;
                            true
                        } else {
                            false
                        }
                    })
                });
                if had {
                    changed = true;
                }
            }
            Some(m) => {
                let stale = m.version != LAST_VERSION.with(|v| v.get()) || STICKER.with(|c| c.borrow().is_none());
                if stale && let Some((st, version, _animated, _interval)) = fetch() {
                    STICKER.with(|c| *c.borrow_mut() = Some(st));
                    LAST_VERSION.with(|v| v.set(version));
                    changed = true;
                }
                if m.loading {
                    interval_ms = Some(LOADING_POLL_MS);
                } else if m.animated {
                    let d = m.interval.clamp(16.0, 1000.0);
                    interval_ms = Some(d);
                }
            }
        }
        if changed {
            REVISION.with(|r| r.set(r.get().wrapping_add(1)));
        }
        let due = interval_ms.map(|ms| now + ms / 1000.0);
        let prev = ARMED_DUE.with(|a| a.get());
        match (due, prev) {
            (Some(d), Some(p)) if p > now + 0.001 && p <= d + 0.01 => {}
            (Some(d), _) => {
                tx.wake_at_key(LOGO_WAKE_KEY, d.max(now + 0.008));
                ARMED_DUE.with(|a| a.set(Some(d)));
            }
            (None, Some(_)) => {
                tx.cancel_wake(LOGO_WAKE_KEY);
                ARMED_DUE.with(|a| a.set(None));
            }
            (None, None) => {}
        }
        changed
    }
}

#[cfg(target_arch = "wasm32")]
mod wordmark_bridge {
    use std::cell::{Cell, RefCell};
    use wasm_bindgen::{JsCast as _, JsValue};

    /// Keyed wake that paces animated custom wordmark GIF frames (`b"wordmrk0"`, even LSB).
    const WORDMARK_WAKE_KEY: rune::WakeKey = rune::WakeKey::new(0x776f_7264_6d72_6b30);
    /// While a decode is running, poll again this soon to pick up the finished frames.
    const LOADING_POLL_MS: f64 = 150.0;

    thread_local! {
        static IMAGE: RefCell<Option<super::WordmarkImage>> = const { RefCell::new(None) };
        static LAST_VERSION: Cell<u32> = const { Cell::new(0) };
        static REVISION: Cell<u32> = const { Cell::new(0) };
        static ARMED_DUE: Cell<Option<f64>> = const { Cell::new(None) };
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

    struct Meta {
        version: u32,
        animated: bool,
        loading: bool,
        interval: f64,
    }

    fn read_meta() -> Option<Meta> {
        let (decor, f) = decor_fn("getWordmarkMeta")?;
        let v = f.call0(&decor).ok()?;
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

    fn fetch() -> Option<(super::WordmarkImage, u32)> {
        let (decor, f) = decor_fn("getWordmarkRgba")?;
        let val = f.call0(&decor).ok()?;
        if val.is_null() || val.is_undefined() {
            return None;
        }
        let version = prop_f64(&val, "version").unwrap_or(0.0) as u32;
        let w = prop_f64(&val, "w")? as u32;
        let h = prop_f64(&val, "h")? as u32;
        let rgba = js_sys::Reflect::get(&val, &JsValue::from_str("rgba")).ok()?;
        let arr = rgba.dyn_into::<js_sys::Uint8Array>().ok()?;
        let expected = (w as usize).saturating_mul(h as usize).saturating_mul(4);
        if w == 0 || h == 0 || arr.length() as usize != expected {
            return None;
        }
        let size = prop_f64(&val, "size").unwrap_or(100.0).clamp(20.0, 300.0) as f32;
        let height = prop_f64(&val, "height").unwrap_or(100.0).clamp(20.0, 300.0) as f32;
        let px = rune::Pixels::from_rgba(w, h, arr.to_vec());
        Some((super::WordmarkImage { pixels: px, w: w as f32, h: h as f32, size, height }, version))
    }

    pub(super) fn image() -> Option<super::WordmarkImage> {
        IMAGE.with(|c| c.borrow().clone())
    }

    pub(super) fn revision() -> u32 {
        REVISION.with(|r| r.get())
    }

    /// Reads the page's custom wordmark state while the new-session wordmark is on screen.
    /// Returns true when the image, GIF frame, size or restore changed so the view repaints.
    pub(super) fn poll(tx: &mut rune::Tx, visible: bool) -> bool {
        if !visible {
            if ARMED_DUE.with(|a| a.replace(None)).is_some() {
                tx.cancel_wake(WORDMARK_WAKE_KEY);
            }
            return false;
        }
        let now = tx.clock();
        let mut changed = false;
        let mut interval_ms: Option<f64> = None;
        match read_meta() {
            None => {
                let had = LAST_VERSION.with(|v| {
                    let prev = v.replace(0);
                    IMAGE.with(|c| {
                        let mut slot = c.borrow_mut();
                        let some = slot.is_some();
                        if prev != 0 || some {
                            *slot = None;
                            true
                        } else {
                            false
                        }
                    })
                });
                if had {
                    changed = true;
                }
            }
            Some(m) => {
                let stale = m.version != LAST_VERSION.with(|v| v.get()) || IMAGE.with(|c| c.borrow().is_none());
                if stale && let Some((img, version)) = fetch() {
                    IMAGE.with(|c| *c.borrow_mut() = Some(img));
                    LAST_VERSION.with(|v| v.set(version));
                    changed = true;
                }
                if m.loading {
                    interval_ms = Some(LOADING_POLL_MS);
                } else if m.animated {
                    let d = m.interval.clamp(16.0, 1000.0);
                    interval_ms = Some(d);
                }
            }
        }
        if changed {
            REVISION.with(|r| r.set(r.get().wrapping_add(1)));
        }
        let due = interval_ms.map(|ms| now + ms / 1000.0);
        let prev = ARMED_DUE.with(|a| a.get());
        match (due, prev) {
            (Some(d), Some(p)) if p > now + 0.001 && p <= d + 0.01 => {}
            (Some(d), _) => {
                tx.wake_at_key(WORDMARK_WAKE_KEY, d.max(now + 0.008));
                ARMED_DUE.with(|a| a.set(Some(d)));
            }
            (None, Some(_)) => {
                tx.cancel_wake(WORDMARK_WAKE_KEY);
                ARMED_DUE.with(|a| a.set(None));
            }
            (None, None) => {}
        }
        changed
    }
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn poll(s: &mut App, tx: &mut Tx) -> bool {
    use std::cell::Cell;
    use wasm_bindgen::{JsCast as _, JsValue};

    thread_local! {
        static LAST: Cell<Option<bool>> = const { Cell::new(None) };
        static LAST_RECT: Cell<Option<(i32, i32, i32, i32)>> = const { Cell::new(None) };
    }

    // The page wallpaper layer behind the canvas (`OcWallpaper.isActive()`).
    let wallpaper = wallpaper::poll();

    // Custom Send / Stop icons (image or animated GIF) from `OcDecor`.
    let action = session_view::composer::action_icon::poll(tx);
    if action {
        if let Some(slot) = s.kernel.slots.try_untracked(&crate::view::COMPOSER_EDITOR_REGION) {
            for region in [&slot.submit_region, &slot.draft_submit_region] {
                if region.is_mounted() {
                    tx.invalidate_region(region.token());
                }
            }
        }
    }

    let visible = matches!(*rune::Tracked::untracked(&s.route), crate::Route::Draft(_)) && !s.settings_open();

    // The logo sticker painted natively inside the new-session wordmark (`egg::view::wordmark`).
    let logo_changed = logo::poll(tx, visible);
    // The custom wordmark image replacing the built-in vector wordmark there.
    let wordmark_changed = wordmark_bridge::poll(tx, visible);

    // Wordmark box on screen (from the last layout pass), so the 꾸미기 drag overlay can anchor
    // the logo sticker onto the same rectangle.
    let rect = WORDMARK_RECT.with(|c| c.get());
    let rect_q =
        rect.map(|r| (r[0].round() as i32, r[1].round() as i32, r[2].round() as i32, r[3].round() as i32));
    let visible_changed = LAST.with(|last| last.replace(Some(visible))) != Some(visible);
    let rect_changed = LAST_RECT.with(|last| last.replace(rect_q)) != rect_q;
    if visible_changed || rect_changed {
        let win = js_sys::global();
        let state = js_sys::Object::new();
        let _ = js_sys::Reflect::set(&state, &JsValue::from_str("visible"), &JsValue::from_bool(visible));
        let [x, y, w, h] = rect.unwrap_or([0.0; 4]);
        let _ = js_sys::Reflect::set(&state, &JsValue::from_str("x"), &JsValue::from_f64(f64::from(x)));
        let _ = js_sys::Reflect::set(&state, &JsValue::from_str("y"), &JsValue::from_f64(f64::from(y)));
        let _ = js_sys::Reflect::set(&state, &JsValue::from_str("w"), &JsValue::from_f64(f64::from(w)));
        let _ = js_sys::Reflect::set(&state, &JsValue::from_str("h"), &JsValue::from_f64(f64::from(h)));
        let _ = js_sys::Reflect::set(&win, &JsValue::from_str("OcWordmarkState"), &state);
        // Apply now rather than on the sticker layer's 500 ms timer.
        if let Ok(decor) = js_sys::Reflect::get(&win, &JsValue::from_str("OcDecor"))
            && let Ok(render) = js_sys::Reflect::get(&decor, &JsValue::from_str("renderLayers"))
            && let Ok(render) = render.dyn_into::<js_sys::Function>()
        {
            let _ = render.call0(&decor);
        }
    }
    action || wallpaper || logo_changed || wordmark_changed
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn poll(_s: &mut App, _tx: &mut Tx) -> bool {
    false
}
