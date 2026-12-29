"""Pages in the real app: an empty day's row taken from the keyboard, and deleting a page from
search, the command palette and the title's menu (each undone with Ctrl+Z).

    npx tauri build --debug --no-bundle && python3 e2e/pages.py
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session, outline

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
TODAY = datetime.date.today()
today = G / f"journals/{TODAY}.md"
(G / f"journals/{TODAY - datetime.timedelta(days=1)}.md").write_text("- yesterday\n")
dune = G / "pages/Dune.md"
dune.write_text("- Herbert\n")
ENTER, BS, CTRL, SHIFT, ESC = "", "", "", "", ""
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

def search_open(s, q):
    s.chord(CTRL, "k"); s.wait(".search input"); s.keys(q); time.sleep(0.5)

s = Session(str(G))
first_day_sel = lambda: s.js("return document.querySelectorAll('.journal:first-child .row.selected').length")
sel = lambda: s.js("return [...document.querySelectorAll('.row.selected .rendered')].map(e => e.innerText)")
try:
    s.wait("[data-block]")
    s.js("document.activeElement.blur()")
    check("an empty day has one row", s.js("return document.querySelectorAll('.journal:first-child [data-block]').length") == 1)
    s.keys("j"); time.sleep(0.1)
    check("j selects the empty day's row", first_day_sel() == 1)
    s.keys("j"); time.sleep(0.1)
    check("j goes on to the next day", sel() == ["yesterday"], sel())
    s.keys("k"); s.keys("dd"); time.sleep(1.6)
    check("dd on the empty row writes nothing", not today.exists() and first_day_sel() == 1)
    s.keys("i"); s.wait(".journal:first-child textarea")
    s.keys("hello"); s.keys(ESC); time.sleep(1.6)
    check("i on the empty row starts the day", today.exists() and outline(today) == "- hello\n", today.exists() and today.read_text())

    # Back and forward: the mouse's side buttons (DOM 3 and 4) and Alt+← / Alt+→.
    ALT, LEFT, RIGHT = "", "", ""
    where = lambda: "journals" if s.js("return !!document.querySelector('.journals')") else s.js("return document.querySelector('h1.title')?.innerText")
    side = lambda b: s.js("for (const t of ['mousedown', 'mouseup']) document.body.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, button: arguments[0] }))", b)
    search_open(s, "Dune"); s.keys(ENTER); s.wait("h1.title"); time.sleep(0.3)
    side(3); time.sleep(0.3)
    check("the mouse's back button goes back", where() == "journals", where())
    side(4); time.sleep(0.3)
    check("…its forward button goes forward again", where() == "Dune", where())
    s.js("document.activeElement.blur()")
    s.chord(ALT, LEFT); time.sleep(0.3)
    check("Alt+← goes back", where() == "journals", where())
    s.chord(ALT, RIGHT); time.sleep(0.3)
    check("Alt+→ goes forward", where() == "Dune", where())
    side(3); time.sleep(0.3)
    s.js("document.querySelector('.nav-item').click()"); time.sleep(0.3)
    side(4); time.sleep(0.3)
    check("going somewhere new forgets forward", where() == "journals", where())

    # Search: Ctrl+Backspace on a page found, twice.
    search_open(s, "Dune")
    s.chord(CTRL, BS); time.sleep(0.2)
    check("in search, Ctrl+Backspace asks first", dune.exists() and s.js("return document.querySelector('.result-delete').innerText") == "Удалить?")
    s.chord(CTRL, BS); time.sleep(1.8)
    check("…and deletes on the second", not dune.exists())
    check("…search stays open", bool(s.find(".search input")))
    s.keys(ESC); time.sleep(0.2)
    s.js("document.activeElement.blur()")
    s.chord(CTRL, "z"); time.sleep(1.8)
    check("Ctrl+Z brings the page back", dune.exists() and dune.read_text() == "- Herbert\n", dune.exists() and dune.read_text())

    # The palette, on the page.
    search_open(s, "Dune"); s.keys(ENTER); s.wait("h1.title")
    s.js("document.activeElement.blur()")
    s.chord(CTRL, SHIFT, "p"); s.wait(".palette input"); s.keys("удалить эту"); time.sleep(0.2); s.keys(ENTER); time.sleep(1.8)
    check("the palette deletes the page on screen", not dune.exists())
    check("…the journals come instead", bool(s.find(".journals")))
    check("…with a note on undoing it", "удалена" in (s.js("return document.querySelector('.toast.notice')?.innerText") or ""))
    check("…and it leaves the recent pages", "Dune" not in s.js("return [...document.querySelectorAll('.nav-item.recent')].map(e => e.innerText)"))
    s.chord(CTRL, "z"); time.sleep(1.8)

    # The title's menu.
    search_open(s, "Dune"); s.keys(ENTER); s.wait("h1.title")
    s.js("const h = document.querySelector('h1.title'), r = h.getBoundingClientRect();"
         "h.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 5, clientY: r.top + 5 }))")
    item = s.wait(".context-menu .item.danger")[0]
    s.click(item); time.sleep(1.8)
    check("the title's menu deletes the page", not dune.exists())
finally:
    s.close()
sys.exit(0 if ok else 1)
