"""Git: changes with diffs, commit by template, sync with a second device through a bare repo,
a block conflict resolved with «Оставить эту», secret warnings, sync mode saved to config.

    npx tauri build --debug --no-bundle && python3 e2e/git.py
"""
import datetime, os, subprocess, sys, tempfile, time, pathlib
sys.path.insert(0, os.path.dirname(__file__))
from wd import Session, outline

T = pathlib.Path(tempfile.mkdtemp(prefix="ntpd-e2e-git-"))
G, R, O = T / "laptop", T / "remote.git", T / "phone"
GIT = ["git", "-c", "user.name=Phone", "-c", "user.email=phone@example.com", "-c", "init.defaultBranch=main"]

def git(cwd, *args):
    return subprocess.run(GIT + list(args), cwd=cwd, check=True, capture_output=True, text=True).stdout

(G / "journals").mkdir(parents=True); (G / "pages").mkdir(); (G / ".ntpd").mkdir()
(G / ".ntpd/.gitignore").write_text("cache.db*\n")
day = G / f"journals/{datetime.date.today()}.md"
day.write_text("- старт\n")
plan = G / "pages/Plan.md"
plan.write_text("- общий блок\n- второй\n")
git(T, "init", "-q", "--bare", str(R))
git(G, "init", "-q"); git(G, "add", "-A"); git(G, "commit", "-qm", "init")
git(G, "remote", "add", "origin", str(R)); git(G, "push", "-q", "origin", "main")
git(T, "clone", "-q", str(R), str(O))

ESC = ""
E = lambda el: {"element-6066-11e4-a52e-4f735466cecf": el}
ok = True

def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {detail!r}"))

def text(css):
    return s.js(f"return [...document.querySelectorAll({css!r})].map(e => e.innerText).join('\\n')")

def until(f, timeout=8):
    end = time.time() + timeout
    while time.time() < end:
        if f(): return True
        time.sleep(0.2)
    return f()

def button(label):
    return [b for b in s.find(".git-screen button") if s.js("return arguments[0].innerText", E(b)).startswith(label)][0]

def open_git():
    # The sidebar may be closed (state persists between test runs): click through JS.
    s.js("[...document.querySelectorAll('.nav-item')].find(a => a.textContent.includes('Синхронизация')).click()")
    s.wait(".git-summary")

os.environ["NTPD_DEVICE"] = "e2e-laptop"
s = Session(str(G))
try:
    s.wait(".journal .rendered"); time.sleep(0.8)
    check("indicator: all synced", until(lambda: s.find(".sync-indicator.sync-ok")))
    open_git()
    check("branch is shown", text(".git-branch") == "main", text(".git-branch"))
    check("nothing to commit", "Всё закоммичено" in text(".git-screen"), text(".git-screen"))

    # Typing in the app shows up as a change with a diff.
    s.js("document.querySelectorAll('.nav-item')[0].click()"); s.wait(".journal .rendered")
    s.click(s.find(".journal .rendered")[0]); s.wait("textarea")
    s.js("const t=document.activeElement; t.setSelectionRange(t.value.length, t.value.length)")
    s.keys(" из приложения"); s.keys(ESC); time.sleep(1.5)
    open_git()
    check("change is listed", until(lambda: "M" in text(".git-state") and datetime.date.today().isoformat() in text(".git-path")), text(".git-screen"))
    check("indicator: pending", s.find(".sync-indicator.sync-pending"))
    s.click(s.find(".git-path")[0]); s.wait(".git-diff .diff-add")
    check("diff of the file", "+ - старт из приложения" in text(".git-diff .diff-add"), text(".git-diff"))

    s.click(button("Закоммитить")); time.sleep(0.8)
    log = git(G, "log", "-1", "--format=%s")
    check("committed with the template", "e2e-laptop:" in log and datetime.date.today().isoformat() in log, log)
    check("list is empty after commit", until(lambda: "Всё закоммичено" in text(".git-screen")))

    # The phone and the laptop change the same block.
    (O / "pages/Plan.md").write_text("- общий блок с телефона\n- второй\n")
    git(O, "commit", "-qam", "phone"); git(O, "push", "-q", "origin", "main")
    plan.write_text("- общий блок с ноутбука\n- второй\n"); time.sleep(1.2)
    s.js("document.querySelectorAll('.nav-item')[1].click()"); time.sleep(0.3); open_git()
    check("external edit is listed", until(lambda: "Plan" in text(".git-path")), text(".git-screen"))
    s.click(button("Закоммитить")); time.sleep(0.8)
    s.click(button("Синхронизировать"))
    check("sync reports the conflict", until(lambda: "конфликты: Plan" in text(".git-last")), text(".git-summary"))
    check("conflict badge in the sidebar", s.js("return document.querySelector('.nav-badge')?.textContent") == "1")
    check("merge pushed", "Merge origin/main" in git(R, "log", "-1", "--format=%s", "main"))

    s.click([a for a in s.find(".git-conflicts a.ref") if s.js("return arguments[0].innerText", E(a)) == "Plan"][0])
    s.wait(".conflict-bar")
    bars = text(".conflict-bar")
    check("both versions marked", "с этого устройства" in bars and "с другого устройства" in bars, bars)
    check("conflict property hidden", "conflict" not in text(".props"), text(".props"))
    s.click(s.find(".conflict-bar button")[1])
    check("their version kept", until(lambda: outline(plan) == "- общий блок с телефона\n- второй\n"), plan.read_text())
    s.js("document.querySelectorAll('.nav-item')[1].click()"); time.sleep(0.3); open_git()
    check("no conflicts left", until(lambda: not s.find(".nav-badge")))

    # Secrets in notes are flagged before they're committed.
    (G / "pages/Proxy.md").write_text("- прокси http://bob:hunter2@10.0.0.1:3128\n"); time.sleep(1.2)
    s.js("document.querySelectorAll('.nav-item')[1].click()"); time.sleep(0.3); open_git()
    check("secret flagged", until(lambda: "пароль в ссылке" in text(".git-secret")), text(".git-screen"))
    check("warning shown", "Proxy" in text(".git-warning"), text(".git-warning"))

    # Sync mode goes to the graph's config.
    s.click([r for r in s.find(".git-radio input")][0]); time.sleep(0.5)
    cfg = (G / ".ntpd/config.toml").read_text()
    check("auto mode saved", 'mode = "auto"' in cfg, cfg)
    s.screenshot(str(T / "git.png"))

    # Auto mode commits and pushes after a pause in editing (1 s here), but not files with secrets.
    (G / ".ntpd/config.toml").write_text(cfg.replace("idle = 30", "idle = 1"))
    check("auto sync holds back secrets", until(lambda: "Plan" in git(R, "log", "-1", "--format=%s", "main"), 25), git(R, "log", "-3", "--format=%s", "main"))
    check("secret file not committed", "Proxy.md" in git(G, "status", "--porcelain"), git(G, "status", "--porcelain"))
    (G / "pages/Proxy.md").write_text("- прокси без пароля\n"); time.sleep(0.5)
    check("auto sync commits and pushes", until(lambda: git(R, "log", "-1", "--format=%s", "main").startswith(datetime.date.today().isoformat()) and "Proxy" in git(R, "log", "-1", "--format=%s", "main"), 25),
          git(R, "log", "-3", "--format=%s", "main"))
    check("working tree clean", until(lambda: git(G, "status", "--porcelain") == ""), git(G, "status", "--porcelain"))
except Exception:
    import traceback; traceback.print_exc(); ok = False
finally:
    s.close()
    print("OK" if ok else "FAILED")
    sys.exit(0 if ok else 1)
