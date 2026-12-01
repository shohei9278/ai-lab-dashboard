import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { getProject, logEvent } from "../src/lib/loop";
import { hiddenForGuest, setGuestHidden } from "../src/lib/guestHidden";
import { pendingApprovals } from "../src/lib/views";
import { liveSnapshot } from "../src/lib/live";

// 来訪者に見せない案件（guestHidden.ts）: 消さずに印を付け、来訪者の画面からだけ外す

const add = (title: string) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES (?, 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool')").run(title).lastInsertRowid);
const addPending = (projectId: number) => db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason) VALUES (?, 'publish', 'p', 'r')").run(projectId);

test("見せない印: 運営者が付け外しでき、経過に残る。来訪者だけに効く", () => {
  const id = add("見せない案件");
  assert.equal(getProject(id)!.guest_hidden, 0);
  setGuestHidden(id, true);
  assert.equal(getProject(id)!.guest_hidden, 1);
  assert.equal(hiddenForGuest(getProject(id)!, false), true);
  assert.equal(hiddenForGuest(getProject(id)!, true), false);
  setGuestHidden(id, true); // 同じ向きなら何もしない（経過を増やさない）
  setGuestHidden(id, false);
  assert.equal(getProject(id)!.guest_hidden, 0);
  const kinds = (db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'guest-hide' ORDER BY id").all(id) as { message: string }[]).map((e) => e.message);
  assert.equal(kinds.length, 2);
  assert.throws(() => setGuestHidden(999999, true), /見つかりません/);
});

test("経過の書き込みが失敗したら、印も戻す（同じトランザクション。PR #273 の ai-review の指摘）", () => {
  const id = add("経過が書けない案件");
  db().exec("CREATE TRIGGER fail_guest_hide BEFORE INSERT ON events WHEN NEW.kind = 'guest-hide' BEGIN SELECT RAISE(ABORT, '書けない'); END");
  try {
    assert.throws(() => setGuestHidden(id, true), /書けない/);
    assert.equal(getProject(id)!.guest_hidden, 0);
  } finally {
    db().exec("DROP TRIGGER fail_guest_hide");
  }
  setGuestHidden(id, true); // 書けるようになれば、押し直しで変わり、経過も残る
  assert.equal(getProject(id)!.guest_hidden, 1);
});

test("判断待ちとライブの出来事: 来訪者には見せない案件のものを出さない。運営者には出す", () => {
  const hidden = add("隠す案件");
  const shown = add("見せる案件");
  addPending(hidden);
  addPending(shown);
  logEvent(hidden, "ai", "note", "隠す案件の出来事");
  logEvent(shown, "ai", "note", "見せる案件の出来事");
  setGuestHidden(hidden, true);
  const ids = (owner: boolean) => pendingApprovals(undefined, owner).map((a) => a.project.id);
  assert.ok(ids(true).includes(hidden) && ids(true).includes(shown));
  assert.ok(!ids(false).includes(hidden) && ids(false).includes(shown));
  const msgs = (guest: boolean) => liveSnapshot({ guest }).events.map((e) => e.message);
  assert.ok(msgs(false).includes("隠す案件の出来事"));
  assert.ok(!msgs(true).includes("隠す案件の出来事"));
  assert.ok(msgs(true).includes("見せる案件の出来事"));
});
