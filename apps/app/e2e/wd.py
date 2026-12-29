"""Minimal WebDriver client for driving the Tauri app through WebKitWebDriver.

The app runs with its own config, data and cache folders for the whole test run (shared by
restarts within it), so tests don't show up among your graphs or become the last one opened.
Those folders and the test graphs (temp folders) are removed at exit; NTPD_E2E_KEEP=1 keeps them.
The window goes to a compositor of its own that draws nowhere (kwin_wayland --virtual, or Xvfb),
so it doesn't show up on screen; NTPD_E2E_SHOW=1 (or neither installed) shows it.
"""
import atexit, base64, json, os, shutil, subprocess, sys, tempfile, time, urllib.request

PORT = 4445
APP = os.path.join(os.path.dirname(__file__), "../../../target/debug/ntpd-app")

def outline(path):
    """User-authored outline for comparisons that don't depend on the wall clock."""
    return "".join(line for line in path.read_text().splitlines(keepends=True)
                   if not line.lstrip().startswith(("ntpd-created:: ", "ntpd-updated:: ")))

def req(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", data=data, method=method,
                               headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            return json.loads(resp.read())["value"]
    except urllib.error.HTTPError as e:
        raise RuntimeError(e.read().decode()) from None

HOME = tempfile.mkdtemp(prefix="ntpd-e2e-home-")
GRAPHS = set()
SCREEN = None

def _screen():
    """Display variables for an off-screen compositor, started once for the run; {} to show."""
    global SCREEN
    if SCREEN is not None or os.environ.get("NTPD_E2E_SHOW"):
        return SCREEN[1] if SCREEN else {}
    name = f"ntpd-e2e-{os.getpid()}"
    if shutil.which("kwin_wayland"):
        # A bus of its own: on the desktop's bus it would take over KWin's global shortcuts
        # (Alt+Tab and the rest) in kglobalaccel and leave them dead when it exits.
        cmd = ["dbus-run-session", "--", "kwin_wayland", "--virtual", "--no-lockscreen", "--socket", name, "--width", "1280", "--height", "900"]
        sock = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), name)
        env = {"WAYLAND_DISPLAY": name, "GDK_BACKEND": "wayland", "DISPLAY": ""}
    elif shutil.which("Xvfb"):
        n = 90 + os.getpid() % 100
        cmd = ["Xvfb", f":{n}", "-screen", "0", "1280x900x24", "-nolisten", "tcp"]
        sock = f"/tmp/.X11-unix/X{n}"
        env = {"DISPLAY": f":{n}", "GDK_BACKEND": "x11", "WAYLAND_DISPLAY": ""}
    else:
        SCREEN = (None, {})
        return {}
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    for _ in range(50):
        if os.path.exists(sock): break
        time.sleep(0.1)
    SCREEN = (proc, env)
    return env

@atexit.register
def _clean():
    if SCREEN and SCREEN[0]:
        try:
            os.killpg(SCREEN[0].pid, 15)  # the compositor and its bus with it
        except ProcessLookupError:
            pass
    if os.environ.get("NTPD_E2E_KEEP"):
        return print(f"kept: {HOME} {' '.join(sorted(GRAPHS))}")
    tmp = os.path.realpath(tempfile.gettempdir())
    for d in [HOME, *GRAPHS]:
        if os.path.realpath(d).startswith(tmp + os.sep):
            shutil.rmtree(d, ignore_errors=True)

class Session:
    def __init__(self, graph):
        GRAPHS.add(graph)
        xdg = {f"XDG_{k}_HOME": os.path.join(HOME, k.lower()) for k in ("CONFIG", "DATA", "CACHE")}
        env = dict(os.environ, TAURI_WEBVIEW_AUTOMATION="true", NTPD_GRAPH=graph, **xdg, **_screen())
        self.driver = subprocess.Popen(["WebKitWebDriver", f"--port={PORT}"], env=env,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(50):
            try:
                req("GET", "/status"); break
            except Exception:
                time.sleep(0.1)
        caps = {"capabilities": {"alwaysMatch": {"webkitgtk:browserOptions": {"binary": APP, "args": []}}}}
        self.id = req("POST", "/session", caps)["sessionId"]
        # Existing WebDriver tests match Russian UI labels; switch reactively once mounted.
        for _ in range(50):
            try:
                if self.js("if (window.__setLang) { window.__setLang('ru'); return true; } return false;"):
                    break
            except Exception:
                pass
            time.sleep(0.1)

    def js(self, script, *args):
        return req("POST", f"/session/{self.id}/execute/sync", {"script": script, "args": list(args)})

    def find(self, css):
        els = req("POST", f"/session/{self.id}/elements", {"using": "css selector", "value": css})
        return [list(e.values())[0] for e in els]

    def wait(self, css, timeout=10):
        end = time.time() + timeout
        while time.time() < end:
            els = self.find(css)
            if els: return els
            time.sleep(0.1)
        raise TimeoutError(css)

    def click(self, el):
        req("POST", f"/session/{self.id}/element/{el}/click", {})

    def keys(self, text):
        """Sends keys to the focused element. Special keys:  Enter,  Tab,  Backspace,
         Shift,  Control,  Alt,  Up,  Down,  Escape."""
        actions = []
        for ch in text:
            actions += [{"type": "keyDown", "value": ch}, {"type": "keyUp", "value": ch}]
        req("POST", f"/session/{self.id}/actions", {"actions": [{"type": "key", "id": "kb", "actions": actions}]})

    def chord(self, *keys):
        down = [{"type": "keyDown", "value": k} for k in keys]
        up = [{"type": "keyUp", "value": k} for k in reversed(keys)]
        req("POST", f"/session/{self.id}/actions", {"actions": [{"type": "key", "id": "kb", "actions": down + up}]})

    def drag(self, src, dst, dx=0, dy=0):
        """Presses on element `src`, moves in steps onto `dst` (offset from its centre), releases."""
        mv = lambda el, x, y: {"type": "pointerMove", "duration": 50, "origin": {"element-6066-11e4-a52e-4f735466cecf": el}, "x": x, "y": y}
        acts = [mv(src, 0, 0), {"type": "pointerDown", "button": 0}, mv(src, 0, 8), mv(dst, dx, dy // 2), mv(dst, dx, dy),
                {"type": "pause", "duration": 50}, {"type": "pointerUp", "button": 0}]
        req("POST", f"/session/{self.id}/actions", {"actions": [{"type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"}, "actions": acts}]})

    def screenshot(self, path):
        with open(path, "wb") as f:
            f.write(base64.b64decode(req("GET", f"/session/{self.id}/screenshot")))

    def close(self):
        try: req("DELETE", f"/session/{self.id}")
        finally:
            self.driver.terminate()
            # The app writes its state on the way out: let it finish before the folders go.
            try: self.driver.wait(timeout=5)
            except subprocess.TimeoutExpired: self.driver.kill()
            time.sleep(0.3)
