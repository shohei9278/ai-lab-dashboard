import { appIcon } from "@/lib/appIcon";

// iPhone のホーム画面のアイコン（「ホーム画面に追加」で使う）
export const size = { width: 180, height: 180 };
export const contentType = "image/png";

export default function AppleIcon() {
  return appIcon(180);
}
