#!/usr/bin/env bash
# 8月版の MCP 窓口で、検索 → カート → 購入手続き → 店の確認画面(人の役を curl で代行) → 注文 まで通す
set -uo pipefail
# 使い方: 店(8182)を起動してから bash scripts/flow-0825.sh 。結果は results/v0825/<時刻>/ に残る
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SP=$ROOT/results/v0825/$(date -u +%Y%m%dT%H%M%S); mkdir -p "$SP"
BUYER=${BUYER_DIR:-$(cd "$ROOT/../buyer" && pwd)}
UCP=$BUYER/node_modules/.bin/ucp
export UCP_BUSINESS=${UCP_BUSINESS:-http://localhost:8182} UCP_HOME=${UCP_HOME:-$BUYER/.ucp} UCP_TEST_ALLOW_INSECURE_LOCALHOST=true
J() { jq -c "$@"; }
echo "# search"; $UCP catalog search --set /query='"玉露"' --format json > $SP/f-search.json; J '{v:.ucp.version, n:(.result.products|length), first:.result.products[0]|{id, title, desc:.description, v0:.variants[0]|{id, price, desc:.description}}}' $SP/f-search.json
VID=$(jq -r '.result.products[0].variants[0].id' $SP/f-search.json)
echo "# cart create ($VID x2)"; $UCP cart create --set "/line_items=[{\"item\":{\"id\":\"$VID\"},\"quantity\":2}]" --format json > $SP/f-cart.json; J '{v:.ucp.version, id:.result.id, totals:.result.totals, msgs:[.result.messages[]?|.code]}' $SP/f-cart.json
CART=$(jq -r '.result.id' $SP/f-cart.json)
echo "# checkout create from cart"; $UCP checkout create --set "/cart_id=\"$CART\"" --format json > $SP/f-co.json; J '{v:.ucp.version, id:.result.id, status:.result.status, lines:[.result.line_items[]|{id:.item.id,q:.quantity}]}' $SP/f-co.json
CO=$(jq -r '.result.id' $SP/f-co.json)
LINES=$(jq -c '[.result.line_items[]|{id, item:{id:.item.id}, quantity}]' $SP/f-co.json)
echo "# checkout update (buyer + JP address)"
$UCP checkout update "$CO" --set "/line_items=$LINES" --input '{"buyer":{"email":"taro@example.jp","first_name":"太郎","last_name":"検証"},"fulfillment":{"methods":[{"type":"shipping","destinations":[{"type":"shipping_address","street_address":"丸の内1-1-1","address_locality":"千代田区","address_region":"東京都","postal_code":"100-0005","address_country":"JP","first_name":"太郎","last_name":"検証"}]}]}}' --format json > $SP/f-co-upd.json
J '{v:.ucp.version, status:.result.status, dest:.result.fulfillment.methods[0].destinations[0]|{type,id}, opt:.result.fulfillment.methods[0].groups[0].options[0]|{id,title,description}, totals:[.result.totals[]|{type,amount}]}' $SP/f-co-upd.json
echo "# checkout update (select jp-standard)"
FUL=$(jq -c '{methods:[.result.fulfillment.methods[]|{id, type, line_item_ids, selected_destination_id, destinations, groups:[.groups[]|{id, line_item_ids, selected_option_id:.options[0].id}]}]}' $SP/f-co-upd.json)
$UCP checkout update "$CO" --set "/line_items=$LINES" --set "/fulfillment=$FUL" --input '{"buyer":{"email":"taro@example.jp","first_name":"太郎","last_name":"検証"}}' --format json > $SP/f-co-upd2.json
J '{v:.ucp.version, status:.result.status, sel:.result.fulfillment.methods[0].groups[0].selected_option_id, totals:[.result.totals[]?|{type,amount}], err:[.result.messages[]?|select(.type=="error")|.content]}' $SP/f-co-upd2.json
echo "# complete (expect escalation to store page)"
rm -f $SP/f-esc.json
$UCP checkout complete "$CO" --input '{"payment":{"instruments":[{"handler_id":"pay_on_store_page","type":"store_page","display":{"method":"convenience_store"}}]}}' --on-escalation "cat > $SP/f-esc.json" --format json > $SP/f-co-done.json
J '{v:.ucp.version, status:.result.status, continue_url:.result.continue_url, msgs:[.result.messages[]?|{type,code,severity}]}' $SP/f-co-done.json
echo "# escalation hook payload"; J . $SP/f-esc.json 2>/dev/null || echo "(hook not fired)"
URL=$(jq -r '.result.continue_url' $SP/f-co-done.json)
echo "# human confirms on store page (preselected method?)"; PAGE=$(curl -s "$URL"); echo "$PAGE" | grep -o 'value="[a-z_]*" required checked'
# 確定ボタンの送信には、画面に出した内容の要約(shown)が載る。画面を開いた後に中身が変わっていれば店は確定しない
SHOWN=$(echo "$PAGE" | grep -o 'name="shown" value="[0-9a-f]*"' | sed 's/.*value="//; s/"$//')
curl -s -o /dev/null -w "POST confirm -> %{http_code} %{redirect_url}\n" -X POST -d payment_method=convenience_store -d "shown=$SHOWN" "$URL"
echo "# checkout get after human"; $UCP checkout get "$CO" --format json > $SP/f-co-after.json; J '{v:.ucp.version, status:.result.status, order:.result.order.id, pm:[.result.payment.instruments[]?|.display]}' $SP/f-co-after.json
OID=$(jq -r '.result.order.id' $SP/f-co-after.json)
echo "# order get"; $UCP order get "$OID" --format json > $SP/f-order.json; J '{v:.ucp.version, id:.result.id, totals:[.result.totals[]?|{type,amount}], exp:[.result.fulfillment.expectations[]?|.destination.type], msgs:[.result.messages[]?|.code]}' $SP/f-order.json
echo "# Python ucp-sdk 0.5.0 で応答を検証"
jq -n --slurpfile s $SP/f-search.json --slurpfile c $SP/f-cart.json --slurpfile u $SP/f-co-upd2.json --slurpfile d $SP/f-co-done.json --slurpfile a $SP/f-co-after.json --slurpfile o $SP/f-order.json \
  'def w(x): x.result + {ucp: x.ucp}; {search:w($s[0]), cart:w($c[0]), checkout_update:w($u[0]), checkout_create:w($d[0]), checkout_complete:w($a[0]), order:w($o[0])}' > $SP/cli-0825.json
curl -s "$UCP_BUSINESS/.well-known/ucp" | jq --slurpfile x $SP/cli-0825.json '$x[0] + {profile: .}' > $SP/all-0825.json
uv run --quiet --with ucp-sdk==0.5.0 python "$ROOT/scripts/validate-0825.py" $SP/all-0825.json
