-- 追加（12/18）: 公開サイトの一覧に、遊んだ人数（100人以上だけ丸めて）と人気順を出す
-- Supabase の SQL Editor に、このファイルの中身をすべて貼り付けて1回 Run する（表を1つ足すだけ。何回流してもよい）
-- 流す前も流したあとも、公開サイトは止めずに動く（表がなければ、一覧は人数なし・新着順だけで出す）
-- 中身は supabase/schema.sql の同じ表と同じ

-- 公開サイトの一覧に出す、ツールごとの遊んだ人数（ダッシュボードが本当の数字を取り込むたびに書き出す。12/18 に運営者が決めた）
-- plays_total: 今までの遊んだ人（日ごとの人数の合計）。100人以上のときだけ、一覧のカードに丸めて出す（「1,000人以上が遊んだ」）
-- plays_7d: 直近7日（日本時間の今日を含む）の遊んだ人。一覧の「人気順」に使う
create table if not exists lp_stats (
  slug text primary key references lps(slug),
  plays_total integer not null default 0,
  plays_7d integer not null default 0,
  updated_at timestamptz not null default now()
);
alter table lp_stats enable row level security;
