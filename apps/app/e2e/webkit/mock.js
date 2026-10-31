// In-memory stand-in for the Tauri core, enough for the board screen.
(() => {
  const boards = {};
  const log = (window.__cmds = []);
  const task = { key: "status", type: "enum", values: [], min: null, max: null, display: null, to: null, many: false, workflow: true, cycle: [], task: true, description: null, source: "Task" };
  const pages = { Dune: { name: "Dune", kind: "page", exists: true, types: ["Book"], properties: [], blocks: [{ key: 1, id: null, content: "Herbert, **1965**", properties: [], children: [{ key: 2, id: null, content: "[[Arrakis]]", properties: [], children: [], types: [] }], types: [] }] } };
  let n = 0;
  const id = () => "m" + String(++n).padStart(5, "0");
  const out = (extra = {}) => ({ focus: null, changed: [], removed: [], block_id: null, elements: [], boards: [], removed_boards: [], ...extra });
  function edit(c) {
    log.push(JSON.parse(JSON.stringify(c)));
    const b = boards[(c.board ?? c.name ?? "").toLowerCase()];
    switch (c.cmd) {
      case "create_board":
        boards[c.name.toLowerCase()] = { name: c.name, elements: [] };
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
      case "remove_elements": {
        const gone = new Set(c.ids);
        b.elements = b.elements.filter((e) => !gone.has(e.id) && !gone.has(e.from) && !gone.has(e.to));
        return out({ boards: [b.name] });
      }
    }
    return out();
  }
  const handlers = {
    open_graph: () => ({ root: "/tmp/graph", warnings: [] }),
    system_appearance: () => ({ dark: null, accent: null }),
    pages: () => [],
    schema: () => ({ types: {}, properties: {}, task, warnings: [] }),
    journal_name: () => "2026-10-31",
    page: ({ name }) => pages[name] ?? { name, kind: "page", exists: false, blocks: [], types: [], properties: [] },
    backlinks: () => [],
    recent_graphs: () => [],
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
      return JSON.parse(JSON.stringify({ name: b.name, elements: b.elements, pages: ps, blocks: {}, queries }));
    },
    edit: ({ cmd }) => edit(cmd),
    boards_with: () => [],
    search: () => [],
    search_boards: ({ query }) =>
      Object.values(boards).flatMap((b) =>
        b.elements
          .filter((e) => (e.text ?? "").toLowerCase().includes(query.toLowerCase()))
          .map((e) => ({ board: b.name, element: e.id, snippet: [[e.text, true]] })),
      ),
    undo: () => (log.push("undo"), out()),
    redo: () => (log.push("redo"), out()),
    "plugin:event|listen": () => 1,
    "plugin:event|unlisten": () => null,
  };
  window.__boards = boards;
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
