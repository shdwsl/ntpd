"""Right-click menus: on a bullet (Logseq's set) and on a task's status icon (its workflow).

    npx tauri build --debug --no-bundle && python3 e2e/menus.py
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
day = G / f"journals/{datetime.date.today()}.md"
day.write_text("- TODO написать тест\n- родитель\n  - ребёнок\n    - внук\n- лишний\n")
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

def saved(needle, gone=False, timeout=5):
    end = time.time() + timeout
    has = lambda: (needle in day.read_text()) != gone
    while not has() and time.time() < end:
        time.sleep(0.2)
    return has()

s = Session(str(G))
# Right click on the n-th element matching css (WebDriver here has no right button).
def menu(css, n=0):
    s.js("""const el = document.querySelectorAll(arguments[0])[arguments[1]], r = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: r.x + 4, clientY: r.y + 4}));""", css, n)
    time.sleep(0.2)
    return s.js("return [...document.querySelectorAll('.context-menu .item')].map(e => e.querySelector('span:nth-child(2)').innerText)")
def choose(label):
    s.js("[...document.querySelectorAll('.context-menu .item')].find(e => e.innerText.includes(arguments[0])).click()", label)
    time.sleep(0.4)
try:
    s.wait(".journal .row"); time.sleep(0.8)
    # Status icon: every status of the workflow, the current one checked.
    items = menu(".journal .rendered .task")
    check("status menu lists the workflow", items[:4] == ["TODO", "DOING", "DONE", "CANCELED"], items)
    checked = s.js("return [...document.querySelectorAll('.context-menu .item')].filter(e => e.querySelector('.menu-check').innerText === '✓').map(e => e.querySelector('span:nth-child(2)').innerText)")
    check("current status is checked", checked == ["TODO"], checked)
    choose("DOING")
    check("choosing a status sets it", saved("- DOING написать тест"), day.read_text())
    menu(".journal .rendered .task"); choose("Убрать статус")
    check("status can be removed", saved("- написать тест\n"), day.read_text())
    # Bullet: Logseq's set.
    items = menu(".journal .bullet", 1)
    for want in ["Открыть в правой панели", "Скопировать ссылку на блок", "Скопировать как текст", "Вырезать", "Сделать задачей", "Свернуть всё", "Удалить"]:
        check(f"bullet menu has «{want}»", want in items, items)
    choose("Свернуть всё")
    rows = s.js("return [...document.querySelectorAll('.journal [data-block]')].map(e => e.innerText.trim())")
    check("collapse all hides the children", "ребёнок" not in rows and "внук" not in rows, rows)
    menu(".journal .bullet", 1); choose("Развернуть всё")
    rows = s.js("return [...document.querySelectorAll('.journal [data-block]')].map(e => e.innerText.trim())")
    check("expand all shows them all", "ребёнок" in rows and "внук" in rows, rows)
    menu(".journal .bullet", 0); choose("Сделать задачей")
    check("make a task", saved("- TODO написать тест"), day.read_text())
    menu(".journal .bullet", 4); choose("Удалить")
    check("delete from the menu", saved("лишний", gone=True), day.read_text())
    menu(".journal .bullet", 0)
    s.keys(""); time.sleep(0.2)
    check("escape closes the menu", not s.find(".context-menu"))
    check("no error toast", not s.find(".toast"), s.js("return document.querySelector('.toast')?.innerText"))
finally:
    s.close()
print("OK" if ok else "FAILED")
sys.exit(0 if ok else 1)
