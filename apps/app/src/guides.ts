// Built-in guides («Справка»): what isn't seen from the UI alone, shipped with the app, not in the
// graph. Markdown; a ```query fence is a live example (Guide.tsx runs it on the graph). Add a
// guide here and it is in the list, the palette and the left panel's «Справка».

export interface Guide {
  id: string;
  title: string;
  summary: string;
  md: string;
}

const QUERIES = `
Запрос — блок \`\` \`\`\`query \`\` с кодом на Lua. Он собирает страницы и блоки графа и показывает их таблицей,
списком, канбаном или галереей. Создать: \`/Запрос\` в блоке. Результат пересчитывается при каждом
изменении графа. Клик по «Запрос» над результатом открывает код.

Примеры ниже живые: «Выполнить» показывает, что они дают на вашем графе, «Копировать» — блок,
который можно вставить в любую страницу.

## Подсказки в коде

Внутри \`\` \`\`\`query \`\` редактор подсказывает: функции (\`obj\` → \`objects("")\`), методы после \`:\`,
типы в \`objects("…")\`, ключи в \`where{ … }\` и \`sort("…")\`, значения свойств и статусы в
кавычках, операторы (\`{ gte = … }\`), даты (\`today\`, \`-7d\`). ↑↓ выбирают, Tab или Enter
вставляют; Esc закрывает.

## Источники

| Функция | Что даёт |
|---|---|
| \`tasks()\` | блоки с маркером задачи: TODO, DOING, DONE… |
| \`objects("Book")\` | объекты типа, с подтипами; \`objects("Book", { exact = true })\` — без них |
| \`pages()\` / \`blocks()\` | все страницы / все блоки |
| \`search("текст")\` | полнотекстовый поиск |
| \`page("Имя")\` | одна страница |
| \`from(x)\` | начать с объекта или списка: \`from(this)\`, \`from(page("Orwell"))\` |
| \`this\` | блок, в котором стоит запрос (в справке его нет) |

\`\`\`query
return tasks():where{ category = "active" }
\`\`\`

## Поля объекта

У каждого объекта есть \`name\` (название; у блока — первая строка без маркера), \`page\`,
\`tags\`, \`types\`, \`kind\` (\`page\` или \`block\`). У блока ещё \`content\` (весь текст), \`id\`,
у задачи — \`status\` (маркер: \`TODO\`, \`DOING\`…) и \`category\` (\`todo\`, \`active\`, \`done\`,
\`canceled\` — не зависит от названий статусов). У страницы — \`journal\`. Плюс все свойства:
\`priority:: high\` у блока или \`rating: 5\` во frontmatter страницы — это \`priority\` и \`rating\`.

## Фильтр: where

Ключи в одной таблице объединяются через И. Значение — равенство (без учёта регистра); таблица —
операторы.

\`\`\`query
return tasks():where{ category = "todo", priority = "high" }
\`\`\`

| Оператор | Условие |
|---|---|
| \`eq\`, \`ne\` | равно, не равно |
| \`gt\`, \`gte\`, \`lt\`, \`lte\` | больше / меньше (числа, даты, текст) |
| \`any = { "a", "b" }\` | одно из |
| \`has = "x"\` | список содержит (теги, значения через запятую) |
| \`contains = "x"\` | текст содержит |
| \`exists = true\` | заполнено (\`false\` — пусто) |
| \`after\`, \`before\`, \`on\` | даты |

\`\`\`query
return blocks():where{ content = { contains = "http" } }:limit(20)
\`\`\`

Теги: \`where{ tags = { has = "идея" } }\`.

Специальный ключ \`type\` — тип с подтипами: \`where{ type = "Book" }\`.
Путь через ссылку — \`["author.country"] = "UK"\` (до трёх шагов): значение \`author\` — страница,
у неё берётся \`country\`.

**ИЛИ и НЕ:**

\`\`\`query
return tasks()
  :where(any{ { status = "DOING" }, { priority = "high" } })
  :where(none{ { category = "done" } })
\`\`\`

## Даты

Значения — \`2026-10-30\` или \`[[2026-10-30]]\` (так их пишут \`/Срок\` и \`/Запланировано\`),
сравниваются по дням. Относительные: \`today\`, \`yesterday\`, \`tomorrow\`, \`-7d\`, \`+2w\`, \`-1m\`,
\`+1y\`, \`start_of_week\`, \`start_of_month\`, \`start_of_year\`.

\`\`\`query
return tasks():where{ category = "todo", deadline = { before = "+7d" } }:sort("deadline")
\`\`\`

## Сортировка и лимит

\`:sort("поле")\`, \`"-поле"\` — по убыванию, можно несколько: \`:sort("page", "-name")\`.
\`:limit(10)\` — первые десять.

\`\`\`query
return pages():where{ journal = true }:sort("-name"):limit(7)
\`\`\`

## Группы и канбан

\`:group("поле")\` даёт колонки канбана; карточку можно перетащить в другую колонку — поменяется
статус или свойство.

\`\`\`query
return tasks():where{ category = { ne = "canceled" } }:group("status")
\`\`\`

## Обход графа

\`:children()\` — вложенные блоки, \`:parent()\` — родители, \`:refs()\` — на кого ссылаются,
\`:backlinks()\` — кто ссылается. Каждый объект в результате один раз.

\`\`\`query
return tasks():where{ category = "active" }:parent()
\`\`\`

\`from(page("Имя")):backlinks()\` — всё, что ссылается на страницу.

В блоке-запросе \`from(this):parent():children()\` — соседи запроса.

## Свои условия: filter и map

\`where\`, \`sort\`, \`limit\` — декларативные. Для остального — функция на Lua:

\`\`\`query
return blocks():filter(function(b) return #b.name > 120 end)
\`\`\`

\`:map(f)\` — список того, что вернула функция, показывается строками:

\`\`\`query
return tasks():where{ category = "todo" }:limit(10):map(function(t) return t.page .. " — " .. t.name end)
\`\`\`

\`:each(f)\` вызывает функцию для каждого (в трансформациях), \`:first()\` — первый объект,
\`:collect()\` — список; \`for b in запрос do … end\` — цикл.

## Числа и текст

\`:count()\`, \`:sum("поле")\`, \`:avg\`, \`:min\`, \`:max\` дают число. Если запрос вернул строку,
она показывается как есть:

\`\`\`query
local done = tasks():where{ category = "done" }:count()
local all = tasks():count()
return string.format("Сделано %d из %d", done, all)
\`\`\`

## Вид результата

Переключатель над результатом пишет вид в блок: \`\` \`\`\`query view=kanban \`\` (\`table\`, \`list\`,
\`kanban\`, \`gallery\`). Без него: группы → канбан, объекты со свойствами → таблица, иначе список.
Фильтр, сортировка и колонки таблицы в шапке результата запоминаются для этого запроса и в файл
не пишутся. \`view=Имя\` — своё представление: страница \`kind: view\` с кодом на Lua или вид из
плагина.

## Трансформации

Блок \`\` \`\`\`transform \`\` — тот же API плюс правки: \`set(b, "ключ", значение)\`, \`set_status(b, "DONE")\`,
\`add_tag\`, \`remove_tag\`, \`replace\`, \`delete\`, \`append("Страница", "текст")\`,
\`create_page\`, \`rename\`. Ничего не меняется до «Применить» после предпросмотра; отменяется
одним Ctrl+Z.

## Ограничения

Запрос выполняется не дольше 200 мс и с памятью до 64 МБ — иначе ошибка в блоке. Ошибка Lua
показывается вместо результата.
`;

export const GUIDES: Guide[] = [{ id: "queries", title: "Запросы", summary: "Блоки ```query: источники, where, даты, сортировка, группы, виды", md: QUERIES }];

export const guide = (id: string) => GUIDES.find((g) => g.id === id);
