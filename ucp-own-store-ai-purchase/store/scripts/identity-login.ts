// 会員連携の手伝い(買い手=プラットフォーム側の役)。ucp-cli 0.9.0 は OAuth を実装していないので、
// 人がブラウザで店にログインして同意する部分をこのスクリプトが受け持ち、得たトークンを ucp-cli のヘッダ設定に書く。
// プラットフォームの MUST(PKCE、state と iss の確認)はここで守る。
//   使い方: npx tsx scripts/identity-login.ts          ブラウザが開くのでログインして許可する
//           npx tsx scripts/identity-login.ts --auto   (検証用)デモ会員でフォームを直接送る
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

const STORE = process.env.STORE_URL ?? "http://localhost:8182";
const CLIENT = "aclab-demo-agent";
// 買い手のフォルダ。既定は店の隣の buyer/
const BUYER = process.env.BUYER_DIR ?? fileURLToPath(new URL("../../buyer", import.meta.url));
const UCP_HOME = process.env.BUYER_UCP_HOME ?? `${BUYER}/.ucp`;
const PROFILE = "aclab-member";
// 買い手のプロファイルの版。店の名刺の既定は 8月版なので 8月版にそろえる(4月版で試すときは UCP_VERSION=2026-04-08)
const VERSION = process.env.UCP_VERSION ?? "2026-08-25";
const SCOPE = "dev.ucp.shopping.order:read dev.ucp.shopping.checkout:manage";
const AUTO = process.argv.includes("--auto");

const b64url = (b: Buffer) => b.toString("base64url");
const verifier = b64url(randomBytes(32));
const challenge = b64url(createHash("sha256").update(verifier).digest());
const state = randomUUID();

async function main() {
  const meta: any = await (await fetch(`${STORE}/.well-known/oauth-authorization-server`)).json();
  if (!meta.issuer) throw new Error("店が認可サーバのメタデータを公開していません");

  const server = http.createServer();
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const port = (server.address() as AddressInfo).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const authorize = new URL(meta.authorization_endpoint);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: CLIENT,
    redirect_uri: redirectUri,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })) authorize.searchParams.set(k, v);

  const callback = new Promise<URL>((resolve) => {
    server.on("request", (req, res) => {
      const u = new URL(req.url ?? "/", redirectUri);
      if (u.pathname !== "/callback") return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<p>会員連携が終わりました。このタブを閉じてください。</p>");
      resolve(u);
    });
  });

  if (AUTO) {
    const form = new URLSearchParams({
      ...Object.fromEntries(authorize.searchParams),
      email: "hanako@example.jp",
      password: "aclab-demo",
      decision: "allow",
    });
    const r = await fetch(meta.authorization_endpoint, { method: "POST", body: form, redirect: "manual" });
    await fetch(r.headers.get("location")!);
  } else {
    console.log(`ブラウザでログインして許可してください:\n${authorize}\n`);
    spawnSync("open", [authorize.toString()]);
  }

  const got = await callback;
  server.close();
  // プラットフォームの MUST: state と iss を確かめ、合わなければ捨てる
  if (got.searchParams.get("state") !== state) throw new Error("state が一致しません。応答を捨てます");
  if (got.searchParams.get("iss") !== meta.issuer) throw new Error("iss が issuer と一致しません。応答を捨てます");
  if (got.searchParams.get("error")) throw new Error(`認可されませんでした: ${got.searchParams.get("error")}`);

  const tok: any = await (
    await fetch(meta.token_endpoint, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: CLIENT,
        code: got.searchParams.get("code") ?? "",
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    })
  ).json();
  if (!tok.access_token) throw new Error(`トークンを得られませんでした: ${JSON.stringify(tok)}`);

  // ucp-cli の名前付きプロファイルを用意し、この店への要求に Authorization を付ける
  const ucp = `${BUYER}/node_modules/.bin/ucp`;
  const dir = `${UCP_HOME}/profiles/${PROFILE}`;
  if (!existsSync(`${dir}/profile.json`)) {
    execFileSync(ucp, ["profile", "init", "--name", PROFILE, "--version", VERSION], { env: { ...process.env, UCP_HOME }, stdio: "ignore" });
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    `${dir}/headers.json`,
    JSON.stringify({ businesses: { [STORE]: { Authorization: `Bearer ${tok.access_token}` } } }, null, 2)
  );
  console.log(`会員連携ができました(scope: ${tok.scope}、有効 ${tok.expires_in} 秒)。`);
  console.log(`ucp-cli のプロファイル ${PROFILE} に Authorization を書きました: ${dir}/headers.json`);
  console.log(`AI を会員として動かすには: cd ${BUYER} && UCP_PROFILE=${PROFILE} claude`);
}

main().catch((e) => {
  console.error(String(e.message ?? e));
  process.exit(1);
});
