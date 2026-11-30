// UCP の Cart capability(仕様 2026-04-08 cart.md / cart-rest.md)。公式 Node サンプルには無いので ACLAB で足した。
// カートは「買う前のかご」。支払い・状態遷移・確定は無く、小計の見積もりと品揃えの確認だけをする。
// 金額は ACLAB の core で計算し、送料は届け先が決まる checkout で出す(仕様の MAY omit fulfillment totals)。
import { createHash, randomUUID } from "node:crypto";
import { type Context } from "hono";
import { MAX_QUANTITY_PER_LINE } from "../../aclab/core/cart.ts";
import { FREE_SHIPPING_OVER_JPY, SHIPPING_FEE_JPY } from "../../aclab/core/cart.ts";
import { getTransactionsDb } from "../data/db";
import { getInventory } from "../data/inventory";
import { getIdempotencyRecord, saveIdempotencyRecord } from "../data/transactions";
import {
  IdempotencyConflictError,
  InvalidRequestError,
  ResourceNotFoundError,
  ucpErrorResponse,
} from "../utils/ucp_error";
import { UCP_VERSION } from "../utils/config";
import { STORE_CURRENCY, aclabItem, priceAclab } from "./pricing";

type Message = { type: "warning" | "info"; code: string; path?: string; content: string };

function cartsTable() {
  const db = getTransactionsDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS aclab_carts (
      id TEXT PRIMARY KEY,
      data TEXT,
      checkout_id TEXT
    )
  `);
  return db;
}

export function getCartRecord(cartId: string): { cart: any; checkout_id: string | null } | undefined {
  const row = cartsTable().prepare("SELECT data, checkout_id FROM aclab_carts WHERE id = ?").get(cartId) as
    | { data: string; checkout_id: string | null }
    | undefined;
  return row ? { cart: JSON.parse(row.data), checkout_id: row.checkout_id } : undefined;
}

function saveCart(cart: any) {
  cartsTable()
    .prepare("INSERT INTO aclab_carts (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
    .run(cart.id, JSON.stringify(cart));
}

/** checkout を cart_id から作ったときに、カートと checkout を結び付ける(未完了の checkout を返すため) */
export function linkCartToCheckout(cartId: string, checkoutId: string) {
  cartsTable().prepare("UPDATE aclab_carts SET checkout_id = ? WHERE id = ?").run(checkoutId, cartId);
}

const hash = (op: string, body: unknown, id = "") =>
  createHash("sha256").update(JSON.stringify({ op, id, body })).digest("hex");

/** 要求の line_items から、明細・小計・お知らせを作る(数量は 10 個まで、在庫切れは知らせる) */
function buildCart(id: string, req: any) {
  const messages: Message[] = [];
  const lineItems = (req.line_items ?? []).map((li: any, i: number) => {
    const itemId = li?.item?.id;
    const product = itemId ? aclabItem(itemId) : undefined;
    if (!product) throw new InvalidRequestError(`Product ${itemId} not found`);
    let quantity = Number(li.quantity ?? 1);
    if (quantity > MAX_QUANTITY_PER_LINE) {
      messages.push({
        type: "warning",
        code: "quantity_adjusted",
        path: `$.line_items[${i}].quantity`,
        content: `1 つの商品は 1 回のご注文で ${MAX_QUANTITY_PER_LINE} 個までです。${quantity} 個から ${MAX_QUANTITY_PER_LINE} 個に変更しました`,
      });
      quantity = MAX_QUANTITY_PER_LINE;
    }
    if ((getInventory(itemId) ?? 0) < quantity) {
      messages.push({
        type: "warning",
        code: "out_of_stock",
        path: `$.line_items[${i}]`,
        content: `${product.title} は在庫切れです。このままでは注文を確定できません`,
      });
    }
    const amount = product.price * quantity;
    return {
      id: li.id ?? `line_${i + 1}`,
      quantity,
      item: { id: itemId, title: product.title, price: product.price },
      totals: [
        { type: "subtotal", amount },
        { type: "total", amount },
      ],
    };
  });
  const priced = priceAclab(lineItems.map((li: any) => ({ itemId: li.item.id, quantity: li.quantity })));
  messages.push({
    type: "info",
    code: "shipping_estimate",
    content: `送料は届け先が決まってから計算します(国内のみ、全国一律 ${SHIPPING_FEE_JPY} 円、割引後 ${FREE_SHIPPING_OVER_JPY.toLocaleString("ja-JP")} 円以上で無料)`,
  });
  return {
    ucp: {
      version: UCP_VERSION,
      capabilities: { "dev.ucp.shopping.cart": [{ name: "dev.ucp.shopping.cart", version: UCP_VERSION }] },
    },
    id,
    currency: STORE_CURRENCY,
    line_items: lineItems,
    ...(req.buyer ? { buyer: req.buyer } : {}),
    ...(req.context ? { context: req.context } : {}),
    totals: [
      { type: "subtotal", amount: priced.subtotal_jpy },
      { type: "total", amount: priced.subtotal_jpy },
    ],
    messages,
  };
}

/** 冪等キーの扱いは checkout と同じ(同じキーで中身が違えば 409、同じなら前の応答) */
function replay(c: Context, op: string, body: unknown, id: string) {
  const key = c.req.header("Idempotency-Key");
  if (!key) return { key: undefined, requestHash: "", response: undefined };
  const requestHash = hash(op, body, id);
  const record = getIdempotencyRecord(key);
  if (record) {
    if (record.request_hash !== requestHash) {
      return { key, requestHash, response: ucpErrorResponse(c, new IdempotencyConflictError("Idempotency key reused with different parameters")) };
    }
    return { key, requestHash, response: c.json(JSON.parse(record.response_body), record.response_status as any) };
  }
  return { key, requestHash, response: undefined };
}

export const createCart = async (c: Context) => {
  const body = await c.req.json();
  const r = replay(c, "create_cart", body, "");
  if (r.response) return r.response;
  try {
    const cart = buildCart(`cart_${randomUUID()}`, body);
    saveCart(cart);
    if (r.key) saveIdempotencyRecord(r.key, r.requestHash, 201, JSON.stringify(cart));
    return c.json(cart, 201);
  } catch (e) {
    return ucpErrorResponse(c, e instanceof InvalidRequestError ? e : new InvalidRequestError(String(e)));
  }
};

export const getCart = async (c: Context) => {
  const id = c.req.param("id") ?? "";
  const record = getCartRecord(id);
  if (!record) return ucpErrorResponse(c, new ResourceNotFoundError(`Cart ${id} not found`));
  return c.json(record.cart, 200);
};

export const updateCart = async (c: Context) => {
  const id = c.req.param("id") ?? "";
  const body = await c.req.json();
  const r = replay(c, "update_cart", body, id);
  if (r.response) return r.response;
  const record = getCartRecord(id);
  if (!record) return ucpErrorResponse(c, new ResourceNotFoundError(`Cart ${id} not found`));
  try {
    // 更新は全体の置き換え。buyer と context は送られたときだけ置き換える
    const cart = buildCart(id, {
      ...body,
      buyer: body.buyer ?? record.cart.buyer,
      context: body.context ?? record.cart.context,
    });
    saveCart(cart);
    if (r.key) saveIdempotencyRecord(r.key, r.requestHash, 200, JSON.stringify(cart));
    return c.json(cart, 200);
  } catch (e) {
    return ucpErrorResponse(c, e instanceof InvalidRequestError ? e : new InvalidRequestError(String(e)));
  }
};

/** 取り消すとカートを消し、消す前の内容を返す(公式 Python サンプルと同じ)。以後の操作は not_found */
export const cancelCart = async (c: Context) => {
  const id = c.req.param("id") ?? "";
  const r = replay(c, "cancel_cart", {}, id);
  if (r.response) return r.response;
  const record = getCartRecord(id);
  if (!record) return ucpErrorResponse(c, new ResourceNotFoundError(`Cart ${id} not found`));
  cartsTable().prepare("DELETE FROM aclab_carts WHERE id = ?").run(id);
  if (r.key) saveIdempotencyRecord(r.key, r.requestHash, 200, JSON.stringify(record.cart));
  return c.json(record.cart, 200);
};
