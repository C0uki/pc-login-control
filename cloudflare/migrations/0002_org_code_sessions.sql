-- =====================================================
-- 組織コード / 自動ロック / セッション / 試行回数制限 / 確認番号
--   追加のみ（既存の列・データは変更しません）。
-- =====================================================

-- 組織コード: 紛らわしい文字（I O 0 1）を除いた32文字から8文字。
-- ハイフンなしで保存し、画面では XXXX-XXXX と表示する。
alter table organizations add column org_code text;
alter table organizations add column auto_lock_minutes integer not null default 15; -- 0 = 自動ロックしない

update organizations set org_code =
  substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', (random() & 31) + 1, 1) ||
  substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', (random() & 31) + 1, 1) ||
  substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', (random() & 31) + 1, 1) ||
  substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', (random() & 31) + 1, 1) ||
  substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', (random() & 31) + 1, 1) ||
  substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', (random() & 31) + 1, 1) ||
  substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', (random() & 31) + 1, 1) ||
  substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', (random() & 31) + 1, 1)
where org_code is null;
create unique index organizations_code_idx on organizations (org_code);

-- PC とスマホで見比べる2桁の番号
alter table approval_requests add column match_code text;

-- ログイン状態。トークンは SHA-256 だけを保存する。
--   web / mobile: API の認証に使う
--   pc:           ログアウトの記録だけに使う（API の認証には使えない）
create table sessions (
  token_hash text primary key,
  org_id     text not null references organizations(org_id) on delete cascade,
  user_id    text not null,
  user_name  text not null default '',
  kind       text not null check (kind in ('web', 'mobile', 'pc')),
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at text not null,
  ended_at   text
);
create index sessions_user_idx on sessions (org_id, user_id);
create index sessions_expires_idx on sessions (expires_at);

-- 試行回数の制限（固定ウィンドウ）
create table rate_limits (
  key        text primary key,
  count      integer not null,
  expires_at text not null
);
create index rate_limits_expires_idx on rate_limits (expires_at);
