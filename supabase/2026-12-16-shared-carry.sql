-- 追加（12/16）: 版を変えても、みんなで共有する保存の記録（順位・人数）を引き継ぐ
-- Supabase の SQL Editor に、このファイルの中身をすべて貼り付けて1回 Run する（表は変えない。関数を作り直すだけ。何回流してもよい）
-- 流す前も流したあとも、公開サイトは止めずに動く（印 tool.sharedFrom がなければ、今までどおり公開中の版の記録を使う）
-- 中身は supabase/schema.sql の同じ関数と同じ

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
