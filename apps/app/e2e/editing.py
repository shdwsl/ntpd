"""End-to-end check of the outliner in the real app, through WebKitWebDriver (Linux).

    npx tauri build --debug --no-bundle && python3 e2e/editing.py

The app window shows up on screen while it runs. The graph is a fresh temp folder.
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session, outline

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
TODAY = datetime.date.today()
YESTERDAY = TODAY - datetime.timedelta(days=1)
(G / f"journals/{TODAY}.md").write_text("- Начал реализацию ядра [[ntpd]] #rust\n  - DONE парсер\n  - TODO типы\n- Цитата из ((k3f9x2))\n")
(G / f"journals/{YESTERDAY}.md").write_text("- Спайк чернил на iPad успешен, остаёмся на **Tauri**\n")
(G / "pages/ntpd.md").write_text("- Заметки в духе Logseq ^k3f9x2\n  status:: active\n- Стек: Rust + Tauri + Solid\n")
ENTER, TAB, BS, SHIFT, CTRL, ESC, UP = "\ue007", "\ue004", "\ue003", "\ue008", "\ue009", "\ue00c", "\ue013"
day = G / f"journals/{YESTERDAY}.md"
ok = True
def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

s = Session(str(G))
try:
    s.wait(".journal .row")
    # 1. Click a block -> editor.
    row = s.find(".journal:nth-child(2) .rendered")[0]
    s.click(row)
    s.wait("textarea")
    check("editing starts on click", s.js("return document.activeElement.tagName") == "TEXTAREA")
    # 2. Enter, type, Enter, type, Tab.
    s.keys(ENTER); time.sleep(0.3); s.keys("первый"); s.keys(ENTER); time.sleep(0.3); s.keys("второй"); s.keys(TAB); time.sleep(0.4)
    depth = s.js("return document.activeElement.closest('.children') !== null")
    check("tab indents the edited block", depth)
    check("caret stays in block after tab", s.js("return document.activeElement.value") == "второй", s.js("return document.activeElement.value"))
    s.keys(ESC); time.sleep(1.6)
    check("autosave writes the file", outline(day) == "- Спайк чернил на iPad успешен, остаёмся на **Tauri**\n- первый\n  - второй\n", day.read_text())
    # 3. Undo outside editing (indent undone), then save.
    s.chord(CTRL, "z"); time.sleep(1.6)
    check("ctrl+z undoes the last step", outline(day).endswith("- первый\n- второй\n"), day.read_text())
    # 4. Backspace at start joins with the previous block.
    rows = s.find(".journal:nth-child(2) .rendered")
    s.click(rows[-1]); s.wait("textarea"); s.js("const t=document.activeElement; t.setSelectionRange(0,0)")
    s.keys(BS); time.sleep(0.4)
    check("backspace at start joins", s.js("return document.activeElement.value") == "первыйвторой", s.js("return document.activeElement.value"))
    check("caret at the join point", s.js("return document.activeElement.selectionStart") == 6, s.js("return document.activeElement.selectionStart"))
    s.chord(CTRL, "s"); time.sleep(0.4)
    check("ctrl+s writes the file at once", "- первыйвторой\n" in day.read_text(), day.read_text())
    check("ctrl+s keeps editing", s.js("return document.activeElement.tagName") == "TEXTAREA")
    # 5. [[ autocomplete.
    s.js("const t=document.activeElement; t.setSelectionRange(t.value.length,t.value.length)")
    s.keys(" [["); time.sleep(0.2); s.keys("nt"); time.sleep(0.5)
    items = s.js("return [...document.querySelectorAll('.popup .item')].map(e=>e.innerText)")
    check("autocomplete suggests pages", "ntpd" in items, items)
    s.keys(ENTER); time.sleep(0.3)
    check("choosing inserts the ref", s.js("return document.activeElement.value") == "первыйвторой [[ntpd]]", s.js("return document.activeElement.value"))
    # A pause after a space: the core drops trailing spaces, the editor must keep it and the caret.
    s.keys(" "); time.sleep(1.0)
    check("trailing space survives a pause", s.js("return document.activeElement.value") == "первыйвторой [[ntpd]] ", s.js("return document.activeElement.value"))
    check("caret stays after the space", s.js("return document.activeElement.selectionStart") == 22, s.js("return document.activeElement.selectionStart"))
    s.keys(BS); time.sleep(0.2)
    # # autocomplete: tags too, also one without a page.
    s.keys(" #ru"); time.sleep(0.5)
    items = s.js("return [...document.querySelectorAll('.popup .item')].map(e=>e.innerText)")
    check("autocomplete suggests tags", "rust" in items, items)
    s.keys(ENTER); time.sleep(0.3)
    check("choosing inserts the tag and a space", s.js("return document.activeElement.value") == "первыйвторой [[ntpd]] #rust ", s.js("return document.activeElement.value"))
    s.keys(BS); time.sleep(0.5)
    check("back in the tag, it suggests again", s.js("return document.querySelectorAll('.popup .item').length") > 0)
    s.keys(ESC); time.sleep(0.2); s.keys(ESC); time.sleep(1.6)
    check("saved with the ref", "- первыйвторой [[ntpd]] #rust\n" in day.read_text(), day.read_text())
    # 6. Follow the ref, see backlinks.
    s.click(s.find(".journal:nth-child(2) a.ref")[0]); s.wait(".page h1.title"); time.sleep(0.5)
    check("ref opens the page", s.js("return document.querySelector('h1.title').innerText") == "ntpd")
    bl = s.js("return document.querySelector('.backlinks h3')?.innerText")
    check("backlinks are shown", bl and bl.endswith("2"), bl)
        # 7. Search.
    s.chord(CTRL, "k"); s.wait(".search input"); s.keys("Стек"); time.sleep(0.6)
    res = s.js("return [...document.querySelectorAll('.result')].map(e=>e.innerText)")
    check("search finds blocks", any("Стек" in r for r in res), res)
    s.keys(ESC)
    # 8. External edit shows up.
    (G / "pages/ntpd.md").write_text("- изменено снаружи\n")
    time.sleep(1.5)
    first = s.js("return document.querySelector('.page .rendered')?.innerText")
    check("external edit appears", first == "изменено снаружи", first)
    # 9. Enter on an empty nested block outdents it (Logseq).
    s.click(s.find(".page .rendered")[0]); s.wait("textarea")
    s.keys(ENTER); time.sleep(0.3); s.keys(TAB); time.sleep(0.4)
    check("an empty nested block", s.js("return document.activeElement.closest('.children') !== null && document.activeElement.value === ''"))
    s.keys(ENTER); time.sleep(0.4)
    check("enter on it outdents it", s.js("return document.activeElement.tagName === 'TEXTAREA' && document.activeElement.closest('.children') === null && document.activeElement.value === ''"))
    s.keys(ESC)
    check("no error toast", s.js("return document.querySelector('.toast')?.innerText ?? null") is None,
          s.js("return document.querySelector('.toast')?.innerText ?? null"))
finally:
    s.close()
sys.exit(0 if ok else 1)
