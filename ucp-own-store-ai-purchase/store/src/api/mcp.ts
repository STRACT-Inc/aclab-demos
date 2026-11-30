// UCP の MCP の窓口(仕様 2026-04-08 の MCP binding: checkout-mcp.md / order-mcp.md / catalog/mcp.md)。
// Shopify の ucp-cli のように MCP でしか店と話さない買い手のために置く。
// 商品検索は ACLAB Store の core を直接呼び、Checkout と Order は同じサーバの REST の窓口へ中継する
// (REST 側の検証・在庫・冪等性・署名検証をそのまま通すため)。
// ツールの入力 schema は緩い object にしてある(厳密な schema は未対応。記事で開示する)。
import { createHash, randomUUID } from "node:crypto";
import { type Context } from "hono";
import { findProduct } from "../../aclab/core/data.ts";
import { searchProducts } from "../../aclab/core/catalog.ts";
import { lineId } from "../../aclab/core/cart.ts";
import { UCP_VERSION } from "../utils/config";
import { STORE_CURRENCY } from "../aclab/pricing";
import { INTERNAL_RELAY_HEADER, INTERNAL_RELAY_SECRET } from "../utils/signature";
import { V0825_PREFIX, responseTo0825 } from "../aclab/v0825";

const obj = (description: string) => ({
  type: "object",
  description,
  additionalProperties: true,
});
const META = obj(
  'UCP request metadata: { "ucp-agent": { "profile": "<agent profile URL>" }, "idempotency-key": "<uuid>" }'
);
const ID = { type: "string" };

const TOOLS = [
  ["search_catalog", "この店(ACLAB Store、日本茶・和菓子・キッチン雑貨・アパレル)の商品を探す。商品名は日本語。", { meta: META, catalog: obj("{ query, context? }") }, ["meta", "catalog"]],
  ["create_cart", "カートを作る(買う前のかご。送料は checkout で決まる)。", { meta: META, cart: obj("UCP Cart create payload") }, ["meta", "cart"]],
  ["get_cart", "カートを取得する。", { meta: META, id: ID }, ["meta", "id"]],
  ["update_cart", "カートを更新する(全体を置き換える)。", { meta: META, id: ID, cart: obj("UCP Cart update payload") }, ["meta", "id", "cart"]],
  ["cancel_cart", "カートを取り消す。", { meta: META, id: ID }, ["meta", "id"]],
  ["create_checkout", "Checkout を作る。cart_id を渡すとカートの中身から作る。", { meta: META, checkout: obj("UCP Checkout create payload") }, ["meta", "checkout"]],
  ["get_checkout", "Checkout を取得する。", { meta: META, id: ID }, ["meta", "id"]],
  ["update_checkout", "Checkout を更新する(全体を置き換える)。", { meta: META, id: ID, checkout: obj("UCP Checkout update payload") }, ["meta", "id", "checkout"]],
  ["complete_checkout", "注文を確定する。", { meta: META, id: ID, checkout: obj("UCP Checkout complete payload (payment)") }, ["meta", "id", "checkout"]],
  ["cancel_checkout", "Checkout を取り消す。", { meta: META, id: ID }, ["meta", "id"]],
  ["get_order", "注文を取得する。", { meta: META, id: ID }, ["meta", "id"]],
].map(([name, description, properties, required]) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required },
}));

type Args = Record<string, any>;

const ROUTES: Record<string, (a: Args) => [string, string, unknown?]> = {
  create_cart: (a) => ["POST", "/carts", a.cart],
  get_cart: (a) => ["GET", `/carts/${encodeURIComponent(a.id)}`],
  update_cart: (a) => ["PUT", `/carts/${encodeURIComponent(a.id)}`, { ...a.cart, id: a.id }],
  cancel_cart: (a) => ["POST", `/carts/${encodeURIComponent(a.id)}/cancel`, {}],
  create_checkout: (a) => ["POST", "/checkout-sessions", a.checkout],
  get_checkout: (a) => ["GET", `/checkout-sessions/${encodeURIComponent(a.id)}`],
  update_checkout: (a) => ["PUT", `/checkout-sessions/${encodeURIComponent(a.id)}`, { ...a.checkout, id: a.id }],
  complete_checkout: (a) => ["POST", `/checkout-sessions/${encodeURIComponent(a.id)}/complete`, a.checkout],
  cancel_checkout: (a) => ["POST", `/checkout-sessions/${encodeURIComponent(a.id)}/cancel`, {}],
  get_order: (a) => ["GET", `/orders/${encodeURIComponent(a.id)}`],
};

const money = (amount: number) => ({ amount, currency: STORE_CURRENCY });

/** ACLAB の core の検索(日本語の部分一致、語はすべて含むものだけ)を UCP の catalog search の形にする */
function searchCatalog(a: Args) {
  const query = String(a?.catalog?.query ?? "");
  const result = searchProducts({ query });
  return {
    ucp: {
      version: UCP_VERSION,
      capabilities: { "dev.ucp.shopping.catalog.search": [{ version: UCP_VERSION }] },
    },
    products: result.items.map((item) => {
      const product = findProduct(item.id)!;
      // 説明は { plain } のオブジェクト(商品にもバリアントにも必須。型 DescriptionSchema)
      const description = { plain: product.summary };
      const variants =
        product.variants.length === 0
          ? [{ id: product.id, title: product.name, description, price: money(product.price_jpy), available: product.in_stock }]
          : product.variants.map((v) => ({
              id: lineId(product.id, v.id),
              title: `${product.name}(${v.label})`,
              description: { plain: `${product.summary}(${v.label})` },
              price: money(product.price_jpy),
              available: product.in_stock && v.in_stock,
            }));
      return {
        id: product.id,
        title: product.name,
        description,
        price_range: { min: money(product.price_jpy), max: money(product.price_jpy) },
        variants,
      };
    }),
  };
}

/** 注文やかごを変える操作。冪等キーを必ず決める(同じ要求の再送で二重に作らないため) */
const MUTATING = new Set([
  "create_checkout",
  "update_checkout",
  "complete_checkout",
  "cancel_checkout",
  "create_cart",
  "update_cart",
  "cancel_cart",
]);

type RelayContext = {
  /** 署名で確かめた(または署名の無い要求で名乗られた)買い手の名刺 URL */
  profile?: string;
  /** HTTP ヘッダの Idempotency-Key(署名の対象) */
  headerIdempotencyKey?: string;
  /** 要求本文のハッシュ。meta にもヘッダにも冪等キーが無いときに使う */
  bodyHash: string;
  /** 会員連携のトークン。REST 側でそのまま検証する */
  authorization?: string;
};

async function callTool(origin: string, name: string, args: Args, relay: RelayContext, prefix = "") {
  if (name === "search_catalog") {
    const found = searchCatalog(args);
    return { body: prefix === V0825_PREFIX ? responseTo0825(found) : found, ok: true, status: 200, wwwAuthenticate: undefined };
  }
  const route = ROUTES[name];
  if (!route) throw Object.assign(new Error(`Unknown tool: ${name}`), { rpc: -32602 });
  const [method, path, body] = route(args ?? {});
  const profile = relay.profile;
  const idempotencyKey =
    args?.meta?.["idempotency-key"] ??
    relay.headerIdempotencyKey ??
    (MUTATING.has(name) ? `mcp-${relay.bodyHash}` : randomUUID());
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "idempotency-key": idempotencyKey,
    "request-id": randomUUID(),
    // /mcp の入口で署名を確かめ済み(index.ts の verifySignature)。店の中の中継なので REST 側の再検証を省く
    [INTERNAL_RELAY_HEADER]: INTERNAL_RELAY_SECRET,
  };
  if (profile) headers["ucp-agent"] = `profile="${profile}"`;
  if (relay.authorization) headers["authorization"] = relay.authorization;
  const res = await fetch(origin + prefix + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  console.log(`[mcp] ${name} -> ${method} ${path} ${res.status}`);
  return { body: parsed, ok: res.ok, status: res.status, wwwAuthenticate: res.headers.get("www-authenticate") ?? undefined };
}

// 中継先は自分自身に固定する。要求の Host ヘッダから組み立てると、偽の Host で任意の宛先へ送らせられる(SSRF)
const SELF_ORIGIN = `http://127.0.0.1:${Number(process.env.PORT ?? 3000)}`;

/** 4月版の MCP の窓口(/mcp)。8月版は makeMcpHandler(V0825_PREFIX) で /v/2026-08-25/mcp に置く */
export const handleMcp = (c: Context) => mcpHandler(c, "");
export const makeMcpHandler = (prefix: string) => (c: Context) => mcpHandler(c, prefix);

/** ブラウザで開いた外のサイトからの送信を断る。MCP の HTTP 転送の仕様は、サーバーに Origin の検証を求めている */
function isAllowedMcpRequest(c: Context) {
  if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return false;
  const origin = c.req.header("origin");
  if (!origin) return true; // ブラウザ以外の AI クライアントは Origin を付けない
  try {
    return new URL(origin).host === c.req.header("host");
  } catch {
    return false;
  }
}

async function mcpHandler(c: Context, prefix: string) {
  const origin = SELF_ORIGIN;
  if (!isAllowedMcpRequest(c)) {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Content-Type must be application/json and Origin must be this store" } }, 403);
  }
  let msg: any;
  let raw = "";
  try {
    raw = await c.req.text();
    msg = JSON.parse(raw);
  } catch {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  // 通知(id なし)には本文を返さない
  if (msg.id === undefined || msg.id === null) return c.body(null, 202);
  const reply = (result: unknown) => c.json({ jsonrpc: "2.0", id: msg.id, result });
  try {
    if (msg.method === "initialize") {
      return reply({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "aclab-store-ucp", version: "0.1.0" },
      });
    }
    if (msg.method === "tools/list") return reply({ tools: TOOLS });
    if (msg.method === "tools/call") {
      // 署名の検証(verifySignature)は HTTP ヘッダの UCP-Agent の名刺で鍵を引いている。
      // 中継ではその名刺を使い、meta に別の名刺が書かれていたら断る(なりすまし防止)
      const headerProfile = /profile="([^"]+)"/.exec(c.req.header("ucp-agent") ?? "")?.[1];
      const metaProfile = msg.params?.arguments?.meta?.["ucp-agent"]?.profile;
      if (headerProfile && metaProfile && headerProfile !== metaProfile) {
        return c.json({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "meta.ucp-agent.profile does not match the UCP-Agent header" },
        });
      }
      const { body, ok, status, wwwAuthenticate } = await callTool(origin, msg.params?.name, msg.params?.arguments, {
        profile: headerProfile ?? metaProfile,
        headerIdempotencyKey: c.req.header("idempotency-key") ?? undefined,
        bodyHash: createHash("sha256").update(raw).digest("hex"),
        authorization: c.req.header("authorization") ?? undefined,
      }, prefix);
      // 会員連携の 401/403 は、HTTP の状態と WWW-Authenticate を MCP の応答にもそのまま載せる
      if ((status === 401 || status === 403) && wwwAuthenticate) {
        c.header("WWW-Authenticate", wwwAuthenticate);
        return c.json(
          { jsonrpc: "2.0", id: msg.id, result: { structuredContent: body, content: [{ type: "text", text: JSON.stringify(body) }], isError: true } },
          status as 401 | 403
        );
      }
      return reply({
        structuredContent: body,
        content: [{ type: "text", text: JSON.stringify(body) }],
        isError: !ok,
      });
    }
    return c.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  } catch (e: any) {
    return c.json({ jsonrpc: "2.0", id: msg.id, error: { code: e.rpc ?? -32000, message: String(e.message ?? e) } });
  }
}
