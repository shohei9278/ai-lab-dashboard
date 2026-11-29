import { missingLinksView } from "@/lib/missingWait";

// 仕組み待ちの案件（今ない仕組みが要る、アイデアの実験枠の案）の、足りない仕組みと提案箱の提案（docs/design-idea-free.md の第3段）
// 見るだけ（ボタンはない）。仕組みができたら進めるのは第4段
const STATUS: Record<string, string> = { open: "返事待ち", done: "済み", declined: "見送り" };
export function MissingWaitCard({ projectId }: { projectId: number }) {
  const links = missingLinksView(projectId);
  if (!links.length) return null;
  return (
    <div className="card space-y-2 p-4">
      <h2 className="font-bold">仕組み待ち</h2>
      <p className="text-sm text-ink-2">
        アイデアの実験枠の案で、今の仕組みにないものが要るため、作り始める前に止めています。足りない仕組みは提案箱に入れてあり、その提案から作られた PR は、自動ではマージされず、運営者に回ります。足りない仕組みが全部できるまで、作り始めません。
      </p>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        {links.map((l, i) => (
          <li key={i}>
            <span className="font-medium">{l.what}</span>
            {l.human ? <span className="ml-1 text-xs" style={{ color: "var(--warning)" }}>（人の作業が要る）</span> : null}
            <span className="ml-1 text-xs text-ink-2">
              {l.done ? "できた" : l.proposalId ? <>提案箱 <a href="/proposals" className="text-accent underline" data-demo-ok>#{l.proposalId}</a>（{STATUS[l.proposalStatus ?? ""] ?? l.proposalStatus ?? "—"}）</> : "提案を作れなかった（提案箱で確かめてください）"}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
