import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { REOPEN_CLOSED_SINCE, reopenCandidates, reopenKeptTools } from "../src/lib/loop";

// 12/20 に、その場で AI・共有の保存を使うツールも撤退後に公開を残すようにした。その前に閉じた #90 を、一度だけ公開に戻す

const toolLp = (html: string) => JSON.stringify({ tool: { html: `<script>${html}</script>` } });
const killed = (html: string, concludedAt: string, o: { stop?: boolean; kept?: number; slug?: string | null } = {}) => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, lp, lp_version, public_slug, public_kept) VALUES ('t', 't', 'p', 's', 'h', 'r', 'killed', 'claude', 'tool', 'auto', ?, 1, ?, ?)")
    .run(toolLp(html), o.slug === undefined ? `r${Date.now()}${Math.random()}`.replace(".", "") : o.slug, o.kept ?? 0).lastInsertRowid);
  db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'conclude', 'm', ?)").run(id, concludedAt);
  if (o.stop) db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'human', 'stop', 'm', ?)").run(id, concludedAt);
  return id;
};

test("撤退で閉じたページを公開に戻す候補: 日本時間の 12/20 0時からあとの撤退で閉じ、今の決まりなら残すツールだけ。人が止めたもの・前に閉じたもの・外部の API を使うもの・もう戻したものは戻さない", async () => {
  const shared = killed("labShared.save(); labAi.ask()", "2026-12-20 04:31:23"); // #90 の形
  const before = killed("labShared.save()", "2026-12-19 14:59:59");
  const stopped = killed("labShared.save()", "2026-12-20 04:31:23", { stop: true });
  const api = killed("labApi.get()", "2026-12-20 04:31:23");
  const kept = killed("labShared.save()", "2026-12-20 04:31:23", { kept: 1 });
  const noSlug = killed("labShared.save()", "2026-12-20 04:31:23", { slug: null });
  assert.ok("2026-12-19 15:00:00" === REOPEN_CLOSED_SINCE);
  const ids = reopenCandidates().map((p) => p.id);
  assert.ok(ids.includes(shared));
  for (const id of [before, stopped, api, kept, noSlug]) assert.ok(!ids.includes(id), String(id));
  // 公開サイトの設定がないとき（テスト）は戻せないので、印も付けない
  assert.equal(await reopenKeptTools(), 0);
  assert.equal(db().prepare("SELECT public_kept FROM projects WHERE id = ?").pluck().get(shared), 0);
  // 一度戻したもの（reopen-public の記録がある）は、もう候補にしない
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'system', 'reopen-public', 'm')").run(shared);
  assert.ok(!reopenCandidates().some((p) => p.id === shared));
});
