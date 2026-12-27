// In-memory stand-in for the Tauri core, enough for the board screen, the editor and keys.
(() => {
  if (!localStorage.getItem("ntpd-lang")) localStorage.setItem("ntpd-lang", "ru");
  const boards = {};
  const log = (window.__cmds = []);
  const task = { key: "status", type: "enum", values: [], min: null, max: null, display: null, to: null, many: false, workflow: true, cycle: ["TODO", "DOING", "DONE"], task: true, description: null, source: "Task" };
  const pages = { Dune: { name: "Dune", kind: "page", exists: true, types: ["Book"], properties: [], blocks: [{ key: 1, id: null, content: "Herbert, **1965**", properties: [], children: [{ key: 2, id: null, content: "[[Arrakis]]", properties: [], children: [], types: [] }], types: [] }] } };
  // A test can put pages in before the app starts (keys.mjs).
  Object.assign(pages, window.__seedPages ?? {});
  let n = 0;
  const id = () => "m" + String(++n).padStart(5, "0");
  let sn = 0;
  const sid = () => (++sn).toString(16).padStart(16, "0");
  // Not perfect-freehand: a polyline thickened by `size`, enough to hit, select and see.
  function stroke(s) {
    const pts = s.points.length > 1 ? s.points : [s.points[0], [s.points[0][0] + 0.1, s.points[0][1]]];
    const l = [], r = [];
    pts.forEach((p, i) => {
      const q = pts[Math.min(i + 1, pts.length - 1)], o = pts[Math.max(i - 1, 0)];
      const dx = q[0] - o[0], dy = q[1] - o[1], len = Math.hypot(dx, dy) || 1;
      const nx = (-dy / len) * s.size / 2, ny = (dx / len) * s.size / 2;
      l.push(p[0] + nx, p[1] + ny);
      r.unshift(p[0] - nx, p[1] - ny);
    });
    const outline = [];
    for (let i = 0; i < l.length; i += 2) outline.push(l[i], l[i + 1]);
    for (let i = 0; i < r.length; i += 2) outline.push(r[i], r[i + 1]);
    const xs = outline.filter((_, i) => i % 2 === 0), ys = outline.filter((_, i) => i % 2 === 1);
    return { id: sid(), tool: s.tool, color: s.color, size: s.size, points: s.points, outline, bounds: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
  }
  const out = (extra = {}) => ({ focus: null, changed: [], removed: [], block_id: null, elements: [], boards: [], removed_boards: [], ...extra });
  const past = [], future = [];
  const snapshot = () => JSON.parse(JSON.stringify({ boards, pages }));
  function restore(from, to) {
    const state = from.pop();
    if (!state) return out();
    to.push(snapshot());
    for (const [target, source] of [[boards, state.boards], [pages, state.pages]]) {
      for (const key of Object.keys(target)) delete target[key];
      Object.assign(target, source);
    }
    return out({ boards: Object.values(boards).map((b) => b.name), changed: Object.keys(pages) });
  }
  function edit(c, inner = false) {
    if (!inner) log.push(JSON.parse(JSON.stringify(c)));
    const b = boards[(c.board ?? c.name ?? "").toLowerCase()];
    switch (c.cmd) {
      case "create_board":
        boards[c.name.toLowerCase()] = { name: c.name, elements: [], strokes: [] };
        return out({ boards: [c.name] });
      case "add_elements": {
        const ren = {};
        const els = c.elements.map((e) => { const nid = id(); ren[e.id] = nid; return { ...e, id: nid }; });
        for (const e of els) { if (ren[e.from]) e.from = ren[e.from]; if (ren[e.to]) e.to = ren[e.to]; }
        b.elements.push(...els);
        return out({ elements: els.map((e) => e.id), boards: [b.name] });
      }
      case "put_elements":
        for (const e of c.elements) { const i = b.elements.findIndex((x) => x.id === e.id); if (i < 0) throw "no element " + e.id; b.elements[i] = e; }
        return out({ boards: [b.name] });
      case "save_card": {
        const i = b.elements.findIndex((x) => x.id === c.id);
        const e = b.elements[i];
        const page = c.as_block ? null : c.page;
        b.elements[i] = { id: e.id, type: "ref", x: e.x, y: e.y, w: e.w, h: e.h, z: e.z, ...(page ? { page } : { block: "jjjjjj" }) };
        if (page) pages[page] = { name: page, kind: "page", exists: true, types: [], properties: [], blocks: [{ key: 9, id: null, content: e.text ?? "", properties: [], children: [], types: [] }] };
        return out({ boards: [b.name], changed: page ? [page] : [] });
      }
      case "add_stroke": {
        const st = stroke(c.stroke);
        b.strokes.push(st);
        return out({ elements: [st.id], boards: [b.name] });
      }
      case "remove_strokes":
        b.strokes = b.strokes.filter((s) => !c.ids.includes(s.id));
        return out({ boards: [b.name] });
      case "transform_ink": {
        const { dx = 0, dy = 0, scale = 1, origin = [0, 0] } = c;
        const made = c.ids.map((i) => {
          const s = b.strokes.find((x) => x.id === i);
          const points = s.points.map(([x, y, p, t]) => [origin[0] + (x - origin[0]) * scale + dx, origin[1] + (y - origin[1]) * scale + dy, p, t]);
          return stroke({ ...s, color: c.color ?? s.color, size: s.size * scale, points });
        });
        b.strokes = b.strokes.filter((s) => !c.ids.includes(s.id)).concat(made);
        return out({ elements: made.map((s) => s.id), boards: [b.name] });
      }
      case "erase":
        // Partial erasing isn't simulated: touched strokes go.
        b.strokes = b.strokes.filter((s) => !s.points.some((p) => c.path.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < c.radius + s.size)));
        return out({ boards: [b.name] });
      case "batch": {
        const o = out();
        for (const x of c.cmds) {
          const r = edit(x, true);
          o.elements.push(...r.elements);
          o.boards.push(...r.boards);
        }
        return o;
      }
      // Pages, as far as the editor needs.
      case "append": {
        const pg = (pages[c.page] ??= { name: c.page, kind: "journal", exists: true, types: [], properties: [], blocks: [] });
        const key = 100 + ++n;
        pg.blocks.push({ key, id: null, content: c.content, properties: [], children: [], types: [] });
        return out({ focus: { block: key, offset: c.content.length }, changed: [c.page] });
      }
      case "add_text": {
        const pg = (pages[c.page] ??= { name: c.page, kind: "journal", exists: true, types: [], properties: [], blocks: [] });
        const lines = String(c.text ?? "").split("\n");
        const firstLine = (lines[0] ?? "").replace(/^\s*-\s*/, "");
        const props = [];
        const bodyLines = [firstLine];
        const children = [];
        for (const raw of lines.slice(1)) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          const propM = /^([a-zA-Z_][\w-]*)::\s*(.*)$/.exec(trimmed);
          if (propM && !trimmed.startsWith("- ")) {
            props.push([propM[1], propM[2]]);
          } else if (raw.startsWith("  - ")) {
            children.push({ key: 100 + ++n, id: null, content: raw.slice(4), properties: [], children: [], types: [] });
          } else {
            bodyLines.push(trimmed);
          }
        }
        const newBlock = { key: 100 + ++n, id: null, content: bodyLines.join("\n"), properties: props, children, types: [] };
        if (c.under) {
          const findBlock = (arr) => {
            for (const b of arr) {
              if (b.key === c.under) return b;
              const hit = findBlock(b.children);
              if (hit) return hit;
            }
            return null;
          };
          const parent = findBlock(pg.blocks);
          if (parent) parent.children.push(newBlock);
          else pg.blocks.push(newBlock);
        } else {
          pg.blocks.push(newBlock);
        }
        return out({ changed: [c.page] }); // add_text, unlike append, does not focus the editor.
      }
      case "set_content":
        for (const pg of Object.values(pages)) for (const bl of pg.blocks) if (bl.key === c.block) bl.content = c.content;
        return out({ changed: Object.keys(pages) });
      case "remove_elements": {
        const gone = new Set(c.ids);
        b.elements = b.elements.filter((e) => !gone.has(e.id) && !gone.has(e.from) && !gone.has(e.to));
        return out({ boards: [b.name] });
      }
    }
    return out();
  }
  const handlers = {
    print_page: () => { log.push({ cmd: "print_page" }); },
    open_graph: () => ({ root: "/tmp/graph", warnings: [] }),
    system_appearance: () => ({ dark: null, accent: null }),
    pages: () => [],
    schema: () => ({ types: {}, properties: {}, task, warnings: [] }),
    journal_name: () => "2026-10-31",
    // Like Tauri IPC, return a snapshot so edits don't mutate Solid's previous view in place.
    page: ({ name }) => structuredClone(pages[name] ?? { name, kind: "page", exists: false, blocks: [], types: [], properties: [] }),
    backlinks: () => [],
    recent_graphs: () => [],
    keymap: () => window.__keymap ?? { layers: [], errors: [] },
    // Plugins as the app core lists them: commands only for enabled ones (plugins.mjs).
    plugins: () => (window.__seedPlugins ?? []).map(({ all, ...p }) => ({ ...p, commands: p.enabled ? all : [] })),
    trust_plugins: ({ plugins: list }) => {
      log.push({ cmd: "trust_plugins", plugins: list });
      for (const [id, hash] of list) for (const p of window.__seedPlugins) if (p.id === id && p.hash === hash) Object.assign(p, { enabled: true, changed: false });
      return handlers.plugins();
    },
    distrust_plugin: ({ id }) => {
      for (const p of window.__seedPlugins) if (p.id === id) p.enabled = false;
      return handlers.plugins();
    },
    // A plugin draws ```shout blocks and display: mark.dots properties.
    code_block: ({ block }) => {
      const bl = Object.values(pages).flatMap((p) => p.blocks).find((b) => b.key === block);
      const src = bl?.content.split("\n").slice(1, -1).join("\n") ?? "";
      return { view: "mark:shout", nodes: [{ t: "button", props: { label: src.toUpperCase(), on_click: { handler: 0 } }, children: [] }], css: ".ui-button { color: rgb(255, 0, 0); }", error: null };
    },
    render_property: ({ value }) => ({ view: "mark:dots", nodes: [{ t: "text", props: { text: "•".repeat(Number(value) || 0) }, children: [] }], css: "", error: null }),
    view_event: (a) => (log.push({ cmd: "view_event", ...a }), out()),
    run_plugin_command: ({ id, ctx }) => (log.push({ cmd: "run_plugin_command", id, ctx }), { outcome: out(), message: `сделано: ${id}` }),
    graph_location: () => ({ dir: "/Users/me/Documents", mobile: !!window.__mockMobile }),
    create_graph: (a) => (log.push({ cmd: "create_graph", ...a }), null),
    git_set_token: (a) => (log.push({ cmd: "git_set_token", ...a }), null),
    clone_graph: (a) => {
      log.push({ cmd: "clone_graph", ...a });
      if (a.url.includes("private") && !log.some((c) => c.cmd === "git_set_token")) return Promise.reject("auth:github.com");
      return null;
    },
    git_status: () => ({ repo: false, branch: "main", remote: null, files: [], ahead: 0, behind: 0, config: { mode: "manual", interval: 300, idle: 30, commit: "" }, conflicts: [], device: "mac" }),
    find_pages: ({ query }) => ["Dune", "Dark"].filter((p) => p.toLowerCase().startsWith(query.toLowerCase())),
    boards: () => Object.values(boards).map((b) => ({ name: b.name, elements: b.elements.length })),
    board: ({ name }) => {
      const b = boards[name.toLowerCase()];
      if (!b) throw "no board " + name;
      const ps = {};
      for (const e of b.elements) if (e.page) ps[e.page] = handlers.page({ name: e.page });
      const queries = {};
      const item = (o) => ({ block: null, content: "", status: null, types: [], properties: [], card: null, ...o });
      for (const e of b.elements)
        if (e.type === "query")
          queries[e.id] = {
            kind: "items",
            items: [
              item({ kind: "page", page: "Dune", name: "Dune", types: ["Book"], properties: [["author", "Herbert"]] }),
              item({ kind: "block", page: "Work", block: 42, name: "write report", content: "TODO write report", status: "TODO" }),
            ],
          };
      // Like the app's core: outlines come once per stroke, from stroke_outlines.
      const strokes = b.strokes.map(({ points, outline, ...s }) => s);
      return JSON.parse(JSON.stringify({ name: b.name, elements: b.elements, pages: ps, blocks: {}, queries, strokes }));
    },
    stroke_outlines: ({ board, ids }) => {
      window.__outlinesAsked = ids;
      const b = boards[board.toLowerCase()];
      return Object.fromEntries((b?.strokes ?? []).filter((s) => ids.includes(s.id)).map((s) => [s.id, s.outline]));
    },
    edit: ({ cmd }) => {
      const before = snapshot();
      const result = edit(cmd);
      if (JSON.stringify(before) !== JSON.stringify(snapshot())) {
        past.push(before);
        future.length = 0;
      }
      return result;
    },
    // A held stroke snaps to a line between its ends.
    recognize_shape: ({ points }) => (points.length > 2 ? ["line", [points[0], points.at(-1)]] : null),
    boards_with: () => [],
    search: () => [],
    search_boards: ({ query }) =>
      Object.values(boards).flatMap((b) =>
        b.elements
          .filter((e) => (e.text ?? "").toLowerCase().includes(query.toLowerCase()))
          .map((e) => ({ board: b.name, element: e.id, snippet: [[e.text, true]] })),
      ),
    undo: () => (log.push("undo"), restore(past, future)),
    redo: () => (log.push("redo"), restore(future, past)),
    voice_capabilities: () => window.__mockVoiceCaps ?? { native_mic: true, native_system: true, transcribe_backend: "local:mlx_whisper", tag: "voice" },
    voice_start: (a) => (log.push({ cmd: "voice_start", ...a }), null),
    voice_pause: (a) => (log.push({ cmd: "voice_pause", ...a }), null),
    voice_cancel: () => (log.push({ cmd: "voice_cancel" }), null),
    voice_stop: () => {
      log.push({ cmd: "voice_stop" });
      return { path: "assets/voice-20261227-190000.m4a", duration_secs: 75, bytes: 300000, source: "mic+system" };
    },
    transcribe_voice: (a) => {
      log.push({ cmd: "transcribe_voice", ...a });
      return { text: "Алиса: Обсуждаем релиз.\n\nБорис: Готово к пятнице.", backend: "local:mlx_whisper" };
    },
    voice_memos_list: () => ({
      directory: "/Users/me/Library/Group Containers/group.com.apple.VoiceMemos.shared/Recordings",
      permission_denied: false,
      message: null,
      items: [
        { id: "vm-1", title: "Встреча с командой", date: "2026-10-31", time: "14:20", timestamp: 1793456400, duration_secs: 312, bytes: 1450000, file_path: "/tmp/vm1.m4a", imported: false },
        { id: "vm-2", title: "Старая запись", date: "2026-10-30", time: "10:00", timestamp: 1793354400, duration_secs: 60, bytes: 300000, file_path: "/tmp/vm2.m4a", imported: true },
      ],
    }),
    voice_memos_import: ({ items, targetPage }) => {
      log.push({ cmd: "voice_memos_import", count: items.length, targetPage });
      return items.map((i) => ({ id: i.id, title: i.title, page: targetPage ?? i.date, asset_path: "assets/voice-imported.m4a", original_bytes: i.bytes, saved_bytes: 200000, skipped_duplicate: false }));
    },
    voice_inbox_import: () => [],
    "plugin:event|listen": () => 1,
    // The iPad Pencil layer (plugins/ink), when a test asks for it.
    ...(window.__mockNativeInk
      ? {
          "plugin:ink|available": () => ({ pencilOnly: true }),
          "plugin:ink|register_listener": ({ event, handler }) => (((window.__inkListeners ??= {})[event] = handler), null),
          "plugin:ink|remove_listener": () => null,
          "plugin:ink|set_enabled": (a) => (window.__ink.push(["set_enabled", a]), null),
          "plugin:ink|set_tool": (a) => (window.__ink.push(["set_tool", a]), null),
          "plugin:ink|set_camera": (a) => (window.__ink.push(["set_camera", a]), null),
          "plugin:ink|ink_committed": (a) => (window.__ink.push(["ink_committed", a]), null),
        }
      : {}),
    "plugin:event|unlisten": () => null,
  };
  window.__boards = boards;
  window.__ink = [];
  window.__inkEvent = (event, payload) => window.__inkListeners[event].onmessage(payload);
  window.__TAURI_INTERNALS__ = {
    invoke: async (cmd, args) => {
      const h = handlers[cmd];
      if (!h) return Promise.reject("not mocked: " + cmd);
      return h(args ?? {});
    },
    transformCallback: (cb) => { const i = Math.floor(Math.random() * 1e9); window["_" + i] = cb; return i; },
    convertFileSrc: (p) => p,
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
})();
