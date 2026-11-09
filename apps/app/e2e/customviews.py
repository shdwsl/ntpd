"""Custom views from the app: the «Представления» guide makes view pages, a view page says what it
draws, the query switcher offers what the query (`views=`) or the graph (`[views] switcher`) says,
and a type's card is set on its page (`card:`, `views: { card }`).

    npx tauri build --debug --no-bundle && python3 e2e/customviews.py
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
day = G / f"journals/{datetime.date.today()}.md"
day.write_text("- ```query view=Задачник\n  return tasks()\n  ```\n- TODO a\n- DONE b\n- Дюна #Book\n  rating:: 4\n  status:: want\n")
(G / "pages/Book.md").write_text("---\nkind: type\nproperties:\n  cover: image\n  rating: { type: number, max: 5, display: stars }\n  status: [want, read]\n---\n")
ESC = ""
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

def until(f, want=True, timeout=6):
    end = time.time() + timeout
    got = f()
    while (got != want if want is not True else not got) and time.time() < end:
        time.sleep(0.2); got = f()
    return got

s = Session(str(G))
_click = s.click
s.click = lambda el: _click(list(el.values())[0] if isinstance(el, dict) else el)
menu = lambda: s.js("return [...document.querySelectorAll('.context-menu .item')].map(e => e.innerText.split('\\n')[0].trim())")
pick = lambda label: s.click(s.js("return [...document.querySelectorAll('.context-menu .item')].find(e => e.innerText.split('\\n')[0].trim() === arguments[0])", label))
switcher = lambda: s.js("return [...document.querySelectorAll('.journal:first-child .query-head .view-button')].map(e => e.innerText).filter(t => t !== '?')")
fence = lambda: next(l for l in day.read_text().split("\n") if "```query" in l)
nav = lambda label: s.click(s.js("return [...document.querySelectorAll('.nav-item')].find(e => e.innerText.trim() === arguments[0])", label))
SR = "const roots = [...document.querySelectorAll('.ui-root')].map(h => h.shadowRoot);"
try:
    s.wait("[data-block]")
    s.js("document.activeElement.blur()")
    time.sleep(0.8)
    check("a query with view= of a page that isn't there shows an error, not a crash", s.find(".query"))

    # The guide makes the view page.
    nav("Справка"); time.sleep(0.3)
    s.click(s.js("return [...document.querySelectorAll('.guide .page-list a')].find(a => a.innerText === 'Представления')")); time.sleep(0.5)
    check("the views guide opens", s.js("return document.querySelector('h1.title')?.innerText") == "Представления")
    s.click(s.js("return [...document.querySelectorAll('.guide-example .view-button')].find(b => b.innerText.includes('Задачник'))")); time.sleep(1.5)
    check("«Создать страницу» makes the view page and opens it", s.js("return document.querySelector('h1.title')?.innerText") == "Задачник")
    text = until(lambda: (G / "pages/Задачник.md").exists() and (G / "pages/Задачник.md").read_text())
    check("…with kind: view, the code and the CSS", text and text.startswith("---\nkind: view\n---\n") and "```lua" in text and "```css" in text, text)
    info = s.js("return document.querySelector('.view-page-info')?.innerText || ''")
    check("a view page says what it is", "Представление" in info and "вид запросов" in info, info)

    # The query draws with it; the switcher doesn't offer it until added.
    nav("Журналы"); time.sleep(1.2)
    title = s.js(SR + "return roots[0]?.querySelector('.ui-title')?.innerText || ''")
    check("view=Задачник draws the query", "Готово 1 из 2" in title, title)
    check("…shown as the active view, though the switcher doesn't offer it", switcher()[:2] == ["Задачник", "Таблица"] and switcher().count("Задачник") == 1, switcher())
    s.click(s.js("return [...document.querySelectorAll('.journal:first-child .query-head .view-button')].find(b => b.innerText === '⋯')")); time.sleep(0.3)
    check("«⋯» lists the views to offer", menu()[:5] == ["Таблица", "Список", "Канбан", "Галерея", "Задачник"], menu())
    pick("Задачник"); time.sleep(1.5)
    check("…for this query: views= on its fence", "views=table,list,kanban,gallery,Задачник" in fence(), fence())
    s.keys(ESC); time.sleep(0.2)

    # The graph's switcher.
    s.click(s.js("return [...document.querySelectorAll('.journal:first-child .query-head .view-button')].find(b => b.innerText === '⋯')")); time.sleep(0.3)
    pick("Как у всего графа"); time.sleep(1.5)
    check("…«Как у всего графа» takes views= away", "views=" not in fence(), fence())
    s.click(s.js("return [...document.querySelectorAll('.journal:first-child .query-head .view-button')].find(b => b.innerText === '⋯')")); time.sleep(0.3)
    pick("Для всех запросов графа…"); time.sleep(0.3)
    pick("Галерея"); time.sleep(0.5)
    conf = (G / ".ntpd/config.toml").read_text() if (G / ".ntpd/config.toml").exists() else ""
    check("the graph's switcher goes to .ntpd/config.toml", 'switcher = ["table", "list", "kanban"]' in conf, conf)
    s.keys(ESC); time.sleep(0.3)

    # A type's card from its page.
    s.chord("", "k"); s.wait(".search input"); s.keys("Book"); time.sleep(0.6)
    s.click(s.js("return [...document.querySelectorAll('.result-page')].find(e => e.innerText === 'Book')")); s.wait("h1.title"); time.sleep(0.5)
    s.click(s.js("return document.querySelector('.type-card-toggle')")); time.sleep(0.2)
    row = "[...document.querySelectorAll('.type-card .view-row')]"
    s.click(s.js(f"return {row}[1].querySelectorAll('.picker')[0]")); time.sleep(0.2)
    pick("cover"); time.sleep(1.2)
    s.click(s.js(f"return [...{row}[2].querySelectorAll('label')].find(l => l.innerText.trim() === 'status').querySelector('input')")); time.sleep(1.2)
    book = (G / "pages/Book.md").read_text()
    check("the card's cover and badges go to card:", "card:\n  cover: cover\n  badges:\n  - status\n" in book, book)
    s.click(s.js(f"return {row}[0].querySelector('.picker')")); time.sleep(0.2)
    check("…«Вид» offers view pages", "Задачник" in menu(), menu())
    s.keys(ESC)
    time.sleep(0.2)

    # A view from the graph's switcher on a type page (no query block): drawn, and its handlers work.
    s.chord("\ue009", "k"); s.wait(".search input"); s.keys("Task"); time.sleep(0.6)
    s.click(s.js("return [...document.querySelectorAll('.result-page')].find(e => e.innerText === 'Task')")); s.wait("h1.title"); time.sleep(0.6)
    head = "document.querySelector('.type-schema .query-head')"
    s.click(s.js(f"return [...{head}.querySelectorAll('.view-button')].find(b => b.innerText === '⋯')")); time.sleep(0.3)
    pick("Задачник"); time.sleep(0.6)
    s.keys(ESC); time.sleep(0.2)
    s.click(s.js(f"return [...{head}.querySelectorAll('.view-button')].find(b => b.innerText === 'Задачник')")); time.sleep(1.0)
    title = s.js(SR + "return roots.map(r => r?.querySelector('.ui-title')?.innerText).find(Boolean) || ''")
    check("a type page draws its objects with a view from the graph's switcher", "Готово 1 из 2" in title, title)
    s.js(SR + "roots.map(r => r?.querySelectorAll('.ui-check input')).find(l => l && l.length)[0].click()")
    got = until(lambda: "- DONE a" in day.read_text())
    check("…and the view's handlers edit there", got, day.read_text())

finally:
    s.close()
sys.exit(0 if ok else 1)
