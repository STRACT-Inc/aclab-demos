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
// Modified by Agentic Commerce Lab (STRACT, Inc.), 2026-10: payment handler の version を日付形式に、MCP の窓口と catalog.search を名刺に追加。Shop Pay・Google Pay を外し、店の確認画面で支払う取扱説明書を追加。Cart capability を追加

import { type Context } from "hono";
import { UCP_VERSION } from "../utils/config";
import { publicJwk } from "../utils/webhook_signer";
import { CONFIRM_ON_STORE_PAGE, STORE_BASE_URL, storePagePaymentHandler } from "../aclab/confirm";
import { IDENTITY_LINKING, identityLinkingCapability } from "../aclab/identity";

// overview.md (Discovery) requires the profile response to carry a
// `Cache-Control` header with `public` and a `max-age` of at least 60 seconds,
// and forbids `private`, `no-store`, and `no-cache`. Mirror the Python
// reference (samples#153), which serves `public, max-age=3600`.
export const PROFILE_CACHE_CONTROL = "public, max-age=3600";

export type DiscoveryCapability = {
  version: string;
  spec: string;
  schema: string;
  // capability.json $defs/base: extends is oneOf [reverse_domain_name,
  // array<reverse_domain_name> (minItems 1)] at both the 2026-04-08 pin
  // this server declares and at 2026-08-25 -- "Use array for multi-parent
  // extensions." Node's own `discount` entry only has one parent today, so
  // this was a type-safety gap, not a live bug; it becomes load-bearing the
  // moment a second-parent extension (e.g. a future cart capability) is
  // added.
  extends?: string | string[];
};

type DiscoveryServiceBinding = {
  version: string;
  spec: string;
  schema: string;
  transport: "rest" | "mcp";
  endpoint: string;
};

type DiscoveryPaymentHandler = {
  id: string;
  name: string;
  version: string;
  spec: string;
  config_schema: string;
  instrument_schemas: string[];
  config: Record<string, any>;
};

type UcpDiscoveryMetadata = {
  version: string;
  services: Record<string, DiscoveryServiceBinding[]>;
  capabilities: Record<string, DiscoveryCapability[]>;
  payment_handlers: Record<string, DiscoveryPaymentHandler[]>;
};

/**
 * Service for handling UCP discovery requests.
 *
 * This service provides endpoints that allow UCP agents (clients) to discover
 * the capabilities, supported versions, and configuration of this UCP server.
 * This includes the UCP version, available services (like shopping), specific
 * capabilities (checkout, order, etc.), and supported payment handlers.
 */
export class DiscoveryService {
  readonly ucpVersion = UCP_VERSION;

  /**
   * Returns the merchant profile, detailing the server's UCP configuration.
   *
   * This endpoint (`/.well-known/ucp`) is the entry point for UCP discovery.
   * It returns a JSON object containing:
   * - `ucp`: The UCP configuration including version, services, and capabilities.
   * - `payment`: Configuration for supported payment handlers.
   *
   * @param c The Hono context object.
   * @returns A JSON response containing the merchant profile.
   */
  getMerchantProfile = (c: Context) => {
    c.header("Cache-Control", PROFILE_CACHE_CONTROL);
    return c.json(this.buildProfile(c));
  };

  /** ACLAB: 4月版の名刺を組み立てる(8月版の名刺は src/aclab/v0825.ts がこれを変換して作る) */
  buildProfile = (c: Context) => {
    // ACLAB: 公式サンプルの Shop Pay と Google Pay は外す(ACLAB Store は対応していない)。
    // 模擬カード(公式テストが使う)と、店の確認画面で支払う独自の取扱説明書を載せる。
    const payment_handlers: Record<string, DiscoveryPaymentHandler[]> = {
      "dev.ucp.mock_payment": [
        {
          id: "mock_payment_handler",
          name: "dev.ucp.mock_payment",
          version: this.ucpVersion,
          spec: `https://ucp.dev/${this.ucpVersion}/specification/mock`,
          config_schema: `https://ucp.dev/${this.ucpVersion}/schemas/mock.json`,
          instrument_schemas: [
            `https://ucp.dev/${this.ucpVersion}/schemas/shopping/types/card_payment_instrument.json`,
          ],
          config: {
            supported_tokens: ["success_token", "fail_token"],
          },
        },
      ],
      ...(CONFIRM_ON_STORE_PAGE ? storePagePaymentHandler(this.ucpVersion) : {}),
    };

    // Publish the webhook-signing public key so platforms can verify our
    // order-event deliveries (order.md, Webhook Signature Verification /
    // signatures.md, Key Discovery). source/discovery/profile_schema.json
    // $defs/base at the 2026-04-08 pin this server declares (config.ts
    // UCP_VERSION) requires `ucp` and separately declares `signing_keys` as
    // a top-level sibling of `ucp` -- that schema defines no `keys` field
    // anywhere, nested or otherwise, so publish signing_keys[] only. ucp#566
    // renames this field to a top-level keys[] for 2026-08-25 and later;
    // when UCP_VERSION moves to that pin, this field name must move with it
    // in the same change, together with signature.ts's extractKeys().
    const webhookJwk = publicJwk();

    const ucp = {
      version: this.ucpVersion,
      services: {
        "dev.ucp.shopping": [
          {
            version: this.ucpVersion,
            spec: `https://ucp.dev/${this.ucpVersion}/specification/shopping`,
            transport: "rest",
            schema: `https://ucp.dev/${this.ucpVersion}/services/shopping/openapi.json`,
            endpoint: STORE_BASE_URL,
          },
          // ACLAB: MCP でしか話さない買い手(Shopify の ucp-cli など)のための窓口。
          // 公式テストは 0 番目の REST を使うので、MCP は 1 番目に置く。
          {
            version: this.ucpVersion,
            spec: `https://ucp.dev/${this.ucpVersion}/specification/overview`,
            transport: "mcp",
            schema: `https://ucp.dev/${this.ucpVersion}/services/shopping/mcp.openrpc.json`,
            endpoint: `${STORE_BASE_URL}/mcp`,
          },
        ],
      },
      capabilities: {
        "dev.ucp.shopping.catalog.search": [
          {
            version: this.ucpVersion,
            spec: `https://ucp.dev/${this.ucpVersion}/specification/catalog/search`,
            schema: `https://ucp.dev/${this.ucpVersion}/schemas/shopping/catalog_search.json`,
          },
        ],
        "dev.ucp.shopping.cart": [
          {
            version: this.ucpVersion,
            spec: `https://ucp.dev/${this.ucpVersion}/specification/shopping/cart`,
            schema: `https://ucp.dev/${this.ucpVersion}/schemas/shopping/cart.json`,
          },
        ],
        "dev.ucp.shopping.checkout": [
          {
            version: this.ucpVersion,
            spec: `https://ucp.dev/${this.ucpVersion}/specification/shopping/checkout`,
            schema: `https://ucp.dev/${this.ucpVersion}/schemas/shopping/checkout.json`,
          },
        ],
        "dev.ucp.shopping.order": [
          {
            version: this.ucpVersion,
            spec: `https://ucp.dev/${this.ucpVersion}/specification/shopping/order`,
            schema: `https://ucp.dev/${this.ucpVersion}/schemas/shopping/order.json`,
          },
        ],
        "dev.ucp.shopping.discount": [
          {
            version: this.ucpVersion,
            spec: `https://ucp.dev/${this.ucpVersion}/specification/shopping/discount`,
            schema: `https://ucp.dev/${this.ucpVersion}/schemas/shopping/discount.json`,
            extends: "dev.ucp.shopping.checkout",
          },
        ],
        "dev.ucp.shopping.fulfillment": [
          {
            version: this.ucpVersion,
            spec: `https://ucp.dev/${this.ucpVersion}/specification/shopping/fulfillment`,
            schema: `https://ucp.dev/${this.ucpVersion}/schemas/shopping/fulfillment.json`,
            extends: "dev.ucp.shopping.checkout",
          },
        ],
        "dev.ucp.shopping.buyer_consent": [
          {
            version: this.ucpVersion,
            spec: `https://ucp.dev/${this.ucpVersion}/specification/shopping/buyer_consent`,
            schema: `https://ucp.dev/${this.ucpVersion}/schemas/shopping/buyer_consent.json`,
            extends: "dev.ucp.shopping.checkout",
          },
        ],
      },
      payment_handlers,
    } satisfies UcpDiscoveryMetadata;

    // ACLAB: 会員連携(dev.ucp.common.identity_linking)。会員の注文を読むには order:read が要る
    if (IDENTITY_LINKING) {
      Object.assign(ucp.capabilities, identityLinkingCapability(this.ucpVersion));
    }
    const discoveryProfile = {
      ucp,
      signing_keys: [webhookJwk],
      payment: {
        handlers: Object.values(payment_handlers).flat(),
      },
    };

    return discoveryProfile;
  };
}
