"""Dragging blocks by their bullets in the real app.

    npx tauri build --debug --no-bundle && python3 e2e/dnd.py
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir()
day = G / f"journals/{datetime.date.today()}.md"
day.write_text("- a\n  - a1\n- b\n- c\n- d\n")
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

def saved(expected, wait=1.6, timeout=5):
    """Waits for autosave; gives up after `timeout` (checks that must *not* change use `wait`)."""
    time.sleep(wait)
    end = time.time() + timeout
    while day.read_text() != expected and time.time() < end:
        time.sleep(0.2)
    return day.read_text() == expected

s = Session(str(G))
def bullet(text):
    for el in s.find("[data-block]"):
        if s.js("return arguments[0].querySelector('.rendered').innerText", {"element-6066-11e4-a52e-4f735466cecf": el}) == text:
            return s.js("return arguments[0].querySelector('.bullet')", {"element-6066-11e4-a52e-4f735466cecf": el})
    raise KeyError(text)
el = lambda b: list(b.values())[0]
try:
    s.wait("[data-block]"); time.sleep(1.5)  # the window settles (first drag is flaky otherwise)
    s.js("document.activeElement.blur()")

    s.drag(el(bullet("d")), el(bullet("a")), 0, -8)
    check("drop on the top half puts it before", saved("- d\n- a\n  - a1\n- b\n- c\n"), day.read_text())
    check("no zoom after a drag", s.js("return !!document.querySelector('.crumbs')") is False)

    s.drag(el(bullet("d")), el(bullet("c")), 0, 8)
    check("drop on the bottom half puts it after", saved("- a\n  - a1\n- b\n- c\n- d\n"), day.read_text())

    s.drag(el(bullet("d")), el(bullet("b")), 120, 8)
    check("pointer to the right drops inside", saved("- a\n  - a1\n- b\n  - d\n- c\n"), day.read_text())

    s.drag(el(bullet("a")), el(bullet("a1")), 0, 8)
    check("can't drop into its own child", saved("- a\n  - a1\n- b\n  - d\n- c\n"), day.read_text())

    # Selected blocks move together, as one undo step.
    s.keys("ggvjjj"); time.sleep(0.1)  # a, a1, b, d → roots a and b
    s.drag(el(bullet("b")), el(bullet("c")), 0, 8)
    check("dragging the selection moves all of it", saved("- c\n- a\n  - a1\n- b\n  - d\n"), day.read_text())
    s.keys(""); s.keys(""); s.keys("u")
    check("one undo step", saved("- a\n  - a1\n- b\n  - d\n- c\n"), day.read_text())

    s.click(el(bullet("c"))); time.sleep(0.3)
    check("a plain click still zooms", s.js("return !!document.querySelector('.crumbs')") is True)
finally:
    s.close()
print("OK" if ok else "FAILED")
sys.exit(0 if ok else 1)
