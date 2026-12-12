import { jstDateTime } from "@/lib/format";
import { FORM_DAYS, FORM_EVERY_DAYS, FORM_LIKES, FORM_MIN_POSTS, FORM_PEOPLE, FORM_RECENT_DAYS, FORM_RECENT_PEOPLE, FORM_USE_DAYS, FORM_USE_MAX, FORM_WORKS, countedForms, formSpeed, formUseStats, latestForms, type FormUse } from "@/lib/viralForms";

// いま広がっている型（12/11 に運営者が決めた。viralForms.ts）
// 型に分けるのは AI、数えるのはコード。AI の出力なので、運営者だけに見せる（呼ぶ側で分ける）
export function FormCard() {
  const last = latestForms();
  const forms = countedForms();
  const hot = forms.filter((f) => f.spreading);
  // どの案がどの型を使ったか（12/12 に運営者が決めた）
  const use = formUseStats();
  // 使った案がある型は、広がっていなくても、投稿が数えられなくなっても出す（PR #397 の ai-review の指摘）
  const rest = forms.filter((f) => !f.spreading && (f.people > 0 || use.byName.has(f.name)));
  const formUseText = (u: FormUse) => `${u.ideas}件・選ばれた${u.picked}件${u.avg !== null ? `・3社の採点の平均${u.avg.toFixed(1)}点` : ""}`;
  return (
    <section className="card space-y-3 p-4">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <h2 className="font-bold">いま広がっている型</h2>
        <span className="text-xs text-muted">{last ? `${jstDateTime(`${last.at.replace(" ", "T")}Z`)} のまとめ` : "まだまとめていません"}</span>
      </div>
      <p className="text-xs text-muted">
        同じ遊び方・使い方を、題材を替えて何人もが作っているものです。{FORM_EVERY_DAYS}日に1回、AIが話題の投稿を型に分け、直近{FORM_DAYS}日のいいね{FORM_LIKES.toLocaleString("ja-JP")}以上の投稿を数えて、{FORM_PEOPLE}人以上・作品{FORM_WORKS}つ以上で、最近{FORM_RECENT_DAYS}日にも{FORM_RECENT_PEOPLE}人以上が伸ばしたものを、最近の人数が多い順に{FORM_USE_MAX}つまでアイデア出しに参考として渡します。
        {!last && ` 話題の投稿が${FORM_MIN_POSTS}件以上あると、まとめ始めます。`}
      </p>
      {last && !forms.length && <p className="text-sm text-ink-2">型は見つかっていません（{FORM_USE_DAYS}日より前のまとめは使いません）。</p>}
      {forms.length > 0 && !hot.length && <p className="text-sm text-ink-2">いま広がっている型はありません。</p>}
      {hot.length > 0 && (
        <ol className="space-y-2 text-sm">
          {hot.map((f, i) => (
            <li key={f.name} className="rounded-lg border border-line p-2">
              <p className="font-medium">{i + 1}. {f.name}{i >= FORM_USE_MAX && <span className="text-xs font-normal text-muted">（渡していません）</span>}</p>
              <p className="text-xs text-ink-2">{f.how}</p>
              {f.why && <p className="text-xs text-ink-2">受けている所: {f.why}</p>}
              {(i < FORM_USE_MAX || use.byName.has(f.name)) && <p className="num text-xs text-ink-2">このまとめの型を使った案: {use.byName.get(f.name)?.ideas ?? 0}件・選ばれた{use.byName.get(f.name)?.picked ?? 0}件</p>}
              <p className="num text-xs text-ink-2">{formSpeed(f)}・作品{f.workCount}つ・いちばん伸びたものはいいね{f.maxLikes.toLocaleString("ja-JP")}・最新は{f.latest}</p>
              <p className="flex flex-wrap gap-x-3 text-xs">
                {f.posts.slice(0, 5).map((p) => (
                  <a key={p.id} href={p.url} target="_blank" rel="noreferrer" className="num text-accent underline">{p.date}・いいね{p.likes.toLocaleString("ja-JP")} ↗</a>
                ))}
              </p>
            </li>
          ))}
        </ol>
      )}
      {use.used.ideas + use.unused.ideas > 0 && (
        <p className="num text-xs text-ink-2">型を渡した回の案（これまでのまとめも含む）: 型を使った案 {formUseText(use.used)} / 使わなかった案 {formUseText(use.unused)}</p>
      )}
      {rest.length > 0 && <p className="text-xs text-muted">広がっていない型（止まったものも含む）: {rest.map((f) => `${f.name}（${f.people}人・最新${f.latest}${use.byName.get(f.name)?.ideas ? `・使った案${use.byName.get(f.name)!.ideas}件・選ばれた${use.byName.get(f.name)!.picked}件` : ""}）`).join("・")}</p>}
    </section>
  );
}
