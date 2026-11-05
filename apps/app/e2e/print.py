"""Pasting Markdown and printing in the real app, through WebKitWebDriver (Linux).

    npx tauri build --debug --no-bundle && python3 e2e/print.py

The print dialog isn't driven: the check is that it's asked for without an error, and that the
`@media print` rules, applied to the screen, leave the whole page on white.
"""
import datetime, os, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session

G = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-"))
(G / "journals").mkdir(); (G / "pages").mkdir()
day = G / f"journals/{datetime.date.today()}.md"
day.write_text("- вставка\n")
ok = True
def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

PASTE = """
const ta = document.activeElement;
ta.select();
const dt = new DataTransfer();
dt.setData("text/plain", arguments[0]);
ta.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
"""
MD = "# Заголовок\n\nАбзац.\n\n## Раздел\n\n* [ ] задача\n  1. вложено\n\n```sh\nls\n\npwd\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n"
WANT = ("- # Заголовок\n  - Абзац.\n  - ## Раздел\n    - TODO задача\n      - 1. вложено\n"
        "    -\n      ```sh\n      ls\n\n      pwd\n      ```\n    - | a | b |\n      |---|---|\n      | 1 | 2 |\n")

s = Session(str(G))
try:
    s.wait(".journal .row")
    s.click(s.find(".journal .rendered")[0])
    s.wait("textarea")
    s.js(PASTE, MD)
    time.sleep(1.6)
    check("pasted Markdown is an outline in the file", day.read_text() == WANT, day.read_text())
    s.keys("")
    time.sleep(0.3)
    check("headings and the table render", s.js("return !!document.querySelector('.journal h1') && !!document.querySelector('.journal table')"))
    check("the table has borders", s.js("return getComputedStyle(document.querySelector('.journal td')).borderTopStyle") == "solid")
    check("a heading's ## isn't a tag", "##" not in s.js("return document.querySelector('.journal').innerText"))

    # The print rules on screen, in the dark theme.
    paper = s.js("""
      document.documentElement.dataset.theme = "dark";
      const rules = [...document.styleSheets].flatMap((sh) => [...sh.cssRules]);
      const print = rules.find((r) => r.media?.mediaText === "print");
      const style = document.createElement("style");
      style.textContent = [...print.cssRules].map((r) => r.cssText).join("\\n");
      document.head.append(style);
      document.querySelector(".journal").style.height = "3000px";
      const shown = (c) => { const e = document.querySelector(c); return !!e && getComputedStyle(e).display !== "none"; };
      return { sidebar: shown(".sidebar"), header: shown(".header"), fold: shown(".fold"),
               selected: getComputedStyle(document.querySelector(".row.selected") ?? document.body).backgroundColor, bg: getComputedStyle(document.body).backgroundColor,
               fg: getComputedStyle(document.body).color, overflow: getComputedStyle(document.querySelector("main")).overflowY,
               height: document.documentElement.scrollHeight };
    """)
    check("only the page goes on paper", not paper["sidebar"] and not paper["header"] and not paper["fold"], paper)
    check("no selection on paper", paper["selected"] in ("rgba(0, 0, 0, 0)", "rgb(255, 255, 255)"), paper)
    check("black on white in the dark theme", paper["bg"] == "rgb(255, 255, 255)" and paper["fg"] == "rgb(0, 0, 0)", paper)
    check("the page isn't cut at the window", paper["overflow"] == "visible" and paper["height"] >= 3000, paper)
    s.screenshot(os.environ.get("NTPD_E2E_SHOT", "/tmp/ntpd-print.png"))

    s.js("window.__p = null; window.__TAURI_INTERNALS__.invoke('print_page').then(() => (window.__p = 'ok'), (e) => (window.__p = String(e)))")
    time.sleep(2)
    p = s.js("return window.__p")
    check("the print dialog is asked for", p == "ok", p)
finally:
    s.close()
sys.exit(0 if ok else 1)
