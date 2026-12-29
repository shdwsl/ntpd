"""Block-level normal mode (vim keys), selection, collapsing and zoom in the real app.

    npx tauri build --debug --no-bundle && python3 e2e/normal.py
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session, outline

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir()
day = G / f"journals/{datetime.date.today()}.md"
day.write_text("- a\n  - a1\n  - a2\n- b\n- c\n")
ESC, SHIFT, CTRL = "", "", ""
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

def saved(expected, wait=1.6):
    time.sleep(wait)
    return outline(day) == expected

s = Session(str(G))
sel = lambda: s.js("return [...document.querySelectorAll('.row.selected .rendered')].map(e => e.innerText)")
visible = lambda: s.js("return [...document.querySelectorAll('[data-block] .rendered')].map(e => e.innerText)")
try:
    s.wait("[data-block]")
    s.js("document.activeElement.blur()")
    s.keys("j"); time.sleep(0.1)
    check("j selects the first block", sel() == ["a"], sel())
    s.keys("jjk"); time.sleep(0.1)
    check("j/k move", sel() == ["a1"], sel())
    s.keys("h"); time.sleep(0.1)
    check("h goes to the parent", sel() == ["a"], sel())
    s.keys("h"); time.sleep(0.2)
    check("h on an open parent collapses it", visible() == ["a", "b", "c"], visible())
    s.keys("l"); time.sleep(0.2)
    check("l expands", visible() == ["a", "a1", "a2", "b", "c"], visible())
    s.keys("l"); time.sleep(0.1)
    check("l goes to the first child", sel() == ["a1"], sel())
    s.keys("G"); time.sleep(0.1)
    check("G goes to the last block", sel() == ["c"], sel())
    s.keys("gg"); time.sleep(0.1)
    check("gg goes to the first block", sel() == ["a"], sel())

    # Visual selection + indent as one undo step.
    s.keys("jjjvj"); time.sleep(0.1)
    check("v extends the selection", sel() == ["b", "c"], sel())
    s.chord(SHIFT, ">")  # keys go by position (shift+.), and a bare ">" comes without Shift
    check("> indents the selection", saved("- a\n  - a1\n  - a2\n  - b\n  - c\n"), day.read_text())
    s.keys("u")
    check("u undoes it in one step", saved("- a\n  - a1\n  - a2\n- b\n- c\n"), day.read_text())
    s.keys(ESC); s.keys(ESC); time.sleep(0.1)

    # dd deletes; the cursor moves to a neighbour.
    s.keys("Gdd"); time.sleep(0.3)
    check("dd deletes the block", saved("- a\n  - a1\n  - a2\n- b\n"), day.read_text())
    check("cursor moves to the previous block", sel() == ["b"], sel())

    # o opens a block below in edit mode; Esc selects it.
    s.keys("o"); s.wait("textarea"); s.keys("new"); s.keys(ESC); time.sleep(0.2)
    check("o + typing + Esc", sel() == ["new"], sel())
    check("o saved", saved("- a\n  - a1\n  - a2\n- b\n- new\n"), day.read_text())

    # J/K move blocks; Ctrl+Enter cycles the task marker (as in Logseq).
    s.keys("K"); time.sleep(0.1)
    check("K moves the block up", saved("- a\n  - a1\n  - a2\n- new\n- b\n"), day.read_text())
    s.chord(CTRL, "\ue007")
    check("Ctrl+Enter adds TODO", saved("- a\n  - a1\n  - a2\n- TODO new\n- b\n"), day.read_text())
    check("status shown as an icon", s.js("return !!document.querySelector('.task.status-todo svg')"))

    # t l / t r toggle the sidebars (their state is remembered between runs, so compare).
    left = lambda: not s.js("return document.querySelector('.app').classList.contains('sidebar-closed')")
    right = lambda: bool(s.find(".right-sidebar"))
    was = left(); s.keys("tl"); time.sleep(0.2)
    check("t l toggles the left sidebar", left() != was)
    s.keys("tl"); time.sleep(0.2)
    was = right(); s.keys("tr"); time.sleep(0.2)
    check("t r toggles the right sidebar", right() != was)
    if not right(): s.keys("tr"); time.sleep(0.2)
    s.js("document.querySelectorAll('main [data-block] .bullet')[0].dispatchEvent(new MouseEvent('click', {bubbles: true, shiftKey: true}))")
    time.sleep(0.6)
    side = s.js("return [...document.querySelectorAll('.right-sidebar [data-block] .rendered')].map(e => e.innerText)")
    check("Shift+click on a bullet opens the block on the right", side[:1] == ["a"], side)
    s.click(s.find(".right-sidebar [data-block] .rendered")[1]); s.wait(".right-sidebar textarea"); time.sleep(0.2)
    check("block on the right edits only there", len(s.find("textarea")) == 1, len(s.find("textarea")))
    s.keys(ESC); s.keys("tr"); time.sleep(0.2)
    check("t r closes it", not s.find(".right-sidebar"))
    s.keys("ggjjj"); time.sleep(0.1)

    # i edits at the start.
    s.keys("i"); s.wait("textarea"); time.sleep(0.1)
    check("i edits with the caret at the start", s.js("return document.activeElement.selectionStart") == 0)
    s.keys(ESC)

    # Collapse, then reopen the app: the block stays collapsed.
    s.keys("gg"); s.keys("zc"); time.sleep(0.3)
    check("zc collapses", "a1" not in visible(), visible())
finally:
    s.close()

s = Session(str(G))
try:
    s.wait("[data-block]"); time.sleep(0.5)
    check("collapsed state survives a restart", "a1" not in visible(), visible())
    # Zoom into a block through its bullet.
    s.js("document.querySelector('[data-block] .bullet').click()")
    s.wait(".crumbs"); time.sleep(0.4)
    check("bullet zooms into the block", s.js("return document.querySelector('.zoomed .rendered').innerText") == "a")
    check("zoom shows breadcrumbs", s.js("return document.querySelector('.crumbs a').innerText") == str(datetime.date.today()))
finally:
    s.close()

# In the journals gg/G stay within the selected day.
(G / f"journals/{datetime.date.today() - datetime.timedelta(days=1)}.md").write_text("- y1\n- y2\n- y3\n")
s = Session(str(G))
try:
    s.wait("[data-block]"); time.sleep(0.5)
    s.js("document.activeElement.blur()")
    s.keys("G"); time.sleep(0.1)
    today_last = s.js("return [...document.querySelector('article.journal').querySelectorAll('[data-block] .rendered')].at(-1).innerText")
    check("G with nothing selected goes to the end of today", sel() == [today_last] and today_last != "y3", sel())
    s.keys("j"); time.sleep(0.1)
    check("j goes on into the day before", sel() == ["y1"], sel())
    s.keys("G"); time.sleep(0.1)
    check("G goes to the end of the selected day", sel() == ["y3"], sel())
    s.keys("k"); s.keys("gg"); time.sleep(0.1)
    check("gg goes to the start of the selected day", sel() == ["y1"], sel())
finally:
    s.close()
sys.exit(0 if ok else 1)
