// Transformation blocks (ARCHITECTURE §8): a Lua script that edits the graph. Nothing changes
// until the preview has been looked at: «Предпросмотр» lists every change as a diff, «Применить»
// makes them as one undo step (and only if the script still gives exactly what was shown).

import { createSignal, For, Show } from "solid-js";
import type { BlockView, ChangeView, TransformPreview } from "./api";
import { shortcut } from "./platform";
import { applyTransform, openPage, previewTransform } from "./state";

export const isTransform = (content: string) => /^```transform(\s|$)/.test(content);

const KIND_NAMES: Record<ChangeView["kind"], string> = {
  edit: "изменение",
  delete: "удаление",
  add: "новый блок",
  page: "свойство страницы",
  create: "новая страница",
  rename: "переименование",
};

/** The script: the fence's body. */
const sourceOf = (content: string) => content.split("\n").slice(1).join("\n").replace(/\n?```\s*$/, "");

export function TransformBlock(props: { block: BlockView; onEdit: () => void }) {
  const [preview, setPreview] = createSignal<TransformPreview | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [done, setDone] = createSignal<string | null>(null);

  const look = async () => {
    setBusy(true);
    setDone(null);
    setPreview(await previewTransform(props.block.key));
    setBusy(false);
  };
  const apply = async () => {
    const p = preview();
    if (!p) return;
    setBusy(true);
    const out = await applyTransform(props.block.key, p.token);
    setBusy(false);
    if (out) {
      setPreview(null);
      setDone(`Применено изменений: ${p.changes.length}. ${shortcut("Z")} отменит всё сразу.`);
    }
  };

  return (
    <div class="query transform" onClick={(e) => e.stopPropagation()}>
      <div class="query-head">
        <span class="query-title editable" title="Нажмите, чтобы изменить скрипт" onClick={() => props.onEdit()}>
          Трансформация
        </span>
        <span class="spacer" />
        <Show when={preview()?.changes.length}>
          <button class="view-button primary" disabled={busy()} onClick={apply}>
            Применить ({preview()!.changes.length})
          </button>
        </Show>
        <Show when={preview()}>
          <button class="view-button" disabled={busy()} onClick={() => setPreview(null)}>
            Закрыть
          </button>
        </Show>
        <button class="view-button" classList={{ active: !preview() }} disabled={busy()} onClick={look}>
          {preview() ? "Обновить" : "Предпросмотр"}
        </button>
      </div>
      <pre class="transform-source">{sourceOf(props.block.content)}</pre>
      <Show when={done()}>
        <div class="transform-done">{done()}</div>
      </Show>
      <Show when={preview()}>
        {(p) => (
          <div class="transform-preview">
            <Show when={p().error}>
              <pre class="query-error">{p().error}</pre>
            </Show>
            <Show when={p().message}>
              <div class="transform-message">{p().message}</div>
            </Show>
            <Show when={!p().error && !p().changes.length}>
              <div class="query-empty">Скрипт ничего не меняет.</div>
            </Show>
            <For each={p().changes}>{(c) => <Change change={c} />}</For>
          </div>
        )}
      </Show>
    </div>
  );
}

function Change(props: { change: ChangeView }) {
  return (
    <div class={`change change-${props.change.kind}`}>
      <div class="change-head">
        <span class="change-kind">{KIND_NAMES[props.change.kind]}</span>
        <a class="ref" onClick={() => openPage(props.change.page)}>
          {props.change.page}
        </a>
      </div>
      <pre class="diff">
        <For each={diff(props.change.before, props.change.after)}>
          {([op, line]) => <div class={`diff-${op === "+" ? "add" : op === "-" ? "del" : "same"}`}>{`${op} ${line}`}</div>}
        </For>
      </pre>
    </div>
  );
}

/** Line diff (longest common subsequence): unchanged lines with " ", removed "-", added "+". */
export function diff(before: string, after: string): [" " | "-" | "+", string][] {
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: [" " | "-" | "+", string][] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) out.push([" ", a[i++]]), j++;
    else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) out.push(["+", b[j++]]);
    else out.push(["-", a[i++]]);
  }
  return out;
}
