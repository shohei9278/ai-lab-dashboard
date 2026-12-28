"use client";

import Link from "next/link";
import { useState } from "react";
import { ActionButton, BusyNote, useLoopAction } from "@/components/LoopAction";

// 公開の予定（12/29 に運営者が決めた）。これから出る予約を、実際に出る見込みの順に並べ、となりと入れ替える・日付を選ぶ
// 並びを変えた予約は、運営者が決めた予約として固定する（見回りが元に戻さない）
export type QueueRow = { id: number; title: string; at: string; atMs: number; day: string; bookedDay: string; booked: string | null; why: string | null; fixed: boolean; spread: boolean; open19: boolean };
export function PublishQueueCard({ rows }: { rows: QueueRow[] }) {
  const { run, busy, error } = useLoopAction();
  const [editing, setEditing] = useState<number | null>(null);
  const [day, setDay] = useState("");
  const [from, setFrom] = useState(""); // 日付欄を開いたときの予約の日（画面が読み直されても変えない）
  // 日付欄の初期値は画面を作ったときの予約の日（見込みの日ではない）。日付を変えるまで「この日にする」は押せない。開いたあとに見回りが予約を回していても、元の日へ戻して固定しない。サーバーも、いまの予約と同じ日なら断る（手元のレビューの指摘）
  return (
    <section className="card space-y-2 p-4">
      <h2 className="font-bold">公開の予定</h2>
      <p className="text-xs text-ink-2">実際に出る見込みの順です。「広がる」は1日1件、19時に出ます。並びを変えた予約は、あなたが決めた予約として固定し、自動では動かしません。入れ替えは「広がる」の初めての公開どうし（それ以外はそれ以外どうし）です。</p>
      <ul className="divide-y divide-line">
        {rows.map((r) => {
          // 入れ替えは、同じ種類の予約（「広がる」の初めての公開どうし・それ以外どうし）のとなりと
          const same = rows.filter((x) => x.spread === r.spread);
          const k = same.indexOf(r);
          // となり（画面で見ている相手を送り、開いたあとに並びが変わっていたら断ってもらう）。同じ時刻のとなりとは入れ替えない
          // 「広がる」どうしは相手の日の19時にそろえるので、同じ日のとなりとも入れ替えない（サーバーも断る）
          // そろえた19時が画面を作った時点で過ぎているなら、それも押せない（開いたまま19時を過ぎたときは、サーバーが断る）
          const swappable = (o: QueueRow) => (r.spread ? o.day !== r.day && o.open19 && r.open19 : o.atMs !== r.atMs);
          const prev = k > 0 && swappable(same[k - 1]) ? same[k - 1] : null;
          const next = k < same.length - 1 && swappable(same[k + 1]) ? same[k + 1] : null;
          return (
          <li key={r.id} className="space-y-1 py-2">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="num shrink-0 text-sm font-bold">{r.at}</span>
              <Link href={`/projects/${r.id}`} className="min-w-0 flex-1 truncate text-sm text-accent hover:underline">#{r.id} {r.title}</Link>
              <span className="shrink-0 text-xs text-muted">{r.fixed ? "あなたが決めた" : "自動"}</span>
            </div>
            {r.booked && <p className="text-xs text-muted">予約は {r.booked}。{r.why ?? "1日1件の枠"}のため、この日に回る見込み</p>}
            <div className="flex flex-wrap gap-2">
              <ActionButton disabled={!!busy || !prev} onClick={() => { setEditing(null); void run("入れ替えています…", { action: "publish-swap", projectId: r.id, dir: "earlier", other: prev?.id }); }}>1つ前へ</ActionButton>
              <ActionButton disabled={!!busy || !next} onClick={() => { setEditing(null); void run("入れ替えています…", { action: "publish-swap", projectId: r.id, dir: "later", other: next?.id }); }}>1つ後へ</ActionButton>
              <ActionButton disabled={!!busy} onClick={() => { setEditing(editing === r.id ? null : r.id); setDay(r.bookedDay); setFrom(r.bookedDay); }}>日付を選ぶ</ActionButton>
            </div>
            {editing === r.id && (
              <div className="flex flex-wrap items-center gap-2">
                <input type="date" value={day} onChange={(e) => setDay(e.target.value)} className="rounded border border-line bg-surface px-2 py-1 text-sm" aria-label={`#${r.id} の公開の日`} />
                <ActionButton variant="primary" disabled={!!busy || !day || day === from || day === r.bookedDay} onClick={async () => { if (await run("日付を変えています…", { action: "publish-move", projectId: r.id, day })) setEditing(null); }}>この日にする</ActionButton>
              </div>
            )}
          </li>
          );
        })}
      </ul>
      <BusyNote busy={busy} error={error} />
    </section>
  );
}
