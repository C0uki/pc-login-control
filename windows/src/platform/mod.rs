//! OS ごとの機能。ロックは Windows でだけ動く。

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

#[cfg(not(windows))]
mod other;
#[cfg(not(windows))]
pub use other::*;

/// ロック中のキー入力をどう扱うか
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Clone, Copy, Default)]
struct Key {
    vk: u32,
    alt: bool,
    ctrl: bool,
    shift: bool,
    /// 離したとき
    up: bool,
    /// ロック画面が前面にあり、キー入力を受け取れる状態か
    ours: bool,
}

#[cfg_attr(not(windows), allow(dead_code))]
fn blocks(k: Key) -> bool {
    const TAB: u32 = 0x09;
    const ESC: u32 = 0x1B;
    const F4: u32 = 0x73;
    const LWIN: u32 = 0x5B;
    const RWIN: u32 = 0x5C;
    // スタートメニューは、Windows キーを離したときに開くため、離したときも止める。
    // 他のキーは、押したままの扱いにならないように、離したことを伝える
    if k.up {
        return matches!(k.vk, LWIN | RWIN);
    }
    !k.ours
        || matches!(k.vk, LWIN | RWIN)
        || (k.alt && matches!(k.vk, TAB | ESC | F4))
        // Ctrl+Esc はスタート、Ctrl+Shift+Esc はタスクマネージャー
        || (k.ctrl && k.vk == ESC)
}

/// テスト版だけの緊急終了（Ctrl+Alt+Shift+Q）
#[cfg_attr(not(windows), allow(dead_code))]
fn is_test_exit(k: Key) -> bool {
    cfg!(feature = "test-build") && !k.up && k.ctrl && k.alt && k.shift && k.vk == u32::from(b'Q')
}

#[cfg_attr(not(windows), allow(dead_code))]
fn pause_file() -> std::path::PathBuf {
    data_dir().join("paused")
}

/// テスト版だけ：緊急終了のあと30分は、自動で起動し直さない
pub fn paused_by_test_exit() -> bool {
    cfg!(feature = "test-build")
        && std::fs::metadata(pause_file())
            .and_then(|m| m.modified())
            .is_ok_and(|t| t.elapsed().is_ok_and(|d| d.as_secs() < 30 * 60))
}

#[cfg(test)]
mod tests {
    use super::*;

    const OURS: Key = Key { vk: 0, alt: false, ctrl: false, shift: false, up: false, ours: true };

    #[test]
    fn blocks_ways_out_of_the_lock_screen() {
        for k in [
            Key { vk: 0x5B, ..OURS },
            Key { vk: 0x5C, ..OURS },
            Key { vk: 0x09, alt: true, ..OURS },
            Key { vk: 0x1B, alt: true, ..OURS },
            Key { vk: 0x73, alt: true, ..OURS },
            Key { vk: 0x1B, ctrl: true, ..OURS },
            Key { vk: 0x1B, ctrl: true, shift: true, ..OURS },
        ] {
            assert!(blocks(k), "{:#x}", k.vk);
        }
    }

    #[test]
    fn allows_typing_on_the_lock_screen_only() {
        assert!(!blocks(Key { vk: 0x41, ..OURS }));
        assert!(!blocks(Key { vk: 0x09, ..OURS }));
        assert!(blocks(Key { vk: 0x41, ours: false, ..OURS }));
    }

    #[test]
    fn released_keys_are_passed_on_except_the_windows_key() {
        assert!(blocks(Key { vk: 0x5B, up: true, ..OURS }));
        assert!(!blocks(Key { vk: 0x12, up: true, ours: false, ..OURS }));
    }

    #[test]
    fn emergency_exit_exists_only_in_test_builds() {
        let k = Key { vk: 0x51, alt: true, ctrl: true, shift: true, ..OURS };
        assert_eq!(is_test_exit(k), cfg!(feature = "test-build"));
        assert!(!is_test_exit(Key { shift: false, ..k }));
    }
}
