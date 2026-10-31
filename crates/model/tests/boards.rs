use ntpd_model::{Element, Error, Graph, Op, PageKind, Reload, Tree};
use std::fs;
use std::path::Path;

fn el(id: &str, kind: &str, text: &str) -> Element {
    let mut e = Element::new(id, kind);
    e.text = text.into();
    e
}

#[test]
fn boards_save_reload_and_undo_with_pages() {
    let tmp = tempfile::tempdir().unwrap();
    let (mut g, w) = Graph::open(tmp.path()).unwrap();
    assert!(w.is_empty());

    let board = g.new_board_key();
    g.transact(vec![Op::CreateBoard {
        board,
        name: "Plan: Q4?".into(),
        elements: vec![el("aaaaaa", "card", "idea")],
        invalid: vec![],
        path: None,
    }])
    .unwrap();
    // The name is what the file path can say.
    assert_eq!(g.board(board).unwrap().name, "Plan Q4");
    assert_eq!(g.board_by_name("plan q4"), Some(board));
    let r = g.transact(vec![Op::CreateBoard {
        board: g.new_board_key(),
        name: "plan q4".into(),
        elements: vec![],
        invalid: vec![],
        path: None,
    }]);
    assert!(matches!(r, Err(Error::NameTaken(_))));

    // A card turned into a page and a ref in one step.
    let page = g.new_page_key();
    let mut r#ref = Element::new("aaaaaa", "ref");
    r#ref.page = Some("Idea".into());
    g.transact(vec![
        Op::CreatePage {
            page,
            name: "Idea".into(),
            kind: PageKind::Page,
            frontmatter: None,
            blocks: vec![Tree::leaf(g.new_block_key(), "idea")],
            path: None,
        },
        Op::PutElement {
            board,
            element: Box::new(r#ref.clone()),
        },
    ])
    .unwrap();
    let ch = g.take_changes();
    assert_eq!(ch.boards, vec![board]);
    assert_eq!(ch.pages, vec![page]);
    g.undo().unwrap();
    assert!(g.page_by_name("Idea").is_none());
    assert_eq!(g.board(board).unwrap().elements["aaaaaa"].kind, "card");
    g.redo().unwrap();

    // Bad elements are refused and nothing changes.
    let r = g.transact(vec![
        Op::RemoveElement {
            board,
            id: "aaaaaa".into(),
        },
        Op::PutElement {
            board,
            element: Box::new(el("BAD", "card", "")),
        },
    ]);
    assert!(matches!(r, Err(Error::BadElement(_))));
    assert!(g.board(board).unwrap().elements.contains_key("aaaaaa"));

    g.save().unwrap();
    let file = tmp.path().join("boards/Plan Q4.board");
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        "{\"id\":\"aaaaaa\",\"type\":\"ref\",\"page\":\"Idea\"}\n"
    );
    assert!(!g.has_unsaved());

    // Reopened: the same board.
    let (g2, w) = Graph::open(tmp.path()).unwrap();
    assert!(w.is_empty(), "{w:?}");
    let b2 = g2.board_by_name("Plan Q4").unwrap();
    assert_eq!(g2.board(b2).unwrap().elements["aaaaaa"], r#ref);

    // Edited outside: only differing elements change, as one undo step.
    fs::write(
        &file,
        "{\"id\":\"aaaaaa\",\"type\":\"ref\",\"page\":\"Idea\"}\n{\"id\":\"bbbbbb\",\"type\":\"text\",\"text\":\"from git\"}\n",
    )
    .unwrap();
    g.take_changes();
    let (r, w) = g.reload_file(Path::new("boards/Plan Q4.board")).unwrap();
    assert!(w.is_empty());
    assert_eq!(r, Reload::Board(board));
    assert_eq!(g.board(board).unwrap().elements.len(), 2);
    assert!(!g.has_unsaved());
    assert_eq!(
        g.reload_file(Path::new("boards/Plan Q4.board")).unwrap().0,
        Reload::Unchanged
    );

    // Unsaved edits win over the file.
    g.transact(vec![Op::RemoveElement {
        board,
        id: "bbbbbb".into(),
    }])
    .unwrap();
    fs::write(&file, "").unwrap();
    assert_eq!(
        g.reload_file(Path::new("boards/Plan Q4.board")).unwrap().0,
        Reload::BoardConflict(board)
    );

    // Deleting removes the file; an empty board still has one.
    g.transact(vec![Op::DeleteBoard { board }]).unwrap();
    let empty = g.new_board_key();
    g.transact(vec![Op::CreateBoard {
        board: empty,
        name: "Empty".into(),
        elements: vec![],
        invalid: vec![],
        path: None,
    }])
    .unwrap();
    let rep = g.save().unwrap();
    assert!(!file.exists());
    assert!(rep.removed.iter().any(|p| p.ends_with("Plan Q4.board")));
    assert_eq!(
        fs::read_to_string(tmp.path().join("boards/Empty.board")).unwrap(),
        ""
    );
    let ch = g.take_changes();
    assert_eq!(ch.removed_boards, vec!["plan q4".to_owned()]);
}

#[test]
fn deleted_board_file_removes_the_board() {
    let tmp = tempfile::tempdir().unwrap();
    fs::create_dir_all(tmp.path().join("boards/Work")).unwrap();
    fs::write(
        tmp.path().join("boards/Work/Ideas.board"),
        "{\"id\":\"aaaaaa\",\"type\":\"sticky\",\"text\":\"x\"}\nnot json\n",
    )
    .unwrap();
    let (mut g, w) = Graph::open(tmp.path()).unwrap();
    assert_eq!(w.len(), 1);
    assert_eq!(w[0].line, 2);
    let b = g.board_by_name("Work/Ideas").unwrap();
    assert_eq!(g.board(b).unwrap().invalid, vec!["not json".to_owned()]);
    fs::remove_file(tmp.path().join("boards/Work/Ideas.board")).unwrap();
    let (r, _) = g.reload_file(Path::new("boards/Work/Ideas.board")).unwrap();
    assert_eq!(r, Reload::Removed);
    assert!(g.board(b).is_none());
    g.undo().unwrap();
    assert!(g.board_by_name("Work/Ideas").is_some());
}
