#!/usr/bin/env node
/**
 * Shop にログインした買い手の身元を乗せた buyer-linked token を、検証先のストア向けに取る。
 *
 *   pnpm buyer-link [--scope "openid dev.ucp.shopping.checkout:manage"]
 *
 * 1. Shop の同意画面の URL を出す。ブラウザで開いて Shop にログインし、同意する
 * 2. http://localhost:8788/callback(OAUTH_REDIRECT_URI)で認可コードを受け取り、Shop のアクセストークンに換える
 * 3. ストアを audience にして JWT グラントに交換し、ストアの認可サーバーで buyer-linked token に引き換える
 *
 * 取れたトークンは .env.buyer に BUYER_LINKED_TOKEN=... として書く(有効期限は 60 分、git 対象外)。
 * 各段の応答は results/buyer-link-*.jsonl に残す。トークンの値は伏せ、JWT のクレームだけ記録する。
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import {
  SHOP_SCOPES,
  authorizeUrl,
  discoverResourceAuth,
  discoverShop,
  exchangeCode,
  exchangeForGrant,
  pkcePair,
  redeemGrant,
} from "../lib/buyer-link.mjs";
import { loadConfig } from "../lib/config.mjs";
import { writeResults } from "../lib/record.mjs";
import { buyerSafeClaims, decodeJwtPayload } from "../lib/tiers.mjs";

const { values } = parseArgs({ options: { scope: { type: "string", default: SHOP_SCOPES.join(" ") } } });
const scopes = values.scope.split(/\s+/).filter(Boolean);

const config = loadConfig();
for (const name of ["SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET"]) {
  if (!config.env[name]) throw new Error(`${name} is not set. See env.example`);
}
const { clientId, clientSecret, redirectUri } = config;
const resourceServer = `https://${config.shopDomain}`;

const steps = [];
const record = (step, detail) => {
  steps.push({ at: new Date().toISOString(), tier: "buyer", tool: step, ...detail });
  console.error(`${step}: ${JSON.stringify(detail).slice(0, 300)}`);
};
// トークンの値そのものは残さず、クレームだけ残す
const claimsOf = (token) => {
  const payload = decodeJwtPayload(token ?? "");
  return payload ? { jwt: true, claims: buyerSafeClaims(payload) } : { jwt: false };
};
// 失敗時も、ここまでの記録を残してから終わる
const finish = (code) => {
  console.log(`saved ${writeResults("buyer-link", steps, config)}`);
  process.exit(code);
};

// ディスカバリー: ストアの認可サーバー(引き換え先)と、Shop(委任 IdP)の OAuth エンドポイント
const store = await discoverResourceAuth(resourceServer);
record("(discover store)", store);
const shop = await discoverShop(resourceServer);
record("(discover shop)", {
  authUrl: shop.authUrl,
  authorizationEndpoint: shop.authorization_endpoint,
  tokenEndpoint: shop.token_endpoint,
  grantTypes: shop.grant_types_supported,
});

// 段 1: 認可コードフロー。ブラウザで同意してもらい、ローカルのサーバーでコードを受け取る
const state = randomUUID();
const { verifier, challenge } = pkcePair();
const url = authorizeUrl({ authorizationEndpoint: shop.authorization_endpoint, clientId, redirectUri, state, challenge, scopes });
console.log(`\nopen this URL in a browser and sign in to Shop:\n\n${url}\n`);

const code = await new Promise((resolve, reject) => {
  const { port, pathname } = new URL(redirectUri);
  const server = createServer((req, res) => {
    const u = new URL(req.url, redirectUri);
    if (u.pathname !== pathname) {
      res.writeHead(404).end();
      return;
    }
    const params = Object.fromEntries(u.searchParams);
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(params.code ? "received. you can close this tab." : `error: ${JSON.stringify(params)}`);
    server.close();
    if (params.state !== state) return reject(new Error("state mismatch"));
    if (!params.code) {
      record("authorize", { error: params.error, description: params.error_description });
      return reject(new Error(`authorization failed: ${params.error}`));
    }
    record("authorize", { ok: true, iss: params.iss });
    resolve(params.code);
  });
  server.listen(Number(port), () => console.error(`waiting for the redirect at ${redirectUri}`));
}).catch((error) => {
  console.error(error.message);
  finish(1);
});

const token = await exchangeCode({ tokenEndpoint: shop.token_endpoint, code, redirectUri, verifier, clientId, clientSecret });
record("shop token", { status: token.status, ...(token.json.access_token ? { expiresIn: token.json.expires_in, scope: token.json.scope, ...claimsOf(token.json.access_token) } : { error: token.json }) });
if (!token.json.access_token) finish(1);

// 段 2: ストアを audience にしたグラントへ交換
const grant = await exchangeForGrant({
  tokenEndpoint: shop.token_endpoint,
  shopAccessToken: token.json.access_token,
  audience: store.audience,
  clientId,
  clientSecret,
});
record("token exchange", { status: grant.status, audience: store.audience, ...(grant.json.access_token ? { issuedTokenType: grant.json.issued_token_type, expiresIn: grant.json.expires_in, ...claimsOf(grant.json.access_token) } : { error: grant.json }) });
if (!grant.json.access_token) finish(1);

// 段 3: ストアの認可サーバーで buyer-linked token に引き換え
const linked = await redeemGrant({ tokenEndpoint: store.tokenEndpoint, assertion: grant.json.access_token, scopes, clientId, clientSecret });
record("jwt-bearer", { status: linked.status, tokenEndpoint: store.tokenEndpoint, scopes, ...(linked.json.access_token ? claimsOf(linked.json.access_token) : { error: linked.json }) });
if (!linked.json.access_token) finish(1);

writeFileSync(".env.buyer", `BUYER_LINKED_TOKEN=${linked.json.access_token}\n`, { mode: 0o600 });
console.log("wrote .env.buyer (valid for about 60 minutes). next:");
console.log("  node --env-file=.env --env-file=.env.buyer scripts/probe-complete.mjs --tier buyer");
finish(0);
