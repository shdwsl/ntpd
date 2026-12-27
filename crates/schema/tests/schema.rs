use ntpd_model::Graph;
use ntpd_schema::{Category, Object, PropType, Schema};
use std::fs;

fn graph(files: &[(&str, &str)]) -> (tempfile::TempDir, Graph) {
    let dir = tempfile::tempdir().unwrap();
    for (path, text) in files {
        let p = dir.path().join(path);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }
    let (g, _) = Graph::open(dir.path()).unwrap();
    (dir, g)
}

const MEDIA: &str = "---\nkind: type\nicon: film\nproperties:\n  rating: { type: number, min: 1, max: 5, display: stars }\n  status: { values: [want, doing, done] }\n---\n";
const BOOK: &str = "---\nkind: type\nextends: '[[Media]]'\nproperties:\n  author: { type: ref, to: Person }\n  status:\n    values:\n      WANT: { category: todo }\n      READING: { category: active, color: blue }\n      READ: { category: done }\n  isbn: { use: isbn-code }\n---\n";
const ISBN: &str = "---\nkind: property\nkey: isbn-code\ntype: text\ndescription: ISBN-13\n---\n";

#[test]
fn types_inherit_and_override() {
    let (_d, g) = graph(&[
        ("pages/Media.md", MEDIA),
        ("pages/Book.md", BOOK),
        ("pages/ISBN.md", ISBN),
    ]);
    let s = Schema::build(&g);
    assert!(s.warnings.is_empty(), "{:?}", s.warnings);
    let book = s.get("book").unwrap();
    assert_eq!(book.ancestors, ["Media"]);
    let keys: Vec<&str> = book.properties.iter().map(|p| p.key.as_str()).collect();
    assert_eq!(keys, ["author", "status", "isbn", "rating"]);
    let status = &book.properties[1];
    assert_eq!(status.ty, PropType::Enum);
    assert_eq!(status.values[1].name, "READING");
    assert_eq!(status.values[1].category, Some(Category::Active));
    assert_eq!(
        status.source, "Book",
        "own definition wins over the inherited one"
    );
    let isbn = &book.properties[2];
    assert_eq!(
        (isbn.ty, isbn.description.as_deref()),
        (PropType::Text, Some("ISBN-13"))
    );
    let rating = &book.properties[3];
    assert_eq!(
        (
            rating.max,
            rating.display.as_deref(),
            rating.source.as_str()
        ),
        (Some(5.0), Some("stars"), "Media")
    );
    assert!(s.is_a("Book", "media") && !s.is_a("Media", "Book"));
}

#[test]
fn objects_are_tagged_blocks_and_pages() {
    let (_d, g) = graph(&[
        ("pages/Media.md", MEDIA),
        ("pages/Book.md", BOOK),
        ("pages/Dune.md", "---\ntags: [Book]\n---\n- notes\n"),
        (
            "journals/2026-10-30.md",
            "- Solaris #Book\n- Alien #Media\n- Stalker\n  tags:: Media, Other\n- plain #other\n",
        ),
    ]);
    let s = Schema::build(&g);
    let names = |objs: Vec<Object>| -> Vec<String> {
        objs.into_iter()
            .map(|o| match o {
                Object::Page(p) => g.page(p).unwrap().name.clone(),
                Object::Block(b) => g.block(b).unwrap().content.clone(),
            })
            .collect()
    };
    assert_eq!(
        names(s.objects(&g, "Media", false)),
        ["Solaris #Book", "Alien #Media", "Stalker", "Dune"]
    );
    assert_eq!(
        names(s.objects(&g, "Media", true)),
        ["Alien #Media", "Stalker"]
    );
    assert_eq!(
        names(s.objects(&g, "book", false)),
        ["Solaris #Book", "Dune"]
    );
    let props = s.properties_for(&s.block_types("x #Book", &[]), &["rating"]);
    assert_eq!(props.len(), 4);
}

#[test]
fn broken_definitions_warn() {
    let (_d, g) = graph(&[
        (
            "pages/A.md",
            "---\nkind: type\nextends: B\nproperties:\n  x: weird\n---\n",
        ),
        ("pages/B.md", "---\nkind: type\nextends: A\n---\n"),
        (
            "pages/C.md",
            "---\nkind: type\nextends: Nope\nproperties:\n  y: { use: missing }\n---\n",
        ),
    ]);
    let s = Schema::build(&g);
    assert_eq!(s.get("A").unwrap().properties[0].ty, PropType::Text);
    assert_eq!(s.get("A").unwrap().ancestors, ["B"]);
    let w = s.warnings.join("\n");
    for needle in [
        "unknown type \"weird\"",
        "cycle",
        "Nope doesn't exist",
        "no property page \"missing\"",
    ] {
        assert!(w.contains(needle), "{needle} not in:\n{w}");
    }
}

#[test]
fn workflows_resolve_markers_by_type() {
    let bug = "---\nkind: type\nproperties:\n  status:\n    values:\n      NEW: { category: todo }\n      FIXING: { category: active }\n      CLOSED: { category: done }\n      WONTFIX: { category: canceled }\n---\n";
    let book = "---\nkind: type\nproperties:\n  status:\n    workflow: true\n    task: false\n    values: [WANT, READING, READ]\n    cycle: [WANT, READING, READ]\n---\n";
    let (_d, g) = graph(&[("pages/Bug.md", bug), ("pages/Book.md", book)]);
    let s = Schema::build(&g);
    let w = s.workflow_for(&["Bug".into()]);
    assert!(w.workflow && w.task);
    assert_eq!(
        w.cycle,
        ["NEW", "FIXING", "CLOSED"],
        "canceled stays out of the cycle"
    );

    let m = s.marker("FIXING crash #Bug", &[]).unwrap();
    assert_eq!((m.word.as_str(), m.category), ("FIXING", Category::Active));
    assert_eq!(
        s.marker("TODO crash #Bug", &[]),
        None,
        "a typed block uses its own statuses"
    );
    assert_eq!(
        s.marker("TODO plain", &[]).unwrap().category,
        Category::Todo
    );
    assert_eq!(
        s.marker("DOING plain", &[]).unwrap().category,
        Category::Active
    );
    assert_eq!(
        s.marker("NOW plain", &[]),
        None,
        "Logseq's LATER / NOW aren't statuses"
    );
    assert_eq!(s.marker("FIXING plain", &[]), None);
    let read = s.marker("READ Dune #Book", &[]).unwrap();
    assert_eq!(
        read.category,
        Category::Done,
        "last value without a category is done"
    );
    assert!(!read.task);
    let tagged = s
        .marker("NEW crash", &[("tags".into(), "Bug".into())])
        .unwrap();
    assert_eq!(tagged.word, "NEW");
}

#[test]
fn task_type_overrides_builtin_workflow() {
    let task = "---\nkind: type\nproperties:\n  status:\n    values:\n      OPEN: { category: todo }\n      SHUT: { category: done }\n---\n";
    let (_d, g) = graph(&[("pages/Task.md", task)]);
    let s = Schema::build(&g);
    assert_eq!(s.marker("OPEN thing", &[]).unwrap().word, "OPEN");
    assert_eq!(s.marker("TODO thing", &[]), None);
}

#[test]
fn cards_are_inherited() {
    let media = "---\nkind: type\ncard:\n  cover: poster\n  badges: [genre, year]\n---\n";
    let film = "---\nkind: type\nextends: Media\n---\n";
    let book = "---\nkind: type\nextends: Media\ncard: { cover: cover, subtitle: author }\n---\n";
    let (_d, g) = graph(&[
        ("pages/Media.md", media),
        ("pages/Film.md", film),
        ("pages/Book.md", book),
    ]);
    let s = Schema::build(&g);
    let f = s.get("Film").unwrap().card.clone().unwrap();
    assert_eq!(
        (f.cover.as_deref(), f.badges.clone()),
        (Some("poster"), vec!["genre".to_owned(), "year".to_owned()])
    );
    let b = s.get("Book").unwrap().card.clone().unwrap();
    assert_eq!(
        (b.cover.as_deref(), b.subtitle.as_deref()),
        (Some("cover"), Some("author"))
    );
}

#[test]
fn a_marker_makes_a_task_without_the_tag() {
    let (_d, g) = graph(&[
        ("pages/Book.md", BOOK),
        ("pages/Media.md", MEDIA),
        ("pages/ISBN.md", ISBN),
        ("pages/Bug.md", "---\nkind: type\nextends: Task\n---\n"),
        (
            "journals/2026-11-09.md",
            "- TODO купить #home\n- WANT Дюна #Book\n- просто текст\n- DONE починить #Bug\n",
        ),
    ]);
    let s = Schema::build(&g);
    assert!(
        s.warnings.is_empty(),
        "Task can be extended: {:?}",
        s.warnings
    );
    assert_eq!(s.block_types("TODO купить #home", &[]), ["home", "Task"]);
    assert_eq!(s.block_types("TODO купить", &[]), ["Task"]);
    // A type with its own workflow isn't made a Task; nor is text without a marker.
    assert_eq!(s.block_types("WANT Дюна #Book", &[]), ["Book"]);
    assert!(s.block_types("TODOs are words", &[]).is_empty());
    // Bug extends Task: not Task twice.
    assert_eq!(s.block_types("DONE починить #Bug", &[]), ["Bug"]);
    assert_eq!(s.objects(&g, "Task", false).len(), 2);

    let task = s.get("Task").unwrap();
    let keys: Vec<&str> = task.properties.iter().map(|p| p.key.as_str()).collect();
    assert_eq!(keys, ["status", "priority", "deadline", "scheduled"]);
    assert_eq!(task.properties[2].ty, PropType::Date);
    let bug = s.get("Bug").unwrap();
    assert!(bug.properties.iter().any(|p| p.key == "priority"));
}

#[test]
fn a_task_page_adds_to_the_builtins() {
    let (_d, g) = graph(&[(
        "pages/Task.md",
        "---\nkind: type\nproperties:\n  priority: { values: [A, B, C] }\n  estimate: number\n---\n",
    )]);
    let s = Schema::build(&g);
    let task = s.get("Task").unwrap();
    let keys: Vec<&str> = task.properties.iter().map(|p| p.key.as_str()).collect();
    assert_eq!(
        keys,
        ["status", "priority", "estimate", "deadline", "scheduled"]
    );
    assert_eq!(
        task.properties[1].values[0].name, "A",
        "the page's definition wins"
    );
}

#[test]
fn properties_say_when_they_show() {
    let (_d, g) = graph(&[(
        "pages/Book.md",
        "---\nkind: type\nproperties:\n  author: text\n  isbn: { type: text, show: hidden }\n  due: { type: date, show: filled }\n  odd: { show: sometimes }\n---\n",
    )]);
    let s = Schema::build(&g);
    let show = |k: &str| s.get("Book").unwrap().properties.iter().find(|p| p.key == k).unwrap().show;
    use ntpd_schema::Show;
    assert_eq!(show("author"), Show::Always);
    assert_eq!(show("isbn"), Show::Hidden);
    assert_eq!(show("due"), Show::Filled);
    assert_eq!(show("odd"), Show::Always);
    assert_eq!(s.warnings.len(), 1, "{:?}", s.warnings);
    let task = s.get("Task").unwrap();
    assert!(task.properties.iter().filter(|p| p.key != "status").all(|p| p.show == Show::Filled));
}

#[test]
fn ticket_is_builtin_subtype_of_task() {
    let (_d, g) = graph(&[(
        "journals/2026-12-14.md",
        "- TODO crash on launch #Ticket\n  project:: [[Alpha]]\n  author:: Bob\n  intake_id:: tg-1\n",
    )]);
    let s = Schema::build(&g);
    assert!(s.warnings.is_empty(), "{:?}", s.warnings);

    assert!(s.is_a("Ticket", "Task"));
    assert!(!s.is_a("Task", "Ticket"));

    let ticket = s.get("Ticket").unwrap();
    assert_eq!(ticket.ancestors, ["Task"]);
    let keys: Vec<&str> = ticket.properties.iter().map(|p| p.key.as_str()).collect();
    assert_eq!(
        keys,
        ["project", "author", "intake_id", "status", "priority", "deadline", "scheduled"]
    );
    assert_eq!(ticket.properties[0].ty, PropType::Ref);
    assert_eq!(ticket.properties[0].to.as_deref(), Some("Project"));

    // Because Ticket inherits Task's workflow, block_types has only Ticket (not Task twice),
    // and objects("Task") includes Ticket blocks.
    assert_eq!(s.block_types("TODO crash on launch #Ticket", &[]), ["Ticket"]);
    assert_eq!(s.objects(&g, "Ticket", false).len(), 1);
    assert_eq!(s.objects(&g, "Task", false).len(), 1);
}

#[test]
fn voice_is_builtin_type_with_hidden_props_not_task() {
    let (_d, g) = graph(&[(
        "journals/2026-12-27.md",
        "- Team sync #voice\n  duration:: 05:12\n  source:: mic+system\n  participants:: Alice, Bob\n  recorded:: [[2026-12-27]] 19:00\n  voicememo_id:: vm-1\n  ![](assets/voice-1.m4a)\n",
    )]);
    let s = Schema::build(&g);
    assert!(s.warnings.is_empty(), "{:?}", s.warnings);
    assert!(!s.is_a("voice", "Task"));

    let voice = s.get("voice").unwrap();
    for key in ["duration", "source", "participants", "recorded", "voicememo_id", "audio"] {
        let prop = voice.properties.iter().find(|p| p.key == key).expect(key);
        assert_eq!(prop.show, ntpd_schema::Show::Hidden, "{key} should be hidden by default");
    }
    assert_eq!(s.block_types("Team sync #voice", &[]), ["voice"]);
    assert_eq!(s.objects(&g, "voice", false).len(), 1);
    assert_eq!(s.objects(&g, "Task", false).len(), 0);
    // Explicitly adding a marker makes it a Task too, without losing `#voice`.
    assert_eq!(s.block_types("TODO Team sync #voice", &[]), ["voice", "Task"]);
}
