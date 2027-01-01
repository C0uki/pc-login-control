//! サーバーの API クライアント。応答の形は cloudflare/src/handlers.ts に合わせる。

use std::{sync::LazyLock, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const API_URL: &str = "https://pc-login-control.c0uki.com/api";

pub type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Org {
    pub code: String,
    pub name: String,
}

/// PC を利用中の人。token は利用終了の記録に使う
#[derive(Clone, Debug, PartialEq)]
pub struct User {
    pub id: String,
    pub name: String,
    pub token: String,
    /// 0 = 自動ロックしない
    pub auto_lock_minutes: u64,
    /// 緊急解除で使っている。token は記録の番号
    pub emergency: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Approval {
    pub request_id: String,
    pub user_name: String,
    /// PC とスマホで見比べる2桁の番号
    pub match_code: String,
}

#[derive(Debug, PartialEq)]
pub enum ApprovalStatus {
    Pending,
    Approved(User),
    Denied,
    Expired,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Reply {
    success: bool,
    message: String,
    code: String,
    emergency_hash: Option<String>,
    token: Option<String>,
    user_id: Option<String>,
    user_name: Option<String>,
    auto_lock_minutes: u64,
    org_code: Option<String>,
    org_name: Option<String>,
    request_id: Option<String>,
    match_code: Option<String>,
    status: Option<String>,
}

static AGENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(10)))
        .http_status_as_error(false)
        // 接続先の証明書は、OS に登録された認証局で確認する
        .tls_config(
            ureq::tls::TlsConfig::builder()
                .provider(ureq::tls::TlsProvider::NativeTls)
                .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                .build(),
        )
        .build()
        .into()
});

fn api_url() -> String {
    if cfg!(feature = "test-build")
        && let Ok(url) = std::env::var("PCLC_API_URL")
    {
        return url;
    }
    API_URL.to_owned()
}

pub const TIMEOUT: &str = "タイムアウトしました。ネットワークを確認してください。";
pub const NO_CONNECTION: &str = "サーバーに接続できません。インターネット接続を確認してください。";

fn post(body: Value) -> Result<Reply> {
    parse(&send(body)?)
}

fn send(body: Value) -> Result<String> {
    AGENT
        .post(api_url())
        .content_type("application/json")
        .send(body.to_string())
        .and_then(|mut res| res.body_mut().read_to_string())
        .map_err(|e| match e {
            ureq::Error::Timeout(_) => TIMEOUT.to_owned(),
            _ => NO_CONNECTION.to_owned(),
        })
}

fn parse(text: &str) -> Result<Reply> {
    let reply: Reply = serde_json::from_str(text)
        .map_err(|_| "サーバーの応答を読み取れませんでした。時間をおいてお試しください。")?;
    if reply.success { Ok(reply) } else { Err(reply.message) }
}

const BROKEN: &str = "サーバーの応答が正しくありません。時間をおいてお試しください。";

fn user_from(r: Reply) -> Result<User> {
    let id = r.user_id.ok_or(BROKEN)?;
    Ok(User {
        name: r.user_name.filter(|n| !n.is_empty()).unwrap_or_else(|| id.clone()),
        id,
        token: r.token.ok_or(BROKEN)?,
        auto_lock_minutes: r.auto_lock_minutes,
        emergency: false,
    })
}

/// 平文パスワード → SHA-256（小文字の16進数）
fn hash_password(password: &str) -> String {
    sha256_hex(password)
}

pub fn sha256_hex(text: &str) -> String {
    Sha256::digest(text).iter().map(|b| format!("{b:02x}")).collect()
}

pub fn org_info(code: &str) -> Result<Org> {
    let r = post(json!({ "action": "orgInfo", "orgId": code }))?;
    Ok(Org { code: r.org_code.ok_or(BROKEN)?, name: r.org_name.unwrap_or_default() })
}

/// 緊急解除コードの SHA-256。None = 発行されていない
pub fn emergency_hash(org: &str) -> Result<Option<String>> {
    Ok(post(json!({ "action": "orgInfo", "orgId": org }))?.emergency_hash)
}

/// 緊急解除で使った記録。サーバーにつながるまで、ファイルに残しておく
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EmergencyUse {
    pub id: String,
    pub org: String,
    pub token: String,
    /// UNIX 時間（ミリ秒）
    pub started_at: u64,
    pub ended_at: Option<u64>,
}

/// 記録を送る。true = もう送らなくてよい（受け付けられたか、何度送っても受け付けられない）
pub fn report_emergency(r: &EmergencyUse, device: &str) -> bool {
    let sent = send(json!({
        "action": "reportEmergency", "orgId": r.org, "reportToken": r.token, "reportId": r.id,
        "deviceName": device, "startedAt": r.started_at, "endedAt": r.ended_at,
    }));
    let reply = sent.ok().and_then(|text| serde_json::from_str::<Reply>(&text).ok());
    reply.is_some_and(|r| r.success || r.code == "invalid")
}

fn login_as(client: &str, org: &str, user_id: &str, password: &str) -> Result<User> {
    user_from(post(json!({
        "action": "login",
        "client": client,
        "orgId": org,
        "userId": user_id,
        "passwordHash": hash_password(password),
    }))?)
}

pub fn login(org: &str, user_id: &str, password: &str) -> Result<User> {
    login_as("pc", org, user_id, password)
}

/// 組織の管理者パスワードを確認する。利用ログには残らない。
/// 2段階認証を設定している管理者は、コードがないと確認できない
pub fn verify_admin(org: &str, password: &str, totp: &str) -> Result<()> {
    let r = post(json!({
        "action": "login",
        "client": "mobile",
        "orgId": org,
        "userId": "MASTER",
        "passwordHash": hash_password(password),
        "totp": totp,
    }))?;
    if let Some(token) = r.token {
        std::thread::spawn(move || logout(&token));
    }
    Ok(())
}

/// 利用終了を記録する
pub fn logout(token: &str) -> Result<()> {
    post(json!({ "action": "logout", "token": token })).map(drop)
}

pub fn request_approval(org: &str, user_id: &str, device: &str) -> Result<Approval> {
    let r = post(json!({ "action": "requestApproval", "orgId": org, "userId": user_id, "deviceName": device }))?;
    Ok(Approval {
        request_id: r.request_id.ok_or(BROKEN)?,
        user_name: r.user_name.unwrap_or_else(|| user_id.to_owned()),
        match_code: r.match_code.ok_or(BROKEN)?,
    })
}

pub fn check_approval(org: &str, request_id: &str) -> Result<ApprovalStatus> {
    let r = post(json!({ "action": "checkApproval", "orgId": org, "requestId": request_id }))?;
    Ok(match r.status.as_deref() {
        Some("approved") => ApprovalStatus::Approved(user_from(r)?),
        Some("denied") => ApprovalStatus::Denied,
        Some("expired") => ApprovalStatus::Expired,
        _ => ApprovalStatus::Pending,
    })
}

pub fn cancel_approval(org: &str, request_id: &str) -> Result<()> {
    post(json!({ "action": "cancelApproval", "orgId": org, "requestId": request_id })).map(drop)
}

pub fn online() -> bool {
    AGENT.get(api_url()).call().is_ok_and(|r| r.status().is_success())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_hash_matches_the_other_clients() {
        assert_eq!(
            hash_password("パスワード123"),
            // printf 'パスワード123' | sha256sum
            "53f12936f99105f7fc40460480d2a19135e51d0c73ecc061de9defeb85ecc58e"
        );
    }

    #[test]
    fn login_reply() {
        let r = parse(r#"{"success":true,"message":"","token":"t","userId":"u1","userName":"","autoLockMinutes":15}"#).unwrap();
        let user = User { id: "u1".into(), name: "u1".into(), token: "t".into(), auto_lock_minutes: 15, emergency: false };
        assert_eq!(user_from(r).unwrap(), user);
    }

    #[test]
    fn failures_never_count_as_a_login() {
        assert_eq!(parse(r#"{"success":false,"message":"だめ","token":"t"}"#).err().unwrap(), "だめ");
        assert!(parse("<html>").is_err());
        assert!(parse("{}").is_err());
        assert!(user_from(parse(r#"{"success":true,"userId":"u1"}"#).unwrap()).is_err());
    }
}
