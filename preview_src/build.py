# 把真实页面复制成预览：改成相对路径，并在 common.js 前面插入 mock.js
import pathlib, shutil, sys
src = pathlib.Path(__file__).parent
static = src.parent / "app" / "static"
out = pathlib.Path(sys.argv[1])
if out.exists():
    shutil.rmtree(out)
out.mkdir(parents=True)
for f in ["style.css", "common.js", "index.js", "admin.js", "wall.js", "changelog.js"]:
    shutil.copy(static / f, out / f)
# 更新日志：和服务器一样解析 CHANGELOG.md，塞进 mock.js
import json
entries = []
for raw in (src.parent / "CHANGELOG.md").read_text(encoding="utf-8").splitlines():
    line = raw.strip()
    if line.startswith("## "):
        head = line[3:].replace("·", " ").split()
        entries.append({"version": head[0], "date": head[1] if len(head) > 1 else "", "items": []})
    elif line.startswith("- ") and entries:
        entries[-1]["items"].append(line[2:].strip())
log = {"version": entries[0]["version"] if entries else "0.0.0", "entries": entries[:30]}
mock = (src / "mock.js").read_text(encoding="utf-8")
assert "/*CHANGELOG*/null" in mock
mock = mock.replace("/*CHANGELOG*/null", json.dumps(log, ensure_ascii=False))
(out / "mock.js").write_text(mock, encoding="utf-8")
shutil.copy(src / "shell.html", out / "index.html")
for name, dest in [("index.html", "member.html"), ("admin.html", "admin.html"), ("wall.html", "wall.html"), ("changelog.html", "changelog.html")]:
    html = (static / name).read_text(encoding="utf-8")
    html = html.replace('href="/static/', 'href="').replace('src="/static/', 'src="')
    html = html.replace('<script src="common.js"></script>', '<script src="mock.js"></script>\n<script src="common.js"></script>')
    assert "mock.js" in html, name
    (out / dest).write_text(html, encoding="utf-8")
print("built", sorted(p.name for p in out.iterdir()))
