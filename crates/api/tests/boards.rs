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
