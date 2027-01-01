# 実地テストの共通部分。$Exe を決めてから読み込む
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
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  // 前面の窓と、画面の中央に見えている窓
  public static string Describe() {
    var o = "";
    foreach (var h in new[] { GetForegroundWindow(), WindowFromPoint(new Point { X = GetSystemMetrics(0) / 2, Y = GetSystemMetrics(1) / 2 }) }) {
      var c = new System.Text.StringBuilder(200); var t = new System.Text.StringBuilder(200); uint p; Rect r;
      GetClassName(h, c, 200); GetWindowText(h, t, 200); GetWindowThreadProcessId(h, out p); GetWindowRect(h, out r);
      o += string.Format("[{0} '{1}' pid={2} {3},{4}-{5},{6}] ", c, t, p, r.L, r.T, r.R, r.B);
    }
    return o;
  }
  public static uint PidAt(int x, int y) { uint p; GetWindowThreadProcessId(WindowFromPoint(new Point { X = x, Y = y }), out p); return p; }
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
  Write-Host "foreground at failure: $script:seen"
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
# 人が打つくらいの速さで入力する（英小文字だけ）
function Send-Slowly([string]$text) { foreach ($c in $text.ToUpper().ToCharArray()) { [W]::Press([byte[]]([int]$c)); Start-Sleep -Milliseconds 150 } }
$seed = Join-Path $PSScriptRoot 'seed.mjs'
$name = [IO.Path]::GetFileName($Exe)
function Get-Screen { Get-CimInstance Win32_Process -Filter "Name='$name'" | Where-Object CommandLine -like '*--screen*' | Select-Object -First 1 }
function Test-Front { $p = Get-Screen; $p -and [W]::ForegroundPid() -eq $p.ProcessId }
# 予告は、入力を奪わずに表示だけ前に出ることがある
function Test-Visible { $p = Get-Screen; $p -and [W]::VisiblePid() -eq $p.ProcessId }
function Test-Covers {
  $r = [W+Rect]::new()
  [W]::GetWindowRect([W]::GetForegroundWindow(), [ref]$r) | Out-Null
  $ok = (Test-Front) -and (Test-Visible) -and $r.L -le 0 -and $r.T -le 0 -and $r.R -ge [W]::GetSystemMetrics(0) -and $r.B -ge [W]::GetSystemMetrics(1)
  if (-not $ok) { $script:seen = [W]::Describe() }
  $ok
}
# 他のアプリが入力を奪うことはあっても、画面は常に覆ったままで、入力もすぐに取り戻す
function Assert-Holds([string]$what) {
  if (Test-Covers) { return }
  Assert (Test-Visible) "$what（画面を覆っている）"
  foreach ($i in 1..10) { if (Test-Covers) { Write-Host "info 前面を取り戻した: $script:seen"; return }; Start-Sleep -Milliseconds 100 }
  Assert $false $what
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
