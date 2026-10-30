//! System light/dark preference and accent colour, so the app looks native without settings.
//! On Linux both come from the XDG desktop portal (`org.freedesktop.appearance`) and changes
//! are pushed as the `appearance` event. Elsewhere the webview's own `prefers-color-scheme`
//! is enough and the accent stays default for now.

use serde::Serialize;

#[derive(Clone, Debug, Default, Serialize)]
pub struct Appearance {
    /// `None`: no preference, follow `prefers-color-scheme`.
    pub dark: Option<bool>,
    /// `#rrggbb`.
    pub accent: Option<String>,
}

#[cfg(target_os = "linux")]
mod portal {
    use super::Appearance;
    use zbus::blocking::{Connection, Proxy};
    use zbus::zvariant::{OwnedValue, Value};

    const NS: &str = "org.freedesktop.appearance";

    fn proxy(conn: &Connection) -> zbus::Result<Proxy<'static>> {
        Proxy::new(
            conn,
            "org.freedesktop.portal.Desktop",
            "/org/freedesktop/portal/desktop",
            "org.freedesktop.portal.Settings",
        )
    }

    /// `ReadOne`, or the older `Read` that wraps the value in one more variant.
    fn read(p: &Proxy, key: &str) -> Option<OwnedValue> {
        p.call::<_, _, OwnedValue>("ReadOne", &(NS, key))
            .or_else(|_| p.call::<_, _, OwnedValue>("Read", &(NS, key)))
            .ok()
    }

    fn unwrap(v: &Value<'_>) -> Value<'static> {
        match v {
            Value::Value(inner) => unwrap(inner),
            other => other
                .try_to_owned()
                .map(Value::from)
                .unwrap_or(Value::U8(0)),
        }
    }

    pub fn appearance(p: &Proxy) -> Appearance {
        let dark = read(p, "color-scheme")
            .and_then(|v| u32::try_from(unwrap(&v)).ok())
            .and_then(|s| match s {
                1 => Some(true),
                2 => Some(false),
                _ => None,
            });
        let accent = read(p, "accent-color")
            .and_then(|v| <(f64, f64, f64)>::try_from(unwrap(&v)).ok())
            // Out of range means "no accent".
            .filter(|(r, g, b)| [r, g, b].iter().all(|c| (0.0..=1.0).contains(*c)))
            .map(|(r, g, b)| {
                let c = |x: f64| (x * 255.0).round() as u8;
                format!("#{:02x}{:02x}{:02x}", c(r), c(g), c(b))
            });
        Appearance { dark, accent }
    }

    pub fn current() -> Appearance {
        Connection::session()
            .and_then(|c| proxy(&c).map(|p| appearance(&p)))
            .unwrap_or_default()
    }

    /// Calls `f` with the new appearance whenever the portal reports a change. Blocks.
    pub fn watch(f: impl Fn(Appearance)) -> zbus::Result<()> {
        let conn = Connection::session()?;
        let p = proxy(&conn)?;
        for msg in p.receive_signal("SettingChanged")? {
            let ns: Option<String> = msg
                .body()
                .deserialize::<(String, String, OwnedValue)>()
                .ok()
                .map(|b| b.0);
            if ns.as_deref() == Some(NS) {
                f(appearance(&p));
            }
        }
        Ok(())
    }
}

pub fn current() -> Appearance {
    #[cfg(target_os = "linux")]
    return portal::current();
    #[cfg(not(target_os = "linux"))]
    Appearance::default()
}

/// Pushes changes to `emit` from a background thread (where the platform reports them).
pub fn watch(emit: impl Fn(Appearance) + Send + 'static) {
    #[cfg(target_os = "linux")]
    std::thread::spawn(move || {
        if let Err(e) = portal::watch(emit) {
            eprintln!("appearance: no portal ({e}); following the webview only");
        }
    });
    #[cfg(not(target_os = "linux"))]
    let _ = emit;
}
