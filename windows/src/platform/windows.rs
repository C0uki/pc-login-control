//! Windows のロック機能。
//!
//! キーボードフックと、2台目以降の画面を隠す窓は、専用のスレッドで動かす。
//! 画面の描画が遅れても、キーの遮断が止まらないようにするため。

use std::{
    ffi::OsString,
    os::windows::ffi::OsStringExt,
    path::PathBuf,
    ptr::{null, null_mut},
    sync::{
        OnceLock,
        atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering::SeqCst},
    },
};

use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use windows_sys::{
    Win32::{
        Foundation::*,
        Graphics::Gdi::*,
        System::{
            LibraryLoader::GetModuleHandleW, Registry::*, SystemInformation::GetTickCount, Threading::*,
        },
        UI::{Input::{KeyboardAndMouse::*, RIDEV_REMOVE, RAWINPUTDEVICE, RegisterRawInputDevices}, WindowsAndMessaging::*},
    },
    w,
};

use super::{Key, blocks, is_test_exit, pause_file};

pub const CAN_LOCK: bool = true;

static LOCKED: AtomicBool = AtomicBool::new(false);
/// 本体の窓
static MAIN: AtomicIsize = AtomicIsize::new(0);
/// 専用スレッドの隠し窓。カバーの作り直しと、Windows の終了の検知に使う
static HELPER: AtomicIsize = AtomicIsize::new(0);
static ON_EXIT: OnceLock<fn()> = OnceLock::new();

const WM_REFRESH_COVERS: u32 = WM_APP + 1;
const WM_TEST_EXIT: u32 = WM_APP + 2;
/// このアプリが送ったキーの印。フックで止めないために使う
const SENT_BY_US: usize = 0x5043_4C43;

fn main_window() -> HWND {
    MAIN.load(SeqCst) as HWND
}

/// フックと補助の窓を動かす。on_exit は Windows の終了時などに、終わる直前に呼ぶ
pub fn start(on_exit: fn()) {
    let _ = ON_EXIT.set(on_exit);
    std::thread::spawn(|| unsafe {
        let module = GetModuleHandleW(null());
        let class = WNDCLASSW {
            lpfnWndProc: Some(helper_proc),
            hInstance: module,
            lpszClassName: w!("PCLoginControlHelper"),
            hbrBackground: GetStockObject(BLACK_BRUSH),
            hCursor: LoadCursorW(null_mut(), IDC_ARROW),
            ..std::mem::zeroed()
        };
        RegisterClassW(&class);
        let helper = CreateWindowExW(
            WS_EX_TOOLWINDOW, class.lpszClassName, null(), WS_POPUP,
            0, 0, 0, 0, null_mut(), null_mut(), module, null(),
        );
        HELPER.store(helper as isize, SeqCst);
        if SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), module, 0).is_null() {
            crate::log(&format!("キーボードフックを登録できませんでした: {}", GetLastError()));
        }
        refresh_covers();

        let mut msg = std::mem::zeroed();
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    });
}

unsafe extern "system" fn helper_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let is_helper = hwnd as isize == HELPER.load(SeqCst);
    match msg {
        WM_REFRESH_COVERS => refresh_covers(),
        WM_DISPLAYCHANGE if is_helper => {
            refresh_covers();
            if LOCKED.load(SeqCst) {
                front();
            }
        }
        WM_TEST_EXIT => {
            let _ = std::fs::create_dir_all(data_dir()).and_then(|()| std::fs::write(pause_file(), ""));
            exit()
        }
        WM_ENDSESSION if is_helper && wparam != 0 => {
            if let Some(f) = ON_EXIT.get() {
                f();
            }
            restore_task_manager();
        }
        // カバーは、閉じる操作では消さない
        WM_CLOSE => {}
        _ => return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
    0
}

fn exit() -> ! {
    LOCKED.store(false, SeqCst);
    restore_task_manager();
    if let Some(f) = ON_EXIT.get() {
        f();
    }
    std::process::exit(0)
}

unsafe extern "system" fn keyboard_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let info = unsafe { &*(lparam as *const KBDLLHOOKSTRUCT) };
    if code == HC_ACTION as i32 && info.dwExtraInfo != SENT_BY_US {
        let down = |vk: VIRTUAL_KEY| unsafe { GetAsyncKeyState(vk.into()) } < 0;
        let key = Key {
            vk: info.vkCode,
            alt: info.flags & LLKHF_ALTDOWN != 0 || down(VK_MENU),
            ctrl: down(VK_CONTROL),
            shift: down(VK_SHIFT),
            up: matches!(wparam as u32, WM_KEYUP | WM_SYSKEYUP),
            ours: foreground_is_ours(),
        };
        if is_test_exit(key) {
            // 記録の送信に時間がかかるため、フックの外で行う
            unsafe { PostMessageW(HELPER.load(SeqCst) as HWND, WM_TEST_EXIT, 0, 0) };
            return 1;
        }
        if LOCKED.load(SeqCst) && blocks(key) {
            return 1;
        }
    }
    unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) }
}

fn foreground_is_ours() -> bool {
    let mut pid = 0;
    unsafe {
        GetWindowThreadProcessId(GetForegroundWindow(), &mut pid);
        pid == GetCurrentProcessId()
    }
}

/// ロック中だけ、主画面以外の画面を黒い窓で隠す。専用スレッドから呼ぶこと
fn refresh_covers() {
    unsafe extern "system" fn add(monitor: HMONITOR, _: HDC, _: *mut RECT, list: LPARAM) -> i32 {
        let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
        info.cbSize = size_of::<MONITORINFO>() as u32;
        if unsafe { GetMonitorInfoW(monitor, &mut info) } != 0 && info.dwFlags & MONITORINFOF_PRIMARY == 0 {
            unsafe { &mut *(list as *mut Vec<RECT>) }.push(info.rcMonitor);
        }
        1
    }
    thread_local!(static COVERS: std::cell::RefCell<Vec<HWND>> = const { std::cell::RefCell::new(Vec::new()) });

    for hwnd in COVERS.take() {
        unsafe { DestroyWindow(hwnd) };
    }
    if !LOCKED.load(SeqCst) {
        return;
    }
    let mut screens: Vec<RECT> = Vec::new();
    unsafe { EnumDisplayMonitors(null_mut(), null(), Some(add), &raw mut screens as LPARAM) };
    COVERS.set(
        screens
            .iter()
            .map(|r| unsafe {
                CreateWindowExW(
                    WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                    w!("PCLoginControlHelper"), null(), WS_POPUP | WS_VISIBLE,
                    r.left, r.top, r.right - r.left, r.bottom - r.top,
                    null_mut(), null_mut(), GetModuleHandleW(null()), null(),
                )
            })
            .collect(),
    );
}

/// 画面ができたら、その窓を覚える
pub fn attach(cc: &eframe::CreationContext<'_>) {
    if let Ok(handle) = cc.window_handle()
        && let RawWindowHandle::Win32(h) = handle.as_raw()
    {
        MAIN.store(h.hwnd.get(), SeqCst);
    }
    // winit は、起動時にキーボードの生入力を受け取る登録をする。登録があると、
    // このプロセスが前面のときにキーボードフックが呼ばれないため、取り消す
    let remove = |usage| RAWINPUTDEVICE {
        usUsagePage: 1, // 一般的な入力機器
        usUsage: usage,
        dwFlags: RIDEV_REMOVE,
        hwndTarget: null_mut(),
    };
    let devices = [remove(2), remove(6)]; // マウス、キーボード
    if unsafe { RegisterRawInputDevices(devices.as_ptr(), 2, size_of::<RAWINPUTDEVICE>() as u32) } == 0 {
        crate::log("生入力の登録を取り消せませんでした。キーの遮断が動かない可能性があります");
    }
}

pub fn lock() {
    LOCKED.store(true, SeqCst);
    // 管理者権限がないと失敗する。その場合も、キーの遮断と最前面の維持で補う
    set_task_manager_disabled(true);
    post_refresh();
    front();
}

pub fn unlock() {
    LOCKED.store(false, SeqCst);
    restore_task_manager();
    post_refresh();
}

fn post_refresh() {
    unsafe { PostMessageW(HELPER.load(SeqCst) as HWND, WM_REFRESH_COVERS, 0, 0) };
}

/// 主画面いっぱいに、最前面で表示する
pub fn front() {
    let hwnd = main_window();
    if hwnd.is_null() {
        return;
    }
    unsafe {
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        SetWindowPos(
            hwnd, HWND_TOPMOST, 0, 0,
            GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN),
            SWP_SHOWWINDOW,
        );
        // 他のアプリの操作中は拒否されることがある。ロック中は guard() がやり直す
        SetForegroundWindow(hwnd);
    }
}

pub fn minimize() {
    let hwnd = main_window();
    unsafe {
        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        ShowWindow(hwnd, SW_MINIMIZE);
    }
}

/// ロック中に定期的に呼ぶ。他のアプリが前に出ていたら、ロック画面に戻す
pub fn guard() {
    static TRIES: AtomicU32 = AtomicU32::new(0);
    if foreground_is_ours() && unsafe { IsIconic(main_window()) } == 0 {
        TRIES.store(0, SeqCst);
        return;
    }
    // 直前に入力を送ったアプリは、前面に出ることを Windows に許可される。
    // 無操作時間が 0 に戻るため、ロック中にだけ使うこと
    if TRIES.fetch_add(1, SeqCst) == 0 {
        send(&[unsafe { std::mem::zeroed() }]);
    } else {
        // スタートメニューなどは、開いている間は前面を譲らないため、Esc で閉じる
        send(&[escape(0), escape(KEYEVENTF_KEYUP)]);
    }
    front();
}

fn escape(flags: KEYBD_EVENT_FLAGS) -> INPUT {
    let ki = KEYBDINPUT { wVk: VK_ESCAPE, wScan: 0, dwFlags: flags, time: 0, dwExtraInfo: SENT_BY_US };
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki } }
}

fn send(inputs: &[INPUT]) {
    unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), size_of::<INPUT>() as i32) };
}

pub fn idle_secs() -> Option<u64> {
    let mut info = LASTINPUTINFO { cbSize: size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    unsafe {
        // どちらも約49.7日で一周する値なので、一周をまたいでも正しい差になるように引く
        (GetLastInputInfo(&mut info) != 0)
            .then(|| u64::from(GetTickCount().wrapping_sub(info.dwTime)) / 1000)
    }
}

pub fn restore_task_manager() {
    set_task_manager_disabled(false);
}

fn set_task_manager_disabled(disabled: bool) {
    let path = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System");
    let name = w!("DisableTaskMgr");
    unsafe {
        let mut key = null_mut();
        if disabled {
            if RegCreateKeyExW(
                HKEY_CURRENT_USER, path, 0, null(), 0, KEY_SET_VALUE, null(), &mut key, null_mut(),
            ) == ERROR_SUCCESS
            {
                RegSetValueExW(key, name, 0, REG_DWORD, 1u32.to_ne_bytes().as_ptr(), 4);
                RegCloseKey(key);
            }
        } else if RegOpenKeyExW(HKEY_CURRENT_USER, path, 0, KEY_SET_VALUE, &mut key) == ERROR_SUCCESS {
            RegDeleteValueW(key, name);
            RegCloseKey(key);
        }
    }
}

/// 二重に起動していなければ true。印はプロセスが終わるまで残る
pub fn claim_single_instance() -> bool {
    unsafe {
        let mutex = CreateMutexW(null(), 0, w!("Local\\PCLoginControl"));
        !mutex.is_null() && GetLastError() != ERROR_ALREADY_EXISTS
    }
}

pub fn device_name() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "PC".into())
}

pub fn data_dir() -> PathBuf {
    std::env::var_os("LOCALAPPDATA").map_or_else(std::env::temp_dir, PathBuf::from).join("PCLoginControl")
}

/// 日本語フォントの候補。先にあるものを使う
pub fn font_files() -> Vec<PathBuf> {
    let mut buf = [0u16; 260];
    let len = unsafe {
        windows_sys::Win32::System::SystemInformation::GetWindowsDirectoryW(buf.as_mut_ptr(), buf.len() as u32)
    } as usize;
    let fonts = PathBuf::from(OsString::from_wide(&buf[..len])).join("Fonts");
    ["YuGothM.ttc", "meiryo.ttc", "msgothic.ttc"].iter().map(|f| fonts.join(f)).collect()
}
