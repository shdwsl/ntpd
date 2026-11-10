"""Editing a type's properties on its page, adding properties with suggestions, in the real app.

    npx tauri build --debug --no-bundle && python3 e2e/schema.py
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
TODAY = datetime.date.today()
day = G / f"journals/{TODAY}.md"
day.write_text("- Дюна #Book\n  genre:: Фантастика\n  author:: Херберт\n- Солярис #Book\n  genre:: Фантастика\n- TODO разобрать почту\n")
book = G / "pages/Book.md"
book.write_text("---\nkind: type\nproperties:\n  author: text\n---\n")
(G / "pages/Dune.md").write_text("- о книге\n")
(G / "pages/Jira Task.md").write_text("---\nkind: property\nkey: jira-task\ntype: url\n---\n")
(G / "pages/Saber.md").write_text("- TODO починить вход\n  jira-task:: https://jira.example/SB-1\n")
ENTER, CTRL, ESC, SHIFT, DOWN = "", "", "", "", ""
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

def saved(path, needle, timeout=5):
    end = time.time() + timeout
    while (not path.exists() or needle not in path.read_text()) and time.time() < end:
        time.sleep(0.2)
    return path.exists() and needle in path.read_text()

s = Session(str(G))
_click = s.click
s.click = lambda el: _click(list(el.values())[0] if isinstance(el, dict) else el)
find = lambda css, text: s.js("return [...document.querySelectorAll(arguments[0])].find(e => e.innerText.trim().startsWith(arguments[1]))", css, text)
suggestions = lambda: s.js("return [...document.querySelectorAll('.suggest-item')].map(e => e.innerText)")
menu = lambda label: s.click(find(".context-menu .item", label))

def go(name):
    s.chord(CTRL, "k"); s.wait(".search input"); s.keys(name); time.sleep(0.5)
    s.click(s.js("return [...document.querySelectorAll('.result-page')].find(e => e.innerText === arguments[0])", name))
    s.wait("h1.title"); time.sleep(0.5)

try:
    s.wait("[data-block]"); s.js("document.activeElement.blur()")
    go("Book")
    s.click(find(".type-props .view-button", "+ Добавить")); s.wait(".schema-add input")
    s.keys("gen"); time.sleep(0.5)
    check("adding: keys used in the graph are suggested", suggestions()[:1] == ["genre"], suggestions())
    s.click(find(".suggest-item", "genre"))
    check("…the property is added as text", saved(book, "  genre: text\n"), book.read_text())
    s.wait(".prop-editor"); time.sleep(0.3)
    s.click(s.js("return [...document.querySelectorAll('.prop-editor .picker')][0]")); time.sleep(0.2)
    menu("Выбор из списка"); time.sleep(0.8)
    s.click(find(".prop-editor .view-button", "+ значение")); time.sleep(0.5)
    check("values: the key's used ones are suggested", "Фантастика" in suggestions(), suggestions())
    s.click(find(".suggest-item", "Фантастика")); time.sleep(0.8)
    s.click(find(".prop-editor .view-button", "+ значение")); time.sleep(0.3)
    s.keys("Драма" + ENTER); time.sleep(0.8)
    check("enum values are written", saved(book, "  genre:\n    values:\n    - Фантастика\n    - Драма\n"), book.read_text())
    s.click(s.js("return [...document.querySelectorAll('.prop-values .picker')][0]")); time.sleep(0.2)
    menu("purple"); time.sleep(0.8)
    check("a value's colour", saved(book, "Фантастика:\n        color: purple"), book.read_text())

    # Rename and remove.
    s.js("const i = document.querySelector('.prop-editor input.prop-key'); i.focus(); i.select()")
    s.keys("жанр" + ENTER); time.sleep(0.8)
    check("renamed in place", saved(book, "properties:\n  author: text\n  жанр:"), book.read_text())
    s.click(find(".schema-row td:first-child", "author")); s.wait(".prop-editor"); time.sleep(0.3)
    s.click(find(".prop-editor .view-button", "Удалить")); time.sleep(0.8)
    check("removed", saved(book, "properties:\n  жанр:") and "author" not in book.read_text(), book.read_text())
    s.js("document.activeElement.blur()"); s.chord(CTRL, "z"); time.sleep(1.5)
    check("Ctrl+Z brings it back", saved(book, "author: text"), book.read_text())

    # Task has no page: editing a built-in makes one.
    go("Task")
    s.click(find(".schema-row td:first-child", "priority")); s.wait(".prop-editor"); time.sleep(0.3)
    check("a built-in can't be removed", not find(".prop-editor .view-button", "Удалить"))
    s.click(find(".prop-editor .view-button", "+ значение")); time.sleep(0.3)
    s.keys("someday" + ENTER); time.sleep(1)
    task = G / "pages/Task.md"
    check("…and is overridden on a new Task page", saved(task, "kind: type") and saved(task, "someday"), task.exists() and task.read_text())

    # A page's «+ свойство», with suggestions.
    go("Dune")
    # No properties yet: the title's menu adds one (nothing invisible over the blocks).
    check("an empty page has no «+ свойство» in its body", s.js("return document.querySelectorAll('.page-props .prop-add').length") == 0)
    s.js("const h = document.querySelector('h1.title'), r = h.getBoundingClientRect();"
         "h.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 5, clientY: r.top + 5 }))")
    menu("Добавить свойство"); time.sleep(0.4)
    s.keys("жа"); time.sleep(0.5)
    check("…keys of types are suggested too", suggestions()[:1] == ["жанр"], suggestions())
    s.keys(DOWN + ENTER); time.sleep(0.6)
    check("…then values: the enum's", suggestions()[:2] == ["Фантастика", "Драма"], suggestions())
    s.keys(DOWN + DOWN + ENTER); time.sleep(1.5)
    dune = G / "pages/Dune.md"
    check("a page property from the title's menu", saved(dune, "---\nжанр: Драма\n---\n"), dune.read_text())
    check("…then «+ свойство» is under its properties", s.js("return document.querySelectorAll('.page-props .prop-add').length") == 1)

    # In a block: `::` suggests keys, then values; a picked value makes it a property.
    s.js("document.activeElement.blur()")
    s.click(s.js("return [...document.querySelectorAll('.rendered')].find(e => e.innerText.includes('о книге'))")); s.wait("textarea")
    s.js("const t = document.querySelector('textarea'); t.setSelectionRange(t.value.length, t.value.length)")
    s.chord(SHIFT, ENTER); s.keys("::жа"); time.sleep(0.6)
    items = s.js("return [...document.querySelectorAll('.ac .item, .autocomplete .item, .popup .item')].map(e => e.innerText)")
    check(":: suggests property keys", any("жанр" in x for x in items), items)
    s.keys(ENTER); time.sleep(0.6)
    check("…a key makes `key:: `", s.js("return document.querySelector('textarea').value").endswith("\nжанр:: "), s.js("return document.querySelector('textarea').value"))
    items = s.js("return [...document.querySelectorAll('.popup .item')].map(e => e.innerText)")
    check("…then its values", items[:2] == ["Фантастика", "Драма"], items)
    s.keys(DOWN + ENTER); time.sleep(1.8)
    check("…a value makes it a property", saved(dune, "- о книге\n  жанр:: Драма\n"), dune.read_text())
    s.keys(ESC); time.sleep(0.3)

    # Typed by hand, Enter keeps what's typed though there are suggestions.
    s.click(s.js("return [...document.querySelectorAll('.rendered')].find(e => e.innerText.includes('о книге'))")); s.wait("textarea")
    s.js("const t = document.querySelector('textarea'); t.setSelectionRange(t.value.length, t.value.length)")
    s.chord(SHIFT, ENTER); s.keys("note:: Фан"); time.sleep(0.6); s.keys(ENTER); time.sleep(1.8)
    check("Enter takes the typed value, not a suggestion", saved(dune, "  note:: Фан\n"), dune.read_text())
    # `show: hidden`: off the block until opened up there, remembered.
    go("Book")
    s.click(find(".schema-row td:first-child", "author")); s.wait(".prop-editor"); time.sleep(0.3)
    pick = s.js("return [...document.querySelectorAll('.prop-editor .view-row')].find(r => r.innerText.includes('Показывать')).querySelector('.picker')")
    s.click(pick); time.sleep(0.2); menu("скрывать"); time.sleep(0.8)
    check("show: hidden is written", saved(book, "author:\n    show: hidden"), book.read_text())
    s.click(s.js("return document.querySelector('.nav-item')")); s.wait(".journals"); time.sleep(0.8)
    dune_block = "[...document.querySelectorAll('.journal .block')].find(b => b.querySelector(':scope > .row .rendered')?.innerText.startsWith('Дюна'))"
    names = lambda: s.js(f"return [...{dune_block}.querySelectorAll(':scope > .row .prop-name')].map(e => e.innerText)")
    toggle = lambda: s.js(f"return {dune_block}.querySelector(':scope > .row .props-toggle')")
    check("a hidden property is off the block", "author" not in names() and "genre" in names(), names())
    check("…a mark says so", s.js("return arguments[0]?.innerText", toggle()) == "1 скрытое свойство", s.js("return arguments[0]?.innerText", toggle()))
    s.click(toggle()); time.sleep(0.3)
    check("…a click opens it up", "author" in names(), names())
    check("no «+ свойство» on blocks (`::` adds them)", s.js("return document.querySelectorAll('.journal .block .prop-add').length") == 0)
    go("Dune"); s.click(s.js("return document.querySelector('.nav-item')")); s.wait(".journals"); time.sleep(0.8)
    check("…and stays open", "author" in names(), names())

    # A property page: its own fields are offered, `show` picked from a list.
    go("Jira Task")
    rows = s.js("return [...document.querySelectorAll('.page-props .prop')].map(p => p.querySelector('.prop-name')?.innerText)")
    check("a property page offers show, empty", "show" in rows, rows)
    tip = s.js("return [...document.querySelectorAll('.page-props .prop')].find(p => p.querySelector('.prop-name')?.innerText === 'show')?.title")
    check("…with what its values mean", "hidden" in (tip or "") and "filled" in (tip or ""), tip)
    s.click(s.js("return [...document.querySelectorAll('.page-props .prop')].find(p => p.querySelector('.prop-name')?.innerText === 'show').querySelector('.prop-enum')"))
    time.sleep(0.2)
    opts = s.js("return [...document.querySelectorAll('.context-menu .item')].map(e => e.innerText.trim())")
    check("…picked from always / filled / hidden", opts[:3] == ["always", "filled", "hidden"], opts)
    menu("hidden"); time.sleep(1.2)
    jira = G / "pages/Jira Task.md"
    check("…written to the property page", saved(jira, "show: hidden"), jira.read_text())
    s.click(find(".page-props .prop-add", "+ свойство")); time.sleep(0.4)
    check("adding a key there suggests its fields first", suggestions()[:1] == ["many"] or "many" in suggestions()[:4], suggestions())
    s.keys(ESC); time.sleep(0.2)
    go("Saber")
    names2 = s.js("return [...document.querySelectorAll('.prop-name')].map(e => e.innerText)")
    check("…and jira-task is hidden on blocks", "jira-task" not in names2 and bool(s.find(".props-toggle")), names2)

    # /Свойство opens the list of keys.
    s.click(s.js("return document.querySelector('.nav-item')")); s.wait(".journals"); time.sleep(0.8)
    s.click(s.js(f"return {dune_block}.querySelector('.rendered')")); s.wait("textarea")
    s.js("const t = document.querySelector('textarea'); t.setSelectionRange(5, 5)")
    s.keys(" /свойство"); time.sleep(0.4); s.keys(ENTER); time.sleep(0.6)
    items = s.js("return [...document.querySelectorAll('.popup .item')].map(e => e.innerText)")
    check("/Свойство lists keys, not those the block has", "жанр" in items and "genre" not in items and "author" not in items, items)
    s.keys(ESC); s.keys(ESC)

    # `kind` on a page without one: offered once typed, its values picked from the list.
    go("Dune")
    s.js("document.querySelector('.page-props .prop-add').click()"); time.sleep(0.5)
    check("`kind` isn't the first suggestion of every page", suggestions()[:1] != ["kind"], suggestions())
    s.keys("ki"); time.sleep(0.5)
    check("…but is offered for «ki»", suggestions()[:1] == ["kind"], suggestions())
    s.keys(DOWN + ENTER); time.sleep(0.6)
    s.js("document.querySelector('.page-props .prop-enum').click()"); time.sleep(0.3)
    opts = s.js("return [...document.querySelectorAll('.context-menu .item')].map(e => e.innerText.trim())")
    check("…its values are type / property / view", all(x in opts for x in ["type", "property", "view"]), opts)
    menu("type"); time.sleep(1)
    check("…and `kind: type` is saved", saved(dune, "kind: type"), dune.read_text())
finally:
    s.close()
sys.exit(0 if ok else 1)
