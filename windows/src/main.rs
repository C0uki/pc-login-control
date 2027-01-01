//! PC Login Control：Windows 用のロック画面。
//!
//! 起動すると、見張り役（親）が画面（子）を動かす。画面が異常終了したら、もう一度起動してロックする。

#![cfg_attr(windows, windows_subsystem = "windows")]

mod api;
mod app;
mod emergency;
mod platform;
mod ui;

use std::{
    process::{Command, ExitCode},
    sync::OnceLock,
    thread::sleep,
    time::{Duration, Instant},
};

const CHILD: &str = "--screen";
/// タスクスケジューラからの自動起動。設定がなければ、何も出さずに終わる
const AUTO: &str = "--auto";
/// インストーラーから使う：--set-org <組織コード> <書き込むファイル>
const SET_ORG: &str = "--set-org";

static APP: OnceLock<app::Shared> = OnceLock::new();

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        [SET_ORG, code, path] => match app::write_org(code, path) {
            Ok(()) => ExitCode::SUCCESS,
            Err(_) => ExitCode::FAILURE,
        },
        [CHILD] => run_screen(),
        [AUTO] if !app::is_configured() || platform::paused_by_test_exit() => ExitCode::SUCCESS,
        _ if platform::CAN_LOCK => supervise(),
        _ => run_screen(),
    }
}

fn supervise() -> ExitCode {
    if !platform::claim_single_instance() {
        return ExitCode::SUCCESS;
    }
    let Ok(exe) = std::env::current_exe() else { return ExitCode::FAILURE };
    let mut quick_failures = 0;
    loop {
        let started = Instant::now();
        let status = Command::new(&exe).arg(CHILD).status();
        platform::restore_task_manager();
        if status.is_ok_and(|s| s.success()) {
            return ExitCode::SUCCESS;
        }
        // 起動してすぐ落ちる状態が続くときは、あきらめる（PCを操作できなくならないように）
        quick_failures = if started.elapsed() < Duration::from_secs(20) { quick_failures + 1 } else { 0 };
        if quick_failures >= 5 {
            return ExitCode::FAILURE;
        }
        sleep(Duration::from_millis(500));
    }
}

/// あとで原因を調べられるように、エラーをファイルに残す
fn log(message: &str) {
    use std::io::Write;
    let dir = platform::data_dir();
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut f) = std::fs::File::options().append(true).create(true).open(dir.join("error.log")) {
        let secs = std::time::UNIX_EPOCH.elapsed().map_or(0, |d| d.as_secs());
        let _ = writeln!(f, "{secs} {message}");
    }
}

fn run_screen() -> ExitCode {
    std::panic::set_hook(Box::new(|info| log(&info.to_string())));
    let app = APP.get_or_init(app::App::load).clone();
    platform::start(|| {
        if let Some(app) = APP.get() {
            app.end_before_exit();
        }
    });
    match ui::run(app) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            log(&format!("画面を表示できませんでした: {e}"));
            ExitCode::FAILURE
        }
    }
}
