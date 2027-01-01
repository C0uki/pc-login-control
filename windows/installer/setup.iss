; PCアプリのインストーラー（Inno Setup 6）
;   iscc /DExe=<実行ファイル> /DVersion=<版> setup.iss
; 画面を出さずに入れる場合:  PCLoginControl-Setup.exe /VERYSILENT /ORG=K7QM-4XPD
#define Name "PC Login Control"
#define ExeName "pc-login-control.exe"
#define Task "PC Login Control"

[Setup]
AppId={{6B0C2B1E-3D0B-4C0E-9B57-8B3A4E1D7F25}
AppName={#Name}
AppVersion={#Version}
DefaultDirName={autopf}\{#Name}
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
CloseApplications=no
OutputDir=out
OutputBaseFilename=PCLoginControl-Setup
WizardStyle=modern

[Languages]
Name: "ja"; MessagesFile: "compiler:Languages\Japanese.isl"

[Files]
Source: "{#Exe}"; DestDir: "{app}"; DestName: "{#ExeName}"; Flags: ignoreversion
Source: "task.xml"; DestDir: "{app}"; Flags: ignoreversion; AfterInstall: FillTask
Source: "{tmp}\org.json"; DestDir: "{app}"; Flags: external ignoreversion skipifsourcedoesntexist

[Run]
Filename: "{app}\{#ExeName}"; Parameters: "--auto"; Description: "今すぐロックを始める"; Flags: postinstall nowait skipifsilent runasoriginaluser

[UninstallDelete]
Type: files; Name: "{app}\org.json"

[Registry]
; ロック中に止めたタスクマネージャーを、削除のあとに使えるようにする
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Policies\System"; ValueType: none; ValueName: "DisableTaskMgr"; Flags: uninsdeletevalue dontcreatekey

[Code]
var
  OrgPage: TInputQueryWizardPage;

function RunHidden(const FileName, Params: String): Boolean;
var
  Code: Integer;
begin
  Result := Exec(FileName, Params, '', SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
end;

// 先に自動起動を止めないと、終了させてもすぐに起動し直してしまう
procedure StopApp;
begin
  RunHidden(ExpandConstant('{sys}\schtasks.exe'), '/Delete /F /TN "{#Task}"');
  RunHidden(ExpandConstant('{sys}\taskkill.exe'), '/F /IM {#ExeName}');
  Sleep(500);
end;

function HasOrg: Boolean;
begin
  Result := FileExists(ExpandConstant('{autopf}\{#Name}\org.json'));
end;

// 組織コードを確かめる。問題があれば、その説明を返す
function CheckOrg: String;
var
  Code: String;
  I: Integer;
begin
  Result := '';
  Code := Uppercase(Trim(OrgPage.Values[0]));
  if Code = '' then begin
    if not HasOrg then
      Result := '組織コードを入力してください。';
    exit;
  end;
  for I := 1 to Length(Code) do
    if Pos(Code[I], 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-') = 0 then begin
      Result := '組織コードは、半角の英数字で入力してください。';
      exit;
    end;
  ExtractTemporaryFile(ExtractFileName('{#Exe}'));
  if not RunHidden(ExpandConstant('{tmp}\') + ExtractFileName('{#Exe}'),
    '--set-org ' + Code + ' "' + ExpandConstant('{tmp}\org.json') + '"') then
    Result := '組織コードを確認できませんでした。コードが正しいか、インターネットにつながっているかを確かめてください。';
end;

procedure InitializeWizard;
var
  Note: String;
begin
  Note := '管理コンソールの「設定」に表示されている組織コードを入力してください。';
  if HasOrg then
    Note := Note + #13#10 + '今の組織のまま更新するときは、空欄のまま進んでください。';
  OrgPage := CreateInputQueryPage(wpWelcome, '組織コード', 'このPCを使う組織を設定します。', Note);
  OrgPage.Add('組織コード（例: K7QM-4XPD）', False);
  OrgPage.Values[0] := ExpandConstant('{param:ORG|}');
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Message: String;
begin
  Result := True;
  if (CurPageID = OrgPage.ID) and not WizardSilent then begin
    Message := CheckOrg;
    if Message <> '' then begin
      MsgBox(Message, mbError, MB_OK);
      Result := False;
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if WizardSilent then
    Result := CheckOrg;
  if Result = '' then
    StopApp;
end;

procedure FillTask;
var
  Path: String;
  Raw: AnsiString;
  Text: String;
begin
  Path := ExpandConstant('{app}\task.xml');
  LoadStringFromFile(Path, Raw);
  Text := String(Raw);
  StringChangeEx(Text, '@EXE@', ExpandConstant('{app}\{#ExeName}'), True);
  SaveStringToFile(Path, AnsiString(Text), False);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    if not RunHidden(ExpandConstant('{sys}\schtasks.exe'), '/Create /F /TN "{#Task}" /XML "' + ExpandConstant('{app}\task.xml') + '"') then
      RaiseException('自動起動を登録できませんでした。もう一度インストールしてください。');
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    StopApp;
end;
