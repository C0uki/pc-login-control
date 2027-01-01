# 手元のサーバーを起動して、テストを動かす:  pwsh test/with-server.ps1 smoke.ps1 <exe>
param([Parameter(Mandatory)][string]$Test, [Parameter(Mandatory)][string]$Exe, [string]$Only)
$ErrorActionPreference = 'Stop'
$Exe = (Resolve-Path $Exe).Path
$env:PCLC_API_URL = 'http://127.0.0.1:8787/api'
Push-Location (Join-Path $PSScriptRoot '../../cloudflare')
npm ci
npx wrangler d1 migrations apply DB --local
Set-Content smoke.vars "BASIC_USER=u`nBASIC_PASS=p"
$cloudflare = "$PWD"
Pop-Location
function Start-Server {
  $global:server = Start-Process node -PassThru -NoNewWindow -WorkingDirectory $cloudflare -ArgumentList 'node_modules/wrangler/bin/wrangler.js', 'dev', '--local', '--port', '8787', '--env-file', 'smoke.vars'
  foreach ($i in 1..60) { try { Invoke-RestMethod $env:PCLC_API_URL | Out-Null; break } catch { Start-Sleep 1 } }
}
function Stop-Server { taskkill /T /F /PID $global:server.Id | Out-Null }
Start-Server
if ($env:GITHUB_ACTIONS) {
  # 仮想の Windows 11 では、Windows の初期設定の画面が前に出たままになっている
  Get-Process WWAHost, UserOOBEBroker, CloudExperienceHost* -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "info 閉じる: $($_.Name)"; Stop-Process $_ -Force }
  Start-Sleep 5
  (New-Object -ComObject WScript.Shell).SendKeys('{ESC}') # 続けて開くスタートメニューを閉じる
  Start-Sleep 2
}
try { if ($Only) { & (Join-Path $PSScriptRoot $Test) $Exe $Only } else { & (Join-Path $PSScriptRoot $Test) $Exe } } finally { Stop-Server }
