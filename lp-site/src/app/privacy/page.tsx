import { CONTACT_EMAIL, GA_MEASUREMENT_ID, POLICY_UPDATED, SITE_NAME } from "@/lib/site";
import { listApprovedApis, type ApprovedApiDest } from "@/lib/supabase";

export const metadata = { title: `プライバシーポリシー｜${SITE_NAME}` };

// 承認した外部の API の送り先を、5分ごとに読み直して並べる（承認すれば載り、取り消せば消える。docs/design-tool-limits.md の ②）
export const revalidate = 300;

// 公開前に内容を確認すること。必要に応じて専門家に相談する
export default async function Privacy() {
  // 読めなかったときは null（一覧の代わりに、ツールの説明に書いた事業者に送ることがある、と書く）
  const apis: ApprovedApiDest[] | null = await listApprovedApis().catch(() => null);
  return (
    <main className="mx-auto max-w-2xl space-y-6 px-4 py-12 text-sm leading-relaxed">
      <h1 className="text-xl font-bold">プライバシーポリシー</h1>
      <p>{SITE_NAME}（以下「当方」）は、このサイト（ツールのページと事前登録のページ）で取得する情報を、次のとおり取り扱います。</p>

      <Section title="1. 取得する情報">
        <ul className="ml-5 list-disc">
          <li>事前登録の際に入力いただいたメールアドレス</li>
          <li>ページの閲覧状況（ブラウザごとに割り当てるランダムな識別子、閲覧日、参照元のページ）と、ページ内のツールを使ったか・シェアしたか。個人を特定する目的では使いません</li>
          <li>ページ右下の「ひとこと聞かせてください」から送っていただいた内容（選んだ項目と、任意で書いていただいた文）。名前やメールアドレスはお聞きしません。文の中のURL・メールアドレス・電話番号らしきものは、保存する前に取り除きます</li>
          <li>AI が答えるツールに入力いただいた文。答えを作るために AI に送るだけで、当方では保存しません（ログにも残しません）。名前や住所など、個人を特定できる情報は入力しないでください</li>
          {apis === null || apis.length > 0 ? <li>外部のサービスのデータを使うツール（天気・翻訳など）で入力・選択いただいた内容。答えを得るために、下の「4. 取り扱いの委託」に書いた事業者に送ります。当方では、同じ入力への答えを決めた時間だけためておくことがありますが、どなたの入力かは残しません</li> : null}
          <li>みんなの結果を共有するツール（投票・スコアの順位など）で選んだ番号と、スコアの数。ほかの方には、選んだ人数・順位・遊んだ人数としてだけ表示します。文や名前は保存しません</li>
          <li>寸法などを保存して、あとで URL から呼び出せるツールで、保存ボタンを押したときの数（幅・高さなど、ツールが決めた項目の数だけ）。保存すると推測されにくいランダムな番号を発行し、ページの URL の「#k=」のあとに付けます。この URL を知っている方は、どなたでもその数を見られます（URL を送った家族などと同じ寸法を確かめ合うため）。文や名前は保存しません。最後に保存・表示してから1年たった記録は削除します</li>
          <li>AI が答えるツール、みんなの結果を共有するツール、外部のサービスのデータを使うツール、寸法などを保存するツールで使う、ブラウザごとの識別子（Cookie に保存するランダムな値）と、接続元（IP アドレス）から作った印。識別子は、1日に使える回数を数えるほか、投票をブラウザごとに1票にまとめる（選び直すと前の票を置き換える）ことと、ブラウザごとの一番よい記録を残すことに使います。IP アドレスそのものは保存しません。印は日ごとに変わる値で作り、その日のうちだけ回数を数えるのに使います。日付が変わったあと、順次消します（ふだんは数分のうちに消えます）</li>
        </ul>
      </Section>

      <Section title="2. 利用目的">
        <ul className="ml-5 list-disc">
          <li>サービスの提供開始など、登録いただいたサービスに関するご案内をお送りするため</li>
          <li>サービスへの関心の大きさを把握し、開発するかどうかや内容を判断するため（閲覧数・登録数などの集計として利用します）</li>
          <li>いただいた声をもとに、ページやツールを改善するため（内容はAIによる分析にも使います）</li>
          <li>AI が答えるツールで、入力いただいた文に答えるため。また、1日に使える回数と費用の上限を守るため</li>
          {apis === null || apis.length > 0 ? <li>外部のサービスのデータを使うツールで、入力・選択いただいた内容への答えを得るため。また、1日に使える回数と費用の上限を守るため</li> : null}
          <li>みんなの結果を共有するツールで、選んだ人数・順位・遊んだ人数を表示するため（投票をブラウザごとに1票にまとめ、ブラウザごとの一番よい記録を残すため）。また、1日に書き込める回数の上限を守るため</li>
          <li>寸法などを保存するツールで、保存した数を、URL を開いたときに呼び出すため。また、1日に保存できる回数の上限を守るため</li>
        </ul>
        <p>上記以外の目的には利用しません。登録いただいたサービス以外のご案内を送ることもありません。</p>
      </Section>

      <Section title="3. 第三者への提供">
        <p>法令に基づく場合を除き、ご本人の同意なく第三者に提供しません。</p>
      </Section>

      <Section title="4. 取り扱いの委託">
        <p>ウェブサイトの運営とデータの保管のために、次の事業者のサービスを利用しています。これらの事業者は、日本国外のサーバーでデータを保管・処理する場合があります。</p>
        <ul className="ml-5 list-disc">
          <li>Vercel Inc.（米国）: ウェブサイトの配信</li>
          <li>Supabase Inc.（米国）: データの保管</li>
          {apis === null ? <li>外部のサービスのデータを使うツールでは、そのツールで使うサービスの事業者に、ツールで入力・選択いただいた内容を送ります（一覧を読み込めませんでした。時間をおいて開き直してください）</li> : null}
          {apis?.map((a) => <li key={JSON.stringify([a.provider, a.host, a.purpose, a.sends])}>{a.provider}（{a.host}）: {a.purpose}。送る情報: {a.sends}</li>)}
          <li>Anthropic PBC（米国）: AI が答えるツールで、入力いただいた文への答えを作ること。Anthropic は、送られた文と答えを原則として30日以内に削除し、AI の学習には使いません（Anthropic の利用の決まりに反すると判定されたものは、最長2年保持されます）</li>
        </ul>
      </Section>

      {GA_MEASUREMENT_ID && (
        <Section title="5. アクセス解析ツールの利用（外部への情報送信）">
          <p>ページの使われ方を把握して内容を改善するため、Google LLC が提供する「Google アナリティクス」を利用しています。ページを開くと、次の情報がお使いのブラウザから Google に送信されます。</p>
          <ul className="ml-5 list-disc">
            <li>送信先: Google LLC（米国）</li>
            <li>送信される情報: 閲覧したページのURL、参照元、閲覧日時、ブラウザ・端末・おおよその地域の情報、Cookie に保存される識別子、ページ内での操作（どの部分まで読んだか、登録ボタンを押したか、登録が完了したか）</li>
            <li>利用目的: 閲覧数や操作の集計によるページの改善</li>
          </ul>
          <p>メールアドレスなど、個人を直接特定できる情報は送信しません。Google による情報の取り扱いは <a href="https://policies.google.com/technologies/partner-sites?hl=ja" target="_blank" rel="noreferrer" className="underline">Google のポリシー</a> をご覧ください。送信を止めたい場合は、<a href="https://tools.google.com/dlpage/gaoptout?hl=ja" target="_blank" rel="noreferrer" className="underline">Google アナリティクス オプトアウト アドオン</a> をご利用ください。</p>
        </Section>
      )}

      <Section title={`${GA_MEASUREMENT_ID ? 6 : 5}. 保管期間と削除`}>
        <p>サービスの提供開始のご案内を終えたとき、またはサービスを開発しないと決めたときは、メールアドレスを速やかに削除します。ご本人からのご依頼があれば、いつでも削除します。</p>
      </Section>

      <Section title={`${GA_MEASUREMENT_ID ? 7 : 6}. 開示・訂正・削除などのご請求`}>
        <p>ご自身の情報の開示・訂正・利用停止・削除をご希望の場合は、下記の連絡先までご連絡ください。ご本人であることを確認したうえで対応します。</p>
      </Section>

      <Section title={`${GA_MEASUREMENT_ID ? 8 : 7}. お問い合わせ先`}>
        <p>運営: {SITE_NAME}</p>
        <p>連絡先: {CONTACT_EMAIL || "（未設定）"}</p>
      </Section>

      <p className="text-muted">制定日: {POLICY_UPDATED}</p>
      <p className="text-muted">改定日: 2026年12月20日（このポリシーが、ツールのページを含むサイト全体に当てはまることを書き出しに明記。11月30日に、寸法などを保存して URL から呼び出せるツールについて追記。11月29日に、AI が答えるツールと、みんなの結果を共有するツール、外部のサービスのデータを使うツールについて追記）</p>
    </main>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="font-bold">{title}</h2>
      {children}
    </section>
  );
}
