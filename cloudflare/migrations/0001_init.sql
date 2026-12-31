-- =====================================================
-- PC Login Control — Cloudflare D1 (SQLite) スキーマ
--   基本の4テーブル。日時は UTC の ISO 8601 文字列で保存します。
-- =====================================================

create table if not exists organizations (
  org_id            text primary key,
  name              text not null,
  master_pass_hash  text not null,
  registration_code text,
  created_at        text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

create table if not exists users (
  org_id          text not null references organizations(org_id) on delete cascade,
  user_id         text not null,
  user_name       text not null default '',
  hashed_password text not null,
  created_at      text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at      text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  primary key (org_id, user_id)
);

create table if not exists logs (
  id         integer primary key autoincrement,
  org_id     text not null references organizations(org_id) on delete cascade,
  user_id    text not null,
  user_name  text not null default '',
  action     text not null,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
create index if not exists logs_org_created_idx on logs (org_id, created_at desc);

create table if not exists approval_requests (
  request_id   text primary key,
  org_id       text not null references organizations(org_id) on delete cascade,
  user_id      text not null,
  user_name    text not null default '',
  device_name  text not null default 'PC',
  status       text not null default 'pending'
               check (status in ('pending', 'approved', 'denied', 'expired')),
  created_at   text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  responded_at text
);
create index if not exists approval_requests_org_idx on approval_requests (org_id, status, created_at desc);
