# インストーラーを作る:  pwsh installer/build.ps1 <実行ファイル> <出力先のフォルダー>
param([Parameter(Mandatory)][string]$Exe, [Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = 'Stop'
$iscc = "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe"
if (-not (Test-Path $iscc)) { choco install innosetup -y --no-progress; if ($LASTEXITCODE) { throw 'Inno Setup を入れられませんでした' } }
$version = (Select-String -Path (Join-Path $PSScriptRoot '../Cargo.toml') -Pattern '^version = "(.+)"').Matches[0].Groups[1].Value
& $iscc /Qp "/DExe=$((Resolve-Path $Exe).Path)" "/DVersion=$version" "/O$Out" (Join-Path $PSScriptRoot 'setup.iss')
if ($LASTEXITCODE) { throw 'インストーラーを作れませんでした' }
