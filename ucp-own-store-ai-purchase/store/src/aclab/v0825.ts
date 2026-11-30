// 仕様 2026-08-25 版への対応(4月版との両対応)。
// 店の中身(公式 Node サンプル由来の REST)は 4月版のまま動かし、8月版の窓口では要求を 4月版に、応答を 8月版に変換する。
//   /.well-known/ucp                    8月版の名刺。supported_versions で 4月版の名刺の場所を案内する(8月版 overview の SHOULD)
//   /.well-known/ucp/2026-04-08          4月版の名刺(公式テスト向けに /v/2026-04-08/.well-known/ucp でも同じものを返す)
//   /v/2026-08-25/...                    8月版の REST の窓口
//   /v/2026-08-25/mcp                    8月版の MCP の窓口
// 公式テスト(conformance)は 4月版が対象なので、4月版の名刺に向けて回す。
import { randomUUID } from "node:crypto";
import { type Context } from "hono";
import { STORE_BASE_URL } from "./confirm";
import { INTERNAL_RELAY_HEADER, INTERNAL_RELAY_SECRET } from "../utils/signature";

export const V0408 = "2026-04-08";
export const V0825 = "2026-08-25";
export const V0825_PREFIX = `/v/${V0825}`;
/** 名刺の一番上をどちらの版にするか。既定は 8月版 */
export const ROOT_VERSION = process.env.UCP_ROOT_VERSION ?? V0825;
const PORT = Number(process.env.PORT ?? 3000);

/** 8月版での capability の仕様の場所(拡張は shopping/extensions/ の下に移った) */
const SPEC_PATHS: Record<string, string> = {
  "dev.ucp.shopping.checkout": "shopping/checkout",
  "dev.ucp.shopping.order": "shopping/order",
  "dev.ucp.shopping.cart": "shopping/cart",
  "dev.ucp.shopping.catalog.search": "shopping/catalog/search",
  "dev.ucp.shopping.discount": "shopping/extensions/discount",
  "dev.ucp.shopping.fulfillment": "shopping/extensions/fulfillment",
  "dev.ucp.shopping.buyer_consent": "shopping/extensions/buyer-consent",
  "dev.ucp.common.identity_linking": "common/identity-linking/",
};

/** 4月版の名刺を 8月版の名刺に変換する */
export function profileTo0825(p0408: any) {
  const ucp = p0408.ucp;
  const capabilities: Record<string, any[]> = {};
  for (const [name, entries] of Object.entries<any[]>(ucp.capabilities)) {
    const schema = entries[0]?.schema?.replace(`/${V0408}/`, `/${V0825}/`);
    capabilities[name] = entries.map((e) => ({
      ...e,
      version: V0825,
      spec: `https://ucp.dev/${V0825}/specification/${SPEC_PATHS[name] ?? name}`,
      ...(schema ? { schema } : {}),
    }));
  }
  // 決済の取扱説明書は 8月版で形が変わった(name・config_schema・instrument_schemas が無くなり schema に)
  const payment_handlers: Record<string, any[]> = {};
  for (const [name, entries] of Object.entries<any[]>(ucp.payment_handlers)) {
    payment_handlers[name] = entries.map(({ name: _n, config_schema, instrument_schemas: _i, ...rest }) => ({
      ...rest,
      version: V0825,
      ...(config_schema ? { schema: String(config_schema).replace(`/${V0408}/`, `/${V0825}/`) } : {}),
    }));
  }
  return {
    ucp: {
      version: V0825,
      supported_versions: { [V0408]: `${STORE_BASE_URL}/.well-known/ucp/${V0408}` },
      services: {
        "dev.ucp.shopping": [
          {
            version: V0825,
            spec: `https://ucp.dev/${V0825}/specification/overview/`,
            transport: "rest",
            endpoint: `${STORE_BASE_URL}${V0825_PREFIX}`,
            schema: `https://ucp.dev/${V0825}/services/shopping/rest.openapi.json`,
          },
          {
            version: V0825,
            spec: `https://ucp.dev/${V0825}/specification/overview/`,
            transport: "mcp",
            endpoint: `${STORE_BASE_URL}${V0825_PREFIX}/mcp`,
            schema: `https://ucp.dev/${V0825}/services/shopping/mcp.openrpc.json`,
          },
        ],
      },
      capabilities,
      payment_handlers,
    },
    // 署名用の鍵は signing_keys[] から keys[] に一本化された(#566)
    keys: p0408.signing_keys ?? [], // gitleaks:allow (公開鍵の一覧を移すだけで、秘密の値は無い)
  };
}

// ---- 要求(8月版 → 4月版) ----

export function requestTo0408(body: any): any {
  if (!body || typeof body !== "object") return body;
  const b = structuredClone(body);
  for (const m of b.fulfillment?.methods ?? []) {
    // 8月版は届け先に type(shipping_address など)が要る。4月版には無いので外す
    for (const d of m.destinations ?? []) delete d.type;
  }
  // 8月版の購入者の同意は逆ドメインの map。4月版の店は同意を使わないので外す
  if (b.buyer && b.buyer.consent && typeof b.buyer.consent === "object") delete b.buyer.consent;
  return b;
}

// ---- 応答(4月版 → 8月版) ----

const asDescription = (v: unknown) => (typeof v === "string" ? { plain: v } : v);

export function responseTo0825(body: any): any {
  if (!body || typeof body !== "object") return body;
  const b = structuredClone(body);
  if (b.ucp) {
    b.ucp.version = V0825;
    for (const entries of Object.values<any>(b.ucp.capabilities ?? {})) {
      for (const e of entries) if (e.version === V0408) e.version = V0825;
    }
  }
  for (const m of b.fulfillment?.methods ?? []) {
    for (const d of m.destinations ?? []) {
      if (!d.type) d.type = d.address ? "business_location" : "shipping_address";
    }
    for (const g of m.groups ?? []) {
      for (const o of g.options ?? []) if (o.description !== undefined) o.description = asDescription(o.description);
    }
  }
  for (const e of b.fulfillment?.expectations ?? []) {
    if (e.destination && !e.destination.type) e.destination.type = "shipping_address";
  }
  return b;
}

/** /v/2026-08-25/... の REST。店の中の 4月版の REST へ中継し、応答を 8月版に変換する */
export async function relay0825(c: Context) {
  const path = c.req.path.slice(V0825_PREFIX.length) || "/";
  const method = c.req.method;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "request-id": c.req.header("request-id") ?? randomUUID(),
    // 8月版の窓口で署名を確かめ済み(index.ts の verifySignature)。店の中の中継なので再検証を省く
    [INTERNAL_RELAY_HEADER]: INTERNAL_RELAY_SECRET,
  };
  for (const h of ["idempotency-key", "ucp-agent", "authorization", "simulation-secret"]) {
    const v = c.req.header(h);
    if (v) headers[h] = v;
  }
  // 店の中は 4月版で処理するので、UCP-Agent の版の指定は外して中継する
  if (headers["ucp-agent"]) headers["ucp-agent"] = headers["ucp-agent"].replace(/;\s*version="[^"]*"/, "");
  let body: string | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const raw = await c.req.text();
    let parsed: unknown;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      return c.json({ messages: [{ type: "error", code: "invalid_request", content: "Request body is not valid JSON", severity: "unrecoverable" }] }, 400);
    }
    body = parsed === undefined ? undefined : JSON.stringify(requestTo0408(parsed));
  }
  const query = new URL(c.req.url).search;
  const res = await fetch(`http://127.0.0.1:${PORT}${path}${query}`, { method, headers, body });
  const text = await res.text();
  const www = res.headers.get("www-authenticate");
  if (www) c.header("WWW-Authenticate", www);
  let out: any;
  try {
    out = responseTo0825(JSON.parse(text));
  } catch {
    return c.body(text, res.status as any);
  }
  return c.json(out, res.status as any);
}
