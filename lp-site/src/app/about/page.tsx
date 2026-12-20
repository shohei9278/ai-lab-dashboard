import type { Metadata } from "next";
import Link from "next/link";
import { CONTACT_EMAIL, SITE_NAME } from "@/lib/site";
import { SITE_CATEGORIES, SITE_CATEGORY_KEYS } from "@/lp/categories";

// このサイトについて（何のサイトか・どう使うか・運営者・お問い合わせ先）。12/20 に、広告の審査の前にサイトの説明を整えると運営者が決めた
// ツールを使いに来る人向けのページなので、作り方（AIが作っていること）や実験の記録へのリンクは出さない（11/13 に運営者が決めた。トップページと同じ）
const DESCRIPTION = `${SITE_NAME}は、登録なしですぐ使える小さなWebツールと、ブラウザで遊べるゲームを集めたサイトです。`;

export const metadata: Metadata = {
  title: `このサイトについて｜${SITE_NAME}`,
  description: DESCRIPTION,
  alternates: { canonical: "/about" },
};

export default function AboutPage() {
  return (
    <main className="mx-auto max-w-3xl space-y-8 px-4 py-12 text-sm leading-7">
      <h1 className="text-2xl font-bold">このサイトについて</h1>
      <section className="space-y-2">
        <p>{DESCRIPTION}</p>
        <p>ちょっとした空き時間に遊べるもの、友だちと結果を見せ合えるもの、身の回りの小さな手間を減らす道具まで、思い立ったときにすぐ開いて使えることを大切にしています。</p>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-bold">どんなものがあるか</h2>
        <ul className="list-disc space-y-1 pl-5">
          {SITE_CATEGORY_KEYS.map((k) => (
            <li key={k}><strong>{SITE_CATEGORIES[k].label}</strong>：{SITE_CATEGORIES[k].hint}</li>
          ))}
        </ul>
        <p>一覧は <Link href="/" className="underline">トップページ</Link> にあります。遊ぶ前に遊び方を読みたいものは、トップページの「遊び方・解説」から読めます。</p>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-bold">使い方</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>すべて無料で、会員登録やアプリのインストールはいりません。開いたページですぐに使えます。</li>
          <li>スマホでもパソコンでも使えます。気に入ったものは、ホーム画面に置いてアプリのように開けます。</li>
          <li>結果が出るものは、画像やリンクでSNSにシェアできます。</li>
          <li>ツールやゲームは、少しずつ作り直したり、新しく増やしたりしています。公開を終えるものもあります。</li>
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-bold">情報の取り扱い</h2>
        <p>ページの使われ方の集計や、ツールによっては入力の内容・スコアなどを扱います。詳しくは <Link href="/privacy" className="underline">プライバシーポリシー</Link> をご覧ください。名前や住所など、個人を特定できる情報は入力しないでください。</p>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-bold">運営者</h2>
        <p>{SITE_NAME}</p>
      </section>

      <section id="contact" className="scroll-mt-6 space-y-2">
        <h2 className="text-lg font-bold">お問い合わせ</h2>
        {CONTACT_EMAIL ? <p>ご意見・不具合のご連絡・掲載内容についてのお問い合わせは、{CONTACT_EMAIL} までお送りください。</p> : <p>ご意見・不具合のご連絡は、ツールのページの「ひとこと聞かせてください」からお送りください。</p>}
        <p>ツールの使い心地についての短いご意見は、ツールのページの「ひとこと聞かせてください」（遊ぶ画面では、右上のメニューの中）からも送れます。名前やメールアドレスはお聞きしません。</p>
      </section>
    </main>
  );
}
