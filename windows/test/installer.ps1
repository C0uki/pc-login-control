# インストーラーを確認する。PC 全体の設定を変えるため、使い捨ての仮想マシンだけで実行すること。
param([Parameter(Mandatory)][string]$Exe) # テスト版のインストーラー
if (-not $env:GITHUB_ACTIONS) { throw '使い捨ての仮想マシン（GitHub Actions）だけで実行してください' }
$setup = $Exe; $Exe = "$env:ProgramFiles\PC Login Control\pc-login-control.exe"
. (Join-Path $PSScriptRoot 'lib.ps1')
$dir = Split-Path $Exe
$task = 'PC Login Control'
function Install([string[]]$options) {
  $log = Join-Path $out 'setup.log'
  $p = Start-Process $setup -PassThru -Wait -ArgumentList (@('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=`"$log`"") + $options)
  $p.ExitCode
}
function Get-App { Get-Process pc-login-control -ErrorAction SilentlyContinue }
[Environment]::SetEnvironmentVariable('PCLC_API_URL', $env:PCLC_API_URL, 'Machine')
$org = node $seed create | ConvertFrom-Json
try {
  Assert ((Install @()) -ne 0 -and -not (Test-Path $Exe)) '組織コードがないと、インストールしない'
  Assert ((Install '/ORG=ZZZZ-ZZZZ') -ne 0 -and -not (Test-Path $Exe)) '間違った組織コードでは、インストールしない'
  Assert ((Install "/ORG=$($org.orgCode)") -eq 0) 'インストールできる'
  Assert ((Get-Content "$dir\org.json" -Raw | ConvertFrom-Json).name -eq 'テスト商事') '組織が設定される'
  $writers = (Get-Acl "$dir\org.json").Access | Where-Object { $_.IdentityReference -match 'Users|Everyone|Authenticated' -and $_.FileSystemRights -match 'Write|Modify|FullControl' }
  Assert (-not $writers) '一般ユーザーは、設定を書き換えられない'
  $t = Get-ScheduledTask $task
  Assert ($t.Triggers[0].CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and $t.Triggers[0].Repetition.Interval -eq 'PT1M') 'サインインしたときの自動起動が登録される'

  Start-ScheduledTask $task
  Wait-For '自動起動すると、初期設定なしでロックする' 30 { Test-Covers }
  Start-Sleep 2; Shot 'installed-locked'
  Start-ScheduledTask $task; Start-Sleep 3
  Assert (@(Get-App).Count -eq 2) 'もう一度起動されても、二重にならない'
  Get-App | Stop-Process -Force; Start-Sleep 1
  Start-ScheduledTask $task
  Wait-For '見張り役ごと終了させても、次の自動起動でロックする' 30 { Test-Covers }

  Start-Process taskmgr
  Start-Sleep 3; Assert-Holds 'ロック中にタスクマネージャーを開いても、ロック画面のまま'
  Write-Host 'ok   ロック中にタスクマネージャーを開いても、ロック画面のまま'
  # 一般ユーザーは無効化の設定を書けないため、設定がない状態でも確かめる
  Remove-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Policies\System' DisableTaskMgr
  Start-Process taskmgr; Start-Sleep 4
  Write-Host "info taskmgr: $(@(Get-Process Taskmgr -ErrorAction SilentlyContinue).Count) 個"
  Shot 'taskmgr'
  Assert-Holds 'タスクマネージャーが無効でなくても、ロック画面のまま'
  Write-Host 'ok   タスクマネージャーが無効でなくても、ロック画面のまま'
  Get-Process Taskmgr -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep 2

  Send-Text 'taro{TAB}'; Send-Text 'taro-pass{ENTER}'
  Wait-For 'ログインできる' 15 { -not (Test-Visible) }
  Assert ((Install @()) -eq 0) '組織コードなしで、上書きの更新ができる'
  Assert (Test-Path "$dir\org.json") '更新しても、組織は変わらない'
  Assert (-not (Get-App)) '更新の前に、動いているアプリを止める'
  Start-ScheduledTask $task
  Wait-For '更新のあとも、自動起動でロックする' 30 { Test-Covers }

  $p = Start-Process "$dir\unins000.exe" -PassThru -Wait -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'
  Wait-For 'アンインストールすると、アプリとファイルが消える' 30 { -not (Get-App) -and -not (Test-Path $Exe) -and -not (Test-Path "$dir\org.json") }
  Assert (-not (Get-ScheduledTask $task -ErrorAction SilentlyContinue)) '自動起動も消える'
  Assert (-not (Test-Policy)) 'タスクマネージャーを使える'
} finally {
  Get-Content (Join-Path $out 'setup.log') -ErrorAction SilentlyContinue | Select-Object -Last 15 | ForEach-Object { Write-Host "info $_" }
  Get-Content "$env:LOCALAPPDATA\PCLoginControl\error.log" -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "error.log: $_" }
  Get-App | Stop-Process -Force
}
