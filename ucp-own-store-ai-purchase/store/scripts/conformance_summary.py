"""公式適合テストのファイル別の結果(absltest の --xml_output_file)を集計する。"""
import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

out = Path(sys.argv[1])
rows = []
for log in sorted(out.glob("*_test.log")):
    xml = log.with_suffix(".xml")
    if not xml.exists():
        tail = log.read_text(errors="replace").strip().splitlines()[-3:]
        rows.append({"file": log.stem, "test": "(file)", "status": "ERROR", "reason": " / ".join(tail)[:300]})
        continue
    for tc in ET.parse(xml).getroot().iter("testcase"):
        name = tc.get("name")
        failure = tc.find("failure")
        error = tc.find("error")
        skipped = tc.find("skipped")
        if failure is not None:
            status, reason = "FAIL", (failure.get("message") or "")
        elif error is not None:
            status, reason = "ERROR", (error.get("message") or "")
        elif skipped is not None or tc.get("result") == "skipped" or tc.get("status") == "notrun":
            status, reason = "skipped", (skipped.get("message") if skipped is not None else "") or ""
        else:
            status, reason = "ok", ""
        rows.append({"file": log.stem, "test": name, "status": status, "reason": reason.strip()})

counts = {k: sum(1 for r in rows if r["status"] == k) for k in ["ok", "FAIL", "ERROR", "skipped"]}
print(f"passed {counts['ok']} / failed {counts['FAIL'] + counts['ERROR']} / skipped {counts['skipped']}  (total {len(rows)})")
for r in rows:
    if r["status"] in ("FAIL", "ERROR"):
        print(f"  {r['status']:7} {r['file']}::{r['test']}  {r['reason'][:160]}")
for r in rows:
    if r["status"] == "skipped":
        print(f"  SKIP    {r['file']}::{r['test']}  {r['reason'][:120]}")
(out / "results.json").write_text(json.dumps({"counts": counts, "rows": rows}, ensure_ascii=False, indent=1))
