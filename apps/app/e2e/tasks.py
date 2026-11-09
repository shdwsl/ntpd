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
(G / "pages/Dune.md").write_text("- DONE прочитать\n- см. [[TODO]]\n- TODO починить вход #Saber\n  jira-task:: https://jira.example/SB-1\n")
ENTER, CTRL, ESC = "\ue007", "\ue009", "\ue00c"
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

def search(s, q):
    s.chord(CTRL, "k"); s.wait(".search input"); s.keys(q); time.sleep(0.6)
    return s.js("return [...document.querySelectorAll('.result-page')].map(e => e.innerText)")

def go(s, name):
    """Opens a page from search by clicking it: Enter would take whatever the mouse is over."""
    search(s, name)
    s.click(s.js("return [...document.querySelectorAll('.result-page')].find(e => e.innerText === arguments[0])", name))
    s.wait("h1.title"); time.sleep(0.3)

def listed(s):
    time.sleep(0.8)
    return s.js("return document.querySelector('.type-schema .query')?.innerText || ''")

s = Session(str(G))
_click = s.click
s.click = lambda el: _click(list(el.values())[0] if isinstance(el, dict) else el)
try:
    s.wait("[data-block]")
    s.js("document.activeElement.blur()")
    found = search(s, "arch")
    check("a page only referred to is found", "Arch Linux" in found, found)
    s.keys(ESC); time.sleep(0.2)

    # A task in the journal: no Task chip, no empty fields of Task's.
    first = "[...document.querySelectorAll('.journal:first-child .block')].find(b => b.innerText.includes('молоко'))"
    chips = s.js(f"return [...{first}.querySelectorAll(':scope > .row .type-chip')].map(e => e.innerText)")
    check("a task has no Task chip", chips == [], chips)
    empty = s.js(f"return {first}.querySelectorAll(':scope > .row .prop').length")
    check("…nor Task's empty properties", empty == 0, empty)
    s.click(s.js(f"return {first}.querySelector('.rendered')")); s.wait("textarea")
    s.js("const t = document.querySelector('textarea'); t.setSelectionRange(t.value.length, t.value.length)")
    s.keys(" /приоритет"); time.sleep(0.4); s.keys(ENTER); time.sleep(0.2)
    val = s.js("return document.querySelector('textarea').value")
    check("/Приоритет leaves the text as it was", val.rstrip() == "TODO купить молоко", val)
    s.keys(ESC); time.sleep(1.8)
    check("…and sets priority:: on the block", "- TODO купить молоко\n  priority:: high\n" in (G / f"journals/{TODAY}.md").read_text(), (G / f"journals/{TODAY}.md").read_text())

    # Task's empty fields: from the bullet's menu, filled in place, hidden again.
    second = "[...document.querySelectorAll('.journal:first-child .block')].find(b => b.innerText.includes('Arch Linux'))"
    rows_of = lambda: s.js(f"return [...{second}.querySelectorAll(':scope > .row .prop-name')].map(e => e.innerText)")
    s.js(f"const b = {second}.querySelector('.bullet'), r = b.getBoundingClientRect();"
         "b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 2, clientY: r.top + 2 }))")
    time.sleep(0.2)
    s.click(s.js("return [...document.querySelectorAll('.context-menu .item')].find(e => e.innerText.startsWith('Показать все поля'))")); time.sleep(0.4)
    check("«Показать все поля» shows Task's empty fields", rows_of() == ["priority", "deadline", "scheduled"], rows_of())
    s.click(s.js(f"return {second}.querySelector(':scope > .row .prop-enum')")); time.sleep(0.2)
    s.click(s.js("return [...document.querySelectorAll('.context-menu .item')].find(e => e.innerText.startsWith('urgent'))")); time.sleep(1.8)
    check("…filled in place", "  priority:: urgent\n" in (G / f"journals/{TODAY}.md").read_text(), (G / f"journals/{TODAY}.md").read_text())
    s.click(s.js(f"return {second}.querySelector(':scope > .row .props-toggle')")); time.sleep(0.3)
    check("…«скрыть» leaves the filled one", rows_of() == ["priority"], rows_of())
    s.click(s.js(f"return {second}.querySelector('.rendered')")); s.wait("textarea")
    s.js("const t = document.querySelector('textarea'); t.setSelectionRange(t.value.length, t.value.length)")
    s.chord("\ue008", ENTER); s.keys("::"); time.sleep(0.6)
    items = s.js("return [...document.querySelectorAll('.popup .item')].map(e => e.innerText)")
    check(":: offers the block's empty fields first", items[:2] == ["deadline", "scheduled"], items)
    s.keys(ESC); s.keys(ESC); time.sleep(0.3)

    found = search(s, "task")
    check("Task is found though it has no file", found[:1] == ["Task"], found)
    s.keys(ENTER); s.wait("h1.title")
    text = listed(s)
    check("Task lists every task", all(w in text for w in ["молоко", "Arch Linux", "прочитать"]), text)
    check("…and writes no file", not (G / "pages/Task.md").exists())

    # The view's settings, in the table.
    btn = lambda label: s.js("return [...document.querySelectorAll('.type-schema .view-button')].find(b => b.innerText.startsWith(arguments[0]))", label)
    heads = lambda: s.js("return [...document.querySelectorAll('.type-schema .query-table th')].map(e => e.innerText.replace(/ [↑↓]$/, ''))")
    rows = lambda: s.js(r"return [...document.querySelectorAll('.type-schema .query-table tbody tr td:first-child')].map(e => e.innerText.trim().replace(/ #\S+$/, ''))")
    s.click(btn("Таблица")); time.sleep(0.4)
    check("Task's columns: its properties, tags, page — not another type's", heads() == ["Название", "Статус", "priority", "deadline", "scheduled", "Теги", "Страница"], heads())
    tags = s.js("return [...document.querySelectorAll('.type-schema .query-table tbody tr')].map(r => [...r.querySelectorAll('.tag')].map(t => t.innerText).join(' '))")
    check("…the implicit Task isn't among the tags", all("Task" not in t for t in tags) and "#Saber" in tags, tags)
    schema_keys = s.js("return [...document.querySelectorAll('.type-schema .schema-table td:first-child, .type-schema table:not(.query-table) td:first-child')].map(e => e.innerText.split(' ')[0].trim())")
    check("Task's page shows its schema", {"priority", "deadline", "scheduled"} <= set(schema_keys), schema_keys)
    s.click(btn("Колонки")); time.sleep(0.2)
    chip = s.js("return [...document.querySelectorAll('.view-panel .view-chip')].find(b => b.innerText === 'jira-task')")
    s.click(chip); time.sleep(0.3)
    check("…which Колонки can show", "jira-task" in heads(), heads())
    s.click(btn("Колонки")); time.sleep(0.2)

    s.click(btn("Фильтр")); time.sleep(0.2)
    s.click(s.js("return [...document.querySelectorAll('.view-panel .view-button')].find(b => b.innerText.includes('условие'))")); time.sleep(0.2)
    s.click(s.js("return [...document.querySelectorAll('.view-panel .view-chip')].find(b => b.innerText === 'TODO')")); time.sleep(0.4)
    check("a filter on status keeps only TODO", sorted(rows()) == ["купить молоко", "починить вход"], rows())
    s.click(btn("Фильтр")); time.sleep(0.2)

    s.click(s.js("return document.querySelector('.type-schema .query-table th')")); time.sleep(0.3)
    check("a header sorts", rows() == ["купить молоко", "починить вход"], rows())
    s.click(s.js("return document.querySelector('.type-schema .query-table th')")); time.sleep(0.3)
    check("…and again, the other way", rows() == ["починить вход", "купить молоко"], rows())

    check("no native <select> (a GTK popup on Wayland can leave the webview without clicks)", s.js("return document.querySelectorAll('select').length") == 0)
    s.click(s.js("return [...document.querySelectorAll('.type-schema .status-select')].find(e => e.closest('tr').innerText.includes('молоко'))")); time.sleep(0.2)
    s.click(s.js("return [...document.querySelectorAll('.context-menu .item')].find(e => e.innerText.startsWith('DOING'))"))
    time.sleep(1.8)
    day = (G / f"journals/{TODAY}.md").read_text()
    check("status changes in the table", day.startswith("- DOING купить молоко"), day)
    check("…and the filter drops it", rows() == ["починить вход"], rows())

    # Opening a task from the table: the app takes keys and clicks after it.
    s.click(s.js("return [...document.querySelectorAll('.type-schema .item-name')].find(e => e.innerText.includes('починить'))")); time.sleep(0.8)
    check("a task opens from the table", "починить вход" in (s.js("return document.querySelector('main')?.innerText") or ""))
    s.click(s.js("return document.querySelector('header [title^=\"Назад\"]')")); time.sleep(0.6)
    check("…and Назад comes back to Task", s.js("return document.querySelector('h1.title')?.innerText") == "Task")

    # Remembered: away and back.
    go(s, "Dune"); go(s, "Task"); time.sleep(0.7)
    check("the settings are remembered", "Фильтр · 1" in (s.js("return document.querySelector('.type-schema .view-controls')?.innerText") or "") and rows() == ["починить вход"], rows())

    found = search(s, "TODO")
    check("a status referred to is a page too", found[:1] == ["TODO"], found)
    s.keys(ESC); time.sleep(0.2)
    go(s, "TODO")
    text = listed(s)
    check("TODO lists only TODO tasks", "починить" in text and "молоко" not in text and "прочитать" not in text and "Arch" not in text, text)
finally:
    s.close()
sys.exit(0 if ok else 1)
