//! Cryptographic primitives for SSH Deploy Keys and at-rest secret encryption.
//!
//! - Private SSH keys are generated purely in Rust (`ring` Ed25519) in standard OpenSSH
//!   `openssh-key-v1` PEM format so they work directly with GitHub, GitLab, Gitea, Forgejo, etc.
//! - Private keys are encrypted with `ChaCha20-Poly1305` using a 256-bit `BOT_MASTER_KEY`, a
//!   fresh 96-bit random nonce per encryption, and the Telegram `user_id` bound as AAD so
//!   ciphertexts cannot be transplanted across users.
//! - Decrypted private keys live in `Zeroizing<String>` and are passed to `git2` purely in RAM
//!   (`Cred::ssh_key_from_memory`), never written to disk.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use ring::aead::{Aad, CHACHA20_POLY1305, LessSafeKey, Nonce, UnboundKey};
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{Ed25519KeyPair, KeyPair};
use zeroize::Zeroizing;

const FORMAT_VERSION: u8 = 1;
const NONCE_LEN: usize = 12;

#[derive(Debug, thiserror::Error)]
pub enum CryptoError {
    #[error("invalid BOT_MASTER_KEY: expected 64 hex characters (32 bytes)")]
    BadMasterKey,
    #[error("random generator failed")]
    Rng,
    #[error("encryption failed")]
    Encrypt,
    #[error("decryption failed")]
    Decrypt,
    #[error("key generation failed")]
    KeyGen,
}

#[derive(Clone)]
pub struct MasterKey {
    raw: Zeroizing<[u8; 32]>,
}

impl MasterKey {
    pub fn generate_hex() -> Result<Zeroizing<String>, CryptoError> {
        let rng = SystemRandom::new();
        let mut raw = Zeroizing::new([0u8; 32]);
        rng.fill(raw.as_mut()).map_err(|_| CryptoError::Rng)?;
        Ok(Zeroizing::new(hex::encode(*raw)))
    }

    pub fn from_hex(hex_str: &str) -> Result<Self, CryptoError> {
        let bytes = hex::decode(hex_str.trim()).map_err(|_| CryptoError::BadMasterKey)?;
        let raw: [u8; 32] = bytes.try_into().map_err(|_| CryptoError::BadMasterKey)?;
        Ok(Self {
            raw: Zeroizing::new(raw),
        })
    }

    fn key(&self) -> Result<LessSafeKey, CryptoError> {
        let unbound =
            UnboundKey::new(&CHACHA20_POLY1305, &*self.raw).map_err(|_| CryptoError::Encrypt)?;
        Ok(LessSafeKey::new(unbound))
    }

    /// Encrypts `plaintext` bound to `user_id` via AAD.
    /// Layout: `[version: 1][nonce: 12][ciphertext + 16-byte tag]`.
    pub fn encrypt(&self, user_id: i64, plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        let rng = SystemRandom::new();
        let mut nonce_bytes = [0u8; NONCE_LEN];
        rng.fill(&mut nonce_bytes).map_err(|_| CryptoError::Rng)?;

        let mut buf = plaintext.to_vec();
        let aad = aad_for(user_id);
        let key = self.key()?;
        key.seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce_bytes),
            Aad::from(&aad),
            &mut buf,
        )
        .map_err(|_| CryptoError::Encrypt)?;

        let mut out = Vec::with_capacity(1 + NONCE_LEN + buf.len());
        out.push(FORMAT_VERSION);
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&buf);
        Ok(out)
    }

    /// Decrypts a blob created by [`Self::encrypt`] for the same `user_id`.
    pub fn decrypt(&self, user_id: i64, blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
        if blob.len() < 1 + NONCE_LEN + CHACHA20_POLY1305.tag_len() {
            return Err(CryptoError::Decrypt);
        }
        if blob[0] != FORMAT_VERSION {
            return Err(CryptoError::Decrypt);
        }
        let nonce_bytes: [u8; NONCE_LEN] = blob[1..1 + NONCE_LEN]
            .try_into()
            .map_err(|_| CryptoError::Decrypt)?;
        let mut buf = Zeroizing::new(blob[1 + NONCE_LEN..].to_vec());
        let aad = aad_for(user_id);
        let key = self.key()?;
        let plain_len = key
            .open_in_place(
                Nonce::assume_unique_for_key(nonce_bytes),
                Aad::from(&aad),
                &mut buf,
            )
            .map_err(|_| CryptoError::Decrypt)?
            .len();
        buf.truncate(plain_len);
        Ok(buf)
    }

    pub fn decrypt_string(&self, user_id: i64, blob: &[u8]) -> Result<Zeroizing<String>, CryptoError> {
        let bytes = self.decrypt(user_id, blob)?;
        let s = String::from_utf8(bytes.to_vec()).map_err(|_| CryptoError::Decrypt)?;
        Ok(Zeroizing::new(s))
    }
}

fn aad_for(user_id: i64) -> [u8; 16] {
    let mut aad = [0u8; 16];
    aad[..8].copy_from_slice(b"ntpd-bot");
    aad[8..].copy_from_slice(&user_id.to_be_bytes());
    aad
}

/// Generated SSH Ed25519 Deploy Key pair.
pub struct SshKeyPair {
    /// Authorized-keys line: `ssh-ed25519 AAAA... ntpd-bot`
    pub public_key: String,
    /// OpenSSH PEM private key (`-----BEGIN OPENSSH PRIVATE KEY-----...`).
    pub private_key: Zeroizing<String>,
}

/// Generates a fresh Ed25519 SSH keypair formatted in standard OpenSSH `openssh-key-v1` format.
pub fn generate_ssh_keypair(comment: &str) -> Result<SshKeyPair, CryptoError> {
    let rng = SystemRandom::new();
    let mut seed = Zeroizing::new([0u8; 32]);
    rng.fill(seed.as_mut()).map_err(|_| CryptoError::Rng)?;

    let mut check = [0u8; 4];
    rng.fill(&mut check).map_err(|_| CryptoError::Rng)?;
    let checkint = u32::from_be_bytes(check);

    let pair =
        Ed25519KeyPair::from_seed_unchecked(&*seed).map_err(|_| CryptoError::KeyGen)?;
    let pub_bytes = pair.public_key().as_ref();
    debug_assert_eq!(pub_bytes.len(), 32);

    // Public key wire blob: string("ssh-ed25519") || string(pub_bytes)
    let mut pub_blob = Vec::with_capacity(4 + 11 + 4 + 32);
    put_str(&mut pub_blob, b"ssh-ed25519");
    put_str(&mut pub_blob, pub_bytes);

    // Private section (cipher = none, block size = 8)
    let mut priv_blob = Zeroizing::new(Vec::with_capacity(160));
    priv_blob.extend_from_slice(&checkint.to_be_bytes());
    priv_blob.extend_from_slice(&checkint.to_be_bytes());
    put_str(&mut priv_blob, b"ssh-ed25519");
    put_str(&mut priv_blob, pub_bytes);

    // OpenSSH ed25519 private key field is seed(32) || pubkey(32) = 64 bytes
    let mut priv64 = Zeroizing::new([0u8; 64]);
    priv64[..32].copy_from_slice(&*seed);
    priv64[32..].copy_from_slice(pub_bytes);
    put_str(&mut priv_blob, &*priv64);

    put_str(&mut priv_blob, comment.as_bytes());
    // Deterministic OpenSSH padding: 1, 2, 3, ... until multiple of 8 bytes.
    let mut pad = 1u8;
    while priv_blob.len() % 8 != 0 {
        priv_blob.push(pad);
        pad += 1;
    }

    // Outer openssh-key-v1 container
    let mut outer = Zeroizing::new(Vec::with_capacity(256));
    outer.extend_from_slice(b"openssh-key-v1\0");
    put_str(&mut outer, b"none"); // ciphername
    put_str(&mut outer, b"none"); // kdfname
    put_str(&mut outer, b""); // kdfoptions
    outer.extend_from_slice(&1u32.to_be_bytes()); // number of keys
    put_str(&mut outer, &pub_blob);
    put_str(&mut outer, &priv_blob);

    let b64 = Zeroizing::new(B64.encode(&*outer));
    let mut pem = Zeroizing::new(String::with_capacity(b64.len() + 96));
    pem.push_str("-----BEGIN OPENSSH PRIVATE KEY-----\n");
    for chunk in b64.as_bytes().chunks(70) {
        pem.push_str(std::str::from_utf8(chunk).expect("base64 is ascii"));
        pem.push('\n');
    }
    pem.push_str("-----END OPENSSH PRIVATE KEY-----\n");

    let public_key = if comment.is_empty() {
        format!("ssh-ed25519 {}", B64.encode(&pub_blob))
    } else {
        format!("ssh-ed25519 {} {}", B64.encode(&pub_blob), comment)
    };

    Ok(SshKeyPair {
        public_key,
        private_key: pem,
    })
}

fn put_str(buf: &mut Vec<u8>, bytes: &[u8]) {
    let len = u32::try_from(bytes.len()).expect("length fits u32");
    buf.extend_from_slice(&len.to_be_bytes());
    buf.extend_from_slice(bytes);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_master() -> MasterKey {
        MasterKey::from_hex("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
            .unwrap()
    }

    #[test]
    fn encrypt_decrypt_roundtrip_and_aad_isolation() {
        let mk = test_master();
        let secret = b"super-secret-private-key";
        let ct = mk.encrypt(42, secret).unwrap();
        assert_ne!(&ct[13..], secret);

        let pt = mk.decrypt(42, &ct).unwrap();
        assert_eq!(&*pt, secret);

        // Wrong user ID must fail AAD check.
        assert!(mk.decrypt(43, &ct).is_err());

        // Tampered byte must fail auth tag check.
        let mut bad = ct.clone();
        let last = bad.len() - 1;
        bad[last] ^= 0xff;
        assert!(mk.decrypt(42, &bad).is_err());
    }

    #[test]
    fn generated_ssh_key_works_with_git2_and_openssh() {
        let kp = generate_ssh_keypair("ntpd-bot-test").unwrap();
        assert!(kp.public_key.starts_with("ssh-ed25519 "));
        assert!(kp.private_key.starts_with("-----BEGIN OPENSSH PRIVATE KEY-----\n"));

        // Must be accepted directly by libgit2/libssh2 from memory.
        let cred = git2::Cred::ssh_key_from_memory(
            "git",
            Some(&kp.public_key),
            &kp.private_key,
            None,
        );
        assert!(cred.is_ok(), "git2 rejected key: {:?}", cred.err());

        // If ssh-keygen is installed, verify OpenSSH extracts the exact same public key.
        if let Ok(dir) = tempfile::tempdir() {
            let key_path = dir.path().join("id_ed25519");
            std::fs::write(&key_path, kp.private_key.as_bytes()).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600))
                    .unwrap();
            }
            if let Ok(out) = std::process::Command::new("ssh-keygen")
                .args(["-y", "-f"])
                .arg(&key_path)
                .output()
            {
                assert!(
                    out.status.success(),
                    "ssh-keygen failed: {}",
                    String::from_utf8_lossy(&out.stderr)
                );
                let derived = String::from_utf8(out.stdout).unwrap();
                // Older OpenSSH drops the comment on `ssh-keygen -y`, newer keeps it.
                fn key_part(s: &str) -> (&str, &str) {
                    let mut it = s.split_whitespace();
                    (it.next().unwrap_or(""), it.next().unwrap_or(""))
                }
                assert_eq!(key_part(derived.trim()), key_part(&kp.public_key));
            }
        }
    }
}
