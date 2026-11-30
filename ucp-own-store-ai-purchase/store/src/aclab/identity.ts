// 会員連携(UCP Identity Linking、仕様 2026-04-08 identity-linking.md)。店が自分の OAuth 2.0 認可サーバを持つ。
// 仕様の Business の MUST を 1 つずつ実装する: RFC 8414 のメタデータと scopes_supported / 認可応答の iss(RFC 9207)/
// PKCE(S256)の強制 / redirect_uri の完全一致(ループバックはポートを無視)/ クライアント認証方式の宣言と強制 /
// 要求ごとのトークン検証(iss・aud・exp・scope・client_id)/ 401・403 の WWW-Authenticate: Bearer / 失効(RFC 7009)。
// 公式 Node サンプルにも公式テストにも会員連携は無いので、ACLAB で足した。確かめ方は scripts/identity-check.ts。
import { createHash, randomBytes } from "node:crypto";
import { type Context } from "hono";
import { getTransactionsDb } from "../data/db";
import { STORE_BASE_URL } from "./confirm";
import { findMember, findMemberByEmail, type Member } from "./members";

export const IDENTITY_LINKING = process.env.IDENTITY_LINKING !== "0";
export const ISSUER = STORE_BASE_URL;
/** トークンの aud(この店の保護対象の識別子) */
export const RESOURCE = STORE_BASE_URL;

export const SCOPE_ORDER_READ = "dev.ucp.shopping.order:read";
export const SCOPE_CHECKOUT_MANAGE = "dev.ucp.shopping.checkout:manage";
/** config.scopes(必須の門)。会員の注文を読むには会員のトークンが要る */
export const CONFIG_SCOPES = { [SCOPE_ORDER_READ]: {} };
/** RFC 8414 の scopes_supported。checkout:manage は任意(付けると会員情報と住所録で注文を作れる) */
export const SCOPES_SUPPORTED = [SCOPE_ORDER_READ, SCOPE_CHECKOUT_MANAGE];

const SCOPE_LABELS: Record<string, string> = {
  [SCOPE_ORDER_READ]: "この店でのあなたの注文を見る",
  [SCOPE_CHECKOUT_MANAGE]: "あなたの会員情報(氏名・メール・保存済みの住所)を使って注文手続きをする",
};

/** 事前に登録した買い手(プラットフォーム)のクライアント。公開クライアントなので認証方式は none + PKCE */
const CLIENTS: Record<string, { redirect_uris: string[] }> = {
  "aclab-demo-agent": { redirect_uris: ["http://127.0.0.1/callback"] },
};

const ACCESS_TTL = Number(process.env.ACCESS_TOKEN_TTL ?? 600);
const REFRESH_TTL = 30 * 24 * 3600;
const CODE_TTL = 60;
const now = () => Math.floor(Date.now() / 1000);
const token = () => randomBytes(32).toString("base64url");
const s256 = (v: string) => createHash("sha256").update(v).digest("base64url");

function db() {
  const d = getTransactionsDb();
  d.exec(`
    CREATE TABLE IF NOT EXISTS aclab_oauth_codes (
      code TEXT PRIMARY KEY, client_id TEXT, redirect_uri TEXT, code_challenge TEXT,
      scope TEXT, member_id TEXT, exp INTEGER, used INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS aclab_oauth_tokens (
      token TEXT PRIMARY KEY, kind TEXT, client_id TEXT, member_id TEXT, scope TEXT,
      iss TEXT, aud TEXT, exp INTEGER, revoked INTEGER DEFAULT 0, refresh_token TEXT
    );
    CREATE TABLE IF NOT EXISTS aclab_checkout_member (checkout_id TEXT PRIMARY KEY, member_id TEXT);
  `);
  return d;
}

/** redirect_uri の照合。完全一致。127.0.0.1 と [::1] だけはポートを無視してスキーム・ホスト・パスで照合する(RFC 8252 §7.3) */
export function redirectUriMatches(registered: string, given: string): boolean {
  if (registered === given) return true;
  try {
    const a = new URL(registered);
    const b = new URL(given);
    const loopback = (h: string) => h === "127.0.0.1" || h === "[::1]";
    return (
      loopback(a.hostname) &&
      a.protocol === b.protocol &&
      a.hostname === b.hostname &&
      a.pathname === b.pathname &&
      a.search === b.search
    );
  } catch {
    return false;
  }
}

// ---- discovery ----

export function authorizationServerMetadata(c: Context) {
  return c.json({
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/oauth/authorize`,
    token_endpoint: `${ISSUER}/oauth/token`,
    revocation_endpoint: `${ISSUER}/oauth/revoke`,
    scopes_supported: SCOPES_SUPPORTED,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    authorization_response_iss_parameter_supported: true,
  });
}

export function protectedResourceMetadata(c: Context) {
  return c.json({
    resource: RESOURCE,
    authorization_servers: [ISSUER],
    scopes_supported: SCOPES_SUPPORTED,
    bearer_methods_supported: ["header"],
  });
}

export function identityLinkingCapability(version: string) {
  return {
    "dev.ucp.common.identity_linking": [
      {
        version,
        spec: `https://ucp.dev/${version}/specification/identity-linking`,
        schema: `https://ucp.dev/${version}/schemas/common/identity_linking.json`,
        config: { scopes: CONFIG_SCOPES },
      },
    ],
  };
}

// ---- authorization endpoint ----

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function page(title: string, body: string) {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>:root{--ink:#101418;--line:#d9dde3;--accent:#1B71FF}body{margin:0;color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;line-height:1.7;background:#fff}
main{max-width:520px;margin:0 auto;padding:24px 16px 48px}h1{font-size:20px}label{display:block;margin:10px 0 4px}input[type=email],input[type=password]{width:100%;padding:10px;border:1px solid var(--line);border-radius:8px;font-size:16px;box-sizing:border-box}
ul{padding-left:20px}.row{display:flex;gap:8px;margin-top:16px}button{flex:1;padding:12px;border-radius:8px;font-size:16px;font-weight:700;cursor:pointer;border:1px solid var(--accent)}
button.ok{background:var(--accent);color:#fff}button.ng{background:#fff;color:var(--accent)}.note{border-left:3px solid var(--accent);padding:4px 10px}</style></head><body><main>${body}</main></body></html>`;
}

type AuthzParams = {
  client_id: string;
  redirect_uri: string;
  state: string;
  scope: string;
  code_challenge: string;
  code_challenge_method: string;
  response_type: string;
};

function readAuthzParams(src: Record<string, any>): AuthzParams {
  const v = (k: string) => (typeof src[k] === "string" ? src[k] : "");
  return {
    client_id: v("client_id"),
    redirect_uri: v("redirect_uri"),
    state: v("state"),
    scope: v("scope"),
    code_challenge: v("code_challenge"),
    code_challenge_method: v("code_challenge_method"),
    response_type: v("response_type"),
  };
}

/** client_id と redirect_uri を確かめる。ここで失敗したら redirect_uri へは戻さない(オープンリダイレクト防止) */
function checkClient(p: AuthzParams): string | undefined {
  const client = CLIENTS[p.client_id];
  if (!client) return "登録されていないクライアントです";
  if (!client.redirect_uris.some((r) => redirectUriMatches(r, p.redirect_uri))) return "redirect_uri が登録と一致しません";
  return undefined;
}

function redirectWithError(c: Context, p: AuthzParams, error: string, description: string) {
  const u = new URL(p.redirect_uri);
  u.searchParams.set("error", error);
  u.searchParams.set("error_description", description);
  if (p.state) u.searchParams.set("state", p.state);
  u.searchParams.set("iss", ISSUER);
  return c.redirect(u.toString(), 302);
}

/** 要求の検証。PKCE は S256 のみ、scope は scopes_supported の中だけ */
function checkRequest(p: AuthzParams): { error: string; description: string } | undefined {
  if (p.response_type !== "code") return { error: "unsupported_response_type", description: "response_type は code だけです" };
  if (!p.code_challenge) return { error: "invalid_request", description: "PKCE の code_challenge が必要です" };
  if (p.code_challenge_method !== "S256") return { error: "invalid_request", description: "code_challenge_method は S256 だけです" };
  const scopes = p.scope.split(" ").filter(Boolean);
  if (scopes.length === 0 || scopes.some((s) => !SCOPES_SUPPORTED.includes(s))) {
    return { error: "invalid_scope", description: `scope は ${SCOPES_SUPPORTED.join(" ")} の中から指定してください` };
  }
  return undefined;
}

export function showAuthorize(c: Context) {
  const p = readAuthzParams(c.req.query());
  const clientError = checkClient(p);
  if (clientError) return c.html(page("認可できません", `<h1>認可できません</h1><p>${esc(clientError)}</p>`), 400);
  const bad = checkRequest(p);
  if (bad) return redirectWithError(c, p, bad.error, bad.description);
  const hidden = Object.entries(p)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
  const scopes = p.scope.split(" ").filter(Boolean);
  return c.html(
    page(
      "会員連携 | ACLAB Store",
      `<h1>ACLAB Store の会員として連携しますか</h1>
<p>AI アシスタント(${esc(p.client_id)})が、あなたに代わって次のことをできるようになります。</p>
<ul>${scopes.map((s) => `<li>${esc(SCOPE_LABELS[s] ?? s)}</li>`).join("")}</ul>
<p class="note">デモの会員: hanako@example.jp / パスワード aclab-demo</p>
<form method="post">${hidden}
<label>メールアドレス<input type="email" name="email" required autocomplete="username"></label>
<label>パスワード<input type="password" name="password" required autocomplete="current-password"></label>
<div class="row"><button class="ng" name="decision" value="deny" formnovalidate>許可しない</button><button class="ok" name="decision" value="allow">ログインして許可する</button></div>
</form>`
    )
  );
}

export async function submitAuthorize(c: Context) {
  const form = await c.req.parseBody();
  const p = readAuthzParams(form);
  const clientError = checkClient(p);
  if (clientError) return c.html(page("認可できません", `<h1>認可できません</h1><p>${esc(clientError)}</p>`), 400);
  const bad = checkRequest(p);
  if (bad) return redirectWithError(c, p, bad.error, bad.description);
  if (form["decision"] !== "allow") return redirectWithError(c, p, "access_denied", "利用者が許可しませんでした");
  const member = findMemberByEmail(String(form["email"] ?? ""));
  if (!member || member.password !== String(form["password"] ?? "")) {
    return c.html(page("ログインできません", `<h1>ログインできません</h1><p>メールアドレスかパスワードが違います。</p>`), 401);
  }
  const code = token();
  db()
    .prepare(
      "INSERT INTO aclab_oauth_codes (code, client_id, redirect_uri, code_challenge, scope, member_id, exp) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(code, p.client_id, p.redirect_uri, p.code_challenge, p.scope, member.id, now() + CODE_TTL);
  const u = new URL(p.redirect_uri);
  u.searchParams.set("code", code);
  if (p.state) u.searchParams.set("state", p.state);
  u.searchParams.set("iss", ISSUER); // RFC 9207
  console.log(`[identity] code issued for ${member.id} to ${p.client_id} (${p.scope})`);
  return c.redirect(u.toString(), 302);
}

// ---- token / revocation endpoints ----

const oauthError = (c: Context, status: 400 | 401, error: string, description: string) =>
  c.json({ error, error_description: description }, status);

/** 宣言した認証方式は none だけ。client_id が登録済みで、他の方式(Basic など)を使っていないことを確かめる */
function authenticateClient(c: Context, form: Record<string, any>): string | undefined {
  if (c.req.header("authorization")) return undefined; // client_secret_basic などは宣言していない
  const clientId = typeof form["client_id"] === "string" ? form["client_id"] : "";
  return CLIENTS[clientId] ? clientId : undefined;
}

function issueTokens(clientId: string, memberId: string, scope: string, refresh?: string) {
  const access = token();
  const refreshToken = refresh ?? token();
  const d = db();
  if (!refresh) {
    d.prepare(
      "INSERT INTO aclab_oauth_tokens (token, kind, client_id, member_id, scope, iss, aud, exp) VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?)"
    ).run(refreshToken, clientId, memberId, scope, ISSUER, RESOURCE, now() + REFRESH_TTL);
  }
  d.prepare(
    "INSERT INTO aclab_oauth_tokens (token, kind, client_id, member_id, scope, iss, aud, exp, refresh_token) VALUES (?, 'access', ?, ?, ?, ?, ?, ?, ?)"
  ).run(access, clientId, memberId, scope, ISSUER, RESOURCE, now() + ACCESS_TTL, refreshToken);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refreshToken, scope };
}

export async function tokenEndpoint(c: Context) {
  const form = await c.req.parseBody();
  const clientId = authenticateClient(c, form);
  if (!clientId) return oauthError(c, 401, "invalid_client", "クライアント認証に失敗しました(認証方式は none のみ)");
  const grant = form["grant_type"];
  const d = db();
  if (grant === "authorization_code") {
    const code = String(form["code"] ?? "");
    const row = d.prepare("SELECT * FROM aclab_oauth_codes WHERE code = ?").get(code) as any;
    if (!row || row.used || row.exp < now() || row.client_id !== clientId) {
      return oauthError(c, 400, "invalid_grant", "認可コードが無効です");
    }
    if (String(form["redirect_uri"] ?? "") !== row.redirect_uri) {
      return oauthError(c, 400, "invalid_grant", "redirect_uri が認可要求と一致しません");
    }
    const verifier = String(form["code_verifier"] ?? "");
    if (!verifier || s256(verifier) !== row.code_challenge) {
      return oauthError(c, 400, "invalid_grant", "PKCE の code_verifier が一致しません");
    }
    d.prepare("UPDATE aclab_oauth_codes SET used = 1 WHERE code = ?").run(code);
    return c.json(issueTokens(clientId, row.member_id, row.scope));
  }
  if (grant === "refresh_token") {
    const rt = String(form["refresh_token"] ?? "");
    const row = d.prepare("SELECT * FROM aclab_oauth_tokens WHERE token = ? AND kind = 'refresh'").get(rt) as any;
    if (!row || row.revoked || row.exp < now() || row.client_id !== clientId) {
      return oauthError(c, 400, "invalid_grant", "refresh_token が無効です");
    }
    return c.json(issueTokens(clientId, row.member_id, row.scope, rt));
  }
  return oauthError(c, 400, "unsupported_grant_type", "grant_type は authorization_code か refresh_token です");
}

/** RFC 7009。refresh_token を失効させたら、そこから発行した access_token もすべて失効させる */
export async function revokeEndpoint(c: Context) {
  const form = await c.req.parseBody();
  const clientId = authenticateClient(c, form);
  if (!clientId) return oauthError(c, 401, "invalid_client", "クライアント認証に失敗しました");
  const t = String(form["token"] ?? "");
  const d = db();
  const row = d.prepare("SELECT * FROM aclab_oauth_tokens WHERE token = ?").get(t) as any;
  if (row && row.client_id === clientId) {
    d.prepare("UPDATE aclab_oauth_tokens SET revoked = 1 WHERE token = ?").run(t);
    if (row.kind === "refresh") {
      d.prepare("UPDATE aclab_oauth_tokens SET revoked = 1 WHERE refresh_token = ?").run(t);
    }
    console.log(`[identity] revoked ${row.kind} token of ${row.member_id}`);
  }
  return c.body(null, 200); // 未知のトークンでも 200(RFC 7009 §2.2)
}

// ---- resource side ----

export type BearerResult =
  | { kind: "none" }
  | { kind: "invalid"; description: string; reason: string }
  | { kind: "valid"; member: Member; scopes: string[]; clientId: string };

/** 要求のたびにトークンを検証する(iss・aud・exp・scope・client_id。RFC 9068 §4 相当) */
export function readBearer(c: Context): BearerResult {
  const header = c.req.header("authorization");
  if (!header) return { kind: "none" };
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m) return { kind: "invalid", description: "Bearer トークンではありません", reason: "not a bearer token" };
  const row = db().prepare("SELECT * FROM aclab_oauth_tokens WHERE token = ? AND kind = 'access'").get(m[1].trim()) as any;
  if (!row) return { kind: "invalid", description: "未知のトークンです", reason: "unknown token" };
  if (row.revoked) return { kind: "invalid", description: "失効したトークンです", reason: "the token has been revoked" };
  if (row.exp < now()) return { kind: "invalid", description: "期限切れのトークンです", reason: "the access token expired" };
  if (row.iss !== ISSUER || row.aud !== RESOURCE) return { kind: "invalid", description: "発行者か対象が違うトークンです", reason: "issuer or audience mismatch" };
  if (!CLIENTS[row.client_id]) return { kind: "invalid", description: "登録されていないクライアントのトークンです", reason: "unknown client" };
  const member = findMember(row.member_id);
  if (!member) return { kind: "invalid", description: "会員が見つかりません", reason: "unknown subject" };
  return { kind: "valid", member, scopes: String(row.scope).split(" "), clientId: row.client_id };
}

/** 401 identity_required / 403 insufficient_scope の応答(WWW-Authenticate: Bearer、realm は issuer) */
export function bearerChallenge(
  c: Context,
  kind: "identity_required" | "insufficient_scope",
  opts: { invalid?: { description: string; reason: string }; scope?: string } = {}
) {
  const parts = [`realm="${ISSUER}"`];
  if (kind === "identity_required" && opts.invalid) {
    // error_description は ASCII に限られる(RFC 6750 §3)。日本語の説明は本文のメッセージに入れる
    parts.push(`error="invalid_token"`, `error_description="${opts.invalid.reason}"`);
  }
  if (kind === "insufficient_scope") parts.push(`error="insufficient_scope"`, `scope="${opts.scope ?? ""}"`);
  parts.push(`resource_metadata="${ISSUER}/.well-known/oauth-protected-resource"`);
  c.header("WWW-Authenticate", `Bearer ${parts.join(", ")}`);
  return c.json(
    {
      ucp: { version: "2026-04-08", status: "error" },
      messages: [
        {
          type: "error",
          code: kind,
          content:
            kind === "identity_required"
              ? `この操作には ACLAB Store の会員連携(ご本人のログインと同意)が必要です${opts.invalid ? `(${opts.invalid.description})` : ""}`
              : `この操作には ${opts.scope} の許可が必要です`,
          severity: "requires_buyer_review",
        },
      ],
    },
    kind === "identity_required" ? 401 : 403
  );
}

export function linkCheckoutToMember(checkoutId: string, memberId: string) {
  db().prepare("INSERT OR REPLACE INTO aclab_checkout_member (checkout_id, member_id) VALUES (?, ?)").run(checkoutId, memberId);
}

export function memberOfCheckout(checkoutId: string): string | undefined {
  const row = db().prepare("SELECT member_id FROM aclab_checkout_member WHERE checkout_id = ?").get(checkoutId) as any;
  return row?.member_id;
}

/** 会員の住所録を UCP の届け先の形にする */
export function memberDestinations(member: Member) {
  return member.addresses.map(({ label: _label, ...a }) => a);
}
