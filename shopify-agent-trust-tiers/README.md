# Shopify の 3 つの信頼ティアを比べるスクリプト

記事: https://agentic-commerce-lab.jp/articles/shopify-agent-trust-tiers

Shopify の UCP MCP サーバーは、エージェントの名乗り方によってリクエストを Anonymous、Signed、Token の 3 つのティアに分けます([Auth and rate limiting](https://shopify.dev/docs/agents/profiles/auth-and-rate-limiting))。このスクリプトは、同じ買い物の流れを名乗り方だけ変えて実行し、応答とレート制限の差を記録します。

| Tier | How the agent identifies itself |
|---|---|
| Anonymous | `Authorization` も署名も付けない |
| Signed | RFC 9421 の HTTP Message Signatures(ES256)。公開鍵は自分の UCP プロフィールに載せる |
| Token | Dev Dashboard で発行した API キーから取得した Bearer トークン |

## 前提

- Node.js 22 以上と pnpm
- パスワード保護を外した Shopify ストアと、そのストアにある商品バリアントの GID。パスワード保護中のストアでは `/api/ucp/mcp` が MCP に届く前に拒否されます。開発用ストアはパスワードを外せないため、有料プランのストアが必要です
- Signed を試す場合は、JSON ファイルを公開できる URL(プロフィールの置き場所)
- Token を試す場合は、[Dev Dashboard](https://dev.shopify.com/dashboard) の Catalogs で発行した API キー

リクエストは実在のストアに届きます。自分が管理するストアか、所有者が検証用と明示しているストアに対してだけ実行してください。

## 動かし方

```sh
pnpm install
cp env.example .env   # 値を入れる
pnpm test

# 3 つのティアで同じ流れを実行する。設定が足りないティアは飛ばす
node --env-file=.env scripts/run-flow.mjs
node --env-file=.env scripts/run-flow.mjs --tier anonymous
```

`run-flow` は `create_cart`、`get_cart`、`create_checkout`、`get_checkout` を順に呼び、最後に checkout とカートを取り消します。`--probe-complete` を付けると、支払い情報なしで `complete_checkout` も呼び、ティアごとの拒否のされ方を記録します。

### Signed の準備

```sh
pnpm gen-key
```

`ucp-profile.json` に、cart と checkout の capability と公開鍵を載せたプロフィールができます。このファイルを HTTPS で公開し、その URL を `.env` の `AGENT_PROFILE_URL` に入れます。標準出力に出る `UCP_SIGNING_KEY_JWK=...` の行は秘密鍵なので、`.env` にだけ書きます。

プロフィールの配信には条件があります(2026 年 10 月の実測)。

- `Content-Type` が `application/json` であること。`raw.githubusercontent.com` は `text/plain` で返すため使えません
- `Cache-Control` ヘッダーに `public` と `max-age` の両方が入っていること(例: `public, max-age=3600`。`public, max-age=0, must-revalidate` も通る)。どちらかが欠けると Shopify はプロフィールを受け付けません。GitHub Pages の既定は `max-age=600` だけなので使えません
- Shopify はプロフィールの取得結果をホスト単位でしばらく保持します。URL のクエリを変えても再取得されないので、配信の設定を直したあとは時間を置くか別のホストで試してください
- 条件を満たさないとき、ストアの MCP は `HTTP signature error: key_not_found` を返します。原因が分かりにくいので、先に Global Catalog(`https://catalog.shopify.com/api/ucp/mcp`)へ同じプロフィールで `search_catalog` を送ると、`profile_malformed: Invalid content type` や `Invalid cache control` のように理由が返ります

GitHub Pages と raw.githubusercontent.com はこの条件を満たしません(前者は `max-age=600` だけ、後者は `text/plain`)。このデモでは手元のサーバーで配信し、[cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) の Quick Tunnel(アカウント不要)で HTTPS の URL を付けます。

```sh
# ターミナル 1: プロフィールを配信する(Shopify が取りに来るとログに出る)
pnpm serve-profile

# ターミナル 2: トンネルを開く。表示された https://....trycloudflare.com を控える
cloudflared tunnel --url http://localhost:8787
```

`.env` の `AGENT_PROFILE_URL` に `https://<表示されたホスト>/ucp-profile.json` を入れて `run-flow` を実行します。トンネルの URL は起動ごとに変わるので、エージェントの身元も毎回変わります。検証用と割り切ってください。Shopify は取得結果をホスト単位でしばらく保持するので、プロフィールを直したあとはトンネルを立て直すのが確実です。エージェントのプロフィールは店側の `/.well-known/ucp` と違い、固定のパスではなく任意の URL で指定できます。

署名の組み立てで注意する点が 1 つあります。状態を変えるツール(`create_cart`、`create_checkout`、`update_*`、`cancel_*`、`complete_checkout`)では、`Idempotency-Key` ヘッダーを付けて署名対象に含める必要があります。無いと `HTTP signature error: signature_missing` になります。`get_cart` のような読み取りでは不要です。

### buyer-linked token で complete_checkout を試す

Token ティアの Bearer には 2 種類あります。`run-flow` が使うのはエージェント単体の client credentials のトークンで、購入者の身元は乗っていません。Shopify にはもう 1 つ、Shop にログインした購入者の身元を乗せる [buyer-linked token](https://shopify.dev/docs/agents/profiles/buyer-linked-tokens) があります。Shop を委任 IdP にした OAuth、RFC 8693 のトークン交換、RFC 7523 の引き換えの 3 段で取ります。

```sh
# 1. Shop の同意画面の URL が出るので、ブラウザで開いて Shop にログインし、同意する
#    http://localhost:8788/callback で認可コードを受け取り、ストア向けの buyer-linked token を .env.buyer に書く
pnpm buyer-link

# 2. 0 円・配送不要の商品で checkout を ready_for_complete まで進め、支払い情報なしで complete_checkout を送る
#    エージェント単体の Token(token)と buyer-linked token(buyer)を続けて実行して比べる
node --env-file=.env --env-file=.env.buyer scripts/probe-complete.mjs --tier both --variant gid://shopify/ProductVariant/...
```

`buyer-link` には、Dev Dashboard の API キーに `http://localhost:8788/callback`(`OAUTH_REDIRECT_URI` で変更可)を redirect URI として登録しておく必要があります。登録が無いと Shop の同意画面は `invalid_request` を返します。buyer-linked token の有効期限は 60 分で、更新はできません。切れたら `buyer-link` をやり直します。

`probe-complete` は、`create_checkout` が連絡先の不足を返したときだけ `update_checkout` でメールアドレスを入れます。buyer-linked token で連絡先や住所が最初から埋まるなら、その更新は飛び、応答の `buyer` と `fulfillment` が `results/` に残ります。

### レート制限を見る

```sh
node --env-file=.env scripts/probe-rate-limit.mjs --tier anonymous --max 30
```

カートを 1 つ作り、`get_cart` を続けて呼びます。HTTP 429 か `Retry-After` ヘッダーが返った時点で止まります。回数の上限は 200 です。

## 環境変数

| Variable | Required for | Purpose |
|---|---|---|
| `SHOP_DOMAIN` | all | 検証先のストアのドメイン |
| `VARIANT_ID` | all | カートに入れる商品バリアントの GID |
| `ADDRESS_COUNTRY` | (optional) | 見積もりに使う国コード。既定は `JP` |
| `AGENT_PROFILE_URL` | Signed | 自分の UCP プロフィールの URL。未設定なら Shopify が公開している例を使う |
| `UCP_SIGNING_KEY_JWK` | Signed | `pnpm gen-key` が出力する秘密鍵 |
| `SHOPIFY_CLIENT_ID` / `SHOPIFY_CLIENT_SECRET` | Token | Dev Dashboard の API キー |
| `BUYER_IP` | Token | 買い手の IP アドレス。`Shopify-Buyer-IP` ヘッダーとして送る。無いと Token の呼び出しは 422 で弾かれる |
| `BUYER_LINKED_TOKEN` | buyer | `pnpm buyer-link` が `.env.buyer` に書く。`--env-file=.env.buyer` を足して読む |
| `OAUTH_REDIRECT_URI` | (optional) | `buyer-link` が認可コードを受け取る URL。既定は `http://localhost:8788/callback` |

## 出力

端末に呼び出しごとの表を出し、全文を `results/*.jsonl` に保存します。保存する時点で、ストアのドメイン、API キー、Bearer トークン、署名の値、URL の `key` パラメーターを伏せます。`results/` は git の対象外です。

## 構成

```
lib/config.mjs      環境変数の読み込みと、ティアごとに必要な設定
lib/tiers.mjs       ティアごとのヘッダー(Bearer トークンの取得を含む)
lib/buyer-link.mjs  buyer-linked token の 3 段(ディスカバリー、OAuth、トークン交換、引き換え)
lib/signature.mjs   RFC 9421 の署名(Content-Digest、signature base、ES256)
lib/mcp.mjs         MCP の呼び出しと、応答から比べる項目の抜き出し
lib/redact.mjs      ログの伏せ字
lib/record.mjs      JSONL への保存と表の整形
scripts/            gen-key、serve-profile、run-flow、probe-rate-limit、buyer-link、probe-complete
test/               node --test のテスト
```
