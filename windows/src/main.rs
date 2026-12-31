//! PC Login Control：Windows 用のロック画面。
//!
//! 起動すると、見張り役（親）が画面（子）を動かす。画面が異常終了したら、もう一度起動してロックする。

#![cfg_attr(windows, windows_subsystem = "windows")]

mod api;
mod app;
mod platform;
mod ui;

use std::{
    process::{Command, ExitCode},
    sync::OnceLock,
    thread::sleep,
    time::{Duration, Instant},
};

const CHILD: &str = "--screen";

static APP: OnceLock<app::Shared> = OnceLock::new();

fn main() -> ExitCode {
    if std::env::args().nth(1).as_deref() == Some(CHILD) || !platform::CAN_LOCK {
        run_screen()
    } else {
        supervise()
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

fn run_screen() -> ExitCode {
    let app = APP.get_or_init(app::App::load).clone();
    platform::start(|| {
        if let Some(app) = APP.get() {
            app.end_before_exit();
        }
    });
    match ui::run(app) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("画面を表示できませんでした: {e}");
            ExitCode::FAILURE
        }
    }
}
