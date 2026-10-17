// 3 つの名乗り方ごとに、リクエストへ足すヘッダーを決める。
// 定義: https://shopify.dev/docs/agents/profiles/auth-and-rate-limiting
import { TOKEN_ENDPOINT } from "./config.mjs";
import { signRequest } from "./signature.mjs";

let cachedToken = null;

/** JWT のペイロードを読む。署名の検証はしない(中身を記録するためだけに使う) */
export function decodeJwtPayload(token) {
  const [, payload] = token.split(".");
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * JWT のクレームから買い手を特定できるものを伏せる。
 * buyer-linked token は最上位の sub や email ではなく、act.sub(Shop のユーザー ID)と
 * shop.encrypted_identifiers に買い手を乗せている(2026-10-17 実測)
 */
export function buyerSafeClaims(payload) {
  const { sub, email, act, shop, ...rest } = payload;
  const out = { ...rest };
  if (sub != null) out.sub = "{redacted}";
  if (email != null) out.email = "{redacted}";
  if (act) out.act = { ...act, ...(act.sub != null ? { sub: "{redacted}" } : {}) };
  if (shop) out.shop = Object.fromEntries(Object.keys(shop).map((k) => [k, "{redacted}"]));
  return out;
}

export async function fetchAccessToken(config, fetchImpl = fetch) {
  if (cachedToken) return cachedToken;
  const res = await fetchImpl(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: "client_credentials",
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(`token endpoint returned ${res.status}: ${JSON.stringify(json).slice(0, 300)}`);
  }
  cachedToken = json.access_token;
  return cachedToken;
}

/**
 * ティアごとのヘッダーを返す。
 * anonymous は Authorization も署名も付けない。プロフィールの URL は本文の meta にだけ入る。
 */
export async function tierHeaders(tier, { config, url, bodyBytes, idempotencyKey }) {
  if (tier === "anonymous") return { "content-type": "application/json" };
  if (tier === "signed") {
    return signRequest({
      url,
      bodyBytes,
      profileUrl: config.profileUrl,
      idempotencyKey,
      privateJwk: config.signingKeyJwk,
    });
  }
  if (tier === "token" || tier === "buyer") {
    // token はエージェント単体の client credentials、buyer は買い手の身元を乗せた buyer-linked token。
    // どちらも Shopify-Buyer-IP が無いと HTTP 422 "Missing required buyer IP header" で弾かれる(実測)。
    // 公式ドキュメントの Checkout MCP のページとチュートリアルの例には載っていない
    const token = tier === "buyer" ? config.buyerLinkedToken : await fetchAccessToken(config);
    return {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      ...(config.buyerIp ? { "shopify-buyer-ip": config.buyerIp } : {}),
    };
  }
  throw new Error(`unknown tier: ${tier}`);
}
