//! アプリの状態と動作。
//!
//! 最小化中は画面の処理が止まるため、自動ロックは画面とは別のスレッドで判定する。

use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, OnceLock},
    thread::{self, sleep},
    time::{Duration, Instant},
};

use eframe::egui;

use crate::{
    api::{self, Approval, ApprovalStatus, Org, User},
    emergency, platform,
};

const TICK: Duration = Duration::from_millis(250);
const WARN_SECS: u64 = 60;
const RETRY_WAIT: Duration = Duration::from_secs(3);
const APPROVAL_POLL: Duration = Duration::from_millis(2_500);
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);
const ONLINE_CHECK: Duration = Duration::from_secs(300);
const OFFLINE_CHECK: Duration = Duration::from_secs(15);
/// サーバーの設定がわからないため、緊急解除では標準の時間で自動ロックする
const EMERGENCY_AUTO_LOCK: u64 = 15;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Busy {
    Password,
    Approval,
}

#[derive(Clone, Default)]
pub struct State {
    pub org: Option<Org>,
    /// 組織がインストーラーで設定されている（画面からは変更できない）
    pub managed: bool,
    pub user: Option<User>,
    pub started_at: Option<Instant>,
    pub notice: Option<String>,
    pub error: Option<String>,
    pub busy: Option<Busy>,
    pub waiting: Option<Approval>,
    pub offline: bool,
    /// このPCで緊急解除コードを使える
    pub has_emergency: bool,
    /// 自動ロックまでの残り秒数（予告中だけ）
    pub warning: Option<u64>,
    /// 失敗のあと、次に試せる時刻
    pub retry_at: Option<Instant>,
    /// 失敗した回数。画面は、これが増えたらパスワードの入力欄を空にする
    pub failures: u32,
    canceled: bool,
}

#[derive(Debug, PartialEq)]
enum Idle {
    Fine,
    Warn(u64),
    Lock,
}

/// 無操作時間がわからないとき（None）は、ロックしない
fn check_idle(minutes: u64, idle: Option<u64>) -> Idle {
    let Some(idle) = idle.filter(|_| minutes > 0) else { return Idle::Fine };
    match (minutes * 60).saturating_sub(idle) {
        0 => Idle::Lock,
        left if left <= WARN_SECS => Idle::Warn(left),
        _ => Idle::Fine,
    }
}

pub struct App {
    state: Mutex<State>,
    ctx: OnceLock<egui::Context>,
}

pub type Shared = Arc<App>;

fn org_file() -> PathBuf {
    platform::data_dir().join("org.json")
}

fn read_org(path: PathBuf) -> Option<Org> {
    fs::read(path).ok().and_then(|raw| serde_json::from_slice(&raw).ok())
}

/// インストーラーが実行ファイルの隣に置いた設定。一般ユーザーは書き換えられない
fn managed_org() -> Option<Org> {
    read_org(std::env::current_exe().ok()?.with_file_name("org.json"))
}

pub fn is_configured() -> bool {
    managed_org().is_some() || read_org(org_file()).is_some()
}

/// インストーラーから使う。組織コードを確かめて、設定をファイルに書く
pub fn write_org(code: &str, path: &str) -> Result<(), String> {
    let org = api::org_info(code)?;
    let raw = serde_json::to_vec(&org).map_err(|e| e.to_string())?;
    fs::write(path, raw).map_err(|e| e.to_string())
}

impl App {
    /// 保存してある組織を読み込む。あれば、起動した時点でロックする
    pub fn load() -> Shared {
        let managed = managed_org();
        let state = State { managed: managed.is_some(), org: managed.or_else(|| read_org(org_file())), ..State::default() };
        Arc::new(Self { state: Mutex::new(state), ctx: OnceLock::new() })
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn snapshot(&self) -> State {
        self.state().clone()
    }

    fn repaint(&self) {
        if let Some(ctx) = self.ctx.get() {
            ctx.request_repaint();
        }
    }

    fn update(&self, f: impl FnOnce(&mut State)) {
        f(&mut self.state());
        self.repaint();
    }

    /// 画面ができたら、見張りを始める
    pub fn start(self: &Shared, ctx: egui::Context) {
        let _ = self.ctx.set(ctx);
        if self.state().org.is_some() {
            platform::lock();
        } else {
            platform::unlock();
            platform::front();
        }
        let app = self.clone();
        thread::spawn(move || {
            loop {
                app.tick(platform::idle_secs());
                sleep(TICK);
            }
        });
        let app = self.clone();
        thread::spawn(move || {
            loop {
                app.check_server();
                let checked = Instant::now();
                // 途中で切断に気づいたら、早めに確かめ直す
                sleep(OFFLINE_CHECK);
                while !app.state().offline && checked.elapsed() < ONLINE_CHECK {
                    sleep(OFFLINE_CHECK);
                }
            }
        });
    }

    fn check_server(&self) {
        let (org, locked) = {
            let s = self.state();
            (s.org.clone(), s.user.is_none())
        };
        let offline = locked && !api::online();
        if let Some(org) = org.filter(|_| locked && !offline) {
            if let Ok(hash) = api::emergency_hash(&org.code) {
                emergency::remember(&org.code, hash);
            }
            emergency::send_uses();
        }
        self.update(|s| {
            s.offline = offline;
            s.has_emergency = s.org.as_ref().is_some_and(|o| emergency::available(&o.code));
        });
    }

    fn tick(self: &Shared, idle: Option<u64>) {
        let mut s = self.state();
        let Some(minutes) = s.user.as_ref().map(|u| u.auto_lock_minutes) else {
            let locked = s.org.is_some();
            drop(s);
            if locked {
                platform::guard();
            }
            return;
        };
        let (was, now) = match check_idle(minutes, idle) {
            Idle::Lock => {
                drop(s);
                self.end(format!("{minutes}分間操作がなかったため、自動でロックしました。"));
                return;
            }
            Idle::Warn(left) => (s.warning, Some(left)),
            Idle::Fine => (s.warning, None),
        };
        if was == now {
            return;
        }
        s.warning = now;
        drop(s);
        // 予告中だけ前面に出し、操作があれば元の作業に戻す
        match (was, now) {
            (None, Some(_)) => platform::front(),
            (Some(_), None) => platform::minimize(),
            _ => {}
        }
        self.repaint();
    }

    /// 通信を伴う処理を始める。失敗したら理由を出し、次に試せるまで数秒待たせる
    fn run(self: &Shared, kind: Busy, action: impl FnOnce(&Shared) -> api::Result<()> + Send + 'static) {
        {
            let mut s = self.state();
            if s.busy.is_some() || s.retry_at.is_some_and(|t| t > Instant::now()) {
                return;
            }
            s.busy = Some(kind);
            s.error = None;
            s.canceled = false;
        }
        let app = self.clone();
        thread::spawn(move || {
            let result = action(&app);
            app.update(|s| {
                s.busy = None;
                s.waiting = None;
                if let Err(e) = result {
                    s.offline |= e == api::NO_CONNECTION || e == api::TIMEOUT;
                    s.error = Some(e);
                    s.failures += 1;
                    s.retry_at = Some(Instant::now() + RETRY_WAIT);
                }
            });
        });
    }

    pub fn show_error(&self, message: Option<&str>) {
        self.update(|s| s.error = message.map(str::to_owned));
    }

    pub fn set_org(self: &Shared, code: String) {
        self.run(Busy::Password, move |app| {
            let org = api::org_info(&code)?;
            save_org(&org).map_err(|e| format!("設定を保存できませんでした: {e}"))?;
            app.update(|s| s.org = Some(org));
            platform::lock();
            // 緊急解除コードを受け取る。入力を待たせないように、裏で行う
            let app = app.clone();
            thread::spawn(move || app.check_server());
            Ok(())
        });
    }

    pub fn reset_org(self: &Shared, password: String, totp: String) {
        let Some(org) = self.state().org.clone() else { return };
        self.run(Busy::Password, move |app| {
            api::verify_admin(&org.code, &password, &totp)?;
            fs::remove_file(org_file()).map_err(|e| format!("設定を変更できませんでした: {e}"))?;
            app.update(|s| {
                s.org = None;
                s.notice = None;
            });
            platform::unlock();
            Ok(())
        });
    }

    pub fn login(self: &Shared, id: String, password: String) {
        let Some(org) = self.state().org.clone() else { return };
        self.run(Busy::Password, move |app| {
            app.begin(api::login(&org.code, &id, &password)?);
            Ok(())
        });
    }

    pub fn request_approval(self: &Shared, id: String) {
        let Some(org) = self.state().org.clone() else { return };
        self.run(Busy::Approval, move |app| {
            let req = api::request_approval(&org.code, &id, &platform::device_name())?;
            app.update(|s| s.waiting = Some(req.clone()));
            let deadline = Instant::now() + APPROVAL_TIMEOUT;
            while Instant::now() < deadline {
                let next = Instant::now() + APPROVAL_POLL;
                while Instant::now() < next {
                    if app.state().canceled {
                        let _ = api::cancel_approval(&org.code, &req.request_id);
                        return Ok(());
                    }
                    sleep(Duration::from_millis(100));
                }
                // 一時的な通信エラーでは待機をやめない
                match api::check_approval(&org.code, &req.request_id) {
                    Ok(ApprovalStatus::Approved(user)) => {
                        app.begin(user);
                        return Ok(());
                    }
                    Ok(ApprovalStatus::Denied) => return Err("スマホで拒否されました。".into()),
                    Ok(ApprovalStatus::Expired) => break,
                    Ok(ApprovalStatus::Pending) | Err(_) => {}
                }
            }
            Err("時間内に承認されませんでした。もう一度お試しください。".into())
        });
    }

    pub fn cancel_approval(&self) {
        self.update(|s| s.canceled = true);
    }

    /// つながらないときだけ使える。つながっていれば、いつものログインを使ってもらう
    pub fn emergency(self: &Shared, code: String) {
        let Some(org) = self.state().org.clone() else { return };
        self.run(Busy::Password, move |app| {
            if api::online() {
                app.update(|s| s.offline = false);
                return Err("インターネットにつながりました。いつもの方法でログインしてください。".into());
            }
            let id = emergency::unlock(&org.code, &code).ok_or("緊急解除コードが正しくありません。")?;
            app.begin(User {
                id: "EMERGENCY".into(),
                name: "緊急解除".into(),
                token: id,
                auto_lock_minutes: EMERGENCY_AUTO_LOCK,
                emergency: true,
            });
            Ok(())
        });
    }

    fn begin(&self, user: User) {
        self.update(|s| {
            s.user = Some(user);
            s.started_at = Some(Instant::now());
            s.notice = None;
            s.warning = None;
        });
        platform::unlock();
        platform::minimize();
    }

    /// 利用を終了してロックする。記録の成否にかかわらず、先にロックする
    pub fn end(self: &Shared, notice: String) {
        let Some(user) = self.take_user(notice) else { return };
        platform::lock();
        if user.emergency {
            emergency::end(&user.token);
            self.update(|s| s.offline = true); // 早めに確かめ直して、記録を送る
            return;
        }
        thread::spawn(move || {
            for wait in [0, 5, 30, 120] {
                sleep(Duration::from_secs(wait));
                if api::logout(&user.token).is_ok() {
                    return;
                }
            }
        });
    }

    /// 終了の直前に、利用中なら利用終了を記録する
    pub fn end_before_exit(&self) {
        if let Some(user) = self.take_user(String::new()) {
            if user.emergency {
                emergency::end(&user.token);
            } else {
                let _ = api::logout(&user.token);
            }
        }
    }

    fn take_user(&self, notice: String) -> Option<User> {
        let mut s = self.state();
        let user = s.user.take()?;
        s.warning = None;
        s.notice = Some(notice);
        drop(s);
        self.repaint();
        Some(user)
    }
}

fn save_org(org: &Org) -> std::io::Result<()> {
    fs::create_dir_all(platform::data_dir())?;
    fs::write(org_file(), serde_json::to_vec(org)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    impl App {
        pub fn for_test(state: State) -> Shared {
            Arc::new(App { state: Mutex::new(state), ctx: OnceLock::new() })
        }
    }

    fn in_session(minutes: u64) -> Shared {
        let user = User { id: "u".into(), name: "u".into(), token: "t".into(), auto_lock_minutes: minutes, emergency: false };
        App::for_test(State { user: Some(user), ..State::default() })
    }

    #[test]
    fn idle_rules() {
        assert_eq!(check_idle(15, Some(0)), Idle::Fine);
        assert_eq!(check_idle(15, Some(839)), Idle::Fine);
        assert_eq!(check_idle(15, Some(840)), Idle::Warn(60));
        assert_eq!(check_idle(15, Some(899)), Idle::Warn(1));
        assert_eq!(check_idle(15, Some(900)), Idle::Lock);
        assert_eq!(check_idle(15, Some(99_999)), Idle::Lock);
        assert_eq!(check_idle(0, Some(99_999)), Idle::Fine);
        assert_eq!(check_idle(15, None), Idle::Fine);
    }

    #[test]
    fn warning_goes_away_when_the_user_comes_back() {
        let app = in_session(2);
        app.tick(Some(70));
        assert_eq!(app.snapshot().warning, Some(50));
        app.tick(Some(0));
        assert_eq!(app.snapshot().warning, None);
        assert!(app.snapshot().user.is_some());
    }

    #[test]
    fn a_session_ends_only_once() {
        let app = in_session(2);
        assert!(app.take_user("a".into()).is_some());
        assert!(app.take_user("b".into()).is_none());
        assert_eq!(app.snapshot().notice.as_deref(), Some("a"));
    }
}
