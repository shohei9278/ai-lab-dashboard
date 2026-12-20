// lp_events の表がない（まだ作っていない）ときのエラーか（api/lp-event。ダッシュボードのテストからも読む）
// 表の決まり（check）で断られたときは、表はあるので false（黙って捨てずにエラーにする。提案箱 #265）
export const lpEventsMissing = (e: { code?: string; message: string }): boolean =>
  e.code === "42P01" || e.code === "PGRST205" || (/lp_events/.test(e.message) && /does not exist|could not find/i.test(e.message));
