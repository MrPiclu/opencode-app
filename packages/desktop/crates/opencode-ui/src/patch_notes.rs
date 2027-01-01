//! RanaCode patch notes: the single source of truth ([`SUMMARY`]) and the one visual list
//! ([`panel`]) shared by the Settings rail's `패치노트` button and the Home / new-session hint's
//! `패치노트` button.
//!
//! Every line of [`SUMMARY`] is `MM-DD HH:MM · description`, newest first. The first entry
//! carries the accent `최신` badge; each entry shows its date/time as a badge above the
//! description, and entries are separated by a hairline divider with roomy padding. Only palette
//! tokens are used, so dark, light and wallpaper (boosted ink) modes keep their contrast.

use rune::{El, TextStyle, col, row, text};

use crate::palette::{Elevate as _, Pal};
use crate::popover;
use crate::scroller::{self, Bar};

/// Every RanaCode change, newest first. Prepend one line to this single string literal for each
/// change (`MM-DD HH:MM · description`); both the Settings and the session patch notes read it.
pub const SUMMARY: &str = "01-01 14:15 · 워드마크 맞춤 모드(채우기·중앙·늘이기) 및 멀티 스티커(클릭 선택·하이라이트·드래그) 추가\n01-01 13:50 · 세션 openCode 워드마크 로고 커스텀 교체(이미지·GIF) 추가\n01-01 13:45 · 설정·세션 패치노트 원본·시각화 UI 동기화\n01-01 13:43 · 드래그 중 로고 스티커 중복(2개) 표시 버그 수정\n01-01 13:40 · 패치노트 버전 목록 시각화 개선(날짜 배지·구분선·최신 태그)\n01-01 13:20 · 로고 스티커를 로고 레이어(네이티브)로 옮겨 팝업 위·로딩 중 노출 수정 + 파일 관리자에서 보기 + ↻ UI 업데이트(핫 리로드)\n01-01 12:56 · 입력창 위 그라데이션 막대 제거·배경화면 위 글자 대비 보강(다크·라이트)\n01-01 12:25 · 배경화면 채팅창 뒤 레이어로 변경(글자·버블·사진 선명화)·GIF·동영상 배경 지원\n01-01 11:48 · 권한 요청 알림 한 번 허용/거부 버튼·소리·진동(notify-actions.patch)\n01-01 11:28 · 보내기/정지 버튼 커스텀 이미지·GIF(Rust 네이티브) 추가\n01-01 11:02 · 웹 알림 권한 요청·silent 해제(notify.patch)\n01-01 10:53 · 새 세션 로고 화면 판별(decor.poll) 추가\n01-01 10:22 · 프롬프트 '+' 버튼 네이티브 Rust 아이콘 교체 적용(오버레이 제거)\n01-01 10:19 · 세션 탭 아이콘 변경 메뉴·슬롯 제거\n01-01 09:59 · 상단 세션 탭 우클릭 '아이콘 변경' 수정·로고 스티커 노출 수정·패널 여백 조정\n01-01 09:26 · 세션 탭 우클릭 메뉴 > 이름 바꾸기 아래 '아이콘 변경' 추가\n01-01 09:16 · 설정>모양에 꾸미기 버튼 켜기/끄기·GIF 지원·RanaCode 리네이밍\n01-01 09:08 · 꾸미기(로고 스티커·+버튼·세션 탭 아이콘) 추가\n12-31 15:59 · 배경화면 여러 장 추가·꾹 눌러 순서 변경·투명도 슬라이더\n12-31 15:47 · 패치노트에 커밋 시각 기록 추가\n12-31 15:27 · 모양 > Theme and fonts 배경화면 선택/초기화 추가\n12-31 15:02 · 설정 하단 패치노트 토스트 버튼 이동\n12-31 14:12 · 브라우저용 OcApp 타이머 저장 폴백 추가\n12-31 12:13 · 서버 자동 종료 타이머 버튼 및 홈 패치노트 추가";

/// One parsed patch-note entry: `when` is the leading `MM-DD HH:MM` badge, `body` the rest.
pub struct Entry<'a> {
    pub when: &'a str,
    pub body: &'a str,
}

/// Parses [`SUMMARY`] into its entries, newest first.
pub fn entries() -> Vec<Entry<'static>> {
    SUMMARY
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            if line.is_empty() {
                return None;
            }
            let (when, body) = match line.split_once(" · ") {
                Some((a, b)) => (a.trim(), b.trim()),
                None => match line.split_once('·') {
                    Some((a, b)) => (a.trim(), b.trim()),
                    None => ("", line),
                },
            };
            Some(Entry { when, body })
        })
        .collect()
}

const WIDTH: f32 = 340.0;
const LIST_MAX_H: f32 = 360.0;

const TITLE: TextStyle = TextStyle::new(14.0, 600.0).lh(20.0).tracking(-0.1);
const COUNT: TextStyle = TextStyle::new(11.0, 500.0).lh(16.0).features("\"tnum\"");
const DATE: TextStyle = TextStyle::new(11.0, 530.0).lh(16.0).tracking(0.01).features("\"tnum\"");
const LATEST: TextStyle = TextStyle::new(10.5, 640.0).lh(14.0).tracking(0.02);
const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(19.0).tracking(-0.04);

/// The shared patch notes popover surface: header, then a scrollable list of version entries.
/// Each entry has its `MM-DD HH:MM` badge (plus the accent `최신` badge on the newest one), the
/// description under it, and a hairline divider with 11 pt vertical padding between entries.
pub fn panel<H: 'static>(p: &Pal, key: &'static str) -> El {
    let items = entries();
    let head = row()
        .key("patch-notes-head")
        .w_full()
        .px(14.0)
        .pt(12.0)
        .pb(10.0)
        .gap(8.0)
        .center_y()
        .child(text("패치노트".to_owned()).font(TITLE).color(p.text).grow(1.0).shrink().min_w(0.0).truncate())
        .child(text(format!("RanaCode · {}건", items.len())).font(COUNT).color(p.faint).shrink());

    let mut list = col().key("patch-notes-list").w_full();
    for (i, e) in items.iter().enumerate() {
        if i > 0 {
            list = list.child(
                el_with_divider(p, format!("patch-notes-divider-{i}")),
            );
        }
        let mut meta = row().key("patch-notes-meta").w_full().gap(6.0).center_y();
        if !e.when.is_empty() {
            meta = meta.child(
                row()
                    .key("patch-notes-when")
                    .h(20.0)
                    .px(7.0)
                    .center_y()
                    .radius(4.0)
                    .fill(p.layer2)
                    .box_shadow(Pal::ring_in(p.border_muted))
                    .child(text(e.when.to_owned()).font(DATE).color(p.muted)),
            );
        }
        if i == 0 {
            meta = meta.child(
                row()
                    .key("patch-notes-latest")
                    .h(20.0)
                    .px(7.0)
                    .center_y()
                    .radius(4.0)
                    .fill(p.bg_accent)
                    .child(text("최신".to_owned()).font(LATEST).color(p.on_fill)),
            );
        }
        list = list.child(
            col()
                .key(format!("patch-notes-item-{i}"))
                .w_full()
                .px(14.0)
                .py(11.0)
                .gap(6.0)
                .child(meta)
                .child(
                    text(e.body.to_owned())
                        .font(BODY)
                        .color(if i == 0 { p.text } else { p.muted })
                        .wrap_anywhere()
                        .w_full(),
                ),
        );
    }

    let scrolled = scroller::scroller("patch-notes-scroll")
        .bar(Bar::MenuScroll)
        .build::<H>(p, col().w_full().shrink().min_h(0.0).max_h(LIST_MAX_H), list);
    let inner = col()
        .key("patch-notes-inner")
        .w_full()
        .shrink()
        .min_h(0.0)
        .clip_rounded(10.0)
        .child(head)
        .child(popover::divider(p, "patch-notes-head-divider"))
        .child(scrolled);

    col()
        .key(key)
        .role("dialog")
        .label_static("패치노트")
        .w(WIDTH)
        .radius(10.0)
        .fill(p.layer1)
        .elevate(p.floating)
        .transition(rune::Transition::none())
        .motion(rune::Spring::NONE)
        .instant_changes()
        .on_press(|_: &mut H| {})
        .child(inner)
}

/// A full-width 1 px hairline inset 14 pt from the card's sides, the separator between entries.
fn el_with_divider(p: &Pal, key: String) -> El {
    rune::el()
        .key(key)
        .w_full()
        .px(14.0)
        .child(popover::divider(p, "rule"))
}
