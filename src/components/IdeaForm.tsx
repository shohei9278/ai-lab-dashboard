"use client";

import { useState } from "react";
import { ActionButton, BusyNote, useLoopAction } from "./LoopAction";
import { useIdeaBusy } from "./useIdeaBusy";
import { AIMS, AIM_KEYS, GENRES, IDEA_MECHANISMS as MECHANISM_LABEL, IDEA_MECHANISM_KEYS, type Aim, type IdeaMechanism } from "@/lib/aims";

// blocked: 新しい案件を作れない理由。あるときは、会議と採点だけ行い案件にしない。採点した案は取り置き、枠が空いたら選び直す（selectRoutine.ts の holdSelectJob）
// allDeep: ツールを全部じっくり案件として作るとき（loop.ts の allToolsDeep）。「ふつう／じっくり案件だけ」の切り替えを出さない
// （ふつうで出しても、ツールの案は全部じっくり案件になるので、切り替えの意味が分かりにくい。11/28 に運営者が言った）
// priority: 今日の朝会が今のネックから決めた、次のアイデア出しで絞るねらい（plan.ts の planIdeaAim）。おまかせのときに、どのねらいで出すかを出す（12/2 に運営者が決めた。12/12 に、優先から絞るに変えた）
// perModel: 設定の「1社あたりのアイデア数」。1社が考える数は、これと案件にする数の大きいほう（2件より少なくはしない。loop.ts の manualIdeaCount）
export function IdeaForm({ authors, blocked, allDeep = false, priority = null, perModel = 2 }: { authors: string[]; blocked: string | null; allDeep?: boolean; priority?: { aim: Aim; why: string } | null; perModel?: number }) {
  const { run, busy, error } = useLoopAction();
  const [theme, setTheme] = useState("");
  // 案件にする数。考える数とは分けて選ぶ（前は同じ欄で、たくさん考えさせると、その数だけ案件ができていた。12/12 に運営者が気づいた）
  const [count, setCount] = useState(1);
  // じっくり案件だけ: ふつうのツールの制限を外して作り込む案だけを出させる（費用が高く、データが要る案は人が確かめるので、件数は2件まで）
  const [deepPick, setDeep] = useState(false);
  // 使う仕組み: 空ならおまかせ。選ぶと、どの案もその仕組みを要るものに書いた、じっくり案件で出す（11/29 に運営者が決めた。1件ずつ公開まで通して確かめるため）
  const [mechanism, setMechanism] = useState<"" | IdeaMechanism>("");
  const deep = (deepPick || !!mechanism) && !allDeep;
  const deepLike = deep || (allDeep && !!mechanism);
  const n = deep || mechanism ? Math.min(count, 2) : count;
  // ねらい: 空ならおまかせ（設定の配分で案を出し、点の高い順に案件にする。朝会がねらいを決めた日は、そのねらいの案だけを出す）。
  // じっくり案件はツールだけなので、需要を確かめる（事前登録LP）は選べない
  const [aim, setAim] = useState<Aim | "">("");
  const aimNow = deepLike && aim && AIMS[aim].kind !== "tool" ? "" : aim;
  // おまかせで実際に絞るねらい: じっくり案件だけ・使う仕組みを選んだときはツールのねらいだけなので、需要を確かめる（事前登録LP）には絞らない
  // （いま作れないねらいは、ページの側で外してから渡している。loop.ts の ideaPriorityNow。PR #281 の ai-review の指摘）
  const priorityNow = priority && (!deepLike || AIMS[priority.aim].kind === "tool") ? priority : null;
  // ジャンル: 空なら設定の画面のジャンル（おまかせ）。選んだときは、この1回だけに使い、設定は変えない（11/27 に運営者が決めた）
  const [genre, setGenre] = useState("");
  // 枠: おまかせ（全体の1割になるように実験枠を混ぜる）か、実験枠だけ（その回の案を全部、実験枠で出す。ジャンルは実験枠が選ぶので使わない。docs/design-idea-free.md の 5）
  const [exploreOnly, setExploreOnly] = useState(false);
  const ideaBusy = useIdeaBusy();
  // 受け付けたら、会議は裏で進む（ライブで見られる）
  const [accepted, setAccepted] = useState(false);

  return (
    <div className="card space-y-3 p-4">
      <div>
        <h2 className="font-bold">AIにアイデアを出させる</h2>
        <p className="text-xs text-muted">
          テーマを入れると {authors.join("・")} がそれぞれ{Math.max(2, perModel, n)}件ずつ考え、作者を伏せて採点し合い、点数の高い{n}件を案件にします（空欄ならおまかせ）。過去の教訓も踏まえます。ジャンルを選ぶと、この1回だけそのジャンルで考えます（設定の画面のジャンルは変わりません）。1回あたり十数円です。
        </p>
        {allDeep ? (
          <p className="mt-1 text-xs text-ink-2">ツールの案は全部じっくり案件として、AIが作り込む所を書いた設計書を書き、クラウドの Claude Code（ルーティン）が作ります。</p>
        ) : (
        <div className="mt-2 inline-flex rounded-lg border border-line p-0.5 text-xs" role="radiogroup" aria-label="出させる案の種類">
          {([[false, "ふつう"], [true, "じっくり案件だけ"]] as const).map(([v, label]) => (
            <button
              key={label}
              type="button"
              data-demo-ok
              role="radio"
              aria-checked={deep === v}
              onClick={() => setDeep(v)}
              className={`rounded-md px-2.5 py-1 ${deep === v ? "bg-accent text-accent-ink" : "text-ink-2"}`}
            >
              {label}
            </button>
          ))}
        </div>
        )}
        {deep && (
          <p className="mt-1 text-xs text-ink-2">
            ふつうのツールの制限（40,000文字まで・データは代表的なものだけ・フォントなし）を外して作り込む案だけを出させます。AIが設計書を書いて判断待ち（開発）に出すので、依頼文を Claude Code に貼って作り、できたツールのHTMLを入れてください。大きなデータ（数百〜2,500件の一覧）が要る案は、先にAIがデータを下書きし、あなたが確かめます。手で頼んだ分は、週の上限や開発待ちの上限が埋まっていても作ります（数には入ります）。
          </p>
        )}
        {mechanism && (
          <p className="mt-1 text-xs text-ink-2">
            どの案も「{MECHANISM_LABEL[mechanism]}」を使う、じっくり案件で出させます（使わない案は捨てます）。{mechanism === "api" ? "案件は人の作業待ちで止まるので、API の決まりを読んで承認してから「済み」にすると作り始めます。" : "要るものが保存の場所・その場でAI・URLで呼び出せる記録だけなら、案件は止まらずに作り始め、公開の前に、何を保存するか・AIへの指示などを人が確かめます（外部のAPI・素材なども要る案は、人の作業待ちで止まります）。"}自動のアイデア出しには効きません。
          </p>
        )}
        {exploreOnly && (
          <p className="mt-1 text-xs text-ink-2">
            その回の案を全部、実験枠で出させます。これまでの数字・効いた手・人気のジャンルを渡さず、まだ作ったことのないジャンルや形で考えさせます。今の仕組みにないものが要る案も出ます（その案は、仕組み待ちができるまで案件にせず、候補として残します）。ジャンルは実験枠が選ぶので、選べません。
          </p>
        )}
        {blocked && <p className="mt-1 text-xs text-ink-2">いまは{blocked}。押すと会議と採点だけ行い、すぐには案件にしません。採点した案は取り置き、3日のうちに枠が空いたら、アイデア出しをやり直さずにこの案から選び直します（新しく出すと、前に取り置いた案は置き換わります）。</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <input
          value={theme}
          onChange={(e) => setTheme(e.target.value)}
          maxLength={200}
          placeholder="例: 小さな飲食店の業務効率化"
          // 最低限の幅を持たせる（ホームのライブの欄のように狭い所では、潰れずに件数とボタンが次の行に回る）
          className="min-w-[12rem] flex-1 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm"
        />
        <select
          value={aimNow}
          onChange={(e) => setAim(e.target.value as Aim | "")}
          className="rounded-lg border border-line bg-surface px-2 py-1.5 text-sm"
          aria-label="ねらい"
        >
          <option value="">{priorityNow ? `ねらい: おまかせ（今は「${AIMS[priorityNow.aim].label}」に絞る）` : "ねらい: おまかせ（絞らない）"}</option>
          {AIM_KEYS.filter((a) => !deepLike || AIMS[a].kind === "tool").map((a) => <option key={a} value={a}>ねらい: {AIMS[a].label}</option>)}
        </select>
        <select
          value={mechanism}
          onChange={(e) => setMechanism(e.target.value as "" | IdeaMechanism)}
          className="rounded-lg border border-line bg-surface px-2 py-1.5 text-sm"
          aria-label="使う仕組み"
        >
          <option value="">使う仕組み: おまかせ</option>
          {IDEA_MECHANISM_KEYS.map((m) => <option key={m} value={m}>使う仕組み: {MECHANISM_LABEL[m]}</option>)}
        </select>
        <select
          value={exploreOnly ? "explore" : ""}
          onChange={(e) => { const v = e.target.value === "explore"; setExploreOnly(v); if (v) setGenre(""); }}
          className="rounded-lg border border-line bg-surface px-2 py-1.5 text-sm"
          aria-label="枠"
        >
          <option value="">枠: おまかせ</option>
          <option value="explore">枠: 実験枠だけ</option>
        </select>
        <select
          value={genre}
          disabled={exploreOnly}
          onChange={(e) => setGenre(e.target.value)}
          className="rounded-lg border border-line bg-surface px-2 py-1.5 text-sm disabled:opacity-50"
          aria-label="ジャンル（この1回だけ）"
        >
          <option value="">ジャンル: 設定どおり</option>
          {GENRES.map((g) => <option key={g} value={g}>ジャンル: {g}</option>)}
        </select>
        <select
          value={n}
          onChange={(e) => setCount(Number(e.target.value))}
          className="rounded-lg border border-line bg-surface px-2 py-1.5 text-sm"
          aria-label="案件にする数"
        >
          {(deep || mechanism ? [1, 2] : [1, 2, 3, 4, 5]).map((x) => <option key={x} value={x}>案件にする数: {x}件</option>)}
        </select>
        <ActionButton
          variant="primary"
          disabled={!!busy || !!ideaBusy}
          onClick={async () => {
            setAccepted(false);
            if (await run("受け付けています…", { action: "ideas", theme, count: n, deep, ...(aimNow ? { aim: aimNow } : {}), ...(genre && !exploreOnly ? { genre } : {}), ...(mechanism ? { mechanism } : {}), ...(exploreOnly ? { explore: true } : {}) })) {
              setTheme("");
              // ジャンルはこの1回だけなので、受け付けたら「設定どおり」に戻す（失敗したときは、選び直さずにもう一度押せるよう残す。PR #223 の ai-review の指摘）
              setGenre("");
              setMechanism("");
              setExploreOnly(false);
              setAccepted(true);
            }
          }}
        >
          アイデアを出す
        </ActionButton>
      </div>
      {/* おまかせのときに、何が多くなるか（12/2 に運営者が決めた。案件にする案は、ねらいの配分ではなく点の高い順に選ぶ） */}
      {!aimNow && (
        <p className="text-xs text-ink-2">
          {/* 案件を作れない間は、会議と採点だけなので、案件の選び方は書かない（PR #281 の ai-review の指摘） */}
          {blocked ? (
            `今は案件を作れないので、おまかせでも案を出して採点し、取り置きます（枠が空いたら、この案から選び直します）。${priorityNow ? `案は、今日の朝会が決めた「${AIMS[priorityNow.aim].label}」だけを各社が出します。` : ""}`
          ) : priorityNow ? (
            <>
              おまかせでは、今日の朝会が今のネックから決めた<b>「{AIMS[priorityNow.aim].label}」</b>に絞ります。各社がこのねらいの案だけを出し（実験枠の案を除く）、点の高い順に案件にします。
              <span className="text-muted">　理由: {priorityNow.why}</span>
            </>
          ) : priority ? (
            `今日の朝会は「${AIMS[priority.aim].label}」に絞ると決めていますが、じっくり案件はツールだけなので作れません。絞らずに、点の高い順に案件にします。`
          ) : (
            "おまかせでは、今日は絞るねらいがありません（朝会が決めていないか、今は作れないねらい）。設定のねらいの配分で案を出し、点の高い順に案件にします。"
          )}
        </p>
      )}
      {accepted && !busy && (
        <p className="text-sm text-ink-2" role="status">
          受け付けました。3社のアイデア会議は裏で進みます（その日まだなら、先にXの話題の投稿も検索するので、数分かかることがあります）。進み具合はホームのライブで見られ、{blocked ? "今回はすぐには案件にせず、採点した案を取り置きます（枠が空いたら、この案から選び直します）" : "終わると案件の一覧に出ます"}。
        </p>
      )}
      {ideaBusy && !busy && <p className="text-xs text-muted">いま「{ideaBusy}」が動いています。終わると押せるようになります。</p>}
      <BusyNote busy={busy} error={error} />
    </div>
  );
}
