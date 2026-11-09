// «Справка»: the built-in guides (guides.ts). A ```query fence in one is a live example: it runs
// on the open graph when asked, through the same collection views as a query block. A ```transform
// one is only copied (it would change the graph; its block has the preview).

import { createResource, createSignal, For, Show } from "solid-js";
import { api } from "./api";
import { registerCommands } from "./commands";
import { clickLink, Html } from "./html";
import { render } from "./markdown";
import { copyText } from "./Menu";
import { Collection, type View } from "./Query";
import { GUIDES, guide } from "./guides";
import { graphRoot, navigate, version } from "./state";

type Part = { text: string } | { lang: "query" | "transform"; source: string; view: View | null };

/** Text and the live examples between it. */
function parts(md: string): Part[] {
  const out: Part[] = [];
  const re = /^```(query|transform)([^\n]*)\n([\s\S]*?)^```[ \t]*$/gm;
  let last = 0;
  for (let m = re.exec(md); m; m = re.exec(md)) {
    out.push({ text: unwrap(md.slice(last, m.index)) });
    out.push({ lang: m[1] as "query" | "transform", source: m[3].replace(/\n$/, ""), view: (/\bview=(\S+)/.exec(m[2])?.[1] as View | undefined) ?? null });
    last = m.index + m[0].length;
  }
  out.push({ text: unwrap(md.slice(last)) });
  return out;
}

/** The source is wrapped for reading; block text renders a new line as a break. */
const unwrap = (md: string) => md.replace(/([^\n|])\n(?!\n|```|\||#|- )/g, "$1 ");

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
              {(p) => ("text" in p ? <Html class="md guide-text" html={render(p.text)} onClick={clickLink} /> : <Example lang={p.lang} source={p.source} view={p.view} />)}
            </For>
          </>
        )}
      </Show>
    </article>
  );
}

function Example(props: { lang: "query" | "transform"; source: string; view: View | null }) {
  const [run, setRun] = createSignal(false);
  const [view, setView] = createSignal(props.view);
  const [result] = createResource(
    () => run() && ([props.source, version()] as const),
    ([source]) => api.runQuery(source),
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
        <Collection title="Результат" result={result()} view={view()} onView={(v) => setView(v)} />
      </Show>
    </div>
  );
}

const graphOpen = () => !!graphRoot();
registerCommands([
  { id: "help.open", context: "global", title: "Справка", enabled: graphOpen, run: () => openGuide() },
  ...GUIDES.map((g) => ({ id: `help.${g.id}`, context: "global" as const, title: `Справка: ${g.title.toLowerCase()}`, enabled: graphOpen, run: () => openGuide(g.id) })),
]);
