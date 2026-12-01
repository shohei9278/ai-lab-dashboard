import { libWishSummary } from "@/lib/libWishes";
import { TOOL_LIBS, TOOL_LIB_NAMES } from "../../lp-site/src/lp/toolLibs";

// AIが使いたがったライブラリの集計（libWishes.ts）。ツールで使えるのは決まったライブラリだけなので、どれを次に足すかを決める材料にする
export function LibWishes() {
  const list = libWishSummary(30);
  return (
    <div className="card space-y-3 p-4">
      <div>
        <h3 className="font-bold">AIが使いたがったライブラリ（直近30日）</h3>
        <p className="text-xs text-muted">
          ツールで使えるのは、決まった版を置いたライブラリだけです（今は {TOOL_LIB_NAMES.map((n) => `${TOOL_LIBS[n].npm} ${TOOL_LIBS[n].version}`).join("・")}）。アイデアとツールを作った AI が「一覧にないけれど使いたかった」と書いたものを、名前ごとに数えています。どれを次に足すかを決める材料にします。
        </p>
      </div>
      {list.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted">
                <th className="py-1 pr-3 font-normal">ライブラリ</th>
                <th className="whitespace-nowrap py-1 pr-3 text-right font-normal">案</th>
                <th className="whitespace-nowrap py-1 pr-3 text-right font-normal">ツール</th>
                <th className="py-1 font-normal">何に使うか（例）</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line align-top">
              {list.map((w) => (
                <tr key={w.name}>
                  <td className="min-w-[7rem] py-1.5 pr-3 font-medium">{w.name}{w.available ? <span className="ml-1 text-xs font-normal text-muted">（使える）</span> : null}</td>
                  <td className="num py-1.5 pr-3 text-right">{w.ideas}</td>
                  <td className="num py-1.5 pr-3 text-right">{w.tools}</td>
                  <td className="py-1.5 text-xs text-ink-2">{w.purposes.join(" / ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-sm text-ink-2">まだありません。</p>
      )}
    </div>
  );
}
