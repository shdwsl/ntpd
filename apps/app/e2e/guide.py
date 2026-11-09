"""The built-in guide (Справка: запросы, live examples), suggestions in a query's code and `z p`
(hidden and empty fields of selected blocks) in the real app.

    npx tauri build --debug --no-bundle && python3 e2e/guide.py
"""
import datetime, os, re, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
day = G / f"journals/{datetime.date.today()}.md"
day.write_text("- TODO купить молоко\n  priority:: high\n- DOING поставить Arch\n- заметка\n")
ENTER, ESC, TAB = "", "", ""
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

s = Session(str(G))
_click = s.click
s.click = lambda el: _click(list(el.values())[0] if isinstance(el, dict) else el)
popup = lambda: s.js("return [...document.querySelectorAll('.popup .item')].map(e => e.firstChild.textContent)")
value = lambda: s.js("return document.querySelector('textarea').value")
try:
    s.wait("[data-block]")
    s.js("document.activeElement.blur()")

    # z p: Task's empty fields of the selected task, and back.
    fields = lambda: s.js("return [...document.querySelectorAll('.journal:first-child .block')][0].querySelectorAll(':scope > .row .prop-name').length")
    s.keys("j"); time.sleep(0.1)
    before = fields()
    s.keys("zp"); time.sleep(0.3)
    opened = fields()
    check("z p shows the empty fields", opened > before, (before, opened))
    s.keys("zp"); time.sleep(0.3)
    check("…z p again hides them", fields() == before, fields())
    s.keys(ESC); time.sleep(0.1)

    # A query block: suggestions in its code.
    s.click(s.js("return [...document.querySelectorAll('.rendered')].find(e => e.innerText === 'заметка')")); s.wait("textarea")
    s.js("const t = document.querySelector('textarea'); t.setSelectionRange(t.value.length, t.value.length)")
    s.keys(ENTER); time.sleep(0.3)
    s.keys("/запрос"); time.sleep(0.3); s.keys(ENTER); time.sleep(0.3)
    s.keys("return tas"); time.sleep(0.4)
    check("a function is offered", popup()[:1] == ["tasks"], popup())
    s.keys(TAB); time.sleep(0.2)
    s.keys(":wh"); time.sleep(0.4)
    check("…methods after ':'", popup() == ["where"], popup())
    s.keys(ENTER); time.sleep(0.4)
    s.keys("st"); time.sleep(0.4)
    check("…keys in where", popup()[:1] == ["status"], popup())
    s.keys(ENTER); s.keys('"D'); time.sleep(0.4)
    check("…statuses in quotes", popup() == ["DOING", "DONE"], popup())
    s.keys(ENTER); time.sleep(0.2)
    code = value().split("\n", 1)[1]
    check("…makes the code", code.startswith('return tasks():where{ status = "DOING" }'), code)
    s.keys(ESC); time.sleep(1.8)
    res = s.js("return document.querySelector('.query')?.innerText || ''")
    check("…and it runs", "поставить Arch" in res and "молоко" not in res, res)

    # «?» on the query opens the guide.
    s.click(s.js("return [...document.querySelectorAll('.query .view-button')].find(e => e.innerText === '?')")); time.sleep(0.5)
    check("«?» opens the guide", s.js("return document.querySelector('h1.title')?.innerText") == "Запросы")
    examples = s.js("return document.querySelectorAll('.guide-example').length")
    check("…with live examples", examples >= 8, examples)
    s.click(s.js("return document.querySelector('.guide-example .view-button')")); time.sleep(0.8)
    res = s.js("return document.querySelector('.guide-example .query')?.innerText || ''")
    check("…«Выполнить» runs one on the graph", "поставить Arch" in res and "молоко" not in res, res)
    errs = []
    for i in range(examples):
        s.js("const b = document.querySelectorAll('.guide-example')[arguments[0]].querySelector('.view-button'); if (b.innerText === 'Выполнить') b.click()", i)
    time.sleep(1.5)
    errs = s.js("return [...document.querySelectorAll('.guide-example .query-error')].map(e => e.innerText)")
    check("…no example fails", errs == [], errs)

    shown = s.js("return [...document.querySelectorAll('.guide-example')].filter(e => !e.querySelector('.query')).map(e => e.innerText)")
    check("…transformations are only copied, not run", len(shown) >= 4 and all("Выполнить" not in t for t in shown), shown)
    wide = s.js("return [...document.querySelectorAll('.guide-example pre')].filter(p => p.scrollWidth > p.clientWidth + 1).length")
    check("…code wraps, no scrollbar", wide == 0, wide)

    s.click(s.js("return [...document.querySelectorAll('.nav-item')].find(e => e.innerText.trim() === 'Справка')")); time.sleep(0.3)
    check("«Справка» in the left panel lists the guides", "Запросы" in s.js("return document.querySelector('.guide .page-list').innerText"))

    # The guide's transformations preview without errors, on a page of their own.
    src = (pathlib.Path(__file__).parent.parent / "src/guides.ts").read_text().replace("\\`", "`")
    scripts = re.findall(r"^```transform\n(.*?)^```", src, re.M | re.S)
    (G / "pages/Скрипты.md").write_text("".join("- ```transform\n" + "".join("  " + l + "\n" for l in t.splitlines()) + "  ```\n" for t in scripts))
    time.sleep(1.5)
    s.chord("\ue009", "k"); s.wait(".search input"); s.keys("Скрипты"); time.sleep(0.6)
    s.click(s.js("return [...document.querySelectorAll('.result-page')].find(e => e.innerText === 'Скрипты')")); s.wait("h1.title"); time.sleep(0.5)
    for b in s.js("return [...document.querySelectorAll('.view-button')].filter(e => e.innerText === 'Предпросмотр')"):
        s.click(b); time.sleep(0.5)
    errs = s.js("return [...document.querySelectorAll('.transform-preview .query-error')].map(e => e.innerText)")
    n = s.js("return document.querySelectorAll('.transform-preview').length")
    check(f"the guide's {len(scripts)} transformations preview without errors", n == len(scripts) >= 4 and errs == [], (n, errs))
finally:
    s.close()
sys.exit(0 if ok else 1)
