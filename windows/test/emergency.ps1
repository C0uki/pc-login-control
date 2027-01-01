# サーバーにつながらないときの緊急解除を確認する（with-server.ps1 から動かす）
param([Parameter(Mandatory)][string]$Exe)
. (Join-Path $PSScriptRoot 'lib.ps1')
$data = Join-Path $env:LOCALAPPDATA 'PCLoginControl'
if (Test-Path $data) { throw "既に設定があります: $data" }
$org = node $seed create | ConvertFrom-Json
function Open-Emergency {
  # パスワード欄から、ログイン → スマホ承認 → 緊急解除 の順に進む
  foreach ($i in 1..3) { Send-Text '{TAB}' }; Send-Text ' '; Start-Sleep 1
}
try {
  Start-Process $Exe
  Wait-For '初期設定の画面が出る' 40 { Test-Covers }
  Start-Sleep 2; Send-Text $org.orgCode; Send-Text '{ENTER}'
  Wait-For 'ロックする' 15 { Test-Policy }
  Wait-For '緊急解除コードの照合用データを受け取る' 15 { Test-Path "$data\emergency.json" }
  $raw = $org.emergencyCode.Replace('-', '')
  Assert (-not (Select-String -Path "$data\*.json" -Pattern $raw -SimpleMatch)) 'コードそのものは、PCに保存しない'

  Stop-Server
  Send-Text 'taro{TAB}'; Send-Text 'taro-pass{ENTER}'; Start-Sleep 6
  Assert (Test-Covers) 'サーバーが止まると、いつものログインはできない'
  Shot 'offline'
  Open-Emergency; Shot 'emergency'
  Send-Text 'ABCD-EFGH-2345-6789'; Send-Text '{ENTER}'; Start-Sleep 6
  Assert (Test-Covers) '間違ったコードでは開かない'
  Shot 'emergency-wrong'
  Send-Text '^a'; Send-Text $org.emergencyCode.ToLower(); Send-Text '{ENTER}'
  Wait-For '緊急解除コードで開く' 20 { -not (Test-Visible) }
  Assert (-not (Select-String -Path "$data\*.json" -Pattern $raw -SimpleMatch)) '使ったあとも、コードそのものは保存しない'
  Start-Sleep 2

  Stop-Process -Id (Get-Screen).ProcessId -Force
  Wait-For '利用中に落ちると、ロックに戻る' 20 { Test-Covers }
  Start-Server
  Wait-For 'つながると、使った記録が届く' 60 { (node $seed logs $org.token) -eq 'login(emergency)' }
  Wait-For '届いた記録は、PCから消える' 10 { -not (Test-Path "$data\emergency-uses.json") }
  Start-Sleep 16; Shot 'online-again'
  Send-Text 'taro{TAB}'; Send-Text 'taro-pass{ENTER}'
  Wait-For 'つながったあとは、いつものログインができる' 15 { -not (Test-Visible) }
  Start-Sleep 1; [W]::Press([byte[]](0x11, 0x12, 0x10, 0x51))
  Wait-For '終了できる' 15 { -not (Get-Process ([IO.Path]::GetFileNameWithoutExtension($Exe)) -ErrorAction SilentlyContinue) }
} finally {
  Get-Content (Join-Path $data 'error.log') -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "error.log: $_" }
  Get-Process ([IO.Path]::GetFileNameWithoutExtension($Exe)) -ErrorAction SilentlyContinue | Stop-Process -Force
}
