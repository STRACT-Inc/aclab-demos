// ACLAB Store の 24 商品を、公式サンプルの商品 DB と在庫 DB に入れる。
// 行の ID は ACLAB の core/cart.ts の lineId() と同じ形(バリアントは「商品ID__バリアントID」)。
// 在庫は ACLAB のデータが「在庫あり/なし」しか持たないので、ありは 1000、なしは 0 にする。
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { products } from "../aclab/core/data.ts";
import { lineId } from "../aclab/core/cart.ts";
import { initDbs, getProductsDb, getTransactionsDb } from "../src/data/db";

const productsPath = process.env.PRODUCTS_DB ?? "databases/aclab/products.db";
const transactionsPath = process.env.TRANSACTIONS_DB ?? "databases/aclab/transactions.db";
for (const p of [productsPath, transactionsPath]) {
  mkdirSync(dirname(p), { recursive: true });
  rmSync(p, { force: true });
}
initDbs(productsPath, transactionsPath);

const insertProduct = getProductsDb().prepare(
  "INSERT INTO products (id, title, price, image_url) VALUES (?, ?, ?, ?)"
);
const insertStock = getTransactionsDb().prepare(
  "INSERT INTO inventory (product_id, quantity) VALUES (?, ?)"
);

let rows = 0;
for (const product of products) {
  const entries =
    product.variants.length === 0
      ? [{ id: product.id, title: product.name, inStock: product.in_stock }]
      : product.variants.map((v) => ({
          id: lineId(product.id, v.id),
          title: `${product.name}(${v.label})`,
          inStock: product.in_stock && v.in_stock,
        }));
  for (const e of entries) {
    insertProduct.run(e.id, e.title, product.price_jpy, null);
    insertStock.run(e.id, e.inStock ? 1000 : 0);
    rows++;
  }
}
console.log(`seeded ${rows} rows from ${products.length} products -> ${productsPath}, ${transactionsPath}`);
