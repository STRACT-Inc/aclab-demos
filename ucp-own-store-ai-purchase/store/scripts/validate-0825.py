# 8月版(2026-08-25)の応答を Python ucp-sdk 0.5.0 のモデルで検証する。
#   uv run --with ucp-sdk==0.5.0 python scripts/validate-0825.py <応答をまとめた JSON>
#   JSON のキー: profile / checkout_create / checkout_update / checkout_complete / order / cart / search
import json, sys
from pydantic import ValidationError
from ucp_sdk.models.schemas import profile
from ucp_sdk.models.schemas.shopping import fulfillment, discount, buyer_consent, order, cart, catalog_search, checkout
d = json.load(open(sys.argv[1]))
checks = {
  "profile": [profile.UcpProfileDocument],
  "checkout_create": [checkout.Checkout, fulfillment.Checkout, discount.Checkout, buyer_consent.Checkout],
  "checkout_update": [checkout.Checkout, fulfillment.Checkout, discount.Checkout, buyer_consent.Checkout],
  "checkout_complete": [checkout.Checkout, fulfillment.Checkout, discount.Checkout, buyer_consent.Checkout],
  "order": [order.Order],
  "cart": [cart.Cart, discount.Cart, buyer_consent.Cart],
  "search": [catalog_search.SearchResponse],
}
for k, models in checks.items():
  if k not in d: print(f"{k:18} (missing)"); continue
  for M in models:
    try:
      M.model_validate(d[k]); print(f"{k:18} {M.__module__.split('.')[-1]}.{M.__name__}: OK")
    except ValidationError as e:
      print(f"{k:18} {M.__module__.split('.')[-1]}.{M.__name__}: {e.error_count()} errors")
      for er in e.errors()[:5]: print("    ", ".".join(map(str, er['loc'])), er['type'], er['msg'][:90])
