-- =====================================================
-- 緊急解除コード（PC がインターネットにつながらないとき用）
--   追加のみ（既存の列・データは変更しません）。
-- =====================================================

alter table organizations add column emergency_hash text;    -- 今のコードの SHA-256。PC に配る。null = 使わない
alter table organizations add column emergency_used_at text; -- 今のコードが最後に使われた日時

-- 使った記録を送ってきた PC が、本当にコードを入力したかを確かめる。
-- つながる前にコードを発行し直しても記録を受け取れるように、前のコードの分も残す
create table emergency_codes (
  report_hash text primary key,
  org_id      text not null references organizations(org_id) on delete cascade,
  created_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
create index emergency_codes_org_idx on emergency_codes (org_id);
