// Copyright 2026 UCP Authors
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// Modified by Agentic Commerce Lab (STRACT, Inc.), 2026-10: ポートと DB の場所を環境変数で指定できるように、/mcp と店の確認画面(/confirm/:id)を追加。確認画面に回す設定では complete の payment を任意に。Cart の窓口と、cart_id だけの checkout 作成の受け付け。/mcp にも署名の検証。待ち受けを 127.0.0.1 に限り、会員の関門を cart_id の経路にもかける

import { serve } from "@hono/node-server";
import { zValidator } from "@hono/zod-validator";
import { type Context, Hono } from "hono";
import { requestId } from "hono/request-id";
import { pinoHttp } from "pino-http";

import { CheckoutService } from "./api/checkout";
import { DiscoveryService } from "./api/discovery";
import { OrderService } from "./api/order";
import { TestingService } from "./api/testing";
import { handleMcp, makeMcpHandler } from "./api/mcp";
import { ROOT_VERSION, V0408, V0825, V0825_PREFIX, profileTo0825, relay0825 } from "./aclab/v0825";
import { PROFILE_CACHE_CONTROL } from "./api/discovery";
import { CONFIRM_ON_STORE_PAGE, isStoreConfirmed, showConfirmPage, submitConfirmPage } from "./aclab/confirm";
import { z } from "zod";
import { cancelCart, createCart, getCart, getCartRecord, updateCart } from "./aclab/cart";
import {
  IDENTITY_LINKING,
  SCOPE_CHECKOUT_MANAGE,
  SCOPE_ORDER_READ,
  authorizationServerMetadata,
  bearerChallenge,
  memberOfCheckout,
  protectedResourceMetadata,
  readBearer,
  revokeEndpoint,
  showAuthorize,
  submitAuthorize,
  tokenEndpoint,
} from "./aclab/identity";
import { getCheckoutSession, getOrder } from "./data/transactions";
import { type MiddlewareHandler } from "hono";
import { CartCreateRequestSchema, CartUpdateRequestSchema } from "@ucp-js/sdk";
import { initDbs } from "./data/db";
import {
  ExtendedCheckoutCreateRequestSchema,
  ExtendedCheckoutUpdateRequestSchema,
  CheckoutCompleteRequestSchema,
  OrderSchema,
} from "./models";
import { verifySignature } from "./utils/signature";
import { IdParamSchema, prettyValidation } from "./utils/validation";
import { signingKey } from "./utils/webhook_signer";

const app = new Hono();

initDbs(
  process.env.PRODUCTS_DB ?? "databases/products.db",
  process.env.TRANSACTIONS_DB ?? "databases/transactions.db"
);

// Load (and thereby validate) the webhook-signing identity up front: a
// misconfigured WEBHOOK_SIGNING_KEY must abort the boot loudly, not surface
// as a swallowed per-delivery error that silently degrades every webhook.
signingKey();

const checkoutService = new CheckoutService();
const orderService = new OrderService();
const discoveryService = new DiscoveryService();
const testingService = new TestingService(checkoutService);

// Setup logging for each request
app.use(requestId());
app.use(async (c: Context, next: () => Promise<void>) => {
  c.env.incoming.id = c.var.requestId;

  await new Promise<void>((resolve) =>
    pinoHttp({
      quietReqLogger: true,
      transport: {
        target: "pino-http-print",
        options: {
          destination: 1,
          all: true,
          translateTime: true,
        },
      },
    })(c.env.incoming, c.env.outgoing, () => resolve())
  );

  c.set("logger", c.env.incoming.log);

  await next();
});

// Middleware for Version Negotiation
app.use(async (c: Context, next: () => Promise<void>) => {
  const ucpAgent = c.req.header("UCP-Agent");
  if (ucpAgent) {
    // Simple regex to find version="YYYY-MM-DD"
    const match = ucpAgent.match(/version="([^"]+)"/);
    if (match) {
      const clientVersion = match[1];
      // ACLAB: 8月版の窓口(/v/2026-08-25)では 8月版を基準にする
      const serverVersion = c.req.path.startsWith(V0825_PREFIX) ? V0825 : discoveryService.ucpVersion;
      // Simple string comparison for now, assuming ISO dates.
      // Ideally we'd parse and check compatibility.
      if (clientVersion > serverVersion) {
        return c.json(
          {
            ucp: {
              version: serverVersion,
              status: "error",
            },
            messages: [
              {
                type: "error",
                code: "VERSION_UNSUPPORTED",
                content: `Version ${clientVersion} is not supported. This merchant implements version ${serverVersion}.`,
                severity: "unrecoverable",
              },
            ],
          },
          422
        );
      }
    }
  }
  await next();
});

/* Discovery endpoints */
// The discovery profile is served unverified: it is the public document a
// platform must be able to read before it can sign anything.
// ACLAB: 名刺は 8月版を一番上に置き、4月版の名刺は supported_versions で案内する
app.get("/.well-known/ucp", (c) => {
  if (ROOT_VERSION !== V0825) return discoveryService.getMerchantProfile(c);
  c.header("Cache-Control", PROFILE_CACHE_CONTROL);
  return c.json(profileTo0825(discoveryService.buildProfile(c)));
});
app.get(`/.well-known/ucp/${V0408}`, discoveryService.getMerchantProfile);
// 公式テスト(4月版)は server_url を起点に /.well-known/ucp と /testing/... を呼ぶので、4月版の起点を別に用意する
app.get(`/v/${V0408}/.well-known/ucp`, discoveryService.getMerchantProfile);

/* 8月版の窓口(ACLAB で追加)。要求を 4月版に、応答を 8月版に変換する */
app.post(`${V0825_PREFIX}/mcp`, verifySignature, makeMcpHandler(V0825_PREFIX));
app.all(`${V0825_PREFIX}/*`, verifySignature, relay0825);

/* UCP の MCP の窓口(ACLAB で追加) */
app.post("/mcp", verifySignature, handleMcp);

// 人がボタンを押す画面(確認画面と会員連携の同意画面)は、他のサイトに埋め込ませない(クリックジャッキング対策)
const denyFraming: MiddlewareHandler = async (c, next) => {
  await next();
  c.header("X-Frame-Options", "DENY");
  c.header("Content-Security-Policy", "frame-ancestors 'none'");
};

/* 店の確認画面(ACLAB で追加)。人がここで注文を確定する */
app.get("/confirm/:id", denyFraming, showConfirmPage);
app.post("/confirm/:id", denyFraming, submitConfirmPage);

// 会員に結び付いた checkout(会員情報と住所録が入っている)は、同じ会員のトークン(checkout:manage)が無いと読み書きできない。
// 例外は、店の確認画面で人が押した確定(店の中からの呼び出し)だけ
function memberCheckoutDenial(c: Context, checkoutId: string): Response | undefined {
  if (!IDENTITY_LINKING || isStoreConfirmed(c)) return undefined;
  const owner = memberOfCheckout(checkoutId);
  if (!owner) return undefined;
  const bearer = readBearer(c);
  if (bearer.kind === "none") return bearerChallenge(c, "identity_required");
  if (bearer.kind === "invalid") return bearerChallenge(c, "identity_required", { invalid: bearer });
  if (!bearer.scopes.includes(SCOPE_CHECKOUT_MANAGE)) return bearerChallenge(c, "insufficient_scope", { scope: SCOPE_CHECKOUT_MANAGE });
  if (bearer.member.id !== owner) {
    return c.json({ ucp: { version: "2026-04-08", status: "error" }, messages: [{ type: "error", code: "RESOURCE_NOT_FOUND", content: "Checkout session not found", severity: "unrecoverable" }] }, 404);
  }
  return undefined;
}
const memberCheckoutGate: MiddlewareHandler = async (c, next) => memberCheckoutDenial(c, c.req.param("id") ?? "") ?? next();

// cart_id から作る要求では、同じカートに未完了の checkout があると店はそれを返す(cart.md)。
// その checkout が会員のものなら同じ関門をかけ、カート ID だけで会員の情報を引き出させない
const cartCheckoutGate: MiddlewareHandler = async (c, next) => {
  const body: any = await c.req.json().catch(() => undefined);
  const existingId = typeof body?.cart_id === "string" ? getCartRecord(body.cart_id)?.checkout_id : undefined;
  const existing: any = existingId ? getCheckoutSession(existingId) : undefined;
  const open = existing && existing.status !== "completed" && existing.status !== "canceled";
  return (open && memberCheckoutDenial(c, existing.id)) || next();
};

/* Checkout Capability endpoints */
// Every business endpoint below verifies RFC 9421 request signatures via
// verifySignature (enforced when REQUIRE_SIGNATURES=true, verify-and-log
// otherwise), mirroring the Python reference server.
app.post(
  "/checkout-sessions",
  verifySignature,
  cartCheckoutGate,
  // ACLAB: cart_id から作るときは line_items をかごの中身で置き換えるので、省略されていても受け付ける
  // (仕様の型は line_items を必須にしているが、未マージの公式テスト PR #108 は cart_id だけを送る)
  zValidator(
    "json",
    z.preprocess(
      (b: any) => (b && typeof b === "object" && b.cart_id && b.line_items === undefined ? { ...b, line_items: [] } : b),
      ExtendedCheckoutCreateRequestSchema
    ),
    prettyValidation
  ),
  checkoutService.createCheckout
);
app.get(
  "/checkout-sessions/:id",
  verifySignature,
  zValidator("param", IdParamSchema, prettyValidation),
  memberCheckoutGate,
  checkoutService.getCheckout
);
app.put(
  "/checkout-sessions/:id",
  verifySignature,
  zValidator("param", IdParamSchema, prettyValidation),
  memberCheckoutGate,
  zValidator("json", ExtendedCheckoutUpdateRequestSchema, prettyValidation),
  checkoutService.updateCheckout
);
app.post(
  "/checkout-sessions/:id/complete",
  verifySignature,
  zValidator("param", IdParamSchema, prettyValidation),
  memberCheckoutGate,
  // ACLAB: 確認画面に回す設定では、支払いは店の画面で選ぶので payment を必須にしない
  zValidator(
    "json",
    CONFIRM_ON_STORE_PAGE
      ? CheckoutCompleteRequestSchema.extend({ payment: z.any().optional() })
      : CheckoutCompleteRequestSchema,
    prettyValidation
  ),
  checkoutService.completeCheckout
);
app.post(
  "/checkout-sessions/:id/cancel",
  verifySignature,
  zValidator("param", IdParamSchema, prettyValidation),
  memberCheckoutGate,
  checkoutService.cancelCheckout
);

/* Cart Capability endpoints(ACLAB で追加。公式 Node サンプルには無い) */
app.post("/carts", verifySignature, zValidator("json", CartCreateRequestSchema, prettyValidation), createCart);
app.get("/carts/:id", verifySignature, zValidator("param", IdParamSchema, prettyValidation), getCart);
app.put(
  "/carts/:id",
  verifySignature,
  zValidator("param", IdParamSchema, prettyValidation),
  zValidator("json", CartUpdateRequestSchema, prettyValidation),
  updateCart
);
app.post("/carts/:id/cancel", verifySignature, zValidator("param", IdParamSchema, prettyValidation), cancelCart);

/* 会員連携(ACLAB で追加): 認可サーバ(RFC 8414 / 7636 / 9207 / 7009)と保護対象のメタデータ(RFC 9728) */
if (IDENTITY_LINKING) {
  app.get("/.well-known/oauth-authorization-server", authorizationServerMetadata);
  app.get("/.well-known/oauth-protected-resource", protectedResourceMetadata);
  app.get("/oauth/authorize", denyFraming, showAuthorize);
  app.post("/oauth/authorize", denyFraming, submitAuthorize);
  app.post("/oauth/token", tokenEndpoint);
  app.post("/oauth/revoke", revokeEndpoint);
}

// 会員の注文(会員のトークンで作った checkout の注文)は、会員のトークン(order:read)が無いと読めない。
// ゲストの注文はこれまでどおり読める(仕様: 会員連携は体験を上げるもので、門ではない)
const memberOrderGate: MiddlewareHandler = async (c, next) => {
  if (!IDENTITY_LINKING) return next();
  const order = getOrder(c.req.param("id") ?? "");
  const owner = order ? memberOfCheckout(order.checkout_id) : undefined;
  if (!owner) return next();
  const bearer = readBearer(c);
  if (bearer.kind === "none") return bearerChallenge(c, "identity_required");
  if (bearer.kind === "invalid") return bearerChallenge(c, "identity_required", { invalid: bearer });
  if (!bearer.scopes.includes(SCOPE_ORDER_READ)) return bearerChallenge(c, "insufficient_scope", { scope: SCOPE_ORDER_READ });
  if (bearer.member.id !== owner) {
    return c.json({ ucp: { version: "2026-04-08", status: "error" }, messages: [{ type: "error", code: "RESOURCE_NOT_FOUND", content: "Order not found", severity: "unrecoverable" }] }, 404);
  }
  return next();
};

/* Order Capability endpoints */
app.get(
  "/orders/:id",
  verifySignature,
  zValidator("param", IdParamSchema, prettyValidation),
  memberOrderGate,
  orderService.getOrder
);
app.put(
  "/orders/:id",
  verifySignature,
  zValidator("param", IdParamSchema, prettyValidation),
  memberOrderGate,
  zValidator("json", OrderSchema, prettyValidation),
  orderService.updateOrder
);

/* Testing endpoints */
app.post(
  "/testing/simulate-shipping/:id",
  verifySignature,
  zValidator("param", IdParamSchema, prettyValidation),
  testingService.shipOrder
);
app.post(
  `/v/${V0408}/testing/simulate-shipping/:id`,
  verifySignature,
  zValidator("param", IdParamSchema, prettyValidation),
  testingService.shipOrder
);

serve(
  {
    fetch: app.fetch,
    port: Number(process.env.PORT ?? 3000),
    // ACLAB: 手元のデモなので、同じネットワークの他の機器からは届かないよう 127.0.0.1 だけで待ち受ける
    hostname: process.env.HOST ?? "127.0.0.1",
  },
  (info) => {
    console.log(`Server is running on http://localhost:${info.port}`);
  }
);
