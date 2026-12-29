"""Block properties edited in place, `key:: value` lines and `((` autocomplete in the real app.

    npx tauri build --debug --no-bundle && python3 e2e/props.py
"""
import datetime, os, re, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session, outline

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir()
day = G / f"journals/{datetime.date.today()}.md"
day.write_text("- a\n  status:: todo\n- b target text\n- c\n")
ENTER, SHIFT, ESC, BS = "", "", "", ""
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

def saved(expected, wait=1.6):
    time.sleep(wait)
    return outline(day) == expected

def edit_block(text):
    for el in s.find("[data-block] .rendered"):
        if s.js("return arguments[0].innerText", {"element-6066-11e4-a52e-4f735466cecf": el}) == text:
            s.click(el)
            return s.wait("textarea")
    raise KeyError(text)

s = Session(str(G))
try:
    s.wait(".prop"); time.sleep(0.3)
    s.js("document.activeElement.blur()")

    s.click(s.find(".prop-text")[0]); s.wait("input.prop-value")
    s.js("arguments[0].select()", {"element-6066-11e4-a52e-4f735466cecf": s.find("input.prop-value")[0]})
    s.keys("done" + ENTER)
    check("value edited in place", saved("- a\n  status:: done\n- b target text\n- c\n"), day.read_text())

    s.click(s.find(".prop-name")[0]); s.wait("input.prop-key")
    s.js("arguments[0].select()", {"element-6066-11e4-a52e-4f735466cecf": s.find("input.prop-key")[0]})
    s.keys("state" + ENTER)
    check("key renamed", saved("- a\n  state:: done\n- b target text\n- c\n"), day.read_text())

    s.click(s.find(".prop-name")[0]); s.wait("input.prop-key")
    s.js("arguments[0].select()", {"element-6066-11e4-a52e-4f735466cecf": s.find("input.prop-key")[0]})
    s.keys(BS + ENTER)
    check("empty key removes the property", saved("- a\n- b target text\n- c\n"), day.read_text())

    edit_block("c")
    s.chord(SHIFT, ENTER); s.keys("prio:: high" + ENTER)
    check("Enter after a key:: value line makes a property", saved("- a\n- b target text\n- c\n  prio:: high\n"), day.read_text())
    check("the line leaves the text", s.js("return document.activeElement.value") == "c", s.js("return document.activeElement.value"))

    s.keys(" see ((targ"); s.wait(".popup .item"); time.sleep(0.3)
    items = s.js("return [...document.querySelectorAll('.popup .item')].map(e => e.innerText)")
    check("(( suggests blocks", any("b target text" in i for i in items), items)
    s.keys(ENTER); time.sleep(0.5)
    v = s.js("return document.activeElement.value")
    m = re.fullmatch(r"c see \(\(([0-9a-z]{6})\)\)", v)
    check("chosen block becomes ((id))", m, v)
    s.keys(ESC); time.sleep(1.6)
    text = day.read_text()
    check("the block got the id", m and f"- b target text ^{m[1]}\n" in text and f"- c see (({m[1]}))\n  prio:: high\n" in text, text)
    time.sleep(0.3)
    shown = s.js("return [...document.querySelectorAll('.block-ref')].map(e => e.innerText)")
    check("ref shows the block's text", shown == ["b target text"], shown)
    # `/` commands.
    edit_block("b target text")
    s.keys(" /todo"); s.wait(".popup .item"); time.sleep(0.1)
    first = s.js("return document.querySelector('.popup .item').innerText")
    check("/todo offers TODO first", first.startswith("Сделать"), first)
    s.keys(ENTER); time.sleep(0.2)
    check("/todo sets the marker", s.js("return document.activeElement.value") == "TODO b target text ", s.js("return document.activeElement.value"))
    s.keys("/заголовок 2"); time.sleep(0.2)
    check("menu closes on a space with no match", not s.find(".popup .item") or "Заголовок 2" in s.js("return document.querySelector('.popup').innerText"))
    for _ in "/заголовок 2": s.keys(BS)
    s.keys("/заг"); s.wait(".popup .item"); s.keys("\ue015" + ENTER); time.sleep(0.2)
    check("heading command", s.js("return document.activeElement.value") == "TODO ## b target text ", s.js("return document.activeElement.value"))
    s.keys("/стр"); s.wait(".popup .item"); s.keys(ENTER); time.sleep(0.4)
    v = s.js("return document.activeElement.value")
    check("page ref command opens page autocomplete", v.endswith("[[]]") and bool(s.find(".popup .item")), v)
    s.keys(ESC); s.keys(ESC); time.sleep(0.3)
    check("no error toast", not s.find(".toast"), s.js("return document.querySelector('.toast')?.innerText"))
finally:
    s.close()
print("OK" if ok else "FAILED")
sys.exit(0 if ok else 1)
