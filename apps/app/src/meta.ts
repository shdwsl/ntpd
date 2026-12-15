// The fields a definition page has in its frontmatter (§5) as properties with specs of their own,
// so its properties box offers them: `show` and `type` are picked from a list, empty ones are
// there to fill in, and adding a key suggests them first.

import type { PropSpec, PropType } from "./api";
import { tr } from "./i18n";

const spec = (key: string, ty: PropType, description: string, values: string[] = [], show: PropSpec["show"] = "always"): PropSpec => ({
  key,
  type: ty,
  values: values.map((name) => ({ name, color: null, category: null })),
  min: null,
  max: null,
  display: null,
  to: null,
  many: false,
  workflow: false,
  cycle: [],
  task: true,
  description,
  source: "ntpd",
  builtin: true,
  show,
});

const TYPES = ["text", "number", "enum", "date", "ref", "image", "url", "bool"];

/** A property page (`kind: property`): its definition, field by field. */
const propertySpecs = (): PropSpec[] => [
  spec("type", "enum", tr("Value type", "Тип значения"), TYPES),
  spec(
    "show",
    "enum",
    tr(
      "When to show on objects: always — even when empty; filled — only when set; hidden — until expanded on the block",
      "Когда показывать у объектов: always — всегда, даже пустое; filled — только заполненное; hidden — скрыто, пока не раскрыть на блоке",
    ),
    ["always", "filled", "hidden"],
  ),
  spec("description", "text", tr("Property tooltip", "Подсказка у свойства")),
  spec("many", "bool", tr("Multiple comma-separated values", "Несколько значений через запятую"), [], "filled"),
  spec("key", "text", tr("Key in blocks (`key::`) if different from page name", "Ключ в блоках (`ключ::`), если отличается от имени страницы"), [], "filled"),
  spec("display", "enum", tr("Number display", "Вид числа"), ["stars", "progress"], "filled"),
  spec("min", "number", tr("Minimum value", "Наименьшее число"), [], "filled"),
  spec("max", "number", tr("Maximum value", "Наибольшее число"), [], "filled"),
  spec("to", "text", tr("For ref: target object type", "Для ref: тип объектов, на которые ссылается"), [], "filled"),
];

/** Any page: what `kind` makes it. */
const kindSpec = (): PropSpec =>
  spec(
    "kind",
    "enum",
    tr("type — object type, property — property definition, view — custom view", "type — тип объектов, property — определение свойства, view — представление"),
    ["type", "property", "view"],
    "filled",
  );

/** Specs of a page's own frontmatter fields, by its `kind`. */
export function metaSpecs(frontmatter: [string, string][]): PropSpec[] {
  const kind = frontmatter.find(([k]) => k === "kind")?.[1]?.trim();
  if (kind === "property") return [kindSpec(), ...propertySpecs()];
  // Every page may get a `kind` (that's how a tag becomes a type): its values are picked from the list.
  return [kindSpec()];
}

/** Keys of `metaSpecs` suggested only once typed: a page without `kind` gets it offered for `k…`,
 * not as the first suggestion on every page. */
export function metaQuietKeys(frontmatter: [string, string][]): string[] {
  return frontmatter.some(([k]) => k === "kind") ? [] : ["kind"];
}
