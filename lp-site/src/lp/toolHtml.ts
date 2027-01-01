import { toolFilesOf, toolImagesOf, type ToolFiles, type ToolImages } from "./content";
import { TOOL_STORE_MAX } from "./toolStore";
import { TOOL_AI_INPUT_MAX, TOOL_AI_WAIT_MS } from "./toolAi";
import { TOOL_SHARED_POLL_QUESTIONS_MAX, TOOL_SHARED_WAIT_MS } from "./toolShared";
import { TOOL_RECORD_ABS_MAX, TOOL_RECORD_FIELDS_MAX, TOOL_RECORD_WAIT_MS } from "./toolRecord";
import { TOOL_API_RETURNS_MAX, TOOL_API_WAIT_MS } from "./toolApi";
import { libScripts, type ToolLibName } from "./toolLibs";

// ツール本体を、隔離された枠に入れるページの形にする。公開サイト・プレビュー・公開前の自動テストで同じものを使う
// - CSP で外部への通信や外部ファイルの読み込みを止める
// - 枠の高さと「使われたか」は、こちらで差し込む小さなスクリプトが知らせる（ツールの中身に頼らない）
//   高さは、親のページが受け取れるようになってから聞き直す（{__lab:"ping"}）と、もう一度知らせる
//   （ページの準備より先に枠が読み込まれると、最初の知らせを取りこぼして、枠が初めの高さのまま下が切れていた）
//   「使った」は、ボタンなどの押せる所を押した・入力欄や選択肢を変えたときだけ（スクロールで触れただけでは数えない）
//   入力欄・選択肢・ラベルは、押しただけでは数えない（中身を変えたときに input・change で数える）
//   触った・押した・ドラッグした・キーを押したことは、1秒に1回まで {__lab:"active"} で知らせる（遊んだ時間を測るため。playDepth.ts）
// - ツールの中で起きたエラー（止まった・Promise の失敗）は、種類（TypeError など）と行の番号だけを {__lab:"error"} で知らせる（1回の表示で違うものを3つまで）
//   本番で来た人の画面でツールが止まっても、これまでは誰も気づけなかった（運営者が決めた）。文は個人の入力を含むことがあるので送らない
//   ツールの読み込み中に起きるエラーも拾えるよう、ツールより前（<head>）で受け取る（ERROR_CATCH）
//   ツールは <body> のすぐあとから始まり、その前は1行なので、行の番号はツールのコードの行の番号と同じになる
// - ツールは結果が出たら window.labShare("…") で、シェアの文に使う結果の一文を知らせられる
// - 結果の種類が決まっているツールは window.labResult(番号) で、どの結果かを知らせられる（シェアのリンクと、結果ごとのシェア画像に使う）
// - どちらも2つ目に { quiet: true } を付けると、シェアの文と番号だけ替え、結果のあとの欄（シェア・ほかの遊び）を開かない（遊びが続くツールの途中の結果）
// - 次に開いたときにも残したいものは window.labStore.get()・set(値) で、ページの側に預けられる（toolStore.ts）
//   ページが答えないとき（公開前の自動テスト・動画の録画など）は、1.5秒で get は null、set は false になる
// - スマホの動きは window.labMotion.request() で許可を頼み、"labmotion" イベント（detail: x・y・z）で受け取る（toolMotion.ts）
//   答えを待っている間に続けて頼まれたら、同じ答えを待たせる（ページの側に頼みをためない）
//   ページの側で許可を求めるので、iPhone でも使える。ページが答えないときは 20秒で "unavailable"
// - その場で AI を呼べるツールは window.labAi.ask(入力) で、ページの側に頼む（toolAi.ts。人が許して承認したツールだけ、ページが公開サイトのサーバーに中継する）
//   答えは { ok: true, text } か { ok: false, reason }（unavailable: 使えない・limit: 今日はここまで・invalid: 入力がおかしい・failed: うまくいかなかった）。ページが答えないときは TOOL_AI_WAIT_MS で failed
//   入力が文字列でない・TOOL_AI_INPUT_MAX 文字を超えるときは、切らずに invalid（PR #241 の ai-review の指摘）。形の違う答えは failed
//   頼みごとに専用の通り道（MessageChannel）を作り、答えはその通り道でだけ受け取る（枠の中で別のページに移っても、移った先には答えが届かない。PR #242 の ai-review の指摘）
// - みんなで共有する保存を使えるツールは window.labShared.pick(番号)・score(数)・count()・answers([番号…])・tally() で、ページの側に頼む（toolShared.ts。人が許して承認したツールだけ、ページが公開サイトのサーバーに中継する）
//   答えは { ok: true, op, … } か { ok: false, reason }。頼みごとに専用の通り道（MessageChannel）を使う。ページが答えないときは TOOL_SHARED_WAIT_MS で failed
// - URLで呼び出せる記録を使えるツールは window.labRecord.save(数の配列)・load() で、ページの側に頼む（toolRecord.ts。人が許したツールだけ、ページが公開サイトのサーバーに中継する）
//   答えは { ok: true, op, … } か { ok: false, reason }。配列の形（1〜TOOL_RECORD_FIELDS_MAX 個・数か null）が違えば、頼まずに invalid。ページが答えないときは TOOL_RECORD_WAIT_MS で failed
//   ページが受け取れるようになる前の頼みを預かるのは、ここから始めた（共有URLを開いたツールが起動時に呼ぶ load() を取りこぼさないため。PR #269 の ai-review の指摘）。今はどの窓口も同じ（GATES）
// - 外部の API を使えるツールは window.labApi.call(名前, 引数) で、ページの側に頼む（toolApi.ts。人が承認した API だけ、ページが公開サイトのサーバーに中継する）
//   答えは { ok: true, data } か { ok: false, reason }。頼みごとに専用の通り道（MessageChannel）を使う。ページが答えないときは TOOL_API_WAIT_MS で failed
// fonts: Google Fonts を使ってよいとき、読み込めるのはその2か所の CSS と文字の形だけ
// imgOrigins: このツールの紹介イラストと、人が入れた画像（素材）を置いている場所（https のときだけ。画像の読み込みだけを許す）。ほかへの通信は止めたまま
// fileUrls: 3Dモデル・HDR のファイルそのものの URL。そのファイルだけを読める（ほかへの通信は止めたまま。docs/design-tool-assets-3.md）
function csp(fonts: boolean, imgOrigins: string[], fileUrls: string[] = []): string {
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    `style-src 'unsafe-inline'${fonts ? " https://fonts.googleapis.com" : ""}`,
    `img-src data: blob:${imgOrigins.map((o) => ` ${o}`).join("")}`,
    `font-src data:${fonts ? " https://fonts.gstatic.com" : ""}`,
    "media-src data: blob:",
    ...(fileUrls.length ? [`connect-src${fileUrls.map((u) => ` ${u}`).join("")}`] : []),
  ].join("; ");
}
// https の URL から、場所（https://host）だけを取り出す。おかしな URL は使わない
function originOf(url: string | undefined): string | null {
  if (!url || !/^https:\/\/[^\s"'<>]+$/.test(url)) return null;
  try { return new URL(url).origin; } catch { return null; }
}
// ツールの中で起きたエラーを、種類と行の番号だけ知らせる（改行を入れない。入れると、ツールの行の番号がずれる）
// Promise の失敗は、エラーの経路（stack）から about:srcdoc の行の番号だけを取り出す（経路の文は送らない。取り出せなければ 0）
// ページが受け取れるようになる前に起きたエラーは、ページの {__lab:"ping"} でもう一度送る（同じものはページの側で1回にする。PR #125 の ai-review の指摘）
const ERROR_CATCH = `<script>(function(){var ec=0,es={},q=[];function er(n,l){n=String(n||"Error").replace(/[^A-Za-z]/g,"").slice(0,20)||"Error";l=Math.max(0,Math.floor(Number(l)||0));var k=n+l;if(ec>=3||es[k]||parent===window)return;es[k]=1;ec++;var m={__lab:"error",name:n,line:l};q.push(m);parent.postMessage(m,"*")}function ln(r){var m=/about:srcdoc:(\\d+):\\d+/.exec(r&&r.stack?String(r.stack):"");return m?m[1]:0}addEventListener("error",function(e){if(e.target&&e.target!==window)return;er(e.error&&e.error.name,e.lineno)});addEventListener("unhandledrejection",function(e){var r=e.reason;er(r&&r.name?r.name:"Rejection",ln(r))});addEventListener("message",function(e){if(e.source!==parent||!e.data||e.data.__lab!=="ping")return;for(var i=0;i<q.length;i++)parent.postMessage(q[i],"*")})})()</script>`;

// 「使った」: ボタン・リンク・描く枠などのクリック（タップ）と、入力欄への入力で数える。
// 描く・なぞるツールは、押したまま動かすのでクリックが起きない。描く枠（canvas）や、なぞる操作を受ける所（touch-action: none。中の子要素から始めたときも、親をたどって見る）で
// 指を置いたときも数える。右クリック・中クリックは数えない（左ボタン・タッチ・ペンだけ。PR #214 の ai-review の指摘）
// 親をたどるのは body の手前まで（ページ全体のスクロールを止めるために body に付けたツールで、説明文を押しただけで数えないように。PR #214 の ai-review の指摘）
// （#73 で、丸を描いても「使った」が0のままだった。運営者が見つけた）
// 枠の中を押したら、枠をキーの入力先にする。押したときに preventDefault するツールは、押しても枠が入力先にならず、キーがツールに届かないで、矢印キーで外のページが動いていた
// （#86。ゲームの紹介サイトの人が見つけた）。もう入力先なら何もしない（入力欄の文字の入力をじゃましない）。指で触ったとき（キーを使わない）と、右クリック・中クリックでは何もしない（PR #395 の ai-review の指摘）
// シェア（12/14 に運営者が決めた。#101 で、結果の画面のシェアが文のコピーだけで、ページのメニューのシェアと動きが違った）
// - labShareImage(画像の Blob): 結果が出たときに、結果の画像を先に預ける（押してから作ると、iPhone では共有の画面が開かないことがある）。png・jpeg・8MB 未満だけ
//   新しい結果の一文（labShare）が来たら、預けた画像は捨てる（前の結果の画像が、次の結果の共有に付かないように。PR #434 の ai-review の指摘）。なので labShare のあとに預ける
// - 結果の番号: labShare は、結果ごとに1つずつ増える番号を返す。画像を作り始める前に控え、labShareImage(Blob, 番号) と渡すと、
//   作っている間に次の結果が出たとき、前の結果の画像を捨てる（番号を渡さなければ、今の結果の画像として預ける）。ページにも番号を付けて渡し、ページも今の結果の番号の画像だけを受け付ける
//   ページの文とリンク（share-info）にも、どの結果の文かの番号が付く。枠の中の共有は、今の結果の文とリンクが届いているときだけ開き、まだならページに頼む（PR #434 の ai-review の指摘）
// - labShareTo("x" | "share"): ツールの「Xでポスト」「共有」のボタンから呼ぶ
//   - x: 枠からは別のページを開けない（sandbox）ので、ページに頼む（ページが X の投稿画面を開く）
//   - share: 枠の中で OS の共有の画面を開く（預けた画像があれば付ける。枠には allow="web-share"）。開けない・断られたら、ページに頼む（ページが開くか、シェアの欄を出す）
// - 文とリンクは、ページが組み立てて {__lab:"share-info"} で渡す（ページのメニューのシェアと同じ文・同じリンクにする。shareCompose.ts）
// 結果の数（12/26。遊びの物差し。ダッシュボードの playMeasure.ts）: labScore(数, { unit, fail, item, rare, better, round })
// - ゲームが1回の挑戦の結果を出したときに呼ぶ。数は腕で変わる結果（％・cm・枚数・点）、item は出た物（運試し・まったり・診断の結果の名前）、rare は珍しさ
// - round は、その回の条件・お題（例: 鉄板: 熱い・注文: 30cm）。回ごとに変わるものがあるかを、続けて遊ばせて見る
// - ページは {__lab:"score"} を受け取っても何もしない（公開サイトでは外に出さない）。公開前の物差しだけが読む
const BRIDGE = `<script>(function(){var u=false;function h(){parent.postMessage({__lab:"height",h:Math.ceil(document.documentElement.scrollHeight)},"*")}
function use(){if(u)return;u=true;parent.postMessage({__lab:"use"},"*")}
var si={text:"",url:"",n:-1},sim=null,sn=0;
window.labShare=function(t,o){if(typeof t==="string"&&t.trim()){sn++;sim=null;parent.postMessage({__lab:"share-text",text:t.trim().slice(0,200),n:sn,quiet:!!(o&&o.quiet)},"*")}return sn};
window.labResult=function(i,o){if(typeof i==="number"&&i>=0&&i<100&&Math.floor(i)===i)parent.postMessage({__lab:"result",i:i,quiet:!!(o&&o.quiet)},"*")};window.labScore=function(v,o){o=o||{};var m={__lab:"score",v:typeof v==="number"&&isFinite(v)?v:null,fail:!!o.fail};if(typeof o.unit==="string")m.unit=o.unit.slice(0,12);if(typeof o.item==="string")m.item=o.item.slice(0,40);if(typeof o.rare==="number"&&isFinite(o.rare))m.rare=o.rare;if(o.better==="low")m.better="low";if(typeof o.round==="string")m.round=o.round.slice(0,60);parent.postMessage(m,"*")};
addEventListener("message",function(e){var d=e.data;if(e.source===parent&&d&&d.__lab==="share-info")si={text:String(d.text||"").slice(0,400),url:String(d.url||"").slice(0,300),n:typeof d.n==="number"?d.n:-1}});
window.labShareImage=function(b,n){if(typeof n==="number"&&n!==sn)return false;if(b&&typeof b==="object"&&typeof b.size==="number"&&typeof b.type==="string"&&(b.type==="image/png"||b.type==="image/jpeg")&&b.size>0&&b.size<8e6){sim=b;parent.postMessage({__lab:"share-image",image:b,n:sn},"*");return true}return false};
window.labShareTo=function(k){if(k==="x"){parent.postMessage({__lab:"share-to",kind:"x"},"*");return}if(k!=="share")return;var up=function(){parent.postMessage({__lab:"share-to",kind:"share"},"*")};var d={text:si.text,url:si.url},f=null;try{if(sim)f=new File([sim],"result."+(sim.type==="image/jpeg"?"jpg":"png"),{type:sim.type})}catch(x){}try{if(f&&navigator.canShare&&navigator.canShare({files:[f]}))d.files=[f]}catch(x){}if(!navigator.share||!d.url||si.n!==sn){up();return}try{navigator.share(d).then(function(){parent.postMessage({__lab:"shared",image:!!d.files},"*")},function(x){if(!x||x.name!=="AbortError")up()})}catch(x){up()}};
addEventListener("load",h);if(window.ResizeObserver){new ResizeObserver(h).observe(document.documentElement)}setTimeout(h,300);
addEventListener("message",function(e){if(e.source===parent&&e.data&&e.data.__lab==="ping")h()});
var T="button,a,summary,canvas,[role=button],[role=tab],[role=option],[role=slider],[onclick]";var F="input,select,textarea,label";
addEventListener("click",function(e){var t=e.target;if(!t||!t.closest||t.closest(F))return;if(t.closest(T)||getComputedStyle(t).cursor==="pointer")use()},true);
addEventListener("input",use,true);addEventListener("change",use,true);
addEventListener("pointerdown",function(e){if(e.button===0&&parent!==window&&e.pointerType!=="touch"&&!document.hasFocus())window.focus()},true);
addEventListener("pointerdown",function(e){if(e.button!==0)return;var t=e.target;if(!t||!t.closest)return;if(t.closest("canvas")){use();return}for(var n=t;n&&n.nodeType===1&&n!==document.body&&n!==document.documentElement;n=n.parentElement){if(getComputedStyle(n).touchAction==="none"){use();return}}},true);
var la=0;function act(){var n=Date.now();if(n-la<1000)return;la=n;parent.postMessage({__lab:"active"},"*")}["pointerdown","keydown","wheel","touchstart"].forEach(function(t){addEventListener(t,act,{capture:true,passive:true})});addEventListener("pointermove",function(e){if(e.buttons)act()},{capture:true,passive:true});
var sq=0,sw={};addEventListener("message",function(e){var d=e.data;if(e.source!==parent||parent===window||!d)return;if(d.__lab==="motion-state"&&sw[d.id]){var f=sw[d.id];delete sw[d.id];f(d)}
if(d.__lab==="motion"&&typeof d.x==="number")dispatchEvent(new CustomEvent("labmotion",{detail:{x:d.x,y:d.y,z:d.z}}))});
var mp=null;window.labMotion={request:function(){if(mp)return mp;mp=new Promise(function(ok){if(parent===window){ok("unavailable");return}var id=++sq,t=setTimeout(function(){delete sw[id];ok("unavailable")},20000);sw[id]=function(d){clearTimeout(t);ok(d.state==="granted"||d.state==="denied"?d.state:"unavailable")};parent.postMessage({__lab:"motion-request",id:id},"*")});mp.then(function(){mp=null});return mp}};})();</script>`;

// ツールが頼みごとをする窓口（labStore・labAi・labShared・labRecord・labApi）。ツールより前（<head>）に置き、開いてすぐ呼ばれても使えるようにする
// （前はツールの後ろに置いていたので、開いた瞬間に人数を読む #86 は、窓口がまだなく、黙って何も出なかった。12/11 に運営者が直すと決めた）
// - 1行にして置く（改行を入れると、ツールの行の番号がずれる）
// - ページが受け取れるようになる前（{__lab:"ping"} を受け取る前）の頼みは、どの窓口も枠の中で預かり（rd）、ping のあとに送る。預かったときは {__lab:"ready-ask"} で ping を頼む
//   待つ長さは頼んだときから数え、待ちきれなくなった頼みは送らない（あとから書き込まれないように）
// - ツールが同じ名前の変数や関数を置いて窓口をつぶしても、読み込みが終わったとき（DOMContentLoaded の最初）に置き直す（後ろに置いていたときと同じ結果にする）
// - labShare・labResult・labMotion は、これまでどおりツールの後ろ（BRIDGE）に置く。結果の知らせを前に置くと、開いた瞬間に呼ぶツールで結果のあとの欄が開いてしまい、
//   labMotion は、公開前の自動テストの仕掛け（toolTest.ts の MOTION_SPY）が、ツールより後に置かれることを使っている
const GATES = `<script>(function(){var rr=false,ra=false,rw=[];addEventListener("message",function(e){if(e.source===parent&&e.data&&e.data.__lab==="ping"&&!rr){rr=true;rw.splice(0).forEach(function(f){f()})}});
function rd(f){if(rr){f();return}rw.push(f);if(!ra){ra=true;parent.postMessage({__lab:"ready-ask"},"*")}}
var sq=0,sw={};addEventListener("message",function(e){var d=e.data;if(e.source!==parent||parent===window||!d)return;if(d.__lab==="store"&&sw[d.id]){var f=sw[d.id];delete sw[d.id];f(d)}});
function sreq(m){return new Promise(function(ok){if(parent===window){ok(null);return}var id=++sq,t=setTimeout(function(){delete sw[id];ok(null)},1500);sw[id]=function(d){clearTimeout(t);ok(d)};m.id=id;rd(function(){if(sw[id])parent.postMessage(m,"*")})})}
window.labStore={get:function(){return sreq({__lab:"store-get"}).then(function(d){if(!d||!d.ok||typeof d.value!=="string")return null;try{return JSON.parse(d.value)}catch(x){return null}})},
set:function(v){var s;try{s=JSON.stringify(v)}catch(x){return Promise.resolve(false)}if(typeof s!=="string"||s.length>${TOOL_STORE_MAX})return Promise.resolve(false);return sreq({__lab:"store-set",value:s}).then(function(d){return !!(d&&d.ok)})}};
var R=["unavailable","limit","invalid","failed"];window.labAi={ask:function(t){return new Promise(function(ok){if(typeof t!=="string"||t.length>${TOOL_AI_INPUT_MAX}){ok({ok:false,reason:"invalid"});return}if(parent===window||typeof MessageChannel!=="function"){ok({ok:false,reason:"unavailable"});return}var c=new MessageChannel(),done=false;function fin(a){if(done)return;done=true;clearTimeout(w);c.port1.close();ok(a)}var w=setTimeout(function(){fin({ok:false,reason:"failed"})},${TOOL_AI_WAIT_MS});c.port1.onmessage=function(e){var d=e.data||{};if(d.ok===true&&typeof d.text==="string")fin({ok:true,text:d.text});else if(d.ok===false&&R.indexOf(d.reason)>=0)fin({ok:false,reason:d.reason});else fin({ok:false,reason:"failed"})};rd(function(){if(!done)parent.postMessage({__lab:"ai-ask",input:t},"*",[c.port2])})})}};var SR=["unavailable","limit","invalid","failed"];function sh(op){return new Promise(function(ok){if(parent===window||typeof MessageChannel!=="function"){ok({ok:false,reason:"unavailable"});return}var c=new MessageChannel(),done=false;function fin(a){if(done)return;done=true;clearTimeout(w);c.port1.close();ok(a)}var w=setTimeout(function(){fin({ok:false,reason:"failed"})},${TOOL_SHARED_WAIT_MS});c.port1.onmessage=function(e){var d=e.data||{};if(d.ok===true&&d.op===op.op)fin(d);else if(d.ok===false&&SR.indexOf(d.reason)>=0)fin({ok:false,reason:d.reason});else fin({ok:false,reason:"failed"})};rd(function(){if(!done)parent.postMessage({__lab:"shared",op:op},"*",[c.port2])})})}
window.labShared={pick:function(i){return typeof i==="number"&&i>=0&&Math.floor(i)===i?sh({op:"pick",choice:i}):Promise.resolve({ok:false,reason:"invalid"})},score:function(v){return typeof v==="number"&&isFinite(v)?sh({op:"score",value:v}):Promise.resolve({ok:false,reason:"invalid"})},count:function(){return sh({op:"count"})},answers:function(a){if(!Array.isArray(a)||a.length<1||a.length>${TOOL_SHARED_POLL_QUESTIONS_MAX})return Promise.resolve({ok:false,reason:"invalid"});var p=[],n=0;for(var i=0;i<a.length;i++){var x=a[i];if(x===null){p.push(null);continue}if(typeof x!=="number"||!Number.isSafeInteger(x)||x<0)return Promise.resolve({ok:false,reason:"invalid"});p.push(x);n++}return n?sh({op:"answers",picks:p}):Promise.resolve({ok:false,reason:"invalid"})},tally:function(){return sh({op:"tally"})}};
var RR=["none","unavailable","limit","invalid","failed"];function rq(op){return new Promise(function(ok){if(parent===window||typeof MessageChannel!=="function"){ok({ok:false,reason:"unavailable"});return}var c=new MessageChannel(),done=false;function fin(a){if(done)return;done=true;clearTimeout(w);c.port1.close();ok(a)}var w=setTimeout(function(){fin({ok:false,reason:"failed"})},${TOOL_RECORD_WAIT_MS});c.port1.onmessage=function(e){var d=e.data||{};if(d.ok===true&&d.op===op.op)fin(d);else if(d.ok===false&&RR.indexOf(d.reason)>=0)fin({ok:false,reason:d.reason});else fin({ok:false,reason:"failed"})};rd(function(){if(!done)parent.postMessage({__lab:"record",op:op},"*",[c.port2])})})}
window.labRecord={save:function(v){if(!Array.isArray(v)||v.length<1||v.length>${TOOL_RECORD_FIELDS_MAX})return Promise.resolve({ok:false,reason:"invalid"});for(var i=0;i<v.length;i++){if(v[i]!==null&&!(typeof v[i]==="number"&&isFinite(v[i])&&Math.abs(v[i])<=${TOOL_RECORD_ABS_MAX}))return Promise.resolve({ok:false,reason:"invalid"})}return rq({op:"save",values:v.slice()})},load:function(){return rq({op:"load"})}};
var AR=["unavailable","limit","invalid","failed"];window.labApi={call:function(n,p){return new Promise(function(ok){if(typeof n!=="string"||(p!==undefined&&(p===null||typeof p!=="object"||Array.isArray(p)))){ok({ok:false,reason:"invalid"});return}if(parent===window||typeof MessageChannel!=="function"){ok({ok:false,reason:"unavailable"});return}var c=new MessageChannel(),done=false;function fin(a){if(done)return;done=true;clearTimeout(w);c.port1.close();ok(a)}var w=setTimeout(function(){fin({ok:false,reason:"failed"})},${TOOL_API_WAIT_MS});c.port1.onmessage=function(e){var d=e.data||{};if(d.ok===true&&d.data&&typeof d.data==="object"&&!Array.isArray(d.data)&&Object.keys(d.data).length<=${TOOL_API_RETURNS_MAX})fin({ok:true,data:d.data});else if(d.ok===false&&AR.indexOf(d.reason)>=0)fin({ok:false,reason:d.reason});else fin({ok:false,reason:"failed"})};rd(function(){if(done)return;try{parent.postMessage({__lab:"api",call:{name:n,params:p||{}}},"*",[c.port2])}catch(x){fin({ok:false,reason:"invalid"})}})})}};
var K=["labStore","labAi","labShared","labRecord","labApi"],W={};K.forEach(function(k){W[k]=window[k]});addEventListener("DOMContentLoaded",function(){K.forEach(function(k){window[k]=W[k]})},true);})();</script>`.replace(/\n/g, "");

// data: じっくり案件の、人が確かめたデータ。ツールより先に window.labData として置く（通信せずに読める）
// fonts: Google Fonts を使ってよいか
// illustration: このツールの紹介イラストの URL。window.labAssets.illustration として置き、その場所の画像だけ読み込めるようにする
// images: じっくり案件で人が入れた画像（素材）。window.labAssets.images（名前 → URL）として置き、その場所の画像だけ読み込めるようにする
//   画像の保存領域は、ほかのページからの読み込みを許しているので、crossOrigin="anonymous" で読めば canvas・WebGL にも描ける（描いたあとも画像を保存できる）
// fill: 枠を画面の高さに決めて出すとき（遊びのツールの全画面。ShortToolView）。枠の中で引っぱりきっても、外のページが動いたり読み込み直されたりしないようにする
//   canvas の上で指を動かしても、枠の中がスクロールしないようにする（提案箱 #113。#73 で、丸を描く途中に枠の中が上下にずれて描きにくかった）
//   ツールより先に置く無名の @layer に入れて、ツールが自分で touch-action を決めたときは、レイヤーの中でも外でも、そちらを使う
//   （:where で重みを 0 にするだけだと、ツールが @layer の中で決めた指定に負けない。PR #215 のレビューの指摘）
//   html・body の余白も 0 にする（同じ無名の @layer。ツールが自分で余白を決めたときは、そちらを使う）。ブラウザの初めからの余白（上下8pxずつ）が残ると、
//   中身を画面の高さ（100dvh）にしたツールが枠より16px高くなり、枠の中が上下にスクロールした（#73。運営者が原因を見つけた）
// libs: ツールが lab-libs で書いた、使ってよいライブラリの中身（toolLibs.ts の loadToolLibs で読み込んだもの）。ツールより前に埋め込む（外から読み込まないので CSP は変えない）
//   中身は1行なので、ツールの行の番号はずれない
// files: じっくり案件で人が入れた3Dモデル（.glb）と HDR の景色（.hdr）。window.labAssets.file(名前) で中身（ArrayBuffer）を読める（12/25。docs/design-tool-assets-3.md）
//   通信は、そのファイルそのものの URL だけを開ける（CSP の connect-src に、ファイルの URL をそのまま書く。ほかの場所・ほかのファイルには通信できない）
//   手元で確かめるときは、中身そのもの（data: の URL）を渡す（そのときは data: を読めるようにする）
// debug: 運営者がダッシュボードで版を開いたときだけ true（window.labDebug）。ステージ・相手・面のような段があるツールは、このときだけ好きな段へ飛べる入口を出す（1/1 に運営者が決めた）。
//   公開サイト（Hitoride）と自動の確かめ・動画・測りでは渡さない（来た人には出ない）
export function wrapToolHtml(html: string, opts: { data?: unknown[]; fonts?: boolean; illustration?: string; images?: ToolImages; files?: ToolFiles; fill?: boolean; libs?: Partial<Record<ToolLibName, string>>; debug?: boolean } = {}): string {
  const imgOrigin = originOf(opts.illustration);
  const images = toolImagesOf(opts.images, true);
  const files = toolFilesOf(opts.files, true);
  // blob: と data: も読めるようにする（GLTFLoader は、GLB の中のテクスチャを blob: の URL にしてから fetch で読むため。どちらも枠の中だけのもので、外へは通信しない。PR #535 の ai-review の指摘）
  const fileUrls = files ? [...new Set(["blob:", "data:", ...Object.values(files).filter((u) => !u.startsWith("data:"))])] : [];
  const imgOrigins = [...new Set([imgOrigin, ...Object.values(images ?? {}).map(originOf)].filter((o): o is string => !!o))];
  // [hidden] は、クラスで display を決めた要素にも効くようにする（付けても消えず、切り替えの入力欄が出たままになっていた）
  const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${csp(!!opts.fonts, imgOrigins, fileUrls)}"><style>[hidden]{display:none!important}${opts.fill ? "html,body{overscroll-behavior:none}@layer{html,body{margin:0}canvas{touch-action:none}}" : ""}</style>`;
  // データの中の文字で </script> を閉じられないように、< と行区切りの文字を書き換える
  const data = opts.data ? `<script>window.labData=${JSON.stringify(opts.data).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")};</script>` : "";
  // file(名前): 入れた3Dモデル・HDR の中身を ArrayBuffer で返す（ないとき・読めないときは失敗の Promise）
  const fileFn = files ? `window.labAssets.file=function(n){var u=window.labAssets.files&&Object.prototype.hasOwnProperty.call(window.labAssets.files,n)?window.labAssets.files[n]:null;if(!u)return Promise.reject(new Error("no file: "+n));return fetch(u).then(function(r){if(!r.ok)throw new Error("file "+r.status);return r.arrayBuffer()})};` : "";
  const assets = `<script>window.labAssets=${JSON.stringify({ ...(imgOrigin ? { illustration: opts.illustration } : {}), ...(images ? { images } : {}), ...(files ? { files } : {}) }).replace(/</g, "\\u003c")};${fileFn}</script>`;
  const debug = opts.debug ? "<script>window.labDebug=true</script>" : "";
  return `<!doctype html><html lang="ja"><head>${head}${ERROR_CATCH}${GATES}${debug}${data}${assets}${libScripts(opts.libs)}</head><body>${html}${BRIDGE}</body></html>`;
}

