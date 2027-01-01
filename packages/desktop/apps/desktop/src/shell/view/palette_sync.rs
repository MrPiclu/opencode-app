//! Per-window palette, contrast, readability, accessibility, and `RenderTier` thread-local sync
//! shared between `view::app` and isolated `RetainedRegion` builders.

use rune::Cx;

use crate::App;
use crate::palette::{Pal, pal};

/// Active shared palette paired with RAII guards restoring the thread-local `RenderTier` and
/// (for isolated `RetainedRegion` splices) the prior thread-local `a11y_active` flag.
#[must_use]
pub(crate) struct WindowPalette {
    pal: std::sync::Arc<Pal>,
    _render_tier: opencode_ui::style::RenderTierGuard,
    _system_accent: opencode_ui::SystemAccentGuard,
    _pal_scope: crate::palette::PalGuard,
    prev_a11y_active: Option<bool>,
}

impl Drop for WindowPalette {
    fn drop(&mut self) {
        if let Some(prev) = self.prev_a11y_active {
            opencode_ui::style::set_a11y_active(prev);
        }
    }
}

impl WindowPalette {
    /// Retained-safe counterpart to [`sync_window_palette`]: syncs per-window DPI, theme,
    /// contrast, readability, reduced motion, `RenderTier`, and this window's latched
    /// `a11y_active` flag without calling `cx.a11y_active()`, so isolated `RetainedRegion`
    /// splices stay window-isolated in multi-window runs and never trip
    /// `RetainedFallbackReason::WindowSettingsChanged`.
    pub(crate) fn sync_retained(s: &App, cx: &Cx<App>) -> Self {
        sync_retained_window_palette(s, cx)
    }
}

impl std::ops::Deref for WindowPalette {
    type Target = Pal;
    #[inline]
    fn deref(&self) -> &Pal { &self.pal }
}

/// Syncs per-window DPI, active theme, system contrast, readability, and accessibility
/// thread-locals for `cx` in root `view::app()`, latching this window's `a11y_active` flag for
/// subsequent isolated `RetainedRegion` splices, and returns the active shared palette with a
/// scoped `RenderTierGuard`.
pub(crate) fn sync_window_palette(s: &App, cx: &Cx<App>) -> WindowPalette {
    let a11y_active = cx.a11y_active();
    // Subscribe the root view so OS screen-reader toggles (e.g. `SPI_GETSCREENREADER`) trigger a
    // redraw immediately and let `speech::poll` refresh `speech::screen_reader`.
    let _ = cx.system_screen_reader();
    if let Some(slot) = s.kernel.slots.try_untracked(&crate::shell::perf::PERF) {
        slot.a11y_active.set(a11y_active);
    }
    opencode_ui::style::set_a11y_active(a11y_active);
    sync_window_palette_inner(s, cx, None)
}

/// Lifts (dark mode) or deepens (light mode) ink `c` by `t` of its remaining headroom toward
/// the reading extreme, scaling the linear channels together so hue and saturation survive:
/// greys simply get whiter / darker, while accent and status colours stay recognisably green,
/// red or blue instead of washing out to pastel. Alpha is firmed up by the same `t`, since copy
/// drawn straight over a wallpaper needs solid ink.
fn wallpaper_ink(c: rune::Color, dark: bool, t: f32) -> rune::Color {
    let lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    let target = if dark { lum + (1.0 - lum) * t } else { lum * (1.0 - t) };
    let peak = c.r.max(c.g).max(c.b).max(1e-4);
    // Never scale past the brightest channel reaching 1.0 (that would clip and shift the hue).
    let scale = if lum > 1e-4 { (target / lum).min(1.0 / peak) } else { 1.0 };
    rune::Color {
        r: (c.r * scale).min(1.0),
        g: (c.g * scale).min(1.0),
        b: (c.b * scale).min(1.0),
        a: c.a + (1.0 - c.a) * t,
    }
}

/// The palette with a wallpaper showing behind the canvas: the ground colors (`bg_deep`,
/// `bg_base`) go transparent so every fill that paints the app's background disappears and the
/// page's wallpaper layer shows through, while surfaces (`layer1`–`layer3`, bubbles, cards,
/// menus, images) keep their opaque fills. On top of the art, the ink (body text, muted/faint
/// metadata, icons, accent and status copy) is lifted brighter in dark mode / deepened darker
/// in light mode with a firmer alpha so it stays crisp over busy wallpapers. Returns `base`
/// itself when the ground is already transparent.
fn wallpaper_palette(base: &std::sync::Arc<Pal>) -> std::sync::Arc<Pal> {
    if base.bg_deep.a <= 0.0 && base.bg_base.a <= 0.0 {
        return std::sync::Arc::clone(base);
    }
    let mut p = **base;
    p.bg_deep = p.bg_deep.alpha(0.0);
    p.bg_base = p.bg_base.alpha(0.0);
    let dark = p.dark;
    // Default oc-2 theme, dark: text #fafafa → #fdfdfd, muted #aeaeae → #ebebeb, faint #808080
    // → #cdcdcd, icon #dbdbdb → #f0f0f0, icon_muted #808080 → #e5e5e5, icon_faint #5c5c5c → #cbcbcb,
    // success #6bd586 → #7cf49a, danger #f17471 → #ff7b78, warning #f2cf76 → #ffda7d.
    // Default oc-2 theme, light: text #161616 → #0c0c0c, muted #5c5c5c → #323232, faint #808080 →
    // #535353, icon #3a3a3a → #262626, icon_muted #808080 → #484848, icon_faint #aeaeae → #727272,
    // success #198b43 → #126e33, danger #b82d35 → #922228, warning #cb9f34 → #a17e27.
    let (text_t, muted_t, faint_t, icon_t, icon_muted_t, icon_faint_t) = if dark {
        (0.55, 0.70, 0.50, 0.55, 0.72, 0.55)
    } else {
        (0.55, 0.70, 0.60, 0.55, 0.70, 0.60)
    };
    let ink = |c: rune::Color, t: f32| wallpaper_ink(c, dark, t);
    p.text = ink(p.text, text_t);
    p.muted = ink(p.muted, muted_t);
    p.faint = ink(p.faint, faint_t);
    p.icon = ink(p.icon, icon_t);
    p.icon_muted = ink(p.icon_muted, icon_muted_t);
    p.icon_faint = ink(p.icon_faint, icon_faint_t);
    // The permission dock's v1 ink (`v1_text_base` / `v1_text_weak`) and accent/status copy that
    // can sit directly on the wallpaper (tool output labels, links, notices).
    p.v1_text_base = ink(p.v1_text_base, muted_t);
    p.v1_text_weak = ink(p.v1_text_weak, faint_t);
    p.accent = ink(p.accent, 0.30);
    p.info = ink(p.info, 0.40);
    p.warning = ink(p.warning, 0.40);
    p.success = ink(p.success, 0.40);
    p.danger = ink(p.danger, 0.40);
    std::sync::Arc::new(p)
}

/// Syncs per-window DPI, active theme, system contrast, readability, and this window's latched
/// `a11y_active` thread-local for `cx` inside isolated `RetainedRegion` builders without reading
/// `cx.a11y_active()` (which marks `a11y_read` and forces
/// `RetainedFallbackReason::WindowSettingsChanged`). Restores the prior thread-local
/// `a11y_active` value on drop so cross-window splices cannot leak accessibility state.
pub(crate) fn sync_retained_window_palette(s: &App, cx: &Cx<App>) -> WindowPalette {
    let prev_a11y = opencode_ui::style::a11y_active();
    let window_a11y = s
        .kernel
        .slots
        .try_untracked(&crate::shell::perf::PERF)
        .map_or(prev_a11y, |slot| slot.a11y_active.get());
    opencode_ui::style::set_a11y_active(window_a11y);
    sync_window_palette_inner(s, cx, Some(prev_a11y))
}

fn sync_window_palette_inner(
    s: &App,
    cx: &Cx<App>,
    prev_a11y_active: Option<bool>,
) -> WindowPalette {
    session_view::scroller::set_device_scale(cx.env().scale);
    opencode_ui::keycap::set_scale(cx.env().scale);
    // A system contrast theme paints the app in its colours alone, whatever theme is picked.
    match cx.system_contrast() {
        Some(c) => crate::themes::set_active(crate::themes::contrast(&c)),
        None => crate::themes::set_active(s.effective_theme_id()),
    }
    // macOS's Increase Contrast keeps the theme and draws its highlights as edges.
    crate::themes::set_raised_contrast(cx.system_increased_contrast());
    let dilated = matches!(s.settings.text_renderer.mode(), Some(rune::FontSmoothing::On | rune::FontSmoothing::Windfoil));
    opencode_ui::readability::set_frame(s.settings.readability(), dilated);
    opencode_ui::odometer::set_reduced_motion(s.effective_reduced_motion(cx.system_reduced_motion()));
    let _render_tier = opencode_ui::style::enter_render_tier(cx.render_tier());
    let _system_accent = opencode_ui::enter_system_accent(cx.core.system_accent);
    let base = pal(s.dark(cx));
    // A wallpaper showing behind the canvas (`OcWallpaper.isActive()` in `apps/web/boot.js`):
    // the shell's ground fills go transparent so the page layer behind the transparent canvas
    // shows through, while bubbles, text, attached photos and cards stay opaque on top of it.
    let resolved = if super::decor::wallpaper_active() { wallpaper_palette(&base) } else { base };
    let _pal_scope = crate::palette::enter(&resolved);
    WindowPalette { pal: resolved, _render_tier, _system_accent, _pal_scope, prev_a11y_active }
}
