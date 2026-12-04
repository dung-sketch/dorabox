use crate::config::AppConfig;
use crate::services::agora::build_rtc_token_uid;
use crate::services::fcm::{FcmService, SendFcmRequest};
use crate::services::r2::{delete_files_from_r2, generate_upload_url, extract_r2_key};
use crate::services::supabase::SupabaseService;
use crate::views::artplayer::render_artplayer;
use crate::views::landing::render_landing_page;
use crate::views::legal::{render_privacy_policy, render_terms_of_service};
use crate::views::post_preview::render_post_preview;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse};
use axum::Json;
use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Clone)]
pub struct AppState {
    pub config: AppConfig,
    pub http_client: Client,
    pub supabase: SupabaseService,
    pub fcm: FcmService,
}

// ----------------- Public Landing, Legal & Media Views -----------------

pub async fn landing_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let (posts, profiles) = state.supabase.get_landing_showcase().await;
    let html = render_landing_page(
        "https://doraboxcdn.zpiltk.io.vn/apk/Dorabox-v5.1.2.apk",
        "5.1.2",
        &posts,
        &profiles,
    );

    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "public, s-maxage=30, stale-while-revalidate=120"),
        ],
        Html(html),
    )
}

pub async fn assetlinks_handler() -> impl IntoResponse {
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/json; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=300, s-maxage=300"),
        ],
        Json(json!([
            {
                "relation": [
                    "delegate_permission/common.handle_all_urls",
                    "delegate_permission/common.get_login_creds"
                ],
                "target": {
                    "namespace": "android_app",
                    "package_name": "com.tinelfi.dorabox",
                    "sha256_cert_fingerprints": [
                        "C7:70:59:93:FF:96:6B:B1:56:46:4A:7C:80:FE:95:56:24:CA:79:49:7F:8D:9C:10:78:5E:1A:9F:8A:04:4B:CA"
                    ]
                }
            }
        ])),
    )
}

pub async fn user_preview_handler(Path(user_id): Path<String>) -> impl IntoResponse {
    let safe_id: String = user_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let apk_url = "https://doraboxcdn.zpiltk.io.vn/apk/Dorabox-v5.1.2.apk";
    let html = format!(
        r#"<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Mở hồ sơ trên Dorabox</title>
  <script>
    (function() {{
      var ua = navigator.userAgent || '';
      var isAndroid = /Android/i.test(ua);
      var isIOS = /iPhone|iPad|iPod/i.test(ua);
      if (!isAndroid && !isIOS) return;
      var params = new URLSearchParams(window.location.search);
      if (params.get('web') === '1') return;
      var cleanUrl = window.location.href.split('#')[0];
      var fallbackWebUrl = cleanUrl + (cleanUrl.indexOf('?') === -1 ? '?web=1' : '&web=1');
      if (isAndroid) {{
        window.location.replace("intent://user/{safe_id}#Intent;scheme=dorabox;package=com.tinelfi.dorabox;S.browser_fallback_url=" + encodeURIComponent(fallbackWebUrl) + ";end");
      }} else {{
        window.location.href = "dorabox://user/{safe_id}";
      }}
    }})();
  </script>
  <style>
    body {{ margin:0; font-family:system-ui,-apple-system,sans-serif; background:#F8FAFC; color:#0F172A; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:20px; }}
    .card {{ max-width:420px; width:100%; background:#fff; border:1px solid #E2E8F0; border-radius:24px; padding:32px 24px; text-align:center; }}
    .btn {{ display:block; margin-top:12px; padding:13px 18px; border-radius:14px; font-weight:700; text-decoration:none; }}
    .primary {{ background:#0066FF; color:#fff; }}
    .secondary {{ background:#F1F5F9; color:#0F172A; }}
  </style>
</head>
<body>
  <div class="card">
    <h2 style="margin:0 0 10px;">Mở bằng ứng dụng Dorabox</h2>
    <p style="margin:0 0 20px; color:#64748B; font-size:14px;">Vui lòng mở liên kết này trực tiếp trong ứng dụng Dorabox v5.1.2.</p>
    <a class="btn primary" href="dorabox://user/{safe_id}">Mở trong Dorabox</a>
    <a class="btn secondary" href="{apk_url}">Tải Dorabox Android v5.1.2</a>
  </div>
</body>
</html>"#
    );
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "private, no-store, no-cache"),
        ],
        Html(html),
    )
}

pub async fn post_preview_handler(
    State(state): State<Arc<AppState>>,
    Path(post_id): Path<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let host = headers
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("www.zpiltk.io.vn");

    match state.supabase.get_post_by_id(&post_id).await {
        Ok(Some(post)) => {
            // Vô hiệu hóa xem công khai trên trình duyệt: luôn yêu cầu mở bằng ứng dụng Dorabox
            let html = render_post_preview(Some(&post), host, true);
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                    (header::CACHE_CONTROL, "private, no-store, no-cache"),
                ],
                Html(html),
            )
        }
        _ => {
            let html = render_post_preview(None, host, false);
            (
                StatusCode::NOT_FOUND,
                [
                    (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                    (header::CACHE_CONTROL, "no-cache"),
                ],
                Html(html),
            )
        }
    }
}

pub async fn watch_handler(Query(params): Query<Value>) -> impl IntoResponse {
    let url = params.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let title = params.get("title").and_then(|v| v.as_str()).unwrap_or("Dorabox Video");
    Html(render_artplayer(url, title))
}

pub async fn privacy_handler() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "public, s-maxage=3600, stale-while-revalidate=86400"),
        ],
        Html(render_privacy_policy()),
    )
}

pub async fn terms_handler() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "public, s-maxage=3600, stale-while-revalidate=86400"),
        ],
        Html(render_terms_of_service()),
    )
}

pub async fn sitemap_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let posts = state.supabase.get_sitemap_posts().await;
    let mut post_urls = String::new();
    for p in posts {
        if let Some(id) = p.get("id").and_then(|v| v.as_str()) {
            let created_at = p
                .get("created_at")
                .and_then(|v| v.as_str())
                .unwrap_or("2026-11-01")
                .split('T')
                .next()
                .unwrap_or("2026-11-01");
            post_urls.push_str(&format!(
                r#"
  <url>
    <loc>https://www.zpiltk.io.vn/p/{}</loc>
    <lastmod>{}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>"#,
                id, created_at
            ));
        }
    }

    let xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://www.zpiltk.io.vn/</loc>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>https://www.zpiltk.io.vn/privacy</loc>
    <changefreq>monthly</changefreq>
    <priority>0.5</priority>
  </url>
  <url>
    <loc>https://www.zpiltk.io.vn/terms</loc>
    <changefreq>monthly</changefreq>
    <priority>0.5</priority>
  </url>{}
</urlset>"#,
        post_urls
    );

    (
        [
            (header::CONTENT_TYPE, "application/xml; charset=utf-8"),
            (header::CACHE_CONTROL, "public, s-maxage=3600, stale-while-revalidate=86400"),
        ],
        xml,
    )
}

pub async fn robots_handler() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::CACHE_CONTROL, "public, s-maxage=86400"),
        ],
        r#"User-agent: *
Allow: /
Allow: /p/
Allow: /post/
Allow: /privacy
Allow: /terms
Disallow: /api/
Disallow: /watch

Sitemap: https://www.zpiltk.io.vn/sitemap.xml
"#,
    )
}

pub async fn manifest_handler() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "application/manifest+json; charset=utf-8"),
            (header::CACHE_CONTROL, "public, s-maxage=86400"),
        ],
        Json(json!({
            "name": "Dorabox Social",
            "short_name": "Dorabox",
            "description": "Mạng xã hội kết nối diệu kỳ, sẻ chia niềm vui!",
            "start_url": "/",
            "id": "/",
            "display": "standalone",
            "orientation": "portrait",
            "background_color": "#FFFFFF",
            "theme_color": "#0066FF",
            "icons": [
                {
                    "src": "https://doraboxcdn.zpiltk.io.vn/avatars/f1b9d3fc-6a20-4e56-8de5-7477c0c1a864/avatar.png",
                    "sizes": "192x192",
                    "type": "image/png",
                    "purpose": "any maskable"
                },
                {
                    "src": "https://doraboxcdn.zpiltk.io.vn/avatars/f1b9d3fc-6a20-4e56-8de5-7477c0c1a864/avatar.png",
                    "sizes": "512x512",
                    "type": "image/png",
                    "purpose": "any maskable"
                }
            ]
        })),
    )
}

// ----------------- Core API Endpoints -----------------

pub async fn health_handler() -> impl IntoResponse {
    Json(json!({
        "platform": "Dorabox Rust API",
        "status": "online",
        "version": "5.1.2",
        "build_number": 63,
        "min_supported_build": 63,
        "engine": "Axum / Tokio / Rust 2024",
    }))
}

pub async fn app_version_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let feed_cfg = state.supabase.get_system_config("feed_config").await;
    let shuffle = feed_cfg
        .as_ref()
        .and_then(|v| v.get("shuffle_enabled").or_else(|| v.get("shuffleEnabled")).and_then(|b| b.as_bool()))
        .unwrap_or(true);

    (
        [(header::CACHE_CONTROL, "public, s-maxage=15, stale-while-revalidate=60")],
        Json(json!({
            "latest_version": "5.1.2",
            "build_number": 63,
            "min_supported_version": "5.1.2",
            "min_supported_build": 63,
            "feed_shuffle_enabled": shuffle,
            "apk_url": "https://doraboxcdn.zpiltk.io.vn/apk/Dorabox-v5.1.2.apk",
            "force_update": true,
            "changelog": [
                "⚡ Tối ưu bàn phím mượt mà 120 FPS, đồng bộ tin nhắn Realtime tức thì & triệt tiêu khựng khi có tin mới.",
                "🖼️ Tải ảnh & video qua streaming trực tiếp mượt mà trên Cloudflare R2.",
                "🔗 Mở thẳng ứng dụng từ liên kết chia sẻ nhờ Android App Links xác thực chuẩn xác.",
                "🔒 Vô hiệu hóa 100% toàn bộ phiên bản cũ trước Dorabox v5.1.2."
            ]
        })),
    )
}

#[derive(Deserialize)]
pub struct MaintenanceQuery {
    pub b: Option<i64>,
    pub build: Option<i64>,
}

pub async fn maintenance_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<MaintenanceQuery>,
) -> impl IntoResponse {
    let header_build = headers
        .get("x-dorabox-build")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<i64>().ok());
    let effective_build = header_build.or(query.b).or(query.build).unwrap_or(0);

    if effective_build < 63 {
        return (
            [(header::CACHE_CONTROL, "private, no-store, no-cache, must-revalidate")],
            Json(json!({
                "success": true,
                "maintenance": {
                    "enabled": true,
                    "force_update": true,
                    "title": "Phiên bản Dorabox này đã ngừng hỗ trợ",
                    "message": "Toàn bộ phiên bản cũ đã bị vô hiệu hóa để nâng cao bảo mật. Vui lòng cập nhật lên Dorabox v5.1.2 để tiếp tục sử dụng: https://doraboxcdn.zpiltk.io.vn/apk/Dorabox-v5.1.2.apk",
                    "latest_version": "5.1.2",
                    "apk_url": "https://doraboxcdn.zpiltk.io.vn/apk/Dorabox-v5.1.2.apk",
                    "estimated_end": Value::Null
                }
            })),
        );
    }

    let cfg = state.supabase.get_system_config("maintenance_mode").await;
    let enabled = cfg.as_ref().and_then(|v| v.get("enabled")).and_then(|b| b.as_bool()).unwrap_or(false);
    let title = cfg
        .as_ref()
        .and_then(|v| v.get("title"))
        .and_then(|s| s.as_str())
        .unwrap_or("Dorabox đang bảo trì hệ thống");
    let message = cfg
        .as_ref()
        .and_then(|v| v.get("message"))
        .and_then(|s| s.as_str())
        .unwrap_or("");
    let estimated_end = cfg.as_ref().and_then(|v| v.get("estimated_end")).cloned().unwrap_or(Value::Null);

    (
        [(header::CACHE_CONTROL, "private, no-store, no-cache, must-revalidate")],
        Json(json!({
            "success": true,
            "maintenance": {
                "enabled": enabled,
                "title": title,
                "message": message,
                "estimated_end": estimated_end
            }
        })),
    )
}

pub async fn feed_config_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cfg = state.supabase.get_system_config("feed_config").await;
    let shuffle = cfg
        .as_ref()
        .and_then(|v| v.get("shuffle_enabled").or_else(|| v.get("shuffleEnabled")).and_then(|b| b.as_bool()))
        .unwrap_or(true);
    Json(json!({
        "success": true,
        "shuffle_enabled": shuffle
    }))
}

#[derive(Deserialize)]
pub struct AgoraTokenQuery {
    pub channel: Option<String>,
    pub uid: Option<u32>,
}

pub async fn agora_token_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AgoraTokenQuery>,
) -> impl IntoResponse {
    let channel_name = query.channel.as_deref().unwrap_or("").trim();
    if channel_name.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "error": "Thiếu tham số channel" })),
        );
    }

    let uid = query.uid.unwrap_or(0);
    let expire_seconds = 86400; // 24 hours

    match build_rtc_token_uid(
        &state.config.agora_app_id,
        &state.config.agora_app_certificate,
        channel_name,
        uid,
        expire_seconds,
    ) {
        Ok(token) => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "token": token,
                "appId": state.config.agora_app_id,
                "channelName": channel_name,
                "uid": uid,
                "expiresIn": expire_seconds
            })),
        ),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "error": err })),
        ),
    }
}

#[derive(Deserialize)]
pub struct PresignedUrlRequest {
    #[serde(rename = "userId")]
    pub user_id: Option<String>,
    pub folder: Option<String>,
    #[serde(rename = "contentType")]
    pub content_type: Option<String>,
    #[serde(rename = "fileExt")]
    pub file_ext: Option<String>,
}

pub async fn presigned_url_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PresignedUrlRequest>,
) -> impl IntoResponse {
    let user_id = match body.user_id {
        Some(ref u) if !u.trim().is_empty() => u.trim(),
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "userId is required" })),
            );
        }
    };

    let folder = body.folder.as_deref().unwrap_or("posts");
    let content_type = body.content_type.as_deref().unwrap_or("image/webp");
    let file_ext = body.file_ext.as_deref();

    let res = generate_upload_url(&state.config, user_id, folder, content_type, file_ext);

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "data": res
        })),
    )
}

#[derive(Deserialize)]
pub struct DeleteBatchRequest {
    pub urls: Option<Vec<String>>,
}

pub async fn delete_batch_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<DeleteBatchRequest>,
) -> impl IntoResponse {
    let auth_header = headers.get(header::AUTHORIZATION).and_then(|h| h.to_str().ok());
    let token = auth_header.and_then(|h| h.strip_prefix("Bearer ").or_else(|| h.strip_prefix("bearer "))).unwrap_or("");
    if token.is_empty() {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Missing Bearer token" })));
    }

    let user = match state.supabase.get_user_from_token(token).await {
        Ok(u) => u,
        Err(_) => return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Phiên đăng nhập không hợp lệ" }))),
    };

    let urls = body.urls.unwrap_or_default();
    if urls.is_empty() {
        return (StatusCode::OK, Json(json!({ "success": true, "deleted": [], "count": 0 })));
    }

    // Security check: only allow user to delete files under their user_id
    let mut target_urls = Vec::new();
    for u in urls {
        if let Some(key) = extract_r2_key(&u, &state.config.r2_bucket_name) {
            if key.contains(&format!("/{}/", user.id)) || key.starts_with(&format!("{}/", user.id)) {
                target_urls.push(u);
            }
        }
    }

    if target_urls.is_empty() {
        return (
            StatusCode::OK,
            Json(json!({ "success": true, "deleted": [], "note": "Không có tệp hợp lệ thuộc quyền sở hữu" })),
        );
    }

    let (deleted, errors) = delete_files_from_r2(&state.http_client, &state.config, &target_urls).await;
    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "deleted": deleted,
            "errors": errors,
            "count": deleted.len()
        })),
    )
}

pub async fn delete_post_handler(
    State(state): State<Arc<AppState>>,
    Path(post_id): Path<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let auth_header = headers.get(header::AUTHORIZATION).and_then(|h| h.to_str().ok());
    let token = auth_header.and_then(|h| h.strip_prefix("Bearer ").or_else(|| h.strip_prefix("bearer "))).unwrap_or("");
    if token.is_empty() {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Missing Bearer token" })));
    }

    let user = match state.supabase.get_user_from_token(token).await {
        Ok(u) => u,
        Err(_) => return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Phiên đăng nhập không hợp lệ" }))),
    };

    let post = match state.supabase.get_post_by_id(&post_id).await {
        Ok(Some(p)) => p,
        _ => return (StatusCode::NOT_FOUND, Json(json!({ "error": "Không tìm thấy bài viết" }))),
    };

    let author_id = post.author.as_ref().and_then(|a| a.get("id")).and_then(|v| v.as_str()).unwrap_or("");
    if author_id != user.id {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Bạn không có quyền xóa bài viết của người khác" })),
        );
    }

    if let Err(e) = state.supabase.delete_post(&post_id).await {
        return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e })));
    }

    // Clean up R2 media
    let mut deleted_files = Vec::new();
    if let Some(media_urls) = post.media_urls {
        if !media_urls.is_empty() {
            let (d, _) = delete_files_from_r2(&state.http_client, &state.config, &media_urls).await;
            deleted_files = d;
        }
    }

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "message": "Đã xóa bài viết và giải phóng dung lượng Cloudflare R2 thành công",
            "deletedFilesCount": deleted_files.len(),
            "deletedFiles": deleted_files
        })),
    )
}

#[derive(Deserialize)]
pub struct ResolveUsernameRequest {
    pub username: Option<String>,
}

pub async fn resolve_username_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<ResolveUsernameRequest>,
) -> impl IntoResponse {
    let username = match body.username {
        Some(ref u) if !u.trim().is_empty() => u.trim(),
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Username is required" })),
            );
        }
    };

    match state.supabase.resolve_username(username).await {
        Ok(Some(email)) => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "email": email
            })),
        ),
        _ => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Username không tồn tại hoặc không tìm thấy email" })),
        ),
    }
}

pub async fn banned_usernames_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let list = state.supabase.get_banned_usernames().await;
    Json(json!({
        "success": true,
        "usernames": list
    }))
}

pub async fn fcm_send_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SendFcmRequest>,
) -> impl IntoResponse {
    let res = state.fcm.send_notification(req).await;
    Json(res)
}

pub async fn delete_comment_handler(
    State(state): State<Arc<AppState>>,
    Path(comment_id): Path<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let auth_header = headers.get(header::AUTHORIZATION).and_then(|h| h.to_str().ok());
    let token = auth_header.and_then(|h| h.strip_prefix("Bearer ").or_else(|| h.strip_prefix("bearer "))).unwrap_or("");
    if token.is_empty() {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Missing Bearer token" })));
    }

    let _user = match state.supabase.get_user_from_token(token).await {
        Ok(u) => u,
        Err(_) => return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Phiên đăng nhập không hợp lệ" }))),
    };

    match state.supabase.delete_comment(&comment_id).await {
        Ok(_) => (
            StatusCode::OK,
            Json(json!({ "success": true, "message": "Đã xóa bình luận thành công" })),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        ),
    }
}

#[derive(Deserialize)]
pub struct MusicQuery {
    pub q: Option<String>,
}

pub async fn list_music_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<MusicQuery>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer ").or_else(|| h.strip_prefix("bearer ")))
        .unwrap_or("");

    let user_id = if !token.is_empty() {
        state.supabase.get_user_from_token(token).await.ok().map(|u| u.id)
    } else {
        None
    };

    match state.supabase.list_music_tracks(user_id.as_deref(), query.q.as_deref()).await {
        Ok(tracks) => (StatusCode::OK, Json(json!({ "success": true, "tracks": tracks }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}

#[derive(Deserialize)]
pub struct CreateMusicRequest {
    pub title: Option<String>,
    pub artist: Option<String>,
    #[serde(rename = "audioUrl")]
    pub audio_url_camel: Option<String>,
    pub audio_url: Option<String>,
    #[serde(rename = "durationSeconds")]
    pub duration_camel: Option<i64>,
    pub duration_seconds: Option<i64>,
    #[serde(rename = "fileSize")]
    pub file_size_camel: Option<i64>,
    pub file_size: Option<i64>,
}

pub async fn create_music_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<CreateMusicRequest>,
) -> impl IntoResponse {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer ").or_else(|| h.strip_prefix("bearer ")))
        .unwrap_or("");

    if token.is_empty() {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Missing Bearer token" })));
    }

    let user = match state.supabase.get_user_from_token(token).await {
        Ok(u) => u,
        Err(_) => return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Phiên đăng nhập không hợp lệ" }))),
    };

    let audio_url = body.audio_url_camel.or(body.audio_url).unwrap_or_default().trim().to_string();
    if audio_url.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Thiếu audioUrl" })));
    }

    let title = body.title.unwrap_or_else(|| "Âm thanh Dorabox".to_string()).trim().to_string();
    let artist = body.artist.unwrap_or_default().trim().to_string();
    let duration = body.duration_camel.or(body.duration_seconds).unwrap_or(0).max(0);
    let file_size = body.file_size_camel.or(body.file_size).unwrap_or(0).max(0);

    let payload = json!({
        "title": if title.is_empty() { "Âm thanh Dorabox" } else { &title },
        "artist": artist,
        "audio_url": audio_url,
        "duration_seconds": duration,
        "file_size": file_size,
        "uploaded_by": user.id,
        "is_system": false
    });

    match state.supabase.insert_music_track(&payload).await {
        Ok(track) => (StatusCode::OK, Json(json!({ "success": true, "track": track }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))),
    }
}
