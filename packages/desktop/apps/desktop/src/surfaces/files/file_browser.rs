//! "Reveal in the file manager" for a host app that wraps the web build (an Android shell):
//! the page can't open a file manager itself, so it asks `window.OcApp.openInFileBrowser(path)`.
//! A plain browser provides no such function, and the menu row stays away.

#[cfg(target_arch = "wasm32")]
fn bridge() -> Option<(wasm_bindgen::JsValue, js_sys::Function)> {
    use wasm_bindgen::{JsCast as _, JsValue};
    let app = js_sys::Reflect::get(&js_sys::global(), &JsValue::from_str("OcApp")).ok()?;
    if !app.is_object() {
        return None;
    }
    let open = js_sys::Reflect::get(&app, &JsValue::from_str("openInFileBrowser")).ok()?;
    Some((app, open.dyn_into::<js_sys::Function>().ok()?))
}

#[cfg(target_arch = "wasm32")]
pub(super) fn available() -> bool {
    bridge().is_some()
}

#[cfg(target_arch = "wasm32")]
pub(super) fn open(path: &str) {
    if let Some((app, open)) = bridge() {
        let _ = open.call1(&app, &wasm_bindgen::JsValue::from_str(path));
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) fn available() -> bool {
    false
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) fn open(_path: &str) {}
