//! Desktop host adapter for `opencode-feature-egg` (`features/egg`).
//!
//! On `wasm32`, the 3D `wgpu` pin board, Brick Breaker game, and Web Audio synth are omitted to
//! keep `app_bg.wasm` lean; only the static new-session wordmark and a zero-sized `EGG` slot
//! remain so `view::draft` and `view::mod` work identically without `opencode-feature-egg`.

use opencode_kernel::Slot;

pub(crate) static EGG: Slot<Egg> = Slot::new();

const WORDMARK_COUNTER_BIT: u8 = 0x80;

const fn wordmark_entry(x: u8, y: u8, w: u8, h: u8, counter: bool) -> [u8; 4] {
    assert!(h < WORDMARK_COUNTER_BIT);
    [x, y, w, if counter { h | WORDMARK_COUNTER_BIT } else { h }]
}

/// Shared 40-rect `234×42` OpenCode wordmark in `[x, y, w, h | counter_bit]` layout (`160 B`),
/// pinned in `.rodata` for the `wasm32` draft wordmark and `connect_screen` (which lives in the
/// lazy `connect_servers` split chunk).
pub(crate) static WORDMARK_RECTS: [[u8; 4]; 40] = [
    wordmark_entry(0, 6, 24, 6, false), wordmark_entry(0, 12, 6, 24, false), wordmark_entry(18, 12, 6, 24, false), wordmark_entry(6, 30, 12, 6, false), wordmark_entry(6, 18, 12, 12, true),
    wordmark_entry(30, 6, 24, 6, false), wordmark_entry(30, 12, 6, 30, false), wordmark_entry(48, 12, 6, 24, false), wordmark_entry(36, 30, 12, 6, false), wordmark_entry(36, 18, 12, 12, true),
    wordmark_entry(60, 6, 24, 6, false), wordmark_entry(60, 12, 6, 24, false), wordmark_entry(78, 12, 6, 12, false), wordmark_entry(66, 18, 12, 6, false), wordmark_entry(66, 30, 18, 6, false), wordmark_entry(66, 24, 18, 6, true),
    wordmark_entry(90, 6, 18, 6, false), wordmark_entry(90, 12, 6, 24, false), wordmark_entry(108, 12, 6, 24, false), wordmark_entry(96, 18, 12, 18, true),
    wordmark_entry(120, 6, 24, 6, false), wordmark_entry(120, 12, 6, 18, false), wordmark_entry(120, 30, 24, 6, false), wordmark_entry(126, 18, 18, 12, true),
    wordmark_entry(150, 6, 24, 6, false), wordmark_entry(150, 12, 6, 24, false), wordmark_entry(168, 12, 6, 24, false), wordmark_entry(156, 30, 12, 6, false), wordmark_entry(156, 18, 12, 12, true),
    wordmark_entry(180, 6, 18, 6, false), wordmark_entry(198, 0, 6, 36, false), wordmark_entry(180, 12, 6, 24, false), wordmark_entry(186, 30, 12, 6, false), wordmark_entry(186, 18, 12, 12, true),
    wordmark_entry(210, 6, 24, 6, false), wordmark_entry(210, 12, 6, 24, false), wordmark_entry(228, 12, 6, 12, false), wordmark_entry(216, 18, 12, 6, false), wordmark_entry(216, 30, 18, 6, false), wordmark_entry(216, 24, 18, 6, true),
];

/// Unpacks one [`WORDMARK_RECTS`] entry into `(x, y, w, h, counter)` in `234×42` units.
#[inline]
pub(crate) fn wordmark_rect([x, y, w, h]: [u8; 4]) -> (f32, f32, f32, f32, bool) {
    (f32::from(x), f32::from(y), f32::from(w), f32::from(h & !WORDMARK_COUNTER_BIT), (h & WORDMARK_COUNTER_BIT) != 0)
}

#[cfg(not(target_arch = "wasm32"))]
mod native {
    pub use opencode_feature_egg::*;

    use opencode_kernel::{CommandEntry, Feature, KernelBuilder};

    use super::EGG;
    use crate::{App, Route};

    impl opencode_feature_egg::EggHost for App {
        fn egg(&self) -> &Egg {
            // Untracked: egg frames step and draw without the view running; `egg::poll` says when
            // the view must rebuild.
            self.kernel.slots.untracked(&EGG)
        }

        fn egg_mut(&mut self) -> &mut Egg {
            self.kernel.slots.get_mut(&EGG)
        }

        fn is_draft_route(&self) -> bool {
            matches!(&*self.route, Route::Draft(_))
        }

        fn interface_sounds(&self) -> bool {
            self.settings.sounds.interface
        }

        fn focus_composer(&mut self) {
            self.composer.focused = true;
        }

        fn is_gpu_renderer(&self) -> bool {
            self.active_renderer().is_gpu()
        }
    }

    /// Kernel feature registration for the new-session Easter egg.
    pub struct EggFeature;

    impl Feature<App> for EggFeature {
        fn id(&self) -> &'static str {
            "feature.egg"
        }

        fn register(&self, builder: &mut KernelBuilder<App>) {
            builder.register_slot(&EGG);
            builder.add_command(
                CommandEntry::from_key(
                    "egg.play",
                    opencode_i18n::key!("rune.egg.play"),
                    crate::commands::order::EGG_PLAY,
                    |s, tx| run_play_command(s, tx),
                )
                .when(|s| can_play_command(s)),
            );
            builder.schedule(crate::tick::stage::INGEST_LOCAL, "egg.poll", |s, now, tx| {
                poll(s, now, tx)
            });
            builder.add_visibility("egg.visibility", |s, shown, tx| visibility(s, shown, tx));
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub use native::*;

#[cfg(target_arch = "wasm32")]
mod web {
    use opencode_kernel::{Feature, KernelBuilder};

    use super::EGG;
    use crate::App;

    #[derive(Default)]
    pub struct Egg;

    /// Kernel feature registration for the no-op browser wordmark slot.
    pub struct EggFeature;

    impl Feature<App> for EggFeature {
        fn id(&self) -> &'static str {
            "feature.egg"
        }

        fn register(&self, builder: &mut KernelBuilder<App>) {
            builder.register_slot(&EGG);
        }
    }

    pub mod view {
        use opencode_ui::palette::Pal;
        use rune::{El, el, row};

        use super::super::{WORDMARK_RECTS, wordmark_rect};
        use crate::App;

        /// The flat new-session OpenCode wordmark (`new-session/view.tsx:105-113`,
        /// `features/egg/src/view.rs`), without the interactive Easter egg.
        pub fn wordmark(_s: &App, p: &Pal, width: f32, top: Option<f32>, _dark: bool) -> El {
            let width = f64::from(if width > 0.0 { width } else { 1280.0 });
            let span = 0.8 * (width - 48.0).min(720.0);
            let content = (width - 48.0).min(880.0);
            let bx = 24.0 + (width - 48.0 - content) / 2.0 + (content - span) / 2.0;
            let by = f64::from(top.unwrap_or(0.0));
            let bw = span;
            let bh = span * 42.0 / 234.0;
            let pitch = (bw / 78.0).round().max(3.0);
            let sx = (bx + (bw - pitch * 78.0) / 2.0).round();
            let sy = (by + (bh - pitch * 14.0) / 2.0).round();
            let k = (pitch / 3.0) as f32;
            let at = [(sx - bx) as f32, (sy - by) as f32];
            let (stem, weak) = letter_colors(p);
            let (stem, weak) = (stem.alpha(stem.a * 0.16), weak.alpha(weak.a * 0.16));
            let still = logo_at(k, stem, weak).key("wordmark").absolute(at[0], at[1]);
            let (bw32, bh32) = (bw as f32, bh as f32);
            let mut boxed = el().key("wordmark-box").w(bw32).h(bh32).instant_changes();
            // A custom wordmark image/GIF (`OcDecor` wordmark slot) replaces the built-in vector
            // `openCode` logo in place; clearing it restores the vector path immediately. Its fit
            // mode decides how it fills the wordmark box (see `decor::WordmarkFit`).
            if let Some(wm) = crate::view::decor::wordmark_image() {
                use crate::view::decor::WordmarkFit;
                let sw = (wm.size / 100.0).max(0.05);
                let sh = (wm.height / 100.0).max(0.05);
                let iw = wm.w.max(1.0);
                let ih = wm.h.max(1.0);
                let aw = (bw32 * sw).max(1.0);
                let ah = (bh32 * sh).max(1.0);
                match wm.fit {
                    // 맞춤: scale to fit inside the allowed box, aspect kept.
                    WordmarkFit::Contain => {
                        let scale = (aw / iw).min(ah / ih);
                        let (dw, dh) = ((iw * scale).max(1.0), (ih * scale).max(1.0));
                        boxed = boxed.child(wordmark_frame(&wm.pixels, (bw32 - dw) / 2.0, (bh32 - dh) / 2.0, dw, dh));
                    }
                    // 채우기: fill the allowed box, aspect kept, the overflow cropped to that box.
                    WordmarkFit::Cover => {
                        let scale = (aw / iw).max(ah / ih);
                        let (dw, dh) = ((iw * scale).max(1.0), (ih * scale).max(1.0));
                        boxed = boxed.child(
                            el().key("wordmark-custom")
                                .absolute((bw32 - aw) / 2.0, (bh32 - ah) / 2.0)
                                .size(aw, ah)
                                .clip_rounded(0.0)
                                .child(
                                    el().key("wordmark-custom-img")
                                        .absolute((aw - dw) / 2.0, (ah - dh) / 2.0)
                                        .size(dw, dh)
                                        .pixels_fit(&wm.pixels, rune::SurfaceFit::Fill)
                                        .a11y_hidden(),
                                ),
                        );
                    }
                    // 늘이기: stretch to exactly the allowed box.
                    WordmarkFit::Fill => {
                        boxed = boxed.child(wordmark_frame(&wm.pixels, (bw32 - aw) / 2.0, (bh32 - ah) / 2.0, aw, ah));
                    }
                    // 원본: centred at the baked frame's own size, scaled by the size percentages.
                    WordmarkFit::Center => {
                        let (dw, dh) = ((iw * sw).max(1.0), (ih * sh).max(1.0));
                        boxed = boxed.child(wordmark_frame(&wm.pixels, (bw32 - dw) / 2.0, (bh32 - dh) / 2.0, dw, dh));
                    }
                    // 가로 꽉: the whole box width, height by aspect.
                    WordmarkFit::Width => {
                        let dw = aw;
                        let dh = (aw * ih / iw).max(1.0);
                        boxed = boxed.child(wordmark_frame(&wm.pixels, (bw32 - dw) / 2.0, (bh32 - dh) / 2.0, dw, dh));
                    }
                    // 세로 꽉: the whole box height, width by aspect.
                    WordmarkFit::Height => {
                        let dh = ah;
                        let dw = (ah * iw / ih).max(1.0);
                        boxed = boxed.child(wordmark_frame(&wm.pixels, (bw32 - dw) / 2.0, (bh32 - dh) / 2.0, dw, dh));
                    }
                }
            } else {
                boxed = boxed.child(still);
            }
            // The page's logo stickers (`OcDecor` in boot.js) are painted here, inside the
            // wordmark box, bottom to top: they scale and move with the logo, sit under popups
            // and menus, and never appear while the page is still booting (no DOM overlay above
            // the canvas). The sticker selected in the 꾸미기 panel gets a blue highlight border.
            if let Some(list) = crate::view::decor::stickers() {
                let mut sel: Option<(f32, f32, f32)> = None;
                for st in list.iter() {
                    let cx = (st.x / 100.0) * bw32;
                    let cy = (st.y / 100.0) * bh32;
                    let (sx, sy) = (cx - st.side / 2.0, cy - st.side / 2.0);
                    if st.selected {
                        sel = Some((sx, sy, st.side));
                    }
                    boxed = boxed.child(
                        el().key(format!("wordmark-sticker-{}", st.id))
                            .absolute(sx, sy)
                            .size(st.side, st.side)
                            .pixels_fit(st.pixels.as_ref(), rune::SurfaceFit::Fill)
                            .a11y_hidden(),
                    );
                }
                // The selected sticker's highlight (only while the 꾸미기 panel is open or drag
                // mode is on): a blue border drawn after every sticker, so it stays visible
                // even over an opaque square image.
                if let Some((sx, sy, side)) = sel {
                    let highlight = rune::color::hex("#60a5fa").unwrap_or(rune::Color::BLACK);
                    boxed = boxed.child(
                        el().key("wordmark-sticker-highlight")
                            .absolute(sx - 2.0, sy - 2.0)
                            .size(side + 4.0, side + 4.0)
                            .radius(6.0)
                            .border(2.0, highlight)
                            .a11y_hidden(),
                    );
                }
            }
            // Report the wordmark box to the page (from the previous layout pass) so the sticker
            // hit pad anchors to the same rectangle in CSS pixels.
            let rect = rune::memo::window_layout_with("wordmark-box", |r| [r[0], r[1], r[2], r[3]]);
            crate::view::decor::set_wordmark_rect(rect);
            row().key("wordmark-row").w_full().justify_center().child(boxed)
        }

        /// A baked custom-wordmark frame drawn at `(x, y)` with `w × h` points.
        fn wordmark_frame(px: &rune::Pixels, x: f32, y: f32, w: f32, h: f32) -> El {
            el().key("wordmark-custom")
                .absolute(x, y)
                .size(w, h)
                .pixels_fit(px, rune::SurfaceFit::Fill)
                .a11y_hidden()
        }

        fn logo_at(k: f32, stem: rune::Color, weak: rune::Color) -> El {
            let mut logo = el().size(78.0 * 3.0 * k, 14.0 * 3.0 * k).dir(rune::Direction::Ltr);
            for &packed in &WORDMARK_RECTS {
                let (x, y, w, h, counter) = wordmark_rect(packed);
                logo = logo.child(
                    el().absolute(x * k, y * k).size(w * k, h * k).fill(if counter { weak } else { stem }),
                );
            }
            logo
        }

        fn letter_colors(p: &Pal) -> (rune::Color, rune::Color) {
            let hex = |h: &str| rune::color::hex(h).unwrap_or(rune::Color::BLACK);
            match (p.theme, p.dark) {
                (0, true) => (hex("#7e7e7e"), hex("#343434")),
                (0, false) => (hex("#8f8f8f"), hex("#8f8f8f").alpha(0.3)),
                (_, _) => (p.standard.icon, p.standard.icon.alpha(0.3)),
            }
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use web::*;
