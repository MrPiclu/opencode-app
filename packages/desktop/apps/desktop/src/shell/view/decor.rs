//! Tells the web page's sticker layer (`OcDecor` in `apps/web/boot.js`) whether the
//! new-session wordmark is on screen, so the logo sticker leaves with it.

use rune::Tx;

use crate::App;

#[cfg(target_arch = "wasm32")]
pub(crate) fn poll(s: &mut App, _tx: &mut Tx) -> bool {
    use std::cell::Cell;
    use wasm_bindgen::{JsCast as _, JsValue};

    thread_local! {
        static LAST: Cell<Option<bool>> = const { Cell::new(None) };
    }

    let visible = matches!(*rune::Tracked::untracked(&s.route), crate::Route::Draft(_)) && !s.settings_open();
    if LAST.with(|last| last.replace(Some(visible))) == Some(visible) {
        return false;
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
    false
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn poll(_s: &mut App, _tx: &mut Tx) -> bool {
    false
}
