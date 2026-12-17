use ntpd_api::{Core, EditCmd, Element};
use serde_json::json;
use std::time::{Duration, Instant};

fn el(v: serde_json::Value) -> Element {
    serde_json::from_value(v).unwrap()
}

#[test]
fn board_commands() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::create_dir_all(root.join("pages")).unwrap();
    std::fs::write(root.join("pages/Dune.md"), "- Herbert ^dune01\n- second\n").unwrap();
    let (mut core, _) = Core::open(root).unwrap();

    let out = core
        .run(EditCmd::CreateBoard {
            name: "Ideas?".into(),
        })
        .unwrap();
    assert_eq!(out.boards, vec!["Ideas".to_owned()]);

    // Pasted group: temporary ids are replaced and the arrow follows.
    let out = core
        .run(EditCmd::AddElements {
            board: "ideas".into(),
            elements: vec![
                el(json!({"id": "t1", "type": "card", "x": 0, "y": 0, "w": 200, "h": 100, "text": "a"})),
                el(json!({"id": "t2", "type": "ref", "x": 300, "page": "Dune"})),
                el(json!({"id": "t3", "type": "arrow", "from": "t1", "to": "t2"})),
                el(json!({"id": "", "type": "ref", "block": "dune01"})),
            ],
        })
        .unwrap();
    let [a, b, arrow, blk] = &out.elements[..] else {
        panic!()
    };
    let v = core.board("Ideas").unwrap();
    let arr = v.elements.iter().find(|e| &e.id == arrow).unwrap();
    assert_eq!((arr.from.as_ref(), arr.to.as_ref()), (Some(a), Some(b)));
    assert_eq!(v.pages["Dune"].blocks.len(), 2);
    assert_eq!(v.blocks["dune01"].0, "Dune");
    assert!(v.elements.iter().any(|e| &e.id == blk));

    // Typing into a card is one undo step; a move is its own.
    let t0 = Instant::now();
    let mut card = v.elements.iter().find(|e| &e.id == a).unwrap().clone();
    for (i, text) in ["ab", "abc", "abcd"].iter().enumerate() {
        card.text = text.to_string();
        core.run_at(
            EditCmd::PutElements {
                board: "Ideas".into(),
                elements: vec![card.clone()],
                typing: true,
            },
            t0 + Duration::from_millis(500 * i as u64),
        )
        .unwrap();
    }
    card.x = 50;
    core.run(EditCmd::PutElements {
        board: "Ideas".into(),
        elements: vec![card.clone()],
        typing: false,
    })
    .unwrap();
    core.undo().unwrap();
    let text = |core: &Core| {
        core.board("Ideas")
            .unwrap()
            .elements
            .into_iter()
            .find(|e| &e.id == a)
            .map(|e| (e.text, e.x))
    };
    assert_eq!(text(&core), Some(("abcd".into(), 0)));
    core.undo().unwrap();
    assert_eq!(text(&core), Some(("a".into(), 0)));
    core.redo().unwrap();

    // Removing a card takes its arrows along.
    core.run(EditCmd::RemoveElements {
        board: "Ideas".into(),
        ids: vec![a.clone()],
    })
    .unwrap();
    assert_eq!(core.board("Ideas").unwrap().elements.len(), 2);
    assert!(
        core.run(EditCmd::PutElements {
            board: "Ideas".into(),
            elements: vec![card],
            typing: false,
        })
        .is_err()
    );

    core.save().unwrap();
    let text = std::fs::read_to_string(root.join("boards/Ideas.board")).unwrap();
    assert_eq!(text.lines().count(), 2);
    assert_eq!(core.boards()[0].elements, 2);
    core.run(EditCmd::DeleteBoard {
        name: "Ideas".into(),
    })
    .unwrap();
    core.save().unwrap();
    assert!(!root.join("boards/Ideas.board").exists());
    assert!(core.boards().is_empty());
}

#[test]
fn cards_go_to_the_graph_and_pages_know_their_boards() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (mut core, _) = Core::open(root).unwrap();
    core.run(EditCmd::CreateBoard { name: "B".into() }).unwrap();
    let out = core
        .run(EditCmd::AddElements {
            board: "B".into(),
            elements: vec![
                el(
                    json!({"id": "", "type": "card", "x": 10, "y": 20, "w": 240, "h": 120,
                    "text": "# Новая идея\n- первый\n  - вложенный\n- второй",
                    "tag": "Idea", "props": [["rating", "5"]], "color": "blue"}),
                ),
                el(json!({"id": "", "type": "sticky", "text": "Купить молоко для [[Кухня]]"})),
                el(json!({"id": "", "type": "arrow"})),
            ],
        })
        .unwrap();
    let [card, sticky, arrow] = &out.elements[..] else {
        panic!()
    };
    // Bind the arrow to the card.
    let mut a = core
        .board("B")
        .unwrap()
        .elements
        .into_iter()
        .find(|e| &e.id == arrow)
        .unwrap();
    a.from = Some(card.clone());
    a.to = Some(sticky.clone());
    core.run(EditCmd::PutElements {
        board: "B".into(),
        elements: vec![a],
        typing: false,
    })
    .unwrap();

    // The card becomes a page; the element a ref with the same id, place and colour.
    let out = core
        .run(EditCmd::SaveCard {
            board: "B".into(),
            id: card.clone(),
            page: None,
            as_block: false,
        })
        .unwrap();
    assert!(out.changed.contains(&"Новая идея".to_owned()));
    let p = core.page("Новая идея").unwrap();
    assert!(
        p.properties.contains(&("tags".into(), "Idea".into())),
        "{:?}",
        p.properties
    );
    assert!(p.properties.contains(&("rating".into(), "5".into())));
    assert_eq!(p.blocks.len(), 2);
    assert_eq!(p.blocks[0].children[0].content, "вложенный");
    let v = core.board("B").unwrap();
    let r = v.elements.iter().find(|e| &e.id == card).unwrap();
    assert_eq!(
        (r.kind.as_str(), r.page.as_deref(), r.x, r.color.as_deref()),
        ("ref", Some("Новая идея"), 10, Some("blue"))
    );
    assert!(r.text.is_empty() && r.tag.is_none());
    assert_eq!(
        v.elements
            .iter()
            .find(|e| &e.id == arrow)
            .unwrap()
            .from
            .as_ref(),
        Some(card)
    );

    // One undo step brings the card back and removes the page.
    core.undo().unwrap();
    assert!(!core.page("Новая идея").unwrap().exists);
    assert_eq!(
        core.board("B")
            .unwrap()
            .elements
            .iter()
            .find(|e| &e.id == card)
            .unwrap()
            .kind,
        "card"
    );
    core.redo().unwrap();

    // The sticky becomes a block in the journal.
    core.run(EditCmd::SaveCard {
        board: "B".into(),
        id: sticky.clone(),
        page: None,
        as_block: true,
    })
    .unwrap();
    let today = core.journal_name(None).unwrap();
    let j = core.page(&today).unwrap();
    let id = j.blocks[0].id.clone().unwrap();
    let r = core
        .board("B")
        .unwrap()
        .elements
        .into_iter()
        .find(|e| &e.id == sticky)
        .unwrap();
    assert_eq!(r.block.as_deref(), Some(id.as_str()));
    assert_eq!(core.board("B").unwrap().blocks[id.as_str()].0, today);

    // Pages know the boards that show them.
    assert_eq!(
        core.boards_with("новая идея")[0].elements,
        vec![card.clone()]
    );
    assert_eq!(core.boards_with(&today)[0].board, "B");
    assert!(
        core.boards_with("Кухня").is_empty(),
        "the page doesn't exist"
    );

    // Search finds card text.
    core.run(EditCmd::AddElements {
        board: "B".into(),
        elements: vec![el(
            json!({"id": "", "type": "text", "text": "Огромная Карта местности"}),
        )],
    })
    .unwrap();
    let hits = core.search_boards("карта огром", 10);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].snippet[1], ("Карта".into(), true));

    core.save().unwrap();
    assert!(root.join("pages/Новая идея.md").exists());
}

#[test]
fn query_cards_and_blocks_pulled_out_of_them() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::create_dir_all(root.join("pages")).unwrap();
    std::fs::write(
        root.join("pages/Work.md"),
        "- TODO write report\n- DONE call\n",
    )
    .unwrap();
    let (mut core, _) = Core::open(root).unwrap();
    core.run(EditCmd::CreateBoard { name: "B".into() }).unwrap();
    let out = core
        .run(EditCmd::AddElements {
            board: "B".into(),
            elements: vec![el(json!({"id": "", "type": "query", "query": "return tasks():where{ status = \"TODO\" }"}))],
        })
        .unwrap();
    let v = core.board("B").unwrap();
    let r = serde_json::to_value(&v.queries[&out.elements[0]]).unwrap();
    assert_eq!(r["kind"], "items", "{r}");
    let item = &r["items"][0];
    assert_eq!(item["name"], "write report");

    // The block becomes a ref; it gets its id in the same undo step.
    let key = item["block"].as_u64().unwrap();
    let out = core
        .run(EditCmd::AddElements {
            board: "B".into(),
            elements: vec![el(json!({"id": "", "type": "ref", "block_key": key}))],
        })
        .unwrap();
    let v = core.board("B").unwrap();
    let r = v.elements.iter().find(|e| e.id == out.elements[0]).unwrap();
    assert!(r.extra.is_empty());
    let id = r.block.clone().unwrap();
    assert_eq!(v.blocks[&id].1.content, "TODO write report");
    core.undo().unwrap();
    assert!(core.page("Work").unwrap().blocks[0].id.is_none());
}

#[test]
fn ink_draw_erase_and_lasso() {
    use ntpd_api::NewStroke;
    let dir = tempfile::tempdir().unwrap();
    let (mut core, _) = Core::open(dir.path()).unwrap();
    core.run(EditCmd::CreateBoard { name: "B".into() }).unwrap();
    let line = |y: f64| NewStroke {
        tool: "pen".into(),
        color: "#ff0000".into(),
        size: 4.0,
        points: (0..=20).map(|i| [i as f64 * 10.0, y, 0.5, 0.0]).collect(),
    };
    let a = core
        .run(EditCmd::AddStroke {
            board: "B".into(),
            stroke: line(0.0),
            attach_to: None,
        })
        .unwrap()
        .elements[0]
        .clone();
    let b = core
        .run(EditCmd::AddStroke {
            board: "B".into(),
            stroke: line(100.0),
            attach_to: None,
        })
        .unwrap()
        .elements[0]
        .clone();
    let v = core.board("B").unwrap();
    assert_eq!(v.strokes.len(), 2);
    let s = v.strokes.iter().find(|s| s.id == a).unwrap();
    assert_eq!((s.tool, s.color.as_str()), ("pen", "#ff0000"));
    assert!(s.outline.as_ref().unwrap().len() > 20 && s.bounds[2] > 195.0);
    // The app's way: no outlines in the board, the new ones asked for by id.
    let lite = core.board_view("B", false).unwrap();
    assert!(lite.strokes.iter().all(|s| s.outline.is_none()));
    let o = core
        .stroke_outlines("B", &[a.clone(), "ffff".into()])
        .unwrap();
    assert_eq!(o.len(), 1);
    assert_eq!(o[&a], *s.outline.as_ref().unwrap());

    // Pixel eraser across the middle of the first line: two pieces; the second line untouched.
    core.run(EditCmd::Erase {
        board: "B".into(),
        path: vec![[100.0, -20.0], [100.0, 20.0]],
        radius: 6.0,
        partial: true,
    })
    .unwrap();
    let ids: Vec<String> = core
        .board("B")
        .unwrap()
        .strokes
        .iter()
        .map(|s| s.id.clone())
        .collect();
    assert_eq!(ids.len(), 3);
    assert!(ids.contains(&b) && !ids.contains(&a));
    core.undo().unwrap();
    // Stroke eraser takes the whole line.
    core.run(EditCmd::Erase {
        board: "B".into(),
        path: vec![[50.0, 98.0]],
        radius: 4.0,
        partial: false,
    })
    .unwrap();
    assert_eq!(core.board("B").unwrap().strokes.len(), 1);
    core.undo().unwrap();

    // Lasso: move and recolour both as one step.
    let out = core
        .run(EditCmd::TransformInk {
            board: "B".into(),
            ids: vec![a.clone(), b.clone()],
            dx: 10.0,
            dy: 5.0,
            scale: 2.0,
            origin: [0.0, 0.0],
            color: Some("#0000ff".into()),
        })
        .unwrap();
    assert_eq!(out.elements.len(), 2);
    let v = core.board("B").unwrap();
    let moved = v.strokes.iter().find(|s| s.id == out.elements[1]).unwrap();
    assert_eq!((moved.color.as_str(), moved.size), ("#0000ff", 8.0));
    assert!(moved.bounds[1] > 200.0, "{:?}", moved.bounds);
    core.undo().unwrap();
    let ids: Vec<String> = core
        .board("B")
        .unwrap()
        .strokes
        .iter()
        .map(|s| s.id.clone())
        .collect();
    assert!(ids.contains(&a) && ids.contains(&b));

    // Recognition.
    let (shape, pts) = ntpd_api::ink::recognize(
        &(0..=30)
            .map(|i| {
                [
                    i as f64 * 5.0,
                    i as f64 * 2.0 + (i % 3) as f64 * 0.5,
                    -1.0,
                    0.0,
                ]
            })
            .collect::<Vec<_>>(),
    )
    .unwrap();
    assert_eq!(shape, "line");
    assert!(pts.len() >= 2);

    core.save().unwrap();
    let (core2, w) = Core::open(dir.path()).unwrap();
    assert!(w.is_empty());
    assert_eq!(core2.board("B").unwrap().strokes.len(), 2);
}

#[test]
fn ink_attach_to_image_is_one_undo_step() {
    let dir = tempfile::tempdir().unwrap();
    let (mut core, _) = Core::open(dir.path()).unwrap();
    core.run(EditCmd::CreateBoard { name: "B".into() }).unwrap();
    let mut img = Element::new("", ntpd_board::kind::CARD);
    img.x = 0;
    img.y = 0;
    img.w = 200;
    img.h = 200;
    img.text = "![](assets/ref.png)".into();
    let img_id = core
        .run(EditCmd::AddElements {
            board: "B".into(),
            elements: vec![img],
        })
        .unwrap()
        .elements[0]
        .clone();
    let mk = |y: f64| ntpd_api::NewStroke {
        tool: "pen".into(),
        color: "#000000".into(),
        size: 4.0,
        points: vec![[10.0, y, 0.5, 0.0], [100.0, y, 0.5, 0.0]],
    };
    let s1 = core
        .run(EditCmd::AddStroke {
            board: "B".into(),
            stroke: mk(20.0),
            attach_to: Some(img_id.clone()),
        })
        .unwrap()
        .elements[0]
        .clone();
    let s2 = core
        .run(EditCmd::AddStroke {
            board: "B".into(),
            stroke: mk(40.0),
            attach_to: Some(img_id.clone()),
        })
        .unwrap()
        .elements[0]
        .clone();
    assert_eq!(core.board("B").unwrap().strokes.len(), 2);

    // One undo removes ONLY the second stroke and detaches it from the image.
    core.undo().unwrap();
    let v1 = core.board("B").unwrap();
    assert_eq!(v1.strokes.len(), 1);
    assert_eq!(v1.strokes[0].id, s1);
    let el1 = v1.elements.iter().find(|e| e.id == img_id).unwrap();
    assert_eq!(
        el1.extra.get("strokes"),
        Some(&serde_json::json!([s1]))
    );
    assert!(!v1.strokes.iter().any(|s| s.id == s2));

    // Second undo removes the first stroke too.
    core.undo().unwrap();
    let v2 = core.board("B").unwrap();
    assert!(v2.strokes.is_empty());
    let el2 = v2.elements.iter().find(|e| e.id == img_id).unwrap();
    assert_eq!(el2.extra.get("strokes"), None);
}
