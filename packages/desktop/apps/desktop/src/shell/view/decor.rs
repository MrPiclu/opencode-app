//! Tells the web page's sticker layer (`OcDecor` in `apps/web/boot.js`) whether the
//! new-session wordmark is on screen, so the logo sticker leaves with it. Also drives the
//! custom composer Send / Stop button icons (`session_view::composer::action_icon`): their
//! animated GIF frames refresh here, and the retained composer submit regions are invalidated
//! so a new frame or a cleared icon paints there too. Finally it reads the page's wallpaper
//! layer state (`OcWallpaper.isActive()`): while a wallpaper (photo, GIF or looping video) is
//! shown behind the canvas, the shell keeps its ground fills transparent (see
//! [`wallpaper_active`] and `palette_sync`), so bubbles, text and attached photos stay opaque
//! on top of it.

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

#[cfg(target_arch = "wasm32")]
pub(crate) fn poll(s: &mut App, tx: &mut Tx) -> bool {
    use std::cell::Cell;
    use wasm_bindgen::{JsCast as _, JsValue};

    thread_local! {
        static LAST: Cell<Option<bool>> = const { Cell::new(None) };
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
    if LAST.with(|last| last.replace(Some(visible))) == Some(visible) {
        return action || wallpaper;
    }
    let win = js_sys::global();
    let state = js_sys::Object::new();
    let _ = js_sys::Reflect::set(&state, &JsValue::from_str("visible"), &JsValue::from_bool(visible));
    let _ = js_sys::Reflect::set(&win, &JsValue::from_str("OcWordmarkState"), &state);
    // Apply now rather than on the sticker layer's 500 ms timer.
    if let Ok(decor) = js_sys::Reflect::get(&win, &JsValue::from_str("OcDecor"))
        && let Ok(render) = js_sys::Reflect::get(&decor, &JsValue::from_str("renderLayers"))
        && let Ok(render) = render.dyn_into::<js_sys::Function>()
    {
        let _ = render.call0(&decor);
    }
    action || wallpaper
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn poll(_s: &mut App, _tx: &mut Tx) -> bool {
    false
}
