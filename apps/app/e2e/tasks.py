"""The Task page and pages only referred to, in the real app: `Task` lists every task (a status
page — those with it), and a page with no file yet but a reference is found by search.

    npx tauri build --debug --no-bundle && python3 e2e/tasks.py
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
TODAY = datetime.date.today()
(G / f"journals/{TODAY}.md").write_text("- TODO купить молоко\n- DOING поставить [[Arch Linux]]\n")
(G / "pages/Dune.md").write_text("- DONE прочитать\n- см. [[TODO]]\n")
ENTER, CTRL, ESC = "\ue007", "\ue009", "\ue00c"
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

def search(s, q):
    s.chord(CTRL, "k"); s.wait(".search input"); s.keys(q); time.sleep(0.6)
    return s.js("return [...document.querySelectorAll('.result-page')].map(e => e.innerText)")

def listed(s):
    time.sleep(0.8)
    return s.js("return document.querySelector('.type-schema')?.innerText || ''")

s = Session(str(G))
try:
    s.wait("[data-block]")
    s.js("document.activeElement.blur()")
    found = search(s, "arch")
    check("a page only referred to is found", "Arch Linux" in found, found)
    s.keys(ESC); time.sleep(0.2)

    found = search(s, "task")
    check("Task is found though it has no file", found[:1] == ["Task"], found)
    s.keys(ENTER); s.wait("h1.title")
    text = listed(s)
    check("Task lists every task", all(w in text for w in ["молоко", "Arch Linux", "прочитать"]), text)
    check("…and writes no file", not (G / "pages/Task.md").exists())

    found = search(s, "TODO")
    check("a status referred to is a page too", found[:1] == ["TODO"], found)
    s.keys(ENTER); s.wait("h1.title"); time.sleep(0.3)
    text = listed(s)
    check("TODO lists only TODO tasks", "молоко" in text and "прочитать" not in text and "Arch" not in text, text)
finally:
    s.close()
sys.exit(0 if ok else 1)
