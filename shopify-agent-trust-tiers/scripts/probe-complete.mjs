#!/usr/bin/env node
/**
 * 0 円・配送不要の商品で checkout を ready_for_complete まで進め、支払い情報を付けずに complete_checkout を送る。
 * エージェント単体の Token と、買い手の身元を乗せた buyer-linked token で、応答がどう違うかを比べる。
 *
 *   node --env-file=.env scripts/probe-complete.mjs --tier token [--variant gid://shopify/ProductVariant/...]
 *   node --env-file=.env --env-file=.env.buyer scripts/probe-complete.mjs --tier buyer
 *   node --env-file=.env --env-file=.env.buyer scripts/probe-complete.mjs --tier both
 *
 * --email は、create_checkout が連絡先の不足(buyer_identity_contact_method_required)を返したときだけ
 * update_checkout で入れる。buyer-linked token で連絡先が最初から埋まるなら、この更新は飛ぶ。
 *
 * 0 円でも注文が成立しうる。必ず自分の管理するストアに対して実行すること。
 */
import { parseArgs } from "node:util";
import { loadConfig, missingFor, secretsOf } from "../lib/config.mjs";
import { callTool } from "../lib/mcp.mjs";
import { toRow, writeResults } from "../lib/record.mjs";
import { redactJson } from "../lib/redact.mjs";
import { buyerSafeClaims, decodeJwtPayload, fetchAccessToken } from "../lib/tiers.mjs";

const { values } = parseArgs({
  options: {
    tier: { type: "string", default: "both" },
    email: { type: "string", default: "aclab-probe@example.com" },
    // 0 円の商品が .env の VARIANT_ID と別なら、ここで指す
    variant: { type: "string" },
  },
});
const tiers = values.tier === "both" ? ["token", "buyer"] : [values.tier];
if (!tiers.every((t) => ["token", "buyer"].includes(t))) {
  console.error("--tier must be one of: token, buyer, both");
  process.exit(2);
}

const config = loadConfig();
if (values.variant) config.variantId = values.variant;

async function runTier(tier) {
  const observations = [];
  const skip = (tool, reason) => observations.push({ tier, tool, skipped: reason });
  const call = async (name, args) => {
    const observation = await callTool({ config, tier, name, args });
    observations.push(observation);
    return observation;
  };

  const missing = missingFor(tier, config);
  if (missing.length > 0) {
    skip("(all)", `set ${missing.join(", ")}`);
    return observations;
  }

  // トークンそのものは記録しない。スコープなどの申告だけを残す
  const token = tier === "buyer" ? config.buyerLinkedToken : await fetchAccessToken(config);
  observations.push({ tier, tool: "(access token)", claims: buyerSafeClaims(decodeJwtPayload(token) ?? {}) });

  const lineItems = [{ quantity: 1, item: { id: config.variantId } }];
  const cart = await call("create_cart", {
    cart: { line_items: lineItems, context: { address_country: config.addressCountry } },
  });
  if (!cart.id) {
    skip("create_checkout", "no cart id");
    return observations;
  }
  const total = cart.totals?.find((t) => t.type === "total")?.amount;
  if (total !== 0) {
    // 支払い情報なしで complete_checkout を送る検証なので、0 円でなければ進めない
    skip("create_checkout", `cart total is ${total}, expected 0`);
    await call("cancel_cart", { id: cart.id });
    return observations;
  }

  let checkout = await call("create_checkout", { checkout: { cart_id: cart.id, line_items: lineItems } });
  if (!checkout.id) {
    skip("complete_checkout", "no checkout id");
    await call("cancel_cart", { id: cart.id });
    return observations;
  }

  // 連絡先が足りないと言われたときだけ入れる。PUT 相当なので line_items も一緒に送る
  if (checkout.messages?.some((m) => m.code === "buyer_identity_contact_method_required")) {
    checkout = await call("update_checkout", {
      id: checkout.id,
      checkout: { line_items: lineItems, buyer: { email: values.email } },
    });
  } else {
    skip("update_checkout", `not needed (status ${checkout.status})`);
  }

  if (checkout.status !== "ready_for_complete") {
    skip("complete_checkout", `status is ${checkout.status}, expected ready_for_complete`);
  } else {
    checkout = await call("complete_checkout", { id: checkout.id, checkout: { payment: {} } });
  }
  if (checkout.status === "completed" || checkout.status === "complete_in_progress") {
    // 注文が立ったので取り消さず、あとから確かめられるよう get_checkout の結果を残す
    await call("get_checkout", { id: checkout.id });
  } else {
    await call("cancel_checkout", { id: checkout.id });
  }
  return observations;
}

const all = [];
for (const tier of tiers) {
  try {
    all.push(...(await runTier(tier)));
  } catch (error) {
    all.push({ tier, tool: "(error)", skipped: error.message });
  }
}

console.table(all.filter((o) => o.tool !== "(access token)").map(toRow));
for (const o of all.filter((o) => o.tool === "(access token)")) {
  console.log(`${o.tier} token claims:`, JSON.stringify(redactJson(o.claims, { secrets: secretsOf(config) })));
}
// buyer-linked token では Shop に登録した連絡先が checkout に入る。読者の本物の連絡先なので伏せて保存する
const contacts = all.flatMap((o) => Object.values(o.buyer ?? {}).filter((v) => typeof v === "string"));
console.log(`saved ${writeResults("probe-complete", all, config, contacts)}`);
