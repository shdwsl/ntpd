"""Lua views: a type's card view and a query's collection view, drawn in shadow roots, with
handlers (button), bound checkboxes and editable properties.

    npx tauri build --debug --no-bundle && python3 e2e/luaviews.py
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
day = G / f"journals/{datetime.date.today()}.md"
day.write_text(
    "-\n  ```query view=gallery\n  return objects(\"Book\")\n  ```\n"
    "-\n  ```query view=Shelf\n  return objects(\"Book\"):sort(\"name\")\n  ```\n"
)
(G / "pages/Book.md").write_text("---\nkind: type\nviews:\n  card: BookCard\nproperties:\n  rating: { type: number, max: 5, display: stars }\n---\n")
(G / "pages/BookCard.md").write_text(
    "---\nkind: view\n---\n"
    "- ```lua\n  return function(b)\n    return ui.card{ class = \"book\",\n      ui.title(b.name),\n      ui.prop(b, \"rating\"),\n"
    "      ui.button{ label = \"+1\", on_click = function() set(b, \"rating\", (b.rating or 0) + 1) end },\n    }\n  end\n  ```\n"
    "- ```css\n  .book { border-color: rgb(255, 0, 0); background-image: url(https://example.com/x.png); }\n  ```\n"
)
(G / "pages/Shelf.md").write_text(
    "---\nkind: view\n---\n"
    "- ```lua\n  return function(q)\n    return ui.stack(q:map(function(b)\n      return ui.row{ ui.checkbox{ label = b.name, checked = b.read == \"true\", item = b, bind = \"read\" }, ui.badge(tostring(b.rating or 0)) }\n    end))\n  end\n  ```\n"
)
shelf = G / "pages/Books.md"
shelf.write_text("- Dune #Book\n  rating:: 2\n")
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

def until(script, want, timeout=6):
    end = time.time() + timeout
    got = s.js(script)
    while got != want and time.time() < end:
        time.sleep(0.2); got = s.js(script)
    return got

SR = "const roots = [...document.querySelectorAll('.ui-root')].map(h => h.shadowRoot);"
s = Session(str(G))
try:
    s.wait(".ui-root"); time.sleep(1.5)
    title = s.js(SR + "return roots[0]?.querySelector('.ui-title')?.innerText")
    check("card view draws the object", (title or "").startswith("Dune"), title)
    border = s.js(SR + "return getComputedStyle(roots[0].querySelector('.book')).borderTopColor")
    check("view CSS applies inside its shadow root", border == "rgb(255, 0, 0)", border)
    bg = s.js(SR + "return getComputedStyle(roots[0].querySelector('.book')).backgroundImage")
    check("url() is stripped from view CSS", bg == "none", bg)
    leak = s.js("return [...document.querySelectorAll('.book')].length")
    check("view CSS and markup stay out of the page", leak == 0, leak)
    stars = s.js(SR + "return roots[0].querySelectorAll('.prop-stars .star.on').length")
    check("ui.prop draws the schema renderer", stars == 2, stars)

    s.js(SR + "roots[0].querySelector('.ui-button').click()")
    check("button handler edits the object", saved(shelf, "rating:: 3"), shelf.read_text())
    got = until(SR + "return roots[0].querySelectorAll('.prop-stars .star.on').length", 3)
    check("card redraws after the edit", got == 3, got)

    s.js(SR + "roots[0].querySelectorAll('.prop-stars .star')[4].click()")
    check("property in a view is editable", saved(shelf, "rating:: 5"), shelf.read_text())

    label = s.js(SR + "return roots[1]?.querySelector('.ui-check')?.innerText.trim()")
    check("collection view draws the query", (label or "").startswith("Dune"), label)
    btn = s.js("return [...document.querySelectorAll('.view-button.active')].map(b => b.innerText)")
    check("custom view shows in the switcher", "Shelf" in btn, btn)
    s.js(SR + "roots[1].querySelector('.ui-check input').click()")
    time.sleep(0.8); s.screenshot("/tmp/claude-1000/-home-shdwsl-Projects-ntpd/e98a447c-794a-4b99-881d-f61a9dbf4c97/scratchpad/lua.png")
    check("bound checkbox sets the property", saved(shelf, "read:: true"), shelf.read_text())
    check("no error toast", not s.find(".toast"), s.js("return document.querySelector('.toast')?.innerText"))
finally:
    s.close()
print("OK" if ok else "FAILED")
sys.exit(0 if ok else 1)
