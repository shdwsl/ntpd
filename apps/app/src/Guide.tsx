// «Справка»: the built-in guides (guides.ts). A ```query fence in one is a live example: it runs
// on the open graph when asked, through the same collection views as a query block. A ```transform
// one is only copied (it would change the graph; its block has the preview). A ```view name=X one
// is a view page's code (and CSS after a `/* css */` line): «Создать страницу» makes it.

import { createResource, createSignal, For, Show } from "solid-js";
import { api, type EditCmd } from "./api";
import { registerCommands } from "./commands";
import { clickLink, enhanceCode, Html } from "./html";
import { render } from "./markdown";
import { copyText } from "./Menu";
import { Collection, type View } from "./Query";
import { GUIDES, guide } from "./guides";
import { exec, graphRoot, navigate, openPage, schema, version } from "./state";

type Lang = "query" | "transform" | "view";
type Part = { text: string } | { lang: Lang; source: string; view: View | null; name: string | null };

/** Text and the live examples between it. */
function parts(md: string): Part[] {
  const out: Part[] = [];
  const re = /^```(query|transform|view)([^\n]*)\n([\s\S]*?)^```[ \t]*$/gm;
  let last = 0;
  for (let m = re.exec(md); m; m = re.exec(md)) {
    out.push({ text: unwrap(md.slice(last, m.index)) });
    out.push({
      lang: m[1] as Lang,
      source: m[3].replace(/\n$/, ""),
      view: (/\bview=(\S+)/.exec(m[2])?.[1] as View | undefined) ?? null,
      name: /\bname=(\S+)/.exec(m[2])?.[1] ?? null,
    });
    last = m.index + m[0].length;
  }
  out.push({ text: unwrap(md.slice(last)) });
  return out;
}

/** The source is wrapped for reading; block text renders a new line as a break. Code fences
 *  (```toml in the text) keep their lines. */
const unwrap = (md: string) =>
  md
    .split(/(^```[^\n]*\n[\s\S]*?^```[ \t]*$)/m)
    .map((part, i) => (i % 2 ? part : part.replace(/([^\n|])\n(?!\n|```|\||#|- )/g, "$1 ")))
    .join("");

export const openGuide = (id?: string) => navigate({ kind: "guide", id });

export function GuideScreen(props: { id?: string }) {
  return (
    <article class="page guide">
      <Show
        when={props.id ? guide(props.id) : undefined}
        fallback={
          <>
            <h1 class="title">Справка</h1>
            <ul class="page-list">
              <For each={GUIDES}>
                {(g) => (
                  <li>
                    <a onClick={() => openGuide(g.id)}>{g.title}</a>
                    <span class="muted"> — {g.summary}</span>
                  </li>
                )}
              </For>
            </ul>
          </>
        }
      >
        {(g) => (
          <>
            <div class="guide-crumbs">
              <a onClick={() => openGuide()}>Справка</a>
            </div>
            <h1 class="title">{g().title}</h1>
            <For each={parts(g().md)}>
              {(p) => ("text" in p ? <Html class="md guide-text" html={render(p.text)} onClick={clickLink} /> : p.lang === "view" ? <ViewExample name={p.name ?? "Представление"} source={p.source} /> : <Example lang={p.lang} source={p.source} view={p.view} />)}
            </For>
          </>
        )}
      </Show>
    </article>
  );
}

/** A view page's code: shown, and made into the page on request (opened if it's there). */
function ViewExample(props: { name: string; source: string }) {
  const [lua, css] = (() => {
    const i = props.source.indexOf("\n/* css */\n");
    return i < 0 ? [props.source, ""] : [props.source.slice(0, i), props.source.slice(i + "\n/* css */\n".length)];
  })();
  const exists = () => Object.values(schema().views).some((v) => v.toLowerCase() === props.name.toLowerCase());
  const create = async () => {
    if (!exists()) {
      const cmds: EditCmd[] = [
        { cmd: "append", page: props.name, content: `\`\`\`lua\n${lua}\n\`\`\`` },
        ...(css ? [{ cmd: "append", page: props.name, content: `\`\`\`css\n${css}\n\`\`\`` } as EditCmd] : []),
        { cmd: "set_page_property", page: props.name, key: "kind", value: "view" },
      ];
      if (!(await exec({ cmd: "batch", cmds }, null))) return;
    }
    openPage(props.name);
  };
  return (
    <div class="guide-example">
      <div class="md" ref={(el) => queueMicrotask(() => enhanceCode(el))} onClick={clickLink}>
        <pre>
          <code>{lua}</code>
        </pre>
        <Show when={css}>
          <pre>
            <code>{css}</code>
          </pre>
        </Show>
      </div>
      <div class="guide-actions">
        <button class="view-button" title={`Страница «${props.name}» с kind: view и этим кодом`} onClick={() => void create()}>
          {exists() ? `Открыть «${props.name}»` : `Создать страницу «${props.name}»`}
        </button>
      </div>
    </div>
  );
}

function Example(props: { lang: "query" | "transform"; source: string; view: View | null }) {
  const [run, setRun] = createSignal(false);
  const [view, setView] = createSignal(props.view);
  const [result] = createResource(
    () => run() && ([props.source, view(), version()] as const),
    ([source, v]) => api.querySource(source, v),
  );
  const [copied, setCopied] = createSignal(false);
  const copy = async () => {
    const opts = view() ? ` view=${view()}` : "";
    await copyText(`\`\`\`${props.lang}${opts}\n${props.source}\n\`\`\``);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div class="guide-example">
      <div class="md">
        <pre>
          <code>{props.source}</code>
        </pre>
      </div>
      <div class="guide-actions">
        <Show when={props.lang === "query"}>
          <button class="view-button" classList={{ active: run() }} onClick={() => setRun(!run())}>
            {run() ? "Скрыть результат" : "Выполнить"}
          </button>
        </Show>
        <button
          class="view-button"
          title={props.lang === "query" ? "Блок-запрос: вставьте его в любую страницу" : "Блок-трансформация: вставьте его в страницу, затем «Предпросмотр»"}
          onClick={() => void copy()}
        >
          {copied() ? "Скопировано" : "Копировать"}
        </button>
      </div>
      <Show when={run()}>
        <Collection title="Результат" result={result()?.result} custom={result()?.custom ?? null} source={props.source} view={view()} onView={(v) => setView(v)} />
      </Show>
    </div>
  );
}

const graphOpen = () => !!graphRoot();
registerCommands([
  { id: "help.open", context: "global", title: "Справка", enabled: graphOpen, run: () => openGuide() },
  ...GUIDES.map((g) => ({ id: `help.${g.id}`, context: "global" as const, title: `Справка: ${g.title.toLowerCase()}`, enabled: graphOpen, run: () => openGuide(g.id) })),
]);
