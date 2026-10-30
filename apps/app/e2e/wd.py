"""Minimal WebDriver client for driving the Tauri app through WebKitWebDriver."""
import base64, json, os, subprocess, sys, time, urllib.request

PORT = 4445
APP = os.path.join(os.path.dirname(__file__), "../../../target/debug/ntpd-app")

def req(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", data=data, method=method,
                               headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            return json.loads(resp.read())["value"]
    except urllib.error.HTTPError as e:
        raise RuntimeError(e.read().decode()) from None

class Session:
    def __init__(self, graph):
        env = dict(os.environ, TAURI_WEBVIEW_AUTOMATION="true", NTPD_GRAPH=graph)
        self.driver = subprocess.Popen(["WebKitWebDriver", f"--port={PORT}"], env=env,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(50):
            try:
                req("GET", "/status"); break
            except Exception:
                time.sleep(0.1)
        caps = {"capabilities": {"alwaysMatch": {"webkitgtk:browserOptions": {"binary": APP, "args": []}}}}
        self.id = req("POST", "/session", caps)["sessionId"]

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
        finally: self.driver.terminate()
