// Built-in guides (Help / «Справка»): what isn't seen from the UI alone, shipped with the app, not in the
// graph. Markdown; a ```query fence is a live example (Guide.tsx runs it on the graph). Add a
// guide here and it is in the list, the palette and the left panel's Help section.

import { lang } from "./i18n";

export interface Guide {
  id: string;
  title: string;
  summary: string;
  md: string;
}

const QUERIES_RU = `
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
| \`current\` | текущая страница, на которой стоит запрос (в справке её нет) |
| \`this\` | блок, в котором стоит запрос (в справке его нет) |

Для простого запроса из одного выражения слово \`return\` можно опускать:
\`tasks():where{ category = "active" }\` работает так же, как с \`return\`. Если в скрипте несколько
строк с \`local\` или циклами, \`return\` нужен.

\`\`\`query
return tasks():where{ category = "active" }
\`\`\`

## Поля объекта

У каждого объекта есть \`name\` (название; у блока — первая строка без маркера), \`page\`,
\`tags\`, \`types\`, \`kind\` (\`page\` или \`block\`). У блока ещё \`content\` (весь текст), \`id\`,
у задачи — \`status\` (маркер: \`TODO\`, \`DOING\`…) и \`category\` (\`todo\`, \`active\`, \`done\`,
\`canceled\` — не зависит от названий статусов). У страницы — \`journal\`. Плюс все свойства:
\`priority:: high\` у блока или \`rating: 5\` во frontmatter страницы — это \`priority\` и \`rating\`.

У новых блоков автоматически заполняются \`created\` (время создания) и \`updated\` (последнее
изменение текста или свойств) в UTC. У старых блоков неизвестные даты отсутствуют и при
сортировке идут в конец. Явно заданные свойства с теми же именами имеют приоритет в Lua.

\`\`\`query
return tasks():where{ category = { ne = "done" } }:sort("-created")
\`\`\`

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

**Свойства-ссылки.** Сравнение в \`where\` само снимает \`[[…]]\` и \`#\`, а также принимает объект
страницы напрямую — поэтому \`project:: [[Проект]]\`, \`project:: #Проект\` и \`project:: Проект\`
одинаково совпадут с \`where{ project = "Проект" }\` и \`where{ project = current }\`.

**Поля связанной страницы** (до трёх шагов) можно проверять вложенной таблицей:
\`where{ author = { country = "UK" } }\` или \`where{ author = { country = { ne = "US" } } }\`.
То же самое записывается через путь с точкой \`["author.country"] = "UK"\` (квадратные скобки и
кавычки нужны из-за синтаксиса Lua; этот вариант пригодится, если на связанной странице есть поле
с именем оператора вроде \`on\` или \`any\`).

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
\`:backlinks()\` — кто ссылается (блоки). Каждый объект в результате один раз. Эти же методы можно
звать прямо на странице или блоке: \`page("Имя"):backlinks()\`, \`this:parent():children()\`.

\`:linking(x)\` — оставить в выборке объекты, ссылающиеся на \`x\` (страницу, блок или имя
страницы); для страниц учитывает ссылки и во frontmatter, и в блоках. \`:tasks()\` — оставить
только блоки-задачи.

\`\`\`query
return tasks():where{ category = "active" }:parent()
\`\`\`

## Запрос для текущей страницы (\`current\` и \`this\`)

Внутри страницы \`current\` — сама текущая страница (со всеми полями её frontmatter, например
\`current.project\`), а \`this\` — блок запроса. В справке их нет, поэтому примеры ниже вставляют в
нужную страницу как блок \`\` \`\`\`query \`\`.

Задачи, записанные на текущей странице:

\`\`\`lua
tasks():where{ page = current }
\`\`\`

Задачи со свойством \`project:: [[Проект]]\` (также сработает для \`#Проект\` и просто \`Проект\`):

\`\`\`lua
tasks():where{ project = current }
\`\`\`

Все задачи в графе, которые ссылаются на текущую страницу (через \`[[…]]\`, \`#…\` или любое
свойство):

\`\`\`lua
tasks():linking(current)
-- или эквивалентно: current:backlinks():tasks()
\`\`\`

Объекты типа \`Ticket\`, относящиеся к текущему проекту (работает и для страниц с \`project:\` во
frontmatter, и для блоков):

\`\`\`lua
objects("Ticket"):where{ project = current }
-- или по любой ссылке на проект (включая упоминания в тексте страницы):
objects("Ticket"):linking(current)
\`\`\`

Все тикеты того же проекта из файла одного из тикетов (если у текущего тикета во frontmatter
задан \`project\`):

\`\`\`lua
current.project and objects("Ticket"):where{
  project = current.project,
  name = { ne = current },
} or {}
\`\`\`

Объединить задачи на самой странице и привязанные через свойство \`project::\`:

\`\`\`lua
tasks():where(any{
  { page = current },
  { project = current },
})
\`\`\`

## Свои условия: filter и map

\`where\`, \`sort\`, \`limit\` — декларативные. Для остального — функция на Lua:

\`\`\`query
return blocks():filter(function(b) return #b.name > 120 end)
\`\`\`

\`:map(f)\` — список того, что вернула функция, показывается строками:

\`\`\`query
return tasks():where{ category = "todo" }:limit(10)
  :map(function(t) return t.page .. " — " .. t.name end)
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

Блок \`\` \`\`\`transform \`\` — скрипт, который меняет граф сразу во многих местах: проставить свойство
сотне задач, переименовать тег, закрыть старые задачи, собрать заметки на одну страницу. Создать:
\`/Трансформация\`. В нём тот же API запросов плюс функции правок.

**Сначала предпросмотр.** Скрипт сам ничего не меняет: функции правок только записывают
изменения. «Предпросмотр» показывает каждое построчным диффом: что было и что станет. «Применить (N)»
вносит всё одним шагом отмены — один Ctrl+Z возвращает всё. Применяется только то, что было
показано: если граф изменился и скрипт теперь даёт другое, приложение попросит посмотреть заново.
Ошибка посреди применения откатывает уже сделанное. Трансформация из чужого графа (после
синхронизации) сама не запускается — только по кнопке и только через предпросмотр.

### Функции правок

| Функция | Что делает |
|---|---|
| \`set(x, "ключ", значение)\` | свойство блока или поле frontmatter страницы; число, \`true\` / \`false\`, список (\`{ "a", "b" }\` → \`a, b\`); \`nil\` убирает |
| \`set_status(b, "DONE")\` | маркер задачи, проверяется по workflow её типа; \`nil\` убирает маркер |
| \`add_tag(x, "тег")\` | тег в конец первой строки блока (у страницы — во frontmatter \`tags\`); если уже есть — ничего |
| \`remove_tag(x, "тег")\` | убирает тег, в любом регистре |
| \`replace(b, "шаблон", "замена")\` | замена в тексте блока по Lua-шаблону |
| \`content(b)\` | текст блока (с уже записанными правками) |
| \`set_content(b, "текст")\` | текст блока целиком |
| \`delete(b)\` | удалить блок |
| \`append("Страница", "текст")\` | новый блок в конце страницы; страница создаётся, если её нет |
| \`insert_after(b, "текст")\` | новый блок сразу после этого |
| \`create_page("Имя")\` | новая страница |
| \`rename(страница, "Новое имя")\` | переименовать страницу, ссылки на неё переписываются |

\`x\` — блок или страница из запроса, \`b\` — только блок. Правки одного блока складываются: после
\`replace\` следующий \`content(b)\` уже видит новый текст. Строка из \`return\` показывается над
предпросмотром — например, сколько всего изменено.

### Примеры

Отменить задачи, просроченные больше чем на месяц:

\`\`\`transform
local n = 0
for t in tasks():where{ category = "todo", deadline = { before = "-1m" } } do
  set_status(t, "CANCELED")
  n = n + 1
end
return "Отменено: " .. n
\`\`\`

Переименовать тег:

\`\`\`transform
for b in blocks():where{ tags = { has = "toread" } } do
  remove_tag(b, "toread")
  add_tag(b, "to_read")
end
\`\`\`

Проставить приоритет задачам, у которых его нет:

\`\`\`transform
for t in tasks():where{ category = "todo", priority = { exists = false } } do
  set(t, "priority", "medium")
end
\`\`\`

Заменить текст. Шаблон — не регулярное выражение, а Lua-шаблон: \`%d\` — цифра, \`%s\` — пробел,
\`.\` — любой символ, \`-\` — как \`*\`, но как можно меньше. Символы \`( ) . % + - * ? [ ] ^ $\`
пишутся через \`%\`: \`"%(черновик%)"\`.

\`\`\`transform
for b in blocks():where{ content = { contains = "http://" } } do
  replace(b, "http://", "https://")
end
\`\`\`

Собрать завершённые задачи журналов за прошлый месяц на одну страницу:

\`\`\`transform
for t in tasks():where{ category = "done" } do
  local d = string.match(t.page, "^(%d%d%d%d%-%d%d)")
  if d == os.date("%Y-%m", os.time() - 30 * 86400) then
    append("Сделано " .. d, "[[" .. t.page .. "]] " .. t.name)
  end
end
\`\`\`

\`for x in запрос do … end\` — цикл по объектам; внутри можно звать любые функции правок. Лимит
трансформации — 2 секунды.

## Ограничения

Запрос выполняется не дольше 200 мс и с памятью до 64 МБ — иначе ошибка в блоке. Ошибка Lua
показывается вместо результата.
`;

const VIEWS_RU = `
Как объекты и результаты запросов выглядят на экране. Три уровня: **авто** — таблица, список,
канбан, галерея из схемы, ничего настраивать не надо; **карточка типа** — какие свойства где, без
кода; **своё представление** — страница с кодом на Lua, которая рисует карточку или весь результат.

## Карточка типа без кода

На странице типа под свойствами — «Карточка»: обложка (свойство-картинка), заголовок, подзаголовок,
значки, цвет по enum-свойству. Так объекты выглядят в галерее, канбане и на доске. В файле это
\`card:\` во frontmatter типа:

\`\`\`yaml
card: { cover: cover, subtitle: author, badges: [status], accent: status }
\`\`\`

## Какие виды в переключателе

Над результатом запроса — переключатель видов, «⋯» в нём выбирает, что он предлагает:

- **для этого запроса** — пишется в блок: \`\` \`\`\`query views=table,kanban,Полка \`\`;
- **для всего графа** — «Для всех запросов графа…», пишется в \`.ntpd/config.toml\` (едет с графом):

\`\`\`toml
[views]
switcher = ["table", "list", "Полка"]
\`\`\`

Без настройки — четыре стандартных. Своё представление в переключателе появляется, только если его
туда добавить; \`view=Имя\` у запроса включает его и без этого.

## Своё представление

Страница с \`kind: view\` во frontmatter. Первый блок \`\` \`\`\`lua \`\` — код, первый \`\` \`\`\`css \`\` — стиль
(создаются через \`/Lua-код\` и \`/CSS\`). Код возвращает функцию, которая строит дерево из \`ui.*\`. У
представления одна из двух ролей:

| Роль | Функция | Где подключается |
|---|---|---|
| карточка | \`function(obj, ctx)\` — один объект | страница типа → «Карточка» → «Вид» (\`views: { card: Имя }\`) |
| вид запроса | \`function(q, ctx)\` — весь результат | \`view=Имя\` у запроса или «⋯» в переключателе |

\`obj\` — объект с теми же полями, что в запросах (\`name\`, \`page\`, \`status\`, свойства…), \`q\` — запрос:
у него работают \`:sort\`, \`:where\`, \`:map\`, \`:count\`. \`ctx.mode\` — \`"card"\` или \`"collection"\`.

Кнопка «Создать страницу» под примером делает страницу-представление с этим кодом.

**Карточка книги:** обложка, оценка звёздами (правится прямо в карточке), статус и кнопка.

\`\`\`view name=КарточкаКниги
return function(b, ctx)
  return ui.card{ class = "book",
    b.cover and ui.image(b.cover, { h = 140 }),
    ui.title(b.name),
    ui.row{ ui.prop(b, "rating"), b.status and ui.badge(b.status, { color = "green" }) },
    ui.button{ label = "Прочитано", on_click = function() set(b, "status", "read") end },
  }
end
/* css */
.book { border-left: 3px solid var(--accent); }
\`\`\`

**Вид запроса «Задачник»:** прогресс и задачи карточками с чекбоксом, который меняет статус.

\`\`\`view name=Задачник
return function(q, ctx)
  local done = q:where{ category = "done" }:count()
  local all = q:count()
  return ui.stack{
    ui.row{ ui.title("Готово " .. done .. " из " .. all), ui.progress(done, { max = math.max(all, 1) }) },
    ui.grid(q:map(function(t)
      return ui.card{ class = t.category,
        ui.checkbox{ label = t.name, checked = t.category == "done",
          on_change = function(v) set_status(t, v and "DONE" or "TODO") end },
        ui.link{ text = t.page, page = t.page },
      }
    end), { columns = 2 }),
  }
end
/* css */
.done { opacity: 0.55; }
.ui-progress { max-width: 160px; }
\`\`\`

Подключить: \`\` \`\`\`query view=Задачник \`\` с \`return tasks()\`.

## Элементы

Вызов: \`ui.text("строка", { muted = true })\` — главное значение и опции, или
\`ui.card{ class = "x", ребёнок, ребёнок }\` — дети и опции в одной таблице. Список элементов —
то же, что \`ui.stack\`. \`cond and ui.badge(x)\` ничего не рисует, если условие не выполнено.

| Элемент | Главное | Опции |
|---|---|---|
| \`card\`, \`stack\`, \`row\` | дети | \`gap\` (px) |
| \`grid\` | дети | \`columns\` (1–12), \`gap\` |
| \`text\`, \`title\` | текст | |
| \`md\` | Markdown | ссылки \`[[…]]\` работают |
| \`image\` | ссылка или \`assets/…\` | \`h\` (px), \`fit = "contain"\` |
| \`icon\` | имя типа (его иконка) или эмодзи | |
| \`badge\` | текст | \`color\` — имя цвета (\`green\`, \`red\`…) |
| \`prop\` | \`ui.prop(obj, "ключ")\` | рисует и правит свойство по схеме: звёзды, enum, даты |
| \`status\` | \`ui.status(obj)\` | кнопка статуса задачи как на обычном блоке (ЛКМ — завершить/вернуть, ПКМ — все статусы); \`label = true\` — с подписью |
| \`link\` | текст | \`item = obj\`, \`page = "Имя"\` или \`url = "https://…"\` |
| \`progress\` | число | \`max\` (100) |
| \`divider\` | | |
| \`checkbox\` | подпись | \`checked\`; \`item = obj, bind = "ключ"\` — ставит свойство сам; или \`on_change\` |
| \`button\` | подпись | \`on_click\` |

У всех: \`class\` (строка или список классов \`{ "a", "b" }\` для CSS) и \`muted\` (\`true\` — приглушённый цвет).

### Примеры всех элементов

**Контейнеры и раскладка (\`card\`, \`stack\`, \`row\`, \`grid\`, \`divider\`):**

\`\`\`lua
-- Вертикальный столбец с отступом 8 px (простой список { … } работает так же)
ui.stack{ gap = 8,
  ui.row{ gap = 6, ui.title("Заголовок"), ui.badge("3", { color = "blue" }) },
  ui.divider(),
  -- Сетка из 3 колонок (от 1 до 12)
  ui.grid{ columns = 3, gap = 10,
    ui.card{ class = "box", ui.text("Ячейка 1") },
    ui.card{ class = { "box", "accent" }, ui.text("Ячейка 2") },
    -- Условие: если false/nil, элемент пропускается
    show_third and ui.card{ ui.text("Ячейка 3") },
  },
}
\`\`\`

Динамический список из запроса передаётся первым аргументом в \`grid\`, \`stack\` или \`row\`:

\`\`\`lua
ui.grid(q:map(function(item)
  return ui.card{ ui.title(item.name) }
end), { columns = 2, gap = 8 })
\`\`\`

**Текст, Markdown, иконки и значки (\`title\`, \`text\`, \`md\`, \`icon\`, \`badge\`):**

\`\`\`lua
ui.stack{ gap = 6,
  ui.row{
    ui.icon("Book"),             -- иконка типа Book (из его frontmatter icon:)
    ui.icon("🔥"),               -- или любой эмодзи напрямую
    ui.title("Дюна"),            -- жирный заголовок
  },
  ui.text("Фрэнк Герберт, 1965", { muted = true }),
  -- Полноценный Markdown: форматирование, списки, [[ссылки]] работают кликом
  ui.md("Связано с [[Фантастика]] — **классика** жанра."),
  -- Цвета badge: red, orange, yellow, green, teal, blue, purple, pink, gray или #hex
  ui.row{
    ui.badge("Читаю", { color = "blue" }),
    ui.badge("Любимое", { color = "purple" }),
    ui.badge("Черновик"),        -- без color — нейтральный серый
  },
}
\`\`\`

**Картинки и шкала прогресса (\`image\`, \`progress\`):**

\`\`\`lua
ui.stack{ gap = 6,
  -- Обложка из свойства или файла в assets/, обрезается по высоте (fit = "cover" по умолчанию)
  obj.cover and ui.image(obj.cover, { h = 150 }),
  -- Вписать целиком без обрезки
  ui.image("assets/schema.png", { h = 120, fit = "contain" }),
  -- Прогресс: value и max (по умолчанию max = 100); при наведении видно «value / max»
  ui.row{
    ui.text("Готово 3 из 5", { muted = true }),
    ui.progress(3, { max = 5 }),
  },
}
\`\`\`

**Ссылки (\`link\`):**

\`\`\`lua
ui.row{ gap = 10,
  -- На объект (открывает страницу или зум в блок)
  ui.link(obj.name, { item = obj }),
  -- На страницу по имени
  ui.link("Все проекты", { page = "Проекты" }),
  -- На внешний адрес (http/https/mailto)
  ui.link("Сайт", { url = "https://example.com" }),
  -- Составная ссылка с детьми (текст можно не задавать)
  ui.link{ item = obj, ui.icon("📄"), " Открыть" },
}
\`\`\`

**Редактируемое свойство по схеме (\`prop\`):**

\`\`\`lua
-- Короткая запись: ui.prop(объект, "имя_свойства")
-- Показывает виджет из схемы (звёзды, выбор enum, дату, ссылки) и позволяет менять прямо в карточке
ui.row{
  ui.prop(obj, "rating"),
  ui.prop(obj, "status"),
  ui.prop{ item = obj, key = "deadline" }, -- эквивалентная табличная запись
}
\`\`\`

**Кнопка статуса задачи (\`status\`):**

\`\`\`lua
-- Нативный переключатель статуса блока: ЛКМ завершает/возвращает по workflow типа,
-- ПКМ открывает меню всех статусов (TODO, DOING, DONE, CANCELED и кастомные статусы типа)
ui.row{ gap = 6,
  ui.status(t),                    -- иконка статуса, как на обычном блоке задачи
  ui.link(t.name, { item = t }),   -- клик открывает блок задачи
  ui.link(t.page, { page = t.page, muted = true }),
}

-- С текстовой подписью статуса рядом с иконкой (удобно для кастомных workflow)
ui.status(t, { label = true })
\`\`\`

**Чекбоксы и кнопки (\`checkbox\`, \`button\`):**

\`\`\`lua
ui.stack{ gap = 6,
  -- Чекбокс с bind сам записывает "true" / "false" в свойство объекта (без Lua-обработчика)
  ui.checkbox("В избранном", {
    checked = obj.favorite == "true",
    item = obj,
    bind = "favorite",
  }),
  -- Чекбокс с on_change для своей логики (v — новое состояние true/false)
  ui.checkbox{
    label = obj.name,
    checked = obj.category == "done",
    on_change = function(v) set_status(obj, v and "DONE" or "TODO") end,
  },
  -- Кнопка с обработчиком on_click
  ui.row{
    ui.button("В работу", { on_click = function() set_status(obj, "DOING") end }),
    ui.button{
      class = "accent-btn",
      on_click = function() add_tag(obj, "важно") end,
      ui.icon("⭐"), " Отметить",
    },
  },
}
\`\`\`

**Витрина всех элементов сразу:** можно создать страницу и подключить к любому запросу (\`\` \`\`\`query view=ВитринаЭлементов \`\`), чтобы посмотреть все 17 элементов вживую.

\`\`\`view name=ВитринаЭлементов
return function(q, ctx)
  local list = q:limit(6)
  local done = q:where{ category = "done" }:count()
  local total = q:count()
  return ui.stack{ gap = 10,
    ui.card{ class = "summary",
      ui.row{ gap = 8,
        ui.icon("🧩"),
        ui.title("Витрина элементов (" .. total .. ")"),
        ui.badge("collection", { color = "teal" }),
        ui.badge("Lua UI", { color = "purple" }),
      },
      ui.text("Показаны первые " .. list:count() .. " из " .. total, { muted = true }),
      ui.progress(done, { max = math.max(total, 1) }),
      ui.divider(),
      ui.md("Поддерживается **Markdown**, \`код\` и кликабельные ссылки."),
    },
    ui.grid(list:map(function(item)
      return ui.card{ class = "demo-card", gap = 6,
        item.cover and ui.image(item.cover, { h = 110 }),
        ui.row{ gap = 6,
          item.status and ui.status(item) or ui.icon(item.types[1] or "📝"),
          ui.link(item.name, { item = item }),
          item.status and ui.badge(item.status, { color = item.category == "done" and "green" or "blue" }),
        },
        ui.text(item.page, { muted = true }),
        item.rating and ui.prop(item, "rating"),
        ui.divider(),
        ui.row{ gap = 8,
          ui.checkbox{
            label = "Готово",
            checked = item.category == "done",
            on_change = function(v) set_status(item, v and "DONE" or "TODO") end,
          },
          ui.button("★", {
            on_click = function() set(item, "rating", 5) end,
          }),
        },
      }
    end), { columns = 2, gap = 10 }),
  }
end
/* css */
.summary { border-left: 3px solid var(--accent); }
.demo-card { display: flex; flex-direction: column; gap: 6px; }
\`\`\`

## Обработчики

\`on_click\` и \`on_change\` — функции на Lua. Только в них можно менять граф — теми же функциями, что в
трансформациях: \`set\`, \`set_status\`, \`add_tag\`, \`append\`… Правки обработчика — один шаг отмены,
карточка перерисовывается. \`on_change\` у чекбокса получает \`true\` / \`false\`. Во время рисования
править нельзя.

## CSS

У каждого представления свой shadow root: его CSS не выходит наружу, а стили приложения внутри
есть, поэтому работают переменные темы (\`var(--fg)\`, \`var(--line)\`, \`var(--accent)\`,
\`var(--bg-secondary)\`…) и тёмная тема. Свои классы — опцией \`class\`; встроенные — \`.ui-card\`,
\`.ui-title\`, \`.ui-badge\` и т.д. — тоже можно переопределить. Ради безопасности выбрасываются
\`url(…)\`, \`@import\`, \`image-set(…)\`, \`src:\` и \`position: fixed\`: чужой граф не может загружать
ресурсы или закрыть приложение.

## Ограничения

Никакого HTML и JS — только элементы выше. До 5000 элементов, вложенность до 32, текст до 20 000
символов. Представление рисуется за 200 мс: для карточек это на все карточки результата сразу.
Ошибка показывается вместо представления.

Плагины (\`.ntpd/plugins/\`) добавляют представления тоже: \`plugin.view{ … }\` — вид запроса или
карточка, страница с тем же именем важнее.
`;

const TYPES_RU = `
Любой тег — уже тип: у блока с \`#Book\` тип \`Book\`, даже если о нём больше ничего не сказано. Чтобы у
типа были свои поля, иконка, статусы, предки, его **объявляют** — страница с тем же именем и \`kind: type\`
во frontmatter. Всё это — обычный YAML в начале файла страницы, его можно писать руками.

## Frontmatter

Свойства страницы — YAML между двумя \`---\` в самом начале файла, перед блоками:

\`\`\`md
---
kind: type
icon: book
---
- обычные блоки страницы
\`\`\`

Из приложения: правый клик по заголовку страницы → «Добавить свойство» (когда свойства уже есть — «+
свойство» под ними). Набираете \`ki\` — подсказка \`kind\`, значение выбирается из списка.

## kind: чем страница служит

| \`kind\` | Страница — это | Что в ней задаётся |
|---|---|---|
| \`type\` | тип: тег с объявленной схемой | \`properties\`, \`extends\`, \`icon\`, \`card\`, \`views\` |
| \`property\` | общее определение свойства по ключу | \`type\`, \`values\`, \`show\`… — как одно свойство ниже |
| \`view\` | своё представление на Lua | код и стиль — см. справку «Представления» |

Без \`kind\` страница — просто страница. Папка, где лежит файл, значения не имеет.

## Объекты

Объект типа — это:

- блок с тегом: \`- Дюна #Book\` или свойством \`tags:: Book\`;
- страница с \`tags: [Book]\` во frontmatter.

Типов может быть несколько (\`#Book #Favorite\`): поля всех типов складываются.

## Страница типа

| Ключ | Что значит |
|---|---|
| \`kind: type\` | делает страницу типом |
| \`extends: Media\` | предок (или список: \`[Media, Owned]\`) |
| \`icon: book\` | эмодзи или имя: \`book\`, \`bug\`, \`person\`, \`film\`, \`idea\`, \`project\`… — вместо \`#\` у тега |
| \`properties:\` | поля объектов (ниже) |
| \`card:\` | карточка в галерее, канбане, на доске — см. «Представления» |
| \`views:\` | свои представления типа: \`{ card: Полка }\` |

Поля удобнее править прямо на странице типа: «+ Добавить свойство», клик по свойству открывает
редактор. Он пишет в \`properties:\` то же, что вы бы написали руками.

## Свойства типа

Три формы записи, их можно смешивать:

\`\`\`yaml
properties:
  author: text                                   # только тип значения
  rating: { type: number, min: 1, max: 5, display: stars }
  status: { use: book-status }                   # взять со страницы свойства book-status
\`\`\`

Или просто список ключей — описание берётся со страниц свойств, иначе это текст:
\`properties: [author, rating]\`.

| Поле | Значение |
|---|---|
| \`type\` | \`text\`, \`number\`, \`enum\`, \`date\`, \`ref\`, \`image\`, \`url\`, \`bool\` |
| \`values\` | значения enum: \`[sf, drama]\` или \`{ sf: { color: blue }, drama: { color: red } }\` |
| \`many\` | \`true\` — несколько значений через запятую |
| \`min\`, \`max\`, \`display\` | для чисел; \`display: stars\` или \`progress\` |
| \`to\` | для \`ref\`: тип, на объекты которого ссылаются (\`to: Person\`) |
| \`description\` | подсказка при наведении |
| \`show\` | \`always\` — видно и пустое; \`filled\` — только заполненное; \`hidden\` — скрыто до раскрытия |
| \`workflow\`, \`cycle\`, \`task\` | статусы-маркеры, см. ниже |

Цвета: \`red\`, \`orange\`, \`yellow\`, \`green\`, \`teal\`, \`blue\`, \`purple\`, \`pink\`, \`gray\`.
\`values\` без \`type\` уже делают свойство enum.

## Страница свойства

Если одно поле нужно разным типам, его описывают один раз — страница с \`kind: property\`. Её имя —
ключ (или \`key:\`, если ключ в блоках другой):

\`\`\`yaml
# страница «rating»
---
kind: property
type: number
display: stars
max: 5
---
\`\`\`

Такое определение действует для ключа везде, даже у блоков без типа. Тип подключает его списком
(\`properties: [rating]\`) или \`{ use: rating }\` под другим ключом.

## Наследование

\`extends\` делает тип подтипом:

\`\`\`yaml
# Media
kind: type
properties:
  year: number
  rating: { type: number, display: stars, max: 5 }
card: { subtitle: year, badges: [rating] }
\`\`\`

\`\`\`yaml
# Book
kind: type
extends: Media
icon: book
properties:
  author: { type: ref, to: Person }
  rating: { type: number, display: progress, max: 10 }
\`\`\`

- **Свойства** сливаются вниз по цепочке: у \`#Book\` есть \`author\`, \`year\` и \`rating\`. Если ключ
  есть и у потомка, и у предка, побеждает ближний — здесь \`rating\` у книги до 10, полосой.
- **Карточка** берётся у ближайшего, у кого она есть: \`Book\` без своей \`card:\` рисуется карточкой \`Media\`.
- **Представления** (\`views:\`) наследуются, потомок переопределяет их по имени.
- **Запросы**: \`objects("Media")\` даёт и книги, \`objects("Media", { exact = true })\` — без подтипов;
  \`where{ type = "Media" }\` — тоже с подтипами.
- Предков может быть несколько: \`extends: [Media, Owned]\`; ближние важнее дальних.
- Цикл (\`A\` → \`B\` → \`A\`) или несуществующий предок — предупреждение, такое звено отбрасывается.

На странице типа унаследованные поля видны в схеме со ссылкой на предка — править их нужно там.

## Статусы: workflow

Enum со \`workflow: true\` — статусы-маркеры: слово в начале блока (\`- FIXING Падает парсер #Bug\`),
переключается \`Ctrl+Enter\`. Каждое значение — в одной из категорий \`todo\`, \`active\`, \`done\`,
\`canceled\`; если у значений есть \`category\`, \`workflow: true\` можно не писать.

\`\`\`yaml
# Bug
kind: type
properties:
  status:
    values:
      NEW:    { category: todo }
      FIXING: { category: active, color: orange }
      CLOSED: { category: done }
    cycle: [NEW, FIXING, CLOSED]
\`\`\`

- \`cycle\` — порядок переключения (по умолчанию все, кроме отменённых).
- \`task: false\` — маркеры работают, но объекты не считаются задачами (\`tasks()\`, счётчики).
- Блок с \`TODO\` / \`DOING\` / \`DONE\` без такого тега — объект встроенного типа \`Task\`. Страница \`Task\`
  с \`kind: type\` дополняет или заменяет его статусы и поля (\`priority\`, \`deadline\`, \`scheduled\`).

## Если что-то не так

Схема — подсказка, а не запрет: значение не из списка, не число, вне \`min\`/\`max\` подчёркивается
волнистой линией, причина — при наведении. Файл всё равно сохраняется как есть. Схема перечитывается
после каждого изменения страницы, перезапуск не нужен.
`;

const QUERIES_EN = `
A query is a \`\` \`\`\`query \`\` block containing Lua code. It collects pages and blocks from the graph and
displays them as a table, list, kanban board, or gallery. Create one with \`/Query\` in a block.
Results recalculate whenever the graph changes. Click "Query" above the result to open the code.

The examples below are live: "Run" shows what they return on your graph, and "Copy" copies a block
you can paste into any page.

## Code suggestions

Inside \`\` \`\`\`query \`\`, the editor suggests functions (\`obj\` → \`objects("")\`), methods after \`:\`,
types inside \`objects("…")\`, keys in \`where{ … }\` and \`sort("…")\`, property values and statuses in
quotes, operators (\`{ gte = … }\`), and dates (\`today\`, \`-7d\`). Use ↑↓ to choose, Tab or Enter to
insert, and Esc to close.

## Sources

| Function | Returns |
|---|---|
| \`tasks()\` | blocks with a task marker: TODO, DOING, DONE… |
| \`objects("Book")\` | objects of a type, including subtypes; \`objects("Book", { exact = true })\` excludes subtypes |
| \`pages()\` / \`blocks()\` | all pages / all blocks |
| \`search("text")\` | full-text search |
| \`page("Name")\` | a single page |
| \`from(x)\` | start from an object or list: \`from(this)\`, \`from(page("Orwell"))\` |
| \`current\` | the current page containing the query (not available in Help) |
| \`this\` | the block containing the query (not available in Help) |

For a simple single-expression query, you can omit \`return\`:
\`tasks():where{ category = "active" }\` works the same as with \`return\`. If the script has multiple
statements with \`local\` or loops, \`return\` is required.

\`\`\`query
return tasks():where{ category = "active" }
\`\`\`

## Object fields

Every object has \`name\` (title; for a block, its first line without the marker), \`page\`, \`tags\`,
\`types\`, and \`kind\` (\`page\` or \`block\`). Blocks also have \`content\` (full text) and \`id\`; tasks
have \`status\` (marker: \`TODO\`, \`DOING\`…) and \`category\` (\`todo\`, \`active\`, \`done\`, \`canceled\` —
independent of status names). Pages have \`journal\`. Plus all properties: \`priority:: high\` on a
block or \`rating: 5\` in page frontmatter are accessible as \`priority\` and \`rating\`.

New blocks automatically get \`created\` (creation time) and \`updated\` (last change to text or
properties), in UTC. Unknown dates on older blocks are absent and sort last. Explicit properties
with the same names take precedence in Lua.

\`\`\`query
return tasks():where{ category = { ne = "done" } }:sort("-created")
\`\`\`

## Filtering: where

Keys in the same table are combined with AND. A plain value checks equality (case-insensitive); a
table specifies operators.

\`\`\`query
return tasks():where{ category = "todo", priority = "high" }
\`\`\`

| Operator | Condition |
|---|---|
| \`eq\`, \`ne\` | equals, not equals |
| \`gt\`, \`gte\`, \`lt\`, \`lte\` | greater / less than (numbers, dates, text) |
| \`any = { "a", "b" }\` | matches any of the values |
| \`has = "x"\` | list contains (tags, comma-separated values) |
| \`contains = "x"\` | text contains |
| \`exists = true\` | is set (\`false\` — empty) |
| \`after\`, \`before\`, \`on\` | dates |

\`\`\`query
return blocks():where{ content = { contains = "http" } }:limit(20)
\`\`\`

Tags: \`where{ tags = { has = "idea" } }\`.

The special key \`type\` matches a type and its subtypes: \`where{ type = "Book" }\`.

**Reference properties.** Comparisons in \`where\` automatically strip \`[[…]]\` and \`#\`, and also
accept a page object directly — so \`project:: [[Project]]\`, \`project:: #Project\`, and
\`project:: Project\` all match \`where{ project = "Project" }\` and \`where{ project = current }\`.

**Linked page fields** (up to three hops) can be checked with a nested table:
\`where{ author = { country = "UK" } }\` or \`where{ author = { country = { ne = "US" } } }\`.
You can also write this as a dotted path \`["author.country"] = "UK"\` (brackets and quotes are
required by Lua syntax; this is useful if the linked page has a field named like an operator such
as \`on\` or \`any\`).

**OR and NOT:**

\`\`\`query
return tasks()
  :where(any{ { status = "DOING" }, { priority = "high" } })
  :where(none{ { category = "done" } })
\`\`\`

## Dates

Values are \`2026-10-30\` or \`[[2026-10-30]]\` (the format inserted by \`/Deadline\` and \`/Scheduled\`),
compared by day. Relative dates: \`today\`, \`yesterday\`, \`tomorrow\`, \`-7d\`, \`+2w\`, \`-1m\`, \`+1y\`,
\`start_of_week\`, \`start_of_month\`, \`start_of_year\`.

\`\`\`query
return tasks():where{ category = "todo", deadline = { before = "+7d" } }:sort("deadline")
\`\`\`

## Sorting and limits

\`:sort("field")\`, \`"-field"\` for descending; multiple fields are supported: \`:sort("page", "-name")\`.
\`:limit(10)\` keeps the first ten items.

\`\`\`query
return pages():where{ journal = true }:sort("-name"):limit(7)
\`\`\`

## Grouping and kanban

\`:group("field")\` produces kanban columns; dragging a card into another column updates its status
or property.

\`\`\`query
return tasks():where{ category = { ne = "canceled" } }:group("status")
\`\`\`

## Graph traversal

\`:children()\` — nested blocks, \`:parent()\` — parents, \`:refs()\` — referenced targets,
\`:backlinks()\` — referencing blocks. Each object appears once in the result. The same methods can
be called directly on a page or block: \`page("Name"):backlinks()\`, \`this:parent():children()\`.

\`:linking(x)\` keeps only objects linking to \`x\` (a page, block, or page name); for pages, it checks
links in both frontmatter and blocks. \`:tasks()\` keeps only task blocks.

\`\`\`query
return tasks():where{ category = "active" }:parent()
\`\`\`

## Querying the current page (\`current\` and \`this\`)

Inside a page, \`current\` is the page itself (with all its frontmatter fields, e.g. \`current.project\`),
and \`this\` is the query block. They are not available in Help, so paste the examples below into a
page as a \`\` \`\`\`query \`\` block.

Tasks written on the current page:

\`\`\`lua
tasks():where{ page = current }
\`\`\`

Tasks with \`project:: [[Project]]\` (also works for \`#Project\` or plain \`Project\`):

\`\`\`lua
tasks():where{ project = current }
\`\`\`

All tasks in the graph that reference the current page (via \`[[…]]\`, \`#…\`, or any property):

\`\`\`lua
tasks():linking(current)
-- or equivalently: current:backlinks():tasks()
\`\`\`

Objects of type \`Ticket\` belonging to the current project (works for both pages with \`project:\` in
frontmatter and blocks):

\`\`\`lua
objects("Ticket"):where{ project = current }
-- or via any link to the project (including mentions in page text):
objects("Ticket"):linking(current)
\`\`\`

All sibling tickets of the same project from inside a ticket page (when the current ticket has
\`project\` in frontmatter):

\`\`\`lua
current.project and objects("Ticket"):where{
  project = current.project,
  name = { ne = current },
} or {}
\`\`\`

Combine tasks on the page itself and tasks linked via \`project::\`:

\`\`\`lua
tasks():where(any{
  { page = current },
  { project = current },
})
\`\`\`

## Custom logic: filter and map

\`where\`, \`sort\`, and \`limit\` are declarative. For anything else, pass a Lua function:

\`\`\`query
return blocks():filter(function(b) return #b.name > 120 end)
\`\`\`

\`:map(f)\` produces a list of values returned by the function, rendered as lines:

\`\`\`query
return tasks():where{ category = "todo" }:limit(10)
  :map(function(t) return t.page .. " — " .. t.name end)
\`\`\`

\`:each(f)\` runs a function for every item (useful in transforms), \`:first()\` returns the first
object, \`:collect()\` returns a list; \`for b in query do … end\` iterates over results.

## Numbers and text

\`:count()\`, \`:sum("field")\`, \`:avg\`, \`:min\`, and \`:max\` return a number. If a query returns a
string, it is displayed as is:

\`\`\`query
local done = tasks():where{ category = "done" }:count()
local all = tasks():count()
return string.format("Done %d of %d", done, all)
\`\`\`

## Result views

The view switcher above the result writes the view into the block: \`\` \`\`\`query view=kanban \`\`
(\`table\`, \`list\`, \`kanban\`, \`gallery\`). Without it: grouped results → kanban, objects with
properties → table, otherwise list. Filters, sorting, and table columns set in the result header
are remembered for that query without modifying the file. \`view=Name\` selects a custom view: a
\`kind: view\` page with Lua code or a view provided by a plugin.

## Transforms

A \`\` \`\`\`transform \`\` block is a script that modifies the graph in many places at once: set a property
on a hundred tasks, rename a tag, cancel stale tasks, or collect notes onto one page. Create one
with \`/Transform\`. It has the full query API plus editing functions.

**Preview first.** The script does not edit anything directly: editing functions only record changes.
"Preview" shows every change as a line-by-line diff of before and after. "Apply (N)" applies
everything as a single undo step — one Ctrl+Z reverts it all. Only the previewed changes are
applied: if the graph changed and the script now produces a different result, the app will ask you
to preview again. An error mid-apply rolls back everything already applied. A transform from an
external graph (after sync) never runs automatically — only when you click Preview and Apply.

### Editing functions

| Function | What it does |
|---|---|
| \`set(x, "key", value)\` | sets a block property or page frontmatter field; accepts number, \`true\` / \`false\`, list (\`{ "a", "b" }\` → \`a, b\`); \`nil\` removes it |
| \`set_status(b, "DONE")\` | sets the task marker, validated against its type's workflow; \`nil\` removes the marker |
| \`add_tag(x, "tag")\` | appends a tag to the end of the block's first line (or page frontmatter \`tags\`); no-op if already present |
| \`remove_tag(x, "tag")\` | removes a tag, case-insensitive |
| \`replace(b, "pattern", "replacement")\` | replaces matches in block text using a Lua pattern |
| \`content(b)\` | block text (including edits already recorded) |
| \`set_content(b, "text")\` | replaces the entire block text |
| \`delete(b)\` | deletes the block |
| \`append("Page", "text")\` | appends a new block to the page; creates the page if it doesn't exist |
| \`insert_after(b, "text")\` | inserts a new block immediately after this one |
| \`create_page("Name")\` | creates a new page |
| \`rename(page, "New name")\` | renames a page and rewrites links pointing to it |

\`x\` is a block or page from a query; \`b\` is a block only. Multiple edits to the same block compose:
after \`replace\`, a subsequent \`content(b)\` already sees the updated text. A string returned via
\`return\` is shown above the preview — for example, how many items were changed.

### Examples

Cancel tasks overdue by more than a month:

\`\`\`transform
local n = 0
for t in tasks():where{ category = "todo", deadline = { before = "-1m" } } do
  set_status(t, "CANCELED")
  n = n + 1
end
return "Canceled: " .. n
\`\`\`

Rename a tag:

\`\`\`transform
for b in blocks():where{ tags = { has = "toread" } } do
  remove_tag(b, "toread")
  add_tag(b, "to_read")
end
\`\`\`

Set a default priority on tasks that don't have one:

\`\`\`transform
for t in tasks():where{ category = "todo", priority = { exists = false } } do
  set(t, "priority", "medium")
end
\`\`\`

Replace text. Patterns are Lua patterns, not regular expressions: \`%d\` is a digit, \`%s\` is
whitespace, \`.\` is any character, \`-\` is non-greedy \`*\`. Escape special characters
\`( ) . % + - * ? [ ] ^ $\` with \`%\`: \`"%(draft%)"\`.

\`\`\`transform
for b in blocks():where{ content = { contains = "http://" } } do
  replace(b, "http://", "https://")
end
\`\`\`

Collect completed journal tasks from last month onto one page:

\`\`\`transform
for t in tasks():where{ category = "done" } do
  local d = string.match(t.page, "^(%d%d%d%d%-%d%d)")
  if d == os.date("%Y-%m", os.time() - 30 * 86400) then
    append("Done " .. d, "[[" .. t.page .. "]] " .. t.name)
  end
end
\`\`\`

\`for x in query do … end\` iterates over objects; any editing function can be called inside. The
transform time limit is 2 seconds.

## Limits

A query runs for at most 200 ms with up to 64 MB of memory — otherwise an error is shown in the
block. Lua errors are displayed in place of the result.
`;

const VIEWS_EN = `
How objects and query results look on screen. Three levels: **auto** — table, list, kanban, and
gallery derived from the schema with no setup; **type card** — which properties go where, without
code; **custom view** — a page with Lua code that renders a card or an entire query result.

## No-code type card

On a type page, below its properties, is the "Card" section: cover (image property), title,
subtitle, badges, and accent color from an enum property. This controls how objects look in
gallery, kanban, and on boards. In the file, it is \`card:\` in the type's frontmatter:

\`\`\`yaml
card: { cover: cover, subtitle: author, badges: [status], accent: status }
\`\`\`

## Which views appear in the switcher

Above a query result is the view switcher; "⋯" lets you choose which views it offers:

- **for this query** — written into the block: \`\` \`\`\`query views=table,kanban,Shelf \`\`;
- **for the entire graph** — "For all graph queries…", written to \`.ntpd/config.toml\` (travels with the graph):

\`\`\`toml
[views]
switcher = ["table", "list", "Shelf"]
\`\`\`

Without configuration, the four built-in views are shown. A custom view only appears in the switcher
once added there, though \`view=Name\` on a query activates it regardless.

## Custom views

A page with \`kind: view\` in its frontmatter. The first \`\` \`\`\`lua \`\` block is the code and the first
\`\` \`\`\`css \`\` block is the stylesheet (created via \`/Lua code\` and \`/CSS\`). The code returns a
function that builds a tree of \`ui.*\` elements. A view has one of two roles:

| Role | Function | Where it's used |
|---|---|---|
| card | \`function(obj, ctx)\` — one object | type page → "Card" → "View" (\`views: { card: Name }\`) |
| query view | \`function(q, ctx)\` — entire result | \`view=Name\` on a query or "⋯" in the switcher |

\`obj\` is an object with the same fields as in queries (\`name\`, \`page\`, \`status\`, properties…);
\`q\` is a query supporting \`:sort\`, \`:where\`, \`:map\`, and \`:count\`. \`ctx.mode\` is \`"card"\` or
\`"collection"\`.

The "Create page" button below each example creates a view page with that code.

**Book card:** cover, star rating (editable right in the card), status badge, and button.

\`\`\`view name=BookCard
return function(b, ctx)
  return ui.card{ class = "book",
    b.cover and ui.image(b.cover, { h = 140 }),
    ui.title(b.name),
    ui.row{ ui.prop(b, "rating"), b.status and ui.badge(b.status, { color = "green" }) },
    ui.button{ label = "Mark as read", on_click = function() set(b, "status", "read") end },
  }
end
/* css */
.book { border-left: 3px solid var(--accent); }
\`\`\`

**Query view "TaskBoard":** progress bar and task cards with a checkbox that toggles status.

\`\`\`view name=TaskBoard
return function(q, ctx)
  local done = q:where{ category = "done" }:count()
  local all = q:count()
  return ui.stack{
    ui.row{ ui.title("Done " .. done .. " of " .. all), ui.progress(done, { max = math.max(all, 1) }) },
    ui.grid(q:map(function(t)
      return ui.card{ class = t.category,
        ui.checkbox{ label = t.name, checked = t.category == "done",
          on_change = function(v) set_status(t, v and "DONE" or "TODO") end },
        ui.link{ text = t.page, page = t.page },
      }
    end), { columns = 2 }),
  }
end
/* css */
.done { opacity: 0.55; }
.ui-progress { max-width: 160px; }
\`\`\`

Use it with: \`\` \`\`\`query view=TaskBoard \`\` and \`return tasks()\`.

## Elements

Call syntax: \`ui.text("hello", { muted = true })\` (main value and options), or
\`ui.card{ class = "x", child, child }\` (children and options in one table). A list of elements is
equivalent to \`ui.stack\`. \`cond and ui.badge(x)\` renders nothing when \`cond\` is false.

| Element | Main value | Options |
|---|---|---|
| \`card\`, \`stack\`, \`row\` | children | \`gap\` (px) |
| \`grid\` | children | \`columns\` (1–12), \`gap\` |
| \`text\`, \`title\` | text | |
| \`md\` | Markdown | \`[[…]]\` links work |
| \`image\` | URL or \`assets/…\` | \`h\` (px), \`fit = "contain"\` |
| \`icon\` | type name (its icon) or emoji | |
| \`badge\` | text | \`color\` — color name (\`green\`, \`red\`…) |
| \`prop\` | \`ui.prop(obj, "key")\` | renders and edits a property using its schema: stars, enum, dates |
| \`status\` | \`ui.status(obj)\` | native task status button (click toggles, right-click opens all workflow statuses); \`label = true\` shows the status text |
| \`link\` | text | \`item = obj\`, \`page = "Name"\`, or \`url = "https://…"\` |
| \`progress\` | number | \`max\` (100) |
| \`divider\` | | |
| \`checkbox\` | label | \`checked\`; \`item = obj, bind = "key"\` updates the property automatically; or \`on_change\` |
| \`button\` | label | \`on_click\` |

All elements accept \`class\` (a string or a list of class names \`{ "a", "b" }\` for CSS) and \`muted\` (\`true\` for muted text color).

### Examples of all elements

**Containers and layout (\`card\`, \`stack\`, \`row\`, \`grid\`, \`divider\`):**

\`\`\`lua
-- Vertical column with 8 px gap (a plain list { … } works the same way)
ui.stack{ gap = 8,
  ui.row{ gap = 6, ui.title("Heading"), ui.badge("3", { color = "blue" }) },
  ui.divider(),
  -- 3-column grid (1 to 12 columns)
  ui.grid{ columns = 3, gap = 10,
    ui.card{ class = "box", ui.text("Cell 1") },
    ui.card{ class = { "box", "accent" }, ui.text("Cell 2") },
    -- Conditional element: false/nil is safely skipped
    show_third and ui.card{ ui.text("Cell 3") },
  },
}
\`\`\`

A dynamic list from a query can be passed as the first argument to \`grid\`, \`stack\`, or \`row\`:

\`\`\`lua
ui.grid(q:map(function(item)
  return ui.card{ ui.title(item.name) }
end), { columns = 2, gap = 8 })
\`\`\`

**Text, Markdown, icons, and badges (\`title\`, \`text\`, \`md\`, \`icon\`, \`badge\`):**

\`\`\`lua
ui.stack{ gap = 6,
  ui.row{
    ui.icon("Book"),             -- icon of the Book type (from its icon: frontmatter)
    ui.icon("🔥"),               -- or any emoji directly
    ui.title("Dune"),            -- bold heading
  },
  ui.text("Frank Herbert, 1965", { muted = true }),
  -- Full Markdown: formatting, lists, and clickable [[links]]
  ui.md("Related to [[Sci-Fi]] — a **classic** novel."),
  -- Badge colors: red, orange, yellow, green, teal, blue, purple, pink, gray, or #hex
  ui.row{
    ui.badge("Reading", { color = "blue" }),
    ui.badge("Favorite", { color = "purple" }),
    ui.badge("Draft"),           -- neutral gray when color is omitted
  },
}
\`\`\`

**Images and progress bar (\`image\`, \`progress\`):**

\`\`\`lua
ui.stack{ gap = 6,
  -- Cover from a property or assets/ file, cropped to height (fit = "cover" by default)
  obj.cover and ui.image(obj.cover, { h = 150 }),
  -- Fit entire image without cropping
  ui.image("assets/diagram.png", { h = 120, fit = "contain" }),
  -- Progress bar: value and max (default max = 100); hover tooltip shows "value / max"
  ui.row{
    ui.text("3 of 5 done", { muted = true }),
    ui.progress(3, { max = 5 }),
  },
}
\`\`\`

**Links (\`link\`):**

\`\`\`lua
ui.row{ gap = 10,
  -- To an object (opens its page or zooms into the block)
  ui.link(obj.name, { item = obj }),
  -- To a page by name
  ui.link("All projects", { page = "Projects" }),
  -- To an external URL (http/https/mailto)
  ui.link("Website", { url = "https://example.com" }),
  -- Link with child elements (text is optional)
  ui.link{ item = obj, ui.icon("📄"), " Open" },
}
\`\`\`

**Schema-driven editable property (\`prop\`):**

\`\`\`lua
-- Shorthand: ui.prop(object, "property_key")
-- Uses the schema widget (stars, enum picker, date, refs) and edits inline
ui.row{
  ui.prop(obj, "rating"),
  ui.prop(obj, "status"),
  ui.prop{ item = obj, key = "deadline" }, -- equivalent table form
}
\`\`\`

**Task status button (\`status\`):**

\`\`\`lua
-- Native task status control: click toggles done/reopen using the type's workflow,
-- right-click opens a menu with every status (TODO, DOING, DONE, CANCELED, or custom workflow)
ui.row{ gap = 6,
  ui.status(t),                    -- same status icon as on a regular task block
  ui.link(t.name, { item = t }),   -- click opens the task block
  ui.link(t.page, { page = t.page, muted = true }),
}

-- With the status word shown next to the icon (useful for custom workflows)
ui.status(t, { label = true })
\`\`\`

**Checkboxes and buttons (\`checkbox\`, \`button\`):**

\`\`\`lua
ui.stack{ gap = 6,
  -- Checkbox with bind writes "true" / "false" directly to the property (no Lua handler needed)
  ui.checkbox("Favorite", {
    checked = obj.favorite == "true",
    item = obj,
    bind = "favorite",
  }),
  -- Checkbox with on_change for custom logic (v is the new true/false state)
  ui.checkbox{
    label = obj.name,
    checked = obj.category == "done",
    on_change = function(v) set_status(obj, v and "DONE" or "TODO") end,
  },
  -- Button with on_click handler
  ui.row{
    ui.button("Start", { on_click = function() set_status(obj, "DOING") end }),
    ui.button{
      class = "accent-btn",
      on_click = function() add_tag(obj, "important") end,
      ui.icon("⭐"), " Highlight",
    },
  },
}
\`\`\`

**All-in-one showcase:** create this view page and attach it to any query (\`\` \`\`\`query view=ElementsShowcase \`\`) to see all 17 elements live.

\`\`\`view name=ElementsShowcase
return function(q, ctx)
  local list = q:limit(6)
  local done = q:where{ category = "done" }:count()
  local total = q:count()
  return ui.stack{ gap = 10,
    ui.card{ class = "summary",
      ui.row{ gap = 8,
        ui.icon("🧩"),
        ui.title("Elements showcase (" .. total .. ")"),
        ui.badge("collection", { color = "teal" }),
        ui.badge("Lua UI", { color = "purple" }),
      },
      ui.text("Showing first " .. list:count() .. " of " .. total, { muted = true }),
      ui.progress(done, { max = math.max(total, 1) }),
      ui.divider(),
      ui.md("Supports **Markdown**, \`code\`, and clickable links."),
    },
    ui.grid(list:map(function(item)
      return ui.card{ class = "demo-card", gap = 6,
        item.cover and ui.image(item.cover, { h = 110 }),
        ui.row{ gap = 6,
          item.status and ui.status(item) or ui.icon(item.types[1] or "📝"),
          ui.link(item.name, { item = item }),
          item.status and ui.badge(item.status, { color = item.category == "done" and "green" or "blue" }),
        },
        ui.text(item.page, { muted = true }),
        item.rating and ui.prop(item, "rating"),
        ui.divider(),
        ui.row{ gap = 8,
          ui.checkbox{
            label = "Done",
            checked = item.category == "done",
            on_change = function(v) set_status(item, v and "DONE" or "TODO") end,
          },
          ui.button("★", {
            on_click = function() set(item, "rating", 5) end,
          }),
        },
      }
    end), { columns = 2, gap = 10 }),
  }
end
/* css */
.summary { border-left: 3px solid var(--accent); }
.demo-card { display: flex; flex-direction: column; gap: 6px; }
\`\`\`

## Handlers

\`on_click\` and \`on_change\` are Lua functions. Only handlers can modify the graph — using the same
editing functions as transforms: \`set\`, \`set_status\`, \`add_tag\`, \`append\`… Changes made by a
handler are a single undo step and re-render the card. A checkbox's \`on_change\` receives
\`true\` / \`false\`. Mutations are not allowed during rendering.

## CSS

Every view renders inside its own shadow root: its CSS does not leak out, while the app's theme
variables (\`var(--fg)\`, \`var(--line)\`, \`var(--accent)\`, \`var(--bg-secondary)\`…) and dark mode
work inside. Use \`class\` for your own classes; built-in ones (\`.ui-card\`, \`.ui-title\`, \`.ui-badge\`,
etc.) can also be styled. For security, \`url(…)\`, \`@import\`, \`image-set(…)\`, \`src:\`, and
\`position: fixed\` are stripped so an external graph cannot load remote resources or overlay the app.

## Limits

No HTML or JS — only the elements above. Up to 5,000 elements, nesting depth up to 32, text up to
20,000 characters. Rendering has a 200 ms budget (for cards, across all cards in the result). Errors
are shown in place of the view.

Plugins (\`.ntpd/plugins/\`) can also register views via \`plugin.view{ … }\` — a query view or a
card; a page with the same name takes precedence.
`;

const TYPES_EN = `
Any tag is already a type: a block with \`#Book\` has type \`Book\`, even if nothing else is defined
about it. To give a type its own fields, icon, statuses, or parent types, **declare** it by creating
a page with the same name and \`kind: type\` in its frontmatter. Everything is plain YAML at the top
of the page file and can be edited by hand.

## Frontmatter

Page properties are YAML between two \`---\` lines at the very top of the file, before blocks:

\`\`\`md
---
kind: type
icon: book
---
- regular page blocks
\`\`\`

From the app: right-click the page title → "Add property" (once properties exist, click "+ property"
below them). Type \`ki\` to get the \`kind\` suggestion, then pick a value from the list.

## kind: what a page represents

| \`kind\` | What the page is | What it defines |
|---|---|---|
| \`type\` | type: a tag with a declared schema | \`properties\`, \`extends\`, \`icon\`, \`card\`, \`views\` |
| \`property\` | shared property definition by key | \`type\`, \`values\`, \`show\`… — same as a single property below |
| \`view\` | custom Lua view | code and styles — see the "Views" guide |

Without \`kind\`, a page is just a regular page. The folder a file lives in does not matter.

## Objects

An object of a type is either:

- a block with a tag: \`- Dune #Book\` or property \`tags:: Book\`;
- a page with \`tags: [Book]\` in its frontmatter.

An object can have multiple types (\`#Book #Favorite\`): fields from all types are combined.

## Type page

| Key | Meaning |
|---|---|
| \`kind: type\` | turns the page into a type |
| \`extends: Media\` | parent type (or a list: \`[Media, Owned]\`) |
| \`icon: book\` | emoji or icon name: \`book\`, \`bug\`, \`person\`, \`film\`, \`idea\`, \`project\`… — shown instead of \`#\` on tags |
| \`properties:\` | object fields (see below) |
| \`card:\` | card layout in gallery, kanban, and boards — see "Views" |
| \`views:\` | custom views for the type: \`{ card: Shelf }\` |

Fields are easiest to edit right on the type page: click "+ Add property", and click any property to
open its editor. It writes the exact same \`properties:\` YAML you would write by hand.

## Type properties

Three forms, freely mixable:

\`\`\`yaml
properties:
  author: text                                   # value type only
  rating: { type: number, min: 1, max: 5, display: stars }
  status: { use: book-status }                   # reuse from property page book-status
\`\`\`

Or just a list of keys — definitions are taken from property pages, defaulting to text:
\`properties: [author, rating]\`.

| Field | Value |
|---|---|
| \`type\` | \`text\`, \`number\`, \`enum\`, \`date\`, \`ref\`, \`image\`, \`url\`, \`bool\` |
| \`values\` | enum values: \`[sf, drama]\` or \`{ sf: { color: blue }, drama: { color: red } }\` |
| \`many\` | \`true\` — multiple comma-separated values |
| \`min\`, \`max\`, \`display\` | for numbers; \`display: stars\` or \`progress\` |
| \`to\` | for \`ref\`: target type of referenced objects (\`to: Person\`) |
| \`description\` | tooltip shown on hover |
| \`show\` | \`always\` — shown even when empty; \`filled\` — only when set; \`hidden\` — hidden until expanded |
| \`workflow\`, \`cycle\`, \`task\` | status markers, see below |

Colors: \`red\`, \`orange\`, \`yellow\`, \`green\`, \`teal\`, \`blue\`, \`purple\`, \`pink\`, \`gray\`.
Specifying \`values\` without \`type\` already makes a property an enum.

## Property page

When several types share the same field, define it once on a page with \`kind: property\`. Its name
is the key (or set \`key:\` if the key used in blocks differs):

\`\`\`yaml
# page "rating"
---
kind: property
type: number
display: stars
max: 5
---
\`\`\`

That definition applies to the key everywhere, even on untyped blocks. A type includes it via a list
(\`properties: [rating]\`) or \`{ use: rating }\` under another key.

## Inheritance

\`extends\` makes a type a subtype:

\`\`\`yaml
# Media
kind: type
properties:
  year: number
  rating: { type: number, display: stars, max: 5 }
card: { subtitle: year, badges: [rating] }
\`\`\`

\`\`\`yaml
# Book
kind: type
extends: Media
icon: book
properties:
  author: { type: ref, to: Person }
  rating: { type: number, display: progress, max: 10 }
\`\`\`

- **Properties** merge down the chain: \`#Book\` has \`author\`, \`year\`, and \`rating\`. If both child
  and parent define the same key, the closer one wins — here \`Book\`'s \`rating\` goes up to 10 as a
  progress bar.
- **Card** is inherited from the nearest ancestor that defines one: \`Book\` without its own \`card:\`
  uses \`Media\`'s card.
- **Views** (\`views:\`) are inherited; a child overrides them by name.
- **Queries**: \`objects("Media")\` includes books; \`objects("Media", { exact = true })\` excludes
  subtypes; \`where{ type = "Media" }\` also includes subtypes.
- Multiple parents are supported: \`extends: [Media, Owned]\`; closer ancestors take precedence.
- A cycle (\`A\` → \`B\` → \`A\`) or missing parent triggers a warning and that link is ignored.

On a type page, inherited fields are shown in the schema with a link to the parent — edit them there.

## Statuses: workflow

An enum with \`workflow: true\` defines status markers: a keyword at the start of a block
(\`- FIXING Parser crashes #Bug\`), cycled with \`Ctrl+Enter\`. Each value belongs to one of the
categories \`todo\`, \`active\`, \`done\`, or \`canceled\`; if values specify \`category\`, \`workflow: true\`
can be omitted.

\`\`\`yaml
# Bug
kind: type
properties:
  status:
    values:
      NEW:    { category: todo }
      FIXING: { category: active, color: orange }
      CLOSED: { category: done }
    cycle: [NEW, FIXING, CLOSED]
\`\`\`

- \`cycle\` — cycling order (defaults to all non-canceled statuses).
- \`task: false\` — markers still work, but objects are not counted as tasks (\`tasks()\`, counters).
- A block with \`TODO\` / \`DOING\` / \`DONE\` without such a tag is an instance of the built-in \`Task\`
  type. A \`Task\` page with \`kind: type\` extends or replaces its statuses and fields (\`priority\`,
  \`deadline\`, \`scheduled\`).

## When something doesn't match

The schema guides rather than forbids: a value outside the enum, not a number, or out of \`min\`/\`max\`
gets a wavy underline with the reason on hover. The file is still saved as written. The schema
reloads automatically after every page edit — no restart needed.
`;

const VOICE_RU = `
Голосовые заметки предназначены для записи групповых разговоров, созвонов и быстрых идей с
дальнейшей обработкой через ИИ в MCP — резюмированием в заметке или сразу на доске.

## Как устроены записи в графе

- Аудиофайлы сохраняются в \`assets/voice-YYYYMMDD-HHMMSS.<ext>\` (сжатый голосовой битрейт
  ~32 кбит/с — около 14 МБ/час, дедупликация по SHA-256).
- Блок создаётся как обычная заметка с тегом \`#voice\` (без принудительного \`TODO\` — при желании
  можно вручную сделать её задачей по \`Cmd+Enter\`):

\`\`\`markdown
- Созвон команды #voice
  duration:: 12:34
  source:: mic+system
  participants:: Аня, Борис
  ![](assets/voice-20261227-190512.m4a)
  - 02:15 Обсудили релиз
  - 08:40 Решили перенести дедлайн
\`\`\`

- Встроенный тип \`voice\` **не является задачей** (не попадает в \`Task\` / \`tasks()\`), а служебные
  свойства (\`duration\`, \`source\`, \`participants\`, \`recorded\`, \`audio\`)
  **скрыты по умолчанию** под кнопкой «N скрытых свойств» (раскрываются кликом или при редактировании;
  поведение можно переопределить своей страницей типа \`voice\`).
- Во время записи плавающую панель можно свернуть в компактную капсулу и параллельно листать
  страницы, делать пометки на доске и добавлять **живые таймкод-метки** — они сохранятся
  дочерними блоками.

Голосовые заметки в этом графе:

\`\`\`query
return objects("voice")
\`\`\`

## Работа на досках vs в заметках

- Если начать запись находясь на доске, появляется галочка **«Сохранить карточкой на текущую доску»**
  (также работает drag-and-drop аудио прямо на холст). Создаётся локальная Markdown-карточка со
  встроенным плеером.
- Кнопка **«Транскрипт»** добавляет дочерний блок с расшифровкой под записью и раскрывает её.
  Если запись находится на отдельной карточке доски, сначала сохраните её **блоком в журнал**.
- Инструмент \`voice_notes\` в MCP ищет записи в страницах и журналах. Если хочется, чтобы
  аудио-карточка с доски попала в граф и в \`voice_notes\`, используйте у карточки кнопку
  **«Сохранить в граф»** (на доске останется живая ссылка). Для резюмирования разговора на доске
  удобнее хранить саму запись в журнале/заметке, а итоги выкладывать на доску через \`create_board\` /
  \`add_board_elements\`.

## Запись звука: платформы, права и зависимости

### macOS

- **Микрофон** работает нативно через \`AudioToolbox\`. При первой записи выдайте разрешение:
  *Системные настройки → Конфиденциальность и безопасность → Микрофон → ntpd*.
- **Микрофон + Система / Система** (для онлайн-созвонов в Zoom, Meet, Telegram, Discord) работает
  нативно на **macOS 14.2+** через CoreAudio Process Tap — виртуальные драйверы вроде BlackHole
  не нужны. Выдайте разрешение: *Системные настройки → Конфиденциальность и безопасность →
  Запись экрана и системного аудио* (раздел «Только системное аудио»).
- **Сжатие** в 32 кбит/с AAC (\`.m4a\`) выполняется встроенным \`/usr/bin/afconvert\` — ничего
  дополнительно устанавливать не требуется.

### Linux (PipeWire / PulseAudio)

Для нативной записи микрофона (\`@DEFAULT_SOURCE@\`) и системного звука (\`@DEFAULT_MONITOR@\`)
нужен \`parecord\`, а для сжатия в 32 кбит/с Opus (\`.ogg\`) — \`ffmpeg\` (или \`opusenc\` из \`opus-tools\`).
Без \`ffmpeg\`/\`opusenc\` запись сохранится в несжатом \`.wav\`.

\`\`\`sh
# Arch Linux / CachyOS
sudo pacman -S pipewire-pulse ffmpeg

# Ubuntu / Debian
sudo apt install pipewire-pulse ffmpeg
\`\`\`

### iPhone / iPad и Telegram-бот

- На **iPhone / iPad** запись с микрофона идёт через WebView (\`MediaRecorder\`, \`.m4a\`).
- Голосовые и аудиосообщения, отправленные в \`ntpd-bot\`, автоматически сохраняются в
  \`assets/voice-*.ogg\` с \`#voice\`, \`duration::\` и \`source:: telegram\`.
- В приложении также работают перетаскивание аудиофайлов (drag-and-drop на страницу или доску),
  импорт файла (\`/Импорт аудио\`) и кнопка микрофона в шапке.

## Настройка транскрибации (Whisper / STT API)

Транскрибация опциональна: если ваш ИИ-клиент мультимодальный, он может читать аудиофайл напрямую
по пути \`abs_path\` из MCP. Для текстовых моделей и кнопки **«Транскрипт»** на плеере можно
настроить локальный Whisper или внешний STT API.

Приоритет настроек: \`.ntpd/config.toml\` (секция \`[voice]\`, синхронизируется через git) →
\`~/.config/ntpd/voice.toml\` (**локальный файл на этой машине — рекомендуется для путей к моделям
и CLI**) → переменные окружения (\`NTPD_STT_URL\`, \`NTPD_STT_MODEL\`, \`NTPD_STT_API_KEY_ENV\`,
\`NTPD_VOICE_LANG\`).

> **Важно для macOS (.app):** GUI-приложения на macOS запускаются с минимальным \`PATH\` (без
> \`/opt/homebrew/bin\` и \`~/.local/bin\`). Чтобы кнопка «Транскрипт» работала прямо из \`ntpd.app\`,
> указывайте в \`transcribe_cmd\` **полный путь к бинарнику** (проверить можно через \`which mlx_whisper\`
> или \`which whisper-cli\`).

### Вариант 1: локально на Mac Apple Silicon (\`mlx-whisper\`)

Быстрый вариант на GPU Apple Silicon с отличным качеством русского языка:

\`\`\`sh
brew install ffmpeg
uv tool install mlx-whisper    # или: pipx install mlx-whisper
which mlx_whisper              # подставьте этот путь ниже
\`\`\`

Создайте \`~/.config/ntpd/voice.toml\`:

\`\`\`toml
language = "ru"
transcribe_cmd = [
  "/Users/YOU/.local/bin/mlx_whisper",
  "--model", "mlx-community/whisper-large-v3-turbo",
  "--output-format", "txt",
  "--output-dir", "{dir}",
  "--language", "{lang}",
  "{file}"
]
\`\`\`

### Вариант 2: локально на Linux / CPU / NVIDIA (\`whisper.cpp\`)

\`\`\`sh
# macOS
brew install whisper-cpp

# Arch Linux (AUR)
yay -S whisper.cpp
\`\`\`

Скачайте модель (например \`ggml-large-v3-turbo-q5_0.bin\` или \`ggml-medium.bin\`) и пропишите
в \`~/.config/ntpd/voice.toml\`:

\`\`\`toml
language = "ru"
transcribe_cmd = [
  "/opt/homebrew/bin/whisper-cli",
  "-m", "/Users/YOU/models/ggml-large-v3-turbo-q5_0.bin",
  "--no-timestamps",
  "-l", "{lang}",
  "-f", "{file}"
]
\`\`\`

Доступные плейсхолдеры в \`transcribe_cmd\`:
- \`{file}\` — полный путь к аудиофайлу;
- \`{dir}\` — временная папка (если утилита пишет \`<stem>.txt\`, \`ntpd\` прочтёт его сам; иначе возьмёт \`stdout\`);
- \`{stem}\` — имя файла без расширения;
- \`{lang}\` — код языка из \`language\` или параметра вызова.

### Вариант 3: облачный STT API (OpenAI / Groq / локальный сервер)

**Никогда не пишите API-ключ в \`.ntpd/config.toml\`** (он коммитится в git и блокируется сканером
секретов). Ключ можно передать через \`env\` или сохранить в локальном файле, как в варианте 4:

\`\`\`toml
# ~/.config/ntpd/voice.toml
language = "ru"
stt_url = "https://api.openai.com/v1/audio/transcriptions"
stt_model = "whisper-1"           # или "gpt-4o-transcribe" / для Groq: "whisper-large-v3-turbo"
stt_api_key_env = "OPENAI_API_KEY"
\`\`\`

Для вызова HTTP API используется системный \`curl\` (предустановлен в macOS и Linux).

### Вариант 4: OpenRouter

Вместо настроек из варианта 3 можно вставить ссылку на страницу STT-модели.
Ключ \`stt_api_key\` читается только из локального файла и только для указанного в нём \`stt_url\`.
Он хранится открытым текстом: ограничьте доступ командой \`chmod 600 ~/.config/ntpd/voice.toml\`.
Если оставить поле пустым, ntpd проверит переменную окружения \`OPENROUTER_API_KEY\`.

\`\`\`toml
# ~/.config/ntpd/voice.toml
[voice]
stt_url = "https://openrouter.ai/microsoft/mai-transcribe-2.5"
stt_api_key = ""  # вставьте ключ между кавычками
\`\`\`

Также подойдут \`https://openrouter.ai/api/v1\` и \`https://openrouter.ai/api/v1/audio/transcriptions\`.
Для них модель по умолчанию — \`openai/whisper-1\`. Явный \`stt_model\` (например, \`deepgram/nova-3\`)
важнее модели из ссылки. Если задан \`transcribe_cmd\`, уберите его: локальная команда имеет приоритет.
Лимит OpenRouter для загрузки через multipart — 25 МБ.

## Как прокинуть MCP и обрабатывать записи через ИИ

Добавьте \`ntpd mcp\` в конфиг вашего ИИ-клиента (Claude Desktop, Cursor, Antigravity и т.д.):

\`\`\`json
{
  "mcpServers": {
    "ntpd": {
      "command": "ntpd",
      "args": ["mcp"],
      "env": {
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
\`\`\`

- Если нужный граф не совпадает с последним открытым в приложении, передайте путь явно:
  \`"args": ["--graph", "/путь/к/графу", "mcp"]\`.
- Блок \`env\` нужен только при использовании облачного STT API или переменной \`WHISPER_MODEL\`.
- Убедитесь, что бинарник \`ntpd\` доступен в \`PATH\` (или укажите полный путь, например
  \`/opt/homebrew/bin/ntpd\` на macOS).

### Инструменты MCP для голоса и досок

| Инструмент | Что делает |
|---|---|
| \`voice_notes\` | Список голосовых заметок (по умолчанию \`all\`, плюс фильтр \`open\` / \`closed\`), живые таймкод-метки, метаданные и \`abs_path\` к аудиофайлу |
| \`transcribe_voice\` | Запускает локальный Whisper / STT API и сохраняет расшифровку дочерними блоками (\`save: true\`) |
| \`delete_voice_audio\` | Удаляет исходный аудиофайл из \`assets/\`, оставляя заметку, транскрипт и ссылку на итоги (опционально \`mark_done: true\`) |
| \`list_boards\` / \`get_board\` | Список досок и чтение элементов доски |
| \`create_board\` / \`add_board_elements\` | Создание доски и добавление фреймов, карточек, стикеров, ссылок и стрелок (временные \`id\` в \`from\`/\`to\` связываются автоматически) |
| \`update_board_elements\` / \`remove_board_elements\` | Правка и удаление элементов на доске |

### Типичный сценарий с ИИ

1. Запишите групповой разговор (или импортируйте аудиофайл / запись из Telegram), при желании
   накидывая короткие таймкод-метки во время встречи.
2. Попросите агента в MCP: *«Разбери открытые голосовые заметки: сделай резюме и задачи на отдельной
   странице и разложи ключевые темы со связями на новой доске»*.
3. После проверки итогов попросите: *«Удали исходное аудио этой записи, чтобы не занимало место в git»* —
   агент вызовет \`delete_voice_audio\`, оставив текст, транскрипт и ссылку на доску.
`;

const VOICE_EN = `
Voice notes are built for recording group conversations, online calls, and quick ideas so an AI
agent can process them over MCP and summarize them into a note or directly onto a board.

## How voice notes live in the graph

- Audio files are saved to \`assets/voice-YYYYMMDD-HHMMSS.<ext>\` (speech-tuned ~32 kbps — roughly
  14 MB/hour, SHA-256 deduplicated).
- Each recording creates a plain \`#voice\` block (without forcing \`TODO\` — you can still add a
  task marker manually whenever you want):

\`\`\`markdown
- Team sync #voice
  duration:: 12:34
  source:: mic+system
  participants:: Alice, Bob
  ![](assets/voice-20261227-190512.m4a)
  - 02:15 Discussed release scope
  - 08:40 Agreed to ship Friday
\`\`\`

- The built-in \`voice\` type is **not a Task** (it stays out of \`tasks()\`), and its metadata
  properties (\`duration\`, \`source\`, \`participants\`, \`recorded\`, \`audio\`) are
  **hidden by default** behind the "N hidden properties" pill (click to reveal, or override via your
  own \`voice\` type page).
- While recording, minimize the floating panel into a compact pill so you can browse notes, draw on
  a board, and drop **live timestamp markers** — saved as child blocks.

Voice notes in this graph:

\`\`\`query
return objects("voice")
\`\`\`

## Boards vs. notes

- Starting a recording on a board enables **"Save as card on current board"** (dragging audio files
  onto a board also creates a playable card).
- **Transcribe** adds a child block below the recording and expands the voice note.
  For a standalone board card, save it **as journal block** first.
- MCP's \`voice_notes\` scans pages and journals. Use **"Save to graph"** on a board card if you want
  it tracked in pages and \`voice_notes\`, or record into a journal and let AI summarize onto a board
  with \`create_board\` / \`add_board_elements\`.

## Audio capture: platforms, permissions & dependencies

### macOS

- **Microphone** uses native \`AudioToolbox\`. Grant permission in
  *System Settings → Privacy & Security → Microphone → ntpd*.
- **Mic + System / System** (for Zoom, Meet, Discord, Slack calls) uses native CoreAudio Process
  Tap on **macOS 14.2+** — no virtual audio drivers like BlackHole required. Grant permission in
  *System Settings → Privacy & Security → Screen & System Audio Recording* ("System Audio Recording Only").
- **Compression** to 32 kbps AAC (\`.m4a\`) uses macOS's built-in \`/usr/bin/afconvert\` — zero extra installs.

### Linux (PipeWire / PulseAudio)

Native mic (\`@DEFAULT_SOURCE@\`) and system audio (\`@DEFAULT_MONITOR@\`) capture requires \`parecord\`,
and 32 kbps Opus (\`.ogg\`) compression uses \`ffmpeg\` (or \`opusenc\` from \`opus-tools\`). Without an
encoder, recordings fall back to uncompressed \`.wav\`.

\`\`\`sh
# Arch Linux / CachyOS
sudo pacman -S pipewire-pulse ffmpeg

# Ubuntu / Debian
sudo apt install pipewire-pulse ffmpeg
\`\`\`

### iPhone / iPad & Telegram bot

- On **iPhone / iPad**, microphone recording uses WebView \`MediaRecorder\` (\`.m4a\`).
- Voice messages and audio files sent to \`ntpd-bot\` are saved to \`assets/voice-*.ogg\` as
  \`#voice\` blocks with \`duration::\` and \`source:: telegram\`.
- Drag-and-drop onto pages or boards, \`/Import audio\`, and the header mic button all work out of the box.

## Configuring transcription (Whisper / STT API)

Transcription is optional: multimodal AI clients can inspect the audio file directly via \`abs_path\`
returned by MCP. For text-only models and the inline **Transcribe** button on the audio player,
configure a local Whisper CLI or an OpenAI-compatible STT API.

Config precedence: \`.ntpd/config.toml\` (\`[voice]\` section, tracked in git) →
\`~/.config/ntpd/voice.toml\` (**machine-local, recommended for CLI/model paths**) → environment
variables (\`NTPD_STT_URL\`, \`NTPD_STT_MODEL\`, \`NTPD_STT_API_KEY_ENV\`, \`NTPD_VOICE_LANG\`).

> **macOS \`.app\` tip:** GUI apps on macOS launch with a minimal \`PATH\` (without \`/opt/homebrew/bin\`
> or \`~/.local/bin\`). Use the **absolute binary path** in \`transcribe_cmd\` (find it with
> \`which mlx_whisper\` or \`which whisper-cli\`) so the in-app Transcribe button always finds it.

### Option 1: local on Apple Silicon (\`mlx-whisper\`)

\`\`\`sh
brew install ffmpeg
uv tool install mlx-whisper    # or: pipx install mlx-whisper
which mlx_whisper              # paste this path below
\`\`\`

Create \`~/.config/ntpd/voice.toml\`:

\`\`\`toml
language = "en"
transcribe_cmd = [
  "/Users/YOU/.local/bin/mlx_whisper",
  "--model", "mlx-community/whisper-large-v3-turbo",
  "--output-format", "txt",
  "--output-dir", "{dir}",
  "--language", "{lang}",
  "{file}"
]
\`\`\`

### Option 2: local on Linux / CPU / NVIDIA (\`whisper.cpp\`)

\`\`\`sh
# macOS
brew install whisper-cpp

# Arch Linux (AUR)
yay -S whisper.cpp
\`\`\`

Download a model (e.g. \`ggml-large-v3-turbo-q5_0.bin\`) and add to \`~/.config/ntpd/voice.toml\`:

\`\`\`toml
language = "en"
transcribe_cmd = [
  "/opt/homebrew/bin/whisper-cli",
  "-m", "/Users/YOU/models/ggml-large-v3-turbo-q5_0.bin",
  "--no-timestamps",
  "-l", "{lang}",
  "-f", "{file}"
]
\`\`\`

Supported placeholders in \`transcribe_cmd\`:
- \`{file}\` — absolute path to the audio file;
- \`{dir}\` — temporary output directory (if a \`<stem>.txt\` file is written there, \`ntpd\` reads it; otherwise \`stdout\` is used);
- \`{stem}\` — filename without extension;
- \`{lang}\` — language code.

### Option 3: cloud OpenAI-compatible STT API (OpenAI / Groq / self-hosted)

**Never store API keys in \`.ntpd/config.toml\`** (it is tracked in git and flagged by the secret
scanner). Pass the key via \`env\` or use a local file as in option 4:

\`\`\`toml
# ~/.config/ntpd/voice.toml
language = "en"
stt_url = "https://api.openai.com/v1/audio/transcriptions"
stt_model = "whisper-1"           # or "gpt-4o-transcribe" / Groq: "whisper-large-v3-turbo"
stt_api_key_env = "OPENAI_API_KEY"
\`\`\`

HTTP requests use the system \`curl\` binary.

### Option 4: OpenRouter

Instead of the settings in option 3, paste an STT model page URL. The app reads \`stt_api_key\`
only from the local file and only for the \`stt_url\` in that file. The key is stored in plain text:
restrict access with \`chmod 600 ~/.config/ntpd/voice.toml\`. Leave the field empty to use the
\`OPENROUTER_API_KEY\` environment variable instead.

\`\`\`toml
# ~/.config/ntpd/voice.toml
[voice]
stt_url = "https://openrouter.ai/microsoft/mai-transcribe-2.5"
stt_api_key = ""  # paste the key between the quotes
\`\`\`

You can also use \`https://openrouter.ai/api/v1\` or \`https://openrouter.ai/api/v1/audio/transcriptions\`.
Both default to \`openai/whisper-1\`. An explicit \`stt_model\` (e.g. \`deepgram/nova-3\`) overrides
the model in the URL. Remove any \`transcribe_cmd\` as local commands take precedence.
OpenRouter limits multipart uploads to 25 MB.

## Connecting MCP & processing with AI

Add \`ntpd mcp\` to your AI client's MCP config (Claude Desktop, Cursor, Antigravity, etc.):

\`\`\`json
{
  "mcpServers": {
    "ntpd": {
      "command": "ntpd",
      "args": ["mcp"],
      "env": {
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
\`\`\`

- To pin a specific graph instead of following the last opened one, pass \`"args": ["--graph", "/path/to/graph", "mcp"]\`.
- \`env\` is only needed for cloud STT API keys or \`WHISPER_MODEL\`.
- Ensure \`ntpd\` is on \`PATH\` or provide its full path (e.g. \`/opt/homebrew/bin/ntpd\` on macOS).

### Voice & Board MCP tools

| Tool | Purpose |
|---|---|
| \`voice_notes\` | Lists voice notes (defaults to \`all\`, optional \`open\` / \`closed\` filter), live timestamp markers, metadata, and audio \`abs_path\` |
| \`transcribe_voice\` | Runs local Whisper / STT API and optionally saves the transcript as child blocks (\`save: true\`) |
| \`delete_voice_audio\` | Deletes the audio binary from \`assets/\` while keeping the note, transcript, and summary links (optional \`mark_done: true\`) |
| \`list_boards\` / \`get_board\` | Lists boards and reads board elements |
| \`create_board\` / \`add_board_elements\` | Creates a board and adds frames, cards, stickies, refs, and arrows (temporary \`id\`s in \`from\`/\`to\` are remapped automatically) |
| \`update_board_elements\` / \`remove_board_elements\` | Updates or removes elements on a board |

### Typical AI workflow

1. Record a group conversation (or import an audio file / Telegram recording), adding quick
   timestamp markers during the discussion if helpful.
2. Ask your MCP agent: *"Review open voice notes, summarize decisions and TODO action items on a
   new page, and lay out the key topics and connections on a board."*
3. Once verified, ask: *"Delete the raw audio for this voice note"* — the agent calls
   \`delete_voice_audio\`, keeping the note, transcript, and board link while freeing git space.
`;

const GUIDES_RU: Guide[] = [
  { id: "types", title: "Типы и свойства", summary: "Frontmatter, kind, страницы типов и свойств, наследование через extends, статусы", md: TYPES_RU },
  { id: "queries", title: "Запросы", summary: "Блоки ```query: источники, where, даты, сортировка, группы, трансформации", md: QUERIES_RU },
  { id: "views", title: "Представления", summary: "Карточки типов, переключатель видов, свои виды на Lua: элементы, обработчики, CSS", md: VIEWS_RU },
  { id: "voice", title: "Голосовые заметки и MCP", summary: "Запись разговоров и системного звука, Whisper/STT и резюмирование через ИИ", md: VOICE_RU },
];

const GUIDES_EN: Guide[] = [
  { id: "types", title: "Types & Properties", summary: "Frontmatter, kind, type and property pages, inheritance with extends, workflows", md: TYPES_EN },
  { id: "queries", title: "Queries", summary: "```query blocks: sources, where, dates, sorting, grouping, transforms", md: QUERIES_EN },
  { id: "views", title: "Views", summary: "Type cards, view switcher, custom Lua views: elements, handlers, CSS", md: VIEWS_EN },
  { id: "voice", title: "Voice Notes & MCP", summary: "Recording calls & system audio, Whisper/STT setup, and AI board summaries", md: VOICE_EN },
];

export const GUIDES: Guide[] = GUIDES_RU;

export const guides = (): Guide[] => (lang() === "ru" ? GUIDES_RU : GUIDES_EN);

export const guide = (id: string) => guides().find((g) => g.id === id);
