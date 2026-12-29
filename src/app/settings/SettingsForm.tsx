"use client";

import { NOTIFY_KINDS } from "@/lib/notifyKinds";
import { useRouterRefresh } from "@/components/RefreshProvider";
import { useEffect, useState } from "react";
import type { ApprovalMode, Settings } from "@/lib/db";
import { AIMS, AIM_KEYS, GENRES, genresOf, type Aim } from "@/lib/aims";
import { AIM_JUDGE_KEYS, JUDGE_EXPECTED_USES, JUDGE_EXPECTED_USES_MAX, JUDGE_TRAFFIC_DAYS, judgeVisitsFor } from "@/lib/judgeBasis";

// ねらいと、設定の項目の名前
const AIM_SETTING = { spread: "aimSpread", useful: "aimUseful", return: "aimReturn", demand: "aimDemand" } as const satisfies Record<Aim, string>;

const MODES: { id: ApprovalMode; label: string; body: string }[] = [
  { id: "manual", label: "毎回承認", body: "アイデアの採用・LPの公開・改善・撤退のすべてで、あなたの承認を待ちます。" },
  { id: "auto", label: "自動で進める", body: "アイデアの採用とLPの改善はAIが進めます。最初の公開と、続ける・撤退の判断だけ承認します。" },
  { id: "alternate", label: "交互（比較用）", body: "新しい案件を2つのモードに交互に割り当てて、結果を比べます。" },
  { id: "confidence", label: "AIの自信で決める", body: "AIの自信が基準以上の案件だけ自動で進め、それ以外は毎回承認にします。「AIの自信は当たるのか」を確かめられます。" },
];

// 予算の自動運転の段階の呼び方（autopilot.ts の AUTOPILOT_LABEL と同じ。サーバーの部品を読み込まないよう、ここに書く）
// 出す段階は、画面を開いたときの予算から計算したもの（保存してある段階は、定期の処理が変わったと記録するためのもので、少し遅れることがある。PR #152 の ai-review の指摘）
const AUTOPILOT_LABEL: Record<string, string> = { normal: "ふつう", careful: "控えめ", saving: "節約" };

export function SettingsForm({ initial, autopilotNow, models, publishing, snsReady, notifyReady, backups }: {
  initial: Settings; autopilotNow: string; models: { id: string; label: string; ok: boolean }[]; publishing: boolean; snsReady: { key: string; label: string; ok: boolean; free: boolean; promoYen: number; plainYen: number }[]; notifyReady: boolean; backups: { files: string[]; offsite: { file: string; at: string } | null } | null;
}) {
  const { refresh } = useRouterRefresh();
  const [v, setV] = useState({
    ...initial,
    targetPct: Math.round(initial.targetSignupRate * 1000) / 10,
    autoConfidencePct: Math.round(initial.autoConfidence * 100),
    useRatePct: Math.round(initial.targetUseRate * 100),
  });
  const [msg, setMsg] = useState<string | null>(null);
  // ねらいごとの判断の基準を、全部のねらいにまとめて入れる欄（保存はしない。入れたあと「保存」で保存する）
  const [bulk, setBulk] = useState({ days: initial.judgeAfterDays });
  const setAllAims = (days: number) =>
    setV((s) => ({ ...s, ...Object.fromEntries(AIM_KEYS.map((a) => [AIM_JUDGE_KEYS[a].days, days])) }));
  // 保存していない変更があるか（保存の帯に出し、ページを離れる前に知らせる）
  const [saved, setSaved] = useState(() => JSON.stringify(v));
  const dirty = JSON.stringify(v) !== saved;
  useEffect(() => {
    if (!dirty) return;
    // ブラウザを閉じる・読み込み直すとき（returnValue も入れないと、知らせが出ないブラウザがある）
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    // 画面の中のリンク（メニューなど）で移るときは beforeunload が動かないので、押したときに確かめる
    const leave = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || a.hasAttribute("download")) return;
      const url = new URL(a.href, location.href);
      if (url.origin !== location.origin || (url.pathname === location.pathname && url.search === location.search)) return;
      if (!window.confirm("保存していない変更があります。保存せずに移りますか？")) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", leave, true);
    return () => { window.removeEventListener("beforeunload", warn); document.removeEventListener("click", leave, true); };
  }, [dirty]);
  const set = <K extends keyof typeof v>(k: K, val: (typeof v)[K]) => setV((s) => ({ ...s, [k]: val }));
  const num = (k: keyof typeof v) => ({
    value: v[k] as number,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => set(k, Number(e.target.value) as never),
  });

  async function save() {
    const { targetPct, autoConfidencePct, useRatePct, lastDailyRun, lastWeeklyReport, killSwitch, ...rest } = v;
    void lastWeeklyReport;
    void lastDailyRun; void killSwitch; // 画面からは変えない
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...rest, targetSignupRate: targetPct / 100, autoConfidence: autoConfidencePct / 100, targetUseRate: useRatePct / 100 }),
    });
    const data = await res.json();
    setMsg(res.ok ? "保存しました" : data.error);
    if (res.ok) setSaved(JSON.stringify(v));
    refresh();
  }

  const input = "num block w-32 rounded-lg border border-line bg-surface px-2 py-1";
  return (
    <div className="space-y-4">
      <section className="card space-y-3 p-4">
        <h2 className="font-bold">進め方（モード）</h2>
        <p className="text-xs text-muted">新しく作られる案件に適用されます。すでにある案件のモードは変わりません。下の「全自動」をオンにしない限り、最初の公開と、続ける・撤退の判断は、どのモードでも人が承認します。</p>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {MODES.map((m) => (
            <label key={m.id} className={`cursor-pointer rounded-lg border p-3 text-sm ${v.approvalMode === m.id ? "border-accent" : "border-line"}`}>
              <div className="flex items-center gap-2 font-medium">
                <input type="radio" name="mode" checked={v.approvalMode === m.id} onChange={() => set("approvalMode", m.id)} />
                {m.label}
              </div>
              <p className="mt-1 text-xs text-ink-2">{m.body}</p>
            </label>
          ))}
        </div>
        {v.approvalMode === "confidence" && (
          <Field
            label="自動モードにする自信の基準（%）"
            note="毎日の自動実行では、アイデアを出したAI以外の2社による採点の平均（10点満点）を%にして使います（7点なら70%）。手動で依頼したアイデアは、AIの自己申告の自信度を使います。"
          >
            <input type="number" min={0} max={100} {...num("autoConfidencePct")} className={input} />
          </Field>
        )}
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={v.fullAuto} onChange={(e) => set("fullAuto", e.target.checked)} />
          <span>
            全自動（自動モードの案件は、公開・続ける・撤退も人の承認なしで行う）
            <span className="block text-xs text-muted">AIのチェックとデザインの確認を通ったものだけ自動で公開し、通らなかったものは人の承認に回します。動くツールの改善も、ブラウザでの自動テストを通れば差し替えます。広告費の上限を超えて集客を続ける判断だけは人に回します。公開したものはホームの一覧に「AIだけで公開（確認）」として出るので、あとから見て「問題なし」「出すべきでなかった」の印を付けてください。</span>
          </span>
        </label>
        {v.fullAuto && (
          <Field label="人の承認なしで新しく公開してよい件数（直近7日）" note="これを超えた分は、人の承認に回します。">
            <input type="number" min={0} {...num("autoPublishPerWeek")} className={input} />
          </Field>
        )}
        {v.fullAuto && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={v.autoPublishTiming} onChange={(e) => set("autoPublishTiming", e.target.checked)} />
            <span>
              全自動で初めて公開するときは、公開する時刻を AI に決めさせる
              <span className="block text-xs text-muted">チェックを通ったあと、軽い AI が、時間帯ごとの投稿の成績と対象読者から、18〜22時の間で48時間以内の時刻を決めて予約します（1回1円未満）。決めた時刻と理由は経過に残り、案件の画面で「今すぐ公開」「予約を取り消す」ができます。オフにすると、今までどおりすぐ公開します。改善した版の差し替えは、いつもすぐです。「広がる」の初めての公開は、この設定によらず、AI に聞かずに毎日19時にそろえます（17時より前に決まったものはその日、17時以降は次の日）。</span>
            </span>
          </label>
        )}
        <Field label="自動モードで、承認なしにLPを改善してよい回数" note="これを超えたら人の判断に回します（全自動の案件は、続けると決める前なら、改善を選べなくなり、結論を先送りせずに続ける・撤退などから選びます）。改善は1回に1か所だけ、対象読者と仮説は変えません。">
          <input type="number" min={0} {...num("maxAutoImprove")} className={input} />
        </Field>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={v.shadowJudge} onChange={(e) => set("shadowJudge", e.target.checked)} />
          <span>
            判断の裏比較を行う
            <span className="block text-xs text-muted">AIが判断するたびに、他社の上位AIにも同じ判断をさせて記録します（1回あたり約3〜8円の上乗せ）。結果は「AIの使い分け」で見られます。</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={v.debateEnabled} onChange={(e) => set("debateEnabled", e.target.checked)} />
          <span>
            AIの判断が割れたら議論させる
            <span className="block text-xs text-muted">裏比較で意見が割れたときだけ、各AIに1回反論させて要約します（割れたときだけ1回あたり約10円の上乗せ）。</span>
          </span>
        </label>
      </section>

      <section className="card space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-bold">毎日の自動アイデア出し</h2>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={v.dailyEnabled} onChange={(e) => set("dailyEnabled", e.target.checked)} />
            有効にする
          </label>
        </div>
        <p className="text-xs text-muted">
          毎日1回、3社のAI（Claude・GPT・Gemini）がそれぞれアイデアを出し、作者を伏せて3社全員で採点して、平均点の上位を進めます（自動モードの案件はLPまで作ります）。費用の目安は1日25〜35円です。
          このアプリ（サーバー）が起動している間だけ動きます。
        </p>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="実行する時刻（この時以降）"><input type="number" min={0} max={23} {...num("dailyHour")} className={input} /></Field>
          <Field label="1社あたりのアイデア数"><input type="number" min={1} max={5} {...num("dailyIdeaCount")} className={input} /></Field>
          <Field label="そのうち進める数（3社の合計から）"><input type="number" min={1} max={5} {...num("dailyKeep")} className={input} /></Field>
          <Field label="承認待ちの上限" note="これ以上たまっていたら、その日は休みます。"><input type="number" min={1} {...num("maxPending")} className={input} /></Field>
          <Field label="集客中の上限（「広がる」以外）" note="これ以上あれば、その日は「広がる」以外のねらいを出しません。"><input type="number" min={1} {...num("maxLive")} className={input} /></Field>
          <Field label="「広がる」を1日に作る数" note="在庫を足すときに、1日に作る上限です（手で頼んだ分は数えますが、止めません）。0 で自動では作りません。"><input type="number" min={0} max={5} {...num("spreadPerDay")} className={input} /></Field>
          <Field label="「広がる」の在庫の目安" note="まだ公開していない「広がる」（19時の予約待ち・承認待ち・作っている途中）がこれより少なければ、毎日の自動実行の時刻から14時までの見回りで足りない分を作ります（毎日の自動実行の時刻が14時以降だと、自動では足しません）。予算の日割りでは止めません（月の予算の上限・緊急停止では止めます）。0 で自動では作りません。"><input type="number" min={0} max={6} {...num("spreadStock")} className={input} /></Field>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={v.spreadOnPause} onChange={(e) => set("spreadOnPause", e.target.checked)} />
            <span>
              朝会が新しい案件を休む日も、「広がる」は作る
              <span className="block text-xs text-muted">「広がる」は在庫を見て別に作るので、朝会が「新しい案件づくりを休む」と決めた日も、在庫が目安より少なければ上の数まで作ります（ほかのねらいは休みます）。当たりの兆しがある日は、その案件に集中するため作りません（在庫が0のときだけは1件作ります）。</span>
            </span>
          </label>
          <Field label="「広がる」を判定するまでの日数" note="公開（または前回の判断・再開）からこの日数で、遊んだ人・シェアの数と利用率を見ます（シェアの線が1以上なら、訪問が下の数以上で利用率が目標以上でも当たり。当たらなくても利用率が目標の半分以上なら、撤退にせず AI が判断します）。"><input type="number" min={1} max={14} {...num("spreadJudgeDays")} className={input} /></Field>
          <Field label="「広がる」の当たり: 遊んだ人" note="これ以上なら当たり（シェアの線が1以上なら、シェアが下の数以上でも当たり。今の判断の流れで、続ける・育てるかを決めます）。届かず、利用率も目標の半分未満なら、撤退にして教訓を残します（目標の半分以上なら AI が判断します）（全自動の案件は承認なしで、それ以外は撤退の判断をあなたに回します。ツールは、ページを公開したまま遊べます（外部の API・記録を使うものを除く））。"><input type="number" min={1} {...num("spreadHitPlays")} className={input} /></Field>
          <Field label="「広がる」の当たり: シェア" note="0 にすると、シェアも、訪問と利用率も当たりの線に使わず、遊んだ人だけで見ます（シェアは作品の種類で付きやすさが違うため。利用率が目標の半分以上なら AI が判断するのは同じです）"><input type="number" min={0} {...num("spreadHitShares")} className={input} /></Field>
          <Field label="「広がる」を判定するのに要る訪問" note="判定の日に、判定の起点からの訪問がこの数に届かず、当たってもいなければ、判定を上の日数だけ1回延ばします（遊んだ人もシェアも0なら、延ばさずに撤退にします）。延ばしても届かなければ「訪問が少なく判断できなかった」として撤退にし、外れには数えません。撤退してもページを公開したまま残した作品は、火曜と金曜の眠っている作品の宣伝に入り、伸びたら自動で集客に戻ります。どの判定でも、集客に出てから7日たって当たりの線に届いていなければ撤退にします。0 で延ばしません。"><input type="number" min={0} {...num("spreadMinVisits")} className={input} /></Field>
          <Field label="承認待ちの期限（日）" note="過ぎたら自動で見送りにします（公開中の案件は、公開中の版のまま集客を続けます）。じっくり案件の開発待ち（Claude Code で作る・直す）は、期限で見送りません。"><input type="number" min={1} {...num("staleDays")} className={input} /></Field>
          <Field label="じっくり案件（直近7日）" note="ツールを全部じっくり案件として作らないとき（ルーティンにつながっていない・下の「通常案件のツールも、ルーティンに作ってもらう」がオフ）に、ふつうのツールの制限を外して作り込む案件を、7日で何件まで作るか。0 で止めます。全部じっくり案件として作るとき（ルーティンにつながっていて、その設定がオン）は、この上限は使わず（0 でも止まりません）、下の開発待ちの上限で止めます。"><input type="number" min={0} max={7} {...num("deepPerWeek")} className={input} /></Field>
          <Field label="人の作業待ちの上限" note="外部のAPI・素材など、人が許す仕組みや、人が用意するものが要るじっくり案件を、同時に何件まで止めておくか（保存の場所・その場でAI・URLで呼び出せる記録だけが要る案件は止めずに作り、公開の前に人が確かめます）。これ以上あれば、そういう案件を新しく作りません。0 で作りません。"><input type="number" min={0} max={20} {...num("needsWaitMax")} className={input} /></Field>
          <Field label="開発待ちの上限" note="Claude Code で作る・直すのを待っているツールがこの件数以上なら、新しいツールの案件を作りません（ルーティンが作るより速く増やさないため。手で頼んだ分は止めません）。ツールを全部じっくり案件として作らないとき（ルーティンにつながっていない・下の「通常案件のツールも、ルーティンに作ってもらう」がオフ）は、じっくり案件の開発待ちだけを数え、じっくり案件だけを止めます。"><input type="number" min={1} max={10} {...num("deepDevWaitMax")} className={input} /></Field>
        </div>
        <div className="space-y-2 border-t border-line pt-3">
          <h3 className="text-sm font-bold">ツールを作るルーティン（クラウドの Claude Code）</h3>
          <p className="text-xs text-muted">
            開発待ちのツールを、クラウドの Claude Code（ルーティン「案件のツールを作る」）に頼みます。できたツールは、人が入れたときと同じく、チェック・動作の確かめ・紹介ページづくりをして、公開の判断に進みます。
            ルーティンは claude.ai のプランの使用量で動くので（ふだん使う Claude Code と同じ枠）、頼む数をここで決めます。開発待ちのカードからは、数に関係なく手で頼めます。
          </p>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={v.toolRoutineAuto} onChange={(e) => set("toolRoutineAuto", e.target.checked)} />
            <span>
              開発待ちを自動でルーティンに頼む
              <span className="block text-xs text-muted">見回り（5分ごと）のたびに、古い開発待ちから順に、下の数の範囲で頼みます。一度頼んだものは、自動では頼み直しません。</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={v.mockStage} onChange={(e) => set("mockStage", e.target.checked)} />
            <span>
              作り込む前にモックを挟む
              <span className="block text-xs text-muted">新作の「広がる」のゲームは、設計書のルーティンが設計書と一緒に、遊びの芯だけを動かすモックを書きます。判断待ちでモックを遊んで「作り込む・直してもう一度・見送り」を決めるまで、ツールを作るルーティンには頼みません。データの道具と、公開したあとの直しには挟みません。</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={v.toolRoutineFixHeld} onChange={(e) => set("toolRoutineFixHeld", e.target.checked)} />
            <span>
              公開の前のチェックで止まったツールを、ルーティンに直してもらう
              <span className="block text-xs text-muted">チェックで問題が残ったツール（新しく作ったもの・直したもの）は、公開の判断待ちにする前に、指摘を「直す指示」にしてルーティンに頼みます（同じ案件は7日に1回だけ。それでも問題が残れば、判断待ちに出します）。頼む数は、下の数の範囲です。</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={v.toolRoutineNormal} onChange={(e) => set("toolRoutineNormal", e.target.checked)} />
            <span>
              通常案件のツールも、ルーティンに作ってもらう
              <span className="block text-xs text-muted">新しいツールは、全部じっくり案件として、AIが「作り込む所」を書いた設計書を書いて開発待ちにし、ルーティンが作ります（フォント・人が入れる画像・長いコードが使え、大きなデータが要る案は先に人がデータを確かめます）。ツールを直すときも、だれが作ったツールでも、朝の計画や判断で決まった自動の改善も、ルーティンに頼みます（12/15 から。AIにツールのコードを1回で書き直させると品質が下がるため）。オフにすると、AIが選んだ案だけをじっくり案件にし、朝の計画・判断からのツールの自動の改善はしません。オフでもAIにツールのコードは書かせず、開発待ちにします。頼む数は、下の数の範囲です。</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={v.hitUpdate} onChange={(e) => set("hitUpdate", e.target.checked)} />
            <span>
              当たった作品に、大きめの更新を足す
              <span className="block text-xs text-muted">当たった作品の訪問が落ち始めたときか、遊んだ人の声（外の声）が届いたときに、AIが足す遊び方（新しい種類・モード・場面など）を1つ決めて、ルーティンに作らせます（全体で1日1件まで・同じ作品は7日あける）。できたら「修正したツールに差し替える」の判断待ちに出るので、遊んで決めてください。承認して差し替わったら、お知らせを出し（自動投稿がオンなら、Threads・Bluesky と、Buffer につながっている X にその場で出す。X に出せなかったときは下書きを作る）、前の版と答え合わせをします。上の「通常案件のツールも、ルーティンに作ってもらう」がオフのときは動きません。</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={v.autoAskReview} onChange={(e) => set("autoAskReview", e.target.checked)} />
            <span>
              提案箱の「仕組みの改善」を、自動でルーティンに頼む
              <span className="block text-xs text-muted">一度に1件ずつ、前の PR が終わったら次を頼みます（全部で1日10件まで）。頼む順は、コードの見直しの守り（直すべき所。入ってから1日たっても見送らなければ）→ 運営者が書いた提案（1時間たっても見送らなければ）→ 採点の点が7点以上の提案（見直しの攻め・AIの社員や会議の提案。点の高い順）→ 5点以上の提案（点の高い順）です。点は定例会議で付けます（AIの社員が出した提案は、出した社を除いて採点し、採点者ごとの甘さ・辛さをならした平均）。点のない提案は、朝会のあとに2社以上がそろえば仮の点を付け、7点以上なら月曜を待たずに頼みます。いまの様子は提案箱に出ます。頼まれたルーティンが「直さなくて良い」と判断したら見送りにします。できた PR は、CI と GPT・Gemini のレビューで直すべき指摘がなければ自動でマージされます（AIへの指示（プロンプト）を変えている PR・守りの所に触れる PR・人の承認が要る印の付いた提案から作った PR は、マージを人が決めます）。</span>
            </span>
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="同時に頼む数" note="頼んでから3時間以内で、まだツールが入っていないものを、作業中として数えます。0 で自動では頼みません。"><input type="number" min={0} max={5} {...num("toolRoutineConcurrent")} className={input} /></Field>
            <Field label="1日（24時間）に頼む数" note="手で頼んだ分も数えます。0 で自動では頼みません。"><input type="number" min={0} max={50} {...num("toolRoutinePerDay")} className={input} /></Field>
          </div>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={v.assetImagesAuto} onChange={(e) => set("assetImagesAuto", e.target.checked)} />
            <span>
              作る側が頼んだ画像を、画像AIで自動で作る
              <span className="block text-xs text-muted">設計書やツールのルーティンが「要る画像」（写真のような質感・キャラクター・入れる物の絵など）を書くと、ダッシュボードが画像AIで作り、素材・見本に入れてから、ツールのルーティンに頼みます。1枚 約25円（$0.17）で、AIの月の予算に含めて数えます。オフのときや上限に達したときは作らず、作る側は画像なしで作ります。</span>
            </span>
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="1つの案件で作る画像の上限" note="作り直しも数えます。0 で作りません。"><input type="number" min={0} max={100} {...num("assetImagesPerProject")} className={input} /></Field>
            <Field label="1日（24時間）に作る画像の上限" note="全部の案件で数えます。0 で作りません。"><input type="number" min={0} max={200} {...num("assetImagesPerDay")} className={input} /></Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="1つの案件で作る3Dモデルの上限" note="作る側が頼んだ物の3Dモデル（主役の具材・道具など）を、Tripo で作ります。1体 約78円（$0.50）で、AIの月の予算に含めて数えます。オン・オフは上の「自動で作る」と一緒です。0 で作りません。"><input type="number" min={0} max={30} {...num("model3dPerProject")} className={input} /></Field>
            <Field label="1日（24時間）に作る3Dモデルの上限" note="全部の案件で数えます。0 で作りません。"><input type="number" min={0} max={100} {...num("model3dPerDay")} className={input} /></Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="見本のゲームを1日に読む数" note="ゲームの見本の棚の、ブラウザで遊べるゲームを、ルーティン「案を選ぶ」に読んでもらい、遊びの作り（ルール・結果の形・公平さ・手ごたえ）を残します。アイデア会議の選考を先にします。0 で自動では読みません。"><input type="number" min={0} max={10} {...num("playReadsPerDay")} className={input} /></Field>
            <Field label="練習を1日に頼む数" note="見た目の練習（苦手な質感の練習）を、ツールを作るルーティンに頼む数です。本番の開発待ちがあるときは、そちらを先に頼みます。手で頼んだ分も数えます。0 で自動では頼みません。"><input type="number" min={0} max={5} {...num("practicePerDay")} className={input} /></Field>
          </div>
        </div>
        <div className="space-y-2 border-t border-line pt-3">
          <h3 className="text-sm font-bold">ねらいの配分</h3>
          <p className="text-xs text-muted">
            アイデアを出すときの配分です（数の比。0 にしたねらいは出しません）。案件にする案は、ねらいに関係なく点の高い順に選びます。例外は2つです。朝会が優先するねらいを決めた日は、そのねらいに5点以上の案があれば1件目をその中から選びます。毎日のアイデア出しで2件以上作るときは、最後の1件を推し枠（平均では漏れた案のうち、作者ではない会社のAIが8点以上を付けた案）にすることがあります。ねらいごとに、考える順番と採点の観点が変わります。手でアイデアを出すときは、ねらいを1つに絞ることもできます。
          </p>
          <div className="grid gap-4 sm:grid-cols-4">
            {AIM_KEYS.map((a) => (
              <Field key={a} label={AIMS[a].label} note={AIMS[a].short}><input type="number" min={0} max={10} {...num(AIM_SETTING[a])} className={input} /></Field>
            ))}
          </div>
          <h3 className="pt-1 text-sm font-bold">ジャンル</h3>
          <p className="text-xs text-muted">選ばなければおまかせです（最近の案件と同じジャンルが続かないように、AIが選びます）。選んでも、合うものがなければAIは一覧にないジャンルを使えます。</p>
          <div className="flex flex-wrap gap-1.5">
            {[...new Set([...GENRES, ...genresOf(v.ideaGenres)])].map((g) => {
              const on = genresOf(v.ideaGenres).includes(g);
              return (
                <button
                  key={g}
                  type="button"
                  aria-pressed={on}
                  onClick={() => set("ideaGenres", (on ? genresOf(v.ideaGenres).filter((x) => x !== g) : [...genresOf(v.ideaGenres), g]).join(","))}
                  className={`rounded-full border px-2.5 py-1 text-xs ${on ? "border-accent bg-accent text-accent-ink" : "border-line text-ink-2"}`}
                >
                  {g}
                </button>
              );
            })}
          </div>
          <p className="text-xs text-ink-2">{genresOf(v.ideaGenres).length ? `選んでいるジャンル: ${genresOf(v.ideaGenres).join("・")}` : "いまは、おまかせです。"}</p>
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={v.weeklyReport} onChange={(e) => set("weeklyReport", e.target.checked)} />
          <span>
            毎週月曜に、定例会議を開く
            <span className="block text-xs text-muted">3社のAIが1週間を振り返って改善案を出し合い、互いに採点して上位を提案箱に入れます。議長のAIが、週のまとめも作り、実験メモに残すとよい気づきを社内の知見に入れます（1回 約60〜80円）。会議の中身は「会議室」、まとめは「資料 → 週のまとめ」で見られます。オフにしても、会議室の「今すぐ会議」と資料の「今すぐ定例会議を開く」は使えます。</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={v.illustrations} onChange={(e) => set("illustrations", e.target.checked)} />
          <span>
            LPにAIが描いたイラストを入れる
            <span className="block text-xs text-muted">最初の版を作るときに、見出しの横に置くイラストを画像生成AIで1枚描きます（1枚 約26円）。ツールの案件では描きません（ツールやページで使われていなかったため。案件の画面から手で描くことはできます）。画風は案件の世界観に合わせてAIが選び、主役の物を1つ描きます。手・人物・画面・文字・ロゴは描かせません。公開する前にプレビューで確かめてください。</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={v.playVideoOnPublish} onChange={(e) => set("playVideoOnPublish", e.target.checked)} />
          <span>
            公開したときに、遊ぶ様子の動画を自動で作る
            <span className="block text-xs text-muted">オンにすると、ねらいが「広がる」の案件を初めて公開したときに、投稿に使う縦長の動画を裏で作ります（1本 約20円）。オフのときは、案件の画面の「動画を作る」から、必要なときだけ作ります。</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={v.videoBeforePublish} onChange={(e) => set("videoBeforePublish", e.target.checked)} />
          <span>
            「広がる」の新作は、動画を確かめてから公開する
            <span className="block text-xs text-muted">オンにすると、初めての公開は、初投稿に付ける動画を運営者が確かめるまで出しません（公開の判断待ちのカードで動画を見て承認するか、案件の画面の「この動画で公開する」を押す）。動画が届かなければ、公開の前に自動で作ります。オフにすると、前と同じく動画を待たずに公開します（動画の仕組みが動かないときなど）。</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={v.freePage} onChange={(e) => set("freePage", e.target.checked)} />
          <span>
            事前登録LPと、動くツールのページ全体を、AIに自由にデザインさせる
            <span className="block text-xs text-muted">決まった部品の組み合わせではなく、AIがサービスごとの世界観を決めてページを丸ごと書きます。スマホとPCの画面を撮ってAIが崩れを確かめ、問題があれば1回直します。Claude と別の会社のAIで2案作り、3社のAIの採点で選びます（1件 約200〜300円）。うまく作れなかったときは部品のLPを使います。動くツールの案件は、短い見出しのすぐ下にツールを置き、その下に説明を置くページを書きます（新しく作るツールだけ。部品のページで公開中のツールは、作り直しても部品のまま）。</span>
          </span>
        </label>
        <Field
          label="いま話題のネタ（任意）"
          note="アイデア出しのときに、今月・来月の行事（自動で入ります）と一緒にAIに渡します。その年だけの出来事や、気になっている話題を書いてください。例: ドラフト会議が話題、年末の大掃除向けツールを試したい"
        >
          <textarea value={v.trendNotes} onChange={(e) => set("trendNotes", e.target.value)} maxLength={500} rows={2} className="block w-full max-w-2xl rounded-lg border border-line bg-surface px-2 py-1 text-sm" />
        </Field>
      </section>

      <section className="card space-y-4 p-4">
        <h2 className="font-bold">判断の基準</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="使うAI" note="アイデア出し・LP作成・チェック・判断・教訓メモで使います。">
            <select value={v.loopModel} onChange={(e) => set("loopModel", e.target.value)} className="block rounded-lg border border-line bg-surface px-2 py-1">
              {models.map((m) => <option key={m.id} value={m.id} disabled={!m.ok}>{m.label}{m.ok ? "" : "（キーなし）"}</option>)}
            </select>
          </Field>
          <Field label="1案件あたりの広告費の上限（円）" note="これに達したら、AIが判断に入ります。">
            <input type="number" min={0} {...num("adBudgetPerProjectJpy")} className={input} />
          </Field>
          <Field
            label="上限を超えたあと、改善に使ってよい追加の広告費（円）"
            note="0にすると、上限に達した案件は「続ける」か「撤退」のどちらかで判断します。金額を入れると、その範囲で1回LPを改善して再挑戦できます（上限＋この金額に達したら、もう一度判断します）。"
          >
            <input type="number" min={0} {...num("improveExtraBudgetJpy")} className={input} />
          </Field>
          <Field label="訪問が少なくても判断する日数（一括の値）" note="下の「ねらいごとの基準」が空のねらいは、この値を使います。公開（または前の判断）からこの日数がたったら、訪問が少なくてもAIが判断します。人が来ていないときは、ページを変えずに投稿の切り口・場所・対象を見直す（集客の見直し）を選べます。見直しは2回まで。">
            <input type="number" min={1} max={60} {...num("judgeAfterDays")} className={input} />
          </Field>
          <Field label="登録率の目標（%）" note="事前登録LPの案件で、これを下回ると撤退の候補になります。">
            <input type="number" min={0.1} step="0.1" {...num("targetPct")} className={input} />
          </Field>
          <Field label="ツールの利用率の目標（%）" note="動くツールの案件で、訪問者のうち実際に使った人の割合。これを下回ると撤退の候補になります。">
            <input type="number" min={1} max={100} {...num("useRatePct")} className={input} />
          </Field>
        </div>
        <div className="space-y-2 border-t border-line pt-3">
          <h3 className="text-sm font-bold">ねらいごとの基準</h3>
          <p className="text-xs text-muted">
            ねらいによって、答えが出るまでの時間が違います（広がるはシェアが数日で見え、また来てもらうは再訪に日がかかる）。空のねらいは、上の一括の日数を使います。
            アイデアを案件にするときに限って、AIがこの日数の半分〜1.5倍の範囲で、案件ごとに理由をつけて調整することがあります（公開したあとは変えません）。
            見直しは週の定例会議でAIが提案箱に出しますが、変えるのはこの画面だけです。
          </p>
          <div className="flex flex-wrap items-end gap-2 rounded-lg bg-surface-2 p-2 text-sm">
            <span className="text-xs text-muted">全部のねらいに</span>
            <label className="text-xs">日数 <input type="number" min={1} max={60} value={bulk.days} onChange={(e) => setBulk({ days: Number(e.target.value) })} className="num w-20 rounded-lg border border-line bg-surface px-2 py-1" /> 日</label>
            <button type="button" onClick={() => setAllAims(bulk.days)} className="rounded-lg border border-line px-3 py-1 text-xs">まとめて入れる</button>
            <button type="button" onClick={() => setAllAims(0)} className="rounded-lg border border-line px-3 py-1 text-xs">全部を空にする（一括の値に戻す）</button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted">
                  <th className="py-1 pr-2 font-normal">ねらい</th>
                  <th className="py-1 pr-2 font-normal">判断に入る訪問（自動で決まる）</th>
                  <th className="py-1 font-normal">訪問が少なくても判断する日数</th>
                </tr>
              </thead>
              <tbody>
                {AIM_KEYS.map((a) => {
                  const k = AIM_JUDGE_KEYS[a];
                  return (
                    <tr key={a} className="border-t border-line">
                      <td className="py-1.5 pr-2">{AIMS[a].label}</td>
                      <td className="num py-1.5 pr-2 text-ink-2">{judgeVisitsFor(a === "demand" ? "lp" : "tool", { targetUseRate: v.useRatePct / 100, targetSignupRate: v.targetPct / 100, judgeTrafficPerDay: initial.judgeTrafficPerDay })}人</td>
                      <td className="py-1.5">
                        <input type="number" min={0} max={60} aria-label={`${AIMS[a].label}の判断する日数`} value={(v[k.days] as number) || ""} placeholder={String(v.judgeAfterDays)} onChange={(e) => set(k.days, (Number(e.target.value) || 0) as never)} className="num w-20 rounded-lg border border-line bg-surface px-2 py-1" />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-muted">判断に入る訪問は、目標の率と最近の流入から自動で決まります。目標どおりなら{JUDGE_EXPECTED_USES}人が使う・登録する訪問（ツールは利用率の目標、LP は登録率の目標で決まります）か、1件あたりの最近の1日の訪問（昨日までの7日間で今は{Math.round(initial.judgeTrafficPerDay * 10) / 10}人）の{JUDGE_TRAFFIC_DAYS}日分の、多いほうです（人が増えると上がります。上限は{JUDGE_EXPECTED_USES_MAX}人が使う訪問）。今の版での訪問がこの人数を超えたら、AIが続ける・改善・撤退を判断します。訪問がこの人数に届いていない撤退は、全自動でも原則として人の判断に回します（公開から14日たっても訪問がごく少ない「届かなかった」案件は、AI が撤退を選べば人を待たずに撤退します）。</p>
          <p className="text-xs text-muted">「広がる」は、これとは別に、「毎日の自動アイデア出し」にある『「広がる」を判定するまでの日数』で、遊んだ人・シェアの数と利用率で早い判定もします。</p>
        </div>
      </section>

      <section className="card space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-bold">公開用LPサイト</h2>
          <span className="text-sm" style={{ color: publishing ? "var(--good)" : "var(--muted)" }}>
            {publishing ? "✓ Supabase に接続済み" : "○ 未設定（公開は手動の前提）"}
          </span>
        </div>
        <p className="text-xs text-muted">
          公開を承認すると、LPがこのURLの下に「/p案件番号」で公開されます。訪問と登録の数は5分ごとに自動で取り込みます。
          接続には <code>.env.local</code> に SUPABASE_URL と SUPABASE_SERVICE_ROLE_KEY が必要です（手順は docs/SETUP-LP.md）。
        </p>
        <Field label="LPサイトのURL（独自ドメイン）">
          <input
            type="url"
            placeholder="https://example.com"
            value={v.lpBaseUrl}
            onChange={(e) => set("lpBaseUrl", e.target.value)}
            className="block w-full max-w-md rounded-lg border border-line bg-surface px-2 py-1"
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="運営者名（屋号）" note="撤退したときに、登録者へ送るメールの差出人に使います。">
            <input value={v.operatorName} onChange={(e) => set("operatorName", e.target.value)} maxLength={60} className="block w-full rounded-lg border border-line bg-surface px-2 py-1" />
          </Field>
          <div className="space-y-1 rounded-lg bg-surface-2 p-3 sm:col-span-2">
            <div className="text-sm font-medium">データベースのバックアップ</div>
            <p className="text-xs text-muted">毎日1回、データベースと同じ場所に日付つきの写しを取って14日分残し、Supabase の非公開の保存領域（db-backups）にも圧縮して送って30日分残します。外部への保存に失敗すると、エラーの通知が届きます。戻すときは、保存領域から戻したい日の .gz を取り出して展開し、サーバーを止めてデータベースのファイルと置き換えます。</p>
            {backups ? (
              <>
                <p className="text-xs">{backups.files.length ? `最近の写し: ${backups.files.join("・")}` : "まだ写しはありません（次の自動の確認で取ります）"}</p>
                <p className="text-xs">{backups.offsite ? `最新の外部保存: ${backups.offsite.file}（${new Date(backups.offsite.at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}）` : publishing ? "外部にはまだ保存していません（次の自動の確認で送ります）" : "Supabase が設定されていないため、外部には保存していません"}</p>
              </>
            ) : <p className="text-xs">写しの状況は、運営者だけに表示しています。</p>}
          </div>
          <div className="space-y-2 rounded-lg bg-surface-2 p-3 sm:col-span-2">
            <div className="text-sm font-medium">スマホへの1日のまとめ</div>
            <p className="text-xs text-muted">
              {notifyReady ? "✓ 送り先が入っています。" : "送り先が入っていないため、送られません（.env.local に NOTIFY_WEBHOOK_URL を入れて、サーバーを再起動してください。手順は docs/SETUP-NOTIFY.md）。"}
              毎日、日付が変わったあと（0時すぎ）に前の日の日報を書いて、その日の新しい案件・公開・判断・投稿・失敗・あなたの確認待ち・費用と一緒に送ります。
            </p>
            <div className="flex flex-wrap items-end gap-3">
              <TestNotify disabled={!notifyReady} />
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={v.notifyLive} onChange={(e) => set("notifyLive", e.target.checked)} />
              <span>
                その場の通知（AIが何かを終えたときに、同じ送り先へすぐ送る）
                <span className="block text-xs text-muted">短い間に続いたものは、まとめて1回で送ります。あなたが自分で操作したことは送りません。</span>
              </span>
            </label>
            {v.notifyLive && (
              <div className="grid gap-1 pl-6 text-sm sm:grid-cols-2">
                {Object.entries(NOTIFY_KINDS).map(([k, label]) => (
                  <label key={k} className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={!v.notifyOff.split(",").includes(k)}
                      onChange={(e) => {
                        const list = v.notifyOff.split(",").map((y) => y.trim()).filter((y) => y && y !== k);
                        set("notifyOff", (e.target.checked ? list : [...list, k]).join(","));
                      }}
                    />
                    <span className="text-xs">{label}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
          <Field label="問い合わせ先のメールアドレス" note="同じく、登録者へ送るメールに載せます（プライバシーポリシーの連絡先と同じものがおすすめ）。">
            <input type="email" value={v.contactEmail} onChange={(e) => set("contactEmail", e.target.value)} className="block w-full rounded-lg border border-line bg-surface px-2 py-1" />
          </Field>
        </div>
        {initial.lpBaseUrl && (
          <div className="rounded-lg bg-surface-2 p-3 text-sm">
            <div className="font-medium">自分の訪問を数えないようにする</div>
            <p className="mt-1 text-xs text-ink-2">
              確認のために自分でLPを開くと、訪問として数えられてしまいます。使っているブラウザごとに（PC・スマホそれぞれで）、下のリンクを一度開いてください。
              以後そのブラウザでは、訪問・ツールの利用・シェア・登録・GA のどれにも数えません（LPの上に黒い帯が出ます）。元に戻すには <code>?me=0</code> を付けて開きます。
            </p>
            <a href={`${initial.lpBaseUrl.replace(/\/+$/, "")}/?me=1`} target="_blank" rel="noreferrer" className="mt-2 inline-block text-sm text-accent underline">
              このブラウザを数えないようにする ↗
            </a>
          </div>
        )}
      </section>

      <section className="card space-y-3 p-4">
        <div>
          <h2 className="font-bold">SNSと毎日の計画</h2>
          <p className="text-xs text-muted">SNSへの自動投稿と、AIが毎朝決める「今日の計画」の設定です。計画の中身と、これまでの達成度は<a href="/plan" className="underline">毎日の計画</a>の画面で見られます（オフィスのホワイトボードからも開けます）。</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="LP・ツールを紹介する X のアカウント" note="「SNSで広める」の欄に、どのアカウントで投稿するかを表示します（@なしで入力）。">
            <input value={v.snsAccount} onChange={(e) => set("snsAccount", e.target.value)} maxLength={16} placeholder="hitoride_app" className="block w-full rounded-lg border border-line bg-surface px-2 py-1" />
          </Field>
          <div className="space-y-2 sm:col-span-2">
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={v.autoPost} disabled={!snsReady.some((x) => x.ok)} onChange={(e) => set("autoPost", e.target.checked)} />
              <span>
                公開中の案件を、AIがSNSに自動で投稿する
                <span className="block text-xs text-muted">
                  使える場所: {snsReady.map((x) => `${x.label} ${x.ok ? "✓" : "—（キー未設定）"}`).join("　")}（キーの入れ方は docs/SETUP-SNS.md）。
                  日本時間の8〜22時に、場所ごとに間隔をあけて投稿します。1つの案件は20時間に1回まで。返信・フォロー・いいねなど、他人への働きかけはしません。
                  X はリンク付きの投稿が1件 約30円（$0.20）かかり、AIの月の予算に含めて数えます。Threads と Bluesky は無料です。公開したときは、各場所に1件ずつすぐ出します。X は、企画で決めた最初の届け方に画像・動画とあれば、自動では出さず、提案箱で運営者に画像・動画を付けた投稿を頼みます（済み・見送りにするまで、その案件の X の自動の宣伝は止めます）。自動で投稿するアカウントには、各サービスで「自動化されたアカウント」のラベルを付けてください。
                </span>
              </span>
            </label>
            {v.autoPost && (
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-1" checked={v.promoLaunchOnly} onChange={(e) => set("promoLaunchOnly", e.target.checked)} />
                <span>
                  宣伝は、作品を公開したときだけにする
                  <span className="block text-xs text-muted">公開したときの1件（X は遊ぶ様子の動画付き）だけを出し、そのあとの宣伝（毎日の計画の宣伝・決まった間隔の宣伝・眠っている作品の枠・大きめの更新のお知らせ）は出しません。タイムラインが作品の一覧のように見えます。運営者が手で頼む宣伝は止めません。</span>
                </span>
              </label>
            )}
            {v.autoPost && (
              <div className="space-y-1 rounded-lg bg-surface-2 p-3">
                <div className="text-sm font-medium">場所ごとに投稿する種類</div>
                <p className="text-xs text-muted">チェックを外した種類は、その場所には投稿しません（毎日の計画にも入りません）。費用のわりに効いていない場所だけ止める、といった使い方ができます。</p>
                <table className="text-sm">
                  <tbody>
                    {snsReady.filter((x) => x.ok).map((x) => {
                      const toggle = (k: "promoOff" | "plainOff", on: boolean) => {
                        const list = v[k].split(",").map((y) => y.trim()).filter((y) => y && y !== x.key);
                        set(k, (on ? list : [...list, x.key]).join(","));
                      };
                      return (
                        <tr key={x.key}>
                          <td className="py-1 pr-4 font-medium">{x.label}</td>
                          <td className="py-1 pr-4">
                            <label className="inline-flex items-center gap-1">
                              <input type="checkbox" checked={!v.promoOff.split(",").includes(x.key)} onChange={(e) => toggle("promoOff", e.target.checked)} />
                              宣伝の投稿<span className="text-xs text-muted">（1件 約{x.promoYen}円）</span>
                            </label>
                          </td>
                          <td className="py-1">
                            <label className="inline-flex items-center gap-1">
                              <input type="checkbox" checked={!v.plainOff.split(",").includes(x.key)} onChange={(e) => toggle("plainOff", e.target.checked)} />
                              普通の投稿<span className="text-xs text-muted">（1件 約{x.plainYen}円）</span>
                            </label>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {snsReady.some((x) => x.key === "x" && x.ok) && v.promoOff.split(",").includes("x") && (
                  <label className="flex items-start gap-2 pt-1 text-sm">
                    <input type="checkbox" className="mt-1" checked={v.xPlayPromo} onChange={(e) => set("xPlayPromo", e.target.checked)} />
                    <span>
                      X の宣伝を、遊ぶツールに限って再開してよい
                      <span className="block text-xs text-muted">X の宣伝は止めたまま、ねらいが「広がる」「また来てもらう」のツールだけ、毎日の計画が直近7日で3件まで X に宣伝できます。オンにして14日たつと、週の定例会議に場所ごとの利用数を出して、続けるか止めるかを決めます。</span>
                    </span>
                  </label>
                )}
              </div>
            )}
            {v.autoPost && !v.dailyPlan && (
              <Field label="自動投稿の上限（場所ごと・直近24時間）" note="">
                <input type="number" min={1} max={10} {...num("autoPostPerDay")} className={input} />
              </Field>
            )}
          </div>
          <div className="space-y-2 sm:col-span-2">
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={v.dailyPlan} onChange={(e) => set("dailyPlan", e.target.checked)} />
              <span>
                毎日の計画（AIが毎朝、全案件を振り返って今日やることを決め、自動で動く）
                <span className="block text-xs text-muted">
                  今のネック（届かない・使われない など）を1つ決めて、宣伝の投稿・宣伝ではない普通の投稿・ページを直す（1日1件まで）・新しい案件づくりを休む、などを決めます。投稿の回数・時刻・場所・切り口もAIが決めます（自動投稿がオンのときだけ投稿します）。
                  計画を作るのは1日1回で約20〜35円（ほかの2社が先に意見を出し、担当がそれを読んで書く朝会）、普通の投稿は X で1件 約2円です。計画がある日は、上の「決まった間隔での自動投稿」は止まり、計画に任せます。結果は「毎日の計画」の画面で見られます。
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={v.dailyReport} onChange={(e) => set("dailyReport", e.target.checked)} />
              <span>
                毎日の日報（0時すぎに、前の日の結果を書く）
                <span className="block text-xs text-muted">1日 約10〜20円です。「日報とつぶやき」の画面で見られます。</span>
              </span>
            </label>
            {v.dailyPlan && (
              <Field label="投稿の安全装置（場所ごと・直近24時間）" note="AIの目標ではなく、不具合や行き過ぎを止めるための値です。宣伝と普通の投稿の合計で数えます。届いた日は、処理ログに記録します。">
                <input type="number" min={1} max={50} {...num("postSafetyPerDay")} className={input} />
              </Field>
            )}
          </div>
        </div>
      </section>

      <section className="card space-y-3 p-4">
        <h2 className="font-bold">実験の公開ページ</h2>
        <p className="text-xs text-muted">
          実験の様子（数字・公開した案件・AIどうしの採点・実験メモ・週のまとめ）を、パスワードなしで見られるページとして出します。発信するときのリンク先に使えます。
          まだ公開していないアイデアや承認待ちの中身は載せません。実験メモは「公開ページに載せる」を付けたものだけ載せます。
        </p>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={v.showcaseEnabled} onChange={(e) => set("showcaseEnabled", e.target.checked)} />
          公開ページを出す（<a href="/showcase" target="_blank" className="text-accent underline">/showcase</a>）
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={v.showcaseShowLinks} onChange={(e) => set("showcaseShowLinks", e.target.checked)} />
          <span>
            案件のLP・ツールへのリンクを載せる
            <span className="block text-xs text-muted">載せると、公開ページを見た人がLPに来られます。そのかわり、LPの屋号（{initial.lpBaseUrl || "LPサイト"}）とこの実験が結びつきます。</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={v.showcaseVoices} onChange={(e) => set("showcaseVoices", e.target.checked)} />
          <span>
            社員の声（AIのひとこと）を載せる
            <span className="block text-xs text-muted">最新の12件を載せます。案件の名前も一緒に出ます。</span>
          </span>
        </label>
      </section>

      <section className="card space-y-4 p-4">
        <h2 className="font-bold">AI費用の予算</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="月間のAI費用の上限（円）" note="製品ループとテストの合計。超えるとAIの呼び出しが止まります。">
            <input type="number" min={0} {...num("monthlyBudgetJpy")} className={input} />
          </Field>
          <Field label="為替レート（1ドル = 円）">
            <input type="number" min={1} step="0.1" {...num("usdJpy")} className={input} />
          </Field>
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={v.budgetAutopilot} onChange={(e) => set("budgetAutopilot", e.target.checked)} />
          <span>
            予算の自動運転（いまは「{v.budgetAutopilot ? AUTOPILOT_LABEL[autopilotNow] ?? "ふつう" : "オフ"}」）
            <span className="block text-xs text-muted">月末の見込みが上限を超えそうなら「控えめ」（じっくり案件は週1件まで・公開のときの動画を止める）、2割以上超えそうなとき、または予算のうち新しく作る分（85%）を使い切ったときは「節約」（「広がる」は1日1件まで・イラスト・動画・じっくり案件を止める）にします。月の初めの2日は、見込みがぶれやすいので「ふつう」のままです（使い切ったときは除く）。この画面の値より増やすことはありません。アイデアの数は絞りません（減らしても、費用はほとんど変わらないため）。新しく作る案件の数は、オフでも予算のペースで決まります。</span>
          </span>
        </label>
      </section>

      {/* 保存は画面の下に固定する（設定は長く、上の項目を変えてから保存まで2000pxほど下りる必要があった） */}
      <div className="sticky bottom-0 z-10 -mx-4 flex items-center gap-3 border-t border-line bg-bg/95 px-4 py-3 backdrop-blur lg:-mx-6 lg:px-6">
        <button onClick={save} className="rounded-lg bg-accent px-3 py-2 text-sm font-medium text-accent-ink">保存</button>
        <span className="text-sm text-ink-2" aria-live="polite">{dirty ? "保存していない変更があります" : msg}</span>
      </div>
    </div>
  );
}

function Field({ label, note, children }: { label: string; note?: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1 text-sm">
      <span className="block text-xs text-ink-2">{label}</span>
      {children}
      {note && <span className="block text-xs text-muted">{note}</span>}
    </label>
  );
}

// 1日のまとめを、今すぐ試しに送る
function TestNotify({ disabled }: { disabled: boolean }) {
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <div className="flex items-center gap-2 text-xs">
      <button
        type="button"
        disabled={disabled}
        className="rounded-lg border border-line px-3 py-1 disabled:opacity-50"
        onClick={async () => {
          setMsg("送っています…");
          const res = await fetch("/api/notify", { method: "POST" }).catch(() => null);
          const data = res ? await res.json().catch(() => ({})) : {};
          setMsg(res?.ok ? "送りました。スマホを確認してください" : (data.error ?? "送れませんでした"));
        }}
      >
        今すぐ試しに送る
      </button>
      {msg && <span className="text-ink-2">{msg}</span>}
    </div>
  );
}
