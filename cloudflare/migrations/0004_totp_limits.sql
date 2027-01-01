-- =====================================================
-- 管理者の2段階認証（TOTP）/ 契約人数の上限
--   追加のみ（既存の列・データは変更しません）。
-- =====================================================

alter table organizations add column user_limit integer; -- null = 上限なし

create table totp (
  org_id    text not null references organizations(org_id) on delete cascade,
  user_id   text not null,               -- 組織の管理者は 'MASTER'
  secret    text not null,               -- Base32
  enabled   integer not null default 0,  -- 0 = 設定の途中
  last_step integer not null default 0,  -- 同じコードを2回使えないようにする
  primary key (org_id, user_id)
);
