// 店の確認画面。AI(UCP の買い手)が確定を頼んだとき、店は注文を確定せず、人にこの画面で確定してもらう。
// 仕様 2026-04-08 checkout.md の Overview「The checkout has to be finalized manually by the user through
// a trusted UI unless the AP2 Mandates extension is supported」を、店の側で担保するための作り。
// 支払い方法(カード・コンビニ払い・代引き・銀行振込)もここで人が選ぶ。4月版の仕様には、
// コンビニ払いなどを表す決済の取扱説明書が無いため、店が独自の取扱説明書(pay_on_store_page)を名刺に載せる。
import { createHash, randomUUID } from "node:crypto";
import { type Context } from "hono";
import { getTransactionsDb } from "../data/db";
import { getCheckoutSession, getOrder, saveCheckout, saveOrder } from "../data/transactions";

const PORT = Number(process.env.PORT ?? 3000);

/** 確認画面をオンにするか。公式テストを回すときは 0 にする(公式テストは確定まで進むことを求める) */
export const CONFIRM_ON_STORE_PAGE = process.env.CONFIRM_ON_STORE_PAGE === "1";

/** 確認画面や注文ページの URL の起点。要求の Host からは組み立てない */
export const STORE_BASE_URL = process.env.STORE_BASE_URL ?? `http://localhost:${PORT}`;

/** 確認画面から店の確定処理を呼ぶときだけ付ける合言葉(プロセスごとに作り直す) */
const STORE_CONFIRM_SECRET = randomUUID();
export const STORE_CONFIRM_HEADER = "x-aclab-store-confirm";

export function isStoreConfirmed(c: Context): boolean {
  return c.req.header(STORE_CONFIRM_HEADER) === STORE_CONFIRM_SECRET;
}

export const PAYMENT_METHODS = {
  credit_card: { label: "クレジットカード", note: "注文時に与信、発送時に請求(このデモは模擬。請求は起きません)" },
  convenience_store: { label: "コンビニ払い", note: "入金の確認後に発送" },
  cod: { label: "代引き", note: "手数料 330 円" },
  bank_transfer: { label: "銀行振込", note: "入金の確認後に発送" },
} as const;
export type PaymentMethod = keyof typeof PAYMENT_METHODS;
export const COD_FEE_JPY = 330;
const COD_FEE_TEXT = "代引き手数料";
const isPaymentMethod = (v: unknown): v is PaymentMethod => typeof v === "string" && v in PAYMENT_METHODS;

/** 店の確認画面で支払う、ACLAB 独自の決済の取扱説明書 */
export const STORE_PAGE_HANDLER_ID = "pay_on_store_page";
export const STORE_PAGE_HANDLER_NAME = "jp.co.stract.pay_on_store_page";

/**
 * 名刺(/.well-known/ucp)に載せる取扱説明書。名前は逆ドメインで、ハイフンは使えないため STRACT のドメインで名付けた。
 * 仕様では名前のドメインと spec URL のオリジンを一致させる。spec のページは手元のデモでは置いていない(記事で開示)。
 */
export function storePagePaymentHandler(version: string) {
  return {
    [STORE_PAGE_HANDLER_NAME]: [
      {
        id: STORE_PAGE_HANDLER_ID,
        name: STORE_PAGE_HANDLER_NAME,
        version,
        spec: "https://stract.co.jp/ucp/handlers/pay_on_store_page",
        config_schema: "https://stract.co.jp/ucp/handlers/pay_on_store_page/config.json",
        instrument_schemas: [],
        config: {
          description:
            "支払い方法はお客様が店の確認画面で選んで確定します。AI がお客様の希望を伝えるときは、payment.instruments に handler_id \"pay_on_store_page\"、type \"store_page\"、display.method にメソッドの id を入れて complete を送ってください。確認画面でその方法が選ばれた状態になります。",
          methods: (Object.keys(PAYMENT_METHODS) as PaymentMethod[]).map((id) => ({
            id,
            label: PAYMENT_METHODS[id].label,
            note: PAYMENT_METHODS[id].note,
          })),
          instrument_example: {
            id: "pref_1",
            handler_id: STORE_PAGE_HANDLER_ID,
            type: "store_page",
            display: { method: "convenience_store" },
          },
        },
      },
    ],
  };
}

/** complete の支払い欄から、お客の希望の支払い方法を読む(無ければ undefined) */
export function preferredMethodFrom(payment: any): PaymentMethod | undefined {
  const instruments: any[] = Array.isArray(payment?.instruments) ? payment.instruments : [];
  const pref = instruments.find((i) => i?.handler_id === STORE_PAGE_HANDLER_ID);
  const method = pref?.display?.method ?? pref?.credential?.method;
  return isPaymentMethod(method) ? method : undefined;
}

function storePageTable() {
  const db = getTransactionsDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS aclab_store_page (
      checkout_id TEXT PRIMARY KEY,
      preferred_method TEXT,
      payment_method TEXT,
      confirmed_at DATETIME
    )
  `);
  return db;
}

function getStorePageRecord(checkoutId: string):
  | { preferred_method: PaymentMethod | null; payment_method: PaymentMethod | null; confirmed_at: string | null }
  | undefined {
  return storePageTable()
    .prepare("SELECT preferred_method, payment_method, confirmed_at FROM aclab_store_page WHERE checkout_id = ?")
    .get(checkoutId) as any;
}

/** AI からの確定の依頼に、確定せずに確認画面を案内する(状態は requires_escalation) */
export function escalateToStorePage(checkout: any, preferred?: PaymentMethod) {
  storePageTable()
    .prepare(
      "INSERT INTO aclab_store_page (checkout_id, preferred_method) VALUES (?, ?) ON CONFLICT(checkout_id) DO UPDATE SET preferred_method = COALESCE(excluded.preferred_method, preferred_method)"
    )
    .run(checkout.id, preferred ?? null);
  const pref = preferred ?? getStorePageRecord(checkout.id)?.preferred_method ?? undefined;
  checkout.status = "requires_escalation";
  checkout.continue_url = `${STORE_BASE_URL}/confirm/${encodeURIComponent(checkout.id)}`;
  checkout.messages = [
    {
      type: "error",
      code: "buyer_review_required",
      content:
        "ご注文の確定は、店の確認画面でお客様ご本人にお願いしています。お支払い方法(クレジットカード・コンビニ払い・代引き(手数料 330 円)・銀行振込)も確認画面で選べます。コンビニ払いと銀行振込は入金の確認後に発送します。" +
        (pref ? `ご希望の「${PAYMENT_METHODS[pref].label}」を選んだ状態で確認画面を開きます。` : ""),
      severity: "requires_buyer_review",
    },
  ];
  return checkout;
}

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
const yen = (n: number) => `${Number(n).toLocaleString("ja-JP")} 円`;

function selectedAddress(checkout: any) {
  const method = checkout.fulfillment?.methods?.[0];
  const dest = method?.destinations?.find((d: any) => d.id === method?.selected_destination_id);
  return dest?.address ?? dest;
}

function page(title: string, body: string) {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
:root{--ink:#101418;--line:#d9dde3;--accent:#1B71FF;--bg:#fff}
body{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;line-height:1.7}
main{max-width:640px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:22px;margin:0 0 4px}.sub{margin:0 0 20px}
table{width:100%;border-collapse:collapse;margin:8px 0 16px}td{padding:6px 0;border-bottom:1px solid var(--line)}td.n{text-align:right;white-space:nowrap}
tr.total td{font-weight:700;border-bottom:2px solid var(--ink)}
section{margin:20px 0}h2{font-size:16px;margin:0 0 6px}
label.pm{display:block;border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:6px 0;cursor:pointer}
label.pm span{display:block;font-size:13px}
button{width:100%;padding:14px;border:0;border-radius:8px;background:var(--accent);color:#fff;font-size:16px;font-weight:700;cursor:pointer;margin-top:12px}
.note{border-left:3px solid var(--accent);padding:4px 10px;margin:12px 0}
</style></head><body><main>${body}</main></body></html>`;
}

function renderSummary(checkout: any) {
  const lines = (checkout.line_items ?? [])
    .map((li: any) => `<tr><td>${esc(li.item?.title)} × ${esc(li.quantity)}</td><td class="n">${yen(li.totals?.find((t: any) => t.type === "total")?.amount ?? 0)}</td></tr>`)
    .join("");
  const totals = (checkout.totals ?? [])
    .filter((t: any) => t.type !== "total")
    .map((t: any) => {
      const label = t.type === "subtotal" ? "小計" : t.type === "discount" ? "割引" : esc(t.display_text ?? (t.type === "fulfillment" ? "送料" : t.type));
      return `<tr><td>${label}</td><td class="n">${yen(t.amount)}</td></tr>`;
    })
    .join("");
  const total = (checkout.totals ?? []).find((t: any) => t.type === "total")?.amount ?? 0;
  return `<table>${lines}${totals}<tr class="total"><td>合計(税込)</td><td class="n">${yen(total)}</td></tr></table>`;
}

function renderAddress(checkout: any) {
  const a = selectedAddress(checkout) ?? {};
  const buyer = checkout.buyer ?? {};
  const name = buyer.full_name ?? [buyer.last_name, buyer.first_name].filter(Boolean).join(" ");
  return `<p>〒${esc(a.postal_code)} ${esc(a.address_region)}${esc(a.address_locality)}${esc(a.street_address)} ${esc(a.extended_address)}<br>
${esc([a.last_name, a.first_name].filter(Boolean).join(" ") || name)} 様<br>ご連絡先: ${esc(buyer.email)}</p>`;
}

/**
 * 画面に出した内容(商品・数量・金額・お届け先・購入者)の要約。確定ボタンの送信に載せ、
 * 画面を開いた後に購入手続きが書き換えられていたら確定しない(人が見ていない内容で確定させない)
 */
function shownDigest(checkout: any) {
  const shown = {
    line_items: (checkout.line_items ?? []).map((li: any) => [li.item?.id, li.item?.title, li.quantity, li.totals]),
    totals: checkout.totals,
    address: selectedAddress(checkout),
    buyer: checkout.buyer,
  };
  return createHash("sha256").update(JSON.stringify(shown)).digest("hex");
}

/** 送信元が店自身の画面か。外のサイトのフォームやスクリプトからの送信(CSRF)は断る */
function isSameOriginPost(c: Context) {
  if (c.req.header("sec-fetch-site") === "cross-site") return false;
  const origin = c.req.header("origin");
  if (!origin) return true; // ブラウザ以外(curl など)は Origin を付けない
  try {
    const host = new URL(origin).host;
    return origin === new URL(STORE_BASE_URL).origin || host === c.req.header("host");
  } catch {
    return false;
  }
}

/** 代引き手数料を付け外しする。押し直しや方法の選び直しで手数料が重ならないよう、いったん外してから付ける */
function setCodFee(checkout: any, on: boolean) {
  const isCodFee = (t: any) => t.type === "fee" && t.display_text === COD_FEE_TEXT;
  const fee = checkout.totals.find(isCodFee)?.amount ?? 0;
  const total = checkout.totals.find((t: any) => t.type === "total")?.amount ?? 0;
  const rest = checkout.totals.filter((t: any) => t.type !== "total" && !isCodFee(t));
  checkout.totals = on
    ? [...rest, { type: "fee", amount: COD_FEE_JPY, display_text: COD_FEE_TEXT }, { type: "total", amount: total - fee + COD_FEE_JPY }]
    : [...rest, { type: "total", amount: total - fee }];
}

/** GET /confirm/:id 確認画面 */
export function showConfirmPage(c: Context) {
  const id = c.req.param("id") ?? "";
  const checkout: any = getCheckoutSession(id);
  if (!checkout) return c.html(page("ご注文が見つかりません", "<h1>ご注文が見つかりません</h1>"), 404);
  const record = getStorePageRecord(id);
  if (checkout.status === "completed") {
    const pm = record?.payment_method;
    return c.html(page("ご注文は確定済みです", `<h1>ご注文は確定済みです</h1><p class="sub">注文番号 ${esc(checkout.order?.id)}</p>
${renderSummary(checkout)}${pm ? `<p>お支払い方法: ${esc(PAYMENT_METHODS[pm].label)}(${esc(PAYMENT_METHODS[pm].note)})</p>` : ""}`));
  }
  if (checkout.status !== "requires_escalation") {
    return c.html(page("このご注文はまだ確認できません", `<h1>このご注文はまだ確認できません</h1><p>状態: ${esc(checkout.status)}</p>`), 409);
  }
  const preferred = record?.preferred_method ?? undefined;
  // 希望が伝わっていればそれを選んだ状態に。無ければ何も選ばず、選ばないと確定できないようにする
  const options = (Object.keys(PAYMENT_METHODS) as PaymentMethod[])
    .map((key) => `<label class="pm"><input type="radio" name="payment_method" value="${key}" required ${key === preferred ? "checked" : ""}> ${PAYMENT_METHODS[key].label}<span>${PAYMENT_METHODS[key].note}</span></label>`)
    .join("");
  const prefNote = preferred
    ? `<p class="note">AI アシスタントから伝わったご希望: <b>${esc(PAYMENT_METHODS[preferred].label)}</b></p>`
    : `<p class="note">お支払い方法を選んでください。</p>`;
  return c.html(
    page(
      "ご注文の確認 | ACLAB Store",
      `<h1>ご注文の確認</h1><p class="sub">AI アシスタントがお客様の依頼で作ったご注文です。内容をご確認のうえ、確定してください。</p>
<section><h2>ご注文内容</h2>${renderSummary(checkout)}<p class="note">代引きを選ぶと手数料 ${COD_FEE_JPY} 円が加わります。</p></section>
<section><h2>お届け先</h2>${renderAddress(checkout)}</section>
<form method="post"><input type="hidden" name="shown" value="${shownDigest(checkout)}"><section><h2>お支払い方法</h2>${prefNote}${options}</section><button type="submit">この内容で注文を確定する</button></form>`
    )
  );
}

/** POST /confirm/:id 人が確定ボタンを押したとき。店の確定処理(REST の complete)を店の中から呼ぶ */
export async function submitConfirmPage(c: Context) {
  const id = c.req.param("id") ?? "";
  if (!isSameOriginPost(c)) return c.html(page("確定できません", "<h1>確定できません</h1><p>店の確認画面から送ってください。</p>"), 403);
  const form = await c.req.parseBody();
  const method = form["payment_method"];
  if (!isPaymentMethod(method)) return c.html(page("お支払い方法を選んでください", "<h1>お支払い方法を選んでください</h1>"), 400);

  const checkout: any = getCheckoutSession(id);
  if (!checkout || checkout.status !== "requires_escalation") {
    return c.redirect(`/confirm/${encodeURIComponent(id)}`, 303);
  }
  if (form["shown"] !== shownDigest(checkout)) {
    return c.html(
      page(
        "ご注文の内容が変わりました",
        `<h1>ご注文の内容が変わりました</h1><p>確認画面を開いた後に、ご注文の内容が変更されました。もう一度内容をご確認ください。</p><p><a href="/confirm/${encodeURIComponent(id)}">確認画面を開き直す</a></p>`
      ),
      409
    );
  }

  // 代引きの手数料は、人がこの画面で代引きを選んだときにだけ合計へ足す
  setCodFee(checkout, method === "cod");
  checkout.messages = [];
  saveCheckout(id, checkout.status, checkout);

  // 決済はすべて模擬。店の中から確定処理を呼ぶので、合言葉のヘッダを付ける
  const res = await fetch(`http://127.0.0.1:${PORT}/checkout-sessions/${encodeURIComponent(id)}/complete`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
      "request-id": randomUUID(),
      [STORE_CONFIRM_HEADER]: STORE_CONFIRM_SECRET,
    },
    body: JSON.stringify({
      payment: {
        instruments: [
          {
            id: `store_${method}`,
            handler_id: "mock_payment_handler",
            type: "card",
            selected: true,
            credential: { type: "token", token: "success_token" },
          },
        ],
      },
    }),
  });
  if (!res.ok) {
    const detail = await res.text();
    console.log(`[confirm] complete failed ${res.status} ${detail.slice(0, 300)}`);
    // 確定できなかったときは、足した手数料を外して元に戻す
    const failed: any = getCheckoutSession(id);
    if (failed && failed.status === "requires_escalation") {
      setCodFee(failed, false);
      saveCheckout(id, failed.status, failed);
    }
    return c.html(page("確定できませんでした", `<h1>確定できませんでした</h1><p>${esc(detail.slice(0, 300))}</p>`), 502);
  }

  // 人が選んだ支払い方法を、AI があとから読める場所(checkout の payment と注文の messages)に書き戻す
  const label = PAYMENT_METHODS[method].label;
  const note = PAYMENT_METHODS[method].note;
  const done: any = getCheckoutSession(id);
  if (done) {
    done.payment = {
      instruments: [
        { id: `store_${method}`, handler_id: STORE_PAGE_HANDLER_ID, type: "store_page", display: { method, label, note } },
      ],
    };
    saveCheckout(id, done.status, done);
    const order: any = done.order?.id ? getOrder(done.order.id) : undefined;
    if (order) {
      order.messages = [
        { type: "info", code: "payment_method", content: `お支払い方法: ${label}(${note})。お客様が店の確認画面で選んで確定しました` },
      ];
      saveOrder(order.id, order);
    }
  }
  storePageTable()
    .prepare(
      "INSERT INTO aclab_store_page (checkout_id, payment_method, confirmed_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(checkout_id) DO UPDATE SET payment_method = excluded.payment_method, confirmed_at = excluded.confirmed_at"
    )
    .run(id, method);
  console.log(`[confirm] ${id} confirmed by buyer on store page (${method})`);
  return c.redirect(`/confirm/${encodeURIComponent(id)}`, 303);
}
