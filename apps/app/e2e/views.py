"""Query blocks: table/list/kanban/gallery views, the view switcher, errors, live refresh.

    npx tauri build --debug --no-bundle && python3 e2e/views.py
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
day = G / f"journals/{datetime.date.today()}.md"
day.write_text(
    "-\n  ```query\n  return objects(\"Book\"):sort(\"-rating\")\n  ```\n"
    "-\n  ```query view=kanban\n  return tasks():group(\"status\")\n  ```\n"
    "- ```query\n  return nope(\n  ```\n"
    "-\n  ```mermaid\n  graph LR\n    A[Idea] --> B[Note]\n  ```\n"
    "-\n  ```mermaid\n  graph LR\n    A --> \n  ```\n"
)
(G / "pages/Book.md").write_text("---\nkind: type\nproperties:\n  rating: { type: number, max: 5, display: stars }\n---\n")
(G / "pages/Reading.md").write_text("- Dune #Book\n  rating:: 5\n- Solaris #Book\n  rating:: 3\n- TODO read Dune\n- DONE buy Solaris\n")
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
    s.wait(".query-table"); time.sleep(1.0)
    names = s.js("return [...document.querySelectorAll('.query-table tbody .item-name')].map(e => e.innerText.trim())")
    check("table lists objects in query order", [n.split(" #")[0] for n in names] == ["Dune", "Solaris"], names)
    head = s.js("return [...document.querySelectorAll('.query-table th')].map(e => e.innerText.trim())")
    check("table has a column per property", head[:2] == ["Название", "rating"], head)
    stars = s.js("return document.querySelector('.query-table tbody td:nth-child(2)').innerText.trim()")
    check("stars property renders as stars", stars == "★★★★★", stars)

    cols = s.js("return [...document.querySelectorAll('.kanban-head')].map(e => e.innerText.split(/\\s/)[0])")
    check("kanban columns from groups", cols == ["TODO", "DONE"], cols)
    err = s.js("return document.querySelector('.query-error')?.innerText || ''")
    check("errors are shown", "error" in err, err)

    s.wait(".mermaid.drawn svg", timeout=15)
    label = s.js("return document.querySelector('.mermaid.drawn svg').textContent")
    check("mermaid diagram is drawn", "Idea" in label and "Note" in label, label)
    s.wait(".mermaid.failed")
    check("broken diagram keeps its source", "graph LR" in s.js("return document.querySelector('.mermaid.failed').innerText"))
    check("no stray error svg", not s.js("return document.querySelector('body > [id^=dmermaid], body > svg')"))

    # Switching the view rewrites the fence line.
    s.click([b for b in s.find(".query:first-of-type .view-button") if s.js("return arguments[0].innerText", {"element-6066-11e4-a52e-4f735466cecf": b}) == "Список"][0])
    check("view switch writes view=", saved(day, "```query view=list"), day.read_text())
    got = until("return document.querySelectorAll('.query-list li').length", 2)
    check("list view shows items", got == 2, got)

    # Results follow edits elsewhere.
    reading = G / "pages/Reading.md"
    reading.write_text(reading.read_text() + "- Roadside Picnic #Book\n  rating:: 4\n")
    got = until("return document.querySelectorAll('.query-list li').length", 3, timeout=8)
    check("results refresh when pages change", got == 3, got)

    # Clicking the title edits the query.
    s.click(s.find(".query-title")[0]); s.wait("textarea")
    val = s.js("return document.querySelector('textarea').value")
    check("title opens the editor", val.startswith("```query"), val)
    s.screenshot("/tmp/claude-1000/-home-shdwsl-Projects-ntpd/e98a447c-794a-4b99-881d-f61a9dbf4c97/scratchpad/views.png")
    check("no error toast", not s.find(".toast"), s.js("return document.querySelector('.toast')?.innerText"))
finally:
    s.close()
print("OK" if ok else "FAILED")
sys.exit(0 if ok else 1)
