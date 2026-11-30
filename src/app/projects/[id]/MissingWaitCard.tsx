import type { ProjectRow } from "@/lib/db";
import { MISSING_EXPIRE_DAYS, missingDaysLeft, missingLinksView, needsHumanWork, projectMissing, type MissingLinkView } from "@/lib/missingWait";
import { MissingWorkDone } from "./MissingWorkDone";

// 仕組み待ちの案件（今ない仕組みが要る、アイデアの実験枠の案）の、足りない仕組みと提案箱の提案（docs/design-idea-free.md の第3段・第4段）
// マージのあとに運営者の作業が要るものだけ、「作業を終えた」のボタンを出す
const STATUS: Record<string, string> = { open: "返事待ち", done: "済み", declined: "見送り" };
const proposal = (l: MissingLinkView) => <>提案箱 <a href="/proposals" className="text-accent underline" data-demo-ok>#{l.proposalId}</a>（{STATUS[l.proposalStatus ?? ""] ?? l.proposalStatus ?? "—"}）</>;
function state(l: MissingLinkView) {
  if (l.done) return <>できた{l.pr ? `（PR #${l.pr}）` : ""}</>;
  if (l.pr && l.work) return <>PR #{l.pr} はマージ済み。マージのあとの運営者の作業待ち</>;
  if (l.pr) return <>PR #{l.pr} はマージ済み（新しい版が出るのを待っています）</>;
  if (!l.proposalId) return <>提案を作れなかった（提案箱で確かめてください）</>;
  if (l.human && l.proposalTarget === "human" && l.prepareError) return <>用意済み・作る提案を提案箱に入れられませんでした（1時間ごとに入れ直します。{proposal(l)}）</>;
  if (l.human && l.proposalTarget === "human") return <>運営者の用意待ち・{proposal(l)}</>;
  return <>{l.human && l.prepared ? "用意済み・" : ""}{proposal(l)}</>;
}

export function MissingWaitCard({ project, owner }: { project: Pick<ProjectRow, "id" | "missing" | "missing_since" | "missing_done_at" | "stage">; owner: boolean }) {
  const links = missingLinksView(project.id);
  // 提案箱とのつながりが1件もないとき（保存の途中で止まったなど）も、作り始めずに止めているので、足りない仕組みと、そのことを出す（PR #259 の ai-review の指摘）
  const unlinked = links.length ? [] : projectMissing(project);
  if (!links.length && !unlinked.length) return null;
  const left = missingDaysLeft(project);
  const ready = !!project.missing_done_at;
  return (
    <div className="card space-y-2 p-4">
      <h2 className="font-bold">{ready ? "足りなかった仕組み" : "仕組み待ち"}</h2>
      <p className="text-sm text-ink-2">
        {ready
          ? `アイデアの実験枠の案で、今の仕組みになかったものが、全部できました。その仕組みを「作るのに要るもの」に置き換えて、人の作業待ちに${project.stage === "idea" ? "移しています" : "移しました"}。`
          : <>アイデアの実験枠の案で、今の仕組みにないものが要るため、作り始める前に止めています。足りない仕組みは提案箱の提案で作り、その提案から作られた PR は、自動ではマージされず、運営者に回ります。足りない仕組みが全部できるまで、作り始めません。{MISSING_EXPIRE_DAYS}日たっても全部できなければ見送ります{left !== null ? `（あと${left}日）` : ""}。</>}
      </p>
      {unlinked.length ? (
        <>
          <p className="text-sm" style={{ color: "var(--warning)" }}>提案箱とのつながりを確かめられません（提案を入れる途中で止まった可能性があります）。提案箱に同じ仕組みの提案があるか、確かめてください。</p>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {unlinked.map((m, i) => (
              <li key={i}>
                <span className="font-medium">{m.what}</span>
                {needsHumanWork(m) ? <span className="ml-1 text-xs" style={{ color: "var(--warning)" }}>（人の作業が要る: {m.human}）</span> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {links.length ? <ul className="list-disc space-y-1 pl-5 text-sm">
        {links.map((l) => (
          <li key={l.idx}>
            <span className="font-medium">{l.what}</span>
            {l.human ? <span className="ml-1 text-xs" style={{ color: "var(--warning)" }}>（人の作業が要る）</span> : null}
            <span className="ml-1 text-xs text-ink-2">{state(l)}</span>
            {owner && !l.done && l.pr && l.work ? <MissingWorkDone projectId={project.id} idx={l.idx} pr={l.pr} /> : null}
          </li>
        ))}
      </ul> : null}
    </div>
  );
}
