// buyer-linked token を取るための 3 段(Shop の OAuth → RFC 8693 トークン交換 → RFC 7523 引き換え)。
// 手順: https://shopify.dev/docs/agents/profiles/buyer-linked-tokens
// エンドポイントはドキュメントの指示どおり実行時にディスカバリーで引く。
import { createHash, randomBytes } from "node:crypto";

export const SHOP_SCOPES = ["openid", "dev.ucp.shopping.checkout:manage"];

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${res.status} fetching ${url}`);
  return res.json();
}

/**
 * RFC 8414 の metadata URL。issuer にパスがあるとき、well-known はホストとパスの間に入る。
 * ストアの認可サーバー(https://shopify.com/authentication/<id>)がこの形で、末尾に足すと 404 になる。
 */
export function authServerMetadataUrl(issuer) {
  const u = new URL(issuer);
  const path = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
  return `${u.origin}/.well-known/oauth-authorization-server${path}`;
}

/**
 * grant の audience。Global Catalog は認可サーバーのホスト(api.shopify.com)、
 * ストアは認可サーバーではなくストアのドメインを指定する(ドキュメントの JavaScript の例に従う)。
 */
export function grantAudience(resourceServer, issuer) {
  const u = new URL(issuer);
  return u.pathname === "/" ? u.host : new URL(resourceServer).host;
}

/** リソースサーバー(ストアか Global Catalog)から、引き換え先の token endpoint と audience を引く */
export async function discoverResourceAuth(resourceServer) {
  const { authorization_servers } = await getJson(`${resourceServer}/.well-known/oauth-protected-resource`);
  const issuer = authorization_servers[0];
  const metadata = await getJson(authServerMetadataUrl(issuer));
  return { issuer, tokenEndpoint: metadata.token_endpoint, audience: grantAudience(resourceServer, issuer) };
}

/** UCP の identity_linking から Shop(委任 IdP)を見つけ、その OAuth エンドポイントを引く */
export async function discoverShop(resourceServer) {
  const { capabilities } = (await getJson(`${resourceServer}/.well-known/ucp`)).ucp;
  const [identityLinking] = capabilities["dev.ucp.common.identity_linking"] ?? [];
  const provider = Object.values(identityLinking?.config?.providers ?? {})
    .flat()
    .find((p) => p.type === "oauth2");
  if (!provider) throw new Error(`${resourceServer} does not advertise an oauth2 identity provider`);
  const metadata = await getJson(authServerMetadataUrl(provider.auth_url));
  return { authUrl: provider.auth_url, ...metadata };
}

export function pkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function authorizeUrl({ authorizationEndpoint, clientId, redirectUri, state, challenge, scopes = SHOP_SCOPES }) {
  const u = new URL(authorizationEndpoint);
  u.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: scopes.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return u.toString();
}

async function postForm(url, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(params),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

/** 段 1 の後半: 認可コードを Shop のアクセストークンに換える */
export function exchangeCode({ tokenEndpoint, code, redirectUri, verifier, clientId, clientSecret }) {
  return postForm(tokenEndpoint, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    client_id: clientId,
    client_secret: clientSecret,
  });
}

/** 段 2: Shop のアクセストークンを、audience 限定の JWT 認可グラントに交換する(RFC 8693) */
export function exchangeForGrant({ tokenEndpoint, shopAccessToken, audience, clientId, clientSecret }) {
  return postForm(tokenEndpoint, {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: shopAccessToken,
    subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
    requested_token_type: "urn:ietf:params:oauth:token-type:jwt",
    audience,
    client_id: clientId,
    client_secret: clientSecret,
  });
}

/** 段 3: グラントを引き換え先(ストアの認可サーバー)に出して buyer-linked token を受け取る(RFC 7523) */
export function redeemGrant({ tokenEndpoint, assertion, scopes, clientId, clientSecret }) {
  return postForm(tokenEndpoint, {
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
    scope: scopes.join(" "),
    client_id: clientId,
    client_secret: clientSecret,
  });
}
