"""Types: typed property renderers and editors, unset schema properties, type pages.

    npx tauri build --debug --no-bundle && python3 e2e/typed.py
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
day = G / f"journals/{datetime.date.today()}.md"
day.write_text("- Solaris #Book\n  rating:: 4\n")
(G / "pages/Media.md").write_text("---\nkind: type\nproperties:\n  rating: { type: number, max: 5, display: stars }\n---\n")
(G / "pages/Book.md").write_text("---\nkind: type\nextends: Media\nproperties:\n  status:\n    values:\n      want: { color: gray }\n      reading: { color: blue }\n      read: { color: green }\n  read-it: bool\n---\n")
dune = G / "pages/Dune.md"
dune.write_text("---\ntags: [Book]\nyear: 1965\n---\n- notes\n")
ENTER, ESC = "", ""
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

def saved(path, needle, timeout=5):
    end = time.time() + timeout
    while needle not in path.read_text() and time.time() < end:
        time.sleep(0.2)
    return needle in path.read_text()

s = Session(str(G))
E = lambda el: {"element-6066-11e4-a52e-4f735466cecf": el}
try:
    s.wait(".prop-stars"); time.sleep(1.0)
    # The type tag goes to the right of the block, out of its text.
    text = s.js("return document.querySelector('.journal .rendered .md').innerText.trim()")
    check("type tag is left out of the text", text == "Solaris", text)
    chips = s.js("return [...document.querySelectorAll('.journal .rendered .type-chip')].map(e => e.innerText)")
    check("type shown on the right", chips == ["#Book"], chips)
    on = s.js("return document.querySelectorAll('.prop-stars .star.on').length")
    check("number with display: stars shows stars", on == 4, on)
    s.click(s.find(".prop-stars .star")[4])
    check("clicking a star sets the rating", saved(day, "rating:: 5"), day.read_text())

    unset = s.js("return [...document.querySelectorAll('.prop.unset .prop-name')].map(e => e.innerText)")
    check("unset schema properties are offered", unset == ["status", "read-it"], unset)
    # The app's own menu, not a native <select> (Picker in Menu.tsx).
    s.click(s.find(".prop.unset .prop-enum")[0]); s.wait(".context-menu .item")
    s.click(list(s.js("return [...document.querySelectorAll('.context-menu .item')].find(e => e.innerText.startsWith('reading'))").values())[0])
    check("enum picker sets the value", saved(day, "status:: reading"), day.read_text())
    time.sleep(0.5)
    badge = s.js("return document.querySelector('.prop-enum .badge')?.innerText")
    check("enum shows a badge", badge == "reading", badge)
    s.click(s.find(".prop.unset .prop-check")[0])
    check("bool is a checkbox", saved(day, "read-it:: true"), day.read_text())

    # The type page shows its schema with inherited properties.
    s.click(s.find(".rendered .type-chip")[0]); s.wait("table.schema"); time.sleep(0.3)
    rows = s.js("return [...document.querySelectorAll('table.schema tbody tr')].map(r => r.cells[0].innerText.trim())")
    check("type page lists its properties", rows == ["status", "read-it", "rating ← Media"], rows)

    # A page tagged with a type: page properties, editable.
    s.js("document.querySelectorAll('.nav-item')[1].click()"); s.wait(".page-list a")
    s.click([a for a in s.find(".page-list a") if s.js("return arguments[0].innerText", E(a)) == "Dune"][0])
    s.wait(".page-props .prop"); time.sleep(0.3)
    names = s.js("return [...document.querySelectorAll('.page-props .prop-name')].map(e => e.innerText)")
    check("page properties come from frontmatter, plus the type's", names == ["tags", "year", "status", "read-it", "rating"], names)
    year = [e for e in s.find(".page-props .prop-text") if s.js("return arguments[0].innerText", E(e)) == "1965"][0]
    s.click(year); s.wait("input.prop-value")
    s.js("arguments[0].select()", E(s.find("input.prop-value")[0])); s.keys("1966" + ENTER)
    check("page property edited into frontmatter", saved(dune, "year: 1966"), dune.read_text())
    check("no error toast", not s.find(".toast"), s.js("return document.querySelector('.toast')?.innerText"))
finally:
    s.close()
print("OK" if ok else "FAILED")
sys.exit(0 if ok else 1)
