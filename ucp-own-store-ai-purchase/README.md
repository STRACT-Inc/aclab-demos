# 自作 EC を UCP 対応にして AI に買わせるデモ(店と買い手)

架空の EC サイト「ACLAB Store」(日本茶・和菓子・キッチン雑貨・アパレルの 24 商品、税込の円、国内配送)に UCP(Universal Commerce Protocol。Google・Shopify が主導する取引の共通規格)の窓口を足し、Claude Code に買い物をさせるデモです。次の 2 本の記事で使いました。

- 前編: [自作 EC を UCP 対応にしたら、AI は人に聞かずに 4,750 円の注文を確定した](https://agentic-commerce-lab.jp/articles/ucp-own-store-ai-purchase)
- 後編: [UCP 公式テストに 64 件合格しても確かめられない 6 つを、自作 EC で測った](https://agentic-commerce-lab.jp/articles/ucp-own-store-beyond-conformance)

店は手元のパソコンだけで動かします。支払いは模擬で、お金は動きません。

## 構成

```
store/    店。UCP 公式サンプル(rest/nodejs)をもとに、ACLAB Store の商品と価格の計算を載せたもの
  src/aclab/      ACLAB で足した部分(確認画面、カート、会員連携、8月版の窓口など)
  aclab/          ACLAB Store の計算部分と商品データ
  scripts/        起動前の準備と、検証スクリプト
  conformance/    公式適合テストを ACLAB Store に向けるための設定
buyer/    買い手。Claude Code に Shopify の UCP クライアント(@shopify/ucp-cli 0.9.0)を持たせる
```

店は REST と MCP の 2 つの窓口を持ちます。ucp-cli は店と MCP でしか話さないので、AI の買い物は MCP の窓口を通ります。公式適合テストは REST の窓口を使います。

## 前提

- Node.js 20 以上(記事では 24.18.0)と pnpm
- jq(`scripts/flow-0825.sh` が使う)
- uv(公式適合テストと、8月版の応答の検証に使う)
- Claude Code(買い手として動かすとき)
- macOS か Linux(検証スクリプトは bash と lsof を使う)

## 店を動かす

```sh
cd store
pnpm install
pnpm seed:aclab   # 24 商品を databases/aclab/ に入れる(在庫ありは 1000、なしは 0)
pnpm dev:aclab    # http://localhost:8182
```

`http://localhost:8182/.well-known/ucp` が店の名刺(UCP のプロファイル)です。`pnpm dev:aclab` は確認画面をオンにして起動します。AI が注文を確定しようとすると、店は確定を止めて確認画面(`/confirm/<checkout の ID>`)に回し、人がそこで支払い方法を選んで確定します。確認画面をオフにするには `CONFIRM_ON_STORE_PAGE=0 pnpm dev:aclab` で起動します。

主な環境変数です。

| 環境変数 | 既定値 | 用途 |
|---|---|---|
| `PORT` | `8182` | 店のポート番号 |
| `HOST` | `127.0.0.1` | 店が待ち受けるアドレス。同じネットワークの他の機器から届かないよう、手元だけにしている |
| `STORE_BASE_URL` | `http://localhost:<PORT>` | 名刺・確認画面の URL・OAuth の発行者に書く店の URL |
| `CONFIRM_ON_STORE_PAGE` | `1`(`dev:aclab`) | 確定を API で済ませず、店の確認画面に回す |
| `REQUIRE_SIGNATURES` | `false` | 要求の署名(RFC 9421)を必須にする |
| `REJECT_RAW_CARD_NUMBER` | `0` | `1` で、確定の要求に入った生のカード番号を断る(公式適合テストはカード番号のテスト 1 件が不合格になる)。要求の記録には残る(下の「本番では閉じるもの」) |
| `IDENTITY_LINKING` | オン | `0` で会員連携(OAuth 2.0)を切る |
| `ACCESS_TOKEN_TTL` | `600` | アクセストークンの有効期限(秒) |
| `UCP_ROOT_VERSION` | `2026-08-25` | `/.well-known/ucp` で返す名刺の版 |

## AI に買わせる

店を起動したまま、別の端末で次を実行します。

```sh
cd buyer
pnpm install
pnpm run setup:claude   # .claude/settings.json と ucp-cli 同梱の手順書を用意する
claude
```

`pnpm run setup:claude` は `claude-settings.json` をもとに `.claude/settings.json` を作ります。AI に許すのは `ucp` コマンドだけで、Web の取得、curl、wget、sqlite3 と、`store/` やこの README を読むことは禁じます。AI が店のコードやデータベースから答えを探さず、UCP だけで買い物をするためです。店が確認画面に回すと、ucp-cli がその URL をブラウザで開きます。

Claude Code には、たとえば次のように頼みます。

```
手元の ACLAB Store(http://localhost:8182)で、玉露を 2 つ買ってください。届け先は東京都千代田区丸の内 1-1-1、山田太郎です。
```

## 会員として買わせる

店はデモ会員を 1 人持っています(山田 花子、`hanako@example.jp`、パスワード `aclab-demo`、住所 2 件)。ucp-cli は OAuth を実装していないので、ログインと同意は補助スクリプトが受け持ち、得たトークンを ucp-cli のプロファイル `aclab-member` に書きます。

```sh
cd store
pnpm exec tsx scripts/identity-login.ts   # ブラウザでログインして許可する
cd ../buyer
UCP_PROFILE=aclab-member claude
```

会員として購入手続きを作ると、名前とメールが入り、配送を指定すると登録住所 2 件が届け先に並びます。

## 検証スクリプト

どれも `store/` で実行します。結果は `store/results/` に残ります。

| スクリプト | 分かること | ポート |
|---|---|---|
| `pnpm conformance` | 公式適合テスト(Universal-Commerce-Protocol/conformance のコミット 016ecbc、仕様 2026-04-08)をファイルごとに回し、合格・不合格・スキップを集計する | 8183 |
| `bash scripts/signature-experiment.sh` | 署名を必須にした店へ、正しい署名・署名なし・改ざん・再送の要求(RFC 9421)を 3 回ずつ送る | 8184 |
| `bash scripts/identity-check.sh` | UCP の会員連携の MUST(OAuth 2.0、PKCE、RFC 9207、トークンの検証、取り消し)を確かめる | 8185 |
| `bash scripts/flow-0825.sh` | 2026-08-25 版の MCP の窓口で ucp-cli から買い(検索、カート、購入手続き、確認画面、注文)、応答を Python の `ucp-sdk` 0.5.0 で検証する | 8182 を使う |

公式適合テストは初回に `store/vendor/conformance` へテストを取得します。公式テストは金額の数値を 100 倍して読む(セント前提)ため、`conformance/aclab/` の設定では価格を文字列で書いています。理由は `conformance/aclab/README.md` にあります。

## 2026-08-25 版との両対応

店の中身は 2026-04-08 版で動かし、8月版の窓口で要求と応答を変換します(`src/aclab/v0825.ts`)。

| URL | 版 |
|---|---|
| `/.well-known/ucp` | 2026-08-25(`supported_versions` で 4月版の名刺を案内する) |
| `/.well-known/ucp/2026-04-08` | 2026-04-08 |
| `/v/2026-08-25/...`、`/v/2026-08-25/mcp` | 2026-08-25 の REST と MCP |
| `/checkout-sessions` など、`/mcp` | 2026-04-08 の REST と MCP |

ucp-cli は既定で 8月版を選びます。4月版に固定したプロファイルでは、`supported_versions` をたどって 4月版の窓口を使います。

## デモ用のため、本番では閉じるもの

この店は手元で動かすためのものです。インターネットや社内のネットワークに公開しないでください。店は 127.0.0.1 だけで待ち受けます。公式サンプルから引き継いだ動きや、デモのために単純にしたところが残っています。

- 店の確認画面(`/confirm/<checkout の ID>`)にはログインがありません。URL を知っていれば、誰でも購入者の名前・住所・メールを見て、確定まで進められます。買い手の AI も確定できてしまうので、このデモでは買い手の設定(`buyer/claude-settings.json`)で AI に Web の取得と curl を禁じています。外のサイトからの送信と、画面を開いた後に書き換えられた内容での確定は断ります。本番では、確認画面にも店のログインを求めてください
- 店は、買い手が名乗った名刺の URL へ取りに行き、名刺に書かれた webhook の URL へ注文を送ります。この取得は http や localhost、社内の宛先も拒まず、転送(リダイレクト)にも従います。`ALLOW_INSECURE_PROFILE_URLS` が効くのは、署名の鍵を取りに行くときだけです
- 店は受け取った要求をそのまま記録します。生のカード番号とセキュリティコードを送ると、標準出力と SQLite(`request_logs` と購入手続き)に残ります。`REJECT_RAW_CARD_NUMBER=1` でも、断るのは確定の要求だけです
- 注文を書き換える窓口(`PUT /orders/<ID>`)は、公式適合テストが使うため、会員の注文以外は開いたままです
- デモ会員のパスワードは固定で、OAuth のクライアントも 1 つだけを登録しています。パスワードとトークンは平文で保存しています
- 冪等キー、購入手続き、注文、トークンは手元の SQLite に置いています
- テスト用の窓口(`/testing/simulate-shipping`)が有効です。合言葉の既定値はコードに書いてあります

## ライセンス

- `store/` は Apache License 2.0 です(`store/LICENSE`)。UCP 公式サンプルから改変したファイルには、改変の旨を書いています(`store/UPSTREAM.md`)
- それ以外は、このリポジトリの MIT License です
