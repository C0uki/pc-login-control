# Windows 上で実際にアプリを動かし、ロックが外れないことを確認する（テスト版の実行ファイルを使う）
#   PCLC_API_URL に手元のサーバーを指定して実行する:  pwsh test/smoke.ps1 <exe>
# キー入力とプロセスの終了を伴うため、普段使っている PC では実行しないこと。
param([Parameter(Mandatory)][string]$Exe)
$ErrorActionPreference = 'Stop'
$out = Join-Path $PSScriptRoot '../smoke-out'
New-Item -ItemType Directory -Force $out | Out-Null

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class W {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect r);
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  public static uint ForegroundPid() { uint p; GetWindowThreadProcessId(GetForegroundWindow(), out p); return p; }
  // 画面の中央に見えている窓の持ち主
  public static uint VisiblePid() {
    uint p; GetWindowThreadProcessId(WindowFromPoint(new Point { X = GetSystemMetrics(0) / 2, Y = GetSystemMetrics(1) / 2 }), out p); return p;
  }
  public static void Press(params byte[] keys) {
    foreach (var k in keys) keybd_event(k, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(80);
    Array.Reverse(keys);
    foreach (var k in keys) keybd_event(k, 0, 2, UIntPtr.Zero);
  }
}
'@
[W]::SetProcessDPIAware() | Out-Null

$script:step = 0
function Shot([string]$name) {
  $w = [W]::GetSystemMetrics(0); $h = [W]::GetSystemMetrics(1)
  $bmp = [System.Drawing.Bitmap]::new($w, $h)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen(0, 0, 0, 0, $bmp.Size)
  $script:step++
  $bmp.Save((Join-Path $out ('{0:d2}-{1}.png' -f $script:step, $name)))
  $g.Dispose(); $bmp.Dispose()
}
function Assert([bool]$ok, [string]$what) {
  if ($ok) { Write-Host "ok   $what"; return }
  Shot 'FAILED'
  Write-Host "foreground pid: $([W]::ForegroundPid()) / screen pid: $((Get-Screen).ProcessId)"
  throw "FAILED: $what"
}
function Wait-For([string]$what, [int]$seconds, [scriptblock]$test) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) {
    if (& $test) { Write-Host "ok   $what"; return }
    Start-Sleep -Milliseconds 200
  }
  Assert $false $what
}
$name = [IO.Path]::GetFileName($Exe)
function Get-Screen { Get-CimInstance Win32_Process -Filter "Name='$name'" | Where-Object CommandLine -like '*--screen*' | Select-Object -First 1 }
function Test-Front { $p = Get-Screen; $p -and [W]::ForegroundPid() -eq $p.ProcessId }
# 予告は、入力を奪わずに表示だけ前に出ることがある
function Test-Visible { $p = Get-Screen; $p -and [W]::VisiblePid() -eq $p.ProcessId }
function Test-Covers {
  $r = [W+Rect]::new()
  [W]::GetWindowRect([W]::GetForegroundWindow(), [ref]$r) | Out-Null
  (Test-Front) -and (Test-Visible) -and $r.L -le 0 -and $r.T -le 0 -and $r.R -ge [W]::GetSystemMetrics(0) -and $r.B -ge [W]::GetSystemMetrics(1)
}
function Assert-Corners([string]$when) {
  $w = [W]::GetSystemMetrics(0) - 1; $h = [W]::GetSystemMetrics(1) - 1
  $bmp = [System.Drawing.Bitmap]::new($w + 1, $h + 1)
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen(0, 0, 0, 0, $bmp.Size); $g.Dispose()
  $found = foreach ($p in @(0, 0), @($w, 0), @(0, $h), @($w, $h), @(0, 300), @($w, 300)) { $bmp.GetPixel($p[0], $p[1]).Name }
  $bmp.Dispose()
  Assert (@($found | Where-Object { $_ -ne 'fff5f5f7' }).Count -eq 0) "${when}、画面の端まで覆っている（$found）"
}
function Test-Policy {
  (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Policies\System' -ErrorAction SilentlyContinue).DisableTaskMgr -eq 1
}
function Send-Text([string]$text) { [System.Windows.Forms.SendKeys]::SendWait($text); Start-Sleep -Milliseconds 300 }

$data = Join-Path $env:LOCALAPPDATA 'PCLoginControl'
if (Test-Path $data) { throw "既に設定があります: $data" }
$seed = Join-Path $PSScriptRoot 'seed.mjs'
$org = node $seed create | ConvertFrom-Json
if (-not $org.orgCode) { throw 'テスト用の組織を作れませんでした' }

$notepad = $null
try {
  Start-Process $Exe
  Wait-For '初期設定の画面が、画面全体に出る' 40 { Test-Covers }
  Start-Sleep 2; Shot 'setup'
  Assert (-not (Test-Policy)) '設定前は、タスクマネージャーを止めない'
  Send-Text $org.orgCode; Send-Text '{ENTER}'
  Wait-For '設定するとロックし、タスクマネージャーを止める' 15 { Test-Policy }
  Start-Sleep 1; Shot 'locked'
  Assert-Corners 'ロックしたとき'

  Start-Process $Exe; Start-Sleep 2
  Assert (@(Get-Process ([IO.Path]::GetFileNameWithoutExtension($Exe))).Count -eq 2) '二重に起動しない（見張り役と画面の2つだけ）'

  $notepad = Start-Process notepad -PassThru
  Start-Sleep 3
  Assert (Test-Covers) 'ロック中に他のアプリを開いても、ロック画面が前に出る'
  foreach ($k in @(
      @{ n = 'Win'; v = 0x5B }, @{ n = 'Win+D'; v = 0x5B, 0x44 }, @{ n = 'Alt+Tab'; v = 0x12, 0x09 },
      @{ n = 'Alt+F4'; v = 0x12, 0x73 }, @{ n = 'Ctrl+Esc'; v = 0x11, 0x1B },
      @{ n = 'Ctrl+Shift+Esc'; v = 0x11, 0x10, 0x1B })) {
    [W]::Press([byte[]]$k.v); Start-Sleep -Milliseconds 700
    Assert (Test-Covers) "$($k.n) を押しても、ロック画面のまま"
  }
  Shot 'still-locked'

  Stop-Process -Id (Get-Screen).ProcessId -Force
  Start-Sleep 1
  Wait-For '画面を強制終了しても、ロック画面が戻る' 20 { Test-Covers }
  Start-Sleep 2

  Send-Text 'taro{TAB}'; Send-Text 'wrong{ENTER}'; Start-Sleep 3
  Assert (Test-Covers) '間違ったパスワードではロックが外れない'
  Shot 'wrong-password'
  Start-Sleep 3
  Send-Text 'taro-pass{ENTER}'
  Wait-For '正しいパスワードで、作業画面に戻る' 15 { -not (Test-Visible) }
  $loggedIn = Get-Date
  Start-Sleep 1
  Assert (-not (Test-Policy)) '利用中は、タスクマネージャーを使える'
  Shot 'in-session'

  Wait-For '無操作が続くと、予告が出る' 80 { Test-Visible }
  Start-Sleep 1; Shot 'warning'
  Assert (((Get-Date) - $loggedIn).TotalSeconds -gt 45) '予告が早すぎない'
  [W]::Press([byte[]](0x10)) # Shift
  Wait-For '操作すると、予告が消えて作業画面に戻る' 5 { -not (Test-Visible) }
  Wait-For '無操作が続くと、もう一度予告が出る' 80 { Test-Visible }
  Wait-For '予告のあと、自動でロックする' 75 { Test-Policy }
  Start-Sleep 2; Shot 'auto-locked'
  Assert (Test-Covers) '自動ロックのあと、ロック画面が全体に出る'
  Assert-Corners '自動ロックのあと'
  $actions = node $seed logs $org.token
  Assert ($actions -eq 'login,logout') "利用ログに開始と終了が残る（$actions）"

  Send-Text 'taro{TAB}'; Send-Text 'taro-pass{ENTER}'
  Wait-For 'もう一度ログインできる' 15 { -not (Test-Visible) }
  Start-Sleep 1
  [W]::Press([byte[]](0x11, 0x12, 0x10, 0x51))
  Wait-For 'テスト版は Ctrl+Alt+Shift+Q で終了できる' 15 { -not (Get-Process ([IO.Path]::GetFileNameWithoutExtension($Exe)) -ErrorAction SilentlyContinue) }
  Assert (-not (Test-Policy)) '終了後は、タスクマネージャーを使える'
  $actions = node $seed logs $org.token
  Assert ($actions -eq 'login,logout,login,logout') "終了したときも、利用終了が残る（$actions）"
} finally {
  Get-Content (Join-Path $data 'error.log') -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "error.log: $_" }
  Get-Process ([IO.Path]::GetFileNameWithoutExtension($Exe)) -ErrorAction SilentlyContinue | Stop-Process -Force
  if ($notepad) { Stop-Process -Id $notepad.Id -Force -ErrorAction SilentlyContinue }
  Remove-Item -Recurse -Force $data -ErrorAction SilentlyContinue
}
