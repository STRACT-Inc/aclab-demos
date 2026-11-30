# 店(ACLAB Store の UCP 対応版)

UCP の公式サンプル(Universal-Commerce-Protocol/samples の `rest/nodejs`)をもとに、エージェンティックコマースラボの記事用デモ EC「ACLAB Store」の商品と価格の計算を載せた店です。動かし方は 1 つ上の `README.md` にあります。

- もとにしたコミットと、改変の扱いは `UPSTREAM.md` に書いています。公式サンプルの元の README は `UPSTREAM-README.md` です
- 公式サンプルから改変したファイルには、ライセンス表記の直後に `Modified by Agentic Commerce Lab` で始まる 1 行を入れています
- 公式サンプルの単体テスト(`test/`)は、商品・通貨・価格の計算を差し替えたため外しました。この店の確認には、公式の適合テスト(`scripts/conformance.sh`)と `scripts/` の検証スクリプトを使います

ライセンス: Apache License 2.0(`LICENSE`)
