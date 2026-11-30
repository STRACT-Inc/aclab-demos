// 店が確認画面に回したとき(requires_escalation)、ucp-cli がこのスクリプトに JSON を渡す。
// 中の url(店の確認画面)をブラウザで開く。macOS と Linux だけに対応する
// (Windows の cmd /c start は URL の & などを命令の区切りとして解釈するため使わない)
import { spawn } from "node:child_process";

let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  const { url } = JSON.parse(input);
  if (!/^https?:\/\//.test(url ?? "")) return;
  if (process.platform === "win32") {
    console.error(`確認画面を開いてください: ${url}`);
    return;
  }
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  spawn(cmd, [url], { stdio: "ignore", detached: true }).unref();
});
