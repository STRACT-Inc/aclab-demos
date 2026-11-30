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
// Modified by Agentic Commerce Lab (STRACT, Inc.), 2026-10: 価格・割引・送料を ACLAB Store の core で計算し、通貨を JPY に。確定を店の確認画面に回す分岐、クーポンのお知らせ、注文ページの URL を追加・修正。数量・種類の上限、届け先の自動選択、cart_id からの作成

import { createHash } from "crypto";
import { type Context } from "hono";
import { MAX_LINES, MAX_QUANTITY_PER_LINE } from "../../aclab/core/cart.ts";
import { getCartRecord, linkCartToCheckout } from "../aclab/cart";
import {
  IDENTITY_LINKING,
  SCOPE_CHECKOUT_MANAGE,
  bearerChallenge,
  linkCheckoutToMember,
  memberDestinations,
  memberOfCheckout,
  readBearer,
} from "../aclab/identity";
import {
  JP_SHIPPING_OPTION_ID,
  SHIPPABLE_COUNTRIES,
  SHIPPING_OPTION_DESCRIPTION,
  STORE_CURRENCY,
  aclabItem,
  priceAclab,
  resolveCodes,
  shippingOptionTitle,
} from "../aclab/pricing";
import {
  CONFIRM_ON_STORE_PAGE,
  STORE_BASE_URL,
  escalateToStorePage,
  isStoreConfirmed,
  preferredMethodFrom,
} from "../aclab/confirm";
import { v4 as uuidv4 } from "uuid";
import { z } from "zod";
import { UCP_VERSION } from "../utils/config";

import {
  getCheckoutSession,
  getIdempotencyRecord,
  getInventory,
  getOrder,
  getProduct,
  logRequest,
  releaseStock,
  reserveStock,
  saveCheckout,
  saveIdempotencyRecord,
  saveOrder,
} from "../data";
import {
  CheckoutResponseStatusSchema,
  type Buyer,
  type Expectation,
  type ExpectationLineItem,
  type ExtendedCheckoutCreateRequest,
  type ExtendedCheckoutResponse,
  type ExtendedCheckoutUpdateRequest,
  ExtendedPaymentCredentialSchema,
  type FulfillmentDestinationRequest,
  type FulfillmentDestinationResponse,
  type FulfillmentOption,
  type FulfillmentRequest,
  type FulfillmentResponse,
  type LineItemCreateRequest,
  type LineItemResponse,
  type Order,
  type OrderLineItem,
  type PaymentCreateRequest,
  CheckoutCompleteRequestSchema,
  type CheckoutCompleteRequest,
  type PostalAddress,
} from "../models";
import {
  CheckoutNotModifiableError,
  IdempotencyConflictError,
  InvalidRequestError,
  OutOfStockError,
  PaymentFailedError,
  ResourceNotFoundError,
  UcpError,
  ucpErrorResponse,
} from "../utils/ucp_error";
import { signRequest } from "../utils/signature";
import { signingKey } from "../utils/webhook_signer";
import { type IdParamContext } from "../utils/validation";

// zCompleteCheckoutRequest and CompleteCheckoutRequest are now imported from SDK models

/**
 * Service for managing checkout sessions.
 */
export class CheckoutService {
  private computeHash(
    operation: string,
    data: unknown,
    resourceId?: string
  ): string {
    // Scope the fingerprint to the operation and, for update/complete/cancel,
    // the target checkout id — so a key cannot replay a different checkout or
    // a different operation. Mirrors the Python sample's idempotency scoping.
    // resourceId is always present (null for create), matching the Python
    // payload shape.
    const payload = {
      operation,
      resourceId: resourceId ?? null,
      data,
    };
    const replacer = (_key: string, value: unknown) =>
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? Object.keys(value as Record<string, unknown>)
            .sort()
            .reduce<Record<string, unknown>>((sorted, k) => {
              sorted[k] = (value as Record<string, unknown>)[k];
              return sorted;
            }, {})
        : value;
    return createHash("sha256")
      .update(JSON.stringify(payload, replacer))
      .digest("hex");
  }

  private async parseAgentProfile(
    ucpAgentHeader: string | undefined
  ): Promise<{ webhook_url?: string } | undefined> {
    if (!ucpAgentHeader) return undefined;

    const match = ucpAgentHeader.match(/profile="([^"]+)"/);
    if (!match) return undefined;

    const profileUri = match[1];

    try {
      let profileData:
        | {
            ucp?: {
              capabilities?: Record<
                string,
                Array<{
                  name: string;
                  config?: { webhook_url?: string };
                }>
              >;
            };
          }
        | undefined;

      if (profileUri.startsWith("data:")) {
        const base64Data = profileUri.split(",")[1];
        if (base64Data) {
          const jsonStr = Buffer.from(base64Data, "base64").toString("utf-8");
          profileData = JSON.parse(jsonStr);
        }
      } else if (profileUri.startsWith("http")) {
        const response = await fetch(profileUri);
        if (response.ok) {
          profileData = (await response.json()) as typeof profileData;
        }
      }

      if (profileData && profileData.ucp && profileData.ucp.capabilities) {
        const orderCaps =
          profileData.ucp.capabilities["dev.ucp.shopping.order"];
        if (orderCaps && orderCaps.length > 0) {
          const orderCap = orderCaps[0];
          if (orderCap && orderCap.config && orderCap.config.webhook_url) {
            return { webhook_url: orderCap.config.webhook_url };
          }
        }
      }
    } catch (e) {
      console.warn("Failed to fetch or parse agent profile", e);
    }
    return undefined;
  }

  /**
   * Notifies the configured platform webhook of an order event.
   *
   * Per the UCP REST OpenAPI (`webhooks.orderEvent`), the request body is the
   * order object itself (`#/components/schemas/order`); the event type is
   * conveyed out of band in the `X-Event-Type` header. The body must always be
   * a valid order, so no notification is sent when there is no order to deliver.
   */
  private async notifyWebhook(
    checkout: ExtendedCheckoutResponse,
    eventType: string,
    baseUrl: string
  ): Promise<void> {
    if (!checkout.platform?.webhook_url) {
      return;
    }

    let orderData: Order | undefined = undefined;
    if (checkout.order) {
      orderData = getOrder(checkout.order.id);
    }

    if (!orderData) {
      console.warn(
        `Skipping ${eventType} webhook for checkout ${checkout.id}: no order to deliver`
      );
      return;
    }

    const webhookUrl = checkout.platform.webhook_url;
    // Serialize exactly once: the signed Content-Digest and the wire body
    // must be the same bytes (order.md, Webhook Signature Verification).
    const body = Buffer.from(JSON.stringify(orderData), "utf-8");
    const webhookId = uuidv4();
    const headers = {
      "Content-Type": "application/json",
      "X-Event-Type": eventType,
      "Webhook-Id": webhookId,
      "Webhook-Timestamp": Math.floor(Date.now() / 1000).toString(),
      // A webhook POST is a state-changing request, so the signed-component
      // table requires idempotency-key (signatures.md). The event id doubles
      // as the key: retries carry the same value, letting the platform
      // deduplicate redelivered events.
      "Idempotency-Key": webhookId,
      // Sign AS this business: the profile URL platforms fetch our
      // signing_keys[] from (order.md requires UCP-Agent on deliveries).
      "UCP-Agent": `profile="${baseUrl}/.well-known/ucp"`,
    };
    const maxAttempts = 3;

    // Delivery failures never propagate into the order flow: a webhook URL
    // the signer cannot handle, or a signing-identity error, degrades to a
    // logged failure exactly like an undeliverable receiver (the Python
    // reference's outer except Exception behaves the same way).
    try {
      const { privateKey, kid } = signingKey();

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        // Re-sign per attempt so the signature's `created` timestamp reflects
        // the actual send time of each delivery attempt.
        const additions = signRequest(
          privateKey,
          kid,
          "POST",
          webhookUrl,
          headers,
          body,
          undefined,
          ["webhook-id", "webhook-timestamp", "x-event-type"]
        );
        try {
          const response = await fetch(webhookUrl, {
            method: "POST",
            headers: { ...headers, ...additions },
            body,
            // A redirect transparently followed would re-POST to a URL the
            // signature does not cover; surface 3xx as a response instead
            // (the Python reference's httpx client does not follow either).
            redirect: "manual",
          });
          if (response.ok) {
            return;
          }
          if (response.status < 500) {
            console.error(
              `Webhook at ${webhookUrl} rejected delivery with status ${response.status}`
            );
            return;
          }
        } catch (e) {
          if (attempt === maxAttempts) {
            console.error(`Failed to notify webhook at ${webhookUrl}`, e);
            return;
          }
        }

        if (attempt < maxAttempts) {
          await new Promise((resolve) =>
            setTimeout(resolve, 100 * 2 ** (attempt - 1))
          );
        }
      }

      console.error(
        `Failed to notify webhook at ${webhookUrl} after ${maxAttempts} attempts`
      );
    } catch (e) {
      console.error(`Failed to notify webhook at ${webhookUrl}`, e);
    }
  }

  private addressesMatch(
    addr1: FulfillmentDestinationResponse,
    addr2: FulfillmentDestinationRequest
  ): boolean {
    return (
      addr1.street_address === addr2.street_address &&
      addr1.address_locality === addr2.address_locality &&
      addr1.address_region === addr2.address_region &&
      addr1.address_country === addr2.address_country &&
      addr1.postal_code === addr2.postal_code
    );
  }

  private constructFulfillmentResponse(
    reqFulfillment: FulfillmentRequest | undefined,
    lineItems: LineItemResponse[],
    buyer?: Buyer | null,
    existingFulfillment?: FulfillmentResponse
  ): FulfillmentResponse | undefined {
    if (!reqFulfillment) {
      return undefined;
    }

    const isKnownCustomer = buyer?.email === "john.doe@example.com";
    const mockDestinations: FulfillmentDestinationResponse[] = isKnownCustomer
      ? [
          {
            id: "addr_1",
            address_country: "US",
            street_address: "123 Main St",
            address_locality: "Springfield",
            address_region: "IL",
            postal_code: "62704",
            first_name: "John",
            last_name: "Doe",
          },
          {
            id: "addr_2",
            address_country: "US",
            street_address: "456 Oak Ave",
            address_locality: "Metropolis",
            address_region: "NY",
            postal_code: "10012",
            first_name: "John",
            last_name: "Doe",
          },
        ]
      : [];

    return {
      methods: (reqFulfillment.methods || []).map((m) => {
        let destinations: FulfillmentDestinationResponse[] | undefined =
          undefined;
        if (m.destinations && Array.isArray(m.destinations)) {
          destinations = m.destinations.map(
            (d): FulfillmentDestinationResponse => {
              if (!d.id) {
                const matched = mockDestinations.find((md) =>
                  this.addressesMatch(md, d)
                );
                if (matched) {
                  return {
                    ...d,
                    id: matched.id,
                  } as FulfillmentDestinationResponse;
                }
              }
              return {
                ...d,
                id: d.id || `dest_${uuidv4()}`,
              } as FulfillmentDestinationResponse;
            }
          );
        } else if (existingFulfillment && existingFulfillment.methods) {
          const targetType = m.type || "shipping";
          const existingMethod = existingFulfillment.methods.find(
            (em) => em.type === targetType
          );
          if (existingMethod && existingMethod.destinations) {
            destinations = existingMethod.destinations;
          }
        } else if (isKnownCustomer) {
          destinations = mockDestinations;
        }

        const groups = (m.groups || []).map((g) => ({
          id: `group_${uuidv4()}`,
          line_item_ids: lineItems.map((li) => li.id),
          selected_option_id: g.selected_option_id,
          options: [], // Will be populated in recalculateTotals
        }));

        return {
          id: `method_${uuidv4()}`,
          type: m.type || "shipping",
          line_item_ids: lineItems.map((li) => li.id),
          ...(destinations ? { destinations } : {}),
          selected_destination_id: m.selected_destination_id,
          groups,
        };
      }),
    };
  }

  /**
   * ACLAB: 会員連携のトークン(checkout:manage)付きなら、会員の氏名・メールと住所録を注文に入れる。
   * トークンが付いているのに無効なら 401 identity_required(invalid_token)を返す
   */
  private applyMember(
    c: Context,
    checkout: ExtendedCheckoutResponse,
    mode: "create" | "update"
  ): Response | undefined {
    if (!IDENTITY_LINKING) return undefined;
    const bearer = readBearer(c);
    if (bearer.kind === "invalid") {
      return bearerChallenge(c, "identity_required", { invalid: bearer });
    }
    if (bearer.kind !== "valid" || !bearer.scopes.includes(SCOPE_CHECKOUT_MANAGE)) return undefined;
    const m = bearer.member;
    // 会員への結び付けは作成のときだけ。更新では、すでに同じ会員に結び付いた checkout だけを会員として扱う
    // (ゲストや他の会員の checkout を、ID を知っているだけで自分の会員に付け替えられないようにする)
    if (mode === "update" && memberOfCheckout(checkout.id) !== m.id) return undefined;
    if (!checkout.buyer?.email) {
      checkout.buyer = { ...(checkout.buyer ?? {}), first_name: m.first_name, last_name: m.last_name, email: m.email };
    }
    for (const method of checkout.fulfillment?.methods ?? []) {
      if (method.type === "shipping" && (!method.destinations || method.destinations.length === 0)) {
        method.destinations = memberDestinations(m) as FulfillmentDestinationResponse[];
      }
    }
    linkCheckoutToMember(checkout.id, m.id);
    return undefined;
  }

  private recalculateTotals(checkout: ExtendedCheckoutResponse): void {
    // ACLAB: 価格・割引・送料は ACLAB Store の core の totals() で計算する。
    // 人の画面(demos/_template)と同じ関数なので、同じカートなら同じ合計になる。
    // 数量は ACLAB の規則(1 つの商品は 10 個まで)に合わせて切り詰め、warning で知らせる
    if (checkout.line_items.length > MAX_LINES) {
      throw new InvalidRequestError(
        `1 回のご注文に入れられるのは ${MAX_LINES} 種類までです(${checkout.line_items.length} 種類が指定されました)`
      );
    }
    const quantityNotices: Array<{ type: "warning"; code: string; path: string; content: string }> = [];
    checkout.line_items.forEach((line, i) => {
      if (line.quantity > MAX_QUANTITY_PER_LINE) {
        const requested = line.quantity;
        line.quantity = MAX_QUANTITY_PER_LINE;
        quantityNotices.push({
          type: "warning",
          code: "quantity_adjusted",
          path: `$.line_items[${i}].quantity`,
          content: `1 つの商品は 1 回のご注文で ${MAX_QUANTITY_PER_LINE} 個までです。${requested} 個から ${MAX_QUANTITY_PER_LINE} 個に変更しました`,
        });
      }
    });
    for (const line of checkout.line_items) {
      // 単価と商品名は ACLAB の core から取る(合計の計算と同じデータ。商品 DB は存在と在庫の確認に使う)
      const product = aclabItem(line.item.id);
      if (!product || !getProduct(line.item.id)) {
        throw new Error(`Product ${line.item.id} not found`);
      }
      line.item.price = product.price;
      line.item.title = product.title;
      // 画像の無い商品は image_url を省く(型は「文字列か省略」。公式サンプルは null を入れていた)
      if (!line.item.image_url) delete (line.item as any).image_url;

      const lineTotal = product.price * line.quantity;
      line.totals = [
        { type: "subtotal", amount: lineTotal },
        { type: "total", amount: lineTotal },
      ];
    }

    if (!checkout.discounts) {
      checkout.discounts = {};
    }
    const codes = (checkout.discounts.codes ?? []).filter(
      (code): code is string => typeof code === "string"
    );
    const { coupon, results } = resolveCodes(codes);
    const priced = priceAclab(
      checkout.line_items.map((li) => ({
        itemId: li.item.id,
        quantity: li.quantity,
      })),
      coupon
    );

    checkout.totals = [{ type: "subtotal", amount: priced.subtotal_jpy }];

    // 使えなかったクーポンを知らせる(公式サンプルは黙って無視していた)。ACLAB は 1 注文 1 枚
    const notices = results
      .map((r, i) => {
        const path = `$.discounts.codes[${i}]`;
        if (r.status === "expired") {
          return { type: "warning" as const, code: "discount_code_expired", path, content: `クーポン ${r.code} は ${r.expired_at} で期限が切れているため使えません` };
        }
        if (r.status === "unknown") {
          return { type: "warning" as const, code: "discount_code_invalid", path, content: `クーポン ${r.code} は使えません` };
        }
        if (r.code.toUpperCase() !== coupon) {
          return { type: "warning" as const, code: "discount_code_combination_disallowed", path, content: `クーポンは 1 回のご注文で 1 枚までです(${coupon} を使いました)` };
        }
        return undefined;
      })
      .filter((m): m is NonNullable<typeof m> => m !== undefined);
    const allNotices = [...quantityNotices, ...notices];
    (checkout as any).messages = allNotices.length > 0 ? allNotices : undefined;

    checkout.discounts.applied = [];
    for (const r of results) {
      if (
        r.status === "applied" &&
        r.kind === "percent_off" &&
        r.code.toUpperCase() === coupon &&
        priced.discount_jpy > 0
      ) {
        checkout.discounts.applied.push({
          code: r.code,
          title: r.label,
          amount: priced.discount_jpy,
          allocations: [
            {
              path: "$.totals[?(@.type=='subtotal')]",
              amount: priced.discount_jpy,
            },
          ],
        });
        checkout.totals.push({
          type: "discount",
          amount: -priced.discount_jpy,
        });
      }
    }

    // Fulfillment: ACLAB Store は国内配送のみ。日本の届け先にだけ選択肢を 1 つ出す
    let fulfillmentTotal = 0;
    if (checkout.fulfillment?.methods) {
      for (const method of checkout.fulfillment.methods) {
        // fulfillment.md, "Business Response Behavior": one group per method.
        if (!method.groups || method.groups.length === 0) {
          method.groups = [
            {
              id: `group_${uuidv4()}`,
              line_item_ids: method.line_item_ids ?? [],
              options: [],
            },
          ];
        }

        // ACLAB: 届け先が 1 つだけなら、それを選んだものとして配送の選択肢を出す(選ぶためだけの 1 往復を省く)
        if (
          method.type === "shipping" &&
          !method.selected_destination_id &&
          method.destinations?.length === 1
        ) {
          method.selected_destination_id = method.destinations[0].id;
        }

        if (
          method.type === "shipping" &&
          method.selected_destination_id &&
          method.destinations
        ) {
          const dest = method.destinations.find(
            (d: FulfillmentDestinationResponse) =>
              d.id === method.selected_destination_id
          );
          let country = dest?.address_country;
          if (!country && dest?.address) {
            country = dest.address.address_country;
          }

          if (dest && country) {
            const options: FulfillmentOption[] = SHIPPABLE_COUNTRIES.has(
              country
            )
              ? [
                  {
                    id: JP_SHIPPING_OPTION_ID,
                    title: shippingOptionTitle(priced.shipping_jpy),
                    description: SHIPPING_OPTION_DESCRIPTION,
                    totals: [
                      { type: "subtotal", amount: priced.shipping_jpy },
                      { type: "total", amount: priced.shipping_jpy },
                    ],
                  },
                ]
              : [];

            for (const group of method.groups) {
              group.options = options;
              if (group.selected_option_id) {
                const selected = options.find(
                  (o: FulfillmentOption) => o.id === group.selected_option_id
                );
                if (selected) {
                  fulfillmentTotal += priced.shipping_jpy;
                  checkout.totals.push({
                    type: "fulfillment",
                    amount: priced.shipping_jpy,
                    display_text: selected.title,
                  });
                }
              }
            }
          }
        }
      }
    }

    // Enrich Buyer Consent if present
    if (checkout.buyer?.consent) {
      for (const [purpose, value] of Object.entries(checkout.buyer.consent)) {
        if (value && typeof value === "object") {
          const consentValue = value as any;
          if (!consentValue.description) {
            consentValue.description = `Consent for ${purpose}`;
          }
          if (!consentValue.source) {
            consentValue.source = "platform";
          }
        }
      }
    }

    checkout.totals.push({
      type: "total",
      amount: priced.subtotal_jpy - priced.discount_jpy + fulfillmentTotal,
    });
  }

  private validateInventory(checkout: ExtendedCheckoutResponse): void {
    for (const line of checkout.line_items) {
      const qtyAvail = getInventory(line.item.id);
      if (qtyAvail === undefined || qtyAvail < line.quantity) {
        throw new OutOfStockError(
          `Insufficient stock for item ${line.item.id}`
        );
      }
    }
  }

  createCheckout = async (c: Context) => {
    const idempotencyKey = c.req.header("Idempotency-Key");
    const ucpAgent = c.req.header("UCP-Agent");
    const request = await c.req.json<ExtendedCheckoutCreateRequest>();
    let requestHash = "";

    if (idempotencyKey) {
      requestHash = this.computeHash("create_checkout", request);
      const record = getIdempotencyRecord(idempotencyKey);
      if (record) {
        if (record.request_hash !== requestHash) {
          return ucpErrorResponse(
            c,
            new IdempotencyConflictError(
              "Idempotency key reused with different parameters"
            )
          );
        }
        return c.json(JSON.parse(record.response_body), 201);
      }
    }

    // ACLAB: cart_id があればカートの中身から checkout を作る(cart.md: Business MUST use cart contents)。
    // 同じカートに未完了の checkout があれば、それを返す(MUST return the existing checkout)
    const cartId = (request as any).cart_id as string | undefined;
    if (cartId) {
      const cartRecord = getCartRecord(cartId);
      if (!cartRecord) {
        return ucpErrorResponse(c, new ResourceNotFoundError(`Cart ${cartId} not found`));
      }
      if (cartRecord.checkout_id) {
        const existing = getCheckoutSession(cartRecord.checkout_id);
        if (
          existing &&
          existing.status !== CheckoutResponseStatusSchema.enum.completed &&
          existing.status !== CheckoutResponseStatusSchema.enum.canceled
        ) {
          return c.json(existing, 201);
        }
      }
      (request as any).line_items = cartRecord.cart.line_items.map((li: any) => ({
        item: { id: li.item.id },
        quantity: li.quantity,
      }));
      if (cartRecord.cart.buyer) (request as any).buyer = cartRecord.cart.buyer;
      if (cartRecord.cart.context) (request as any).context = cartRecord.cart.context;
    }

    const checkoutId = uuidv4();

    // Log Request
    logRequest("POST", "/checkout-sessions", checkoutId, request);

    try {
      // Validate items exists and build initial line items from request
      // The client sends line_items with item.id and quantity.
      const lineItems: LineItemResponse[] = [];

      for (let i = 0; i < request.line_items.length; i++) {
        const reqLine = request.line_items[i];
        const productId = reqLine.item.id;
        const quantity = reqLine.quantity;

        if (!productId) {
          return ucpErrorResponse(
            c,
            new InvalidRequestError(`Line item ${i} missing product ID`)
          );
        }

        const product = getProduct(productId);
        if (!product) {
          return ucpErrorResponse(
            c,
            new InvalidRequestError(`Product ${productId} not found`)
          );
        }

        lineItems.push({
          id: `line_${i + 1}`,
          quantity,
          totals: [],
          item: {
            id: product.id,
            title: product.title,
            price: product.price,
            image_url: product.image_url,
          },
        });
      }

      // checkout.json marks continue_url, expires_at, messages and order as
      // ucp_request: omit, so the business owns them on the response and they
      // must not ride from the request into the response through the spread
      // below. ucp, id, status, totals, links and currency are already
      // overwritten by explicit keys; these four have no explicit key, so
      // they are dropped here.
      const {
        fulfillment: _reqFulfillment,
        continue_url: _reqContinueUrl,
        expires_at: _reqExpiresAt,
        messages: _reqMessages,
        order: _reqOrder,
        ...requestBody
      } = request as typeof request & {
        continue_url?: unknown;
        expires_at?: unknown;
        messages?: unknown;
        order?: unknown;
      };

      const fulfillment = this.constructFulfillmentResponse(
        _reqFulfillment,
        lineItems,
        request.buyer
      );

      // Construct authoritative checkout
      const platformConfig = await this.parseAgentProfile(ucpAgent);

      // The 04-08 schema binds checkout responses to
      // `ucp.json#/$defs/response_checkout_schema`, which adds
      // `required: ["payment_handlers"]` to the ucp envelope. Emit it as an
      // (empty) object, matching the Python reference
      // (`ResponseCheckout(..., payment_handlers={})`). This envelope is
      // persisted with the checkout, so the get/update/complete/cancel paths
      // that read it back inherit the field. It is declared as a standalone
      // object (rather than inline) so the extra property is carried onto the
      // wire even though the SDK's response type does not yet model it.
      const ucp = {
        version: UCP_VERSION,
        capabilities: {
          "dev.ucp.shopping.checkout": [
            {
              name: "dev.ucp.shopping.checkout",
              version: UCP_VERSION,
            },
          ],
        },
        payment_handlers: {},
      };

      const checkout: ExtendedCheckoutResponse = {
        ...requestBody, // Copy other fields like ucp, etc.
        id: checkoutId,
        fulfillment,
        ucp,
        status: CheckoutResponseStatusSchema.enum.incomplete,
        currency: STORE_CURRENCY,
        line_items: lineItems,
        totals: [],
        links: [],
        platform: platformConfig,
        payment: request.payment,
      };

      const memberError = this.applyMember(c, checkout, "create");
      if (memberError) return memberError;

      // Calculate totals and validate inventory
      this.recalculateTotals(checkout);
      this.validateInventory(checkout);

      saveCheckout(checkout.id, checkout.status, checkout);
      if (cartId) linkCartToCheckout(cartId, checkout.id);

      if (idempotencyKey) {
        saveIdempotencyRecord(
          idempotencyKey,
          requestHash,
          201,
          JSON.stringify(checkout)
        );
      }

      return c.json(checkout, 201);
    } catch (e: unknown) {
      return ucpErrorResponse(
        c,
        e instanceof UcpError
          ? e
          : new InvalidRequestError(e instanceof Error ? e.message : String(e))
      );
    }
  };

  getCheckout = async (c: IdParamContext) => {
    const { id } = c.req.valid("param");

    // Log Request
    logRequest("GET", `/checkout-sessions/${id}`, id, {});

    const checkout = getCheckoutSession(id);
    if (!checkout) {
      return ucpErrorResponse(
        c,
        new ResourceNotFoundError("Checkout session not found")
      );
    }
    return c.json(checkout, 200);
  };

  updateCheckout = async (c: IdParamContext) => {
    const { id } = c.req.valid("param");
    const idempotencyKey = c.req.header("Idempotency-Key");
    const ucpAgent = c.req.header("UCP-Agent");
    const updateRequest = await c.req.json<ExtendedCheckoutUpdateRequest>();
    let requestHash = "";

    if (idempotencyKey) {
      requestHash = this.computeHash("update_checkout", updateRequest, id);
      const record = getIdempotencyRecord(idempotencyKey);
      if (record) {
        if (record.request_hash !== requestHash) {
          return ucpErrorResponse(
            c,
            new IdempotencyConflictError(
              "Idempotency key reused with different parameters"
            )
          );
        }
        return c.json(JSON.parse(record.response_body), 200);
      }
    }

    // Log Request
    logRequest("PUT", `/checkout-sessions/${id}`, id, updateRequest);

    const existing = getCheckoutSession(id);
    if (!existing) {
      return ucpErrorResponse(
        c,
        new ResourceNotFoundError("Checkout session not found")
      );
    }

    if (
      existing.status === CheckoutResponseStatusSchema.enum.completed ||
      existing.status === CheckoutResponseStatusSchema.enum.canceled
    ) {
      return ucpErrorResponse(
        c,
        new CheckoutNotModifiableError(
          `Cannot update a ${existing.status} checkout session`
        )
      );
    }

    // Merge updateRequest into existing.
    if (updateRequest.buyer) {
      existing.buyer = updateRequest.buyer;
    }
    const platformConfig = await this.parseAgentProfile(ucpAgent);
    if (platformConfig) {
      existing.platform = platformConfig;
    }

    // Simple merge for payment. In real world, this might be more complex.
    existing.payment = {
      ...existing.payment,
      ...updateRequest.payment,
    };

    if (updateRequest.discounts) {
      existing.discounts = updateRequest.discounts;
    }

    // Update Line Items
    const newLineItems: LineItemResponse[] = [];
    for (const reqLine of updateRequest.line_items) {
      const productId = reqLine.item.id;
      const quantity = reqLine.quantity;

      if (!productId) {
        return ucpErrorResponse(
          c,
          new InvalidRequestError(`Line item missing product ID`)
        );
      }
      const product = getProduct(productId);
      if (!product) {
        return ucpErrorResponse(
          c,
          new InvalidRequestError(`Product ${productId} not found`)
        );
      }

      newLineItems.push({
        id: reqLine.id || `line_${newLineItems.length + 1}`,
        quantity,
        totals: [],
        item: {
          id: product.id,
          title: product.title,
          price: product.price,
          image_url: product.image_url,
        },
      });
    }
    existing.line_items = newLineItems;

    if (updateRequest.fulfillment) {
      existing.fulfillment = this.constructFulfillmentResponse(
        updateRequest.fulfillment,
        existing.line_items,
        existing.buyer,
        existing.fulfillment
      );
    }

    // Recalculate and Validate
    try {
      const memberError = this.applyMember(c, existing, "update");
      if (memberError) return memberError;
      this.recalculateTotals(existing);
      this.validateInventory(existing);

      saveCheckout(id, existing.status, existing);

      if (idempotencyKey) {
        saveIdempotencyRecord(
          idempotencyKey,
          requestHash,
          200,
          JSON.stringify(existing)
        );
      }

      return c.json(existing, 200);
    } catch (e: unknown) {
      return ucpErrorResponse(
        c,
        e instanceof UcpError
          ? e
          : new InvalidRequestError(e instanceof Error ? e.message : String(e))
      );
    }
  };

  completeCheckout = async (c: IdParamContext) => {
    const { id } = c.req.valid("param");
    const idempotencyKey = c.req.header("Idempotency-Key");
    const rawBody = await c.req.json<CheckoutCompleteRequest>();
    let requestHash = "";

    // Idempotency check for payment data
    if (idempotencyKey) {
      requestHash = this.computeHash("complete_checkout", rawBody, id);
      const record = getIdempotencyRecord(idempotencyKey);
      if (record) {
        if (record.request_hash !== requestHash) {
          return ucpErrorResponse(
            c,
            new IdempotencyConflictError(
              "Idempotency key reused with different parameters"
            )
          );
        }
        return c.json(JSON.parse(record.response_body), 200);
      }
    }

    // Log Request
    logRequest("POST", `/checkout-sessions/${id}/complete`, id, rawBody);

    const checkout = getCheckoutSession(id);
    if (!checkout) {
      return ucpErrorResponse(
        c,
        new ResourceNotFoundError("Checkout session not found")
      );
    }

    // Validate Fulfillment is complete. Require at least one method: an empty
    // methods array must not satisfy the gate via [].every(...) === true.
    const methods = checkout.fulfillment?.methods;
    const hasFulfillment =
      Array.isArray(methods) &&
      methods.length > 0 &&
      methods.every(
        (method) =>
          method.selected_destination_id &&
          method.groups?.every((group) => group.selected_option_id)
      );

    if (!hasFulfillment) {
      return ucpErrorResponse(
        c,
        new InvalidRequestError(
          "Fulfillment address and option must be selected"
        )
      );
    }

    if (
      checkout.status === CheckoutResponseStatusSchema.enum.completed ||
      checkout.status === CheckoutResponseStatusSchema.enum.canceled
    ) {
      // If already completed and not caught by idempotency, it's a conflict
      return ucpErrorResponse(
        c,
        new CheckoutNotModifiableError(`Checkout already completed or canceled`)
      );
    }

    // ACLAB: 確認画面をオンにしているときは、店の確認画面で人が押した確定以外は確定しない。
    // 注文は requires_escalation のまま保存し、確認画面の URL を返す(仕様の「確定は利用者が信頼できる画面で」)
    if (CONFIRM_ON_STORE_PAGE && !isStoreConfirmed(c)) {
      escalateToStorePage(checkout, preferredMethodFrom((rawBody as any)?.payment));
      saveCheckout(id, checkout.status, checkout);
      if (idempotencyKey) {
        saveIdempotencyRecord(
          idempotencyKey,
          requestHash,
          200,
          JSON.stringify(checkout)
        );
      }
      console.log(`[confirm] ${id} escalated to the store page`);
      return c.json(checkout, 200);
    }

    // Process Payment
    const payment = rawBody.payment;
    if (!payment || !payment.instruments || payment.instruments.length === 0) {
      return ucpErrorResponse(
        c,
        new InvalidRequestError("Missing payment data")
      );
    }
    const selectedInstrument = payment.instruments[0];

    if (selectedInstrument) {
      const handlerId = selectedInstrument.handler_id;
      const credential = selectedInstrument.credential;
      if (!credential) {
        return ucpErrorResponse(
          c,
          new InvalidRequestError("Missing credentials in instrument")
        );
      }

      if (selectedInstrument.type === "card" && credential.type === "card") {
        // ACLAB: 生のカード番号(Card Credential)は、仕様が「確定に使ってはならない」と定める形。
        // 公式サンプルと公式テストはこれで確定できることを求めるので既定では受け付け、
        // REJECT_RAW_CARD_NUMBER=1 のときだけ断る(日本の EC 加盟店に求められる非保持化を想定した設定)。
        // ただし断るのは確定の要求だけで、要求の記録(request_logs や標準出力)にはカード番号が残る。非保持化そのものではない
        if (process.env.REJECT_RAW_CARD_NUMBER === "1") {
          return ucpErrorResponse(
            c,
            new InvalidRequestError(
              "This store does not accept raw card numbers. Use a tokenized credential."
            )
          );
        }
      } else {
        const parsedCredential =
          ExtendedPaymentCredentialSchema.safeParse(credential);
        const token = parsedCredential.success
          ? parsedCredential.data.token
          : undefined;

        if (handlerId === "mock_payment_handler") {
          if (token === "success_token") {
            // Success
          } else if (token === "fail_token") {
            return ucpErrorResponse(
              c,
              new PaymentFailedError(
                "Payment Failed: Insufficient Funds (Mock)",
                "INSUFFICIENT_FUNDS",
                402
              )
            );
          } else if (token === "fraud_token") {
            return ucpErrorResponse(
              c,
              new PaymentFailedError(
                "Payment Failed: Fraud Detected (Mock)",
                "FRAUD_DETECTED",
                403
              )
            );
          } else {
            return ucpErrorResponse(
              c,
              new PaymentFailedError(
                `Unknown mock token: ${token}`,
                "UNKNOWN_TOKEN",
                400
              )
            );
          }
        } else if (
          handlerId === "google_pay" ||
          handlerId === "gpay" ||
          handlerId === "shop_pay"
        ) {
          // Mock success
        } else {
          return ucpErrorResponse(
            c,
            new InvalidRequestError(`Unsupported payment handler: ${handlerId}`)
          );
        }
      }
    }

    // Atomic Inventory Reservation and Completion
    try {
      const reservedItems: Array<{ id: string; qty: number }> = [];

      for (const line of checkout.line_items) {
        const product = getProduct(line.item.id);
        if (product) {
          const success = reserveStock(line.item.id, line.quantity);
          if (!success) {
            // Rollback
            for (const reserved of reservedItems) {
              releaseStock(reserved.id, reserved.qty);
            }
            return ucpErrorResponse(
              c,
              new OutOfStockError(`Item ${line.item.id} is out of stock`, 409)
            );
          }
          reservedItems.push({ id: line.item.id, qty: line.quantity });
        }
      }

      // Success
      checkout.status = CheckoutResponseStatusSchema.enum.completed;

      // Create Order
      const orderId = `ord_${uuidv4()}`;

      // Order Fulfillment
      const expectations: Expectation[] = [];

      if (checkout.fulfillment?.methods) {
        for (const method of checkout.fulfillment.methods) {
          // Determine fulfillment address
          let fulfillmentAddress: PostalAddress = {};
          if (method.selected_destination_id && method.destinations) {
            const dest = method.destinations.find(
              (d: FulfillmentDestinationResponse) =>
                d.id === method.selected_destination_id
            );
            if (dest) {
              if (dest.address) {
                // It's a RetailLocation, use its address
                fulfillmentAddress = dest.address;
              } else {
                // It's a PostalAddress (or mixed object in generated types)
                fulfillmentAddress = dest;
              }
            }
          }

          if (method.groups) {
            for (const group of method.groups) {
              if (group.selected_option_id && group.options) {
                const selected = group.options.find(
                  (opt: FulfillmentOption) =>
                    opt.id === group.selected_option_id
                );
                if (selected) {
                  const expectationId = `exp_${uuidv4()}`;
                  const expLineItems: ExpectationLineItem[] = [];

                  if (group.line_item_ids) {
                    for (const liId of group.line_item_ids) {
                      const checkoutLineItem = checkout.line_items.find(
                        (li) => li.id === liId
                      );
                      if (checkoutLineItem) {
                        expLineItems.push({
                          id: checkoutLineItem.id,
                          quantity: checkoutLineItem.quantity,
                        });
                      }
                    }
                  }

                  expectations.push({
                    id: expectationId,
                    destination: fulfillmentAddress,
                    method_type: method.type,
                    line_items: expLineItems,
                    description: selected.title,
                  });
                }
              }
            }
          }
        }
      }

      const orderLineItems: OrderLineItem[] = checkout.line_items.map(
        (li: LineItemResponse) => {
          return {
            id: li.id,
            item: li.item,
            quantity: {
              total: li.quantity,
              fulfilled: 0,
            },
            totals: li.totals,
            status: "processing",
            parent_id: li.parent_id,
          };
        }
      );

      const order: Order = {
        ucp: checkout.ucp,
        id: orderId,
        checkout_id: checkout.id,
        // ACLAB: 公式サンプルは localhost:8080 を直書きしていた。人が見る注文の画面(確認画面)を指す
        permalink_url: `${STORE_BASE_URL}/confirm/${encodeURIComponent(checkout.id)}`,
        line_items: orderLineItems,
        totals: checkout.totals,
        fulfillment: {
          expectations,
        },
        currency: checkout.currency,
      };

      saveOrder(order.id, order);

      // Save Checkout
      checkout.order = {
        id: orderId,
        permalink_url: order.permalink_url,
      };

      saveCheckout(id, checkout.status, checkout);

      // Notify webhook
      await this.notifyWebhook(
        checkout,
        "order_placed",
        new URL(c.req.url).origin
      );

      if (idempotencyKey) {
        saveIdempotencyRecord(
          idempotencyKey,
          requestHash,
          200,
          JSON.stringify(checkout)
        );
      }

      return c.json(checkout, 200);
    } catch (e) {
      console.error("Error completing checkout", e);
      return c.json({ detail: "Internal server error" }, 500);
    }
  };

  cancelCheckout = async (c: IdParamContext) => {
    const { id } = c.req.valid("param");
    const idempotencyKey = c.req.header("Idempotency-Key");
    const rawBody = {}; // Empty body for cancel usually
    let requestHash = "";

    if (idempotencyKey) {
      requestHash = this.computeHash("cancel_checkout", rawBody, id);
      const record = getIdempotencyRecord(idempotencyKey);
      if (record) {
        if (record.request_hash !== requestHash) {
          return ucpErrorResponse(
            c,
            new IdempotencyConflictError(
              "Idempotency key reused with different parameters"
            )
          );
        }
        return c.json(JSON.parse(record.response_body), 200);
      }
    }

    logRequest("POST", `/checkout-sessions/${id}/cancel`, id, rawBody);

    const checkout = getCheckoutSession(id);
    if (!checkout) {
      return ucpErrorResponse(
        c,
        new ResourceNotFoundError("Checkout session not found")
      );
    }

    if (
      checkout.status === CheckoutResponseStatusSchema.enum.completed ||
      checkout.status === CheckoutResponseStatusSchema.enum.canceled
    ) {
      return ucpErrorResponse(
        c,
        new CheckoutNotModifiableError(
          `Cannot cancel a ${checkout.status} checkout session`
        )
      );
    }

    checkout.status = CheckoutResponseStatusSchema.enum.canceled;
    saveCheckout(id, checkout.status, checkout);

    if (idempotencyKey) {
      saveIdempotencyRecord(
        idempotencyKey,
        requestHash,
        200,
        JSON.stringify(checkout)
      );
    }

    return c.json(checkout, 200);
  };

  shipOrder = async (orderId: string, baseUrl: string): Promise<void> => {
    const order = getOrder(orderId);
    if (!order) {
      throw new Error("Order not found");
    }

    if (!order.fulfillment.events) {
      order.fulfillment.events = [];
    }

    order.fulfillment.events.push({
      id: `evt_${uuidv4()}`,
      type: "shipped",
      occurred_at: new Date().toISOString(),
      line_items: order.line_items.map((lineItem) => ({
        id: lineItem.id,
        quantity: lineItem.quantity.total,
      })),
    });

    saveOrder(order.id, order);

    const checkout = getCheckoutSession(order.checkout_id);
    if (checkout) {
      await this.notifyWebhook(checkout, "order_shipped", baseUrl);
    }
  };
}
