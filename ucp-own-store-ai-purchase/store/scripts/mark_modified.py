import sys
# Apache-2.0 4(b): 改変したファイルの先頭(ライセンス表記の直後)に改変の旨を書く
NOTE = "// Modified by Agentic Commerce Lab (STRACT, Inc.), 2026-10: {}\n"
for arg in sys.argv[1:]:
    path, summary = arg.split("=", 1)
    lines = open(path).read().splitlines(keepends=True)
    if any("Modified by Agentic Commerce Lab" in l for l in lines[:20]):
        continue
    i = 0
    while i < len(lines) and lines[i].startswith("//"):
        i += 1
    lines.insert(i, "//\n" + NOTE.format(summary))
    open(path, "w").write("".join(lines))
