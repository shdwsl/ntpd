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
        strokes: vec![],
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
        strokes: vec![],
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
        strokes: vec![],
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
fn late_watcher_event_does_not_resurrect_deleted_board() {
    let tmp = tempfile::tempdir().unwrap();
    let (mut g, _) = Graph::open(tmp.path()).unwrap();
    let board = g.new_board_key();
    g.transact(vec![Op::CreateBoard {
        board,
        name: "Fresh".into(),
        elements: vec![],
        invalid: vec![],
        path: None,
        strokes: vec![],
    }])
    .unwrap();
    g.save().unwrap();
    assert!(tmp.path().join("boards/Fresh.board").is_file());

    // Delete the board, then simulate a late watcher event arriving before the next save.
    g.transact(vec![Op::DeleteBoard { board }]).unwrap();
    assert!(g.board_by_name("Fresh").is_none());
    let (reload, _) = g.reload_file(Path::new("boards/Fresh.board")).unwrap();
    assert_eq!(reload, Reload::Unchanged);
    assert!(g.board_by_name("Fresh").is_none());

    g.save().unwrap();
    assert!(!tmp.path().join("boards/Fresh.board").exists());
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

mod ink {
    use ntpd_board::ink::{Point, Stroke, Tool, decode, encode};
    use ntpd_model::ink::ink_dir;
    use ntpd_model::{Graph, Op, Reload};
    use std::fs;
    use std::path::Path;

    fn stroke(id: u64, x: f64) -> Stroke {
        Stroke {
            id,
            tool: Tool::Pen,
            color: 0x112233,
            size: 4.0,
            points: (0..5)
                .map(|i| Point {
                    x: x + i as f64,
                    y: i as f64 * 2.0,
                    pressure: Some(0.5),
                    tilt: 0.0,
                })
                .collect(),
        }
        .quantized()
    }

    fn segments(root: &Path) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(root.join("boards/B.ink"))
            .map(|d| {
                d.map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        v.sort();
        v
    }

    #[test]
    fn strokes_are_saved_as_segments_and_merged_from_other_devices() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (mut g, _) = Graph::open(root).unwrap();
        let b = g.new_board_key();
        g.transact(vec![Op::CreateBoard {
            board: b,
            name: "B".into(),
            elements: vec![],
            invalid: vec![],
            path: None,
            strokes: vec![],
        }])
        .unwrap();
        g.transact(vec![Op::AddStrokes {
            board: b,
            strokes: vec![stroke(1, 0.0), stroke(2, 10.0)],
        }])
        .unwrap();
        // Added and removed before a save: never written.
        g.transact(vec![Op::AddStrokes {
            board: b,
            strokes: vec![stroke(3, 20.0)],
        }])
        .unwrap();
        g.undo().unwrap();
        g.save().unwrap();
        assert_eq!(
            ink_dir(Path::new("boards/B.board")),
            Path::new("boards/B.ink")
        );
        let segs = segments(root);
        assert_eq!(segs.len(), 1);
        let first = decode(&fs::read(root.join("boards/B.ink").join(&segs[0])).unwrap()).unwrap();
        assert_eq!(first.strokes.len(), 2);

        // A lasso move: one step that replaces stroke 1; the next save adds a segment
        // without touching the first.
        let moved = Stroke {
            id: 4,
            ..stroke(1, 100.0)
        };
        g.transact(vec![
            Op::RemoveStrokes {
                board: b,
                ids: vec![1],
            },
            Op::AddStrokes {
                board: b,
                strokes: vec![moved],
            },
        ])
        .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        g.save().unwrap();
        let segs2 = segments(root);
        assert_eq!(segs2.len(), 2);
        assert_eq!(segs2[0], segs[0]);
        let second = decode(&fs::read(root.join("boards/B.ink").join(&segs2[1])).unwrap()).unwrap();
        assert_eq!(
            (second.strokes.len(), second.tombstones.clone()),
            (1, vec![1])
        );

        // Reopened: the same strokes.
        let (g2, w) = Graph::open(root).unwrap();
        assert!(w.is_empty(), "{w:?}");
        let b2 = g2.board_by_name("B").unwrap();
        assert_eq!(
            g2.board(b2)
                .unwrap()
                .strokes
                .keys()
                .copied()
                .collect::<Vec<_>>(),
            vec![2, 4]
        );

        // Another device's segment arrives (it erased 2 and drew 5) while we have an unsaved
        // stroke 6: everything is kept, nothing conflicts.
        g.transact(vec![Op::AddStrokes {
            board: b,
            strokes: vec![stroke(6, 50.0)],
        }])
        .unwrap();
        fs::write(
            root.join("boards/B.ink/9999999999999-zzzz.ink"),
            encode(&[&stroke(5, 70.0)], &[2]),
        )
        .unwrap();
        let (r, _) = g
            .reload_file(Path::new("boards/B.ink/9999999999999-zzzz.ink"))
            .unwrap();
        assert_eq!(r, Reload::Board(b));
        assert_eq!(
            g.board(b)
                .unwrap()
                .strokes
                .keys()
                .copied()
                .collect::<Vec<_>>(),
            vec![4, 5, 6]
        );
        // Our own segments are not news.
        g.save().unwrap();
        let last = segments(root).last().cloned().unwrap();
        let (r, _) = g
            .reload_file(&Path::new("boards/B.ink").join(last))
            .unwrap();
        assert_eq!(r, Reload::Unchanged);
        let (g3, _) = Graph::open(root).unwrap();
        let b3 = g3.board_by_name("B").unwrap();
        assert_eq!(
            g3.board(b3)
                .unwrap()
                .strokes
                .keys()
                .copied()
                .collect::<Vec<_>>(),
            vec![4, 5, 6]
        );
    }

    #[test]
    fn many_saves_compact_into_one_segment() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (mut g, _) = Graph::open(root).unwrap();
        let b = g.new_board_key();
        g.transact(vec![Op::CreateBoard {
            board: b,
            name: "B".into(),
            elements: vec![],
            invalid: vec![],
            path: None,
            strokes: vec![],
        }])
        .unwrap();
        for i in 1..=30u64 {
            g.transact(vec![Op::AddStrokes {
                board: b,
                strokes: vec![stroke(i, i as f64)],
            }])
            .unwrap();
            g.save().unwrap();
        }
        let segs = segments(root);
        assert!(segs.len() < 24, "{} segments", segs.len());
        let (g2, _) = Graph::open(root).unwrap();
        let b2 = g2.board_by_name("B").unwrap();
        assert_eq!(g2.board(b2).unwrap().strokes.len(), 30);
        // Deleting the board removes its ink too.
        g.transact(vec![Op::DeleteBoard { board: b }]).unwrap();
        g.save().unwrap();
        assert!(segments(root).is_empty());
    }
}
