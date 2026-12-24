use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

pub const RADAR_COOKIE_NAME: &str = "sanyu_radar";
pub const RADAR_COOKIE_MAX_AGE_SECS: i64 = 30 * 24 * 3600;
const RESERVED_NAMESPACES: [&str; 2] = ["global", "obsidian"];

/// Lowercase hex-encoded SHA-256 digest (byte-for-byte compatible with rocky-content `sha256Hex`).
pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

/// Constant-time string equality via SHA-256 fixed-length digests to avoid length/timing leaks.
pub fn timing_safe_eq(a: &str, b: &str) -> bool {
    let ha = Sha256::digest(a.as_bytes());
    let hb = Sha256::digest(b.as_bytes());
    ha.as_slice().ct_eq(hb.as_slice()).into()
}

/// Sign a 30-day session cookie payload (`{exp_ms}.{sha256(exp_ms.secret)[0..32]}`).
/// Returns `None` when `secret` is empty (fail-closed, no hardcoded fallback).
pub fn sign_cookie(secret: &str, exp_ms: &str) -> Option<String> {
    if secret.is_empty() || exp_ms.is_empty() {
        return None;
    }
    let sig = sha256_hex(&format!("{exp_ms}.{secret}"));
    Some(format!("{exp_ms}.{}", &sig[..32]))
}

/// Strict UTF-8 percent-decoder shared across cookie verification and URL path segments.
pub fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn extract_cookie_value<'a>(cookie_header: &'a str, name: &str) -> Option<&'a str> {
    for part in cookie_header.split(';') {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim() == name {
                return Some(v.trim());
            }
        }
    }
    None
}

/// Verify the `sanyu_radar` session cookie against `secret` and current epoch milliseconds.
pub fn verify_cookie_header(cookie_header: &str, secret: &str, now_ms: i64) -> bool {
    if secret.is_empty() {
        return false;
    }
    let Some(raw) = extract_cookie_value(cookie_header, RADAR_COOKIE_NAME) else {
        return false;
    };
    let Some(decoded) = percent_decode(raw) else {
        return false;
    };
    let mut parts = decoded.split('.');
    let Some(exp_str) = parts.next() else {
        return false;
    };
    let Some(_sig) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    // Reject non-canonical integer representations (e.g. "+2000...", "-1") before parsing.
    if exp_str.is_empty() || !exp_str.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let Ok(exp_ms) = exp_str.parse::<i64>() else {
        return false;
    };
    if exp_ms <= now_ms {
        return false;
    }
    let Some(expected) = sign_cookie(secret, exp_str) else {
        return false;
    };
    timing_safe_eq(&expected, &decoded)
}

/// Minimal percent-encoding for the cookie value (only digits, `.`, and lowercase hex occur).
pub fn build_session_set_cookie(cookie_val: &str) -> String {
    format!(
        "{RADAR_COOKIE_NAME}={cookie_val}; Path=/; Max-Age={RADAR_COOKIE_MAX_AGE_SECS}; HttpOnly; Secure; SameSite=Lax"
    )
}

pub fn build_clear_set_cookie() -> String {
    format!("{RADAR_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax")
}

/// Validate and normalize device token namespace: `^[a-z0-9][a-z0-9_-]{0,31}$`, excluding reserved ones.
pub fn validate_namespace(raw: &str) -> Result<String, &'static str> {
    let ns = raw.trim().to_ascii_lowercase();
    if ns.is_empty() || ns.len() > 32 {
        return Err("Invalid or reserved namespace");
    }
    let bytes = ns.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return Err("Invalid or reserved namespace");
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
    {
        return Err("Invalid or reserved namespace");
    }
    if RESERVED_NAMESPACES.contains(&ns.as_str()) {
        return Err("Invalid or reserved namespace");
    }
    Ok(ns)
}

/// Generate cryptographically strong lowercase hex via Web Crypto `crypto.randomUUID()`.
#[cfg(target_arch = "wasm32")]
pub fn generate_random_hex(len: usize) -> Result<String, String> {
    use js_sys::{Function, Reflect};
    use wasm_bindgen::JsCast;

    let global = js_sys::global();
    let crypto = Reflect::get(&global, &"crypto".into())
        .map_err(|_| "Web Crypto API unavailable".to_string())?;
    let random_uuid = Reflect::get(&crypto, &"randomUUID".into())
        .map_err(|_| "crypto.randomUUID unavailable".to_string())?
        .dyn_into::<Function>()
        .map_err(|_| "crypto.randomUUID is not callable".to_string())?;

    let mut out = String::with_capacity(len.max(32));
    while out.len() < len {
        let val = random_uuid
            .call0(&crypto)
            .map_err(|_| "crypto.randomUUID failed".to_string())?;
        let s = val
            .as_string()
            .ok_or_else(|| "crypto.randomUUID did not return string".to_string())?;
        for ch in s.chars() {
            if ch != '-' {
                out.push(ch.to_ascii_lowercase());
            }
        }
    }
    out.truncate(len);
    Ok(out)
}

#[cfg(not(target_arch = "wasm32"))]
#[allow(dead_code)]
pub fn generate_random_hex(len: usize) -> Result<String, String> {
    Ok("0123456789abcdef".repeat((len / 16) + 1)[..len].to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timing_safe_eq_matches_exact_strings() {
        assert!(timing_safe_eq("secret-abc", "secret-abc"));
        assert!(!timing_safe_eq("secret-abc", "secret-abd"));
        assert!(!timing_safe_eq("short", "longer-string"));
        assert!(timing_safe_eq("", ""));
    }

    #[test]
    fn cookie_sign_and_verify_match_js_contract() {
        let secret = "test-cookie-secret";
        let exp = "2000000000000";
        // Matches JS: `${exp}.${sha256Hex(`${exp}.${secret}`).slice(0, 32)}`
        let expected_sig = &sha256_hex("2000000000000.test-cookie-secret")[..32];
        let expected = format!("{exp}.{expected_sig}");
        let signed = sign_cookie(secret, exp).expect("must sign with non-empty secret");
        assert_eq!(signed, expected);

        let header = format!("foo=bar; sanyu_radar={signed}; baz=1");
        assert!(verify_cookie_header(&header, secret, 1_900_000_000_000));
        // Percent-encoded dot works too
        let encoded_header = format!("sanyu_radar={exp}%2E{expected_sig}");
        assert!(verify_cookie_header(
            &encoded_header,
            secret,
            1_900_000_000_000
        ));
        // Expired
        assert!(!verify_cookie_header(&header, secret, 2_000_000_000_000));
        // Wrong secret
        assert!(!verify_cookie_header(
            &header,
            "wrong-secret",
            1_900_000_000_000
        ));
        // Tampered signature
        let tampered = format!("sanyu_radar={exp}.00000000000000000000000000000000");
        assert!(!verify_cookie_header(&tampered, secret, 1_900_000_000_000));
        // Extra dot segment
        let extra = format!("sanyu_radar={signed}.extra");
        assert!(!verify_cookie_header(&extra, secret, 1_900_000_000_000));
    }

    #[test]
    fn verify_cookie_rejects_non_canonical_exp() {
        let secret = "test-cookie-secret";
        let plus_signed = sign_cookie(secret, "+2000000000000").unwrap();
        assert!(!verify_cookie_header(
            &format!("sanyu_radar={plus_signed}"),
            secret,
            1_900_000_000_000
        ));
        let neg_signed = sign_cookie(secret, "-1").unwrap();
        assert!(!verify_cookie_header(
            &format!("sanyu_radar={neg_signed}"),
            secret,
            -10
        ));
        assert!(!verify_cookie_header(
            "sanyu_radar=.abcdef",
            secret,
            1_900_000_000_000
        ));
    }

    #[test]
    fn percent_decode_handles_valid_and_invalid_sequences() {
        assert_eq!(
            percent_decode("tok_123%2Dabc").as_deref(),
            Some("tok_123-abc")
        );
        assert_eq!(percent_decode("plain").as_deref(), Some("plain"));
        assert!(percent_decode("bad%2").is_none());
        assert!(percent_decode("bad%ZZ").is_none());
        assert!(percent_decode("%FF").is_none());
    }

    #[test]
    fn cookie_sign_and_verify_fail_closed_on_empty_secret() {
        assert!(sign_cookie("", "2000000000000").is_none());
        assert!(sign_cookie("secret", "").is_none());
        assert!(!verify_cookie_header(
            "sanyu_radar=2000000000000.abcdef",
            "",
            1_900_000_000_000
        ));
    }

    #[test]
    fn validate_namespace_accepts_valid_and_blocks_reserved_or_invalid() {
        assert_eq!(validate_namespace("  Surface  ").unwrap(), "surface");
        assert_eq!(validate_namespace("aws_quick-1").unwrap(), "aws_quick-1");
        assert!(validate_namespace("").is_err());
        assert!(validate_namespace("global").is_err());
        assert!(validate_namespace("GLOBAL").is_err());
        assert!(validate_namespace("obsidian").is_err());
        assert!(validate_namespace("-bad").is_err());
        assert!(validate_namespace("bad/ns").is_err());
        assert!(validate_namespace("bad ns").is_err());
        assert!(validate_namespace(&"a".repeat(33)).is_err());
    }
}
