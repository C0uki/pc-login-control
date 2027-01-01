//! 画面。状態は app.rs が持ち、ここは表示と入力だけを扱う。

use std::{sync::Arc, time::Instant};

use eframe::egui::{
    self, Align, Color32, CornerRadius, FontData, FontDefinitions, FontFamily, Key, Layout, Margin, RichText,
    Stroke, Ui, Vec2, ViewportCommand,
};

use crate::{
    api,
    app::{Busy, Shared, State},
    platform,
};

const BG: Color32 = Color32::from_rgb(0xf5, 0xf5, 0xf7);
const TEXT: Color32 = Color32::from_rgb(0x1d, 0x1d, 0x1f);
const SUBTEXT: Color32 = Color32::from_rgb(0x6e, 0x6e, 0x73);
const BORDER: Color32 = Color32::from_rgb(0xd2, 0xd2, 0xd7);
const PRIMARY: Color32 = Color32::from_rgb(0x00, 0x71, 0xe3);
const TINT: Color32 = Color32::from_rgb(0xe0, 0xee, 0xfc);
const ERROR: Color32 = Color32::from_rgb(0xc9, 0x27, 0x1d);
const ERROR_BG: Color32 = Color32::from_rgb(0xff, 0xe9, 0xe7);

const CARD_WIDTH: f32 = 380.0;

pub fn run(app: Shared) -> eframe::Result {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("PC Login Control")
            // 枠なしの普通の窓では、端の1ピクセルに後ろの画面が透ける
            .with_fullscreen(true)
            .with_decorations(false)
            .with_inner_size([1280.0, 800.0]),
        ..Default::default()
    };
    eframe::run_native(
        "PC Login Control",
        options,
        Box::new(move |cc| {
            set_style(&cc.egui_ctx);
            platform::attach(cc);
            app.start(cc.egui_ctx.clone());
            Ok(Box::new(View { app, input: Input::default() }))
        }),
    )
}

fn set_style(ctx: &egui::Context) {
    let mut fonts = FontDefinitions::default();
    if let Some((file, bytes)) = platform::font_files().iter().find_map(|f| Some((f, std::fs::read(f).ok()?))) {
        let mut font = FontData::from_owned(bytes);
        if file.ends_with("YuGothM.ttc") {
            // 游ゴシックは行の上に寄って表示されるため、中央に下げる
            font.tweak.y_offset_factor = 0.32;
        }
        fonts.font_data.insert("ja".into(), Arc::new(font));
        for family in [FontFamily::Proportional, FontFamily::Monospace] {
            fonts.families.entry(family).or_default().insert(0, "ja".into());
        }
    }
    ctx.set_fonts(fonts);
    ctx.set_theme(egui::Theme::Light);
    ctx.all_styles_mut(|style| {
        style.visuals.panel_fill = BG;
        style.visuals.override_text_color = Some(TEXT);
        style.spacing.item_spacing = Vec2::ZERO;
        style.interaction.selectable_labels = false;
        for w in [
            &mut style.visuals.widgets.inactive,
            &mut style.visuals.widgets.hovered,
            &mut style.visuals.widgets.active,
        ] {
            w.corner_radius = CornerRadius::same(12);
            w.bg_stroke = Stroke::new(1.0, BORDER);
        }
        style.visuals.selection.stroke = Stroke::new(2.0, PRIMARY);
    });
}

#[derive(Clone, Copy, Default, PartialEq)]
enum Page {
    #[default]
    Login,
    ResetOrg,
    Emergency,
}

#[derive(Default)]
struct Input {
    code: String,
    id: String,
    password: String,
    totp: String,
    page: Page,
    failures: u32,
    /// 前回どの画面だったか。変わったら最初の入力欄にカーソルを置く
    screen: Option<(bool, bool, Page)>,
    focus: bool,
}

impl Input {
    /// 処理中は欄が無効なので、終わるまで取っておく
    fn take_focus(&mut self, s: &State) -> bool {
        s.busy.is_none() && std::mem::take(&mut self.focus)
    }
}

struct View {
    app: Shared,
    input: Input,
}

impl eframe::App for View {
    fn ui(&mut self, ui: &mut Ui, _frame: &mut eframe::Frame) {
        let s = self.app.snapshot();
        let ctx = ui.ctx().clone();

        // 組織を設定したあとは、窓を閉じさせない
        if ctx.input(|i| i.viewport().close_requested()) && s.org.is_some() {
            ctx.send_viewport_cmd(ViewportCommand::CancelClose);
            if s.user.is_some() {
                platform::minimize();
            }
        }
        if let Some(t) = s.retry_at.filter(|t| *t > Instant::now()) {
            ctx.request_repaint_after(t - Instant::now());
        }

        let input = &mut self.input;
        if input.failures != s.failures {
            input.failures = s.failures;
            input.password.clear();
            input.totp.clear();
            input.focus = true;
        }
        let screen = (s.org.is_some(), s.user.is_some(), input.page);
        if input.screen != Some(screen) {
            *input = Input {
                screen: Some(screen),
                focus: true,
                page: if s.org.is_some() && s.user.is_none() { input.page } else { Page::Login },
                failures: input.failures,
                ..Input::default()
            };
        }

        egui::CentralPanel::default().show(ui, |ui| {
            if cfg!(feature = "test-build") {
                ui.vertical_centered(|ui| {
                    ui.add_space(12.0);
                    ui.label(RichText::new("テスト版：Ctrl + Alt + Shift + Q で終了できます").color(SUBTEXT).size(13.0));
                });
            }
            card(ui, |ui| match (&s.org, &s.user) {
                (None, _) => self.setup(ui, &s),
                (_, Some(_)) => self.session(ui, &s),
                (Some(_), None) if s.waiting.is_some() => self.waiting(ui, &s),
                (Some(_), None) if self.input.page == Page::ResetOrg => self.reset_org(ui, &s),
                (Some(_), None) if self.input.page == Page::Emergency => self.emergency(ui, &s),
                (Some(_), None) => self.login(ui, &s),
            });
        });
    }
}

impl View {
    fn setup(&mut self, ui: &mut Ui, s: &State) {
        heading(ui, "このPCの初期設定", "組織コードを入力してください。管理コンソールの「設定」に表示されています。入力は初回だけです。");
        messages(ui, s);
        let focus = self.input.take_focus(s);
        let enter = field(ui, "組織コード", &mut self.input.code, "例: K7QM-4XPD", Kind::Code, s.busy.is_none(), focus);
        if primary(ui, "設定してロック画面へ", s, Busy::Password) || enter {
            match self.input.code.trim() {
                "" => self.app.show_error(Some("組織コードを入力してください。")),
                code => self.app.set_org(code.to_owned()),
            }
        }
        if link(ui, "設定せずに閉じる", s) {
            ui.ctx().send_viewport_cmd(ViewportCommand::Close);
        }
    }

    fn login(&mut self, ui: &mut Ui, s: &State) {
        heading(ui, "ログインしてください", s.org.as_ref().map_or("", |o| &o.name));
        messages(ui, s);
        let on = s.busy.is_none();
        let focus = self.input.take_focus(s);
        let to_password = focus && !self.input.id.is_empty();
        let id_enter = field(ui, "ユーザーID", &mut self.input.id, "", Kind::Name, on, focus && !to_password);
        let enter = field(ui, "パスワード", &mut self.input.password, "", Kind::Password, on, to_password || id_enter);
        let id = self.input.id.trim().to_owned();
        if primary(ui, "ログイン", s, Busy::Password) || enter {
            if id.is_empty() {
                self.app.show_error(Some("ユーザーIDを入力してください。"));
            } else if self.input.password.is_empty() {
                self.app.show_error(Some("パスワードを入力してください。"));
            } else {
                self.app.login(id, self.input.password.clone());
            }
        } else if secondary(ui, "スマホで承認する（パスワード不要）", s, Busy::Approval) {
            if id.is_empty() {
                self.app.show_error(Some("先にユーザーIDを入力してください。"));
            } else {
                self.app.request_approval(id);
            }
        }
        if s.offline && s.has_emergency && link(ui, "ネットにつながらないとき：緊急解除コードを使う", s) {
            self.app.show_error(None);
            self.input.page = Page::Emergency;
        }
        if !s.managed && link(ui, "管理者の方：組織コードを変更", s) {
            self.app.show_error(None);
            self.input.page = Page::ResetOrg;
        }
    }

    fn waiting(&mut self, ui: &mut Ui, s: &State) {
        let Some(w) = &s.waiting else { return };
        heading(ui, "スマホで承認してください", &format!("{} さんのスマホに依頼を送りました", w.user_name));
        ui.add_space(20.0);
        egui::Frame::new().fill(BG).corner_radius(16).inner_margin(20).show(ui, |ui| {
            ui.vertical_centered(|ui| {
                ui.label(RichText::new("確認番号").color(SUBTEXT).size(14.0));
                ui.label(RichText::new(&w.match_code).size(84.0));
                ui.label(RichText::new("スマホに同じ番号が出ていれば「承認」を押します").color(SUBTEXT).size(14.0));
            });
        });
        ui.add_space(16.0);
        if button(ui, "やめる", false, true, false) {
            self.app.cancel_approval();
        }
    }

    fn emergency(&mut self, ui: &mut Ui, s: &State) {
        heading(ui, "緊急解除コードで開ける", "管理者が保管しているコードを入力してください。使った記録は、あとで管理者に送られます。");
        messages(ui, s);
        let focus = self.input.take_focus(s);
        let enter = field(ui, "緊急解除コード", &mut self.input.code, "例: ABCD-EFGH-2345-6789", Kind::Code, s.busy.is_none(), focus);
        if primary(ui, "ロックを開ける", s, Busy::Password) || enter {
            match self.input.code.trim() {
                "" => self.app.show_error(Some("緊急解除コードを入力してください。")),
                code => self.app.emergency(code.to_owned()),
            }
        }
        if link(ui, "戻る", s) {
            self.app.show_error(None);
            self.input.page = Page::Login;
        }
    }

    fn reset_org(&mut self, ui: &mut Ui, s: &State) {
        let name = s.org.as_ref().map_or("", |o| &o.name);
        heading(ui, "組織コードを変更", &format!("今の組織: {name}"));
        messages(ui, s);
        let on = s.busy.is_none();
        let focus = self.input.take_focus(s);
        let a = field(ui, "今の組織の管理者パスワード", &mut self.input.password, "", Kind::Password, on, focus);
        let b = field(ui, "認証コード（2段階認証を設定している場合だけ）", &mut self.input.totp, "6桁の数字", Kind::Code, on, false);
        if primary(ui, "変更へ進む", s, Busy::Password) || a || b {
            if self.input.password.is_empty() {
                self.app.show_error(Some("管理者パスワードを入力してください。"));
            } else {
                self.app.reset_org(self.input.password.clone(), self.input.totp.clone());
            }
        }
        if link(ui, "戻る", s) {
            self.app.show_error(None);
            self.input.page = Page::Login;
        }
    }

    fn session(&mut self, ui: &mut Ui, s: &State) {
        let Some(user) = &s.user else { return };
        if let Some(left) = s.warning {
            heading(ui, "まもなく自動でロックします", "使い続ける場合は、マウスかキーボードを操作してください。");
            ui.add_space(12.0);
            ui.vertical_centered(|ui| ui.label(RichText::new(format!("{left}秒")).size(64.0)));
            return;
        }
        let title = if user.emergency { "緊急解除で利用中".to_owned() } else { format!("{} さんが利用中", user.name) };
        heading(ui, &title, &elapsed(s));
        ui.add_space(20.0);
        if button(ui, "利用を終了する", true, true, false) {
            self.app.end("利用を終了しました。".into());
        }
        ui.add_space(12.0);
        if button(ui, "作業に戻る", false, true, false) {
            platform::minimize();
        }
        let auto = match user.auto_lock_minutes {
            0 => String::new(),
            m => format!("\n{m}分間操作がないと、自動でロックします。"),
        };
        ui.add_space(18.0);
        note(ui, &format!("席を離れるときは、必ず「利用を終了する」を押してください。開いているアプリやファイルは閉じません。{auto}"));
        ui.ctx().request_repaint_after(std::time::Duration::from_secs(30));
    }
}

fn elapsed(s: &State) -> String {
    match s.started_at.map_or(0, |t| t.elapsed().as_secs() / 60) {
        0 => "利用を始めたところです".into(),
        m if m < 60 => format!("利用を始めてから{m}分"),
        m => format!("利用を始めてから{}時間{}分", m / 60, m % 60),
    }
}

// ---------- 部品 ----------

/// 中央のカード。高さは内容で変わるため、前回の高さを使って上下の中央に置く
fn card(ui: &mut Ui, content: impl FnOnce(&mut Ui)) {
    let id = ui.scope_id().with("card-height");
    let height: f32 = ui.data(|d| d.get_temp(id)).unwrap_or(420.0);
    ui.vertical_centered(|ui| {
        ui.add_space(((ui.available_height() - height) / 2.0).max(8.0));
        let r = egui::Frame::new()
            .fill(Color32::WHITE)
            .stroke(Stroke::new(1.0, Color32::from_rgb(0xe6, 0xe6, 0xea)))
            .corner_radius(22)
            .inner_margin(Margin::symmetric(44, 40))
            .show(ui, |ui| {
                ui.set_width(CARD_WIDTH);
                ui.with_layout(Layout::top_down(Align::Min), content);
            });
        let now = r.response.rect.height();
        if (now - height).abs() > 0.5 {
            ui.data_mut(|d| d.insert_temp(id, now));
            ui.ctx().request_repaint();
        }
    });
}

fn heading(ui: &mut Ui, title: &str, subtitle: &str) {
    ui.vertical_centered(|ui| {
        ui.label(RichText::new(title).size(24.0));
        ui.add_space(8.0);
        ui.label(RichText::new(subtitle).color(SUBTEXT).size(15.0));
    });
}

fn note(ui: &mut Ui, text: &str) {
    ui.vertical_centered(|ui| ui.label(RichText::new(text).color(SUBTEXT).size(14.0)));
}

fn messages(ui: &mut Ui, s: &State) {
    if s.offline {
        message(ui, api::NO_CONNECTION, ERROR, ERROR_BG);
    }
    // 接続のエラーは上に出しているので、重ねて出さない
    let error = s.error.as_deref().filter(|e| !(s.offline && [api::NO_CONNECTION, api::TIMEOUT].contains(e)));
    if let Some(e) = error {
        message(ui, e, ERROR, ERROR_BG);
    } else if let Some(n) = &s.notice {
        message(ui, n, TEXT, TINT);
    }
}

fn message(ui: &mut Ui, text: &str, color: Color32, fill: Color32) {
    ui.add_space(16.0);
    egui::Frame::new().fill(fill).corner_radius(12).inner_margin(Margin::symmetric(14, 12)).show(ui, |ui| {
        ui.set_width(ui.available_width());
        ui.label(RichText::new(text).color(color).size(14.0));
    });
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// 日本語も入力できる
    Name,
    Code,
    Password,
}

/// 入力欄。Enter が押されたら true
fn field(ui: &mut Ui, label: &str, value: &mut String, hint: &str, kind: Kind, enabled: bool, focus: bool) -> bool {
    ui.add_space(18.0);
    let name = ui.label(RichText::new(label).size(14.0));
    ui.add_space(6.0);
    let edit = egui::TextEdit::singleline(value)
        // 番号を任せると、上にお知らせが出たときにずれて、カーソルが外れる
        .id(egui::Id::unique(("field", label)))
        .hint_text(RichText::new(hint).size(17.0))
        .password(kind == Kind::Password)
        .font(egui::FontId::proportional(17.0))
        .margin(Margin::symmetric(16, 12))
        .desired_width(f32::INFINITY);
    let r = ui.add_enabled(enabled, edit).labelled_by(name.id);
    if focus {
        r.request_focus();
    }
    // 日本語入力がオンのままだと、パスワードがかなに変わっても気づけない。Windows では
    // パスワード欄の指定が無視されるため、日本語入力そのものを止める
    if kind != Kind::Name && r.has_focus() {
        ui.output_mut(|o| o.ime = None);
    }
    r.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter))
}

fn button(ui: &mut Ui, label: &str, filled: bool, enabled: bool, loading: bool) -> bool {
    let (fill, color) = if filled { (PRIMARY, Color32::WHITE) } else { (Color32::WHITE, PRIMARY) };
    let text = if loading { "お待ちください…" } else { label };
    let b = egui::Button::new(RichText::new(text).color(color).size(16.0))
        .fill(fill)
        .stroke(Stroke::new(1.0, PRIMARY))
        .corner_radius(25);
    let size = Vec2::new(ui.available_width(), 50.0);
    ui.add_enabled_ui(enabled, |ui| ui.add_sized(size, b).clicked()).inner
}

fn ready(s: &State) -> bool {
    s.busy.is_none() && s.retry_at.is_none_or(|t| t <= Instant::now())
}

fn primary(ui: &mut Ui, label: &str, s: &State, kind: Busy) -> bool {
    ui.add_space(20.0);
    button(ui, label, true, ready(s), s.busy == Some(kind))
}

fn secondary(ui: &mut Ui, label: &str, s: &State, kind: Busy) -> bool {
    ui.add_space(12.0);
    button(ui, label, false, ready(s), s.busy == Some(kind))
}

fn link(ui: &mut Ui, label: &str, s: &State) -> bool {
    ui.add_space(14.0);
    ui.vertical_centered(|ui| {
        let b = egui::Button::new(RichText::new(label).color(SUBTEXT).size(13.0)).frame(false);
        ui.add_enabled(s.busy.is_none(), b).clicked()
    })
    .inner
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::App;

    /// 処理中は欄が無効で、カーソルを置けない。終わってから置かないと、打った文字が消える
    #[test]
    fn focus_waits_until_the_field_is_enabled() {
        let mut view = View { app: App::for_test(State::default()), input: Input { focus: true, ..Input::default() } };
        let ctx = egui::Context::default();
        let mut frame = |busy| {
            let mut s = State::default();
            s.busy = busy;
            ctx.run_ui(egui::RawInput::default(), |ui| view.login(ui, &s)).textures_delta.clear();
            ctx.memory(|m| m.focused()).is_some()
        };
        frame(Some(Busy::Password));
        assert!(!frame(Some(Busy::Password)));
        frame(None);
        assert!(frame(None));
    }

    /// 接続のお知らせが出たり消えたりしても、入力中の欄からカーソルが外れない
    #[test]
    fn focus_stays_when_a_message_appears_or_disappears() {
        let mut view = View { app: App::for_test(State::default()), input: Input { focus: true, ..Input::default() } };
        let ctx = egui::Context::default();
        let mut frame = |offline, typed: &str| {
            let mut s = State::default();
            s.offline = offline;
            let events = if typed.is_empty() { vec![] } else { vec![egui::Event::Text(typed.into())] };
            let input = egui::RawInput { events, ..Default::default() };
            ctx.run_ui(input, |ui| view.login(ui, &s)).textures_delta.clear();
            view.input.id.clone()
        };
        for offline in [false, false, true, true, false, false] {
            frame(offline, "");
        }
        assert_eq!(frame(false, "taro"), "taro");
        frame(true, "");
        frame(true, "");
        assert_eq!(frame(true, "2"), "taro2");
    }
}
