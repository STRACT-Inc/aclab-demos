// ACLAB Store の価格・割引・送料の規則を UCP の Checkout に写す層。
// 計算は ACLAB の core(人の画面と WebMCP の窓口が使うのと同じ関数)に任せ、ここでは形を変えるだけにする。
import { totals, lineId, SHIPPING_FEE_JPY, FREE_SHIPPING_OVER_JPY } from "../../aclab/core/cart.ts";
import { findCoupon, findProduct, findVariant } from "../../aclab/core/data.ts";
import type { Cart } from "../../aclab/core/types.ts";

export const STORE_CURRENCY = "JPY";
/** ACLAB Store は国内配送のみ */
export const SHIPPABLE_COUNTRIES = new Set(["JP"]);
export const JP_SHIPPING_OPTION_ID = "jp-standard";

/** UCP の item.id(「商品ID」か「商品ID__バリアントID」)を ACLAB のカートの行に戻す */
export function toCartLine(itemId: string, quantity: number) {
  const [productId, variantId] = itemId.split("__");
  return {
    line_id: lineId(productId, variantId),
    product_id: productId,
    ...(variantId ? { variant_id: variantId } : {}),
    quantity,
  };
}

export type CodeResult =
  | { code: string; status: "applied"; kind: "percent_off" | "free_shipping"; label: string }
  | { code: string; status: "expired"; expired_at: string }
  | { code: string; status: "unknown" };

/** 送られてきた割引コードを ACLAB のクーポンに照らす。ACLAB は 1 注文 1 枚なので、使えるのは最初の 1 枚 */
export function resolveCodes(codes: string[]): { coupon?: string; results: CodeResult[] } {
  let coupon: string | undefined;
  const results: CodeResult[] = codes.map((raw) => {
    const found = findCoupon(raw);
    if (!found) return { code: raw, status: "unknown" };
    if (found.expired_at) return { code: raw, status: "expired", expired_at: found.expired_at };
    if (!coupon) coupon = found.code;
    return { code: raw, status: "applied", kind: found.kind, label: found.label };
  });
  return { coupon, results };
}

/** ACLAB の totals() をそのまま呼ぶ(subtotal・discount・shipping・total、すべて税込の円) */
export function priceAclab(lines: { itemId: string; quantity: number }[], coupon?: string) {
  const cart: Cart = {
    lines: lines.map((l) => toCartLine(l.itemId, l.quantity)),
    ...(coupon ? { coupon } : {}),
  } as Cart;
  return totals(cart);
}

export function shippingOptionTitle(shippingJpy: number) {
  return shippingJpy === 0 ? "通常配送(送料無料)" : `通常配送(全国一律 ${SHIPPING_FEE_JPY} 円)`;
}

export const SHIPPING_OPTION_DESCRIPTION = `割引後 ${FREE_SHIPPING_OVER_JPY.toLocaleString("ja-JP")} 円以上で送料無料。国内のみお届けします`;

/** 明細 1 行の単価と商品名。価格の出どころを ACLAB の core に一本化する(合計の計算と同じデータを使う) */
export function aclabItem(itemId: string): { title: string; price: number } | undefined {
  const [productId, variantId] = itemId.split("__");
  const product = findProduct(productId);
  if (!product) return undefined;
  if (product.variants.length > 0) {
    const variant = variantId ? findVariant(product, variantId) : undefined;
    if (!variant) return undefined;
    return { title: `${product.name}(${variant.label})`, price: product.price_jpy };
  }
  if (variantId) return undefined;
  return { title: product.name, price: product.price_jpy };
}
