-- =====================================================
-- 複数の管理者 / 復旧コード / 操作履歴 / ログの保存期間
--   追加のみ（既存の列・データは変更しません）。
-- =====================================================

alter table users add column role text not null default 'member' check (role in ('member', 'admin'));

alter table organizations add column recovery_hash text;                         -- 復旧コードの SHA-256
alter table organizations add column log_retention_days integer not null default 0; -- 0 = 無期限

-- 管理操作の履歴（誰が・何を・誰に）
create table audit_logs (
  id         integer primary key autoincrement,
  org_id     text not null references organizations(org_id) on delete cascade,
  actor_id   text not null,
  actor_name text not null default '',
  action     text not null,
  target     text not null default '',
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
create index audit_logs_org_idx on audit_logs (org_id);
create index logs_org_idx on logs (org_id);
