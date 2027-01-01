# 環境を変えて確認する：一般ユーザー（管理者権限なし）、日本語入力、2台目の画面
# ユーザーの追加、言語とドライバーのインストールを伴うため、使い捨ての仮想マシンだけで実行すること。
param([Parameter(Mandatory)][string]$Exe, [ValidateSet('user', 'ime', 'monitor')][string[]]$Only = @('user', 'ime', 'monitor'))
if (-not $env:GITHUB_ACTIONS) { throw '使い捨ての仮想マシン（GitHub Actions）だけで実行してください' }
. (Join-Path $PSScriptRoot 'lib.ps1')
$process = [IO.Path]::GetFileNameWithoutExtension($Exe)
$data = Join-Path $env:LOCALAPPDATA 'PCLoginControl'

function Stop-App {
  [W]::Press([byte[]](0x11, 0x12, 0x10, 0x51))
  Wait-For '終了できる' 15 { -not (Get-Process $process -ErrorAction SilentlyContinue) }
  Remove-Item -Recurse -Force $data -ErrorAction SilentlyContinue
}
function Test-User {
  $password = [guid]::NewGuid().ToString() + 'aA1!'
  $secure = ConvertTo-SecureString $password -AsPlainText -Force
  New-LocalUser staff -Password $secure | Out-Null
  Add-LocalGroupMember Users staff -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force C:\pclc | Out-Null
  Copy-Item $Exe C:\pclc
  [Environment]::SetEnvironmentVariable('PCLC_API_URL', $env:PCLC_API_URL, 'Machine')
  $org = node $seed create | ConvertFrom-Json
  Start-Process "C:\pclc\$name" -WorkingDirectory C:\pclc -LoadUserProfile -UseNewEnvironment -Credential ([pscredential]::new('staff', $secure))
  Wait-For '一般ユーザーでも、初期設定の画面が全体に出る' 60 { Test-Covers }
  $owner = (Invoke-CimMethod -InputObject (Get-Screen) -MethodName GetOwner).User
  Assert ($owner -eq 'staff') "一般ユーザーとして動いている（$owner）"
  Start-Sleep 2; Send-Text $org.orgCode; Send-Text '{ENTER}'; Start-Sleep 4
  Shot 'user-locked'
  foreach ($k in @(@{ n = 'Win'; v = 0x5B }, @{ n = 'Alt+Tab'; v = 0x12, 0x09 }, @{ n = 'Alt+F4'; v = 0x12, 0x73 }, @{ n = 'Ctrl+Shift+Esc'; v = 0x11, 0x10, 0x1B })) {
    [W]::Press([byte[]]$k.v); Start-Sleep -Milliseconds 700
    Assert-Holds "一般ユーザー：$($k.n) を押しても、ロック画面のまま"
    Write-Host "ok   一般ユーザー：$($k.n) を押しても、ロック画面のまま"
  }
  $sid = (Get-LocalUser staff).SID.Value
  $policy = (Get-ItemProperty "Registry::HKEY_USERS\$sid\Software\Microsoft\Windows\CurrentVersion\Policies\System" -ErrorAction SilentlyContinue).DisableTaskMgr
  Write-Host "info 一般ユーザーの DisableTaskMgr = '$policy'"
  Send-Text 'taro{TAB}'; Send-Text 'taro-pass{ENTER}'
  Wait-For '一般ユーザーでも、ログインできる' 15 { -not (Test-Visible) }
  # このテストは管理者として動くため、ここで開くメモ帳も管理者権限になる
  $admin = Start-Process notepad -PassThru
  Wait-For '管理者権限のアプリを前に出した' 15 { [W]::ForegroundPid() -eq $admin.Id }
  Wait-For '管理者権限のアプリが前にあっても、自動ロックで画面を覆う' 200 { (node $seed logs $org.token) -eq 'login,logout' -and (Test-Covers) }
  Shot 'user-over-admin'
  Start-Sleep 2
  [W]::Press([byte[]](0x5B)); Start-Sleep 1
  Assert-Holds 'そのあと Win を押しても、ロック画面のまま'
  Write-Host 'ok   そのあと Win を押しても、ロック画面のまま'
  Stop-Process $admin -Force
  Stop-App
}
function Test-Ime {
  Write-Host "info $(Get-Date -f T) 日本語の追加を始める"
  Add-WindowsCapability -Online -Name 'Language.Basic~~~ja-JP~0.0.1.0' | Out-String | ForEach-Object { Write-Host "info $_" }
  Write-Host "info $(Get-Date -f T) 追加が終わった"
  Set-WinUserLanguageList ja-JP -Force
  Set-WinDefaultInputMethodOverride -InputTip '0411:{03B5835F-F03C-411B-9CE2-AA23E1171E36}{A76C93D9-5523-4E90-AAFA-4DB112F9AC76}'
  Write-Host "info $(Get-Date -f T) 日本語に切り替えた"
  Start-Process ctfmon; Start-Sleep 5
  # 比べるために、メモ帳でも同じように入力する
  $notepad = Start-Process notepad -PassThru; Start-Sleep 5
  [W]::Press([byte[]](0x16)); Start-Sleep 1
  Send-Slowly 'taro'; Start-Sleep 1; Shot 'ime-notepad-1'; [W]::Press([byte[]](0x0D)); Start-Sleep 1
  Send-Slowly 'taro'; Start-Sleep 1; Shot 'ime-notepad-2'
  Stop-Process $notepad -Force

  $org = node $seed create | ConvertFrom-Json
  Start-Process $Exe
  Wait-For '初期設定の画面が出る' 60 { Test-Covers }
  Start-Sleep 3
  [W]::Press([byte[]](0x16)); Start-Sleep 1 # 日本語入力をオンにする
  Send-Text $org.orgCode; Shot 'ime-code'; Send-Text '{ENTER}'
  Wait-For '日本語入力がオンでも、組織コードを入力できる' 15 { Test-Policy }
  Start-Sleep 2
  [W]::Press([byte[]](0x16)); Start-Sleep 1
  Send-Slowly 'taro'; Start-Sleep 1; Shot 'ime-typing-1'
  [W]::Press([byte[]](0x0D)); Start-Sleep 1
  [W]::Press([byte[]](0x11, 0x41)); Start-Sleep 1; [W]::Press([byte[]](0x08)); Start-Sleep 1
  Send-Slowly 'taro'; Start-Sleep 1; Shot 'ime-typing-2'
  Send-Text '{ENTER}'; Start-Sleep 1; Shot 'ime-committed'
  Send-Text '{TAB}'; Send-Text 'taro-pass'; Shot 'ime-password'
  Send-Text '{ENTER}'
  Wait-For '日本語入力がオンでも、日本語のIDとパスワードでログインできる' 15 { -not (Test-Visible) }
  $users = node $seed users $org.token | ConvertFrom-Json
  Assert ("$users" -eq 'たろ') "かなに変換されたIDで記録される（$users）"
  Stop-App
}
function Test-Monitor {
  winget install --id VirtualDrivers.Virtual-Display-Driver --exact --silent --accept-source-agreements --accept-package-agreements 2>&1 | ForEach-Object { Write-Host "winget: $_" }
  $vdd = (Get-Item "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\VirtualDrivers.Virtual-Display-Driver*").FullName
  $driver = "$vdd\SignedDrivers\x86\VDD"
  New-Item -ItemType Directory -Force C:\VirtualDisplayDriver | Out-Null
  Copy-Item "$driver\vdd_settings.xml" C:\VirtualDisplayDriver
  $cert = (Get-AuthenticodeSignature "$driver\mttvdd.cat").SignerCertificate
  Write-Host "vdd signer: $($cert.Subject)"
  Export-Certificate -Cert $cert -FilePath C:\VirtualDisplayDriver\signer.cer | Out-Null
  Import-Certificate C:\VirtualDisplayDriver\signer.cer -CertStoreLocation Cert:\LocalMachine\TrustedPublisher | Out-Null
  $devcon = "$vdd\Dependencies\devcon.exe"
  & $devcon install "$driver\MttVDD.inf" 'Root\MttVDD' 2>&1 | ForEach-Object { Write-Host "vdd $_" }
  Start-Sleep 5; DisplaySwitch.exe /extend; Start-Sleep 5
  Get-PnpDevice -Class Display, Monitor -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "display: $($_.Status) $($_.FriendlyName)" }
  Wait-For '2台目の画面がつながる' 30 { [W]::GetSystemMetrics(80) -ge 2 }
  $second = ([System.Windows.Forms.Screen]::AllScreens | Where-Object { -not $_.Primary } | Select-Object -First 1).Bounds
  Write-Host "info 2台目: $second"
  $x = $second.X + [int]($second.Width / 2); $y = $second.Y + [int]($second.Height / 2)
  function Test-Covered { $p = Get-Screen; $p -and [W]::PidAt($x, $y) -eq $p.ProcessId }
  function Test-Black {
    $bmp = [System.Drawing.Bitmap]::new($second.Width, $second.Height)
    $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($second.Location, [System.Drawing.Point]::Empty, $second.Size); $g.Dispose()
    $script:step++; $bmp.Save((Join-Path $out ('{0:d2}-second.png' -f $script:step)))
    $found = foreach ($p in @(0, 0), @(($second.Width - 1), 0), @(0, ($second.Height - 1)), @(($second.Width - 1), ($second.Height - 1)), @([int]($second.Width / 2), [int]($second.Height / 2))) { $bmp.GetPixel($p[0], $p[1]).Name }
    $bmp.Dispose()
    @($found | Where-Object { $_ -ne 'ff000000' }).Count -eq 0
  }
  $org = node $seed create | ConvertFrom-Json
  Start-Process $Exe
  Wait-For '画面が2台でも、初期設定の画面が主画面全体に出る' 60 { Test-Covers }
  Start-Sleep 2; Assert (-not (Test-Covered)) '設定前は、2台目の画面を隠さない'
  Send-Text $org.orgCode; Send-Text '{ENTER}'
  Wait-For 'ロックすると、2台目の画面も隠れる' 15 { Test-Covered }
  Start-Sleep 1; Shot 'two-locked'
  Assert (Test-Black) '2台目の画面が、端まで黒い'
  Send-Text 'taro{TAB}'; Send-Text 'taro-pass{ENTER}'
  Wait-For 'ログインすると、2台目の画面も使える' 15 { -not (Test-Visible) -and -not (Test-Covered) }
  Wait-For '自動ロックでも、2台目の画面が隠れる' 200 { Test-Covered }
  & $devcon disable 'Root\MttVDD' | Out-Null; Start-Sleep 5
  Assert ([W]::GetSystemMetrics(80) -eq 1) '2台目の画面を外した'
  Assert (Test-Covers) '2台目の画面を外しても、ロック画面のまま'
  & $devcon enable 'Root\MttVDD' | Out-Null
  Wait-For '2台目の画面をつなぎ直した' 30 { [W]::GetSystemMetrics(80) -ge 2 }
  Wait-For 'ロック中につないだ画面も隠れる' 10 { Test-Covered }
  Assert (Test-Covers) 'つなぎ直しても、ロック画面のまま'
  Stop-App
}
try {
  if ($Only -contains 'user') { Test-User }
  if ($Only -contains 'ime') { Test-Ime }
  if ($Only -contains 'monitor') { Test-Monitor }
} finally {
  foreach ($d in $data, 'C:\Users\staff\AppData\Local\PCLoginControl') {
    Get-Content (Join-Path $d 'error.log') -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "error.log: $_" }
  }
  Get-Process $process -ErrorAction SilentlyContinue | Stop-Process -Force
}
