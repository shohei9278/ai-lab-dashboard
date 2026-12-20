-- 公開用LPサイトのデータ。Supabase の SQL Editor に貼り付けて1回実行する。
-- どのテーブルも、ブラウザ（公開されているキー）からは直接読み書きできないようにし、
-- 公開用サイトのサーバーとダッシュボードだけが、秘密のキー（service role）で読み書きする。

-- 公開中のLP（ダッシュボードが書き込む）
create table if not exists lps (
  slug text primary key,            -- URLの一部（例: p23）
  project_id integer not null,      -- ダッシュボード側の案件番号
  version integer not null,         -- LPの版
  title text not null,
  content jsonb not null,           -- 見出し・悩み・特徴・ボタン文言・よくある質問
  status text not null default 'published' check (status in ('published', 'closed')),
  updated_at timestamptz not null default now()
);

-- 訪問（同じ人が同じ日に同じ版を何度見ても1回と数える）
create table if not exists lp_views (
  id bigserial primary key,
  slug text not null references lps(slug),
  version integer not null,
  visitor_id text not null,         -- ブラウザごとのランダムなID（個人を特定する情報ではない）
  day date not null default (now() at time zone 'Asia/Tokyo')::date,
  referrer text,
  created_at timestamptz not null default now(),
  unique (slug, version, visitor_id, day)
);

-- 事前登録（同じLPに同じメールは1回だけ）
create table if not exists signups (
  id bigserial primary key,
  slug text not null references lps(slug),
  version integer not null,
  email text not null,
  visitor_id text,
  day date not null default (now() at time zone 'Asia/Tokyo')::date,
  created_at timestamptz not null default now(),
  unique (slug, email)
);

create index if not exists lp_views_slug_day on lp_views (slug, day);
create index if not exists signups_slug_day on signups (slug, day);

-- 行レベルのセキュリティを有効にし、ポリシーは作らない
-- （＝公開キーでは一切読み書きできない。秘密のキーだけが使える）
alter table lps enable row level security;
alter table lp_views enable row level security;
alter table signups enable row level security;

-- ---- 追加（動くツールの案件用）。すでに上を実行済みなら、ここから下だけを実行すればよい ----
-- ツールを使った・シェアした（同じ人が同じ日に同じ版で何度やっても1回と数える）
create table if not exists tool_events (
  id bigserial primary key,
  slug text not null references lps(slug),
  version integer not null,
  visitor_id text not null,
  kind text not null check (kind in ('use', 'share')),
  day date not null default (now() at time zone 'Asia/Tokyo')::date,
  created_at timestamptz not null default now(),
  unique (slug, version, visitor_id, kind, day)
);
create index if not exists tool_events_slug_day on tool_events (slug, day);
alter table tool_events enable row level security;

-- ---- 追加（SNSの投稿ごとの計測用）。ここから下だけを実行すればよい ----
-- 投稿に付けた専用のリンク（?s=…）から来た訪問を見分ける
alter table lp_views add column if not exists source text;

-- ---- 追加（ページの中でどこまで進んだかの計測用）。ここから下だけを実行すればよい ----
-- GA に送っているのと同じイベント（ボタンを押した・入力を始めた・どこまで読んだ・登録した・使った・シェアした）を、
-- 訪問者ごと・1日1回だけ記録する。ダッシュボードの「ページの中での動き」に使う
create table if not exists lp_events (
  id bigserial primary key,
  slug text not null references lps(slug),
  version integer not null,
  visitor_id text not null,
  name text not null check (name in ('cta_click', 'form_start', 'section_view', 'scroll_depth', 'sign_up', 'sign_up_error', 'tool_use', 'share', 'play_time', 'results', 'result_kinds', 'tool_error')),
  detail text not null default '', -- section_view は部分の名前、scroll_depth は % 、share は方法
  day date not null default (now() at time zone 'Asia/Tokyo')::date,
  created_at timestamptz not null default now(),
  unique (slug, version, visitor_id, name, detail, day)
);
create index if not exists lp_events_slug on lp_events (slug, version);
alter table lp_events enable row level security;

-- ---- 追加（利用者の声）。ここから下だけを実行すればよい ----
-- LP・ツールの右下の「ひとこと聞かせてください」から届く、匿名の声（名前・メールは聞かない）
-- 訪問者ごとに、同じページの同じ版へは1回だけ
create table if not exists feedback (
  id bigserial primary key,
  slug text not null references lps(slug),
  version integer not null,
  visitor_id text not null,
  kind text not null check (kind in ('lp', 'tool')),
  choice text not null check (choice in ('useful', 'confusing', 'not_what_i_want', 'not_now', 'unclear', 'distrust', 'other')),
  text text not null default '' check (char_length(text) <= 300),
  created_at timestamptz not null default now(),
  unique (slug, version, visitor_id)
);
create index if not exists feedback_slug on feedback (slug);
alter table feedback enable row level security;

-- ---- 追加（SNS のアプリの中のブラウザの計測用）。ここから下だけを実行すればよい ----
-- どのアプリの中のブラウザで開いたか（x / instagram / line / other。アプリの外は ""、この列を足す前の訪問は空）
alter table lp_views add column if not exists inapp text;

-- ---- 追加（訪問の名乗りの短い分類。提案箱 #154）。ここから下だけを実行すればよい ----
-- 「端末-ブラウザ」の短い分類（ios-safari・android-webview など）。名乗りの全文・IP は残さない。この列を足す前の訪問は空
alter table lp_views add column if not exists ua_kind text;

-- ---- 追加（その場で AI を呼ぶツール）。ここから下だけを実行すればよい ----
-- 公開サイトのサーバー（/api/tool-ai）が、AI を呼ぶ前に1回分の最大の額を先に取っておき、終わったら実際の額で精算する
-- 取るのと残りを確かめるのは reserve_tool_ai の1回の操作で行う（同時に呼ばれても上限を超えないよう、1つの鍵で順番にする）
-- お金がかかったか分からない呼び出しは、取っておいた額のまま残す（spent_jpy が null なら reserved_jpy で数える）
-- 上限（1日100円・月3,100円・1ブラウザ1日10回）は、11/28 に運営者が決めた。ブラウザの番号は訪問者の側で作るので、接続元（IP）の印でも1日30回までにする（11/29 に運営者が決めた）
-- 接続元の印は、日替わりの値で混ぜた IP のハッシュ（IP そのものは残さない）。日が替わったあと、予約のときと、ダッシュボードが5分ごとに呼ぶ purge_tool_ai_ip で消す（ダッシュボードが止まっていて予約も来なければ、消えるのはそのあと。プライバシーポリシーは「順次消します」と書く）
-- 止めるスイッチと、ダッシュボードの月の予算が残っているかは、ダッシュボードが tool_ai_settings に書く
create table if not exists tool_ai_settings (
  id integer primary key check (id = 1),
  enabled boolean not null default false,       -- ダッシュボードの止めるスイッチが切れているとき true
  budget_ok boolean not null default false,     -- ダッシュボードの今月のAI予算が残っているとき true
  day_cap_jpy numeric not null default 100,
  month_cap_jpy numeric not null default 3100,
  visitor_day_max integer not null default 10,
  ip_day_max integer not null default 30,
  rev bigint not null default 0,               -- ダッシュボードが書くたびに進める番号。古い書き込みが後から届いても上書きしない（set_tool_ai_flags）
  budget_month text,                            -- budget_ok がどの月（日本時間の YYYY-MM）の判断か。今月でなければ予算内とみなさない
  budget_until timestamptz,                     -- budget_ok の期限。ダッシュボードが止まって書き直さなくなったら、これを過ぎた時点で予算内とみなさない
  updated_at timestamptz not null default now()
);
-- 前の版（2a）のこの SQL を実行したあとでも、足りない列を足す（create table if not exists は、ある表の列を変えないため）
alter table tool_ai_settings add column if not exists ip_day_max integer not null default 30;
alter table tool_ai_settings add column if not exists rev bigint not null default 0;
alter table tool_ai_settings add column if not exists budget_month text;
alter table tool_ai_settings add column if not exists budget_until timestamptz;
insert into tool_ai_settings (id) values (1) on conflict (id) do nothing;
alter table tool_ai_settings enable row level security;

create table if not exists tool_ai_uses (
  id bigserial primary key,
  slug text not null references lps(slug),
  version integer not null,
  visitor_id text not null,
  ip_hash text,                                 -- 接続元の印（その日のうちだけ。次の日に消す）
  day date not null default (now() at time zone 'Asia/Tokyo')::date,
  reserved_jpy numeric not null check (reserved_jpy > 0),
  spent_jpy numeric check (spent_jpy >= 0),
  created_at timestamptz not null default now(),
  settled_at timestamptz
);
alter table tool_ai_uses add column if not exists ip_hash text;
create index if not exists tool_ai_uses_day on tool_ai_uses (day);
create index if not exists tool_ai_uses_visitor_day on tool_ai_uses (visitor_id, day);
create index if not exists tool_ai_uses_ip_day on tool_ai_uses (ip_hash, day);
alter table tool_ai_uses enable row level security;

-- 前の版（2a）の、引数や返す形が違う関数を消す（残ると、同じ名前の関数が2つになる・作り直せない）
drop function if exists reserve_tool_ai(text, integer, text, numeric);
drop function if exists reserve_tool_ai(text, integer, text, text, numeric);
drop function if exists tool_ai_month_spent();
drop function if exists set_tool_ai_flags(boolean, boolean, bigint);

-- 先に取っておく。取れたら番号、止まっている・予算の印が今月の期限内でない・公開中の同じ版で AI の指示があるツールでない・上限を超える・回数を使い切ったときは null
-- p_ip_day: 接続元の印を作った日本時間の日付。予約の日付と合わなければ取らない（日付の変わり目に、前の日の印で新しい日を数えない。PR #242 の ai-review の指摘）
create or replace function reserve_tool_ai(p_slug text, p_version integer, p_visitor text, p_ip text, p_ip_day date, p_amount numeric) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  s tool_ai_settings;
  t timestamptz;
  d date;
  used_day numeric;
  used_month numeric;
  n integer;
  m integer;
  rid bigint;
begin
  if p_amount is null or p_amount <= 0 or p_ip is null or p_ip_day is null then return null; end if;
  perform pg_advisory_xact_lock(hashtext('tool_ai_budget'));
  -- 時刻と日付は、鍵を取ったあとの実際の今の時刻で決める（now() は取引の始まりの時刻なので、鍵を待つ間に期限を過ぎても期限内に見える。PR #242 の ai-review の指摘）
  t := clock_timestamp();
  d := (t at time zone 'Asia/Tokyo')::date;
  -- 前の日までの接続元の印は消す（1日分だけ数える）
  update tool_ai_uses set ip_hash = null where day < d and ip_hash is not null;
  -- 消すのに行の鍵を待つことがあるので、時刻と日付を取り直す（期限と月は、この時刻で判断する。PR #242 の ai-review の指摘）
  t := clock_timestamp();
  d := (t at time zone 'Asia/Tokyo')::date;
  -- 公開中の、同じ版の、人が承認した AI の指示があるツールだけ（サーバーで指示を読んだあとに、非公開・別の版になったときも取らない。PR #241 の ai-review の指摘）
  -- その行は押さえたまま読み、予約が終わるまで、非公開・別の版への切り替えを待たせる（PR #242 の ai-review の指摘）
  perform 1 from lps where slug = p_slug and status = 'published' and version = p_version and jsonb_typeof(content->'tool'->'ai') = 'object' for share;
  if not found then return null; end if;
  -- 設定の行は、押さえたまま読む（この予約が終わるまで、止めるスイッチの書き込みを待たせる。止めるスイッチを書いて成功が返ったあとに、止める前の設定を読んだ予約が通らないように。PR #242 の ai-review の指摘）
  select * into s from tool_ai_settings where id = 1 for update;
  -- 予算の印は、今月の分で、期限内のときだけ信じる（ダッシュボードが止まって書き直さなくなったら、期限で切れる。PR #242 の ai-review の指摘）
  if not found or not s.enabled or not s.budget_ok or s.budget_until is null or s.budget_until < t or s.budget_month is distinct from to_char(d, 'YYYY-MM') then return null; end if;
  select coalesce(sum(coalesce(spent_jpy, reserved_jpy)), 0) into used_day from tool_ai_uses where day = d;
  select coalesce(sum(coalesce(spent_jpy, reserved_jpy)), 0) into used_month from tool_ai_uses where day >= date_trunc('month', d)::date;
  select count(*) into n from tool_ai_uses where day = d and visitor_id = p_visitor;
  select count(*) into m from tool_ai_uses where day = d and ip_hash = p_ip;
  if used_day + p_amount > s.day_cap_jpy or used_month + p_amount > s.month_cap_jpy or n >= s.visitor_day_max or m >= s.ip_day_max then return null; end if;
  -- 書き込む直前に、もう一度今の時刻で確かめる（集計しているうちに期限や日付をまたいだら、古い判断で取らない。PR #242 の ai-review の指摘）
  t := clock_timestamp();
  if s.budget_until < t or (t at time zone 'Asia/Tokyo')::date <> d or p_ip_day <> d then return null; end if;
  insert into tool_ai_uses (slug, version, visitor_id, ip_hash, day, reserved_jpy) values (p_slug, p_version, p_visitor, p_ip, d, p_amount) returning id into rid;
  return rid;
end $$;

-- 精算する。p_spent が null なら、お金がかかったか分からないので、取っておいた額のまま残す。1回だけ（2回目は変えない）
create or replace function settle_tool_ai(p_id bigint, p_spent numeric) returns void
language plpgsql security definer set search_path = public as $$
begin
  update tool_ai_uses set spent_jpy = case when p_spent is null then null else greatest(p_spent, 0) end, settled_at = now()
  where id = p_id and settled_at is null;
end $$;

-- 呼べるのは、公開サイトとダッシュボードのサーバー（service_role）だけ
revoke all on function reserve_tool_ai(text, integer, text, text, date, numeric) from public, anon, authenticated;
revoke all on function settle_tool_ai(bigint, numeric) from public, anon, authenticated;
grant execute on function reserve_tool_ai(text, integer, text, text, date, numeric) to service_role;
grant execute on function settle_tool_ai(bigint, numeric) to service_role;

-- 今月（日本時間）に使った額（円）と、どの月の分か（YYYY-MM）。ダッシュボードが月の予算に数えるために読む
-- 月は、集計した時点の月を一緒に返す（月の境目で答えが翌月に届いても、前の月の分を翌月の分と取り違えない）
-- at: 集計した時刻（Supabase の時計）。ダッシュボードは、予算の印の期限をこの時刻から数える（ダッシュボードの時計がずれても、予約の側と同じ時計で15分を見る。PR #242 の ai-review の指摘）
create or replace function tool_ai_month_spent() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  t timestamptz := clock_timestamp();
  d date := (t at time zone 'Asia/Tokyo')::date;
  m date := date_trunc('month', d)::date;
  total numeric;
begin
  select coalesce(sum(coalesce(spent_jpy, reserved_jpy)), 0) into total from tool_ai_uses where day >= m;
  return jsonb_build_object('month', to_char(m, 'YYYY-MM'), 'spent', total, 'at', t);
end $$;
revoke all on function tool_ai_month_spent() from public, anon, authenticated;
grant execute on function tool_ai_month_spent() to service_role;

-- ダッシュボードが、止めるスイッチと予算の印（どの月の判断か・期限）を書く。今より新しい番号のときだけ書く（古い書き込みが後から届いても戻さない）
-- 書いたら書いた番号、番号が古くて書かなかったら null（ダッシュボードは今の番号を読み直して書き直す）
create or replace function set_tool_ai_flags(p_enabled boolean, p_budget_ok boolean, p_budget_month text, p_budget_until timestamptz, p_rev bigint) returns bigint
language plpgsql security definer set search_path = public as $$
begin
  update tool_ai_settings set enabled = p_enabled, budget_ok = p_budget_ok, budget_month = p_budget_month, budget_until = p_budget_until, rev = p_rev, updated_at = now() where id = 1 and rev < p_rev;
  if found then return p_rev; end if;
  return null;
end $$;
revoke all on function set_tool_ai_flags(boolean, boolean, text, timestamptz, bigint) from public, anon, authenticated;
grant execute on function set_tool_ai_flags(boolean, boolean, text, timestamptz, bigint) to service_role;

-- 今の番号（ダッシュボードの番号が古くて断られたときに、続きの番号で書き直すために読む）
create or replace function tool_ai_flags_rev() returns bigint
language sql security definer set search_path = public as $$
  select rev from tool_ai_settings where id = 1
$$;
revoke all on function tool_ai_flags_rev() from public, anon, authenticated;
grant execute on function tool_ai_flags_rev() to service_role;

-- 前の日（日本時間）までの接続元の印を消す。予約が来なくても消えるよう、ダッシュボードが5分ごとに呼ぶ（1日分だけ残す）
create or replace function purge_tool_ai_ip() returns void
language sql security definer set search_path = public as $$
  update tool_ai_uses set ip_hash = null where ip_hash is not null and day < (now() at time zone 'Asia/Tokyo')::date
$$;
revoke all on function purge_tool_ai_ip() from public, anon, authenticated;
grant execute on function purge_tool_ai_ip() to service_role;

-- ---- 追加（みんなで共有する保存）。「追加（その場で AI を呼ぶツール）」から下をまとめて実行すればよい ----
-- 公開サイトのサーバー（/api/tool-shared）が、ツールの window.labShared の頼みを、ここの関数で書き込み・読み出しする（docs/design-tool-limits.md の ①）
-- 保存するのは、選んだ番号（pick）とスコアの数（score）だけ。訪問者が書いた自由な文は保存しない（11/29 に運営者が決めた）
-- 選択肢とスコアの決まりは、人が公開の承認で確かめたもの（lps.content.tool.shared）。関数の中でも、公開中の同じ版でその決まりに合うかを確かめる
-- 書き込みは、1ブラウザ1日30回・1つの接続元1日100回まで（tool_shared_writes で数える。接続元の印は日付が変わったあと消す）
-- 止めるスイッチ（tool_ai_settings.enabled。ダッシュボードの緊急停止）が入っていたら、書き込みも読み出しも断る
create table if not exists tool_shared_picks (
  slug text not null references lps(slug),
  version integer not null,
  visitor_id text not null,
  choice integer not null check (choice >= 0),
  updated_at timestamptz not null default now(),
  primary key (slug, version, visitor_id)
);
alter table tool_shared_picks enable row level security;

create table if not exists tool_shared_scores (
  slug text not null references lps(slug),
  version integer not null,
  visitor_id text not null,
  best numeric not null,
  updated_at timestamptz not null default now(),
  primary key (slug, version, visitor_id)
);
create index if not exists tool_shared_scores_best on tool_shared_scores (slug, version, best);
alter table tool_shared_scores enable row level security;

create table if not exists tool_shared_writes (
  id bigserial primary key,
  visitor_id text not null,
  ip_hash text,                                 -- 接続元の印（その日のうちだけ。日付が変わったあと消す）
  day date not null
);
create index if not exists tool_shared_writes_visitor_day on tool_shared_writes (visitor_id, day);
create index if not exists tool_shared_writes_ip_day on tool_shared_writes (ip_hash, day);
alter table tool_shared_writes enable row level security;

-- 前の版（1a）の、返す形が違う関数を消す（返す形を変えるときは、作り直す前に消す必要がある）
drop function if exists shared_write_ok(text, text, date);
drop function if exists shared_pick(text, integer, text, text, date, integer);
drop function if exists shared_score(text, integer, text, text, date, numeric);
drop function if exists shared_players(text, integer);

-- 書いてよいか（止めていない・印の日付が今日・今日の回数が残っている）を確かめ、書いた回数を数える
-- 答えは ok・unavailable（止めている）・stale（印の日付が今日でない）・limit（今日の回数を使い切った）
create or replace function shared_write_ok(p_visitor text, p_ip text, p_ip_day date) returns text
language plpgsql security definer set search_path = public as $$
declare
  d date;
  n integer;
  m integer;
begin
  if p_ip is null or p_ip_day is null then return 'stale'; end if;
  -- 止めるスイッチの行は押さえたまま読む（書き込みが終わるまで、緊急停止の書き込みを待たせる。止めたあとに、止める前の設定で書かない）
  perform 1 from tool_ai_settings where id = 1 and enabled for share;
  if not found then return 'unavailable'; end if;
  -- 同じブラウザ・接続元の書き込みは順番に数える（同時に来ても上限を超えない）
  perform pg_advisory_xact_lock(hashtext('tool_shared_writes'));
  -- 日付は、鍵を取ったあとの実際の今の時刻で決める（鍵を待つ間に日付をまたいでも、前の日の印で書かない。PR #244 の ai-review の指摘）
  d := (clock_timestamp() at time zone 'Asia/Tokyo')::date;
  if p_ip_day <> d then return 'stale'; end if;
  select count(*) into n from tool_shared_writes where day = d and visitor_id = p_visitor;
  select count(*) into m from tool_shared_writes where day = d and ip_hash = p_ip;
  if n >= 30 or m >= 100 then return 'limit'; end if;
  insert into tool_shared_writes (visitor_id, ip_hash, day) values (p_visitor, p_ip, d);
  return 'ok';
end $$;
revoke all on function shared_write_ok(text, text, date) from public, anon, authenticated;

-- 選ぶ。公開中の同じ版で、承認した選択肢の範囲の番号だけ
-- 答えは { status: ok, counts: 選択肢ごとの人数, mine: 自分の選んだ番号 } か { status: unavailable / invalid / stale / limit }（PR #244 の ai-review の指摘で、断った理由を返す）
-- 共有の記録を入れる版（12/16 に運営者が決めた）。新しい版でも、共有の保存の決まり（選択肢・スコア・設問）が前の版と同じなら、
-- ダッシュボードが公開の中身に tool.sharedFrom（記録を始めた版）を入れる。そのときは、その版の記録を引き継ぐ（版を変えるたびに順位や人数が0に戻らないように）
-- 印がない・おかしいときは、公開中の版の記録を使う（今までどおり）
create or replace function shared_bucket(p_content jsonb, p_version integer) returns integer
language plpgsql immutable as $$
declare
  f jsonb := p_content->'tool'->'sharedFrom';
  v integer;
begin
  if f is null or jsonb_typeof(f) <> 'number' or (f #>> '{}') !~ '^[0-9]{1,9}$' then return p_version; end if;
  v := (f #>> '{}')::integer;
  if v < 1 or v > p_version then return p_version; end if;
  return v;
end $$;
revoke all on function shared_bucket(jsonb, integer) from public, anon, authenticated;

create or replace function shared_pick(p_slug text, p_version integer, p_visitor text, p_ip text, p_ip_day date, p_choice integer) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  n integer;
  w text;
  bv integer;
begin
  select jsonb_array_length(content->'tool'->'shared'->'choices'), shared_bucket(content, version) into n, bv from lps
  where slug = p_slug and status = 'published' and version = p_version and jsonb_typeof(content->'tool'->'shared'->'choices') = 'array' for share;
  if n is null then return jsonb_build_object('status', 'unavailable'); end if;
  if p_choice is null or p_choice < 0 or p_choice >= n then return jsonb_build_object('status', 'invalid'); end if;
  w := shared_write_ok(p_visitor, p_ip, p_ip_day);
  if w <> 'ok' then return jsonb_build_object('status', w); end if;
  insert into tool_shared_picks (slug, version, visitor_id, choice) values (p_slug, bv, p_visitor, p_choice)
  on conflict (slug, version, visitor_id) do update set choice = excluded.choice, updated_at = now();
  return jsonb_build_object(
    'status', 'ok',
    'counts', (select jsonb_agg(coalesce(c.cnt, 0) order by i) from generate_series(0, n - 1) i
               left join (select choice, count(*) as cnt from tool_shared_picks where slug = p_slug and version = bv group by choice) c on c.choice = i),
    'mine', p_choice);
end $$;
revoke all on function shared_pick(text, integer, text, text, date, integer) from public, anon, authenticated;
grant execute on function shared_pick(text, integer, text, text, date, integer) to service_role;

-- スコアを入れる。公開中の同じ版で、承認したスコアの範囲の数だけ。1ブラウザの一番よい記録だけ残す
-- 答えは { status: ok, rank: 何位（自分より良い記録の人数＋1）, total: 記録のある人数, best: 自分の一番よい記録 } か { status: unavailable / invalid / stale / limit }
create or replace function shared_score(p_slug text, p_version integer, p_visitor text, p_ip text, p_ip_day date, p_value numeric) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  sc jsonb;
  lo numeric;
  hi numeric;
  descending boolean;
  w text;
  b numeric;
  r bigint;
  t bigint;
  bv integer;
begin
  select content->'tool'->'shared'->'score', shared_bucket(content, version) into sc, bv from lps
  where slug = p_slug and status = 'published' and version = p_version and jsonb_typeof(content->'tool'->'shared'->'score') = 'object' for share;
  -- 公開中の決まりが、数の上下限（下限 < 上限）と並び順（desc・asc）をそろえているときだけ使う。書き込みの回数を使う前に確かめる（PR #244 の ai-review の指摘）
  -- （項目がないと比べた結果が null になり、条件を通ってしまうので、coalesce で空にしてから比べる）
  if sc is null or coalesce(jsonb_typeof(sc->'min'), '') <> 'number' or coalesce(jsonb_typeof(sc->'max'), '') <> 'number' or coalesce(sc->>'order', '') not in ('desc', 'asc') then return jsonb_build_object('status', 'unavailable'); end if;
  lo := (sc->>'min')::numeric;
  hi := (sc->>'max')::numeric;
  if lo >= hi then return jsonb_build_object('status', 'unavailable'); end if;
  if p_value is null or p_value < lo or p_value > hi then return jsonb_build_object('status', 'invalid'); end if;
  descending := (sc->>'order') = 'desc';
  w := shared_write_ok(p_visitor, p_ip, p_ip_day);
  if w <> 'ok' then return jsonb_build_object('status', w); end if;
  insert into tool_shared_scores (slug, version, visitor_id, best) values (p_slug, bv, p_visitor, p_value)
  on conflict (slug, version, visitor_id) do update
    set best = case when descending then greatest(tool_shared_scores.best, excluded.best) else least(tool_shared_scores.best, excluded.best) end,
        updated_at = now()
  returning best into b;
  if descending then
    select count(*) into r from tool_shared_scores where slug = p_slug and version = bv and best > b;
  else
    select count(*) into r from tool_shared_scores where slug = p_slug and version = bv and best < b;
  end if;
  select count(*) into t from tool_shared_scores where slug = p_slug and version = bv;
  return jsonb_build_object('status', 'ok', 'rank', r + 1, 'total', t, 'best', b);
end $$;
revoke all on function shared_score(text, integer, text, text, date, numeric) from public, anon, authenticated;
grant execute on function shared_score(text, integer, text, text, date, numeric) to service_role;

-- これまでに遊んだ人数（そのツールを使ったブラウザの数。どの版でも数える）。公開中の同じ版で、共有の保存の決まりがあるツールだけ
-- 公開の行と止めるスイッチの行を押さえたまま数える（確かめたあとに止められたり、版が替わったりしても、古い許可で答えない。PR #244 の ai-review の指摘）
-- 答えは { status: ok, players: 人数 } か { status: unavailable }
create or replace function shared_players(p_slug text, p_version integer) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform 1 from lps where slug = p_slug and status = 'published' and version = p_version and jsonb_typeof(content->'tool'->'shared') = 'object' for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  perform 1 from tool_ai_settings where id = 1 and enabled for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  return jsonb_build_object('status', 'ok', 'players', (select count(distinct visitor_id) from tool_events where slug = p_slug and kind = 'use'));
end $$;
revoke all on function shared_players(text, integer) from public, anon, authenticated;
grant execute on function shared_players(text, integer) to service_role;

-- ---- 追加（設問ごとの答え。12/4 に運営者が決めた）。ここから shared_tally の grant までを実行すればよい（「追加（みんなで共有する保存）」のあと） ----
-- 設問ごとに決めた選択肢から1つずつ選ぶ遊び（#89 の「ちょっと」は何分まで？ など）。1つのツールの1つの版で、1ブラウザ1回分（答え直せる）
-- 保存するのは、設問ごとの選択肢の番号だけ（null は飛ばした設問）。決まり（設問の数・選択肢の数）は、人が公開の承認で確かめたもの（lps.content.tool.shared.polls）
-- まとめて1回で送るので、書き込みの回数（1ブラウザ1日30回）は1回分だけ使う
create table if not exists tool_shared_polls (
  slug text not null references lps(slug),
  version integer not null,
  visitor_id text not null,
  picks jsonb not null,                         -- 設問ごとの番号の配列（null は飛ばした設問）
  updated_at timestamptz not null default now(),
  primary key (slug, version, visitor_id)
);
alter table tool_shared_polls enable row level security;

-- 設問ごと・選択肢ごとの人数（q 問 × c 択。答えのない所は 0）
create or replace function shared_poll_counts(p_slug text, p_version integer, q integer, c integer) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(r.row order by r.qi), '[]'::jsonb) from (
    select g.qi, jsonb_agg(coalesce(t.cnt, 0) order by g.ci) as row
    from (select qi, ci from generate_series(0, q - 1) qi cross join generate_series(0, c - 1) ci) g
    left join (
      select (e.idx - 1)::integer as qi, (e.val #>> '{}')::integer as ci, count(*) as cnt
      from tool_shared_polls p, jsonb_array_elements(p.picks) with ordinality as e(val, idx)
      where p.slug = p_slug and p.version = p_version and jsonb_typeof(e.val) = 'number'
      group by 1, 2
    ) t on t.qi = g.qi and t.ci = g.ci
    group by g.qi
  ) r
$$;
revoke all on function shared_poll_counts(text, integer, integer, integer) from public, anon, authenticated;

-- 答える。公開中の同じ版で、承認した設問の数と同じ長さ・選択肢の範囲の番号（か null）だけ。少なくとも1問は答えていること
-- 答えは { status: ok, counts: 設問ごと・選択肢ごとの人数 } か { status: unavailable / invalid / stale / limit }
create or replace function shared_answers(p_slug text, p_version integer, p_visitor text, p_ip text, p_ip_day date, p_picks jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  pl jsonb;
  q integer;
  c integer;
  bad integer;
  answered integer;
  w text;
  bv integer;
begin
  select content->'tool'->'shared'->'polls', shared_bucket(content, version) into pl, bv from lps
  where slug = p_slug and status = 'published' and version = p_version and jsonb_typeof(content->'tool'->'shared'->'polls') = 'object' for share;
  if pl is null or coalesce(jsonb_typeof(pl->'questions'), '') <> 'number' or coalesce(jsonb_typeof(pl->'choices'), '') <> 'number' then return jsonb_build_object('status', 'unavailable'); end if;
  q := (pl->>'questions')::integer;
  c := (pl->>'choices')::integer;
  if q < 1 or q > 30 or c < 2 or c > 12 then return jsonb_build_object('status', 'unavailable'); end if;
  -- 書き込みの回数を使う前に、形を確かめる（長さが同じ・どれも null か 0〜c-1 の整数・少なくとも1問は答えている）
  -- 型を確かめてから長さを読む（同じ式に並べると、どちらを先に調べるか決まっていないので、配列でない値で止まることがある。PR #311 の ai-review の指摘）
  if p_picks is null or jsonb_typeof(p_picks) <> 'array' then return jsonb_build_object('status', 'invalid'); end if;
  if jsonb_array_length(p_picks) <> q then return jsonb_build_object('status', 'invalid'); end if;
  -- 1つずつ、型と整数の表記を確かめてから numeric に変えて比べる（CASE は上から順に調べる。integer に変えないので、とても大きな番号でも止まらずに invalid と答える）
  select count(*) filter (where case
           when jsonb_typeof(v) = 'null' then false
           when jsonb_typeof(v) <> 'number' then true
           when (v #>> '{}') !~ '^[0-9]+$' then true
           else (v #>> '{}')::numeric >= c
         end),
         count(*) filter (where jsonb_typeof(v) = 'number')
    into bad, answered from jsonb_array_elements(p_picks) v;
  if bad > 0 or answered = 0 then return jsonb_build_object('status', 'invalid'); end if;
  w := shared_write_ok(p_visitor, p_ip, p_ip_day);
  if w <> 'ok' then return jsonb_build_object('status', w); end if;
  insert into tool_shared_polls (slug, version, visitor_id, picks) values (p_slug, bv, p_visitor, p_picks)
  on conflict (slug, version, visitor_id) do update set picks = excluded.picks, updated_at = now();
  return jsonb_build_object('status', 'ok', 'counts', shared_poll_counts(p_slug, bv, q, c));
end $$;
revoke all on function shared_answers(text, integer, text, text, date, jsonb) from public, anon, authenticated;
grant execute on function shared_answers(text, integer, text, text, date, jsonb) to service_role;

-- 設問ごと・選択肢ごとの人数を読むだけ（書かない）。公開中の同じ版で、設問の決まりがあるツールだけ。止めるスイッチが入っていたら断る
-- 答えは { status: ok, counts: … } か { status: unavailable }
create or replace function shared_tally(p_slug text, p_version integer) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  pl jsonb;
  q integer;
  c integer;
  bv integer;
begin
  select content->'tool'->'shared'->'polls', shared_bucket(content, version) into pl, bv from lps
  where slug = p_slug and status = 'published' and version = p_version and jsonb_typeof(content->'tool'->'shared'->'polls') = 'object' for share;
  if pl is null or coalesce(jsonb_typeof(pl->'questions'), '') <> 'number' or coalesce(jsonb_typeof(pl->'choices'), '') <> 'number' then return jsonb_build_object('status', 'unavailable'); end if;
  q := (pl->>'questions')::integer;
  c := (pl->>'choices')::integer;
  if q < 1 or q > 30 or c < 2 or c > 12 then return jsonb_build_object('status', 'unavailable'); end if;
  perform 1 from tool_ai_settings where id = 1 and enabled for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  return jsonb_build_object('status', 'ok', 'counts', shared_poll_counts(p_slug, bv, q, c));
end $$;
revoke all on function shared_tally(text, integer) from public, anon, authenticated;
grant execute on function shared_tally(text, integer) to service_role;

-- 前の日（日本時間）までの接続元の印を消す（その場で AI と、みんなで共有する保存の両方）。ダッシュボードが5分ごとに呼ぶ
-- 共有の保存の書き込みの記録は、回数を数え終えた前の日までのものを行ごと消す
create or replace function purge_tool_ai_ip() returns void
language sql security definer set search_path = public as $$
  update tool_ai_uses set ip_hash = null where ip_hash is not null and day < (now() at time zone 'Asia/Tokyo')::date;
  delete from tool_shared_writes where day < (now() at time zone 'Asia/Tokyo')::date;
$$;
revoke all on function purge_tool_ai_ip() from public, anon, authenticated;
grant execute on function purge_tool_ai_ip() to service_role;

-- ---- 追加（外部の API の承認）。ここから下だけを実行すればよい ----
-- 運営者がダッシュボードで承認した、案件ごとの外部の API の決まり（docs/design-tool-limits.md の ②。ダッシュボードの toolApiApproval.ts）
-- 公開サイトの中継（/api/tool-api。第2段）が読む。書くのはダッシュボード（service_role）だけで、訪問者からは読めない
-- key_var: 鍵の変数の名前（LAB_API_KEY_<案件番号>_<番号>。仕組みが決めたもの）。鍵の値はここに置かない（Vercel の変数にだけ置く）
-- rev: 決まりか鍵の登録が変わって承認し直すたびに進める（中継がためた結果を、今の版のものだけ使うため）
create table if not exists tool_api_specs (
  project_id integer not null,
  name text not null,
  spec jsonb not null,
  key_var text check (key_var is null or key_var ~ '^LAB_API_KEY_[0-9]{1,6}_[0-9]{1,6}$'),
  rev integer not null check (rev >= 1),
  approved_at timestamptz not null default now(),
  primary key (project_id, name)
);
alter table tool_api_specs enable row level security;
revoke all on tool_api_specs from anon, authenticated;
-- 書くのはダッシュボード（service_role）だけ。新しい表に既定の権限が付かない Supabase でも書けるよう、権限を明示する（PR #251 の ai-review の指摘）
grant select, insert, update, delete on tool_api_specs to service_role;

-- 案件の承認を、今の一式に置き換える（一式にない名前を消し、一式を書く）。1回の操作で行い、途中で失敗したら何も変えない（PR #251 の ai-review の指摘）
-- p_rows: [{"name": …, "spec": {…}, "key_var": … か null, "rev": …}]。空の配列なら、案件の承認を全部消す
create or replace function replace_tool_api_specs(p_project_id integer, p_rows jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if jsonb_typeof(p_rows) <> 'array' then raise exception 'p_rows must be an array'; end if;
  delete from tool_api_specs where project_id = p_project_id
    and name not in (select r->>'name' from jsonb_array_elements(p_rows) r);
  insert into tool_api_specs (project_id, name, spec, key_var, rev, approved_at)
    select p_project_id, r->>'name', r->'spec', nullif(r->>'key_var', ''), (r->>'rev')::integer, now()
    from jsonb_array_elements(p_rows) r
  on conflict (project_id, name) do update set spec = excluded.spec, key_var = excluded.key_var, rev = excluded.rev, approved_at = excluded.approved_at;
end $$;
revoke all on function replace_tool_api_specs(integer, jsonb) from public, anon, authenticated;
grant execute on function replace_tool_api_specs(integer, jsonb) to service_role;

-- ---- 追加（外部の API の中継）。「追加（外部の API の承認）」のあとに、ここから下だけを実行すればよい ----
-- 公開サイトの中継（/api/tool-api）が、提供元を呼ぶ前に、回数の枠（API ごとの1日・1ブラウザ・接続元）とお金の枠を、reserve_tool_api の1回の操作で取る（docs/design-tool-limits.md の ②）
-- 枠を戻すのは、提供元に送っていないと分かったときだけ（settle_tool_api の p_sent が false）。送ったあとは、失敗しても回数もお金も使ったものとして残す
-- 1ブラウザ1日10回・接続元1日30回は、③ と同じく外部の API 全体で数える（API ごとの1日の回数とお金は API ごとに数える。PR #252 の ai-review の指摘）
-- お金は、承認した決まりの1回の料金の上限（price_jpy）で数える。有料の API は、1つの API で1日 p_paid_day_max 円まで。今月の分は tool_ai_month_spent に足し、ダッシュボードの月の予算に入れる
-- 上限の数（1ブラウザ・接続元・有料の1日）は、公開サイトの toolApi.ts の TOOL_API_* を引数で渡す（11/29 に運営者が決めた）
create table if not exists tool_api_uses (
  id bigserial primary key,
  slug text not null references lps(slug),
  version integer not null,
  name text not null,
  visitor_id text not null,
  ip_hash text,                                 -- 接続元の印（その日のうちだけ。次の日に消す）
  day date not null default (now() at time zone 'Asia/Tokyo')::date,
  reserved_jpy numeric not null check (reserved_jpy >= 0),
  created_at timestamptz not null default now(),
  settled_at timestamptz
);
create index if not exists tool_api_uses_slug_name_day on tool_api_uses (slug, name, day);
create index if not exists tool_api_uses_visitor_day on tool_api_uses (visitor_id, day);
create index if not exists tool_api_uses_ip_day on tool_api_uses (ip_hash, day);
alter table tool_api_uses enable row level security;
revoke all on tool_api_uses from anon, authenticated;
grant select, insert, update, delete on tool_api_uses to service_role;

-- 同じ引数の結果をためておく（決まりの時間だけ）。key は、案件・API・承認の版・決まりの中身の印・そろえた引数から作った印（toolApiServer.ts）
create table if not exists tool_api_cache (
  key text primary key,
  data jsonb not null,
  expires_at timestamptz not null
);
create index if not exists tool_api_cache_expires on tool_api_cache (expires_at);
alter table tool_api_cache enable row level security;
revoke all on tool_api_cache from anon, authenticated;
grant select, insert, update, delete on tool_api_cache to service_role;

-- 先に枠を取る。{"status": "ok", "id": 番号} か {"status": "unavailable" | "limit" | "invalid"}
-- p_project_id・p_rev・p_spec・p_key_var: 公開サイトのサーバーが読んで確かめた承認。今の承認と同じときだけ取る
-- （読んでから予約までに承認が差し替わったら、新しい決まりの料金で数えて古い送り先を呼ぶことにならないよう、取らない。PR #252 の ai-review の指摘）
drop function if exists reserve_tool_api(text, integer, text, text, text, date, integer, integer, numeric);
create or replace function reserve_tool_api(p_slug text, p_version integer, p_name text, p_project_id integer, p_rev integer, p_spec jsonb, p_key_var text, p_visitor text, p_ip text, p_ip_day date, p_visitor_max integer, p_ip_max integer, p_paid_day_max numeric) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s tool_ai_settings;
  t timestamptz;
  d date;
  pid integer;
  spec jsonb;
  amount numeric;
  daily integer;
  n_all integer;
  n_vis integer;
  n_ip integer;
  paid numeric;
  rid bigint;
begin
  if p_ip is null or p_ip_day is null or p_visitor is null then return jsonb_build_object('status', 'invalid'); end if;
  -- お金の枠はその場で AI と同じ月の予算に入るので、同じ鍵で順番にする
  perform pg_advisory_xact_lock(hashtext('tool_ai_budget'));
  t := clock_timestamp();
  d := (t at time zone 'Asia/Tokyo')::date;
  update tool_api_uses set ip_hash = null where day < d and ip_hash is not null;
  t := clock_timestamp();
  d := (t at time zone 'Asia/Tokyo')::date;
  -- 公開中の、同じ版の、その API を承認したツールだけ。行は押さえたまま読む（予約が終わるまで、非公開・別の版への切り替えを待たせる）
  select project_id into pid from lps where slug = p_slug and status = 'published' and version = p_version
    and jsonb_typeof(content->'tool'->'api') = 'array' and (content->'tool'->'api') ? p_name for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  if pid is distinct from p_project_id then return jsonb_build_object('status', 'unavailable'); end if;
  -- 承認の行は押さえたまま読み、サーバーが確かめたものと同じか（版・決まりの中身・鍵の変数）を見る
  select a.spec into spec from tool_api_specs a where a.project_id = pid and a.name = p_name and a.rev = p_rev and a.spec = p_spec and a.key_var is not distinct from p_key_var for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  amount := coalesce((spec->>'price_jpy')::numeric, -1);
  daily := coalesce((spec->>'daily_max')::integer, 0);
  if amount < 0 or daily < 1 then return jsonb_build_object('status', 'unavailable'); end if;
  -- 止めるスイッチ（ダッシュボードの緊急停止）。お金がかかる API は、今月の予算の印が期限内のときだけ
  select * into s from tool_ai_settings where id = 1 for update;
  if not found or not s.enabled then return jsonb_build_object('status', 'unavailable'); end if;
  if amount > 0 and (not s.budget_ok or s.budget_until is null or s.budget_until < t or s.budget_month is distinct from to_char(d, 'YYYY-MM')) then return jsonb_build_object('status', 'limit'); end if;
  select count(*) into n_all from tool_api_uses where slug = p_slug and name = p_name and day = d;
  select count(*) into n_vis from tool_api_uses where day = d and visitor_id = p_visitor;
  select count(*) into n_ip from tool_api_uses where day = d and ip_hash = p_ip;
  select coalesce(sum(reserved_jpy), 0) into paid from tool_api_uses where slug = p_slug and name = p_name and day = d;
  if n_all >= daily or n_vis >= p_visitor_max or n_ip >= p_ip_max or (amount > 0 and paid + amount > p_paid_day_max) then return jsonb_build_object('status', 'limit'); end if;
  -- 書き込む直前に、もう一度今の時刻で確かめる（行の鍵を待つ間に、日付をまたいだ・お金がかかる API の予算の印の期限が切れたら取らない。PR #252 の ai-review の指摘）
  t := clock_timestamp();
  if (t at time zone 'Asia/Tokyo')::date <> d or p_ip_day <> d then return jsonb_build_object('status', 'limit'); end if;
  if amount > 0 and s.budget_until < t then return jsonb_build_object('status', 'limit'); end if;
  insert into tool_api_uses (slug, version, name, visitor_id, ip_hash, day, reserved_jpy) values (p_slug, p_version, p_name, p_visitor, p_ip, d, amount) returning id into rid;
  return jsonb_build_object('status', 'ok', 'id', rid);
end $$;

-- 精算する。p_sent が false（提供元に送っていない）なら、取った枠を戻す（行を消す）。true なら、使ったものとして残す。1回だけ
create or replace function settle_tool_api(p_id bigint, p_sent boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_sent then
    update tool_api_uses set settled_at = now() where id = p_id and settled_at is null;
  else
    delete from tool_api_uses where id = p_id and settled_at is null;
  end if;
end $$;
revoke all on function reserve_tool_api(text, integer, text, integer, integer, jsonb, text, text, text, date, integer, integer, numeric) from public, anon, authenticated;
revoke all on function settle_tool_api(bigint, boolean) from public, anon, authenticated;
grant execute on function reserve_tool_api(text, integer, text, integer, integer, jsonb, text, text, text, date, integer, integer, numeric) to service_role;
grant execute on function settle_tool_api(bigint, boolean) to service_role;

-- 今月（日本時間）に使った額に、外部の API の分を足す（ダッシュボードの月の予算に入れる）
create or replace function tool_ai_month_spent() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  t timestamptz := clock_timestamp();
  d date := (t at time zone 'Asia/Tokyo')::date;
  m date := date_trunc('month', d)::date;
  total numeric;
  api numeric;
begin
  select coalesce(sum(coalesce(spent_jpy, reserved_jpy)), 0) into total from tool_ai_uses where day >= m;
  select coalesce(sum(reserved_jpy), 0) into api from tool_api_uses where day >= m;
  return jsonb_build_object('month', to_char(m, 'YYYY-MM'), 'spent', total + api, 'at', t);
end $$;
revoke all on function tool_ai_month_spent() from public, anon, authenticated;
grant execute on function tool_ai_month_spent() to service_role;

-- 前の日までの接続元の印を消す処理に、外部の API の分と、期限を過ぎたためた結果を足す（ダッシュボードが5分ごとに呼ぶ）
create or replace function purge_tool_ai_ip() returns void
language sql security definer set search_path = public as $$
  update tool_ai_uses set ip_hash = null where ip_hash is not null and day < (now() at time zone 'Asia/Tokyo')::date;
  delete from tool_shared_writes where day < (now() at time zone 'Asia/Tokyo')::date;
  update tool_api_uses set ip_hash = null where ip_hash is not null and day < (now() at time zone 'Asia/Tokyo')::date;
  delete from tool_api_cache where expires_at < now();
$$;
revoke all on function purge_tool_ai_ip() from public, anon, authenticated;
grant execute on function purge_tool_ai_ip() to service_role;

-- ---- 追加（外部の API を使えるようにする）。「追加（外部の API の中継）」のあとに、ここから下だけを実行すればよい ----
-- ためた結果を読む。公開中の同じ版で公開の中身にその名前があり、サーバーが確かめた承認が今の承認と同じで、止めるスイッチが切れているときだけ返す
-- 確かめと取り出しを1回の操作で行う（読んでから取り出すまでの間に、非公開・承認の取り消し・緊急停止があっても返さない。PR #252 の ai-review の指摘）
-- {"status": "hit", "data": …} か {"status": "miss"} か {"status": "unavailable"}
create or replace function get_tool_api_cache(p_slug text, p_version integer, p_name text, p_project_id integer, p_rev integer, p_spec jsonb, p_key_var text, p_key text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d jsonb;
begin
  perform 1 from lps where slug = p_slug and status = 'published' and version = p_version and project_id = p_project_id
    and jsonb_typeof(content->'tool'->'api') = 'array' and (content->'tool'->'api') ? p_name for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  perform 1 from tool_api_specs a where a.project_id = p_project_id and a.name = p_name and a.rev = p_rev and a.spec = p_spec and a.key_var is not distinct from p_key_var for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  perform 1 from tool_ai_settings where id = 1 and enabled for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  select c.data into d from tool_api_cache c where c.key = p_key and c.expires_at > now();
  if not found then return jsonb_build_object('status', 'miss'); end if;
  return jsonb_build_object('status', 'hit', 'data', d);
end $$;
revoke all on function get_tool_api_cache(text, integer, text, integer, integer, jsonb, text, text) from public, anon, authenticated;
grant execute on function get_tool_api_cache(text, integer, text, integer, integer, jsonb, text, text) to service_role;

-- ---- 追加（URLで呼び出せる記録）。ここから下だけを実行すればよい ----
-- 公開サイトのサーバー（/api/tool-record）が、ツールの window.labRecord の頼みを、ここの関数で書き込み・読み出しする（提案箱 #134。lp-site/src/lp/toolRecord.ts）
-- 保存するのは、決めた項目の数（20個まで。数か null）だけ。訪問者が書いた自由な文は保存しない
-- 番号（id）は、公開サイトのサーバーが乱数で作る16文字。番号を知っている人だけが読める（ツールのページの URL の #k=番号）
-- 記録を使ってよいのは、公開中の版の中身に tool.record がある（人が「済み」にした案件で、ダッシュボードが入れた）ツールだけ
-- 書き込みは、1ブラウザ1日 p_visitor_max 回・1つの接続元1日 p_ip_max 回まで（tool_record_writes で数える。接続元の印は日付が変わったあと消す）
-- 1年（p_keep_days）開かれなかった記録は、読むときに見つからないものとして消し、purge_tool_ai_ip（ダッシュボードが5分ごとに呼ぶ）でも消す
-- 止めるスイッチ（tool_ai_settings.enabled。ダッシュボードの緊急停止）が入っていたら、書き込みも読み出しも断る
create table if not exists tool_records (
  id text primary key check (id ~ '^[A-Za-z0-9_-]{16}$'),
  slug text not null references lps(slug),
  vals jsonb not null check (jsonb_typeof(vals) = 'array' and jsonb_array_length(vals) between 1 and 20),
  created_at timestamptz not null default now(),
  opened_at timestamptz not null default now()   -- 最後に保存・読み出しをした時刻（ここから1年で消す）
);
create index if not exists tool_records_opened on tool_records (opened_at);
alter table tool_records enable row level security;

create table if not exists tool_record_writes (
  id bigserial primary key,
  visitor_id text not null,
  ip_hash text,                                 -- 接続元の印（その日のうちだけ。日付が変わったあと消す）
  day date not null
);
create index if not exists tool_record_writes_visitor_day on tool_record_writes (visitor_id, day);
create index if not exists tool_record_writes_ip_day on tool_record_writes (ip_hash, day);
alter table tool_record_writes enable row level security;

-- 保存する。答えは {status: ok} か {status: unavailable / invalid / stale / limit}
create or replace function record_save(p_slug text, p_version integer, p_id text, p_values jsonb, p_visitor text, p_ip text, p_ip_day date, p_visitor_max integer, p_ip_max integer) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d date;
  n integer;
  m integer;
begin
  perform 1 from lps where slug = p_slug and status = 'published' and version = p_version and content->'tool'->'record' = 'true'::jsonb for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  -- 数の配列の形（1〜20個・数か null・絶対値100万まで）。公開サイトのサーバーでも確かめているが、ここでも確かめる
  if p_id is null or p_id !~ '^[A-Za-z0-9_-]{16}$' or jsonb_typeof(p_values) is distinct from 'array'
     or jsonb_array_length(p_values) not between 1 and 20
     or exists (select 1 from jsonb_array_elements(p_values) e where not (jsonb_typeof(e) = 'null' or (jsonb_typeof(e) = 'number' and abs(e::text::numeric) <= 1000000))) then
    return jsonb_build_object('status', 'invalid');
  end if;
  if p_ip is null or p_ip_day is null then return jsonb_build_object('status', 'stale'); end if;
  -- 止めるスイッチの行は押さえたまま読む（書き込みが終わるまで、緊急停止の書き込みを待たせる）
  perform 1 from tool_ai_settings where id = 1 and enabled for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  -- 同じブラウザ・接続元の書き込みは順番に数える（同時に来ても上限を超えない）
  perform pg_advisory_xact_lock(hashtext('tool_record_writes'));
  d := (clock_timestamp() at time zone 'Asia/Tokyo')::date;
  if p_ip_day <> d then return jsonb_build_object('status', 'stale'); end if;
  select count(*) into n from tool_record_writes where day = d and visitor_id = p_visitor;
  select count(*) into m from tool_record_writes where day = d and ip_hash = p_ip;
  if n >= p_visitor_max or m >= p_ip_max then return jsonb_build_object('status', 'limit'); end if;
  insert into tool_record_writes (visitor_id, ip_hash, day) values (p_visitor, p_ip, d);
  insert into tool_records (id, slug, vals) values (p_id, p_slug, p_values);
  return jsonb_build_object('status', 'ok');
end $$;
revoke all on function record_save(text, integer, text, jsonb, text, text, date, integer, integer) from public, anon, authenticated;
grant execute on function record_save(text, integer, text, jsonb, text, text, date, integer, integer) to service_role;

-- 読み出す。公開中の同じ版で記録を使ってよいツールの、同じツールの記録だけ。読んだら開いた時刻を進める
-- 答えは {status: ok, values: 数の配列} か {status: none（ない・期限切れ） / unavailable}
create or replace function record_load(p_slug text, p_version integer, p_id text, p_keep_days integer) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v jsonb;
begin
  perform 1 from lps where slug = p_slug and status = 'published' and version = p_version and content->'tool'->'record' = 'true'::jsonb for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  perform 1 from tool_ai_settings where id = 1 and enabled for share;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  delete from tool_records where id = p_id and opened_at < now() - make_interval(days => p_keep_days);
  update tool_records set opened_at = now() where id = p_id and slug = p_slug returning vals into v;
  if v is null then return jsonb_build_object('status', 'none'); end if;
  return jsonb_build_object('status', 'ok', 'values', v);
end $$;
revoke all on function record_load(text, integer, text, integer) from public, anon, authenticated;
grant execute on function record_load(text, integer, text, integer) to service_role;

-- 前の日までの接続元の印を消す処理に、記録の書き込みの数え（前の日まで）と、1年開かれなかった記録を足す（ダッシュボードが5分ごとに呼ぶ）
-- 1年は lp-site/src/lp/toolRecord.ts の TOOL_RECORD_KEEP_DAYS と同じ
create or replace function purge_tool_ai_ip() returns void
language sql security definer set search_path = public as $$
  update tool_ai_uses set ip_hash = null where ip_hash is not null and day < (now() at time zone 'Asia/Tokyo')::date;
  delete from tool_shared_writes where day < (now() at time zone 'Asia/Tokyo')::date;
  update tool_api_uses set ip_hash = null where ip_hash is not null and day < (now() at time zone 'Asia/Tokyo')::date;
  delete from tool_api_cache where expires_at < now();
  delete from tool_record_writes where day < (now() at time zone 'Asia/Tokyo')::date;
  delete from tool_records where opened_at < now() - interval '365 days';
$$;
revoke all on function purge_tool_ai_ip() from public, anon, authenticated;
grant execute on function purge_tool_ai_ip() to service_role;

-- ---- 追加（遊びのツールのひとこと。12/12）。すでに上を実行済みなら、ここから下だけを実行すればよい ----
-- 遊びのツール（短いページのツール）では「面白かった・もう1回やりたい・つまらなかった」も選べるようにする
alter table feedback drop constraint if exists feedback_choice_check;
alter table feedback add constraint feedback_choice_check check (choice in ('useful', 'confusing', 'not_what_i_want', 'not_now', 'unclear', 'distrust', 'other', 'fun', 'again', 'boring'));

-- ---- 追加（公開サイトの一覧の遊んだ人数・人気順。12/18）。すでに上を実行済みなら、ここから下だけを実行すればよい ----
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

-- ---- 追加（遊びの深さ・ツールのエラー。12/20）。すでに上を実行済みなら、ここから下だけを実行すればよい ----
-- 遊んだ時間（play_time）・結果を出した回数（results）・結果の種類（result_kinds）・ツールのエラー（tool_error）を、ページの中での動きとして受け付ける
-- （前は8つの名前だけで、受け口が受けたこの4つを表が断り、どの作品も「遊び始めた 0人」・ツールのエラー0件のままだった。提案箱 #265）
-- 外すのと付け直すのを1つの文にする（途中で失敗しても、決まりのない表が残らないように。PR #495 の ai-review の指摘）
alter table lp_events drop constraint if exists lp_events_name_check, add constraint lp_events_name_check check (name in ('cta_click', 'form_start', 'section_view', 'scroll_depth', 'sign_up', 'sign_up_error', 'tool_use', 'share', 'play_time', 'results', 'result_kinds', 'tool_error'));
