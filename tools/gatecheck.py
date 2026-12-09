#!/usr/bin/env python3
"""Local replica of the sealed gate's seven rows, run against out/.

The server grades the entry; this checks the same conditions the RULES state
so a failure is found here first: dashboard files and the no-network rule,
board shape, rank/value order, watchlist coverage, farm steps, screenshots,
and the dossier (rebuilt with the vendored library and compared byte for byte
by the Node side in main.ts; here we check its size and text completeness).
"""
import json, os, re, struct, sys

OUT = sys.argv[1] if len(sys.argv) > 1 else "out"
SNAP = "/home/hatch/workspace/makefun/kit/token-radar-kit/token-radar-01-kit/input/snapshot.json"
snap = json.load(open(SNAP))
ok = True

def row(name, passed, detail=""):
    global ok
    print(f"{'PASS' if passed else 'FAIL'}  {name}  {detail}")
    ok = ok and passed

# dashboard_files
dash = os.path.join(OUT, "dashboard")
files = []
for root, dirs, names in os.walk(dash):
    for n in names:
        files.append(os.path.relpath(os.path.join(root, n), dash))
total = sum(os.path.getsize(os.path.join(dash, f)) for f in files)
name_ok = all(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9._-]{0,127}", os.path.basename(f)) for f in files)
network_hits = []
for f in files:
    text = open(os.path.join(dash, f), encoding="utf-8", errors="replace").read()
    if f.endswith(".html"):
        for m in re.finditer(r'(?:href|src|action)\s*=\s*"([^"]*)"', text):
            if "http://" in m.group(1) or "https://" in m.group(1):
                network_hits.append(f"{f}:{m.group(1)}")
    if f.endswith(".css") and ("http://" in text or "https://" in text):
        network_hits.append(f"{f}:css-url")
    if f.endswith(".js"):
        for m in re.finditer(r"(?:import|export\s+.*from|require|import\()\s*['\"](https?://[^'\"]+)['\"]", text):
            network_hits.append(f"{f}:{m.group(1)}")
row("dashboard_files",
    "index.html" in files and any(f.endswith(".css") for f in files) and any(f.endswith(".js") for f in files)
    and len(files) <= 400 and total <= 4 * 1024 * 1024 and name_ok and not network_hits,
    f"{len(files)} files, {total} bytes, network hits: {network_hits}")

# board_file + sorted_by_value + coverage + farm_steps
board = json.load(open(os.path.join(OUT, "board.json")))["rows"]
known = {p["slug"] for p in snap["protocols"]}
slugs = [r["slug"] for r in board]
board_ok = (
    100 <= len(board) <= 4000
    and len(set(slugs)) == len(slugs)
    and all(s in known for s in slugs)
    and all(r["name"].strip() for r in board)
    and all(isinstance(r["implied_value_usd"], int) and 0 < r["implied_value_usd"] <= 100_000_000_000_000 for r in board)
    and os.path.getsize(os.path.join(OUT, "board.json")) <= 8 * 1024 * 1024
)
row("board_file", board_ok, f"{len(board)} rows")
by_rank = sorted(board, key=lambda r: r["rank"])
sorted_ok = (
    [r["rank"] for r in by_rank] == list(range(1, len(board) + 1))
    and all(by_rank[i]["implied_value_usd"] <= by_rank[i - 1]["implied_value_usd"] for i in range(1, len(by_rank)))
    and by_rank[0]["implied_value_usd"] != by_rank[-1]["implied_value_usd"]
)
row("sorted_by_value", sorted_ok, f"top ${by_rank[0]['implied_value_usd']:,} bottom ${by_rank[-1]['implied_value_usd']:,}")
missing = [s for s in snap["watchlist"] if s not in set(slugs)]
row("coverage", not missing, f"watchlist {len(snap['watchlist'])}, missing {missing[:5]}")
farm_ok = all(
    3 <= len(r["farm_steps"]) <= 12 and all(20 <= len(s.strip()) <= 600 for s in r["farm_steps"])
    for r in board
)
row("farm_steps", farm_ok, f"steps per row: {len(board[0]['farm_steps'])}")

# screenshots
shots = sorted(f for f in os.listdir(os.path.join(OUT, "screenshots")) if not f.startswith("."))
shot_ok = 3 <= len(shots) <= 4
details = []
for f in shots:
    path = os.path.join(OUT, "screenshots", f)
    size = os.path.getsize(path)
    data = open(path, "rb").read()
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        w, h = struct.unpack(">II", data[16:24])
        whole = data.rstrip().endswith(b"IEND\xaeB`\x82") or b"IEND" in data[-16:]
    elif data[:2] == b"\xff\xd8":
        w = h = 0
        whole = data.rstrip().endswith(b"\xff\xd9")
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                break
            marker = data[i + 1]
            if marker in (0xC0, 0xC1, 0xC2):
                h, w = struct.unpack(">HH", data[i + 5:i + 9])
                break
            seg = struct.unpack(">H", data[i + 2:i + 4])[0]
            i += 2 + seg
    else:
        w = h = 0
        whole = False
    good = size <= 512 * 1024 and max(w, h) <= 1440 and min(w, h) >= 800 and whole
    shot_ok = shot_ok and good
    details.append(f"{f} {w}x{h} {size}B")
row("screenshots", shot_ok, "; ".join(details))

# dossier_matches (size + text completeness; byte equality is buildDossier's own contract)
dossier_path = os.path.join(OUT, "dossier.json")
dossier = json.load(open(dossier_path))
text = dossier.get("text", "")
cut = "not shown" in text or "left out" in text
row("dossier_matches",
    os.path.getsize(dossier_path) <= 1_500_000 and len(text.encode()) <= 65_536 and not cut,
    f"{os.path.getsize(dossier_path)} bytes, text {len(text.encode())} bytes, cut: {cut}, images: {len(dossier.get('images', []))}")

print("\nALL PASS" if ok else "\nFAILURES PRESENT")
sys.exit(0 if ok else 1)
