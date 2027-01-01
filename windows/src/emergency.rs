//! 緊急解除コード。インターネットにつながらないときだけ、サーバーなしでロックを開ける。
//!
//! PC に保存するのはコードの SHA-256 だけ。コードは 32^16 通りなので、元には戻せない。
//! 使った記録はファイルに残し、つながったときに送る。

use std::{fs, path::PathBuf, time::UNIX_EPOCH};

use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::{
    api::{self, EmergencyUse, sha256_hex},
    platform,
};

#[derive(Serialize, Deserialize)]
struct Saved {
    org: String,
    hash: String,
}

fn file(name: &str) -> PathBuf {
    platform::data_dir().join(name)
}

fn read<T: DeserializeOwned>(name: &str) -> Option<T> {
    serde_json::from_slice(&fs::read(file(name)).ok()?).ok()
}

fn write(name: &str, value: &impl Serialize) {
    let result = fs::create_dir_all(platform::data_dir())
        .and_then(|()| fs::write(file(name), serde_json::to_vec(value)?));
    if let Err(e) = result {
        crate::log(&format!("{name} を保存できませんでした: {e}"));
    }
}

const HASH: &str = "emergency.json";
const USES: &str = "emergency-uses.json";

/// サーバーから受け取った、今のコードの SHA-256 を覚える
pub fn remember(org: &str, hash: Option<String>) {
    match hash {
        Some(hash) => write(HASH, &Saved { org: org.into(), hash }),
        None => drop(fs::remove_file(file(HASH))),
    }
}

pub fn available(org: &str) -> bool {
    read::<Saved>(HASH).is_some_and(|s| s.org == org)
}

fn normalize(code: &str) -> String {
    code.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_uppercase()).collect()
}

fn matches(code: &str, hash: &str) -> bool {
    sha256_hex(&normalize(code)) == hash
}

fn now() -> u64 {
    UNIX_EPOCH.elapsed().map_or(0, |d| d.as_millis() as u64)
}

/// コードが正しければ、利用開始を記録して、記録の番号を返す
pub fn unlock(org: &str, code: &str) -> Option<String> {
    let saved = read::<Saved>(HASH).filter(|s| s.org == org)?;
    if !matches(code, &saved.hash) {
        return None;
    }
    let started_at = now();
    let id = sha256_hex(&format!("{}:{}:{started_at}", platform::device_name(), std::process::id()));
    let token = sha256_hex(&format!("report:{}", normalize(code)));
    let mut uses: Vec<EmergencyUse> = read(USES).unwrap_or_default();
    uses.push(EmergencyUse { id: id.clone(), org: org.into(), token, started_at, ended_at: None });
    write(USES, &uses);
    Some(id)
}

pub fn end(id: &str) {
    let mut uses: Vec<EmergencyUse> = read(USES).unwrap_or_default();
    if let Some(u) = uses.iter_mut().find(|u| u.id == id) {
        u.ended_at = Some(now());
        write(USES, &uses);
    }
}

/// たまっている記録を送る。ロック中（誰も使っていないとき）に呼ぶこと
pub fn send_uses() {
    let Some(uses) = read::<Vec<EmergencyUse>>(USES) else { return };
    let device = platform::device_name();
    let left: Vec<_> = uses.iter().filter(|u| !api::report_emergency(u, &device)).collect();
    if left.is_empty() {
        let _ = fs::remove_file(file(USES));
    } else if left.len() < uses.len() {
        write(USES, &left);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_ignores_case_and_separators() {
        // printf ABCDEFGH23456789 | sha256sum
        let hash = sha256_hex("ABCDEFGH23456789");
        assert!(matches("abcd-efgh-2345-6789", &hash));
        assert!(matches(" ABCD EFGH 2345 6789 ", &hash));
        assert!(!matches("ABCD-EFGH-2345-6788", &hash));
        assert!(!matches("", &hash));
    }
}
