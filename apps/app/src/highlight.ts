// Lightweight zero-dependency syntax highlighting and fenced code block helpers.
// Used both for rendered Markdown (`markdown.ts`) and live code editing (`Block.tsx`).
// Tokenization never adds or removes characters from the source text, so `textContent`
// stays identical and a transparent `<textarea>` overlays the highlighted `<pre>` 1:1.

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export interface CodeFence {
  lang: string;
  /** Start of the opening fence line (``` or ~~~). */
  openStart: number;
  /** End of the opening fence line (index of `\n`, or `text.length` if single-line). */
  openEnd: number;
  /** Start of the code body (after `\n` of the opening fence line). */
  bodyStart: number;
  /** End of the code body (index of `\n` before closing fence, or `text.length` if unclosed). */
  bodyEnd: number;
  /** End of the closing fence line (or `text.length` if unclosed). */
  closeEnd: number;
  closed: boolean;
}

/** Finds all fenced code blocks (``` or ~~~) in `text`. */
export function findCodeFences(text: string): CodeFence[] {
  const fences: CodeFence[] = [];
  let i = 0;
  let open: { marker: string; len: number; lang: string; openStart: number; openEnd: number; bodyStart: number } | null = null;

  while (i <= text.length) {
    const nl = text.indexOf("\n", i);
    const lineEnd = nl === -1 ? text.length : nl;
    const line = text.slice(i, lineEnd);

    if (!open) {
      const m = /^[ \t]*(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (m) {
        const marker = m[1][0];
        const info = m[2].trim();
        // Backtick info strings cannot contain backticks (CommonMark).
        if (!(marker === "`" && info.includes("`"))) {
          const lang = info.split(/\s+/)[0]?.toLowerCase() ?? "";
          open = {
            marker,
            len: m[1].length,
            lang,
            openStart: i,
            openEnd: lineEnd,
            bodyStart: nl === -1 ? text.length : nl + 1,
          };
        }
      }
    } else {
      const closeRe = open.marker === "`"
        ? new RegExp(`^[ \\t]*\`{${open.len},}[ \\t]*$`)
        : new RegExp(`^[ \\t]*~{${open.len},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fences.push({
          lang: open.lang,
          openStart: open.openStart,
          openEnd: open.openEnd,
          bodyStart: open.bodyStart,
          bodyEnd: i > open.bodyStart ? i - 1 : open.bodyStart,
          closeEnd: lineEnd,
          closed: true,
        });
        open = null;
      }
    }

    if (nl === -1) break;
    i = nl + 1;
  }

  if (open) {
    fences.push({
      lang: open.lang,
      openStart: open.openStart,
      openEnd: open.openEnd,
      bodyStart: open.bodyStart,
      bodyEnd: text.length,
      closeEnd: text.length,
      closed: false,
    });
  }

  return fences;
}

/** Whether `text` contains at least one fenced code block. */
export const hasCodeFence = (text: string): boolean => findCodeFences(text).length > 0;

/**
 * Returns the fence containing `pos` for Enter/paste (from the opening fence line
 * through the end of the body, before the closing fence line).
 * Placing the caret on or after the closing fence line returns `null`, so Enter
 * at the end of a code block still splits into a new block below.
 */
export function fenceForEnter(text: string, pos: number): CodeFence | null {
  for (const f of findCodeFences(text)) {
    const start = f.openStart + 3;
    const end = f.closed ? f.bodyEnd : f.closeEnd;
    if (pos >= start && pos <= end) return f;
  }
  return null;
}

/**
 * Returns the fence containing `pos` for Tab/Shift+Tab code indentation
 * (strictly inside the fence body, after the opening fence line and before the closing fence).
 */
export function fenceForIndent(text: string, pos: number): CodeFence | null {
  for (const f of findCodeFences(text)) {
    const end = f.closed ? f.bodyEnd : f.closeEnd;
    if (pos >= f.bodyStart && pos <= end && f.bodyStart > f.openEnd) return f;
  }
  return null;
}

/** Computes indentation for a new line pressed via Enter inside a code fence. */
export function codeNewlineIndent(text: string, caret: number, fence: CodeFence): string {
  // On the opening ```lang line: start the first code line at column 0.
  if (caret <= fence.openEnd) return "";
  const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
  const lineBefore = text.slice(lineStart, caret);
  const base = /^[ \t]*/.exec(lineBefore)?.[0] ?? "";
  const trimmed = lineBefore.trimEnd();
  // Add one indent level after block-opening tokens.
  const opensBlock =
    /[{([\:]$/.test(trimmed) ||
    /\b(?:then|do|else|repeat)\s*$/.test(trimmed) ||
    /\bfunction\b[^)]*\)\s*$/.test(trimmed);
  return opensBlock ? base + "  " : base;
}

/** Indents or outdents selected lines inside a code editor by 2 spaces. */
export function indentLines(
  text: string,
  selStart: number,
  selEnd: number,
  outdent: boolean,
): { text: string; start: number; end: number } {
  if (!outdent && selStart === selEnd) {
    return {
      text: text.slice(0, selStart) + "  " + text.slice(selEnd),
      start: selStart + 2,
      end: selStart + 2,
    };
  }
  const lineStart = text.lastIndexOf("\n", selStart - 1) + 1;
  // When selection ends at the very start of a line, don't touch that trailing line.
  const effectiveEnd = selEnd > selStart && text[selEnd - 1] === "\n" ? selEnd - 1 : selEnd;
  const nlAfter = text.indexOf("\n", effectiveEnd);
  const lineEnd = nlAfter === -1 ? text.length : nlAfter;

  const lines = text.slice(lineStart, lineEnd).split("\n");
  let firstDelta = 0;
  let totalDelta = 0;
  const updated = lines.map((line, idx) => {
    if (!outdent) {
      if (idx === 0) firstDelta = 2;
      totalDelta += 2;
      return "  " + line;
    }
    let remove = 0;
    if (line.startsWith("  ")) remove = 2;
    else if (line.startsWith("\t") || line.startsWith(" ")) remove = 1;
    if (idx === 0) firstDelta = -remove;
    totalDelta -= remove;
    return line.slice(remove);
  });

  const nextText = text.slice(0, lineStart) + updated.join("\n") + text.slice(lineEnd);
  const nextStart = Math.max(lineStart, selStart + firstDelta);
  const nextEnd = Math.max(nextStart, selEnd + totalDelta);
  return { text: nextText, start: nextStart, end: nextEnd };
}

// --- Syntax highlighting ---

type Rule = [RegExp, string];

const LUA_RULES: Rule[] = [
  [/--\[\[[\s\S]*?(?:\]\]|$)|--[^\n]*/, "tok-com"],
  [/\[\[[\s\S]*?(?:\]\]|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/, "tok-str"],
  [/\b(?:and|break|do|else|elseif|end|for|function|goto|if|in|local|not|or|repeat|return|then|until|while)\b/, "tok-kw"],
  [/\b(?:true|false|nil)\b/, "tok-lit"],
  [/\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/, "tok-num"],
  [/\b[A-Za-z_]\w*(?=\s*(?:\(|\{))/, "tok-fn"],
];

const CSS_RULES: Rule[] = [
  [/\/\*[\s\S]*?(?:\*\/|$)/, "tok-com"],
  [/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/, "tok-str"],
  [/@[a-zA-Z-]+/, "tok-kw"],
  [/#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|dvh|dvw|s|ms|deg|fr|ch)?\b/, "tok-num"],
  [/--[a-zA-Z0-9_-]+/, "tok-prop"],
  [/[a-zA-Z-]+(?=\s*:)/, "tok-prop"],
  [/[.#][a-zA-Z_][a-zA-Z0-9_-]*/, "tok-tag"],
  [/\b[a-zA-Z_-]+(?=\()/, "tok-fn"],
];

const JS_RULES: Rule[] = [
  [/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/, "tok-com"],
  [/`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/, "tok-str"],
  [/\b(?:async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|finally|for|from|function|if|implements|import|in|instanceof|interface|let|new|of|private|protected|public|readonly|return|static|super|switch|this|throw|try|type|typeof|var|void|while|with|yield)\b/, "tok-kw"],
  [/\b(?:true|false|null|undefined|NaN|Infinity)\b/, "tok-lit"],
  [/\b(?:0x[0-9a-fA-F]+|0b[01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?n?)\b/, "tok-num"],
  [/\b[A-Za-z_$][\w$]*(?=\s*\()/, "tok-fn"],
];

const RUST_RULES: Rule[] = [
  [/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/, "tok-com"],
  [/r#*"[\s\S]*?"#*|\b[bc]?"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])'/, "tok-str"],
  [/#!?\[[^\]]*\]/, "tok-prop"],
  [/\b(?:as|async|await|break|const|continue|crate|dyn|else|enum|extern|fn|for|if|impl|in|let|loop|match|mod|move|mut|pub|ref|return|self|Self|static|struct|super|trait|type|unsafe|use|where|while)\b/, "tok-kw"],
  [/\b(?:true|false|Some|None|Ok|Err)\b/, "tok-lit"],
  [/\b(?:0x[0-9a-fA-F_]+|0b[01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?(?:[ui](?:8|16|32|64|128|size)|f(?:32|64))?)\b/, "tok-num"],
  [/\b[A-Za-z_]\w*!?(?=\s*\()/, "tok-fn"],
];

const PYTHON_RULES: Rule[] = [
  [/#[^\n]*/, "tok-com"],
  [/"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|[fFrRbBuU]?"(?:\\.|[^"\\\n])*"|[fFrRbBuU]?'(?:\\.|[^'\\\n])*'/, "tok-str"],
  [/@[A-Za-z_][\w.]*/, "tok-prop"],
  [/\b(?:and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|match|case|nonlocal|not|or|pass|raise|return|try|while|with|yield)\b/, "tok-kw"],
  [/\b(?:True|False|None)\b/, "tok-lit"],
  [/\b(?:0x[0-9a-fA-F_]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/, "tok-num"],
  [/\b[A-Za-z_]\w*(?=\s*\()/, "tok-fn"],
];

const SHELL_RULES: Rule[] = [
  [/#[^\n]*/, "tok-com"],
  [/"(?:\\.|[^"\\])*"|'[^']*'/, "tok-str"],
  [/\$\{[^}]+\}|\$[A-Za-z_]\w*|\$[0-9?@*#!-]/, "tok-prop"],
  [/\b(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|in|function|return|exit|export|local|readonly|unset|shift|break|continue)\b/, "tok-kw"],
  [/\b(?:true|false)\b/, "tok-lit"],
  [/\b\d+\b/, "tok-num"],
];

const JSON_RULES: Rule[] = [
  [/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/, "tok-com"],
  [/"(?:\\.|[^"\\\n])*"(?=\s*:)/, "tok-prop"],
  [/"(?:\\.|[^"\\\n])*"/, "tok-str"],
  [/\b(?:true|false|null)\b/, "tok-lit"],
  [/-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/, "tok-num"],
];

const CONFIG_RULES: Rule[] = [
  [/#[^\n]*/, "tok-com"],
  [/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/, "tok-str"],
  [/^\s*\[+[^\]\n]+\]+/m, "tok-tag"],
  [/[A-Za-z0-9_.-]+(?=\s*[:=])/, "tok-prop"],
  [/\b(?:true|false|null|yes|no)\b/i, "tok-lit"],
  [/\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?)?\b|-?\b\d+(?:\.\d+)?\b/, "tok-num"],
];

const SQL_RULES: Rule[] = [
  [/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/, "tok-com"],
  [/'(?:''|[^'])*'|"(?:\\.|[^"\\\n])*"/, "tok-str"],
  [/\b(?:SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|ON|GROUP|BY|ORDER|ASC|DESC|LIMIT|OFFSET|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|ALTER|DROP|TABLE|INDEX|VIEW|AS|AND|OR|NOT|IN|IS|EXISTS|DISTINCT|CASE|WHEN|THEN|ELSE|END|HAVING|UNION|ALL|WITH)\b/i, "tok-kw"],
  [/\b(?:TRUE|FALSE|NULL)\b/i, "tok-lit"],
  [/\b\d+(?:\.\d+)?\b/, "tok-num"],
];

const HTML_RULES: Rule[] = [
  [/<!--[\s\S]*?(?:-->|$)/, "tok-com"],
  [/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/, "tok-str"],
  [/<\/?[A-Za-z][A-Za-z0-9:-]*|\/?>/, "tok-tag"],
  [/\b[A-Za-z_:][A-Za-z0-9_.:-]*(?=\s*=)/, "tok-prop"],
];

const CLANG_RULES: Rule[] = [
  [/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/, "tok-com"],
  [/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/, "tok-str"],
  [/\b(?:auto|bool|break|case|catch|char|class|const|continue|default|defer|do|double|else|enum|extern|float|for|func|go|goto|if|import|inline|int|interface|long|map|namespace|new|package|private|protected|public|range|return|select|short|signed|sizeof|static|struct|switch|template|this|throw|try|type|typedef|typename|unsigned|using|var|virtual|void|volatile|while)\b/, "tok-kw"],
  [/\b(?:true|false|null|nullptr|nil|NULL)\b/, "tok-lit"],
  [/\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/, "tok-num"],
  [/\b[A-Za-z_]\w*(?=\s*\()/, "tok-fn"],
];

const GENERIC_RULES: Rule[] = [
  [/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|#[^\n]*/, "tok-com"],
  [/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/, "tok-str"],
  [/\b(?:return|function|local|const|let|var|if|else|for|while|do|end|then|in|import|export|from|class|def|fn|pub|struct|type|switch|case|break|continue|try|catch|throw|async|await)\b/, "tok-kw"],
  [/\b(?:true|false|null|nil|None|undefined)\b/, "tok-lit"],
  [/\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b/, "tok-num"],
  [/\b[A-Za-z_]\w*(?=\s*\()/, "tok-fn"],
];

const compiledCache = new Map<Rule[], { re: RegExp; classes: string[] }>();

function rulesFor(lang?: string): Rule[] {
  const l = (lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  switch (l) {
    case "lua":
    case "query":
    case "transform":
    case "view":
      return LUA_RULES;
    case "css":
    case "scss":
    case "less":
      return CSS_RULES;
    case "js":
    case "javascript":
    case "jsx":
    case "ts":
    case "typescript":
    case "tsx":
    case "mjs":
    case "cjs":
      return JS_RULES;
    case "rs":
    case "rust":
      return RUST_RULES;
    case "py":
    case "python":
      return PYTHON_RULES;
    case "sh":
    case "bash":
    case "zsh":
    case "shell":
      return SHELL_RULES;
    case "json":
    case "jsonc":
      return JSON_RULES;
    case "yaml":
    case "yml":
    case "toml":
    case "ini":
      return CONFIG_RULES;
    case "sql":
      return SQL_RULES;
    case "html":
    case "xml":
    case "svg":
      return HTML_RULES;
    case "c":
    case "cpp":
    case "cc":
    case "cxx":
    case "h":
    case "hpp":
    case "go":
    case "java":
    case "cs":
    case "csharp":
    case "swift":
    case "kotlin":
      return CLANG_RULES;
    default:
      return GENERIC_RULES;
  }
}

function compile(rules: Rule[]): { re: RegExp; classes: string[] } {
  let cached = compiledCache.get(rules);
  if (!cached) {
    const combined = rules.map(([r]) => `(${r.source})`).join("|");
    const hasIgnoreCase = rules.some(([r]) => r.flags.includes("i"));
    cached = {
      re: new RegExp(combined, hasIgnoreCase ? "gim" : "gm"),
      classes: rules.map(([, cls]) => cls),
    };
    compiledCache.set(rules, cached);
  }
  return cached;
}

/** Highlights a code string into HTML spans without altering a single character of text. */
export function highlightCode(code: string, lang?: string): string {
  if (!code) return "";
  const { re, classes } = compile(rulesFor(lang));
  re.lastIndex = 0;
  let out = "";
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > pos) out += esc(code.slice(pos, m.index));
    let cls = "";
    for (let i = 0; i < classes.length; i++) {
      if (m[i + 1] !== undefined) {
        cls = classes[i];
        break;
      }
    }
    const matched = m[0];
    if (!matched) {
      re.lastIndex++;
      continue;
    }
    out += cls ? `<span class="${cls}">${esc(matched)}</span>` : esc(matched);
    pos = m.index + matched.length;
  }
  if (pos < code.length) out += esc(code.slice(pos));
  return out;
}

/**
 * Highlights a whole block's text for the live editor backdrop:
 * fenced regions are syntax-highlighted by their language, fence markers are dimmed,
 * and text outside fences is escaped as-is.
 */
export function highlightBlockCode(text: string): string {
  const fences = findCodeFences(text);
  if (!fences.length) return esc(text);
  let out = "";
  let pos = 0;
  for (const f of fences) {
    if (f.openStart > pos) out += esc(text.slice(pos, f.openStart));
    // Opening fence line (e.g. ```lua)
    out += `<span class="tok-fence">${esc(text.slice(f.openStart, f.openEnd))}</span>`;
    if (f.bodyStart > f.openEnd) {
      out += esc(text.slice(f.openEnd, f.bodyStart));
    }
    if (f.bodyEnd > f.bodyStart) {
      out += highlightCode(text.slice(f.bodyStart, f.bodyEnd), f.lang);
    }
    if (f.closed) {
      const closeLineStart = f.bodyEnd < f.closeEnd ? (text[f.bodyEnd] === "\n" ? f.bodyEnd + 1 : f.bodyEnd) : f.closeEnd;
      if (closeLineStart > f.bodyEnd) out += esc(text.slice(f.bodyEnd, closeLineStart));
      out += `<span class="tok-fence">${esc(text.slice(closeLineStart, f.closeEnd))}</span>`;
    }
    pos = f.closeEnd;
  }
  if (pos < text.length) out += esc(text.slice(pos));
  return out;
}
