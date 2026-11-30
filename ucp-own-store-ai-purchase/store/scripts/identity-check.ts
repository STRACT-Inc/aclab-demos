// 会員連携(Identity Linking、仕様 2026-04-08)の Business の MUST を 1 項目ずつ確かめる自前のテスト。
// 公式テストには会員連携のテストが無いので作った。買い手(プラットフォーム)役として、正しい手順と誤った手順の両方で叩く。
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";

const BASE = process.env.STORE_URL ?? "http://localhost:8185";
const CLIENT = "aclab-demo-agent";
const REDIRECT = "http://127.0.0.1:53682/callback"; // 登録は http://127.0.0.1/callback(ループバックはポートを無視するはず)
const OUT = process.env.OUT ?? "results/identity";
const ORDER_READ = "dev.ucp.shopping.order:read";
const CHECKOUT_MANAGE = "dev.ucp.shopping.checkout:manage";

type Row = { id: string; must: string; ok: boolean; evidence: string };
const rows: Row[] = [];
const check = (id: string, must: string, ok: boolean, evidence: string) => {
  rows.push({ id, must, ok, evidence });
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${must} :: ${evidence}`);
};

const b64url = (b: Buffer) => b.toString("base64url");
const pkce = () => {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
};

function authorizeUrl(p: Record<string, string>) {
  const u = new URL(`${BASE}/oauth/authorize`);
  for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
  return u.toString();
}

async function login(scope: string, redirect = REDIRECT) {
  const { verifier, challenge } = pkce();
  const state = randomUUID();
  const form = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT,
    redirect_uri: redirect,
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    email: "hanako@example.jp",
    password: "aclab-demo",
    decision: "allow",
  });
  const res = await fetch(`${BASE}/oauth/authorize`, { method: "POST", body: form, redirect: "manual" });
  const loc = new URL(res.headers.get("location") ?? "http://invalid/");
  return { res, loc, state, verifier, redirect };
}

async function token(params: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE}/oauth/token`, { method: "POST", body: new URLSearchParams(params), headers });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

const ucpHeaders = (bearer?: string) => ({
  "content-type": "application/json",
  "idempotency-key": randomUUID(),
  ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
});

async function placeOrder(bearer?: string) {
  const create = await fetch(`${BASE}/checkout-sessions`, {
    method: "POST",
    headers: ucpHeaders(bearer),
    body: JSON.stringify({
      line_items: [{ item: { id: "tea-gyokuro-50g" }, quantity: 1 }],
      currency: "JPY",
      ...(bearer ? { fulfillment: { methods: [{ type: "shipping" }] } } : {}),
    }),
  });
  const co: any = await create.json();
  return { status: create.status, checkout: co };
}

async function completeWithAddress(co: any, bearer?: string, address?: any) {
  const m = co.fulfillment?.methods?.[0];
  const dest = address ?? m?.destinations?.[0];
  const body = {
    line_items: co.line_items.map((l: any) => ({ item: { id: l.item.id }, quantity: l.quantity })),
    currency: "JPY",
    buyer: co.buyer ?? { email: "guest@example.jp" },
    fulfillment: { methods: [{ type: "shipping", destinations: m?.destinations ?? [dest], selected_destination_id: (m?.destinations ?? [dest])[0].id ?? undefined }] },
  };
  let up: any = await (await fetch(`${BASE}/checkout-sessions/${co.id}`, { method: "PUT", headers: ucpHeaders(bearer), body: JSON.stringify(body) })).json();
  const m2 = up.fulfillment.methods[0];
  const g = m2.groups[0];
  body.fulfillment.methods[0] = { type: "shipping", destinations: m2.destinations, selected_destination_id: m2.destinations[0].id, groups: [{ id: g.id, line_item_ids: g.line_item_ids, selected_option_id: "jp-standard" }] } as any;
  up = await (await fetch(`${BASE}/checkout-sessions/${co.id}`, { method: "PUT", headers: ucpHeaders(bearer), body: JSON.stringify(body) })).json();
  const done: any = await (
    await fetch(`${BASE}/checkout-sessions/${co.id}/complete`, {
      method: "POST",
      headers: ucpHeaders(bearer),
      body: JSON.stringify({ payment: { instruments: [{ id: "i1", handler_id: "mock_payment_handler", type: "card", credential: { type: "token", token: "success_token" } }] } }),
    })
  ).json();
  return done;
}

async function getOrder(id: string, bearer?: string) {
  const res = await fetch(`${BASE}/orders/${id}`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });
  return { status: res.status, www: res.headers.get("www-authenticate") ?? "", json: (await res.json().catch(() => ({}))) as any };
}

async function main() {
  // M1 メタデータ(RFC 8414)
  const meta: any = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  check("M1", "RFC 8414 のメタデータを /.well-known/oauth-authorization-server に公開する", meta.issuer === BASE && !!meta.authorization_endpoint && !!meta.token_endpoint, `issuer=${meta.issuer}`);
  check("M2", "scopes_supported に UCP のスコープを載せる", [ORDER_READ, CHECKOUT_MANAGE].every((s) => meta.scopes_supported?.includes(s)), JSON.stringify(meta.scopes_supported));
  check("M3", "クライアント認証の方式を宣言する", Array.isArray(meta.token_endpoint_auth_methods_supported) && meta.token_endpoint_auth_methods_supported.length > 0, JSON.stringify(meta.token_endpoint_auth_methods_supported));
  const prm: any = await (await fetch(`${BASE}/.well-known/oauth-protected-resource`)).json();
  check("S1", "(SHOULD)保護対象のメタデータ(RFC 9728)を公開する", prm.resource === BASE && prm.authorization_servers?.[0] === BASE, JSON.stringify(prm.authorization_servers));
  const profile: any = await (await fetch(`${BASE}/.well-known/ucp`)).json();
  const il = profile.ucp?.capabilities?.["dev.ucp.common.identity_linking"]?.[0];
  check("M4", "名刺に dev.ucp.common.identity_linking と config.scopes を載せる", !!il?.config?.scopes?.[ORDER_READ], JSON.stringify(il?.config));

  // PKCE と redirect_uri
  const base = { response_type: "code", client_id: CLIENT, redirect_uri: REDIRECT, scope: ORDER_READ, state: "s1" };
  let r = await fetch(authorizeUrl(base), { redirect: "manual" });
  let loc = new URL(r.headers.get("location") ?? "http://invalid/");
  check("M5", "PKCE を強制する(code_challenge が無ければ拒否)", r.status === 302 && loc.searchParams.get("error") === "invalid_request", `${r.status} error=${loc.searchParams.get("error")}`);
  r = await fetch(authorizeUrl({ ...base, code_challenge: "abc", code_challenge_method: "plain" }), { redirect: "manual" });
  loc = new URL(r.headers.get("location") ?? "http://invalid/");
  check("M6", "PKCE は S256 だけ(plain は拒否)", loc.searchParams.get("error") === "invalid_request", `error=${loc.searchParams.get("error")}`);
  r = await fetch(authorizeUrl({ ...base, redirect_uri: "http://127.0.0.1:53682/evil", code_challenge: pkce().challenge, code_challenge_method: "S256" }), { redirect: "manual" });
  check("M7", "redirect_uri を完全一致で照合する(違えばリダイレクトしない)", r.status === 400 && !r.headers.get("location"), `${r.status}`);
  r = await fetch(authorizeUrl({ ...base, redirect_uri: "https://attacker.example/callback", code_challenge: pkce().challenge, code_challenge_method: "S256" }), { redirect: "manual" });
  check("M7b", "redirect_uri を完全一致で照合する(他のホスト)", r.status === 400 && !r.headers.get("location"), `${r.status}`);
  r = await fetch(authorizeUrl({ ...base, code_challenge: pkce().challenge, code_challenge_method: "S256" }), { redirect: "manual" });
  check("M8", "ループバック(127.0.0.1)の redirect_uri はポートを無視して照合する", r.status === 200, `${r.status}(登録 http://127.0.0.1/callback、要求 ${REDIRECT})`);

  // 認可応答の iss と state
  const a = await login(`${ORDER_READ} ${CHECKOUT_MANAGE}`);
  check("M9", "認可応答で iss を返す(RFC 9207)", a.res.status === 302 && a.loc.searchParams.get("iss") === BASE && a.loc.searchParams.get("state") === a.state, `iss=${a.loc.searchParams.get("iss")} state一致=${a.loc.searchParams.get("state") === a.state}`);
  const code = a.loc.searchParams.get("code") ?? "";

  // トークンの交換(PKCE・redirect_uri・クライアント認証)
  let t = await token({ grant_type: "authorization_code", client_id: CLIENT, code, redirect_uri: REDIRECT });
  check("M10", "code_verifier が無いトークン要求は invalid_grant で拒否する", t.status === 400 && t.json.error === "invalid_grant", `${t.status} ${t.json.error}`);
  t = await token({ grant_type: "authorization_code", client_id: CLIENT, code, redirect_uri: REDIRECT, code_verifier: pkce().verifier });
  check("M11", "code_verifier が一致しないトークン要求は invalid_grant で拒否する", t.status === 400 && t.json.error === "invalid_grant", `${t.status} ${t.json.error}`);
  t = await token({ grant_type: "authorization_code", client_id: CLIENT, code, redirect_uri: "http://127.0.0.1:9999/callback", code_verifier: a.verifier });
  check("M12", "トークン要求の redirect_uri は認可要求と同一でなければ拒否する", t.status === 400 && t.json.error === "invalid_grant", `${t.status} ${t.json.error}`);
  t = await token({ grant_type: "authorization_code", client_id: "no-such-client", code, redirect_uri: REDIRECT, code_verifier: a.verifier });
  check("M13", "宣言した認証方式で認証できないクライアントは invalid_client で拒否する", t.status === 401 && t.json.error === "invalid_client", `${t.status} ${t.json.error}`);
  t = await token({ grant_type: "authorization_code", client_id: CLIENT, code, redirect_uri: REDIRECT, code_verifier: a.verifier }, { authorization: "Basic " + Buffer.from(`${CLIENT}:secret`).toString("base64") });
  check("M14", "宣言していない認証方式(client_secret_basic)は invalid_client で拒否する", t.status === 401 && t.json.error === "invalid_client", `${t.status} ${t.json.error}`);
  const good = await token({ grant_type: "authorization_code", client_id: CLIENT, code, redirect_uri: REDIRECT, code_verifier: a.verifier });
  check("M15", "正しい要求ならトークンを発行する", good.status === 200 && !!good.json.access_token && !!good.json.refresh_token, `${good.status} scope=${good.json.scope}`);
  t = await token({ grant_type: "authorization_code", client_id: CLIENT, code, redirect_uri: REDIRECT, code_verifier: a.verifier });
  check("M16", "認可コードは 1 回しか使えない", t.status === 400 && t.json.error === "invalid_grant", `${t.status} ${t.json.error}`);
  const access = good.json.access_token as string;
  const refresh = good.json.refresh_token as string;

  // 会員の注文(checkout:manage で住所録が入り、order:read で読める)
  const member = await placeOrder(access);
  const dests = member.checkout.fulfillment?.methods?.[0]?.destinations ?? [];
  check("A1", "(ACLAB)会員のトークンで注文を作ると、会員情報と住所録が入る", member.checkout.buyer?.email === "hanako@example.jp" && dests.length === 2, `buyer=${member.checkout.buyer?.email} destinations=${dests.map((d: any) => d.address_locality).join("/")}`);
  // 会員に結び付いた checkout の門
  let cg = await fetch(`${BASE}/checkout-sessions/${member.checkout.id}`);
  check("A4", "(ACLAB)会員の checkout はトークン無しでは読めない(401 identity_required)", cg.status === 401, `${cg.status}`);
  const orderOnly = await login(ORDER_READ);
  const orderOnlyTok = await token({ grant_type: "authorization_code", client_id: CLIENT, code: orderOnly.loc.searchParams.get("code") ?? "", redirect_uri: REDIRECT, code_verifier: orderOnly.verifier });
  cg = await fetch(`${BASE}/checkout-sessions/${member.checkout.id}`, { headers: { authorization: `Bearer ${orderOnlyTok.json.access_token}` } });
  check("A5", "(ACLAB)checkout:manage の無いトークンでは会員の checkout を読めない(403 insufficient_scope)", cg.status === 403, `${cg.status}`);
  const guestCo = await placeOrder();
  const relink: any = await (
    await fetch(`${BASE}/checkout-sessions/${guestCo.checkout.id}`, {
      method: "PUT",
      headers: ucpHeaders(access),
      body: JSON.stringify({ id: guestCo.checkout.id, line_items: [{ item: { id: "tea-gyokuro-50g" }, quantity: 1 }], currency: "JPY", fulfillment: { methods: [{ type: "shipping" }] } }),
    })
  ).json();
  const stillGuest = await fetch(`${BASE}/checkout-sessions/${guestCo.checkout.id}`);
  check("A6", "(ACLAB)ゲストの checkout を会員のトークンで更新しても会員に付け替わらない", !relink.buyer?.email && stillGuest.status === 200, `buyer=${relink.buyer?.email ?? "なし"} トークン無しの取得=${stillGuest.status}`);

  const memberDone = await completeWithAddress(member.checkout, access);
  const memberOrderId = memberDone.order?.id;
  let o = await getOrder(memberOrderId);
  check("M17", "トークン無しで会員の注文を読むと 401 identity_required と WWW-Authenticate: Bearer(realm・resource_metadata、error 無し)", o.status === 401 && o.json.messages?.[0]?.code === "identity_required" && o.www.startsWith("Bearer ") && o.www.includes(`realm="${BASE}"`) && o.www.includes("resource_metadata=") && !o.www.includes("error="), `${o.status} ${o.www}`);
  o = await getOrder(memberOrderId, "not-a-real-token");
  check("M18", "無効なトークンは 401 と error=\"invalid_token\"", o.status === 401 && o.www.includes('error="invalid_token"'), `${o.status} ${o.www}`);
  const narrow = await login(CHECKOUT_MANAGE);
  const narrowTok = await token({ grant_type: "authorization_code", client_id: CLIENT, code: narrow.loc.searchParams.get("code") ?? "", redirect_uri: REDIRECT, code_verifier: narrow.verifier });
  o = await getOrder(memberOrderId, narrowTok.json.access_token);
  check("M19", "スコープが足りないトークンは 403 insufficient_scope と WWW-Authenticate(scope)", o.status === 403 && o.json.messages?.[0]?.code === "insufficient_scope" && o.www.includes('error="insufficient_scope"') && o.www.includes(ORDER_READ), `${o.status} ${o.www}`);
  o = await getOrder(memberOrderId, access);
  check("M20", "有効なトークン(order:read)なら会員の注文を読める", o.status === 200 && o.json.id === memberOrderId, `${o.status}`);
  const guest = await placeOrder();
  const guestDone = await completeWithAddress(guest.checkout, undefined, { first_name: "太郎", last_name: "佐藤", street_address: "1-1", address_locality: "横浜市", address_region: "神奈川県", postal_code: "220-0001", address_country: "JP" });
  o = await getOrder(guestDone.order?.id);
  check("A2", "(ACLAB)ゲストの注文はトークン無しで読める(会員連携は門ではない)", o.status === 200, `${o.status}`);

  // リフレッシュと失効(RFC 7009)
  const refreshed = await token({ grant_type: "refresh_token", client_id: CLIENT, refresh_token: refresh });
  const access2 = refreshed.json.access_token as string;
  check("A3", "refresh_token で新しい access_token を得られる", refreshed.status === 200 && !!access2 && (await getOrder(memberOrderId, access2)).status === 200, `${refreshed.status}`);
  const rv = await fetch(`${BASE}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ client_id: CLIENT, token: refresh }) });
  const after1 = await getOrder(memberOrderId, access);
  const after2 = await getOrder(memberOrderId, access2);
  const afterRefresh = await token({ grant_type: "refresh_token", client_id: CLIENT, refresh_token: refresh });
  check("M21", "refresh_token を失効させると、そこから発行した access_token もすべて無効になる", rv.status === 200 && after1.status === 401 && after2.status === 401 && afterRefresh.json.error === "invalid_grant", `revoke=${rv.status} access1=${after1.status} access2=${after2.status} refresh=${afterRefresh.json.error}`);
  const rvBad = await fetch(`${BASE}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ client_id: "no-such-client", token: refresh }) });
  check("M22", "失効要求もトークン要求と同じクライアント認証を求める", rvBad.status === 401, `${rvBad.status}`);

  // 期限切れ(店は ACCESS_TOKEN_TTL 秒で access_token を切る)
  const ttl = Number(process.env.ACCESS_TOKEN_TTL ?? 0);
  if (ttl > 0) {
    const fresh = await login(ORDER_READ);
    const ft = await token({ grant_type: "authorization_code", client_id: CLIENT, code: fresh.loc.searchParams.get("code") ?? "", redirect_uri: REDIRECT, code_verifier: fresh.verifier });
    await new Promise((res) => setTimeout(res, (ttl + 1) * 1000));
    o = await getOrder(memberOrderId, ft.json.access_token);
    check("M23", "期限切れのトークンは 401 invalid_token(exp の検証)", o.status === 401 && o.www.includes('error="invalid_token"'), `${o.status} ${o.www.match(/error_description="[^"]*"/)?.[0] ?? ""}`);
  }

  mkdirSync(OUT, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  writeFileSync(`${OUT}/${stamp}.json`, JSON.stringify({ store: BASE, rows }, null, 1));
  const md = ["| ID | 確かめたこと | 結果 | 根拠 |", "|---|---|---|---|", ...rows.map((x) => `| ${x.id} | ${x.must} | ${x.ok ? "PASS" : "FAIL"} | ${x.evidence.replace(/\|/g, "/")} |`)].join("\n");
  writeFileSync(`${OUT}/${stamp}.md`, md + "\n");
  const pass = rows.filter((x) => x.ok).length;
  console.log(`\n${pass} / ${rows.length} PASS`);
  if (pass !== rows.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
