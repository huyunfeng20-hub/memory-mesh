use serde::Serialize;
use serde_json::{json, Value};
use wasm_bindgen::JsValue;

#[derive(Debug, Clone)]
pub enum AppError {
    BadRequest { code: &'static str, message: String },
    Unauthorized { code: &'static str, message: String },
    Forbidden { code: &'static str, message: String },
    RateLimited { code: &'static str, message: String },
    NotFound { code: &'static str, message: String },
    Storage { code: &'static str, message: String },
    MediaMirror { code: &'static str, message: String },
    Internal { code: &'static str, message: String },
}

#[allow(dead_code)]
#[derive(Debug, Serialize)]
pub struct ErrorEnvelope<'a> {
    pub ok: bool,
    pub error: &'a str,
    pub code: &'a str,
}

impl AppError {
    pub fn bad_request(code: &'static str, msg: impl Into<String>) -> Self {
        Self::BadRequest { code, message: msg.into() }
    }

    pub fn unauthorized(code: &'static str, msg: impl Into<String>) -> Self {
        Self::Unauthorized { code, message: msg.into() }
    }

    pub fn forbidden(code: &'static str, msg: impl Into<String>) -> Self {
        Self::Forbidden { code, message: msg.into() }
    }

    pub fn rate_limited(code: &'static str, msg: impl Into<String>) -> Self {
        Self::RateLimited { code, message: msg.into() }
    }

    pub fn not_found(code: &'static str, msg: impl Into<String>) -> Self {
        Self::NotFound { code, message: msg.into() }
    }

    pub fn storage(code: &'static str, msg: impl Into<String>) -> Self {
        Self::Storage { code, message: msg.into() }
    }

    pub fn media_mirror(code: &'static str, msg: impl Into<String>) -> Self {
        Self::MediaMirror { code, message: msg.into() }
    }

    pub fn internal(code: &'static str, msg: impl Into<String>) -> Self {
        Self::Internal { code, message: msg.into() }
    }

    pub fn http_status(&self) -> u16 {
        match self {
            Self::BadRequest { .. } | Self::MediaMirror { .. } => 400,
            Self::Unauthorized { .. } => 401,
            Self::Forbidden { .. } => 403,
            Self::NotFound { .. } => 404,
            Self::RateLimited { .. } => 429,
            Self::Storage { .. } | Self::Internal { .. } => 500,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::BadRequest { code, .. }
            | Self::Unauthorized { code, .. }
            | Self::Forbidden { code, .. }
            | Self::RateLimited { code, .. }
            | Self::NotFound { code, .. }
            | Self::Storage { code, .. }
            | Self::MediaMirror { code, .. }
            | Self::Internal { code, .. } => code,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::BadRequest { message, .. }
            | Self::Unauthorized { message, .. }
            | Self::Forbidden { message, .. }
            | Self::RateLimited { message, .. }
            | Self::NotFound { message, .. }
            | Self::Storage { message, .. }
            | Self::MediaMirror { message, .. }
            | Self::Internal { message, .. } => message,
        }
    }

    pub fn to_http_json(&self) -> Value {
        json!({
            "ok": false,
            "error": redact_secrets(self.message()),
            "code": self.code(),
        })
    }

    #[allow(dead_code)]
    pub fn json_rpc_code(&self) -> i32 {
        match self {
            Self::BadRequest { .. } | Self::MediaMirror { .. } => -32602,
            Self::Unauthorized { .. } => -32001,
            Self::Forbidden { .. } => -32003,
            Self::RateLimited { .. } => -32029,
            Self::NotFound { .. } => -32004,
            Self::Storage { .. } | Self::Internal { .. } => -32603,
        }
    }
}

pub fn redact_secrets(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let rest = &input[i..];

        // 1. Bearer <token>（大小写不敏感）
        if let Some(head7) = rest.get(..7).filter(|p| p.eq_ignore_ascii_case("bearer ")) {
            out.push_str(head7);
            i += 7;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                out.push(bytes[i] as char);
                i += 1;
            }
            let start = i;
            while i < bytes.len()
                && bytes[i].is_ascii()
                && !bytes[i].is_ascii_whitespace()
                && !matches!(bytes[i], b'"' | b'\'' | b'&' | b',' | b';' | b')' | b'}' | b']')
            {
                i += 1;
            }
            if i > start {
                out.push_str("[REDACTED]");
            }
            continue;
        }

        // 2. 已知凭据前缀（保留前缀便于定位类型，值脱敏）
        let mut matched_prefix = false;
        for prefix in ["jw_perm_", "github_pat_", "cfat_", "slm_", "laoren_"] {
            if rest.starts_with(prefix) {
                out.push_str(prefix);
                i += prefix.len();
                let start = i;
                while i < bytes.len()
                    && bytes[i].is_ascii()
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b'"' | b'\'' | b'&' | b',' | b';' | b')' | b'}' | b']')
                {
                    i += 1;
                }
                if i > start {
                    out.push_str("[REDACTED]");
                }
                matched_prefix = true;
                break;
            }
        }
        if matched_prefix {
            continue;
        }

        // 3. sk-<secret>（SiliconFlow / OpenAI / MiMo 密钥）
        if rest.starts_with("sk-") && rest.len() > 3 {
            let mut end = 3;
            while end < rest.len()
                && (rest.as_bytes()[end].is_ascii_alphanumeric()
                    || matches!(rest.as_bytes()[end], b'-' | b'_' | b'.'))
            {
                end += 1;
            }
            if end >= 10 {
                out.push_str("[REDACTED]");
                i += end;
                continue;
            }
        }

        // 4. 查询参数或头字段键值（api_key=/apikey=/token=/secret=/key=/ima-openapi-apikey:/x-api-key:）
        let mut matched_kv = false;
        for kv in [
            "ima-openapi-apikey:",
            "x-api-key:",
            "api_key=",
            "apikey=",
            "token=",
            "secret=",
            "key=",
        ] {
            if rest.len() > kv.len()
                && rest.get(..kv.len()).map_or(false, |p| p.eq_ignore_ascii_case(kv))
            {
                let boundary_ok = i == 0
                    || !matches!(
                        bytes[i - 1],
                        b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_'
                    );
                if boundary_ok {
                    out.push_str(rest.get(..kv.len()).unwrap_or(kv));
                    i += kv.len();
                    while i < bytes.len() && bytes[i] == b' ' {
                        out.push(' ');
                        i += 1;
                    }
                    let start = i;
                    while i < bytes.len()
                        && bytes[i].is_ascii()
                        && !bytes[i].is_ascii_whitespace()
                        && !matches!(bytes[i], b'&' | b'"' | b'\'' | b',' | b';' | b')' | b'}' | b']')
                    {
                        i += 1;
                    }
                    if i > start {
                        out.push_str("[REDACTED]");
                    }
                    matched_kv = true;
                    break;
                }
            }
        }
        if matched_kv {
            continue;
        }

        if let Some(ch) = rest.chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }

    out
}

pub fn now_iso_utc() -> String {
    iso_from_epoch_ms(js_sys::Date::now())
}

pub fn iso_from_epoch_ms(ms: f64) -> String {
    let d = js_sys::Date::new(&JsValue::from_f64(ms));
    d.to_iso_string()
        .as_string()
        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string())
}

pub fn now_epoch_ms() -> i64 {
    js_sys::Date::now() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_secrets_handles_chinese_without_panic() {
        let cases = [
            "队列数据库暂不可用，无法确认幂等；硅基流动报错 Authorization: Bearer abc123",
            "入队校验未通过：长文缺少封面（cover_image_url / cover_svg / thumb_media_id 至少给一个）；缺少 engine_planned（计划写作引擎）",
            "cover 图卡转存 R2 失败：源站返回 HTTP 404",
            "参数格式错误: missing field `payload`",
            "索引写入失败，稿件未入队（已回滚），请重试：UNIQUE constraint failed",
            "鉴权失败 Bearer tok_secret_99，请检查令牌是否过期",
        ];
        for raw in cases {
            let clean = redact_secrets(raw);
            assert!(!clean.contains("abc123"));
            assert!(!clean.contains("tok_secret_99"));
        }
        let trailing_cn = redact_secrets("鉴权失败 Bearer tok_secret_99，请检查令牌");
        assert_eq!(trailing_cn, "鉴权失败 Bearer [REDACTED]，请检查令牌");
    }

    #[test]
    fn redact_secrets_covers_bearer_sk_laoren_and_header_keys() {
        let raw = "err: bearer tok_111 sk-siliconflow-99887766 laoren_wb_abc123 api_key=xyz999 ima-openapi-apikey: secret_ima_42";
        let clean = redact_secrets(raw);
        assert!(!clean.contains("tok_111"));
        assert!(!clean.contains("sk-siliconflow-99887766"));
        assert!(!clean.contains("wb_abc123"));
        assert!(!clean.contains("xyz999"));
        assert!(!clean.contains("secret_ima_42"));
        assert!(clean.contains("bearer [REDACTED]"));
        assert!(clean.contains("laoren_[REDACTED]"));
        assert!(clean.contains("api_key=[REDACTED]"));
        assert!(clean.contains("ima-openapi-apikey: [REDACTED]"));

        let err = AppError::internal("TEST", "upstream rejected Authorization: Bearer topsecret_99");
        let body = err.to_http_json();
        assert!(!body["error"].as_str().unwrap().contains("topsecret_99"));
        assert!(body["error"].as_str().unwrap().contains("Bearer [REDACTED]"));
    }
}
