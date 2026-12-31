//! Windows 以外：画面の確認用。ロック機能は何もしない。

use std::path::PathBuf;

pub const CAN_LOCK: bool = false;

pub fn start(_on_exit: fn()) {}
pub fn attach(_cc: &eframe::CreationContext<'_>) {}
pub fn lock() {}
pub fn unlock() {}
pub fn front() {}
pub fn minimize() {}
pub fn guard() {}
pub fn restore_task_manager() {}
pub fn claim_single_instance() -> bool {
    true
}
pub fn idle_secs() -> Option<u64> {
    std::env::var("PCLC_IDLE").ok()?.parse().ok()
}
pub fn device_name() -> String {
    "PC".into()
}
pub fn data_dir() -> PathBuf {
    std::env::var_os("PCLC_DATA").map_or_else(std::env::temp_dir, PathBuf::from)
}
pub fn font_files() -> Vec<PathBuf> {
    vec!["/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc".into()]
}
