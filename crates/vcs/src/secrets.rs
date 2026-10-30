//! Credentials and secrets.
//!
//! - HTTPS tokens and SSH key passphrases live in the system keyring (Secret Service / KWallet,
//!   Keychain, Windows Credential Manager), never in the graph or the app's config files.
//! - Notes are pushed as plain text, so changed files are scanned for things that look like
//!   credentials (passwords in URLs, API tokens, private keys) and the user is warned before
//!   they leave the device.

use serde::Serialize;

const SERVICE: &str = "ntpd";

fn entry(account: &str) -> Option<keyring::Entry> {
    keyring::Entry::new(SERVICE, account).ok()
}

/// The host of a remote URL: `https://host/…`, `ssh://user@host/…`, `user@host:path`.
pub fn host_of(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    let authority = rest.split(['/']).next().unwrap_or(rest);
    let authority = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    // scp-like `host:path`, or `host:port`.
    authority
        .split(':')
        .next()
        .unwrap_or(authority)
        .to_lowercase()
}

/// HTTPS user name and token for a host.
pub fn token(host: &str) -> Option<(String, String)> {
    let s = entry(&format!("git:{host}"))?.get_password().ok()?;
    let (user, token) = s.split_once('\n')?;
    Some((user.to_owned(), token.to_owned()))
}

pub fn set_token(host: &str, user: &str, token: &str) -> Result<(), String> {
    let e = entry(&format!("git:{host}")).ok_or("the system keyring is not available")?;
    e.set_password(&format!("{user}\n{token}"))
        .map_err(|e| e.to_string())
}

pub fn forget_token(host: &str) {
    if let Some(e) = entry(&format!("git:{host}")) {
        let _ = e.delete_credential();
    }
}

/// Passphrase of an SSH key file.
pub fn ssh_passphrase(key: &str) -> Option<String> {
    entry(&format!("ssh:{key}"))?.get_password().ok()
}

pub fn set_ssh_passphrase(key: &str, passphrase: &str) -> Result<(), String> {
    let e = entry(&format!("ssh:{key}")).ok_or("the system keyring is not available")?;
    e.set_password(passphrase).map_err(|e| e.to_string())
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Finding {
    /// 1-based.
    pub line: usize,
    pub kind: &'static str,
}

fn token_after(line: &str, prefix: &str, min: usize) -> bool {
    line.match_indices(prefix).any(|(i, _)| {
        let before_ok = line[..i]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_ascii_alphanumeric());
        let n = line[i + prefix.len()..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .count();
        before_ok && n >= min
    })
}

/// `scheme://user:password@host`.
fn password_in_url(line: &str) -> bool {
    line.match_indices("://").any(|(i, _)| {
        let rest = &line[i + 3..];
        let authority = rest
            .split(|c: char| c == '/' || c.is_whitespace() || c == ')' || c == '>')
            .next()
            .unwrap_or("");
        authority.rsplit_once('@').is_some_and(|(cred, host)| {
            !host.is_empty()
                && cred
                    .split_once(':')
                    .is_some_and(|(u, p)| !u.is_empty() && !p.is_empty())
        })
    })
}

/// Lines that look like they hold credentials.
pub fn scan(text: &str) -> Vec<Finding> {
    let mut out = Vec::new();
    for (i, line) in text.lines().enumerate() {
        let kind = if line.contains("-----BEGIN") && line.contains("PRIVATE KEY") {
            Some("закрытый ключ")
        } else if password_in_url(line) {
            Some("пароль в ссылке")
        } else if ["ghp_", "gho_", "github_pat_", "glpat-"]
            .iter()
            .any(|p| token_after(line, p, 20))
        {
            Some("токен GitHub/GitLab")
        } else if token_after(line, "sk-", 32) {
            Some("API-ключ")
        } else if ["xoxb-", "xoxp-", "xoxa-", "xoxs-"]
            .iter()
            .any(|p| token_after(line, p, 10))
        {
            Some("токен Slack")
        } else if token_after(line, "AKIA", 16) {
            Some("ключ AWS")
        } else {
            None
        };
        if let Some(kind) = kind {
            out.push(Finding { line: i + 1, kind });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts() {
        assert_eq!(host_of("https://github.com/a/b.git"), "github.com");
        assert_eq!(host_of("git@GitHub.com:a/b.git"), "github.com");
        assert_eq!(host_of("ssh://git@host:2222/a"), "host");
        assert_eq!(host_of("https://user@gitlab.example/x"), "gitlab.example");
    }

    #[test]
    fn finds_credentials() {
        let text = "- proxy http://bob:hunter2@10.0.0.1:3128\n- plain https://example.com/a@b\n- token:: ghp_abcdefghijklmnopqrstuvwxyz123\n- fine sk-short\n";
        let kinds: Vec<_> = scan(text).into_iter().map(|f| (f.line, f.kind)).collect();
        assert_eq!(
            kinds,
            vec![(1, "пароль в ссылке"), (3, "токен GitHub/GitLab")]
        );
    }
}
