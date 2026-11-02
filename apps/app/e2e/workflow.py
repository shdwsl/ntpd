"""Stage 2 rest: per-type workflows, type pages with their objects, kanban drag, cards, value
checks, type icons, the right sidebar surviving a restart.

    npx tauri build --debug --no-bundle && python3 e2e/workflow.py
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
day = G / f"journals/{datetime.date.today()}.md"
day.write_text(
    "- NEW crash on start #Bug\n"
    "- TODO plain task\n"
    "-\n  ```query view=kanban\n  return objects(\"Bug\"):group(\"status\")\n  ```\n"
    "- Dune #Book\n  rating:: 9\n  genre:: sf\n  author:: Herbert\n"
    "- CLOSED old bug #Bug\n"
)
(G / "pages/Bug.md").write_text(
    "---\nkind: type\nicon: bug\nproperties:\n  status:\n    values:\n      NEW: { category: todo }\n"
    "      FIXING: { category: active, color: orange }\n      CLOSED: { category: done }\n---\n"
)
(G / "pages/Book.md").write_text(
    "---\nkind: type\nicon: book\ncard: { subtitle: author, badges: [genre], accent: genre }\n"
    "properties:\n  rating: { type: number, max: 5 }\n  genre: { values: { sf: { color: purple }, drama: {} } }\n  author: text\n---\n"
)
CTRL, ENTER, ESC = "", "", ""
E = lambda el: {"element-6066-11e4-a52e-4f735466cecf": el}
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

def until(script, want, timeout=5):
    end = time.time() + timeout
    got = s.js(script)
    while got != want and time.time() < end:
        time.sleep(0.2); got = s.js(script)
    return got

s = Session(str(G))
try:
    s.wait(".task"); time.sleep(1.2)
    cls = s.js("return [...document.querySelectorAll('.task')].map(e => e.className)")
    check("custom marker resolved in the type's workflow", any("status-todo" in c for c in cls) and len(cls) == 3, cls)
    icon = s.js("return document.querySelector('.rendered .type-chip')?.innerText.slice(0, 2)")
    check("type icon on the type chip", icon == "🐞", icon)

    # Ctrl+Enter in the editor steps through the Bug cycle.
    s.click(s.find(".rendered")[0]); s.wait("textarea")
    s.chord(CTRL, ENTER)
    val = s.js("return document.querySelector('textarea').value")
    check("Ctrl+Enter follows the type's cycle", val.startswith("FIXING crash"), val)
    s.keys(ESC)
    check("cycled marker saved", saved(day, "- FIXING crash"), day.read_text())
    time.sleep(0.5)
    color = s.js("return getComputedStyle(document.querySelector('.task.status-active')).color")
    check("status takes the value's colour", color == "rgb(249, 115, 22)", color)

    # Slash menu offers the block's own statuses.
    s.click(s.find(".rendered")[0]); s.wait("textarea")
    s.js("const t = document.querySelector('textarea'); t.setSelectionRange(t.value.length, t.value.length)")
    s.keys(" /")
    s.wait(".popup"); time.sleep(0.3)
    labels = s.js("return [...document.querySelectorAll('.popup .item')].map(e => e.innerText.split('\\n')[0])")
    check("slash menu shows the type's statuses", any("CLOSED" in l for l in labels) and not any(l.startswith("Сделать") for l in labels), labels[:6])
    s.keys(ESC); s.keys(ESC)
    time.sleep(0.6)

    # Kanban: drag the bug from FIXING to CLOSED.
    s.wait(".kanban-col"); time.sleep(0.5)
    cols = s.js("return [...document.querySelectorAll('.kanban-col')].map(c => c.dataset.key)")
    check("kanban groups by the type's statuses, in their order", cols == ["FIXING", "CLOSED"], cols)
    card = s.find(".kanban-col[data-key=FIXING] .card")[0]
    target = s.find(".kanban-col[data-key=CLOSED]")[0]
    s.drag(card, target)
    check("dragging a card sets the marker", saved(day, "- CLOSED crash on start #Bug"), day.read_text())
    got = until("return document.querySelectorAll('.kanban-col[data-key=CLOSED] .card').length", 2)
    check("card moved to the column", got == 2, got)

    # Value checks: rating 9 is above max 5.
    bad = s.js("return [...document.querySelectorAll('.prop.invalid .prop-name')].map(e => e.innerText)")
    check("out-of-range value is marked", bad == ["rating"], bad)

    # Type page lists its objects; gallery shows the declared card.
    s.click([t for t in s.find(".rendered .type-chip") if "Book" in s.js("return arguments[0].innerText", E(t))][0])
    # The chosen view is remembered on this device (and tests share it): pick the table.
    s.wait(".type-schema .view-button")
    s.click([b for b in s.find(".type-schema .view-button") if s.js("return arguments[0].innerText", E(b)) == "Таблица"][0])
    s.wait(".type-schema .query .query-table"); time.sleep(0.3)
    names = s.js("return [...document.querySelectorAll('.type-schema .query-table tbody .item-name')].map(e => e.innerText.trim())")
    check("type page lists its objects", len(names) == 1 and names[0].startswith("Dune"), names)
    head = s.js("return document.querySelector('.type-head').innerText")
    check("type page shows its icon", head.startswith("📖"), head)
    s.click([b for b in s.find(".type-schema .view-button") if s.js("return arguments[0].innerText", E(b)) == "Галерея"][0])
    s.wait(".gallery .card"); time.sleep(0.3)
    sub = s.js("return document.querySelector('.gallery .card-subtitle')?.innerText.trim()")
    check("card shows the declared subtitle", sub == "Herbert", sub)
    badge = s.js("return document.querySelector('.gallery .card-badges .badge')?.innerText.trim()")
    check("card shows declared badges", badge == "sf", badge)
    check("card is tinted by the accent", s.js("return document.querySelector('.gallery .card').classList.contains('accented')"))

    # Right sidebar items survive a restart.
    s.js("document.querySelector('.type-head').scrollIntoView()")
    s.js("document.querySelectorAll('.nav-item')[0].click()"); s.wait(".rendered .type-chip"); time.sleep(0.5)
    s.js("const e = new MouseEvent('click', {bubbles: true, shiftKey: true}); document.querySelectorAll('[data-block] .bullet')[1].dispatchEvent(e)")
    s.wait(".right-sidebar .outline .rendered"); time.sleep(0.6)
    check("no error toast", not s.find(".toast"), s.js("return document.querySelector('.toast')?.innerText"))
finally:
    s.close()

s = Session(str(G))
try:
    s.wait("[data-block]"); time.sleep(1.0)
    if not s.find(".right-sidebar"):
        s.js("document.querySelector('[title*=\"правая\"], [title*=\"Правая\"], .right-toggle')?.click()")
    got = s.js("return document.querySelector('.right-sidebar .outline .rendered')?.innerText || ''")
    check("sidebar block reopened after restart", "plain task" in got, got)
finally:
    s.close()
print("OK" if ok else "FAILED")
sys.exit(0 if ok else 1)
