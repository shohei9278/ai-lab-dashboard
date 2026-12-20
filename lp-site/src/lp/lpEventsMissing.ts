// lp_events の表がない（まだ作っていない）ときのエラーか（api/lp-event。ダッシュボードのテストからも読む）
// 表の決まり（check）で断られた・列が足りないなど、表はあるのに保存できなかったときは false（黙って捨てずにエラーにする。提案箱 #265）
// エラーの番号があれば番号だけで見る（42P01: 表がない。PGRST205: API から表が見えない）。番号がないときは、表そのものがないと言う文だけを見る
export const lpEventsMissing = (e: { code?: string; message: string }): boolean =>
  e.code ? e.code === "42P01" || e.code === "PGRST205" : /relation "(public\.)?lp_events" does not exist|could not find the table '(public\.)?lp_events'/i.test(e.message);
