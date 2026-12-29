"""Transformations: preview as a diff, apply as one undo step, errors shown.

    npx tauri build --debug --no-bundle && python3 e2e/transform.py
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session, outline

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
day = G / f"journals/{datetime.date.today()}.md"
day.write_text(
    "-\n  ```transform\n  for b in objects(\"Book\") do\n    set(b, \"read\", true)\n    add_tag(b, \"done\")\n  end\n  return \"готово\"\n  ```\n"
    "- ```transform\n  set(1)\n  ```\n"
)
(G / "pages/Book.md").write_text("---\nkind: type\n---\n")
shelf = G / "pages/Shelf.md"
shelf.write_text("- Dune #Book\n- Solaris #Book\n  rating:: 4\n")
CTRL, ESC = "", ""
E = lambda el: {"element-6066-11e4-a52e-4f735466cecf": el}
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

def saved(path, needle, timeout=5, present=True):
    end = time.time() + timeout
    while (needle in outline(path)) != present and time.time() < end:
        time.sleep(0.2)
    return (needle in outline(path)) == present

def button(scope, label):
    return [b for b in s.find(f"{scope} .view-button") if s.js("return arguments[0].innerText", E(b)).startswith(label)][0]

s = Session(str(G))
try:
    s.wait(".transform"); time.sleep(1.0)
    src = s.js("return document.querySelector('.transform-source').innerText")
    check("script is shown", "set(b, \"read\", true)" in src, src)
    s.click(button(".transform", "Предпросмотр")); s.wait(".change")
    time.sleep(0.3)
    n = s.js("return document.querySelectorAll('.transform .change').length")
    check("preview lists the changes", n == 2, n)
    adds = s.js("return [...document.querySelectorAll('.transform .diff-add')].map(e => e.innerText)")
    check("diff shows added lines", "+ read:: true" in adds and "+ Dune #Book #done" in adds, adds)
    check("message is shown", s.js("return document.querySelector('.transform-message').innerText") == "готово")
    check("nothing changed before applying", "read::" not in shelf.read_text(), shelf.read_text())

    s.click(button(".transform", "Применить"))
    check("apply writes the changes", saved(shelf, "  read:: true\n- Solaris #Book #done"), shelf.read_text())
    s.wait(".transform-done")

    # One undo reverts it all (focus the page, not an editor).
    s.js("document.activeElement?.blur()"); s.keys(ESC); time.sleep(0.3)
    s.keys("u")
    check("one undo reverts everything", saved(shelf, "read::", present=False) and "#done" not in shelf.read_text(), shelf.read_text())

    # The second block's script is broken.
    s.click([b for b in s.find(".transform .view-button") if s.js("return arguments[0].innerText", E(b)) == "Предпросмотр"][-1])
    s.wait(".transform .query-error")
    err = s.js("return document.querySelector('.transform .query-error').innerText")
    check("script error is shown", "error" in err, err)
    check("no error toast", not s.find(".toast"), s.js("return document.querySelector('.toast')?.innerText"))
finally:
    s.close()
print("OK" if ok else "FAILED")
sys.exit(0 if ok else 1)
