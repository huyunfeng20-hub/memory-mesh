use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::task::Poll;
use std::time::Duration;

use url::{Host, Url};
use worker::{
    AbortController, Bucket, Delay, Env, Fetch, Headers, HttpMetadata, Method, Request,
    RequestInit, RequestRedirect, Response,
};

use crate::error::{redact_secrets, AppError};

/// 源图抓取最大允许体积：20 MiB。
pub const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
/// 源图抓取单跳硬超时：25 秒。
pub const IMAGE_FETCH_TIMEOUT_MS: u64 = 25_000;
/// 源图抓取最大重定向跳数。
pub const MAX_IMAGE_REDIRECTS: usize = 5;

const BLOCKED_HOSTS: [&str; 4] = [
    "localhost",
    "metadata.google.internal",
    "metadata.goog",
    "instance-data",
];

pub fn get_media_r2(env: &Env) -> Result<Bucket, AppError> {
    env.bucket("MEDIA_R2")
        .map_err(|e| AppError::storage("R2_UNBOUND", format!("R2 存储桶 MEDIA_R2 未绑定: {e}")))
}

/// 通用带 `AbortController` + `Delay` 硬超时的 Worker `fetch` 封装（超时主动中止在途请求）。
pub async fn fetch_with_timeout(
    req: Request,
    timeout_ms: u64,
    err_code: &'static str,
    err_prefix: &str,
) -> Result<Response, AppError> {
    if timeout_ms == 0 {
        return Fetch::Request(req).send().await.map_err(|e| {
            AppError::internal(err_code, format!("{err_prefix}: {}", redact_secrets(&e.to_string())))
        });
    }

    let controller = AbortController::default();
    let signal = controller.signal();
    let fetch_req = Fetch::Request(req);
    let fetch_fut = fetch_req.send_with_signal(&signal);
    let delay_fut = Delay::from(Duration::from_millis(timeout_ms));
    let mut fetch_fut = std::pin::pin!(fetch_fut);
    let mut delay_fut = std::pin::pin!(delay_fut);
    let mut controller_opt = Some(controller);

    std::future::poll_fn(|cx| {
        if let Poll::Ready(res) = fetch_fut.as_mut().poll(cx) {
            return Poll::Ready(res.map_err(|e| {
                AppError::internal(
                    err_code,
                    format!("{err_prefix}: {}", redact_secrets(&e.to_string())),
                )
            }));
        }
        if let Poll::Ready(()) = delay_fut.as_mut().poll(cx) {
            if let Some(ctrl) = controller_opt.take() {
                ctrl.abort();
            }
            return Poll::Ready(Err(AppError::internal(
                err_code,
                format!("{err_prefix}: 请求超时（>{timeout_ms}ms）"),
            )));
        }
        Poll::Pending
    })
    .await
}

pub fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _d] = ip.octets();
    a == 0
        || ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_unspecified()
        || ip.is_multicast()
        // 100.64.0.0/10 (CGNAT / 阿里云元数据 100.100.100.200)
        || (a == 100 && (64..=127).contains(&b))
        // 192.0.0.0/24 (IETF Protocol Assignments)
        || (a == 192 && b == 0 && c == 0)
        // 198.18.0.0/15 (Benchmarking)
        || (a == 198 && (b == 18 || b == 19))
        // 240.0.0.0/4 (Reserved)
        || a >= 240
}

pub fn is_blocked_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return true;
    }
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_blocked_ipv4(v4);
    }
    if let Some(v4) = ip.to_ipv4() {
        return is_blocked_ipv4(v4);
    }
    let segs = ip.segments();
    let seg0 = segs[0];
    // 2002::/16 (6to4)
    if seg0 == 0x2002 {
        let embedded = Ipv4Addr::from(((segs[1] as u32) << 16) | (segs[2] as u32));
        if is_blocked_ipv4(embedded) {
            return true;
        }
    }
    // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64)
    if seg0 == 0x0064 && segs[1] == 0xff9b {
        if segs[2] == 0x0001 || (segs[2] == 0 && segs[3] == 0 && segs[4] == 0 && segs[5] == 0) {
            return true;
        }
    }
    // 2001:0::/32 (Teredo) & 2001:db8::/32 (Documentation)
    if seg0 == 0x2001 && (segs[1] == 0x0000 || segs[1] == 0x0db8) {
        return true;
    }
    // 100::/64 (Discard-Only)
    if seg0 == 0x0100 && segs[1] == 0 && segs[2] == 0 && segs[3] == 0 {
        return true;
    }
    // fc00::/7 (ULA), fe80::/10 (Link-Local), fec0::/10 (Site-Local)
    (seg0 & 0xfe00) == 0xfc00 || (seg0 & 0xffc0) == 0xfe80 || (seg0 & 0xffc0) == 0xfec0
}

fn is_blocked_domain(domain: &str) -> bool {
    let lower = domain.trim_end_matches('.').to_ascii_lowercase();
    if lower.is_empty() || !lower.contains('.') {
        return true;
    }
    if lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
        || lower.ends_with(".localdomain")
        || lower.ends_with(".home.arpa")
    {
        return true;
    }
    if lower.chars().all(|c| c.is_ascii_digit()) {
        return true;
    }
    if let Ok(ip) = lower.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => is_blocked_ipv4(v4),
            IpAddr::V6(v6) => is_blocked_ipv6(v6),
        };
    }
    BLOCKED_HOSTS
        .iter()
        .any(|b| lower == *b || lower.ends_with(&format!(".{b}")))
}

/// 校验源图抓取 URL：仅允许 https、443 端口、无内嵌凭据、禁止私网/回环/链路本地/元数据/IPv6 过渡地址与单标签主机名。
pub fn validate_image_source_url(raw_url: &str) -> Result<String, AppError> {
    let trimmed = raw_url.trim();
    let parsed = Url::parse(trimmed)
        .map_err(|_| AppError::media_mirror("IMAGE_URL_INVALID", "源图 URL 格式非法"))?;

    if parsed.scheme() != "https" {
        return Err(AppError::media_mirror(
            "IMAGE_URL_HTTPS_ONLY",
            format!("源图抓取仅允许 https 协议，已拒绝: {}", parsed.scheme()),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AppError::media_mirror(
            "IMAGE_URL_CREDENTIALS_FORBIDDEN",
            "源图 URL 禁止包含内嵌用户名或密码",
        ));
    }
    let port = parsed.port_or_known_default().unwrap_or(0);
    if port != 443 {
        return Err(AppError::media_mirror(
            "IMAGE_URL_PORT_FORBIDDEN",
            format!("源图抓取仅允许 443 端口，已拒绝端口: {port}"),
        ));
    }
    let host = parsed
        .host()
        .ok_or_else(|| AppError::media_mirror("IMAGE_URL_NO_HOST", "源图 URL 缺少主机名"))?;

    match host {
        Host::Ipv4(v4) => {
            if is_blocked_ipv4(v4) {
                return Err(AppError::media_mirror(
                    "IMAGE_URL_SSRF_BLOCKED",
                    format!("源图 URL 命中私网/回环/保留 IPv4，已拦截: {v4}"),
                ));
            }
        }
        Host::Ipv6(v6) => {
            if is_blocked_ipv6(v6) {
                return Err(AppError::media_mirror(
                    "IMAGE_URL_SSRF_BLOCKED",
                    format!("源图 URL 命中私网/回环/过渡 IPv6，已拦截: {v6}"),
                ));
            }
        }
        Host::Domain(domain) => {
            if is_blocked_domain(domain) {
                return Err(AppError::media_mirror(
                    "IMAGE_URL_SSRF_BLOCKED",
                    format!("源图 URL 命中受限内网或单标签主机名，已拦截: {domain}"),
                ));
            }
        }
    }

    Ok(parsed.to_string())
}

fn normalize_content_type(raw_ctype: Option<&str>) -> String {
    raw_ctype
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

/// 校验 Content-Type 必须为合法位图 `image/*`（拒绝非 `image/*` 与可携带脚本的 `image/svg+xml`）。
pub fn validate_image_content_type(raw_ctype: Option<&str>) -> Result<String, AppError> {
    validate_normalized_image_content_type(normalize_content_type(raw_ctype))
}

fn validate_normalized_image_content_type(clean: String) -> Result<String, AppError> {
    if !clean.starts_with("image/") || clean == "image/svg+xml" {
        return Err(invalid_image_content_type(&clean));
    }
    Ok(clean)
}

fn invalid_image_content_type(clean: &str) -> AppError {
    AppError::media_mirror(
        "IMAGE_INVALID_CONTENT_TYPE",
        format!("源站返回非位图 Content-Type，已拒收: {}", if clean.is_empty() { "<empty>" } else { clean }),
    )
}

/// 根据文件头魔数识别真实图片格式，返回 `(标准 MIME, 扩展名)`；不匹配任何合法位图魔数则拒收。
pub fn detect_image_magic(bytes: &[u8]) -> Result<(&'static str, &'static str), AppError> {
    if bytes.len() >= 8 && bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Ok(("image/png", "png"));
    }
    if bytes.len() >= 3 && bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Ok(("image/jpeg", "jpg"));
    }
    if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return Ok(("image/gif", "gif"));
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Ok(("image/webp", "webp"));
    }
    if bytes.len() >= 2 && bytes.starts_with(b"BM") {
        return Ok(("image/bmp", "bmp"));
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = &bytes[8..12];
        if matches!(brand, b"avif" | b"avis" | b"heic" | b"heix" | b"mif1") {
            let mime = if brand.starts_with(b"avi") {
                "image/avif"
            } else {
                "image/heic"
            };
            let ext = if brand.starts_with(b"avi") { "avif" } else { "heic" };
            return Ok((mime, ext));
        }
    }
    Err(AppError::media_mirror(
        "IMAGE_MAGIC_MISMATCH",
        "源站返回内容未通过图片文件头魔数校验，已拒收",
    ))
}

fn verify_fetched_image(
    header_type: Result<String, AppError>,
    bytes: &[u8],
) -> Result<(&'static str, &'static str), AppError> {
    let detected = detect_image_magic(bytes);
    match header_type {
        Ok(_) => detected,
        Err(header_error) => match detected {
            Ok(format @ ("image/png" | "image/jpeg" | "image/webp" | "image/gif", _)) => Ok(format),
            _ => Err(header_error),
        },
    }
}

async fn fetch_image_once(url: &str) -> Result<(u16, String, &'static str, Vec<u8>), AppError> {
    let mut current_url = validate_image_source_url(url)?;

    for hop in 0..=MAX_IMAGE_REDIRECTS {
        let headers = Headers::new();
        headers
            .set("User-Agent", "JiangweiPublisher/1.0 (mp.memory-mesh.example.com)")
            .map_err(|e| AppError::internal("HEADER_ERROR", format!("Header error: {e}")))?;

        let mut init = RequestInit::new();
        init.with_method(Method::Get)
            .with_headers(headers)
            .with_redirect(RequestRedirect::Manual);

        let req = Request::new_with_init(&current_url, &init).map_err(|e| {
            AppError::media_mirror(
                "IMAGE_FETCH_INIT_ERROR",
                format!("请求构造失败: {}", redact_secrets(&e.to_string())),
            )
        })?;

        let mut resp = fetch_with_timeout(
            req,
            IMAGE_FETCH_TIMEOUT_MS,
            "IMAGE_FETCH_FAILED",
            "源图抓取失败",
        )
        .await
        .map_err(|e| AppError::media_mirror("IMAGE_FETCH_FAILED", e.message().to_string()))?;

        let status = resp.status_code();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            if hop >= MAX_IMAGE_REDIRECTS {
                return Err(AppError::media_mirror(
                    "IMAGE_REDIRECT_LIMIT",
                    format!("源图重定向超过最大跳数 ({MAX_IMAGE_REDIRECTS})"),
                ));
            }
            let loc = resp
                .headers()
                .get("Location")
                .ok()
                .flatten()
                .ok_or_else(|| {
                    AppError::media_mirror("IMAGE_REDIRECT_NO_LOCATION", "源图重定向缺少 Location 头")
                })?;
            let base = Url::parse(&current_url)
                .map_err(|_| AppError::media_mirror("IMAGE_URL_INVALID", "源图基址解析失败"))?;
            let next = base
                .join(loc.trim())
                .map_err(|_| AppError::media_mirror("IMAGE_REDIRECT_INVALID", "源图重定向目标非法"))?;
            current_url = validate_image_source_url(next.as_str())?;
            continue;
        }

        if !(200..300).contains(&status) {
            return Ok((status, String::new(), "jpg", Vec::new()));
        }

        // 1. 先检查 Content-Length，超过 20MB 立即中断，不读入内存
        if let Ok(Some(cl_raw)) = resp.headers().get("content-length") {
            if let Ok(cl) = cl_raw.trim().parse::<usize>() {
                if cl > MAX_IMAGE_BYTES {
                    return Err(AppError::media_mirror(
                        "IMAGE_TOO_LARGE",
                        format!("源图体积超限（Content-Length={cl} 字节，上限 {MAX_IMAGE_BYTES} 字节）"),
                    ));
                }
            }
        }

        // SVG 仍然拒收，其他非 image/* 响应由文件头判定。
        let raw_ctype = resp.headers().get("content-type").ok().flatten();
        let content_type = normalize_content_type(raw_ctype.as_deref());
        if content_type == "image/svg+xml" {
            return Err(invalid_image_content_type(&content_type));
        }
        let header_type = validate_normalized_image_content_type(content_type);

        // 3. 读取字节并二次校验大小上限与文件头魔数
        let bytes = resp.bytes().await.map_err(|e| {
            AppError::media_mirror(
                "IMAGE_READ_FAILED",
                format!("读取图片字节失败: {}", redact_secrets(&e.to_string())),
            )
        })?;
        if bytes.is_empty() {
            header_type?;
            return Err(AppError::media_mirror(
                "IMAGE_MIRROR_EMPTY_BODY",
                "源站返回空图片内容",
            ));
        }
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(AppError::media_mirror(
                "IMAGE_TOO_LARGE",
                format!(
                    "源图体积超限（实际 {} 字节，上限 {MAX_IMAGE_BYTES} 字节）",
                    bytes.len()
                ),
            ));
        }

        let (verified_mime, verified_ext) = verify_fetched_image(header_type, &bytes)?;
        return Ok((status, verified_mime.to_string(), verified_ext, bytes));
    }

    Err(AppError::media_mirror(
        "IMAGE_REDIRECT_LOOP",
        "源图重定向循环，已中止",
    ))
}

/// 校验并解析 `data:image/<submime>;base64,<payload>` Data URI，返回 `(验证后标准 MIME, 扩展名, 二进制字节)`。
/// 非 base64、非位图 MIME（如 `image/svg+xml`）、体积超 20MB 或文件头魔数不符均直接报错拒收。
pub fn decode_data_image_uri(raw_uri: &str) -> Result<(String, &'static str, Vec<u8>), AppError> {
    let trimmed = raw_uri.trim();
    let rest = trimmed
        .get(5..)
        .filter(|_| trimmed.get(..5).map_or(false, |p| p.eq_ignore_ascii_case("data:")))
        .ok_or_else(|| AppError::media_mirror("IMAGE_DATA_URI_INVALID", "非法 data URI 前缀"))?;

    let (header, b64_payload) = rest
        .split_once(',')
        .ok_or_else(|| AppError::media_mirror("IMAGE_DATA_URI_INVALID", "data URI 缺少逗号分隔符"))?;

    let header_trimmed = header.trim();
    let b64_tag_start = header_trimmed.len().saturating_sub(7);
    let is_base64 = header_trimmed
        .get(b64_tag_start..)
        .map_or(false, |s| s.eq_ignore_ascii_case(";base64"));
    if !is_base64 {
        return Err(AppError::media_mirror(
            "IMAGE_DATA_URI_NOT_BASE64",
            "data URI 仅支持 ;base64 编码位图",
        ));
    }

    let mime_part = &header_trimmed[..b64_tag_start];
    let _header_ctype = validate_image_content_type(Some(mime_part))?;

    let bytes = decode_base64_capped(b64_payload, MAX_IMAGE_BYTES)?;
    if bytes.is_empty() {
        return Err(AppError::media_mirror(
            "IMAGE_MIRROR_EMPTY_BODY",
            "data URI 图片内容为空",
        ));
    }

    let (verified_mime, verified_ext) = detect_image_magic(&bytes)?;
    Ok((verified_mime.to_string(), verified_ext, bytes))
}

fn decode_base64_capped(input: &str, max_bytes: usize) -> Result<Vec<u8>, AppError> {
    let approx_cap = (input.len() / 4).saturating_mul(3).min(max_bytes + 4);
    let mut out = Vec::with_capacity(approx_cap);
    let mut buf = [0u8; 4];
    let mut count = 0usize;
    let mut pad = 0usize;

    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            pad += 1;
            if count < 2 || pad > 2 || count + pad > 4 {
                return Err(AppError::media_mirror(
                    "IMAGE_DATA_URI_BAD_BASE64",
                    "data URI Base64 填充非法",
                ));
            }
            if count + pad == 4 {
                let n0 = buf[0] as u32;
                let n1 = buf[1] as u32;
                let n2 = if pad < 2 { buf[2] as u32 } else { 0 };
                let triple = (n0 << 18) | (n1 << 12) | (n2 << 6);
                out.push(((triple >> 16) & 0xFF) as u8);
                if pad == 1 {
                    out.push(((triple >> 8) & 0xFF) as u8);
                }
                if out.len() > max_bytes {
                    return Err(AppError::media_mirror(
                        "IMAGE_TOO_LARGE",
                        format!("源图体积超限（上限 {max_bytes} 字节）"),
                    ));
                }
                count = 0;
                pad = 3;
            }
            continue;
        }
        if pad > 0 {
            return Err(AppError::media_mirror(
                "IMAGE_DATA_URI_BAD_BASE64",
                "data URI Base64 填充后出现多余字符",
            ));
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => {
                return Err(AppError::media_mirror(
                    "IMAGE_DATA_URI_BAD_BASE64",
                    "data URI 包含非法 Base64 字符",
                ));
            }
        };
        buf[count] = val;
        count += 1;
        if count == 4 {
            let triple = ((buf[0] as u32) << 18)
                | ((buf[1] as u32) << 12)
                | ((buf[2] as u32) << 6)
                | (buf[3] as u32);
            out.push(((triple >> 16) & 0xFF) as u8);
            out.push(((triple >> 8) & 0xFF) as u8);
            out.push((triple & 0xFF) as u8);
            if out.len() > max_bytes {
                return Err(AppError::media_mirror(
                    "IMAGE_TOO_LARGE",
                    format!("源图体积超限（上限 {max_bytes} 字节）"),
                ));
            }
            count = 0;
        }
    }

    if pad == 1 || pad == 2 {
        return Err(AppError::media_mirror(
            "IMAGE_DATA_URI_BAD_BASE64",
            "data URI Base64 填充不完整",
        ));
    }
    match count {
        0 => {}
        1 => {
            return Err(AppError::media_mirror(
                "IMAGE_DATA_URI_BAD_BASE64",
                "data URI Base64 长度非法",
            ))
        }
        2 => {
            let triple = ((buf[0] as u32) << 18) | ((buf[1] as u32) << 12);
            out.push(((triple >> 16) & 0xFF) as u8);
        }
        3 => {
            let triple =
                ((buf[0] as u32) << 18) | ((buf[1] as u32) << 12) | ((buf[2] as u32) << 6);
            out.push(((triple >> 16) & 0xFF) as u8);
            out.push(((triple >> 8) & 0xFF) as u8);
        }
        _ => {}
    }
    if out.len() > max_bytes {
        return Err(AppError::media_mirror(
            "IMAGE_TOO_LARGE",
            format!("源图体积超限（实际 {} 字节，上限 {max_bytes} 字节）", out.len()),
        ));
    }
    Ok(out)
}

/// 若 `source_url` 已经是当前站点的 `/img/images/<key>` R2 持久地址，提取安全的 R2 对象键，
/// 避免 Worker 自抓取同域 URL 触发 Cloudflare 522 / 1042 循环错误。
pub fn extract_same_origin_r2_key(source_url: &str, public_base_url: &str) -> Option<String> {
    let base = public_base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return None;
    }
    let prefix = format!("{base}/img/");
    let raw_key = source_url.trim().strip_prefix(&prefix)?;
    if raw_key.is_empty()
        || !raw_key.starts_with("images/")
        || raw_key.contains("..")
        || raw_key.contains('\\')
        || raw_key.contains('\0')
        || raw_key.contains('?')
        || raw_key.contains('#')
        || raw_key.contains('%')
    {
        return None;
    }
    Some(raw_key.to_string())
}

/// Fail-closed image mirroring to R2. Any SSRF violation, fetch timeout/error, non-2xx status,
/// oversized body (>20MB), non-image Content-Type, magic-byte mismatch, or R2 put error
/// immediately returns Err(AppError::MediaMirror) — silent degradation is strictly forbidden.
pub async fn mirror_image_to_r2(
    bucket: &Bucket,
    job_id: &str,
    kind: &str,
    source_url: &str,
    public_base_url: &str,
) -> Result<String, AppError> {
    let trimmed = source_url.trim();
    let base = public_base_url.trim_end_matches('/');

    // 1. 已在本站 R2 的 `/img/images/...` 持久链接：直查 R2 head 校验存在性，避免同域自请求失败
    if let Some(existing_key) = extract_same_origin_r2_key(trimmed, base) {
        let head = bucket.head(&existing_key).await.map_err(|e| {
            AppError::media_mirror(
                "R2_HEAD_FAILED",
                format!(
                    "{kind} 校验既有 R2 图卡失败: {}",
                    redact_secrets(&e.to_string())
                ),
            )
        })?;
        if head.is_none() {
            return Err(AppError::media_mirror(
                "IMAGE_R2_KEY_NOT_FOUND",
                format!("{kind} 引用的本站 R2 图卡不存在: {existing_key}"),
            ));
        }
        return Ok(format!("{base}/img/{existing_key}"));
    }

    // 2. `data:image/...;base64,...` 内联位图（供沙箱无公网图床的 Agent 直传成品图卡/封面，落盘 R2 后替换为短链）
    let (ctype, ext, bytes) = if trimmed
        .get(..5)
        .map_or(false, |p| p.eq_ignore_ascii_case("data:"))
    {
        decode_data_image_uri(trimmed)?
    } else {
        let mut res = fetch_image_once(trimmed).await?;
        if res.0 == 429 || (500..=599).contains(&res.0) {
            res = fetch_image_once(trimmed).await?;
        }
        let (status, ctype, ext, bytes) = res;
        if !(200..300).contains(&status) {
            return Err(AppError::media_mirror(
                "IMAGE_MIRROR_HTTP_ERROR",
                format!("{kind} 图卡转存 R2 失败：源站返回 HTTP {status}"),
            ));
        }
        (ctype, ext, bytes)
    };

    let key = format!("images/{job_id}/{kind}.{ext}");

    let mut meta = HttpMetadata::default();
    meta.content_type = Some(ctype);

    bucket
        .put(&key, bytes)
        .http_metadata(meta)
        .execute()
        .await
        .map_err(|e| {
            AppError::media_mirror(
                "R2_PUT_FAILED",
                format!("{kind} 图卡写入 R2 失败: {}", redact_secrets(&e.to_string())),
            )
        })?;

    Ok(format!("{base}/img/{key}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_source_url_allows_public_https_and_blocks_ssrf_variants() {
        assert!(validate_image_source_url("https://cdn.example.com/a/b.png").is_ok());

        let blocked = [
            "http://cdn.example.com/a.png",
            "ftp://cdn.example.com/a.png",
            "https://cdn.example.com:8443/a.png",
            "https://user:pass@cdn.example.com/a.png",
            "https://127.0.0.1/a.png",
            "https://10.0.0.1/a.png",
            "https://172.16.0.1/a.png",
            "https://192.168.1.1/a.png",
            "https://169.254.169.254/latest/meta-data/",
            "https://100.100.100.200/latest/meta-data/",
            "https://[::1]/a.png",
            "https://[::ffff:169.254.169.254]/a.png",
            "https://[::127.0.0.1]/a.png",
            "https://[64:ff9b::169.254.169.254]/a.png",
            "https://[2002:7f00:0001::]/a.png",
            "https://[fc00::1]/a.png",
            "https://[fe80::1]/a.png",
            "https://localhost/a.png",
            "https://redis/a.png",
            "https://metadata.google.internal/a.png",
            "https://sub.metadata.google.internal/a.png",
            "https://foo.local/a.png",
        ];
        for u in blocked {
            assert!(
                validate_image_source_url(u).is_err(),
                "expected SSRF block for {u}"
            );
        }
    }

    #[test]
    fn content_type_and_magic_bytes_reject_spoofed_payloads() {
        assert_eq!(
            validate_image_content_type(Some("image/png; charset=binary")).unwrap(),
            "image/png"
        );
        assert!(validate_image_content_type(Some("text/html")).is_err());
        assert!(validate_image_content_type(Some("image/svg+xml")).is_err());
        assert!(validate_image_content_type(None).is_err());

        assert_eq!(
            detect_image_magic(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00]).unwrap(),
            ("image/png", "png")
        );
        assert_eq!(
            detect_image_magic(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap(),
            ("image/jpeg", "jpg")
        );
        assert_eq!(
            detect_image_magic(b"RIFF\x10\x00\x00\x00WEBP").unwrap(),
            ("image/webp", "webp")
        );
        assert_eq!(
            detect_image_magic(b"GIF89a\x01\x00").unwrap(),
            ("image/gif", "gif")
        );
        assert!(detect_image_magic(b"<html><body>not an image</body></html>").is_err());
        assert!(detect_image_magic(b"<svg xmlns='http://www.w3.org/2000/svg'/>").is_err());
    }

    #[test]
    fn data_uri_decodes_valid_png_and_rejects_svg_or_spoofed() {
        // 1x1 transparent PNG
        let png_uri = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let (mime, ext, bytes) = decode_data_image_uri(png_uri).unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(ext, "png");
        assert!(bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]));

        // SVG data URI must be rejected
        let svg_uri = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0naHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmcnLz4=";
        assert!(decode_data_image_uri(svg_uri).is_err());

        // Spoofed image/png header with HTML bytes must fail magic check
        let spoof_uri = "data:image/png;base64,PGh0bWw+bm90IHBuZzwvaHRtbD4=";
        assert!(decode_data_image_uri(spoof_uri).is_err());
    }

    #[test]
    fn same_origin_r2_key_extraction_blocks_traversal() {
        assert_eq!(
            extract_same_origin_r2_key(
                "https://mp.memory-mesh.example.com/img/images/job_123/card-0.png",
                "https://mp.memory-mesh.example.com"
            ),
            Some("images/job_123/card-0.png".to_string())
        );
        assert_eq!(
            extract_same_origin_r2_key(
                "https://mp.memory-mesh.example.com/img/images/../secret",
                "https://mp.memory-mesh.example.com"
            ),
            None
        );
        assert_eq!(
            extract_same_origin_r2_key(
                "https://other.example.com/img/images/job_123/card-0.png",
                "https://mp.memory-mesh.example.com"
            ),
            None
        );
    }
}
