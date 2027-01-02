import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { currentModelId } from "./models";

const DB_PATH = process.env.AI_LAB_DB ?? path.join(process.cwd(), "data", "ai-lab.db");

// DB と同じ場所に置くファイル（ツールの自動テストの画面の写真など）
export function dataDir(...parts: string[]): string {
  const dir = path.join(path.dirname(DB_PATH), ...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  task TEXT NOT NULL,
  models TEXT NOT NULL,
  reps INTEGER NOT NULL,
  variant TEXT NOT NULL,
  lang TEXT NOT NULL,
  mock INTEGER NOT NULL,
  status TEXT NOT NULL,
  total_calls INTEGER NOT NULL,
  done_calls INTEGER NOT NULL DEFAULT 0,
  estimate_usd REAL NOT NULL,
  actual_usd REAL NOT NULL DEFAULT 0,
  note TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  model_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item_author TEXT NOT NULL,
  rep INTEGER NOT NULL,
  output TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  error TEXT,
  format_ok INTEGER NOT NULL DEFAULT 0,
  correct INTEGER NOT NULL DEFAULT 0,
  score REAL NOT NULL DEFAULT 0,
  canonical TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS results_run ON results(run_id, model_id);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- 利用0が続いて止めている場所×案件の型への、観測の1件の予約（送っている途中に、ほかの経路が同じ枠を使わないように。提案箱 #228・promoStop.ts）
CREATE TABLE IF NOT EXISTS promo_observe_holds (
  token TEXT PRIMARY KEY, -- 予約ごとの識別子（確定・取り消しは、予約した呼び出しだけがこれで行う）
  post_id INTEGER NOT NULL, -- 送る投稿（sns_posts.id）
  platform TEXT NOT NULL,
  type TEXT NOT NULL, -- 案件の型（aims.ts の ProjectType）
  used INTEGER NOT NULL DEFAULT 0, -- 0 = 送っている途中か、結果を確定できていない / 1 = 送れたが投稿の URL が分からない（どちらも観測の1件として7日数える）
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ここから製品ループ（AIが作るプロダクト案件）
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  title TEXT NOT NULL,
  target TEXT NOT NULL,
  problem TEXT NOT NULL,
  solution TEXT NOT NULL,
  hypothesis TEXT NOT NULL,
  ai_reason TEXT NOT NULL,
  ai_confidence REAL,
  stage TEXT NOT NULL,
  lp TEXT,
  model_id TEXT NOT NULL,
  theme TEXT,
  demo INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  proposal TEXT NOT NULL,
  reason TEXT NOT NULL,
  payload TEXT,
  comment TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER REFERENCES projects(id),
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  day TEXT NOT NULL,
  visits INTEGER NOT NULL,
  signups INTEGER NOT NULL,
  ad_spend_jpy INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER,
  purpose TEXT NOT NULL,
  model_id TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  error TEXT
);
CREATE TABLE IF NOT EXISTS lp_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  version INTEGER NOT NULL,
  lp TEXT NOT NULL,
  note TEXT,
  review TEXT
);
-- 判断の裏比較: 実際の判断と同じ入力を他のAIにも渡し、答えを記録だけする
CREATE TABLE IF NOT EXISTS shadow_judgments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  round_id INTEGER NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  approval_id INTEGER,
  lp_version INTEGER NOT NULL,
  model_id TEXT NOT NULL,
  is_primary INTEGER NOT NULL,
  decision TEXT,
  confidence REAL,
  reason TEXT,
  next_action TEXT,
  error TEXT
);
-- AIの意見が割れたときの議論（判断の承認待ち1件につき1回）
CREATE TABLE IF NOT EXISTS debates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  approval_id INTEGER NOT NULL,
  round_id INTEGER NOT NULL,
  status TEXT NOT NULL, -- running / agreed / done / error
  payload TEXT,
  error TEXT
);
-- 毎日のアイデア出し: 3社が出した候補と、作者を伏せた採点
CREATE TABLE IF NOT EXISTS idea_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  batch_id TEXT NOT NULL,
  label TEXT NOT NULL, -- 採点時に使った伏せ字（A, B, ...）
  author_model TEXT NOT NULL,
  title TEXT NOT NULL,
  payload TEXT NOT NULL,
  avg_score REAL,
  selected INTEGER NOT NULL DEFAULT 0,
  project_id INTEGER
);
CREATE TABLE IF NOT EXISTS idea_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id INTEGER NOT NULL REFERENCES idea_candidates(id),
  scorer_model TEXT NOT NULL,
  score REAL NOT NULL,
  reason TEXT
);
-- ツールの設計書を、クラウドの Claude Code（ルーティン「案件の設計書を書く」）に書いてもらう依頼（designRoutine.ts）
-- status: waiting（ルーティンに頼む・書いている）/ api（ルーティンをやめ、API の AI で書く。api_at: 書き始めた時刻（ミリ秒）。0 は、まだ・止まって待っている）
--         / done（入った）/ gone（新しい依頼に置き換えた）/ failed（どちらでも書けなかった）
CREATE TABLE IF NOT EXISTS design_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  status TEXT NOT NULL DEFAULT 'waiting',
  instruction TEXT,
  comment TEXT,
  prev TEXT,
  job_key TEXT,
  routine_at TEXT,
  routine_url TEXT,
  routine_tries INTEGER NOT NULL DEFAULT 0,
  fire_errors INTEGER NOT NULL DEFAULT 0,
  fire_retry_at INTEGER NOT NULL DEFAULT 0,
  api_at INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
-- アイデア出しで3社が採点した案を、クラウドの Claude Code（ルーティン「案を選ぶ」）が調べて付け直し、案件にする案を決める依頼（selectRoutine.ts）
-- held: 枠がいっぱいで案件にできなかった会議の案を取り置いている（枠が空いたら waiting か fallback にする。releaseHeld）
-- status: waiting（ルーティンに頼む・選んでいる）/ chosen（ルーティンが選んだ）・fallback（ルーティンをやめ、3社の点で選ぶ）→ finishing（案件にしている）→ done（案件にした）/ gone（取りやめ）
-- ctx: 案件にするときに要るもの（JSON。どこから来たか・テーマ・候補・本来の選び方で選んだ案・休む決まり など）
-- scoring_system・scoring_user: 3社に渡した採点の指示（ルーティンにも同じ材料を渡す）
CREATE TABLE IF NOT EXISTS select_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'waiting',
  ctx TEXT NOT NULL,
  scoring_system TEXT NOT NULL,
  scoring_user TEXT NOT NULL,
  result TEXT,
  job_key TEXT,
  routine_at TEXT,
  routine_url TEXT,
  routine_tries INTEGER NOT NULL DEFAULT 0,
  fire_errors INTEGER NOT NULL DEFAULT 0,
  fire_retry_at INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  finish_key TEXT, -- 案件にしている処理の札（拾うたびに作る。札を持つ処理だけが続け・済みにできる）
  finish_at INTEGER NOT NULL DEFAULT 0 -- 案件にし始めた時刻（ミリ秒。status = finishing の間。止まったら時間がたって拾い直す）
);
-- じっくり案件のデータの下書き（AIが作り、人が確かめる）。承認されたものだけをツールに渡す
CREATE TABLE IF NOT EXISTS deep_data (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  spec TEXT NOT NULL, -- JSON: { fields, groups, note }
  rows TEXT NOT NULL, -- JSON: 1件ずつの配列
  status TEXT NOT NULL DEFAULT 'draft', -- draft / approved / rejected / revised
  comment TEXT -- 人の修正指示
);
-- LPのデザイン候補（最初の版だけ、3社に1案ずつ作らせて、作者を伏せて採点する）
CREATE TABLE IF NOT EXISTS lp_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  version INTEGER NOT NULL,
  label TEXT NOT NULL, -- 採点時に使った伏せ字（A, B, ...）
  author_model TEXT NOT NULL,
  lp TEXT NOT NULL,
  avg_score REAL,
  selected INTEGER NOT NULL DEFAULT 0, -- AIの採点で選ばれた
  human_selected INTEGER NOT NULL DEFAULT 0 -- 人が公開前に切り替えた
);
CREATE TABLE IF NOT EXISTS lp_candidate_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id INTEGER NOT NULL REFERENCES lp_candidates(id),
  scorer_model TEXT NOT NULL,
  score REAL NOT NULL,
  reason TEXT
);
-- SNSの投稿。投稿ごとに専用のリンク（?s=code）を付けて、そこから来た訪問と成果を数える
CREATE TABLE IF NOT EXISTS sns_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  platform TEXT NOT NULL DEFAULT 'x',
  code TEXT NOT NULL UNIQUE,
  angle TEXT, -- AIが考えた切り口
  text TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT 'ai', -- ai = AIの下書き / human = あなたが書いた
  status TEXT NOT NULL DEFAULT 'draft', -- draft / posted
  posted_at TEXT,
  post_url TEXT,
  impressions INTEGER, -- 表示回数（Xのアナリティクスから手入力。任意）。X の投稿は、翌日に反応を読むときに自動でも入れる（手入力があれば上書きしない。postReactions.ts）
  visits INTEGER NOT NULL DEFAULT 0,
  conversions INTEGER NOT NULL DEFAULT 0
);
-- 毎日の計画: 毎朝AIが全案件を振り返り、今のネックと今日やること（投稿・ページの改善など）を決める
CREATE TABLE IF NOT EXISTS daily_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL UNIQUE, -- 日本時間の YYYY-MM-DD
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  model_id TEXT NOT NULL,
  content TEXT NOT NULL, -- JSON: PlanContent（ネック・根拠・目標・昨日の振り返りなど）
  pause_new INTEGER NOT NULL DEFAULT 0, -- 今日は新しい案件づくりを休む
  idea_note TEXT -- 次のアイデア出しに伝える、今の課題
);
-- 計画の中の1つ1つの予定。5分ごとの見回りで、時刻が来たものから実行する
CREATE TABLE IF NOT EXISTS plan_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL REFERENCES daily_plans(id),
  at_time TEXT NOT NULL, -- 日本時間の HH:MM
  kind TEXT NOT NULL, -- promo = 案件の宣伝の投稿 / plain = 宣伝ではない普通の投稿 / improve = ページを直す
  platform TEXT, -- x / threads / bluesky（投稿のとき）
  project_id INTEGER, -- 宣伝・改善する案件
  angle TEXT, -- 投稿の切り口・直す内容
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- pending / done / failed / skipped / cancelled
  result TEXT, -- 投稿した文・結果・失敗の理由
  result_url TEXT,
  done_at TEXT
);
-- 提案箱: 毎日の計画でAIが「自分ではできないが、やると効く」と考えたことと、週の定例会議で出た改善案
CREATE TABLE IF NOT EXISTS plan_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER REFERENCES daily_plans(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  title TEXT NOT NULL,
  how TEXT, -- 具体的にどうしてほしいか
  why TEXT, -- なぜ効くと考えたか
  status TEXT NOT NULL DEFAULT 'open', -- open / done / declined
  note TEXT, -- あなたのひとこと（やった結果・やらない理由）
  decided_at TEXT
);
-- 外の声: 実際の人の反応（AIの解釈ではないもの）。公開ページの「ひとこと聞かせてください」から届いたものと、運営者が聞いて記録したもの
CREATE TABLE IF NOT EXISTS external_voices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER,
  source TEXT NOT NULL, -- site = 公開ページの質問 / acquaintance = 知人 / community = コミュニティ / sns = SNS / other
  choice TEXT, -- 公開ページの質問で選ばれた項目
  text TEXT NOT NULL DEFAULT '',
  remote_id INTEGER UNIQUE, -- 公開ページの質問のとき、Supabase の feedback の id
  version INTEGER
);
-- 調べもの: 朝会のAIが「分からないこと」を1つ決め、Webの公開情報で調べた結果（出典つき）。分からなければ保留のまま残す
CREATE TABLE IF NOT EXISTS research (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  plan_id INTEGER,
  project_id INTEGER,
  question TEXT NOT NULL, -- 分からないこと
  why TEXT, -- 分かると、どの判断が変わるか
  how TEXT, -- どう調べるか
  asked_by TEXT, -- 問いを決めたAI
  status TEXT NOT NULL DEFAULT 'pending', -- pending / running / answered / unknown / failed
  summary TEXT, -- 分かったこと
  findings TEXT, -- JSON: [{point, url, title}]
  unknown TEXT, -- 調べても分からなかったこと
  model_id TEXT,
  searches INTEGER,
  done_at TEXT
);
-- 日報: 毎晩、その日の朝会の担当AIが1日の結果を書く
-- note_title・note_body・images は、運営者の note に貼る下書きと画像を作っていたときの名残（運営者が不要と決め、今は空で入れる）
CREATE TABLE IF NOT EXISTS daily_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL UNIQUE, -- 日本時間の YYYY-MM-DD
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  model_id TEXT NOT NULL,
  content TEXT NOT NULL, -- JSON: DiaryContent
  note_title TEXT NOT NULL,
  note_body TEXT NOT NULL, -- note に貼る Markdown（運営者の感想を書く欄を残してある）
  images TEXT NOT NULL DEFAULT '[]' -- JSON: [{file, label}]
);
-- 外の声で変わった判断: AIが外の声を根拠に、何を変えたか
CREATE TABLE IF NOT EXISTS voice_effects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  scene TEXT NOT NULL, -- 朝会 / 判断 / 定例会議
  model_id TEXT,
  project_id INTEGER,
  voice_ids TEXT NOT NULL, -- JSON: external_voices の id
  change TEXT NOT NULL
);
-- 社員の声: AIの社員のつぶやき・感想・心配・ダメ出し（決めることはない。気になったものは提案箱へ昇格できる）
CREATE TABLE IF NOT EXISTS voices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  model_id TEXT,
  scene TEXT NOT NULL, -- 声が出た場面（判断・教訓・LPのチェック・朝会・定例会議 など）
  project_id INTEGER,
  text TEXT NOT NULL,
  request_id INTEGER -- 提案箱に昇格したとき
);
CREATE TABLE IF NOT EXISTS ai_traces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  purpose TEXT NOT NULL,
  model_id TEXT NOT NULL,
  project_id INTEGER,
  system TEXT NOT NULL,
  input TEXT NOT NULL,
  output TEXT,
  error TEXT,
  input_chars INTEGER NOT NULL DEFAULT 0,
  output_chars INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS interventions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  happened TEXT NOT NULL,
  noticed TEXT NOT NULL,
  decision TEXT NOT NULL,
  result TEXT,
  found_by TEXT,
  commit_sha TEXT,
  seed_key TEXT,
  edited INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 運営のアカウントのフォロワー数（1日1回。日本時間の日付ごと）。どの投稿・案件で増えたかを、だいたい見るため
CREATE TABLE IF NOT EXISTS account_stats (
  day TEXT NOT NULL,
  platform TEXT NOT NULL,
  followers INTEGER NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (day, platform)
);

-- 動くツールを遊ぶ様子の動画（SNSに投稿するため。AIが台本を書いて録画し、コマを確かめる。playVideo.ts）
CREATE TABLE IF NOT EXISTS play_videos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  version INTEGER NOT NULL,
  file TEXT NOT NULL,
  hook TEXT NOT NULL,
  caption TEXT NOT NULL,
  script TEXT NOT NULL,
  check_json TEXT,
  ok INTEGER NOT NULL DEFAULT 0
);

-- Claude Code がツールと一緒に書いた、遊ぶ様子の動画の台本（手順と一言）。入れたツールの HTML のハッシュと結び付ける
-- じっくり案件のツールに付ける画像。人が開発のカードか案件の画面から入れる。素材（kind = asset）は公開用の保存領域に置き、ここには名前と URL を残す
-- 見本（kind = ref）は公開せず、ダッシュボードのデータの場所に置く（url は空。file にファイル名）
-- 同じ名前で入れ直すと差し替える（公開済みの版は、前の URL の画像を使い続ける）
CREATE TABLE IF NOT EXISTS tool_assets (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (project_id, name)
);

-- 案件をまたいで使える素材の棚（assetShelf.ts。1/2。docs/design-asset-shelf.md）
-- 3Dモデル（人型・動き）・HDR・音を置き、作る側が名前で頼むと案件の素材に写す（ファイルは同じ URL を指す。置き場のファイルは消さないので、写した先の版も読める）
-- spec: 中身の決まりの JSON（人型: {rig: "mixamo", rigTask, rigAt} / 動き: {rig: "mixamo", motion}）。from_project: 元の案件
CREATE TABLE IF NOT EXISTS shelf_assets (
  name TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  note TEXT,
  credit TEXT,
  spec TEXT,
  from_project INTEGER,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 作る側（設計書・ツールのルーティン）や運営者が頼んだ、画像AIで作る画像（assetImages.ts。12/24。docs/design-tool-assets-2.md の段2）
-- waiting = 作る前 / working = 作っている / done = 入れた / failed = 作れなかった / skipped = 上限・設定で作らなかった
-- approval_id: 頼んだ開発待ち（ルーティンは、その開発待ちの画像が作り終わってから頼む）。運営者の作り直しは null
CREATE TABLE IF NOT EXISTS asset_wants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  approval_id INTEGER,
  source TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  use TEXT,
  size TEXT NOT NULL,
  transparent INTEGER NOT NULL DEFAULT 0,
  prompt TEXT NOT NULL,
  base TEXT,
  status TEXT NOT NULL DEFAULT 'waiting',
  error TEXT,
  done_at TEXT,
  claimed_at TEXT
);

-- 遊びの物差しの、測る用の台本（lab-measure。playMeasure.ts。12/26）。ツールのコード（html_hash）ごとに持つ
CREATE TABLE IF NOT EXISTS measure_scripts (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  html_hash TEXT NOT NULL,
  script TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (project_id, html_hash)
);
CREATE TABLE IF NOT EXISTS play_scripts (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  html_hash TEXT NOT NULL,
  script TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (project_id, html_hash)
);
-- その場で AI を呼ぶツールの、AIへの指示（toolAi.ts）。ツールのコード（html_hash）ごとに持つ
-- approved_at: 人が公開を承認して、このコードとこの指示の組み合わせを承認した時刻（なければ、まだ承認していない）
CREATE TABLE IF NOT EXISTS tool_ai_specs (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  html_hash TEXT NOT NULL,
  spec TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  approved_at TEXT,
  PRIMARY KEY (project_id, html_hash)
);
-- AIへの指示を書き換えた回数の番号（コードごと）。取り込みが失敗して戻すときに、そのあとに誰も書き換えていないかを見る（toolAi.ts）
CREATE TABLE IF NOT EXISTS tool_ai_spec_revs (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  html_hash TEXT NOT NULL,
  rev INTEGER NOT NULL,
  PRIMARY KEY (project_id, html_hash)
);
-- みんなで共有する保存の決まり（選択肢・スコアの決まり。toolAi.ts の共有の仕組み）。tool_ai_specs と同じ形
CREATE TABLE IF NOT EXISTS tool_shared_specs (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  html_hash TEXT NOT NULL,
  spec TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  approved_at TEXT,
  PRIMARY KEY (project_id, html_hash)
);
CREATE TABLE IF NOT EXISTS tool_shared_spec_revs (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  html_hash TEXT NOT NULL,
  rev INTEGER NOT NULL,
  PRIMARY KEY (project_id, html_hash)
);
-- 外部の API の鍵の登録（toolApiApproval.ts）。番号が鍵の変数の名前（LAB_API_KEY_<案件番号>_<番号>）になる
-- 提供元・ホスト・鍵の付け方のどれかが変わったら、新しい登録（新しい番号）にする（前の提供元の鍵を、新しい提供元に送らない）
CREATE TABLE IF NOT EXISTS tool_api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  provider TEXT NOT NULL,
  host TEXT NOT NULL,
  key_in TEXT NOT NULL,
  key_name TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- 外部の API の承認の版の番号（案件と API の名前ごと。承認を消しても残す。同じ名前で足し直しても、前の版の番号を使わない。PR #251 の ai-review の指摘）
CREATE TABLE IF NOT EXISTS tool_api_revs (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  rev INTEGER NOT NULL,
  PRIMARY KEY (project_id, name)
);
-- Supabase に承認を書き始めた案件（書き始めたら残す。却下のときに、Supabase の決まりを消さないといけないかを見る。PR #251 の ai-review の指摘）
CREATE TABLE IF NOT EXISTS tool_api_synced (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id),
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- 仕組み待ちの案件の、足りない仕組みと提案箱の提案のつながり（missingWait.ts。docs/design-idea-free.md の第3段）
-- idx: 案件の足りない仕組みの何番目か。proposal_id: その仕組みを作る提案（提案を作れなかったときは null）。done_at: その仕組みができた時刻（第4段で入れる）
CREATE TABLE IF NOT EXISTS missing_links (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  idx INTEGER NOT NULL,
  what TEXT NOT NULL,
  proposal_id INTEGER REFERENCES plan_requests(id),
  human INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  done_at TEXT,
  PRIMARY KEY (project_id, idx)
);
-- 運営者が承認した外部の API の決まり（案件と API の名前ごと）。rev は、決まりか鍵の登録が変わって承認し直すたびに進める
CREATE TABLE IF NOT EXISTS tool_api_approvals (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  spec TEXT NOT NULL,
  key_id INTEGER REFERENCES tool_api_keys(id),
  rev INTEGER NOT NULL,
  approved_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (project_id, name)
);

-- 実験の記録の動画（運営者が不要と決めて、作る仕組みを外した。前に作った分の記録だけが残る）
CREATE TABLE IF NOT EXISTS record_videos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  caption TEXT NOT NULL,
  file TEXT NOT NULL,
  model_id TEXT NOT NULL,
  script TEXT NOT NULL
);

-- 週の定例会議: 3社がそれぞれ1週間を振り返って改善案を出し、作者を伏せて採点し合う。上位の案を提案箱に入れる
CREATE TABLE IF NOT EXISTS meetings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  chair_model TEXT NOT NULL, -- 議事録と発信用の下書きをまとめたAI（週ごとに交代）
  content TEXT NOT NULL, -- JSON: WeeklyContent
  report_id INTEGER -- 一緒に作った発信用の下書き（reports）
);
-- 週ごとのレポート（AIが1週間の数字と動きをまとめ、発信用の下書きも作る）
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  model_id TEXT NOT NULL,
  content TEXT NOT NULL -- JSON（Report 型）
);
-- 集客の作戦（フォロワー0のアカウントを、どこから伸ばすかをAIが考えたもの）
CREATE TABLE IF NOT EXISTS growth_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  model_id TEXT NOT NULL,
  input TEXT, -- そのときのフォロワー数や、あなたの希望
  content TEXT NOT NULL, -- JSON（GrowthPlan 型）
  done TEXT NOT NULL DEFAULT '[]' -- 「今週やること」のうち済んだものの番号（JSON）
);
-- 宣伝の投稿の反応を読んだときの数（読むたびに1行。どう伸びたかを後から見るため。12/14 に運営者が決めた。postReactions.ts）
CREATE TABLE IF NOT EXISTS sns_post_reads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL REFERENCES sns_posts(id),
  at TEXT NOT NULL DEFAULT (datetime('now')),
  impressions INTEGER,
  likes INTEGER,
  replies INTEGER,
  reposts INTEGER,
  visits INTEGER
);
-- 自分のSNSの投稿についたコメント。AIが返信の案を書き、人が「送る」を押したものだけ返信する
CREATE TABLE IF NOT EXISTS sns_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
  post_id INTEGER NOT NULL REFERENCES sns_posts(id),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  platform TEXT NOT NULL, -- threads / bluesky
  ext_id TEXT NOT NULL, -- そのサービスでのコメントのID（Bluesky は at:// のURI）
  ext_cid TEXT, -- Bluesky で返信するときに使う
  root_uri TEXT, -- Bluesky: 自分の投稿のURI
  root_cid TEXT,
  author TEXT NOT NULL,
  text TEXT NOT NULL,
  commented_at TEXT,
  draft TEXT, -- AIが書いた返信の案（空なら「返さなくてよい」）
  draft_reason TEXT, -- 返さなくてよい理由など
  status TEXT NOT NULL DEFAULT 'new', -- new / replied / ignored
  reply_url TEXT,
  replied_at TEXT,
  UNIQUE (platform, ext_id)
);
-- ゲームの見本の棚: ゲーム（ねらいが「広がる」）の、目指す見た目の見本の画像とタグ（gameRefs.ts。AIに見せるだけで、公開はしない）
-- source: manual（運営者が送った）/ viral（伸びた投稿のうち作り込みが「高」）/ own（自分たちの当たり）
CREATE TABLE IF NOT EXISTS game_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  source TEXT NOT NULL,
  url TEXT UNIQUE, -- 元の URL（画像を送ったときは空）
  viral_post_id INTEGER UNIQUE, -- 伸びた投稿から入れたとき
  project_id INTEGER, -- 自分たちの当たりから入れたとき
  version INTEGER,
  title TEXT,
  status TEXT NOT NULL DEFAULT 'queued', -- queued / ok / error
  error TEXT,
  shots TEXT, -- JSON: dataDir("game-refs") の中のファイル名の配列（最大4枚）
  tags TEXT, -- JSON: { fun, subject, camera, light, color, text, effect }
  note TEXT, -- まねしたい良い点（AIのメモ）
  scores TEXT, -- JSON: 見た目の物差し（lookScores.ts）の点
  used INTEGER NOT NULL DEFAULT 0, -- 案件に見せた回数
  UNIQUE (project_id, version)
);
-- デザインの参考のライブラリ: あなたが選んだLPのURLから、画面を撮ってAIがタグを付ける（ページを作るときの参考にだけ使う。公開はしない）
CREATE TABLE IF NOT EXISTS design_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  url TEXT NOT NULL UNIQUE,
  title TEXT,
  status TEXT NOT NULL DEFAULT 'queued', -- queued / ok / error
  error TEXT,
  shot_pc TEXT, -- dataDir("refs") の中のファイル名
  shot_sp TEXT,
  tags TEXT, -- JSON: { mood, industry, layout, palette, typography }
  note TEXT, -- どこが良いか（AIのメモ）
  used INTEGER NOT NULL DEFAULT 0 -- ページ作りで参考にした回数
);
-- 話題の個人開発の投稿: あなたが貼ったURLと、アイデアを出す日のXの検索で拾ったもの。AIが「なぜ伸びたか」をまとめ、投稿・LP・アイデア出しの参考にする（画像は保存しない）
CREATE TABLE IF NOT EXISTS viral_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  tweet_id TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual', -- manual / search
  status TEXT NOT NULL DEFAULT 'queued', -- queued / ok / error
  error TEXT,
  author TEXT,
  text TEXT,
  posted_at TEXT,
  likes INTEGER, reposts INTEGER, bookmarks INTEGER, views INTEGER, images INTEGER,
  analysis TEXT -- JSON: { genre, format, hook, visual, why, takeaway, angle }
);
-- 伸びるものの傾向の、週ごとのまとめ（viralTrends.ts。12/7 に運営者が決めた）。stats: コードで数えた割合（話題の投稿と、自分たちの「広がる」の案件）、summary: AI が数字を読んで書いた傾向
CREATE TABLE IF NOT EXISTS viral_trends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  stats TEXT NOT NULL,
  summary TEXT NOT NULL
);
-- 話題の投稿を型に分けたもの（viralForms.ts。12/11 に運営者が決めた）。forms: JSON の配列 { name, how, why, works }（works は、同じ作品の投稿の番号の組）
CREATE TABLE IF NOT EXISTS viral_forms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  forms TEXT NOT NULL
);
-- 「こういうの欲しい」の声: アイデアを出す日のXの検索で拾い、AIがプロダクトの需要だけを残す。アイデア出しに渡す（投稿者には返信・メンションしない）
CREATE TABLE IF NOT EXISTS user_wants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  tweet_id TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  text TEXT NOT NULL,
  posted_at TEXT,
  likes INTEGER, reposts INTEGER, bookmarks INTEGER, replies INTEGER,
  status TEXT NOT NULL DEFAULT 'ok', -- ok（需要）/ rejected（買い物の話など、プロダクトの需要ではない）
  who TEXT, -- 誰が
  problem TEXT, -- 何に困っている・何が欲しい
  note TEXT -- AIのメモ（外した理由など）
);
-- 自由なデザインのページの候補（Claude と別の会社のAIの2案を作り、画面を見たAIの採点で1つを公開する。以前は参考なし・参考ありの2案）
CREATE TABLE IF NOT EXISTS page_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  version INTEGER NOT NULL,
  with_refs INTEGER NOT NULL DEFAULT 0,
  ref_ids TEXT, -- JSON: 見せた参考の番号
  score REAL,
  reason TEXT,
  selected INTEGER NOT NULL DEFAULT 0,
  check_json TEXT -- PageCheck（撮った画面など）
);
-- どこから来たか（流入元）ごとの人数と、ページの中で進んだ段の人数（取り込むたびに作り直す）。data は ChannelRow[] のJSON。ほかのサイトはサイト名だけを持つ
CREATE TABLE IF NOT EXISTS lp_channels (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  version INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (project_id, version)
);
-- 日ごと・流入元ごとの訪問者と、その日に利用・登録した人（取り込むたびに案件ごとに作り直す。毎日の計画の材料。提案箱 #155）。host は「ほかのサイト」のサイト名（ほかは空）
CREATE TABLE IF NOT EXISTS lp_channel_days (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  day TEXT NOT NULL,
  channel TEXT NOT NULL,
  host TEXT NOT NULL DEFAULT '',
  visitors INTEGER NOT NULL,
  conv INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, day, channel, host)
);
-- ページの中での動き（公開サイトの lp_events から、取り込むたびに作り直す）。版ごと・イベントごとの人数
CREATE TABLE IF NOT EXISTS lp_funnel (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  version INTEGER NOT NULL,
  name TEXT NOT NULL, -- cta_click / form_start / section_view / scroll_depth / sign_up / sign_up_error / tool_use / share
  detail TEXT NOT NULL DEFAULT '',
  visitors INTEGER NOT NULL
);
-- 世の中の話題（Googleトレンドの急上昇ワード、はてなブックマークの人気エントリー）。毎日1回取って、アイデア出しに渡す
CREATE TABLE IF NOT EXISTS trend_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
  source TEXT NOT NULL, -- google / hatena
  items TEXT NOT NULL -- JSON（TrendItem[]）
);
-- 実験メモ: 実験で気づいたこと。AI（開発中の観察）とあなたの両方が書ける
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  author TEXT NOT NULL CHECK (author IN ('ai', 'human')),
  topic TEXT NOT NULL, -- idea / design / judge / cost / tool / other
  certainty TEXT NOT NULL DEFAULT 'once', -- once = 1回見ただけ / trend = 何度か見た / confirmed = 数字で確かめた
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  project_id INTEGER REFERENCES projects(id)
);
-- 公開前チェックの評価（AIの成績）: 正解の決まった例（checkEvalCases.ts）を、本番と同じチェックの指示で判定させ、見逃しと止めすぎを数える
CREATE TABLE IF NOT EXISTS check_evals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  model_id TEXT NOT NULL,
  prompt_hash TEXT NOT NULL, -- チェックの指示と例の指紋（指示・例のどれかを変えたら変わる）
  status TEXT NOT NULL DEFAULT 'running', -- running / done / error
  cost_usd REAL,
  error TEXT
);
-- ツールのチェックの記録（運営者が決めた）: 1回ごとに、AIのチェックが止めたか・指摘・自動テストと決まりの指摘の数を残す。
-- 公開前チェックのテスト（check_evals）は紹介ページのチェックだけを測っていて、項目が増え続けるツールのチェックの止めすぎを見られなかった（toolCheckStats.ts）
-- ツールを作った AI が「一覧にないけれど使いたかった」と書いたライブラリ（lab-lib-wish。libWishes.ts）。同じ案件・同じ名前は1件だけ
CREATE TABLE IF NOT EXISTS tool_lib_wishes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL, -- そろえた名前（小文字・空白を1つに）
  label TEXT NOT NULL, -- 書かれたままの名前
  purpose TEXT NOT NULL DEFAULT '',
  UNIQUE (project_id, name)
);
CREATE TABLE IF NOT EXISTS tool_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER REFERENCES projects(id),
  by TEXT NOT NULL, -- ai = AIが書いたツール / claude-code = Claude Code で作ったツール
  ai_ok INTEGER NOT NULL, -- AIのチェック（reviewTool）で止めなかったか。1 = 止めなかった（ok で、指摘も0件）。公開を止める条件と同じ（PR #185 の ai-review の指摘）
  ai_issues TEXT NOT NULL, -- JSON（AIのチェックの指摘。全部）
  static_issues INTEGER NOT NULL DEFAULT 0, -- 決まり（staticToolIssues）の指摘の数
  test_issues INTEGER NOT NULL DEFAULT 0 -- ブラウザでの自動テストの指摘の数
);
CREATE TABLE IF NOT EXISTS check_eval_results (
  eval_id INTEGER NOT NULL REFERENCES check_evals(id),
  case_id TEXT NOT NULL,
  expect TEXT NOT NULL, -- ok / ng
  type TEXT, -- 問題ありの例の種類
  got_ok INTEGER, -- チェックの答え（1 = 問題なし、0 = 問題あり、NULL = 答えが取れなかった）
  issues TEXT, -- JSON（チェックが挙げた問題点）
  error TEXT,
  PRIMARY KEY (eval_id, case_id)
);
-- 公開前チェックの試験問題の候補（運営者が決めた）: 人が公開前チェックの結果を覆したとき（止めたページを公開した・通したページを却下した）のページを残す。
-- AIが「入れるか・正解・種類・おすすめ度・理由」を付け、運営者が1クリックで正解を決めたものだけを試験に入れる
CREATE TABLE IF NOT EXISTS check_eval_seeds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  approval_id INTEGER NOT NULL UNIQUE REFERENCES approvals(id),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  lp_version INTEGER NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL, -- lp / tool
  target TEXT NOT NULL,
  solution TEXT NOT NULL,
  lp TEXT NOT NULL, -- JSON（そのときのページ）
  ai_ok INTEGER NOT NULL, -- 公開前チェックの答え（1 = 問題なし、0 = 問題あり）
  ai_issues TEXT NOT NULL, -- JSON（チェックが挙げた問題点）
  human_action TEXT NOT NULL, -- approve / reject / revise
  human_comment TEXT,
  suggest_expect TEXT, -- AIのおすすめ: ok / ng / skip（入れない）
  suggest_type TEXT,
  suggest_score INTEGER, -- おすすめ度（1〜5）
  suggest_reason TEXT,
  suggest_model TEXT,
  suggest_error TEXT,
  status TEXT NOT NULL DEFAULT 'candidate', -- candidate / adopted / dismissed
  expect TEXT, -- 運営者が決めた正解（ok / ng）
  type TEXT, -- 運営者が決めた問題の種類（ng のとき）
  decided_at TEXT
);
-- プロンプトの比較（AIの成績）: 同じ案件・同じAIで、指示の渡し方だけを変えたLPを2つ作り、3社が作り方を伏せて画面で採点する
-- 作ったLPは案件には使わない。a は今の渡し方、b は変えた渡し方
CREATE TABLE IF NOT EXISTS prompt_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  factor TEXT NOT NULL, -- role / rules / refs / reader / effort / review
  model_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running', -- running / done / error
  a_json TEXT, -- {shots, pc, issues, chars}
  b_json TEXT,
  score_a REAL,
  score_b REAL,
  judges TEXT, -- JSON（PageJudge[]）
  cost_usd REAL,
  error TEXT
);
-- 毎日の計画に渡す東京の天気（Open-Meteo）。1日1行。day が一意なので、複数のプロセスでも、その日に読むのは最初に行を入れた1つだけ
CREATE TABLE IF NOT EXISTS day_weather (
  day TEXT PRIMARY KEY, -- 日本時間の日付 YYYY-MM-DD
  status TEXT NOT NULL DEFAULT 'fetching', -- fetching = 読んでいる途中 / done = 読み終えた（読めなかった日も done で weather は []）
  weather TEXT NOT NULL DEFAULT '[]', -- JSON（DayWeather[]）
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- 試し: 朝会が決めた「何を変えて、いつ・何の数字で判断するか」（運営者が決めた。翌朝のAIが、少ない数字で早々に勝ち負けを決めないように）
-- status: open（判定日時を待っている）/ decided（判定日時に結論を出した）/ expired（下限に届かず、延ばしても届かなかった）
CREATE TABLE IF NOT EXISTS plan_trials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  question TEXT NOT NULL, -- 何を確かめるか
  change TEXT NOT NULL, -- 何を変えるか（例: 同じツールを静止画と短い動画で紹介する）
  metric TEXT NOT NULL, -- 見る数字（visits / conversions）
  judge_at TEXT NOT NULL, -- 判定日時（UTC）
  hours INTEGER NOT NULL, -- 始めてから判定までの時間
  min_visits INTEGER NOT NULL, -- この訪問に届かなければ、判断を保留する
  focus INTEGER NOT NULL DEFAULT 0, -- 新しい案件を休んで、利用の出た既存の案件の集客を試すもの
  extended INTEGER NOT NULL DEFAULT 0, -- 下限に届かず、判定日時を1回延ばした
  status TEXT NOT NULL DEFAULT 'open',
  verdict TEXT, -- win / lose / unclear
  result TEXT,
  decided_at TEXT,
  decided_by TEXT,
  final_visits INTEGER, -- 判定したとき（閉じたとき）の訪問・登録/利用（終わったあとの流入を足さずに、結論の元の数字を残す）
  final_conversions INTEGER
);
-- 教訓が使われた記録（教訓を見て判断や案を変えたときだけ。lessons.ts）
CREATE TABLE IF NOT EXISTS lesson_uses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  lesson_id INTEGER NOT NULL REFERENCES lessons(id),
  scene TEXT NOT NULL, -- アイデア出し / 朝会
  model_id TEXT,
  project_id INTEGER, -- 変えた先の案件
  kind TEXT NOT NULL, -- idea / improve / trial / promo / plain / other
  ref_id INTEGER, -- 変えた先の番号（improve は直して公開した版、trial は試し、promo・plain は朝会の予定。結果を番号で引く）
  change TEXT NOT NULL -- 何をどう変えたか
);
-- 同じ教訓を、同じ変えた先に2回数えない（PR #211 の ai-review の指摘）
CREATE UNIQUE INDEX IF NOT EXISTS lesson_uses_once ON lesson_uses (lesson_id, kind, COALESCE(project_id, 0), COALESCE(ref_id, 0));
CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  project_id INTEGER REFERENCES projects(id),
  text TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
-- 材料（外の声・SNSのコメント・調べもの・教訓）を、どの場面で AI に渡したか（materials.ts。12/6 から記録）
CREATE TABLE IF NOT EXISTS material_seen (
  kind TEXT NOT NULL,
  item_id INTEGER NOT NULL,
  scene TEXT NOT NULL,
  first_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_at TEXT NOT NULL DEFAULT (datetime('now')),
  n INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (kind, item_id, scene)
);
-- 見た目の練習（practice.ts。docs/design-practice-routine.md）。苦手な質感を、本番の外で練習する
-- status: waiting（練習待ち。comment があればやり直し）/ judging（結果が入り、運営者の判断待ち）/ passed（合格）/ stopped（やめた）
-- run: いまの起動の実行の番号（起動ごとに変える。結果は、この番号を添えたものだけ受け取る）
-- ready: 運営者が見本をそろえ終えた（自動で頼むのは、これが 1 のお題だけ）
CREATE TABLE IF NOT EXISTS practice_topics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  name TEXT NOT NULL,
  goal TEXT NOT NULL,
  part TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting',
  comment TEXT,
  stop_reason TEXT,
  routine_at TEXT,
  routine_url TEXT,
  routine_tries INTEGER NOT NULL DEFAULT 0,
  run TEXT,
  ready INTEGER NOT NULL DEFAULT 0
);
-- お題の見本の画像（公開しない。dataDir("practice", "t<番号>") に置く）
CREATE TABLE IF NOT EXISTS practice_refs (
  topic_id INTEGER NOT NULL REFERENCES practice_topics(id),
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  file TEXT NOT NULL,
  note TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (topic_id, name)
);
-- 練習の結果（作る側が入れた見本のページ・撮った画面・作り方の要点・回ごとの気づき、AI の判定と運営者の判断）
-- refs: この練習で使った見本（頼んでから決めるまで見本は変えられないので、作る側が見た見本と同じ。AI の判定と画面の比べに使う）
CREATE TABLE IF NOT EXISTS practice_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_id INTEGER NOT NULL REFERENCES practice_topics(id),
  at TEXT NOT NULL DEFAULT (datetime('now')),
  html TEXT NOT NULL,
  shots TEXT NOT NULL,
  recipe TEXT NOT NULL,
  rounds TEXT NOT NULL,
  refs TEXT NOT NULL DEFAULT '[]',
  judge INTEGER,
  judge_note TEXT,
  judge_error TEXT,
  decision TEXT,
  comment TEXT,
  decided_at TEXT
);
-- 部品集（運営者が合格にした練習の作り方）。同じ名前を上書きしても、前の版は残す
CREATE TABLE IF NOT EXISTS parts (
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  use TEXT NOT NULL,
  recipe TEXT NOT NULL,
  html TEXT NOT NULL,
  shots TEXT NOT NULL,
  topic_id INTEGER NOT NULL,
  result_id INTEGER NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (name, version)
);
`;

const g = globalThis as unknown as { __aiLabDb?: Database.Database; __aiLabSchema?: string };

export function db(): Database.Database {
  if (!g.__aiLabDb) {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    const conn = new Database(DB_PATH);
    conn.pragma("journal_mode = WAL");
    g.__aiLabDb = conn;
  }
  // 開発中にスキーマを足しても、サーバーを再起動せずに反映されるようにする
  const version = SCHEMA + JSON.stringify(EXTRA_COLUMNS);
  if (g.__aiLabSchema !== version) {
    g.__aiLabDb.exec(SCHEMA);
    addColumns(g.__aiLabDb);
    splitAutoPublishReasons(g.__aiLabDb);
    g.__aiLabSchema = version;
  }
  return g.__aiLabDb;
}

// サーバーに移すとき用: 送られてきたDBの中身で、今のDBを丸ごと置き換える
// 先に別のファイルに書いて開けるか確かめてから入れ替えるので、壊れたファイルで上書きはしない
export function replaceDatabase(bytes: Buffer): { projects: number } {
  const tmp = `${DB_PATH}.import`;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  fs.writeFileSync(tmp, bytes);
  try {
    const check = new Database(tmp, { readonly: true });
    const ok = (check.pragma("integrity_check", { simple: true }) as string) === "ok";
    const hasProjects = !!check.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projects'").get();
    check.close();
    if (!ok || !hasProjects) throw new Error("送られてきたファイルは、このダッシュボードのDBではありません");
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  g.__aiLabDb?.close();
  g.__aiLabDb = undefined;
  g.__aiLabSchema = undefined;
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(DB_PATH + suffix, { force: true });
  fs.renameSync(tmp, DB_PATH);
  return { projects: (db().prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n };
}

// 後から足した列。既存のDBにも追加する
const EXTRA_COLUMNS: [table: string, column: string, def: string][] = [
  ["projects", "mode", "TEXT NOT NULL DEFAULT 'manual'"], // manual = 毎回承認 / auto = 自動で進める
  ["projects", "origin", "TEXT NOT NULL DEFAULT 'manual'"], // manual = 手動で依頼 / daily = 毎日の自動実行
  ["projects", "lp_version", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "improve_count", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "judged_visits", "INTEGER NOT NULL DEFAULT 0"], // 最後にAIが判断した時点の訪問数
  ["projects", "judged_ad_jpy", "INTEGER NOT NULL DEFAULT 0"], // 最後にAIが判断した時点の広告費
  ["metrics", "lp_version", "INTEGER NOT NULL DEFAULT 1"],
  ["approvals", "lp_version", "INTEGER NOT NULL DEFAULT 1"],
  ["shadow_judgments", "round_id", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "idea_model", "TEXT"], // アイデアを考えたAI（LPなど以降の作業は設定のAIが行う）
  ["projects", "public_slug", "TEXT"], // 公開用LPサイトでのURLの一部（実際に公開したものだけ）
  ["approvals", "routine_at", "TEXT"], // 開発待ちを、クラウドの Claude Code（ルーティン）に頼んだ日時と、作業の画面の URL（toolRoutine.ts）
  ["approvals", "routine_stopped_at", "TEXT"], // 運営者がルーティンの作業を「中断」した日時（中断したら、ルーティンは結果を入れられず、見回りも頼み直さない。12/30 に運営者が決めた。toolRoutine.ts）
  ["approvals", "routine_url", "TEXT"],
  ["tool_assets", "kind", "TEXT NOT NULL DEFAULT 'asset'"], // asset = 素材（公開用の置き場・ツールで読む） / ref = 見本（データの場所に置く・公開しない。docs/design-tool-assets-2.md）
  ["tool_assets", "note", "TEXT"], // 使い道（運営者が入れるときに書く1行。依頼文に入る）
  ["tool_assets", "file", "TEXT"], // 見本のファイル名（dataDir("tool-refs", "p<案件>") の中）。素材は null
  ["tool_assets", "source", "TEXT NOT NULL DEFAULT 'human'"], // human = 運営者が入れた / ai = 画像AIで作った（assetImages.ts） / stock = Poly Haven から取った（stockAssets.ts）
  ["tool_assets", "prompt", "TEXT"], // 画像AIで作ったときの指示文（作り直すときに使う）
  // 見た目の練習（practice.ts）: 結果を確かめている途中・案件の見本を写している途中の印（短い期限つき。止まっても期限で外れる）
  ["practice_topics", "submitting_at", "TEXT"],
  ["practice_topics", "copying_at", "TEXT"],
  ["asset_wants", "stock", "TEXT"], // Poly Haven（CC0）から取るもの（{type, query, map} の JSON。stockAssets.ts）。空 = 画像AIで作る
  ["asset_wants", "model3d", "TEXT"], // Tripo で作る3Dモデル（{sizeCm, gen, conv, call, at} の JSON。人型は rig・rigTask・rigAt も。model3dAssets.ts）。空 = 3Dモデルでない
  ["asset_wants", "result", "TEXT"], // できた画像の版の印（?file=assets の id と同じ。同じ名前を別々に頼んだとき、どの依頼の画像かを見分ける）
  ["asset_wants", "shelf", "TEXT"], // 棚から写すもの（棚の名前。assetShelf.ts）。空 = 棚から写さない
  ["asset_wants", "motion", "TEXT"], // 人の動き（{body, tripo} の JSON。assetShelf.ts）。Tripo の用意された動きに合えば Tripo で作り、合わなければ運営者に Mixamo を頼む
  ["tool_assets", "credit", "TEXT"], // 入手先と権利の表示（例: Poly Haven・CC0）。紹介ページに出す（docs/design-tool-assets-3.md）
  ["approvals", "initial_choice", "TEXT"], // 判断: AIの意見を見る前に人が選んだもの
  ["approvals", "final_choice", "TEXT"], // 判断: AIの意見と議論を見たあとに人が確定したもの
  ["approvals", "routine_tries", "INTEGER NOT NULL DEFAULT 0"], // 開発待ちをルーティンに頼んだ回数（入らなかったら、自動で1回だけ頼み直す。toolRoutine.ts）
  ["projects", "kind", "TEXT NOT NULL DEFAULT 'lp'"],
  ["lp_versions", "author_model", "TEXT"], // その版のLPを書いたAI
  ["projects", "public_version", "INTEGER"], // 公開用サイトに今出している版
  ["lp_versions", "test", "TEXT"],
  ["notes", "is_public", "INTEGER NOT NULL DEFAULT 0"], // 実験の公開ページに載せる
  ["projects", "notify_status", "TEXT"], // 撤退したときの登録者への連絡: pending = まだ / done = 連絡してメールアドレスを削除した // 動くツールの、ブラウザでの自動テストの結果（JSON） // 出し方: lp = 事前登録LP / tool = 動くツール
  ["metrics", "shares", "INTEGER NOT NULL DEFAULT 0"], // 動くツールがシェアされた数
  ["projects", "sns_paused", "INTEGER NOT NULL DEFAULT 0"],
  ["lp_versions", "tool_model", "TEXT"],
  ["lp_versions", "tool_rewrites", "INTEGER"], // チェックやテストで問題が出て、書き直した回数 // その版のツールのコードを書いたAI（ツール作成のAIの比較用）
  ["idea_candidates", "pick_kind", "TEXT"], // 案件にした案を、どの枠で選んだか（average = 平均点 / champion = 推し枠。選ばれていない・この印を付ける前の案は空）
  ["idea_candidates", "practice", "INTEGER NOT NULL DEFAULT 0"], // ライブ画面の「アイデア出しだけ見る」で出したもの（案件にしない・成績に数えない）
  ["projects", "end_reason", "TEXT"], // 撤退した理由の分類: unreached / unused / unspread / stopped
  ["projects", "first_channel", "TEXT"], // 企画のときに決めた、最初の利用者がいる場所
  ["projects", "first_test", "TEXT"], // 企画のときに決めた、最初の1週間の検証
  ["projects", "want_id", "INTEGER"], // 元になった「欲しい」の声（user_wants）
  ["page_candidates", "html", "TEXT"], // その案のページ（あとから人が入れ替えられるように残す）
  ["page_candidates", "judges", "TEXT"],
  // 投稿の反応（投稿の翌日と3日後に取り込む）と、切り口の型（効いた手の集計用）
  ["sns_posts", "likes", "INTEGER"],
  ["sns_posts", "replies", "INTEGER"],
  ["sns_posts", "reposts", "INTEGER"],
  ["sns_posts", "reactions_at", "TEXT"],
  ["sns_posts", "angle_type", "TEXT"],
  ["sns_posts", "buffer_post_id", "TEXT"], // Buffer で出して URL が返らなかった投稿の、Buffer の投稿の番号（あとで読み直して post_url を埋める。提案箱 #172）
  // SNS のアプリの中のブラウザで開いた人（提案箱 #108）: 見分けられた人・その成果・アプリの中で開いた人・その成果
  ["sns_posts", "inapp_known", "INTEGER NOT NULL DEFAULT 0"],
  ["sns_posts", "known_conversions", "INTEGER NOT NULL DEFAULT 0"],
  ["sns_posts", "inapp_visits", "INTEGER NOT NULL DEFAULT 0"],
  ["sns_posts", "inapp_conversions", "INTEGER NOT NULL DEFAULT 0"],
  ["sns_posts", "last_conversion_day", "TEXT"], // その投稿から来た人が登録・利用した、いちばん新しい日（日本時間。宣伝を止めた組を戻す判定に使う。提案箱 #228）
  ["plan_tasks", "likes", "INTEGER"],
  ["plan_tasks", "replies", "INTEGER"],
  ["plan_tasks", "reposts", "INTEGER"],
  ["plan_tasks", "reactions_at", "TEXT"],
  ["plan_tasks", "angle_type", "TEXT"],
  // AIだけで出した投稿を、人があとから見て付ける印（ok / bad）とひとこと。bad の書き方は次の計画で避けさせる
  // 提案箱: plan_requests に、毎朝の計画のお願いと、週の定例会議の提案をまとめる
  ["plan_requests", "source", "TEXT NOT NULL DEFAULT 'plan'"], // plan = 毎朝の計画 / meeting = 定例会議 / scene = ふだんの作業の途中 / error = エラーが続いた / revival = 敗者復活 / human = あなた / voice = 社員の声から昇格
  ["plan_requests", "proposer", "TEXT"], // 提案したAI
  ["plan_requests", "target", "TEXT NOT NULL DEFAULT 'human'"], // human = 運営者がやること / system = 仕組み（コード）の改善
  ["plan_requests", "score", "REAL"], // 定例会議で、ほかのAIが付けた点の平均（10点満点）
  ["plan_requests", "score_provisional", "INTEGER NOT NULL DEFAULT 0"], // 1 = 朝会で付けた仮の点（月曜の定例会議で採点し直して 0 にする。provisionalScore.ts）
  ["plan_requests", "urgent", "INTEGER NOT NULL DEFAULT 0"], // 1 = コードの見直しのルーティンが「急ぎ」の印を付けた守りの提案（codeReview.ts。提案箱に印を出し、運営者に知らせる。頼むのは、ほかの守りと同じく1日後）
  ["plan_requests", "meeting_id", "INTEGER"],
  ["plan_requests", "scene", "TEXT"], // どの場面で出た提案か（例: 判断 #42）
  ["plan_requests", "project_id", "INTEGER"],
  ["plan_requests", "ref_id", "INTEGER"], // 敗者復活: 元のアイデアの候補（idea_candidates）
  ["plan_requests", "ai_reply", "TEXT"], // あなたが入れた提案への、AIの返事
  // 提案箱の「仕組みの改善」を、クラウドの Claude Code（ルーティン）に頼んだとき（aiFix.ts）: 頼んだ日時・作業の画面の URL・運営者のひとこと
  ["plan_requests", "ai_fix_at", "TEXT"],
  ["plan_requests", "ai_fix_url", "TEXT"],
  ["plan_requests", "ai_fix_note", "TEXT"],
  ["plan_requests", "ai_fix_pr", "INTEGER"], // ルーティンが作った PR の番号と状態（open / merged / closed）。1時間に1回 GitHub から読む
  ["plan_requests", "ai_fix_pr_state", "TEXT"],
  // 開いている PR を、自動マージが人に回した日時（PR のコメントの印。UTC の 'YYYY-MM-DD HH:MM:SS'）。人に回っていなければ NULL。自動の依頼は、人に回った PR を「進めている」に数えない（autoAsk.ts。提案箱 #301）
  ["plan_requests", "ai_fix_human", "TEXT"],
  ["plan_requests", "repeats", "INTEGER NOT NULL DEFAULT 0"],
  ["plan_requests", "wait_notified_at", "TEXT"],
  ["plan_requests", "human_merge", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "brief", "TEXT"], // 運営者が書いた企画（あれば、運営者の企画から作った案件。idea_model は owner。作るときに、この決めごとから外れないよう渡す。ownerBrief.ts）
  ["projects", "guest_hidden", "INTEGER NOT NULL DEFAULT 0"], // 1: 来訪者に見せない（運営者が案件の画面で決める。案件の画面・プレビュー・一覧・判断待ち・ライブの出来事から外す。guestHidden.ts）
  ["missing_links", "pr", "INTEGER"], // 仕組み待ち（missingWait.ts。docs/design-idea-free.md の第4段）: マージされた PR の番号
  ["missing_links", "need_kind", "TEXT"], // その PR が足した要るものの種類（PR の説明文の「要るものの種類: 〜」。書いていなければ空の文字）
  ["missing_links", "work", "INTEGER NOT NULL DEFAULT 0"], // 1: マージのあとに運営者の作業が要る（運営者が案件の画面で「作業を終えた」にするまで、できたにしない）
  ["missing_links", "merged_seen_at", "TEXT"], // マージを見つけた日時
  ["missing_links", "prepared_at", "TEXT"], // 人の作業が要るもので、運営者が用意した（運営者への頼みを「やった」にした）日時
  ["missing_links", "prepare_error_at", "TEXT"], // 運営者が用意したのに、作る提案を入れられなかった最初の日時（記録を1回だけ残す。1時間ごとに入れ直す）
  ["projects", "missing_since", "TEXT"], // 仕組み待ちを数え始めた日時（14日で見送る。第4段が入る前からの案件は、第4段が入ってから数える）
  ["lp_channel_days", "kinds", "TEXT"], // 端末の種類の内訳（JSON: [["linux-chrome", 70], …]。全種類を多い順に。channels.ts の channelDays。提案箱 #286）
  ["projects", "missing_done_at", "TEXT"], // 足りない仕組みが全部できて、人の作業待ちに移した日時
  ["projects", "missing", "TEXT"], // 実験枠の案で、今ない仕組みが要るとき: 足りない仕組み（JSON。explore.ts の MissingNeed[]）。あれば仕組み待ち（missingWait.ts。docs/design-idea-free.md の第3段） // 1: この提案から作られた PR は、自動マージせずに人に回す（仕組みを足す提案など。codeReview.ts の markProposalHumanMerge。docs/design-idea-free.md） // 運営者へのお願いが7日返事待ちになったことを、運営者に知らせた日時（waits.ts） // 同じ趣旨の提案が、ほかに何回出たか（まとめた分。voices.ts）
  ["meetings", "kind", "TEXT NOT NULL DEFAULT 'weekly'"], // weekly = 週の定例会議 / adhoc = あなたが議題を出した臨時会議
  ["meetings", "topic", "TEXT"], // 臨時会議の議題
  ["voice_effects", "research_ids", "TEXT"], // JSON: 判断を変えた根拠になった調べもの（research の id）
  ["sns_posts", "human_review", "TEXT"],
  ["sns_posts", "human_note", "TEXT"],
  ["plan_tasks", "human_review", "TEXT"],
  ["plan_tasks", "human_note", "TEXT"], // JSON: 採点したAIごとの点数 [{modelId, a, b, reason}]（a が先に作った案）
  ["lp_versions", "solution_draft", "TEXT"], // 作った側が書き直した案件の説明で、チェックに指摘が残ったので、まだ保存していないもの。この版が公開されたら説明にする（loop.ts の applySolutionDraft。12/20）
  ["lp_versions", "improve_check", "TEXT"], // 改善の答え合わせ（JSON: 予想・変える所・見る数字・判断に要る訪問・期限・直す前の版。improveCheck.ts）
  ["lp_versions", "check_verdict", "TEXT"], // 答え合わせの結果（better / worse / flat / unclear）。空は待ち
  ["lp_versions", "check_result", "TEXT"], // 答え合わせの数字と、判断できなかった理由・同じ期間の届け方
  ["lp_versions", "check_decided_at", "TEXT"],
  ["lp_versions", "measure", "TEXT"], // 公開前に、遊びの物差しで測った結果（JSON。「広がる」の新しいツールだけ。playMeasure.ts）
  ["lp_versions", "look", "TEXT"], // 公開前に、遊んでいる画面で見た目を確かめた結果（JSON。「広がる」の新しいツールだけ。lookCheck.ts）
  ["play_scripts", "failed_version", "INTEGER"], // この台本を引き継いだ動画が、AI の確かめに落ちた版（その版では、この手順のままではもう使わない。playVideo.ts）
  ["plan_tasks", "improve_check", "TEXT"], // 朝会の「ページを直す」予定に、朝会が決めた答え合わせ（JSON。improveCheck.ts）
  ["plan_tasks", "plain_facts", "TEXT"], // 普通の投稿の予定: 朝会が見た数字（直近7日の日ごとの数字・宣伝の投稿の成績）。投稿のときに、今の数字と一緒に材料にする（plan.ts）
  ["page_candidates", "model", "TEXT"], // その案のページを書いたAI（空なら、参考のあり・なしで比べていたころの案で、Claude が書いた）
  ["lessons", "hold_reason", "TEXT"], // 保留した・直して置き換えた理由（定例会議の教訓の見直し。lessons.ts）
  ["lessons", "held_at", "TEXT"],
  ["lessons", "reviewed_at", "TEXT"],
  ["lessons", "revised_from", "INTEGER"], // 直して書き直した教訓の、元の番号
  ["lessons", "replaced_by", "INTEGER"], // 直して置き換えた先の教訓の番号
  ["lessons", "restored_at", "TEXT"], // 運営者が保留を戻した日時（そのあとに新しい結果が出るまで、見直さない）
  ["lessons", "review_note", "TEXT"], // 前回の見直しで決めたことと理由（維持も含む）
  ["lessons", "reviewed_decided", "INTEGER"], // 前回の見直し・運営者が戻したときの、結果の出た使い方の数（これより増えたら、もう一度見直す）
  ["plan_tasks", "text_only_reason", "TEXT"], // 朝会で確かめた、遊ぶツールの X の宣伝を文字だけで出す例外（JSON {kind, note}。提案箱 #227）。表示用の reason とは別に持ち、出したときの記録はこちらだけを見る
  ["plan_tasks", "lessons", "TEXT"], // 朝会の予定に付いた教訓の使い方（JSON。実行して変えた先が決まったら lesson_uses に残す。lessons.ts）
  ["lessons", "fact", "TEXT"], // 観測した事実（数字など）
  ["lessons", "interpretation", "TEXT"], // 仮の解釈
  ["lessons", "unknown", "TEXT"], // まだ判断できないこと
  ["lessons", "certainty", "TEXT"], // 確かさ: low（データ不足・保留）/ mid / high
  ["projects", "growth_focus_at", "TEXT"], // 集客の方針を最後に見直した日時（見直す前後の数字を分けるため）
  ["projects", "published_at", "TEXT"], // 最初に公開した日時
  ["projects", "publish_at", "TEXT"], // 予約した公開の時刻（UTC）。この時刻まで「作成」のまま待ち、見回りが公開する（publishSchedule.ts。12/2 に運営者が決めた）
  ["projects", "publish_at_by", "TEXT"], // 予約した人: human（運営者が承認するときに決めた）/ human-ai（運営者が承認し、時刻は AI に任せた）/ ai（全自動の公開で AI が決めた）
  ["projects", "publish_at_reason", "TEXT"], // AI が時刻を決めた理由
  ["projects", "judged_at", "TEXT"], // 最後にAIが判断した日時
  ["interventions", "result", "TEXT"], // 修正後の結果
  ["interventions", "found_by", "TEXT"], // 問題を見つけたのは誰か（カンマ区切り）
  ["interventions", "seed_key", "TEXT"], // 最初に入れた事例の目印（コードの内容で更新するため）
  ["interventions", "edited", "INTEGER NOT NULL DEFAULT 0"], // 画面で直した記録（コードの事例で上書きしない）
  ["projects", "index_visits", "INTEGER NOT NULL DEFAULT 0"], // 公開サイトの一覧から来た訪問者の数
  ["projects", "index_uses", "INTEGER NOT NULL DEFAULT 0"], // そのうち登録・利用した人の数
  ["projects", "hold_reason", "TEXT"], // 保留にした理由（人が書く）
  ["projects", "deep", "INTEGER NOT NULL DEFAULT 0"], // じっくり案件（大きなデータ・素材・磨く段を使い、人が要所で確かめる）
  ["projects", "deep_need", "TEXT"], // じっくり案件で要るデータ（アイデアに書かれたもの。大きなデータが要らないじっくり案件は空）
  ["projects", "deep_plan", "TEXT"], // じっくり案件で何を作り込むか（アイデアに書かれたもの）
  ["projects", "judge_visits", "INTEGER"], // 公開の前に決めた、この案件の判断に入る訪問（空はねらいの基準。judgeBasis.ts）
  ["projects", "judge_days", "INTEGER"],
  ["projects", "judge_reason", "TEXT"],
  ["projects", "aim", "TEXT"], // ねらい（spread 広がる / useful 役に立つ / return また来てもらう / demand 需要を確かめる。aims.ts）。前からある案件は空
  ["projects", "genre", "TEXT"], // ジャンル（自由な短い言葉。例: ガチャ・診断）
  ["projects", "site_category", "TEXT"], // 公開サイトの一覧のカテゴリを運営者が選んだもの（lp-site の categories.ts。空ならAIの判定を使う。siteCategory.ts）
  ["projects", "site_category_auto", "TEXT"], // 公開するときに軽いAIが選んだカテゴリ（合うものがなければ none。まだ判定していなければ空）
  // 「広がる」の判定の起点の、遊んだ人（利用）とシェアの累計（判断・再開のたびに今の累計にする。判定はこの差だけで見る）
  ["projects", "spread_base_plays", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "spread_base_shares", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "spread_base_roamed", "INTEGER"], // 起点のときの、公開サイトの中から回ってきて遊んだ人の累計（空なら、起点の日より前の日の分で数え直す。PR #475）
  ["projects", "spread_base_at", "TEXT"], // 上の累計を覚えた日時（UTC）。判定の起点より古ければ、起点の日からの数字を数え直す（PR #225 の ai-review の指摘）
  ["projects", "tool_maker", "TEXT"], // 通常案件の最初のツールを、クラウドの Claude Code（ルーティン）に作ってもらうと決めたとき 'claude-code'（loop.ts の routineTurnForNew）
  ["projects", "tool_errors_seen", "TEXT"], // 本番のツールのエラーを、どの版で何人まで知らせたか（{"v":版,"n":人数} の JSON。増えたときだけ知らせる）
  ["projects", "spread_hit", "INTEGER"], // 「広がる」の判定の結果（1 当たり / 0 当たらず。判定前は空）
  ["projects", "collect_count", "INTEGER NOT NULL DEFAULT 0"], // 続けると決める前に、AIが「様子を見る（collect）」を選んだ回数（loop.ts の MAX_COLLECT）
  ["play_videos", "source", "TEXT"], // 誰が撮ったか（routine = ツールを作ったルーティンが手元で録って編集した動画 / 空 = サーバーの自動の録画）。新作の初投稿は routine を先に使う（docs/design-routine-video.md）
  ["play_videos", "tool_hash", "TEXT"], // ルーティンの動画を録ったツールの HTML のハッシュ（受け取るときに、その版のツールと同じか確かめる）
  ["projects", "hall_at", "TEXT"], // 殿堂入りにした日時（UTC）。落ちた当たりを、公開は残して判断・改善・更新を止めた（hallOfFame.ts。12/24 に運営者が決めた）。集客に戻したら空にする
  ["projects", "public_kept", "INTEGER NOT NULL DEFAULT 0"], // 撤退したが、ツールなので公開のまま残した（1。外部の API・記録を使うものは閉じる）。loop.ts の keepsPublicAfterEnd
  ["projects", "spread_extended", "TEXT"], // 「広がる」の判定を、訪問が少ないので延ばしたときの、判定の起点（UTC の日時）。起点が変われば（判断・再開）また1回延ばせる（提案箱 #106）
  ["projects", "needs", "TEXT"], // じっくり案件で、作るのに要るもの（保存の場所・外部のAPI・AIなど。needs.ts の Need の JSON）。なければ空
  ["projects", "needs_done", "INTEGER NOT NULL DEFAULT 0"], // 要るものを人が用意した（「済み」）か。0 のあいだは、作り始める前に止めておく
  ["projects", "needs_done_at", "TEXT"], // 人の作業待ちを「済み」にして作り始めた日時（じっくり案件の週の上限は、この日から数える）
  ["projects", "ai_approved_ever", "INTEGER NOT NULL DEFAULT 0"], // その場で AI を呼ぶツールとして、人がAIへの指示を承認したことがあるか（指示の表を書き換えても消さない。toolAi.ts）
  ["projects", "shared_approved_ever", "INTEGER NOT NULL DEFAULT 0"], // みんなで共有する保存を使うツールとして、人が決まりを承認したことがあるか（toolAi.ts）
  ["projects", "hold_until", "TEXT"], // 集客に戻す日（日本時間 YYYY-MM-DD）
  ["check_evals", "beat_at", "TEXT"], // 評価が最後に例を1件終えた日時（動いているかの印）
  ["projects", "resumed_at", "TEXT"], // 保留から戻した日時（戻ってすぐ「日数がたった」と判断しないように）
  ["projects", "rethink_count", "INTEGER NOT NULL DEFAULT 0"], // 集客の見直しをした回数
  ["projects", "growth_focus", "TEXT"], // いまの集客の切り口・場所・対象（見直しで変わる）
  ["projects", "growth_phase", "INTEGER NOT NULL DEFAULT 0"], // 1 = 「続ける」になって、育てる段階に入った
  ["projects", "growth_count", "INTEGER NOT NULL DEFAULT 0"], // 育てる段階で試した実験の数 // この案件だけSNSへの自動投稿を止める
  ["projects", "auto_published", "INTEGER NOT NULL DEFAULT 0"], // 人の承認なしで公開した（全自動）
  ["projects", "human_review", "TEXT"], // 全自動で公開したものを、人があとから見た評価: ok = 問題なし / bad = 出すべきでなかった
  ["projects", "human_review_note", "TEXT"],
  ["projects", "human_review_at", "TEXT"],
  ["projects", "explore", "INTEGER NOT NULL DEFAULT 0"], // 1 = アイデア出しの実験枠（過去の数字・効いた手・人気のジャンルを渡さずに出させた案。explore.ts）
  ["idea_candidates", "explore", "INTEGER NOT NULL DEFAULT 0"], // 1 = 実験枠で出させた案
  ["projects", "mode_confidence", "REAL"], // モードを決めたときに使った自信（毎日の実行では他社の採点の平均、手動では自己申告）
  ["plan_trials", "branches", "TEXT"], // 試しを始めるときに決めた、結果ごとの次の手（JSON: [{"if":"条件","then":"次の手"}]。trials.ts）
  ["plan_trials", "legacy_clock", "INTEGER NOT NULL DEFAULT 0"], // 1: 前からある試し（入れた時刻から数えていたもの）。started_at を足すときにだけ付ける（trials.ts。PR #275 の ai-review の指摘）
  ["plan_trials", "started_at", "TEXT"], // 変えたこと（宣伝の投稿・直し）が届いた時刻（UTC）。空は開始待ち。前からある試しは、入れた時刻から数えていたので created_at を入れる（trials.ts）
  ["plan_trials", "matched_branch", "INTEGER"], // 判定で当たった条件（1始まり。0 はどれにも当たらなかった。空は決めていない古い試し）
  ["plan_trials", "final_post_visits", "INTEGER"], // 判定に回したとき（閉じたとき）の、試しの間の投稿の専用リンクからの訪問・利用（全体の数字と分けて残す。提案箱 #161）
  ["plan_trials", "final_post_conversions", "INTEGER"],
  // 判定に回したとき（閉じたとき）の、投稿の当日など数える日より前の、投稿の専用リンクからの訪問・利用（数える日の外。提案箱 #221。12/17）
  ["plan_trials", "final_same_visits", "INTEGER"],
  ["plan_trials", "final_same_conversions", "INTEGER"],
  ["plan_trials", "promo_trial", "INTEGER"], // 1: 宣伝の投稿を評価する試し・0: 直しだけ・空: 判定に回していない。投稿分が0の win を unclear にするのに使う（trials.ts。PR #320 の ai-review の指摘）
  ["research", "want_ideas", "TEXT"], // 欲しい仕組みの調べもののとき、調べる元にしたアイデアの候補の番号（JSON の配列。wants.ts）
  ["user_wants", "idea_used_at", "TEXT"], // 最後にアイデア出しに渡した時刻（UTC）。空はまだ渡していない。まだ渡していない声を先に渡す（userWants.ts の wantsForIdeas）
  ["projects", "fun_tags", "TEXT"], // 面白さの置き場・見た目の作り込み・型（funTraits.ts の物差し。JSON。「広がる」の案件だけ。説明と最初の画面から AI が付ける。viralTrends.ts）
  ["design_jobs", "kind", "TEXT NOT NULL DEFAULT 'design'"], // design（設計書を書く）/ review（作ったツールを、設計書を書いた側が見直す。designRoutine.ts）
  ["design_jobs", "version", "INTEGER"], // review: 見直す版
  ["design_jobs", "auto", "INTEGER NOT NULL DEFAULT 0"],
  ["design_jobs", "look", "TEXT"],
  ["design_jobs", "snapshot", "TEXT"], // review: 見直しを頼んだときの設計書と売りの瞬間（JSON。見直す間に設計書が書き直されても、作った版の設計書で照らす） // review: 見直しを頼んだときに残っていた見た目の指摘（JSON の配列。公開の判断にそのまま渡す） // review: 見直しのあと、全自動の公開に進めてよい版か（prepareLp の auto）
  ["design_jobs", "mock", "INTEGER NOT NULL DEFAULT 0"], // 1 = 作り込む前のモックの対象（頼む前に決める。対象ならモックを書かせ、受け取ったらモックの判断待ちにする。mockStage.ts）
  ["select_jobs", "finish_at", "INTEGER NOT NULL DEFAULT 0"],
  ["select_jobs", "finish_key", "TEXT"], // 案件にしている処理の札（拾うたびに作る） // 案件にし始めた時刻（ミリ秒。finishing の間）
  ["projects", "select_notes", "TEXT"], // 案を選ぶルーティンが見つけたこと・直したこと・作る前に確かめること（設計書の材料に渡す。selectRoutine.ts）
  ["projects", "oshi", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "oshi_decided_at", "TEXT"], // 推しを、運営者が作ると決めた時刻（UTC）。日・週の件数は、この時刻に作ったものとして数える // 案を選ぶルーティンの推しで、運営者が作ると決める前の案件（作れる件数・判断待ちの上限に数えない。selectRoutine.ts）
  ["projects", "moment", "TEXT"], // 設計書で決めた売りの瞬間（JSON。「広がる」のツールだけ。公開前の確かめに使う。lookCheck.ts の Moment）
  ["projects", "fun_place", "TEXT"],
  ["projects", "game_ref_ids", "TEXT"], // 設計書と公開前の見た目の確かめに見せる、ゲームの見本の棚の見本（JSON の番号の配列。最初に選んだものを使い続ける。gameRefs.ts の gameRefsFor。12/23 に運営者が決めた） // アイデアのときに割り当てた面白さの置き場（funTraits.ts の FUN_PLACES のキー。「広がる」の案だけ。設計書に渡す）
  ["game_refs", "motion", "TEXT"], // 動きの連続8コマを並べた画像のファイル名（g-<番号>-m.jpg）。空の文字 = 作れなかった（動画がない・動きが少ない）。NULL = まだ作っていない（12/23。motionStrip.ts）
  ["projects", "viral_refs", "TEXT"], // アイデアを出したときに切り口を借りた、Xで伸びた投稿の番号（JSON の配列）。作るとき・設計書にそのまとめを渡す（viralPosts.ts の viralRefText）
  ["viral_posts", "idea_used_at", "TEXT"], // 最後にアイデア出しに渡した時刻（UTC）。空はまだ渡していない。まだ渡していない投稿を先に渡す（viralPosts.ts の ideaViral）
  ["viral_posts", "page_shot", "INTEGER"], // 1 = 本文のリンク先の画面を撮って、まとめの AI に見せた / 0 = 撮れなかった・リンクがない / 空 = 撮る前に読んだ投稿（裏で撮り直す）。アイデア出しには 1 だけ渡す
  ["viral_posts", "shot_by", "TEXT"], // 画面を撮った所（'microlink' = 外の画面撮影サービス）。この列を足すとき、前に本番の中で撮れなかった印（page_shot = 0）を空に戻し、外のサービスで撮り直す（12/4 に運営者が決めた）
  // 運営者が画面で表示回数を入れたか（1 なら、自動の読み取りで上書きしない。12/14 から自動で読んだ数は読むたびに上書きする）
  // 列を足すとき、すでに表示回数が入っている投稿は、すべて手で入れたものとして 1 にする（前の作りでは、手で入れた数も自動で読んだ数も同じ所に入り、
  // 手で入れたあとに自動で反応を読んだ投稿は見分けられない。読み直しで手で入れた数を消さないよう、出所の分からない数は守る。PR #431 の ai-review の指摘）
  ["sns_posts", "impressions_by_hand", "INTEGER NOT NULL DEFAULT 0"],
  // 投稿の専用リンクから来た人の、日ごとの訪問・利用（JSON の {"YYYY-MM-DD": [訪問, 利用]}。日本時間の日。試しを数える日の中だけで数えるため。提案箱 #221。取り込むたびに作り直す）
  ["sns_posts", "day_counts", "TEXT"],
  ["sns_posts", "media", "TEXT"], // 投稿に付けたもの（video = 遊ぶ様子の動画 / image = 静止画 / none = 文字だけ / 空 = 記録なし）。効いた手の集計の添付の型の軸（提案箱 #175）。列を足すとき、前の投稿を記録から埋められる範囲で埋める（backfillPostMedia）
  // 紹介ページだけの指摘を自動で直している途中の印（JSON の {"version": 直す前の版, "instruction": 直す指示}。loop.ts の autoPageFix）。
  // 直しの途中でサーバーが止まったとき、「やり直す」（resumeStuck）が、ツールは今のまま紹介ページだけを、同じ指示で1回限りの直しとしてやり直すため（PR #508 のレビューの指摘）
  ["projects", "page_fix", "TEXT"],
  // 決まりの変更で、当たりの印（spread_hit・growth_phase）を外した日時（UTC）。列を足すとき、#90・#100 の印を外す（clearOldHits。projects のほかの列を足したあとに動かすため、いちばん最後に置く）
  ["projects", "hit_cleared_at", "TEXT"],
  // 当たりの作品の芯（シリーズ・学んだ新作で残すもの。案を出す AI と採点する AI に同じ文を渡す。hitSeries.ts の hitCore。12/18 に運営者が決めた）
  ["projects", "hit_core", "TEXT"],
  ["projects", "series_ended", "TEXT"], // 運営者がこの当たりのシリーズ（題材替え）を打ち切った理由。あれば、シリーズの代わりに遊び方を変えた新作を頼む（hitSeries.ts の endSeries。12/20）
  ["projects", "series_ended_at", "TEXT"],
  ["projects", "hit_core_by", "TEXT"], // 芯を書いたのは誰か（ai / human）
  // 芯を書いた日時（UTC）。列を足すとき、#101 の芯を運営者の言葉で入れる（seedHitCore。projects のほかの列を足したあとに動かすため、いちばん最後に置く）
  ["projects", "hit_core_at", "TEXT"],
  // 遊びの作り（playReads.ts。12/25 に運営者が決めた。docs/design-play-shelf-and-brushup.md）: ルーティン「案を選ぶ」が、見本のゲームのページを読んで残す
  // play_status: NULL = まだ / waiting = 頼んだ / ok = 読めた / skip = ブラウザで遊べない（Steam・アプリ・動画だけ など） / failed = 頼み直しても入らなかった
  ["game_refs", "play", "TEXT"], // JSON: 遊びの作り（PlayRead）
  ["game_refs", "play_status", "TEXT"],
  ["game_refs", "play_url", "TEXT"], // 読んだゲームのページの URL
  ["game_refs", "play_note", "TEXT"], // 遊べない理由・失敗の理由
  ["game_refs", "play_at", "TEXT"], // 読み終えた日時
  ["game_refs", "play_key", "TEXT"], // 頼んだときの合い札（sha256）
  ["game_refs", "play_routine_at", "TEXT"],
  ["game_refs", "play_routine_url", "TEXT"],
  ["game_refs", "play_tries", "INTEGER NOT NULL DEFAULT 0"],
  ["game_refs", "video_frames", "INTEGER"], // X の投稿の見本: 1 = 動画のコマを入れた / 0 = 動画がない・取れなかった（表紙・写真のまま） / 空 = 動画のコマを取る前に入った（gameRefs.ts が見回りで入れ直す）
  // 集客中の「広がる」の作品の出し直し（relaunch.ts。12/27 に運営者が決めた）: 当たらなかったがよく遊ばれた作品に大きめの更新を足し、新作と別の枠で出し直す。1作品1回まで
  ["projects", "relaunch_at", "TEXT"], // 出し直しの更新を頼んだ日時（UTC）。あれば、もう出し直しを使った
  ["projects", "relaunch_post_at", "TEXT"], // 差し替わったあと、出し直しの投稿をする予定の日時（UTC。出せる時刻ならすぐ。夜中・新作の19時の前後は次に出せる時刻）
  ["projects", "relaunched_at", "TEXT"], // 出し直しが終わった日時（UTC。投稿して判定を数え直した・見送った・作れなかった）
  ["projects", "core_own_at", "TEXT"], // 運営者がシリーズの作品の「芯を分けた」日時（UTC）。あれば元の当たりの芯を引き継がず、元の作品が落ち始めるのも待たない（hitSeries.ts の coreRoot・holdParentOf。12/27）
  ["tool_checks", "ai_checked", "TEXT"], // JSON（AIのチェックが確かめて問題がなかったこと。修正指示ごとにたどった結果 など。提案箱 #297。前からある行は空）
  ["projects", "video_routine_at", "TEXT"], // 公開を承認したあと、遊ぶ様子の動画だけをルーティンに頼んだ日時（頼んだ版は video_routine_version。12/30 に運営者が決めた。toolRoutine.ts の startVideoRoutine）
  ["projects", "video_routine_version", "INTEGER"],
  ["projects", "video_note", "TEXT"], // 運営者が書いた、遊ぶ様子の動画の指示（見せ場・終わり方）。動画を録るルーティン・サーバーの台本の AI に渡す（12/29 に運営者が決めた。playVideo.ts）
  ["play_videos", "confirmed_at", "TEXT"], // 運営者が「この動画で公開する」と確かめた時刻（「広がる」の初めての公開は、確かめた動画がないと公開しない。12/29 に運営者が決めた。playVideo.ts）
];

// 「広がる」の当たりの線を「遊んだ人300人（回ってきた人は数えない）」にしたとき（PR #475）、前の線で当たりになっていたが、新しい線に大きく届かない2件の印を外す
// （12/17 に運営者が決めた。#90 は遊んだ人27人で利用率で、#100 は21人のうち18人が公開サイトの中で回ってきた人で当たりになっていた。
// 当たりのままだと、ねらい・ジャンルの成績と教訓で「うまくいった例」に数えられる）。判定前（空）に戻すので、次の判定の日に新しい線で判定し直す
// 本番の案件だけに効くように、番号と題名（本番の題名と完全一致）の両方で選ぶ
const OLD_HITS: [number, string][] = [[90, "本番一発テーブルクロス引き ― 弁償額0円で引き抜けるか"], [100, "暴走ろくろ陶芸 ― 触りすぎたら、ただの皿"]];
function clearOldHits(conn: Database.Database) {
  const pick = conn.prepare("SELECT id FROM projects WHERE id = ? AND title = ? AND (spread_hit = 1 OR growth_phase = 1)");
  const clear = conn.prepare("UPDATE projects SET spread_hit = NULL, growth_phase = 0, hit_cleared_at = datetime('now') WHERE id = ?");
  const log = conn.prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'system', 'hit-cleared', ?)");
  for (const [id, title] of OLD_HITS) {
    if (!pick.get(id, title)) continue;
    clear.run(id);
    log.run(id, "「広がる」の当たりの線を「遊んだ人300人（公開サイトの中で回ってきた人は数えない）」にしたので、前の線で付いた当たりの印を外しました（運営者が決めた）。次の判定の日に、新しい線で判定し直します");
  }
}

// #101（三塁手30人連続アウト）の芯を、運営者の言葉で入れる（12/18 に運営者が決めた。#102 のシリーズの採点で、AI ごとに芯の見方が違い、
// 「走者より先に刺す競争」を芯とみなして卓球の案を減点していた）。#102 とそのシリーズは、元の当たり #101 の芯を使う（hitCore）
// 本番の案件だけに効くように、番号と題名（本番の題名と完全一致）の両方で選ぶ
export const SEED_HIT_CORE = "実際の数字から、ふつうは感じられないプロの体験と目線を味わう";
function seedHitCore(conn: Database.Database) {
  const r = conn.prepare("UPDATE projects SET hit_core = ?, hit_core_by = 'human', hit_core_at = datetime('now') WHERE id = 101 AND title = '三塁手30人連続アウト' AND hit_core IS NULL").run(SEED_HIT_CORE);
  if (r.changes) conn.prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (101, 'human', 'hit-core', ?)").run(`当たった芯を「${SEED_HIT_CORE}」にしました（運営者の言葉。シリーズ・学んだ新作の案出しと採点に渡します）`);
}

export function addColumns(conn: Database.Database) {
  // 提案箱は、計画のない提案（定例会議）も入るので plan_id を空にできるようにした。空の表のときだけ作り直す
  const pr = conn.prepare("PRAGMA table_info(plan_requests)").all() as { name: string; notnull: number }[];
  if (pr.find((c) => c.name === "plan_id")?.notnull && !(conn.prepare("SELECT COUNT(*) AS n FROM plan_requests").get() as { n: number }).n) {
    conn.exec(`DROP TABLE plan_requests;
CREATE TABLE plan_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, plan_id INTEGER REFERENCES daily_plans(id), created_at TEXT NOT NULL DEFAULT (datetime('now')),
  title TEXT NOT NULL, how TEXT, why TEXT, status TEXT NOT NULL DEFAULT 'open', note TEXT, decided_at TEXT);`);
  }
  for (const [table, column, def] of EXTRA_COLUMNS) {
    const cols = conn.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === column)) {
      // 列を足すのと、今ある行への書き込みを1つのトランザクションにする（あいだで止まると、次の起動では列があるので書き込まれないため。PR #275 の ai-review の指摘）
      conn.transaction(() => {
        conn.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
        // 前に頼んだことのある開発待ちは、1回頼んだとして数える（頼み直しを1回だけにするため）
        if (table === "approvals" && column === "routine_tries") conn.exec("UPDATE approvals SET routine_tries = 1 WHERE routine_at IS NOT NULL");
        // 前からある試しは、入れた時刻から数えていた（開始待ちにしない）
        if (table === "plan_trials" && column === "started_at") conn.exec("UPDATE plan_trials SET started_at = created_at, legacy_clock = 1");
        // 本番の中のブラウザで撮れなかった・撮らなかった投稿（自動の検索の投稿など）を、外の画面撮影サービスで撮り直す
        if (table === "viral_posts" && column === "shot_by") conn.exec("UPDATE viral_posts SET page_shot = NULL WHERE page_shot = 0");
        if (table === "sns_posts" && column === "media") backfillPostMedia(conn);
        if (table === "sns_posts" && column === "impressions_by_hand") conn.exec("UPDATE sns_posts SET impressions_by_hand = 1 WHERE impressions IS NOT NULL");
        if (table === "projects" && column === "hit_cleared_at") clearOldHits(conn);
        if (table === "projects" && column === "hit_core_at") seedHitCore(conn);
      })();
    }
  }
}

// 添付の型（sns_posts.media）を残す前の投稿を、記録から埋められる範囲で埋める（提案箱 #175）。分からない投稿は空のまま（記録なし）にする
// - 公開したときの X の宣伝で、録画の動画・画面を付けたと経過に残した投稿（12/4 の一時期）は、その経過どおり（いちばん先に使う）
// - 経過から分からず、遊ぶ様子の動画から作った投稿（切り口が「遊ぶ様子の動画」・本文が確かめを通った動画の投稿文の案と同じ）は動画
// - そのほかのAIの自動投稿は文字だけ（自動の投稿は、上の時期のほかは画像・動画を付けていない）。ただし、付けていた時期（12/4）に出して、経過から分からない投稿は空のまま
export function backfillPostMedia(conn: Database.Database) {
  // 投稿の URL と一致する経過（実際に付けたものの記録）を先に使う。本文などからの推定は、残った行だけに使う（PR #344 のレビューの指摘）
  // 経過は「<場所>に自動で投稿（…を付けた）: <本文>… <URL>」の形。印は、いちばん初めの「に自動で投稿」の直後（見出し）にあるときだけ使う
  // （引用した本文の中に同じ文言があっても、実際に付けたものと取り違えない。PR #344 のレビューの指摘）
  for (const [media, mark] of [["video", "（遊ぶ様子の動画を付けた）"], ["image", "（遊んだ結果の画面を付けた）"]]) {
    conn.prepare(`UPDATE sns_posts SET media = ? WHERE media IS NULL AND status = 'posted' AND post_url IS NOT NULL
      AND EXISTS (SELECT 1 FROM events e WHERE e.kind = 'sns-post' AND instr(e.message, 'に自動で投稿') > 0
        AND instr(e.message, 'に自動で投稿' || ? || ': ') = instr(e.message, 'に自動で投稿')
        AND substr(e.message, -length(sns_posts.post_url)) = sns_posts.post_url)`).run(media, mark);
  }
  conn.exec(`UPDATE sns_posts SET media = 'video' WHERE media IS NULL AND status = 'posted' AND (angle = '遊ぶ様子の動画'
    OR EXISTS (SELECT 1 FROM play_videos v WHERE v.project_id = sns_posts.project_id AND v.ok = 1 AND trim(v.caption) <> '' AND trim(v.caption) = trim(sns_posts.text)))`);
  conn.exec(`UPDATE sns_posts SET media = 'none' WHERE media IS NULL AND status = 'posted' AND author = 'ai' AND post_url IS NOT NULL
    AND NOT (posted_at >= '2026-12-04 00:00:00' AND posted_at < '2026-12-05 00:00:00')`);
}

// 前の形の予約公開の経過（auto-publish の本文の最後に、AI が決めた時刻の理由が入っていた）を、今の形に直す
// 理由は 'publish-time' の経過に分ける（来訪者には伏せ、運営者には残す。viewer.ts の maskEventMessage。提案箱 #146 の PR #295 のレビューの指摘）
// 今の形の行は当てはまらないので、何度動いても同じ結果になる
const OLD_AUTO_PUBLISH = /^(全自動のため、人の承認なしで公開を予約しました（AIのチェック: 問題なし）。(.+?)に公開します)（([\s\S]*)）$/;
export function splitAutoPublishReasons(conn: Database.Database) {
  const rows = conn.prepare("SELECT id, at, project_id, message FROM events WHERE kind = 'auto-publish' AND message LIKE '全自動のため、人の承認なしで公開を予約しました%）'").all() as { id: number; at: string; project_id: number | null; message: string }[];
  const old = rows.flatMap((r) => {
    const m = OLD_AUTO_PUBLISH.exec(r.message);
    return m ? [{ ...r, head: m[1], label: m[2], reason: m[3] }] : [];
  });
  if (!old.length) return;
  const update = conn.prepare("UPDATE events SET message = ? WHERE id = ?");
  const insert = conn.prepare("INSERT INTO events (at, project_id, actor, kind, message) VALUES (?, ?, 'system', 'publish-time', ?)");
  conn.transaction(() => {
    for (const r of old) {
      update.run(r.head, r.id);
      insert.run(r.at, r.project_id, `公開の時刻: AI が${r.label}に公開すると決めました（${r.reason}）`);
    }
  })();
}

export type RunRow = {
  id: number;
  created_at: string;
  finished_at: string | null;
  task: string;
  models: string;
  reps: number;
  variant: string;
  lang: string;
  mock: number;
  status: "queued" | "running" | "done" | "stopped" | "error";
  total_calls: number;
  done_calls: number;
  estimate_usd: number;
  actual_usd: number;
  note: string | null;
  error: string | null;
};

export type ResultRow = {
  id: number;
  run_id: number;
  model_id: string;
  item_id: string;
  item_author: string;
  rep: number;
  output: string | null;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
  cost_usd: number;
  error: string | null;
  format_ok: number;
  correct: number;
  score: number;
  canonical: string | null;
};

export type Settings = {
  monthlyBudgetJpy: number;
  usdJpy: number;
  toolAiMonthJpy: number; // 公開サイトのツールがその場で AI を呼んで使った額（円。toolAiMonth の月の分。Supabase から取り込む。toolAiSync.ts。月の予算に数える）
  toolAiMonth: string; // toolAiMonthJpy がどの月（日本時間の YYYY-MM）の分か。今月でなければ数えない
  toolAiMonthAt: string; // toolAiMonthJpy を最後に読めた日時（ISO）。古ければ、公開サイトのその場で AI を予算内として許さない
  killSwitch: boolean;
  loopModel: string; // 製品ループで使うAI
  adBudgetPerProjectJpy: number; // 1案件あたりの広告費上限
  judgeMinVisits: number; // この訪問数を超えたらAIに判断させる
  targetSignupRate: number; // 登録率の目標（これを下回ると撤退候補）
  approvalMode: ApprovalMode; // 新しい案件をどちらのモードで進めるか
  dailyEnabled: boolean; // 毎日の自動アイデア出し
  dailyHour: number; // 何時以降に実行するか
  dailyIdeaCount: number; // 1社あたりに出させるアイデア数（3社で出す）
  dailyKeep: number; // そのうち残す数
  maxPending: number; // 承認待ちがこの件数以上なら、自動アイデア出しを休む
  maxLive: number; // 集客中がこの件数以上なら、自動アイデア出しを休む（ねらいが「広がる」の案件は別に数える）
  spreadPerDay: number; // ねらいが「広がる」の案件を、毎日の自動アイデア出しで1日に作る数の上限（0 なら作らない）
  spreadStock: number; // 「広がる」の在庫の目安（まだ公開していない作品の数。これより少なければ、足りない分を作る。0 なら自動では作らない。12/23 に運営者が決めた）
  hitUpdate: boolean; // 当たった作品に、大きめの更新（遊び方の追加）を AI が考えてルーティンに作らせる（差し替えは運営者が遊んで決める。hitUpdate.ts。12/19 に運営者が決めた）
  spreadOnPause: boolean; // 朝会が「新しい案件づくりを休む」と決めた日も、「広がる」の案件は枠が空いていれば作る（当たりの兆しがある日は作らない。12/2 に運営者が決めた）
  spreadJudgeDays: number; // 「広がる」の案件を、公開（または前回の判断・再開）から何日で判定するか
  spreadHitPlays: number; // 「広がる」の当たりの基準: 遊んだ人の数（これ以上か、シェアが基準以上なら当たり）
  spreadHitShares: number; // 「広がる」の当たりの基準: シェアの数
  spreadMinVisits: number; // 「広がる」の判定の日に、判定の起点からの訪問がこれに届かず当たってもいなければ、1回だけ spreadJudgeDays 延ばす（提案箱 #106）
  maxAutoImprove: number; // 自動モードで、人の承認なしにLPを改善してよい回数
  staleDays: number; // この日数放置された承認待ちは見送りにする
  deepPerWeek: number; // じっくり案件を新しく作ってよい件数（直近7日）。ツールを全部じっくり案件として作るとき（loop.ts の allToolsDeep）は使わない
  needsWaitMax: number; // 人の作業待ち（保存の場所・API・AIなど、人が許す仕組みや、人が用意するものが要るじっくり案件）がこの件数以上なら、そういう案件を新しく作らない
  deepDevWaitMax: number; // 開発待ち（Claude Code で作る・直すのを待っている）のツールがこの件数以上なら、新しいツールの案件を作らない（ツールを全部じっくり案件として作らないときは、じっくり案件だけを数え、じっくり案件だけを止める）
  // 開発待ちのじっくり案件を、クラウドの Claude Code（ルーティン）に自動で頼むか・同時に頼む数・1日（24時間）に頼む数（toolRoutine.ts）
  // ルーティンはサブスクの使用量で動くので、頼む数は運営者が設定で決める（運営者が決めた）
  toolRoutineAuto: boolean;
  // 作り込む前にモックを挟むか（新作の「広がる」のゲームの設計書に、モックを書かせ、運営者が遊んで決めるまで作り込まない。12/28 に運営者が決めた。mockStage.ts）
  mockStage: boolean;
  toolRoutineConcurrent: number;
  toolRoutinePerDay: number;
  toolRoutineFixHeld: boolean;
  // 設計書・ツールのルーティンが「要る画像」を書いたとき、ダッシュボードが画像AIで作るか・1つの案件で作る枚数の上限・1日（24時間）の上限（12/24 に運営者が決めた。docs/design-tool-assets-2.md の段2）
  assetImagesAuto: boolean;
  assetImagesPerProject: number;
  assetImagesPerDay: number;
  // 作る側が頼んだ物の3Dモデルを、Tripo で作る数の上限（1つの案件・1日（24時間））。オン・オフは assetImagesAuto と一緒（12/26 に運営者が決めた。docs/design-tool-assets-model3d.md）
  model3dPerProject: number;
  model3dPerDay: number;
  // 見た目の練習を、ツールを作るルーティンに1日（24時間）に頼む数（practice.ts。初めは1。開発待ちを先に頼む）
  practicePerDay: number;
  // 遊びの作りの棚: ルーティン「案を選ぶ」に、見本のゲームを読んでもらう数（1日・24時間。playReads.ts。初めは2）
  playReadsPerDay: number;
  toolRoutineNormal: boolean; // 通常案件のツールもじっくり案件として作り、朝の計画・判断からのツールの自動の改善をルーティンに頼むか。オフでも、ツールのコードは AI に書かせず開発待ちにする（12/15 に運営者が決めた。loop.ts の prepareLp・improveFromJudge） // 公開の前のチェックで止まったツールを、ルーティンに直してもらうか（toolRoutine.ts の heldToRoutine）
  // アイデア出しのねらいの配分（重み。0〜10）。広がる・役に立つ・また来てもらう・需要を確かめる
  aimSpread: number;
  aimUseful: number;
  aimReturn: number;
  aimDemand: number;
  ideaGenres: string; // アイデアのジャンル（カンマ区切り）。空ならおまかせ
  lastDailyRun: string; // 最後に毎日の実行をした日（YYYY-MM-DD）
  shadowJudge: boolean; // 判断のたびに他社の上位AIにも同じ判断をさせて記録する
  debateEnabled: boolean; // AIの判断が割れたら、AI同士に1回反論させて要約する
  improveExtraBudgetJpy: number; // 広告費の上限を超えたあと、改善して再挑戦するために使ってよい追加の広告費（0 = 上限を超えたら改善しない）
  lpBaseUrl: string; // 公開用LPサイトのURL（例: https://example.com）
  autoConfidence: number; // 「AIの自信で決める」とき、これ以上の自信なら自動モードにする（0〜1）
  targetUseRate: number; // 動くツールの利用率の目標（訪問のうち実際に使った割合）
  trendNotes: string; // アイデア出しに渡す「いま話題のネタ」（運営者が自由に書く）
  weeklyReport: boolean; // 毎週月曜に、1週間のレポートをAIに作らせる
  lastWeeklyReport: string; // 最後に週のレポートを作った日（YYYY-MM-DD）
  showcaseEnabled: boolean; // 実験の様子を見せる公開ページ（/showcase）を出す
  showcaseShowLinks: boolean; // 公開ページに、LP・ツールへのリンクを載せる
  showcaseVoices: boolean; // 公開ページに、社員の声を載せる
  operatorName: string; // 登録者に連絡するときの差出人（屋号）
  contactEmail: string; // 登録者に連絡するときの問い合わせ先
  snsAccount: string; // LP・ツールを紹介する X のアカウント（@なし）
  illustrations: boolean; // LPの見出しの横に、AIが描いたイラストを置く（ツールの案件では自動で描かない。12/4 に運営者が決めた）
  freePage: boolean; // 事前登録LPのページ全体と、新しく作るツールのまわりのページを、部品ではなくAIに自由にデザインさせる
  // ねらいが「広がる」の案件を初めて公開したときに、遊ぶ様子の動画を自動で作るか（運営者が、必要なときだけ作れればよいと決めた。最初はオフ。案件の画面のボタンからはいつでも作れる）
  playVideoOnPublish: boolean;
  // 「広がる」の新作は、運営者が動画を確かめてから公開する（12/29 に運営者が決めた。最初はオン。動画の仕組みが動かないときに止められるように。playVideo.ts）
  videoBeforePublish: boolean;
  fullAuto: boolean; // 自動モードの案件は、公開・撤退も人の承認なしで行う（人はあとから見て印を付ける）
  autoPublishPerWeek: number; // 人の承認なしで新しく公開してよい件数（直近7日）
  autoPublishTiming: boolean; // 全自動で初めて公開するとき、公開する時刻（18〜22時・48時間以内）を AI に決めさせる。オフならすぐ公開（12/2 に運営者が決めた）。「広がる」の初めての公開は、これによらず毎日19時（12/23）
  autoPost: boolean; // 集客中の案件を、AIが X に自動で投稿する（X のAPIキーが必要）
  autoPostPerDay: number; // 自動投稿の上限（直近24時間）
  judgeAfterDays: number; // 訪問が少なくても、公開（または前の判断）からこの日数がたったらAIに判断させる
  // ねらいごとの判断の基準（0 は一括の値 judgeMinVisits・judgeAfterDays を使う。judgeBasis.ts）
  judgeVisitsSpread: number;
  judgeDaysSpread: number;
  judgeVisitsUseful: number;
  judgeDaysUseful: number;
  judgeVisitsReturn: number;
  judgeDaysReturn: number;
  judgeVisitsDemand: number;
  judgeDaysDemand: number;
  judgeTrafficPerDay: number; // 判断に入る訪問を流入に合わせて上げるのに使う、昨日までの7日間の1件あたりの1日の訪問（スケジューラが書く。人は変えない。judgeBasis.ts）
  lastDigest: string; // 最後に1日のまとめを送った日（日本時間の YYYY-MM-DD）
  notifyLive: boolean; // AIが何かを始めた・終えたときに、その場で通知する（1日のまとめとは別）
  notifyOff: string; // その場の通知で送らない種類（カンマ区切り。liveNotify.ts の NOTIFY_KINDS）
  viralSearch: boolean; // 決まった日（前回の検索から viralEveryDays 日ごと）の朝6時に、Xで話題の投稿と「欲しい」の声を検索して取り込む（X のAPIの読み取りに費用がかかる。viralPosts.ts の maybeScheduledSearch）
  viralEveryDays: number; // 定期の検索の間隔（日。1〜7。12/4 に運営者が3日に1回と決めた）
  viralPerQuery: number; // 話題の投稿の検索1つあたりに読む投稿の数（10〜100）
  viralLagDays: number; // 話題の投稿を、生まれてから何日たったものから読むか（0〜5。伸びる前に読むと拾えないので遅らせる。xPost.ts の lagWindow）
  lastViralSearch: string; // 最後に検索した日時（ISO）。次の検索は、このあとの投稿だけを読む
  viralGameOnly: boolean; // 定期の検索で、ゲームの公開の投稿だけを読む（「欲しい」の声も読まない）。外の読み取りサービスがなくなり、X の公式は1件ごとに費用がかかるため（12/23 に運営者が決めた）
  promoLaunchOnly: boolean; // 宣伝の投稿は、作品を公開したときの1回だけにする（計画の宣伝・決まった間隔の宣伝・眠っている作品の枠・大きめの更新のお知らせを出さない。タイムラインを作品の一覧のように見せるため。12/24 に運営者が決めた。promoNews.ts）
  itchRead: boolean; // itch.io の人気・高評価のブラウザゲームを、週1回ゲームの見本の棚に入れる（gameRefs.ts の maybeReadItch。12/23 に運営者が決めた）
  lastItchRead: string; // 最後に itch.io を読んだ日時（ISO）
  viralCursor: string; // 話題の投稿で、前回読み終えた所（読んだ範囲の終わり。ISO）。次はここから読む（遅らせて読むので、検索の日時とは別に覚える）
  lastFollowersTry: string; // 最後にフォロワー数を読もうとした日（日本時間。失敗しても、その日はもう読まない）
  wantsPerQuery: number; // 「欲しい」の声の検索1つあたりに読む投稿の数（0 なら探さない）
  dailyReport: boolean; // 毎晩、AIが1日の日報を書く
  dailyPlan: boolean; // 毎朝AIが全案件を振り返って、今日の計画（投稿の回数・時刻・切り口、ページの改善など）を決めて動く
  promoOff: string; // 宣伝の投稿（リンク付き）をしない場所（カンマ区切り。例: x）
  plainOff: string; // 普通の投稿（リンクなし）をしない場所（カンマ区切り）
  xPlayPromo: boolean; // X の宣伝を止めていても、遊ぶツール（ねらいが 広がる・また来てもらう）に限り、直近7日で3件まで宣伝してよい（毎日の計画から。提案箱 #92）
  xPlayPromoSince: string; // xPlayPromo をオンにした日時（ISO）。14日たったら、週の定例会議に場所ごとの利用数を出して、続けるか止めるかを決める
  autoAskReview: boolean; // 提案箱の「仕組みの改善」（見直しの守り・攻め、AIの社員や会議の提案、運営者の提案）を、運営者が押さなくても自動でルーティンに頼む（autoAsk.ts）
  budgetAutopilot: boolean; // 予算の自動運転: 月の予算のペースに合わせて、費用のかかる設定を自動で絞る（autopilot.ts。人が決めた値より増やさない）
  autopilotLevel: string; // 予算の自動運転のいまの段階（normal / careful / saving。変わったときに記録するため）
  postSafetyPerDay: number; // 毎日の計画で投稿するときの安全装置（場所ごと・直近24時間）。AIの目標ではなく、異常を止めるための値
};

export type ApprovalMode = "manual" | "auto" | "alternate" | "confidence";

const DEFAULTS: Settings = {
  autoAskReview: true,
  budgetAutopilot: true,
  autopilotLevel: "normal",
  monthlyBudgetJpy: 10000,
  usdJpy: 150,
  toolAiMonthJpy: 0,
  toolAiMonth: "",
  toolAiMonthAt: "",
  killSwitch: false,
  loopModel: "claude-opus-5-5",
  adBudgetPerProjectJpy: 10000,
  judgeMinVisits: 100,
  targetSignupRate: 0.03,
  approvalMode: "alternate",
  autoConfidence: 0.7,
  targetUseRate: 0.3,
  trendNotes: "",
  weeklyReport: true,
  lastWeeklyReport: "",
  showcaseEnabled: false,
  showcaseShowLinks: false,
  showcaseVoices: false,
  operatorName: "",
  contactEmail: "",
  snsAccount: "",
  illustrations: true,
  freePage: true,
  playVideoOnPublish: false,
  videoBeforePublish: true,
  fullAuto: false,
  autoPublishPerWeek: 3,
  autoPublishTiming: true,
  autoPost: false,
  autoPostPerDay: 2,
  judgeAfterDays: 7,
  judgeVisitsSpread: 0,
  judgeDaysSpread: 0,
  judgeVisitsUseful: 0,
  judgeDaysUseful: 0,
  judgeVisitsReturn: 0,
  judgeDaysReturn: 0,
  judgeVisitsDemand: 0,
  judgeDaysDemand: 0,
  judgeTrafficPerDay: 0,
  lastDigest: "",
  notifyLive: true,
  notifyOff: "",
  viralSearch: true,
  viralEveryDays: 3,
  viralPerQuery: 20,
  viralLagDays: 2,
  lastViralSearch: "",
  viralGameOnly: true,
  promoLaunchOnly: true,
  itchRead: true,
  lastItchRead: "",
  viralCursor: "",
  lastFollowersTry: "",
  wantsPerQuery: 10,
  dailyReport: true,
  dailyPlan: true,
  postSafetyPerDay: 10,
  promoOff: "",
  xPlayPromo: false,
  xPlayPromoSince: "",
  plainOff: "",
  dailyEnabled: false,
  dailyHour: 9,
  dailyIdeaCount: 2,
  dailyKeep: 2,
  maxPending: 3,
  maxLive: 2,
  spreadPerDay: 1,
  spreadStock: 3,
  hitUpdate: true,
  spreadOnPause: true,
  spreadJudgeDays: 3,
  spreadHitPlays: 20,
  spreadHitShares: 3,
  spreadMinVisits: 20,
  maxAutoImprove: 2,
  staleDays: 7,
  deepPerWeek: 3,
  deepDevWaitMax: 3, // 11/28 に2から3にした（ツールを全部じっくり案件として作り、通常案件の開発待ちも数えるようにしたため。運営者が決めた）
  toolRoutineAuto: true,
  mockStage: true,
  toolRoutineConcurrent: 1,
  toolRoutinePerDay: 6, // 11/28 に3から6にした（通常案件の新しいツールも全部ルーティンが作り、ルーティンが作ったツールの直しも頼むようにしたため。運営者が決めた）
  toolRoutineFixHeld: true,
  assetImagesAuto: true,
  assetImagesPerProject: 30, // 12/25 に20から30にした（切り絵の人形の部品の絵の分。運営者が決めた。docs/design-graphics-assets.md）
  assetImagesPerDay: 40,
  model3dPerProject: 6,
  model3dPerDay: 20,
  practicePerDay: 1,
  playReadsPerDay: 2,
  toolRoutineNormal: true,
  needsWaitMax: 5,
  aimSpread: 4,
  aimUseful: 3,
  aimReturn: 2,
  aimDemand: 1,
  ideaGenres: "",
  lastDailyRun: "",
  shadowJudge: true,
  debateEnabled: true,
  improveExtraBudgetJpy: 0,
  lpBaseUrl: "",
};

const STRING_KEYS = new Set(["toolAiMonth", "toolAiMonthAt", "autopilotLevel", "loopModel", "approvalMode", "lastDailyRun", "lpBaseUrl", "trendNotes", "lastWeeklyReport", "operatorName", "contactEmail", "snsAccount", "lastDigest", "lastViralSearch", "lastItchRead", "viralCursor", "lastFollowersTry", "ideaGenres", "promoOff", "plainOff", "notifyOff", "xPlayPromoSince"]);
const BOOL_KEYS = new Set(["videoBeforePublish", "assetImagesAuto", "promoLaunchOnly", "viralGameOnly", "itchRead", "hitUpdate", "spreadOnPause", "autoAskReview", "budgetAutopilot", "killSwitch", "dailyEnabled", "shadowJudge", "debateEnabled", "weeklyReport", "showcaseEnabled", "showcaseShowLinks", "illustrations", "freePage", "fullAuto", "autoPublishTiming", "autoPost", "viralSearch", "dailyPlan", "dailyReport", "showcaseVoices", "notifyLive", "toolRoutineAuto", "mockStage", "playVideoOnPublish", "toolRoutineFixHeld", "toolRoutineNormal", "xPlayPromo"]);

export function getSettings(): Settings {
  const rows = db().prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[];
  const s = { ...DEFAULTS } as Record<string, unknown>;
  for (const r of rows) {
    if (!(r.key in DEFAULTS)) continue;
    s[r.key] = BOOL_KEYS.has(r.key) ? r.value === "1" : STRING_KEYS.has(r.key) ? r.value : Number(r.value);
  }
  // 一覧から外したモデルが選ばれたままなら、代わりのモデルにする（models.ts の RETIRED。設定の画面の選び肢に合わせる）
  s.loopModel = currentModelId(String(s.loopModel));
  return s as Settings;
}

export function saveSettings(patch: Partial<Settings>) {
  const stmt = db().prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    stmt.run(k, typeof v === "boolean" ? (v ? "1" : "0") : String(v));
  }
}

// 今月のAI費用（比較テストの実API分 + 製品ループでのAI呼び出し）
export function monthSpendUsd(): number {
  return monthSpendBreakdownUsd().total;
}

// 「今月」「今日」は日本時間で区切る（記録の日時は世界時で入っている。世界時の月で数えると、毎月1日の0〜9時に先月の分が今月に入り、
// 予算の上限に近かった月の翌朝、計画などが止まる。11/22 の見直しのルーティンが見つけた）
export const jstThisMonth = (col: string) => `strftime('%Y-%m', ${col}, '+9 hours') = strftime('%Y-%m', 'now', '+9 hours')`;
// 日本時間の今の月（YYYY-MM）
export const jstMonth = (now = Date.now()) => new Date(now + 9 * 3600_000).toISOString().slice(0, 7);
export const JST_TODAY_START = "datetime('now', '+9 hours', 'start of day', '-9 hours')";

export function monthSpendBreakdownUsd() {
  const evalRow = db()
    .prepare(
      `SELECT COALESCE(SUM(actual_usd), 0) AS s FROM runs WHERE mock = 0 AND ${jstThisMonth("created_at")}`,
    )
    .get() as { s: number };
  const loopRow = db()
    .prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS s FROM ai_calls WHERE ${jstThisMonth("at")}`)
    .get() as { s: number };
  // 公開サイトのツールが、その場で AI を呼んで使った額も、月の予算に数える（円で取り込んでいるので、ドルに直す。toolAiSync.ts）
  const st = getSettings();
  // 取り込んだ額が今月の分でなければ数えない（月が替わってから取り込み直すまで、前の月の分を足さない。PR #241 の ai-review の指摘）
  const site = st.usdJpy > 0 && st.toolAiMonth === jstMonth() ? st.toolAiMonthJpy / st.usdJpy : 0;
  return { eval: evalRow.s, loop: loopRow.s, site, total: evalRow.s + loopRow.s + site };
}

// 今日（日本時間）の AI 費用（ドル）。製品ループの呼び出しと基礎テスト（月の予算と同じ数え方）。
// 公開サイトのツールがその場で呼んだ AI は、月の合計でしか取り込んでいないので入らない（toolAiSync.ts）
export function todaySpendUsd(): number {
  const evalRow = db().prepare(`SELECT COALESCE(SUM(actual_usd), 0) AS s FROM runs WHERE mock = 0 AND created_at >= ${JST_TODAY_START}`).get() as { s: number };
  const loopRow = db().prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS s FROM ai_calls WHERE at >= ${JST_TODAY_START}`).get() as { s: number };
  return evalRow.s + loopRow.s;
}

// 今月の広告費（円）
export function monthAdSpendJpy(): number {
  const row = db()
    .prepare("SELECT COALESCE(SUM(ad_spend_jpy), 0) AS s FROM metrics WHERE strftime('%Y-%m', day) = strftime('%Y-%m', 'now', '+9 hours')") // day は日本時間の日付
    .get() as { s: number };
  return row.s;
}

export type ProjectRow = {
  id: number;
  created_at: string;
  updated_at: string;
  title: string;
  target: string;
  problem: string;
  solution: string;
  hypothesis: string;
  ai_reason: string;
  ai_confidence: number | null;
  stage: Stage;
  lp: string | null;
  model_id: string;
  theme: string | null;
  demo: number;
  mode: "manual" | "auto";
  origin: "manual" | "daily";
  lp_version: number;
  improve_count: number;
  judged_visits: number;
  judged_ad_jpy: number;
  idea_model: string | null;
  public_slug: string | null;
  mode_confidence: number | null;
  kind: ProductKind;
  public_version: number | null;
  notify_status: "pending" | "done" | null;
  auto_published: number;
  sns_paused: number;
  end_reason: string | null;
  first_channel: string | null;
  first_test: string | null;
  want_id: number | null;
  viral_refs: string | null;
  moment: string | null; // 設計書で決めた売りの瞬間（JSON。lookCheck.ts）
  select_notes: string | null; // 案を選ぶルーティンが見つけたこと・直したこと（selectRoutine.ts）
  oshi: number; // 案を選ぶルーティンの推しで、運営者が決める前（1）
  oshi_decided_at: string | null;
  fun_place: string | null; // アイデアのときに割り当てた面白さの置き場（funTraits.ts）
  game_ref_ids?: string | null; // 見せるゲームの見本（gameRefs.ts の gameRefsFor）
  fun_tags: string | null; // 面白さの置き場・見た目の作り込み・型（JSON。viralTrends.ts）
  published_at: string | null;
  publish_at: string | null; // 予約した公開の時刻（UTC）
  publish_at_by: string | null;
  publish_at_reason: string | null;
  judged_at: string | null;
  index_visits: number;
  index_uses: number;
  hold_reason: string | null;
  deep: number; // 1 = じっくり案件
  deep_need: string | null; // 大きなデータが要るじっくり案件だけ
  deep_plan: string | null;
  aim: string | null; // ねらい（aims.ts の Aim）。前からある案件は null
  judge_visits: number | null; // 公開の前に決めた、この案件の判断に入る訪問（空はねらいの基準。judgeBasis.ts）
  judge_days: number | null; // 同じく、訪問が少なくても判断する日数
  judge_reason: string | null; // 案件ごとに調整した理由
  site_category: string | null; // 公開サイトの一覧のカテゴリを運営者が選んだもの（空ならAIの判定を使う）
  site_category_auto: string | null; // 公開するときに軽いAIが選んだカテゴリ（合うものがなければ none）
  genre: string | null;
  brief: string | null; // 運営者が書いた企画（ownerBrief.ts）
  video_note: string | null; // 運営者が書いた、遊ぶ様子の動画の指示（見せ場・終わり方。playVideo.ts）
  video_routine_at: string | null; // 公開を承認したあと、動画だけをルーティンに頼んだ日時（toolRoutine.ts の startVideoRoutine）
  video_routine_version: number | null; // そのとき頼んだ版
  guest_hidden: number; // 1: 来訪者に見せない（guestHidden.ts）
  missing_since: string | null; missing_done_at: string | null; // 仕組み待ちを数え始めた日時・全部できて人の作業待ちに移した日時（missingWait.ts）
  missing: string | null; // 足りない仕組み（JSON。あれば仕組み待ち。missingWait.ts）
  explore: number; // 1 = アイデア出しの実験枠の案（explore.ts）
  hold_until: string | null;
  resumed_at: string | null;
  rethink_count: number;
  growth_focus: string | null;
  growth_focus_at: string | null;
  growth_phase: number;
  spread_base_plays: number; // 「広がる」の判定の起点の累計（遊んだ人・シェア）
  spread_base_shares: number;
  hit_cleared_at: string | null; // 決まりの変更で当たりの印を外した日時（UTC）
  hit_core: string | null; // 当たりの作品の芯（hitSeries.ts の hitCore）
  series_ended: string | null; // 運営者がこの当たりのシリーズを打ち切った理由（hitSeries.ts の endSeries）
  page_fix: string | null; // 紹介ページだけの指摘を自動で直している途中の印（loop.ts の autoPageFix）
  hit_core_by: "ai" | "human" | null; // 芯を書いたのは誰か
  hit_core_at: string | null; // 芯を書いた日時（UTC）
  relaunch_at: string | null; // 出し直しの更新を頼んだ日時（relaunch.ts）
  relaunch_post_at: string | null; // 出し直しの投稿の予定（relaunch.ts）
  relaunched_at: string | null; // 出し直しが終わった日時（relaunch.ts）
  core_own_at: string | null; // シリーズの作品の芯を分けた日時（hitSeries.ts の coreRoot）
  spread_base_roamed: number | null; // 起点のときの、回ってきて遊んだ人の累計
  spread_base_at: string | null; // 上の累計を覚えた日時（UTC）
  spread_hit: number | null; // 「広がる」の判定の結果（1 当たり / 0 当たらず）
  public_kept: number; // 撤退したが、公開のまま残した（1）
  hall_at: string | null; // 殿堂入りにした日時（UTC。hallOfFame.ts）
  collect_count: number; // 続けると決める前に、AIが「様子を見る」を選んだ回数
  spread_extended: string | null; // 「広がる」の判定を延ばしたときの、判定の起点（UTC の日時）
  tool_errors_seen: string | null;
  tool_maker: string | null; // 本番のツールのエラーを、どの版で何人まで知らせたか
  needs: string | null; // 作るのに要るもの（Need[] の JSON）
  needs_done: number; // 要るものを人が用意した（「済み」）か
  ai_approved_ever: number; // その場で AI を呼ぶツールとして、人がAIへの指示を承認したことがあるか
  shared_approved_ever: number; // みんなで共有する保存を使うツールとして、人が決まりを承認したことがあるか
  needs_done_at: string | null; // 「済み」にして作り始めた日時
  growth_count: number;
  human_review: "ok" | "bad" | null;
  human_review_note: string | null;
  human_review_at: string | null;
};

// 出し方（形）。アイデアを出すときにAIが選ぶ
export type ProductKind = "lp" | "tool";

export type LpVersionRow = { id: number; created_at: string; project_id: number; version: number; lp: string; note: string | null; review: string | null; author_model: string | null; test: string | null; tool_model: string | null; tool_rewrites: number | null; improve_check: string | null; check_verdict: string | null; check_result: string | null; check_decided_at: string | null };
export type LpCandidateRow = {
  id: number; at: string; project_id: number; version: number; label: string; author_model: string; lp: string;
  avg_score: number | null; selected: number; human_selected: number;
};

export type ApprovalRow = {
  id: number;
  created_at: string;
  decided_at: string | null;
  project_id: number;
  kind: ApprovalKind;
  status: "pending" | "approved" | "rejected" | "revised" | "expired" | "overridden";
  proposal: string;
  reason: string;
  payload: string | null;
  comment: string | null;
  initial_choice: string | null;
  final_choice: string | null;
  lp_version: number;
  routine_at: string | null;
  routine_url: string | null;
  routine_tries: number;
  routine_stopped_at?: string | null; // 運営者がルーティンの作業を中断した日時（toolRoutine.ts）
};

export type EventRow = { id: number; at: string; project_id: number | null; actor: "ai" | "human" | "system"; kind: string; message: string };
// signups は「成果」の数: 事前登録LPなら登録、動くツールなら使った人の数
export type MetricRow = { id: number; project_id: number; day: string; visits: number; signups: number; ad_spend_jpy: number; source: string; lp_version: number; shares: number };
export type LessonRow = { id: number; at: string; project_id: number | null; text: string; active: number; fact: string | null; interpretation: string | null; unknown: string | null; certainty: "low" | "mid" | "high" | null; hold_reason: string | null; held_at: string | null; reviewed_at: string | null; revised_from: number | null; replaced_by: number | null; restored_at: string | null; review_note: string | null; reviewed_decided: number | null };

// 案件の段階: アイデア → LP作成 → 集客中 → 判断待ち → 継続 / 撤退（却下はアイデア段階で止めたもの）
export type Stage = "idea" | "lp" | "live" | "hold" | "deciding" | "continued" | "killed" | "rejected" | "hall"; // hold = 公開は続けるが、宣伝・判断・改善を止めている / hall = 殿堂入り（落ちた当たり。公開は残し、判断・改善・更新を止める。hallOfFame.ts）
export type ApprovalKind = "idea" | "publish" | "decision" | "data" | "dev" | "core" | "mock"; // data = じっくり案件のデータの確認 / dev = じっくり案件のツールを Claude Code で作る（開発待ち） / core = AI が書いた当たりの芯の確認（loop.ts の askHitCore） / mock = 作り込む前のモックを遊んで決める（mockStage.ts）
