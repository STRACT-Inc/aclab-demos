// Claude Code を買い手として動かす準備をする。
// 1. claude-settings.json の {{...}} をこのフォルダの絶対パスに置き換えて .claude/settings.json に書く
// 2. ucp-cli に同梱の手順書(skills/ucp)を .claude/skills/ucp にコピーする
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const buyerDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const demoDir = resolve(buyerDir, "..");
const skillSrc = join(buyerDir, "node_modules/@shopify/ucp-cli/skills/ucp");
if (!existsSync(skillSrc)) {
  console.error("ucp-cli が見つかりません。先に pnpm install を実行してください");
  process.exit(1);
}

// Claude Code の権限ルールでは、ファイルシステムの根からの絶対パスを // で書く
const settings = readFileSync(join(buyerDir, "claude-settings.json"), "utf8")
  .replaceAll("{{DEMO_DIR}}", `/${demoDir}`)
  .replaceAll("{{BUYER_DIR}}", buyerDir)
  .replaceAll("{{PATH}}", process.env.PATH ?? "/usr/bin:/bin");
mkdirSync(join(buyerDir, ".claude/skills"), { recursive: true });
writeFileSync(join(buyerDir, ".claude/settings.json"), settings);
cpSync(skillSrc, join(buyerDir, ".claude/skills/ucp"), { recursive: true });

console.log("準備ができました。店を起動してから、このフォルダで claude を起動してください");
