import { appIcon } from "@/lib/appIcon";

// ホーム画面とブラウザのタブのアイコン（PWA。manifest.ts からも指す）。/icon/192 と /icon/512 で出る
export function generateImageMetadata() {
  return [192, 512].map((n) => ({ id: String(n), contentType: "image/png", size: { width: n, height: n } }));
}

export default async function Icon({ id }: { id: Promise<string | number> }) {
  return appIcon(Number(await id) === 512 ? 512 : 192);
}
