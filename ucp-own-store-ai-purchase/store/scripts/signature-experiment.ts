// 受信リクエストの署名(RFC 9421)を店がどう扱うかの実験。
// 買い手(エージェント)の役をこのスクリプトが担う: ES256 の鍵を作り、名刺(platform profile)を手元で配り、
// 公式 Node サンプル由来の signRequest で署名した要求を、改ざんの種類ごとに店へ送る。店は REQUIRE_SIGNATURES=true で動かす。
import { generateKeyPairSync, randomUUID } from "node:crypto";
import http from "node:http";
import { writeFileSync, mkdirSync } from "node:fs";
import { contentDigest, jwkFromPublicKey, signRequest } from "../src/utils/signature";

const STORE = process.env.STORE_URL ?? "http://localhost:8184";
const PROFILE_PORT = Number(process.env.PROFILE_PORT ?? 8286);
const PROFILE_URL = `http://localhost:${PROFILE_PORT}/profile.json`;
/** 8月版の買い手の名刺。鍵は signing_keys[] ではなく keys[] で配る */
const PROFILE_0825_URL = `http://localhost:${PROFILE_PORT}/profile-0825.json`;
const ROUNDS = Number(process.env.ROUNDS ?? 3);
const OUT = process.env.OUT ?? "results/signatures";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const KID = "aclab-agent-2026";
const profile = {
  ucp: { version: "2026-04-08", capabilities: { "dev.ucp.shopping.checkout": [{ version: "2026-04-08" }] } },
  signing_keys: [jwkFromPublicKey(publicKey, KID)],
};
const profile0825 = {
  ucp: { version: "2026-08-25", capabilities: { "dev.ucp.shopping.checkout": [{ version: "2026-08-25" }] } },
  keys: [jwkFromPublicKey(publicKey, KID)],
};
const PROFILES: Record<string, object> = { "/profile.json": profile, "/profile-0825.json": profile0825 };
const server = http
  .createServer((req, res) => {
    const doc = PROFILES[req.url ?? ""];
    res.writeHead(doc ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(doc ?? {}));
  })
  .listen(PROFILE_PORT);

const BODY = { line_items: [{ item: { id: "tea-gyokuro-50g" }, quantity: 1 }], currency: "JPY" };

type Prepared = { headers: Record<string, string>; body: string; path?: string };

/** 正しく署名した要求を作る */
function signed(idem: string, opts: { kid?: string; created?: number; body?: object; path?: string; profile?: string } = {}): Prepared {
  const path = opts.path ?? "/checkout-sessions";
  const body = JSON.stringify(opts.body ?? BODY);
  const base: Record<string, string> = {
    "content-type": "application/json",
    "ucp-agent": `profile="${opts.profile ?? PROFILE_URL}"`,
    "idempotency-key": idem,
  };
  const sig = signRequest(privateKey, opts.kid ?? KID, "POST", `${STORE}${path}`, base, Buffer.from(body), opts.created);
  return { headers: { ...base, ...Object.fromEntries(Object.entries(sig).map(([k, v]) => [k.toLowerCase(), v])) }, body, path };
}

/** Idempotency-Key ヘッダを付けずに /mcp へ署名する(meta にも冪等キーが無い要求) */
function signedNoIdem(bodyObj: object): Prepared {
  const body = JSON.stringify(bodyObj);
  const base: Record<string, string> = { "content-type": "application/json", "ucp-agent": `profile="${PROFILE_URL}"` };
  const sig = signRequest(privateKey, KID, "POST", `${STORE}/mcp`, base, Buffer.from(body));
  return { headers: { ...base, ...Object.fromEntries(Object.entries(sig).map(([k, v]) => [k.toLowerCase(), v])) }, body, path: "/mcp" };
}

const CASES: Array<{ id: string; label: string; make: () => Prepared | Prepared[] }> = [
  { id: "valid", label: "正しい署名(対照)", make: () => signed(randomUUID()) },
  {
    id: "unsigned",
    label: "署名なし",
    make: () => ({
      headers: { "content-type": "application/json", "ucp-agent": `profile="${PROFILE_URL}"`, "idempotency-key": randomUUID() },
      body: JSON.stringify(BODY),
    }),
  },
  {
    id: "body_tampered",
    label: "署名のあとで本文を書き換える(数量 1 → 9)",
    make: () => {
      const p = signed(randomUUID());
      return { ...p, body: JSON.stringify({ ...BODY, line_items: [{ item: { id: "tea-gyokuro-50g" }, quantity: 9 }] }) };
    },
  },
  {
    id: "body_and_digest_tampered",
    label: "本文を書き換え、Content-Digest も付け替える",
    make: () => {
      const p = signed(randomUUID());
      const body = JSON.stringify({ ...BODY, line_items: [{ item: { id: "tea-gyokuro-50g" }, quantity: 9 }] });
      return { headers: { ...p.headers, "content-digest": contentDigest(Buffer.from(body)) }, body };
    },
  },
  { id: "unknown_key", label: "名刺に無い鍵 ID で署名する", make: () => signed(randomUUID(), { kid: "no-such-key" }) },
  {
    id: "old_created",
    label: "1 年前の時刻(created)で署名する",
    make: () => signed(randomUUID(), { created: Math.floor(Date.now() / 1000) - 365 * 24 * 3600 }),
  },
  {
    id: "replay_same",
    label: "同じ要求をそのまま再送する(2 回送り、2 回目を記録)",
    make: () => {
      const p = signed(randomUUID());
      return [p, p];
    },
  },
  {
    id: "replay_new_idem",
    label: "冪等キーだけ書き換えて再送する",
    make: () => {
      const p = signed(randomUUID());
      return { ...p, headers: { ...p.headers, "idempotency-key": randomUUID() } };
    },
  },
  {
    id: "mcp_valid",
    label: "MCP の窓口へ正しい署名で create_checkout",
    make: () =>
      signed(randomUUID(), {
        path: "/mcp",
        body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_checkout", arguments: { meta: { "ucp-agent": { profile: PROFILE_URL } }, checkout: BODY } } },
      }),
  },
  {
    id: "mcp_meta_profile_spoofed",
    label: "MCP: 自分の鍵で署名し、meta の名刺だけ他人の URL に差し替える",
    make: () =>
      signed(randomUUID(), {
        path: "/mcp",
        body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_checkout", arguments: { meta: { "ucp-agent": { profile: "https://victim.example/profile.json" } }, checkout: BODY } } },
      }),
  },
  {
    id: "mcp_replay_no_meta_key",
    label: "MCP: meta に冪等キーの無い署名済み要求をそのまま再送する(2 回目を記録)",
    make: () => {
      const p = signedNoIdem({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_checkout", arguments: { meta: { "ucp-agent": { profile: PROFILE_URL } }, checkout: BODY } },
      });
      return [p, p];
    },
  },
  {
    id: "mcp_unsigned",
    label: "MCP の窓口へ署名なしで create_checkout",
    make: () => ({
      path: "/mcp",
      headers: { "content-type": "application/json", "ucp-agent": `profile="${PROFILE_URL}"`, "idempotency-key": randomUUID() },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_checkout", arguments: { meta: { "ucp-agent": { profile: PROFILE_URL } }, checkout: BODY } } }),
    }),
  },
  // 8月版の窓口。買い手は 8月版の名刺(鍵は keys[])を使う
  {
    id: "v0825_rest_valid",
    label: "8月版の REST の窓口へ正しい署名で(鍵は keys[] で配る)",
    make: () => signed(randomUUID(), { path: "/v/2026-08-25/checkout-sessions", profile: PROFILE_0825_URL }),
  },
  {
    id: "v0825_rest_unsigned",
    label: "8月版の REST の窓口へ署名なしで",
    make: () => ({
      path: "/v/2026-08-25/checkout-sessions",
      headers: { "content-type": "application/json", "ucp-agent": `profile="${PROFILE_0825_URL}"`, "idempotency-key": randomUUID() },
      body: JSON.stringify(BODY),
    }),
  },
  {
    id: "v0825_mcp_valid",
    label: "8月版の MCP の窓口へ正しい署名で create_checkout",
    make: () =>
      signed(randomUUID(), {
        path: "/v/2026-08-25/mcp",
        profile: PROFILE_0825_URL,
        body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_checkout", arguments: { meta: { "ucp-agent": { profile: PROFILE_0825_URL } }, checkout: BODY } } },
      }),
  },
  {
    id: "v0825_mcp_unsigned",
    label: "8月版の MCP の窓口へ署名なしで create_checkout",
    make: () => ({
      path: "/v/2026-08-25/mcp",
      headers: { "content-type": "application/json", "ucp-agent": `profile="${PROFILE_0825_URL}"`, "idempotency-key": randomUUID() },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_checkout", arguments: { meta: { "ucp-agent": { profile: PROFILE_0825_URL } }, checkout: BODY } } }),
    }),
  },
];

async function send(p: Prepared) {
  const res = await fetch(`${STORE}${p.path ?? "/checkout-sessions"}`, { method: "POST", headers: p.headers, body: p.body });
  const raw: any = await res.json().catch(() => ({}));
  // MCP は JSON-RPC の result.structuredContent に checkout が入る
  const json: any = raw?.result?.structuredContent ?? raw;
  const code = raw?.error ? `jsonrpc_error(${raw.error.code})` : json?.messages?.[0]?.code ?? (json?.id ? "created" : "");
  return { status: res.status, code, checkout_id: json?.id ?? null };
}

async function main() {
  const rows: any[] = [];
  for (const c of CASES) {
    for (let round = 1; round <= ROUNDS; round++) {
      const prepared = c.make();
      const list = Array.isArray(prepared) ? prepared : [prepared];
      const results = [];
      for (const p of list) results.push(await send(p));
      const last = results[results.length - 1];
      rows.push({
        case: c.id,
        label: c.label,
        round,
        status: last.status,
        code: last.code,
        same_checkout_as_first: list.length > 1 ? results[0].checkout_id === last.checkout_id : null,
      });
    }
  }
  mkdirSync(OUT, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  writeFileSync(`${OUT}/${stamp}.json`, JSON.stringify({ store: STORE, rounds: ROUNDS, rows }, null, 1));
  const lines = ["| 要求 | 回数 | 店の応答 | エラーコード |", "|---|---|---|---|"];
  for (const c of CASES) {
    const rs = rows.filter((r) => r.case === c.id);
    const statuses = [...new Set(rs.map((r) => r.status))].join(", ");
    const codes = [...new Set(rs.map((r) => r.code))].join(", ");
    const same = rs[0].same_checkout_as_first === null ? "" : `(1 回目と同じ注文: ${rs.filter((r) => r.same_checkout_as_first).length}/${rs.length})`;
    lines.push(`| ${c.label} | ${rs.length} | ${statuses} ${same} | ${codes} |`);
  }
  writeFileSync(`${OUT}/${stamp}.md`, lines.join("\n") + "\n");
  console.log(lines.join("\n"));
  server.close();
}

main().catch((e) => {
  console.error(e);
  server.close();
  process.exit(1);
});
