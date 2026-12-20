"use client";

import { useState } from "react";
import { Area, AreaChart, Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

const axisTick = { fill: "var(--text-2)", fontSize: 12 };

// 1日の行: 累計（visits・signups）と、その日だけの数（dayVisits・daySignups）
export type TrendRow = { day: string; visits: number; signups: number; dayVisits: number; daySignups: number };

// 登録・利用の推移。「日ごと」（その日の数。棒）と「累計」（面）を切り替える（訪問はツールチップで見られる）
// 日ごとを先に出す（12/20 に運営者が決めた。累計だけだと、どの日に伸びたか・落ちたかが見えにくかった）
export function SignupTrend({ data }: { data: TrendRow[] }) {
  const [mode, setMode] = useState<"day" | "total">("day");
  const tip = ({ active, payload }: { active?: boolean; payload?: readonly { payload?: unknown }[] }) => {
    if (!active || !payload?.length) return null;
    const d = payload[0].payload as TrendRow;
    const day = mode === "day";
    return (
      <div className="rounded-lg border border-line bg-surface px-3 py-2 text-xs shadow-sm">
        <div className="mb-1 font-medium text-ink">{d.day}{day ? " の1日" : " までの累計"}</div>
        <div className="num flex justify-between gap-4 text-ink-2"><span>登録・利用</span><span className="text-ink">{day ? d.daySignups : d.signups}人</span></div>
        <div className="num flex justify-between gap-4 text-ink-2"><span>訪問</span><span className="text-ink">{day ? d.dayVisits : d.visits}人</span></div>
      </div>
    );
  };
  return (
    <div>
      <div className="mb-2 flex gap-2" role="group" aria-label="推移の見方">
        {([["day", "日ごと"], ["total", "累計"]] as const).map(([k, label]) => (
          <button
            key={k}
            type="button"
            aria-pressed={mode === k}
            onClick={() => setMode(k)}
            className={`rounded-full border px-3 py-1 text-xs ${mode === k ? "border-accent bg-accent text-accent-ink" : "border-line hover:bg-surface-2"}`}
          >
            {label}
          </button>
        ))}
      </div>
      <ResponsiveContainer width="100%" height={200}>
        {mode === "day" ? (
          <BarChart data={data} margin={{ left: 0, right: 8, top: 8, bottom: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--grid)" />
            <XAxis dataKey="day" tick={axisTick} stroke="var(--border)" tickLine={false} minTickGap={24} />
            <YAxis allowDecimals={false} tick={axisTick} stroke="var(--border)" tickLine={false} axisLine={false} width={36} />
            <Tooltip cursor={{ fill: "var(--surface-2)" }} content={tip} />
            <Bar dataKey="daySignups" fill="var(--accent)" radius={[4, 4, 0, 0]} />
          </BarChart>
        ) : (
          <AreaChart data={data} margin={{ left: 0, right: 8, top: 8, bottom: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--grid)" />
            <XAxis dataKey="day" tick={axisTick} stroke="var(--border)" tickLine={false} minTickGap={24} />
            <YAxis allowDecimals={false} tick={axisTick} stroke="var(--border)" tickLine={false} axisLine={false} width={36} />
            <Tooltip cursor={{ stroke: "var(--muted)", strokeDasharray: "3 3" }} content={tip} />
            <Area type="monotone" dataKey="signups" stroke="var(--accent)" strokeWidth={2} fill="var(--accent)" fillOpacity={0.12} activeDot={{ r: 4, stroke: "var(--surface)", strokeWidth: 2 }} />
          </AreaChart>
        )}
      </ResponsiveContainer>
    </div>
  );
}
