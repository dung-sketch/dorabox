import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { generateUploadUrl, deleteFilesFromR2, extractR2Key } from './services/r2.service.js';
import { supabaseAdmin } from './services/supabase.service.js';
import adminRouter, { wipeUserAccountCompletely, getFeedConfigState, getMaintenanceConfigState } from './routes/admin.routes.js';
import { renderAdminPage } from './views/admin_page.js';
import { renderArtPlayerPage } from './views/artplayer_page.js';
import { renderLandingPage } from './views/landing_page.js';
import { renderPostPreviewPage } from './views/post_preview_page.js';
import { renderPrivacyPolicyPage, renderTermsOfServicePage } from './views/legal_pages.js';
import { sendFcmHttpV1Message } from './services/firebase.service.js';
import pkgAgora from 'agora-token';
const { RtcTokenBuilder, RtcRole } = pkgAgora;

dotenv.config();

const app = express();
const PORT = process.env.PORT || 4000;

const LATEST_APP_VERSION = '5.1.2';
const LATEST_APP_BUILD = 63;
const MIN_SUPPORTED_VERSION = '5.1.2';
const MIN_SUPPORTED_BUILD = 63;
const LATEST_APK_URL = 'https://doraboxcdn.zpiltk.io.vn/apk/Dorabox-v5.1.2.apk';

function extractClientBuild(req: express.Request): number {
  const rawHeader = req.headers['x-dorabox-build'];
  const headerStr = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const queryStr = req.query?.b ?? req.query?.build;
  const n = Number(headerStr ?? queryStr ?? 0);
  return Number.isFinite(n) ? Math.floor(n) : 0;
}

app.use(cors());
app.use(express.json());

// Cổng kiểm soát phiên bản: vô hiệu hóa 100% API đối với các phiên bản cũ (< 5.1.2 / build < 63)
app.use((req, res, next) => {
  const pathOnly = (req.path || req.url || '').split('?')[0].toLowerCase();
  if (!pathOnly.startsWith('/api/')) return next();

  const isExempt =
    pathOnly === '/api/health' ||
    pathOnly === '/api/app-version' ||
    pathOnly === '/api/system/maintenance' ||
    pathOnly === '/api/maintenance' ||
    pathOnly.startsWith('/api/admin') ||
    pathOnly.startsWith('/api/dorabox@') ||
    pathOnly.startsWith('/api/dorabox%40');

  if (isExempt) return next();

  const rawHeader = req.headers['x-dorabox-build'];
  const headerStr = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const clientBuild = Number(headerStr || 0);

  if (!Number.isFinite(clientBuild) || Math.floor(clientBuild) < MIN_SUPPORTED_BUILD) {
    return res.status(426).json({
      success: false,
      code: 'APP_UPDATE_REQUIRED',
      error: `Phiên bản này đã ngừng hỗ trợ. Vui lòng cập nhật lên Dorabox v${LATEST_APP_VERSION} để tiếp tục sử dụng.`,
      latest_version: LATEST_APP_VERSION,
      min_version: MIN_SUPPORTED_VERSION,
      min_supported_build: MIN_SUPPORTED_BUILD,
      build_number: LATEST_APP_BUILD,
      apk_url: LATEST_APK_URL,
    });
  }

  return next();
});

const ADMIN_PORTAL_PATH = (process.env.ADMIN_PORTAL_PATH || '/dorabox@dungkito.com').trim();

// Giao diện Web Admin Portal bí mật (Hỗ trợ chuẩn xác 100% trên cả Vercel Serverless và Local)
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  const rawPath = (req.path || req.url || '').split('?')[0];
  const lowerPath = rawPath.toLowerCase();
  const targetLower = ADMIN_PORTAL_PATH.toLowerCase();

  if (
    lowerPath === targetLower ||
    lowerPath === '/dorabox@dungkito.com' ||
    lowerPath === '/dorabox%40dungkito.com' ||
    lowerPath === '/api/dorabox@dungkito.com' ||
    lowerPath === '/api/dorabox%40dungkito.com'
  ) {
    return res.send(renderAdminPage());
  }
  next();
});

// Chặn tuyệt đối đường dẫn /admin cũ (Trả về 404 Not Found như không hề tồn tại)
app.get('/admin', (req, res) => {
  res.status(404).send('Cannot GET /admin');
});

// Trình phát video ArtPlayer bảo mật và tự động co giãn theo kích thước
app.get('/watch', (req, res) => {
  const videoUrl = req.query.url ? String(req.query.url) : '';
  const title = req.query.title ? String(req.query.title) : 'Dorabox Video';
  res.send(renderArtPlayerPage(videoUrl, title));
});

// Android App Links Domain Verification (Google Digital Asset Links)
const ASSET_LINKS_PAYLOAD = [
  {
    relation: [
      'delegate_permission/common.handle_all_urls',
      'delegate_permission/common.get_login_creds',
    ],
    target: {
      namespace: 'android_app',
      package_name: 'com.tinelfi.dorabox',
      sha256_cert_fingerprints: [
        'C7:70:59:93:FF:96:6B:B1:56:46:4A:7C:80:FE:95:56:24:CA:79:49:7F:8D:9C:10:78:5E:1A:9F:8A:04:4B:CA',
      ],
    },
  },
];

app.get(['/.well-known/assetlinks.json', '/api/.well-known/assetlinks.json'], (_req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');
  return res.status(200).json(ASSET_LINKS_PAYLOAD);
});

// Cổng mở trực tiếp hồ sơ người dùng / OA trên ứng dụng Dorabox
app.get(['/u/:id', '/user/:id'], (req, res) => {
  const userId = req.params.id ? String(req.params.id).trim() : '';
  if (!userId) {
    return res.redirect('/');
  }
  const safeId = userId.replace(/[^a-zA-Z0-9_-]/g, '');
  const apkUrl = LATEST_APK_URL;
  res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  return res.send(`<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Mở hồ sơ trên Dorabox</title>
  <script>
    (function() {
      var ua = navigator.userAgent || '';
      var isAndroid = /Android/i.test(ua);
      var isIOS = /iPhone|iPad|iPod/i.test(ua);
      if (!isAndroid && !isIOS) return;
      var params = new URLSearchParams(window.location.search);
      if (params.get('web') === '1') return;
      var cleanUrl = window.location.href.split('#')[0];
      var fallbackWebUrl = cleanUrl + (cleanUrl.indexOf('?') === -1 ? '?web=1' : '&web=1');
      if (isAndroid) {
        window.location.replace("intent://user/${safeId}#Intent;scheme=dorabox;package=com.tinelfi.dorabox;S.browser_fallback_url=" + encodeURIComponent(fallbackWebUrl) + ";end");
      } else {
        window.location.href = "dorabox://user/${safeId}";
      }
    })();
  </script>
  <style>
    body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:#F8FAFC; color:#0F172A; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:20px; }
    .card { max-width:420px; width:100%; background:#fff; border:1px solid #E2E8F0; border-radius:24px; padding:32px 24px; text-align:center; box-shadow:0 12px 30px rgba(0,102,255,0.08); }
    .btn { display:block; margin-top:12px; padding:13px 18px; border-radius:14px; font-weight:700; text-decoration:none; }
    .primary { background:#0066FF; color:#fff; }
    .secondary { background:#F1F5F9; color:#0F172A; }
  </style>
</head>
<body>
  <div class="card">
    <h2 style="margin:0 0 10px;">Mở bằng ứng dụng Dorabox</h2>
    <p style="margin:0 0 20px; color:#64748B; font-size:14px; line-height:1.5;">Vui lòng mở liên kết này trực tiếp trong ứng dụng Dorabox v${LATEST_APP_VERSION}.</p>
    <a class="btn primary" href="intent://user/${safeId}#Intent;scheme=dorabox;package=com.tinelfi.dorabox;S.browser_fallback_url=${encodeURIComponent(apkUrl)};end">Mở trong Dorabox</a>
    <a class="btn secondary" href="${apkUrl}">Tải Dorabox Android v${LATEST_APP_VERSION}</a>
  </div>
</body>
</html>`);
});

// Cổng chia sẻ bài viết thông minh & bảo mật (Smart Post Preview & OpenGraph SSR)
app.get(['/p/:id', '/post/:id'], async (req, res) => {
  const postId = req.params.id ? String(req.params.id).trim() : '';
  const host = req.get('host') || 'www.zpiltk.io.vn';
  const apkUrl = LATEST_APK_URL;
  const version = LATEST_APP_VERSION;

  if (!postId) {
    return res.status(404).send(renderPostPreviewPage(null, { notFound: true, host, apkUrl, version }));
  }

  try {
    const { data: post, error } = await supabaseAdmin
      .from('posts')
      .select(`
        id,
        content,
        media_urls,
        link_url,
        link_title,
        likes_count,
        comments_count,
        visibility,
        allow_download_images,
        allow_download_videos,
        created_at,
        author:profiles!author_id (
          id,
          username,
          display_name,
          avatar_url,
          bio,
          is_verified,
          is_vip,
          is_oa,
          account_type
        )
      `)
      .eq('id', postId)
      .maybeSingle();

    if (error || !post) {
      return res.status(404).send(renderPostPreviewPage(null, { notFound: true, host, apkUrl, version }));
    }

    // Vô hiệu hóa hoàn toàn xem công khai trên trình duyệt: bắt buộc mở qua ứng dụng Dorabox
    const author = Array.isArray(post.author) ? post.author[0] : post.author;
    if ((author as any)?.is_banned === true || (author as any)?.is_hidden === true) {
      return res.status(404).send(renderPostPreviewPage(null, { notFound: true, host, apkUrl, version }));
    }

    res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');

    res.send(
      renderPostPreviewPage(
        { ...post, author },
        {
          host,
          apkUrl,
          version,
          isRestricted: true,
        }
      )
    );
  } catch (err: any) {
    console.error('Error rendering post preview:', err);
    res.status(500).send(renderPostPreviewPage(null, { notFound: true, host, apkUrl, version }));
  }
});

// Admin REST APIs
app.use('/api/admin', adminRouter);

// Public Feed Configuration API (Edge Caching 15s)
app.get('/api/feed-config', async (req, res) => {
  res.setHeader('Cache-Control', 'public, s-maxage=15, stale-while-revalidate=60');
  const feedCfg = await getFeedConfigState();
  res.json({ success: true, ...feedCfg });
});

// Trang chủ Dorabox Social - Showcase & Download Portal chính thức (Edge Caching 30s)
app.get('/', async (req, res) => {
  res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=120');

  let realPosts: any[] = [];
  let oaProfiles: any[] = [];

  try {
    // 1. Lấy bài viết chính thức từ Dorabox OA và Dorabox Creators OA
    const { data: postsData } = await supabaseAdmin
      .from('posts')
      .select(`
        id,
        content,
        media_urls,
        likes_count,
        comments_count,
        created_at,
        allow_download_images,
        allow_download_videos,
        author:profiles!author_id (
          id,
          username,
          display_name,
          avatar_url,
          is_oa
        )
      `)
      .in('author_id', ['f1b9d3fc-6a20-4e56-8de5-7477c0c1a864', 'f56d69ef-e2d0-4bb4-b64b-47c1371f3d28'])
      .order('created_at', { ascending: false })
      .limit(6);

    if (postsData && postsData.length > 0) {
      const doraboxPost = postsData.find((p: any) => p.author?.username === 'dorabox');
      const creatorPost = postsData.find((p: any) => p.author?.username === 'doraboxcreators');

      if (doraboxPost) realPosts.push(doraboxPost);
      if (creatorPost) realPosts.push(creatorPost);

      for (const p of postsData) {
        if (realPosts.length >= 2) break;
        if (!realPosts.some((x: any) => x.id === p.id)) realPosts.push(p);
      }
    }

    // 2. Lấy thông tin hồ sơ OA chính thức
    const { data: profilesData } = await supabaseAdmin
      .from('profiles')
      .select('id, username, display_name, avatar_url, is_oa')
      .in('username', ['dorabox', 'doraboxcreators']);

    if (profilesData) {
      oaProfiles = profilesData;
    }
  } catch (err: any) {
    console.error('Error fetching showcase data for landing page:', err);
  }

  res.send(
    renderLandingPage({
      latestVersion: LATEST_APP_VERSION,
      buildNumber: LATEST_APP_BUILD,
      apkUrl: LATEST_APK_URL,
      realPosts,
      oaProfiles,
      changelog: [
        '⚡ Trò chuyện siêu mượt 120 FPS: Mở bàn phím tức thì, đồng bộ Realtime ổn định & không khựng khi nhận tin nhắn mới.',
        '🖼️ Tải ảnh & video qua streaming trực tiếp mượt mà, tiến trình phần trăm thời gian thực không nhấp nháy.',
        '🔗 Tự động mở trực tiếp ứng dụng Dorabox khi bấm liên kết chia sẻ nhờ Android App Links chuẩn xác.',
        '🔒 Đồng bộ Dorabox v5.1.2 & vô hiệu hóa 100% toàn bộ các phiên bản cũ trước đó.'
      ]
    })
  );
});

// Điều khoản dịch vụ và Chính sách quyền riêng tư chuẩn mực cho App Store & Play Store
app.get(['/privacy', '/privacy-policy'], (req, res) => {
  res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  res.send(renderPrivacyPolicyPage());
});

app.get(['/terms', '/terms-of-service'], (req, res) => {
  res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  res.send(renderTermsOfServicePage());
});

// SEO Sitemap.xml tự động cập nhật bài viết công khai mới nhất (Edge Caching 1 giờ)
app.get('/sitemap.xml', async (req, res) => {
  res.setHeader('Content-Type', 'application/xml');
  res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');

  let dynamicPostUrls = '';
  try {
    const { data: posts } = await supabaseAdmin
      .from('posts')
      .select('id, created_at')
      .or('visibility.eq.public,visibility.is.null')
      .order('created_at', { ascending: false })
      .limit(60);

    if (posts && posts.length > 0) {
      dynamicPostUrls = posts
        .map(
          (p) => `
  <url>
    <loc>https://www.zpiltk.io.vn/p/${p.id}</loc>
    <lastmod>${new Date(p.created_at || Date.now()).toISOString().split('T')[0]}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>`
        )
        .join('');
    }
  } catch (err: any) {
    console.error('Error generating sitemap posts:', err);
  }

  const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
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
  </url>${dynamicPostUrls}
</urlset>`;

  res.send(sitemapXml.trim());
});

// SEO Robots.txt cho Google Search Console
app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  res.setHeader('Cache-Control', 'public, s-maxage=86400, stale-while-revalidate=604800');
  res.send(`User-agent: *
Allow: /
Allow: /p/
Allow: /post/
Allow: /privacy
Allow: /terms
Disallow: /api/
Disallow: /dorabox@dungkito.com
Disallow: /watch

Sitemap: https://www.zpiltk.io.vn/sitemap.xml
`);
});

// PWA Web App Manifest (Hỗ trợ Thêm vào màn hình chính trên iOS và Android)
app.get(['/manifest.json', '/site.webmanifest'], (req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json');
  res.setHeader('Cache-Control', 'public, s-maxage=86400, stale-while-revalidate=604800');
  res.json({
    name: 'Dorabox Social',
    short_name: 'Dorabox',
    description: 'Mạng xã hội kết nối diệu kỳ, sẻ chia niềm vui!',
    start_url: '/',
    id: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#FFFFFF',
    theme_color: '#0066FF',
    icons: [
      {
        src: 'https://doraboxcdn.zpiltk.io.vn/avatars/f1b9d3fc-6a20-4e56-8de5-7477c0c1a864/avatar.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any maskable'
      },
      {
        src: 'https://doraboxcdn.zpiltk.io.vn/avatars/f1b9d3fc-6a20-4e56-8de5-7477c0c1a864/avatar.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any maskable'
      }
    ]
  });
});

// PWA Service Worker
app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  res.send(`const CACHE_NAME = 'dorabox-pwa-v1';
const PRECACHE_URLS = [
  '/',
  '/manifest.json',
  '/privacy',
  '/terms',
  'https://doraboxcdn.zpiltk.io.vn/avatars/f1b9d3fc-6a20-4e56-8de5-7477c0c1a864/avatar.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});
`);
});

// Health check (Edge Caching 15s)
app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'public, s-maxage=15, stale-while-revalidate=60');
  res.json({
    platform: 'Dorabox API',
    status: 'online',
    version: LATEST_APP_VERSION,
    build_number: LATEST_APP_BUILD,
    min_supported_build: MIN_SUPPORTED_BUILD,
    timestamp: new Date().toISOString(),
  });
});

// App Version & Force Update Check v5.1.2 (Edge Caching 15s)
app.get('/api/app-version', async (req, res) => {
  res.setHeader('Cache-Control', 'public, s-maxage=15, stale-while-revalidate=60');
  const feedCfg = await getFeedConfigState();
  res.json({
    latest_version: LATEST_APP_VERSION,
    build_number: LATEST_APP_BUILD,
    min_supported_version: MIN_SUPPORTED_VERSION,
    min_supported_build: MIN_SUPPORTED_BUILD,
    feed_shuffle_enabled: feedCfg.shuffle_enabled,
    apk_url: LATEST_APK_URL,
    force_update: true,
    changelog: [
      '⚡ Tối ưu bàn phím & đồng bộ tin nhắn Realtime tức thì, triệt tiêu khựng lag khi tin mới tới.',
      '🖼️ Gửi ảnh & video streaming siêu mượt trên Cloudflare R2 với tiến trình thực.',
      '🔗 Mở trực tiếp liên kết chia sẻ bằng ứng dụng Dorabox (xác thực Android App Links chuẩn xác).',
      '🔒 Vô hiệu hóa 100% toàn bộ phiên bản cũ trước Dorabox v5.1.2.'
    ]
  });
});

// Kiểm tra trạng thái bảo trì & vô hiệu hóa 100% phiên bản cũ (< build 63)
app.get(['/api/system/maintenance', '/api/maintenance'], async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  const clientBuild = extractClientBuild(req);
  if (clientBuild < MIN_SUPPORTED_BUILD) {
    return res.json({
      success: true,
      maintenance: {
        enabled: true,
        force_update: true,
        title: 'Phiên bản Dorabox này đã ngừng hỗ trợ',
        message: `Toàn bộ phiên bản cũ đã bị vô hiệu hóa để nâng cao bảo mật. Vui lòng cập nhật lên Dorabox v${LATEST_APP_VERSION} để tiếp tục sử dụng: ${LATEST_APK_URL}`,
        latest_version: LATEST_APP_VERSION,
        apk_url: LATEST_APK_URL,
        estimated_end: null,
      },
    });
  }

  const maintenance = await getMaintenanceConfigState();
  res.json({
    success: true,
    maintenance,
  });
});

/**
 * Endpoint sinh Agora RTC Token cho tính năng gọi thoại & video trên Dorabox
 * GET /api/agora/token?channel=...&uid=...
 */
app.get('/api/agora/token', (req, res) => {
  try {
    const channelName = req.query.channel ? String(req.query.channel).trim() : '';
    const uid = req.query.uid ? Number(req.query.uid) : 0;

    if (!channelName) {
      return res.status(400).json({ success: false, error: 'Thiếu tham số channel' });
    }

    const appId = process.env.AGORA_APP_ID || 'a1f29a9e08154229931541308c4e4d29';
    const appCertificate = process.env.AGORA_APP_CERTIFICATE || '4534665a8c094e6588faf3766ac12cc2';

    if (!appCertificate) {
      return res.status(500).json({ success: false, error: 'AGORA_APP_CERTIFICATE chưa được cấu hình' });
    }

    const role = RtcRole.PUBLISHER;
    const expireTimeInSeconds = 86400; // 24 giờ

    const token = RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      channelName,
      uid,
      role,
      expireTimeInSeconds,
      expireTimeInSeconds
    );

    return res.json({
      success: true,
      token,
      appId,
      channelName,
      uid,
      expiresIn: expireTimeInSeconds,
    });
  } catch (error: any) {
    console.error('Error generating Agora token:', error);
    return res.status(500).json({ success: false, error: error.message || 'Lỗi sinh token Agora' });
  }
});


/**
 * Endpoint cấp Presigned URL upload ảnh lên Cloudflare R2
 * Android client gọi endpoint này lấy link rồi đẩy file trực tiếp lên R2
 */
app.all('/api/upload/presigned-url', async (req, res) => {
  try {
    const userId = req.body?.userId || req.query.userId;
    const folder = req.body?.folder || req.query.folder || 'posts';
    const contentType = req.body?.contentType || req.query.contentType || 'image/webp';

    if (!userId) {
      return res.status(400).json({ error: 'userId is required' });
    }

    const fileExt = req.body?.fileExt || req.query?.fileExt;

    const allowedFolders = ['avatars', 'chat', 'covers', 'audio', 'music'] as const;
    const safeFolder = allowedFolders.includes(folder as any) ? (folder as typeof allowedFolders[number]) : 'posts';

    const result = await generateUploadUrl(
      String(userId),
      safeFolder,
      String(contentType),
      fileExt ? String(fileExt) : undefined
    );

    return res.json({
      success: true,
      data: result,
    });
  } catch (error: any) {
    console.error('Error generating presigned URL:', error);
    return res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
});

/**
 * Endpoint Xóa Danh Sách Tệp Media Trên Cloudflare R2 (Giải Phóng Dung Lượng)
 * POST /api/media/delete-batch
 * Body: { urls: string[] }
 */
app.post('/api/media/delete-batch', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Missing Bearer token' });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ' });

    const { urls } = req.body;
    if (!Array.isArray(urls) || urls.length === 0) {
      return res.json({ success: true, deleted: [] });
    }

    // Bảo mật: Người dùng chỉ được xóa tệp trong thư mục của chính mình (hoặc admin)
    const targetUrls = urls.filter((u: any) => {
      if (typeof u !== 'string') return false;
      const key = extractR2Key(u);
      if (!key) return false;
      return key.includes(`/${user.id}/`) || key.startsWith(`${user.id}/`);
    });

    if (targetUrls.length === 0) {
      return res.json({ success: true, deleted: [], note: 'Không có tệp hợp lệ thuộc quyền sở hữu' });
    }

    const result = await deleteFilesFromR2(targetUrls);
    return res.json({
      success: true,
      deleted: result.deleted,
      errors: result.errors,
      count: result.deleted.length,
    });
  } catch (err: any) {
    console.error('Error deleting media batch:', err);
    return res.status(500).json({ error: err.message || 'Internal Server Error' });
  }
});

/**
 * Endpoint Xóa Bài Viết & Dọn Sạch Toàn Bộ Media Đính Kèm Trên Cloudflare R2
 * DELETE /api/posts/:id hoặc DELETE /api/user/posts/:id
 */
app.delete(['/api/posts/:id', '/api/user/posts/:id'], async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Missing Bearer token' });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ' });

    const postId = req.params.id;
    if (!postId) return res.status(400).json({ error: 'Thiếu postId' });

    // 1. Kiểm tra bài viết & quyền sở hữu
    const { data: post, error: fetchErr } = await supabaseAdmin
      .from('posts')
      .select('id, author_id, media_urls')
      .eq('id', postId)
      .maybeSingle();

    if (fetchErr || !post) {
      return res.status(404).json({ error: 'Không tìm thấy bài viết' });
    }

    if (post.author_id !== user.id) {
      return res.status(403).json({ error: 'Bạn không có quyền xóa bài viết của người khác' });
    }

    // 2. Xóa bài viết khỏi cơ sở dữ liệu Supabase
    const { error: delErr } = await supabaseAdmin
      .from('posts')
      .delete()
      .eq('id', postId);

    if (delErr) throw delErr;

    // 3. Xóa các báo cáo liên quan
    try {
      await supabaseAdmin.from('reports').delete().eq('target_id', postId);
    } catch (_) {}

    // 4. Xóa toàn bộ file media (ảnh, video, nhạc) trên Cloudflare R2 để giải phóng dung lượng
    let r2Result = { deleted: [] as string[], errors: [] as any[] };
    if (post.media_urls && Array.isArray(post.media_urls) && post.media_urls.length > 0) {
      r2Result = await deleteFilesFromR2(post.media_urls);
    }

    return res.json({
      success: true,
      message: 'Đã xóa bài viết và giải phóng dung lượng Cloudflare R2 thành công',
      deletedFilesCount: r2Result.deleted.length,
      deletedFiles: r2Result.deleted,
    });
  } catch (err: any) {
    console.error('Error deleting post with R2 cleanup:', err);
    return res.status(500).json({ error: err.message || 'Internal Server Error' });
  }
});

/**
 * Endpoint tra cứu Email tương ứng với Username
 * Hỗ trợ tính năng đăng nhập bằng Email hoặc Username trên Dorabox
 */
app.post('/api/auth/resolve-username', async (req, res) => {
  try {
    let { username } = req.body;
    if (!username) {
      return res.status(400).json({ error: 'Username is required' });
    }
    username = String(username).replace(/^@/, '').trim().toLowerCase();

    // 1. Tìm profile theo username
    const { data: profile, error: profileErr } = await supabaseAdmin
      .from('profiles')
      .select('id, username')
      .ilike('username', username)
      .maybeSingle();

    if (!profile) {
      return res.status(404).json({ error: 'Username không tồn tại' });
    }

    // 2. Tra cứu email của user thông qua Supabase Admin Auth
    const { data: userData, error: userErr } = await supabaseAdmin.auth.admin.getUserById(profile.id);
    if (!userData?.user?.email) {
      return res.status(404).json({ error: 'Không tìm thấy email liên kết' });
    }

    return res.json({
      success: true,
      email: userData.user.email,
    });
  } catch (err: any) {
    console.error('Error resolving username:', err);
    return res.status(500).json({ error: err.message || 'Internal Server Error' });
  }
});

/**
 * Endpoint gửi Push Notification qua FCM (Hỗ trợ chuẩn HTTP v1 mới nhất)
 */
app.post('/api/fcm/send', async (req, res) => {
  try {
    const { fcmToken, title, body, data, channelId } = req.body;
    if (!fcmToken || !title) {
      return res.status(400).json({ error: 'fcmToken and title are required' });
    }

    // 1. Thử gửi qua Firebase Admin SDK chuẩn HTTP v1 mới nhất (Service Account)
    const v1Result = await sendFcmHttpV1Message({
      token: fcmToken,
      title,
      body,
      channelId,
      data,
    });

    if (v1Result.success) {
      return res.json({ success: true, messageId: v1Result.messageId });
    }

    // 2. Dự phòng: Legacy Server Key (nếu có cấu hình)
    const fcmServerKey = process.env.FCM_SERVER_KEY;
    if (fcmServerKey) {
      const targetChannel = channelId || 'dorabox_general_v3';
      let soundName = 'ting';
      if (targetChannel.includes('messages')) {
        soundName = 'tingtingmes';
      } else if (targetChannel.includes('calls')) {
        soundName = 'goiden';
      }

      const isCall = targetChannel.includes('calls') || (data && data.type === 'call');
      const legacyPayload: any = {
        to: fcmToken,
        priority: 'high',
        data: {
          ...(data || {}),
          title,
          body,
        },
        android: {
          priority: 'high',
        },
      };

      const legacyTag =
        data && data.conversation_id
          ? `conv_${data.conversation_id}`
          : data && data.sender_id
            ? `sender_${data.sender_id}`
            : undefined;
      legacyPayload.notification = {
        title,
        body,
        sound: soundName,
        android_channel_id: targetChannel,
        ...(legacyTag ? { tag: legacyTag } : {}),
      };
      legacyPayload.android.notification = {
        channel_id: targetChannel,
        sound: soundName,
        ...(legacyTag ? { tag: legacyTag } : {}),
      };

      const response = await fetch('https://fcm.googleapis.com/fcm/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `key=${fcmServerKey}`,
        },
        body: JSON.stringify(legacyPayload),
      });

      const resData = await response.json();
      return res.json({ success: true, result: resData });
    }

    console.error(`❌ [FCM Error] Không thể gửi thông báo: ${v1Result.error}`);
    return res.status(500).json({
      success: false,
      error: v1Result.error || 'Firebase Admin SDK chưa được cấu hình Service Account (HTTP v1)',
      hint: 'Hãy cấu hình biến môi trường FIREBASE_SERVICE_ACCOUNT_KEY trên Vercel hoặc file JSON Service Account ở Backend',
    });
  } catch (error: any) {
    console.error('Error in /api/fcm/send:', error);
    return res.status(500).json({ error: error.message || 'FCM send failed' });
  }
});

/**
 * Endpoint xóa bình luận an toàn cho User (Kiểm tra token & quyền tác giả/chủ bài viết)
 */
app.delete('/api/user/comments/:id', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token) {
      return res.status(401).json({ error: 'Missing Bearer token' });
    }

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) {
      return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn' });
    }

    const commentId = req.params.id;
    const { data: comment, error: fetchErr } = await supabaseAdmin
      .from('comments')
      .select('id, user_id, post_id')
      .eq('id', commentId)
      .maybeSingle();

    if (fetchErr || !comment) {
      return res.status(404).json({ error: 'Không tìm thấy bình luận' });
    }

    let isAuthorized = comment.user_id === user.id;
    if (!isAuthorized) {
      const { data: post } = await supabaseAdmin
        .from('posts')
        .select('author_id')
        .eq('id', comment.post_id)
        .maybeSingle();
      if (post && post.author_id === user.id) {
        isAuthorized = true;
      }
    }

    if (!isAuthorized) {
      return res.status(403).json({ error: 'Bạn không có quyền xóa bình luận này' });
    }

    const { error: delErr } = await supabaseAdmin.from('comments').delete().eq('id', commentId);
    if (delErr) {
      return res.status(500).json({ error: delErr.message });
    }

    return res.json({ success: true, message: 'Đã xóa bình luận thành công' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Lấy danh sách tên người dùng bị cấm / bảo lưu (Công khai cho Mobile Client)
 */
app.get('/api/auth/banned-usernames', async (req, res) => {
  try {
    const { data } = await supabaseAdmin.from('banned_usernames').select('username');
    if (data && data.length > 0) {
      return res.json({ success: true, usernames: data.map((d: any) => d.username) });
    }
  } catch (_) {}

  const defaultList = [
    'admin', 'administrator', 'superadmin', 'dorabox', 'dorabox_admin',
    'official', 'support', 'help', 'moderator', 'system', 'root',
    'security', 'api', 'null', 'undefined', 'doraemon'
  ];
  return res.json({ success: true, usernames: defaultList });
});

/**
 * Lấy danh sách cuộc trò chuyện của người dùng hiện tại (Hỗ trợ cả 1-1 và Nhóm)
 */
app.get('/api/user/conversations', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Missing Bearer token' });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) {
      return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ' });
    }

    // 1. Lấy hội thoại cá nhân hoặc nhóm mà user tạo
    const { data: convs, error } = await supabaseAdmin
      .from('conversations')
      .select('*')
      .or(`user_a.eq.${user.id},user_b.eq.${user.id},created_by.eq.${user.id}`)
      .order('last_message_at', { ascending: false });

    if (error) throw error;

    const map = new Map<string, any>();
    for (const c of (convs || [])) map.set(c.id, c);

    // 2. Lấy thêm các nhóm mà user là thành viên trong member_ids (thử cả string và array JSON)
    try {
      const { data: groupConvs } = await supabaseAdmin
        .from('conversations')
        .select('*')
        .eq('is_group', true)
        .contains('member_ids', JSON.stringify([user.id]))
        .order('last_message_at', { ascending: false });

      for (const g of (groupConvs || [])) map.set(g.id, g);
    } catch (_) {}

    try {
      const { data: groupConvsArr } = await supabaseAdmin
        .from('conversations')
        .select('*')
        .eq('is_group', true)
        .contains('member_ids', [user.id])
        .order('last_message_at', { ascending: false });

      for (const g of (groupConvsArr || [])) map.set(g.id, g);
    } catch (_) {}

    const combined = Array.from(map.values()).sort((a, b) => {
      const timeA = new Date(a.last_message_at || a.created_at || 0).getTime();
      const timeB = new Date(b.last_message_at || b.created_at || 0).getTime();
      return timeB - timeA;
    });

    return res.json({ success: true, conversations: combined });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Tìm hoặc tạo cuộc trò chuyện giữa 2 người dùng
 */
app.post('/api/user/conversations', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Missing Bearer token' });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) {
      return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ' });
    }

    const { peerId } = req.body;
    if (!peerId) return res.status(400).json({ error: 'Missing peerId' });

    const idA = user.id.localeCompare(peerId) < 0 ? user.id : peerId;
    const idB = user.id.localeCompare(peerId) < 0 ? peerId : user.id;

    const { data: existing } = await supabaseAdmin
      .from('conversations')
      .select('*')
      .or(`and(user_a.eq.${idA},user_b.eq.${idB}),and(user_a.eq.${idB},user_b.eq.${idA})`)
      .maybeSingle();

    if (existing) {
      return res.json({ success: true, conversation: existing });
    }

    const { data: inserted, error: insErr } = await supabaseAdmin
      .from('conversations')
      .insert({
        user_a: idA,
        user_b: idB,
        last_message: 'Đã bắt đầu cuộc trò chuyện',
        last_message_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (insErr) throw insErr;
    return res.json({ success: true, conversation: inserted });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Tạo nhóm trò chuyện mới
 */
app.post('/api/user/groups', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Missing Bearer token' });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ' });

    const { name, memberIds, avatarUrl } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Tên nhóm không được để trống' });
    }

    const initialMembers = Array.isArray(memberIds) ? memberIds : [];
    const membersSet = new Set<string>([user.id, ...initialMembers]);
    const finalMemberIds = Array.from(membersSet);

    const { data: inserted, error: insErr } = await supabaseAdmin
      .from('conversations')
      .insert({
        is_group: true,
        name: name.trim(),
        avatar_url: avatarUrl || null,
        created_by: user.id,
        user_a: user.id,
        member_ids: finalMemberIds,
        nicknames: {},
        last_message: `Đã tạo nhóm trò chuyện "${name.trim()}"`,
        last_message_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (insErr) throw insErr;
    return res.json({ success: true, conversation: inserted });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Cập nhật thông tin nhóm (Tên nhóm, Avatar nhóm, Thành viên, Biệt danh)
 */
app.put('/api/user/groups/:id', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Missing Bearer token' });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ' });

    const groupId = req.params.id;
    const { data: conv, error: fetchErr } = await supabaseAdmin
      .from('conversations')
      .select('*')
      .eq('id', groupId)
      .maybeSingle();

    if (fetchErr || !conv || !conv.is_group) {
      return res.status(404).json({ error: 'Không tìm thấy nhóm trò chuyện' });
    }

    const memberList: string[] = Array.isArray(conv.member_ids) ? conv.member_ids : [];
    const isMember = memberList.includes(user.id) || conv.created_by === user.id;
    if (!isMember) {
      return res.status(403).json({ error: 'Bạn không phải thành viên của nhóm này' });
    }

    const updateData: any = {};
    const { name, avatarUrl, memberIds, nicknames } = req.body;
    if (name !== undefined) updateData.name = name.trim();
    if (avatarUrl !== undefined) updateData.avatar_url = avatarUrl;
    if (memberIds !== undefined && Array.isArray(memberIds)) {
      updateData.member_ids = memberIds;
    }
    if (nicknames !== undefined && typeof nicknames === 'object') {
      updateData.nicknames = nicknames;
    }

    const { data: updated, error: updateErr } = await supabaseAdmin
      .from('conversations')
      .update(updateData)
      .eq('id', groupId)
      .select()
      .single();

    if (updateErr) throw updateErr;
    return res.json({ success: true, conversation: updated });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Rời nhóm hoặc Giải tán / Xóa nhóm trò chuyện
 */
app.delete('/api/user/groups/:id', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Missing Bearer token' });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ' });

    const groupId = req.params.id;
    const { data: conv, error: fetchErr } = await supabaseAdmin
      .from('conversations')
      .select('*')
      .eq('id', groupId)
      .maybeSingle();

    if (fetchErr || !conv || !conv.is_group) {
      return res.status(404).json({ error: 'Không tìm thấy nhóm trò chuyện' });
    }

    // Nếu người dùng là người tạo nhóm: Xóa vĩnh viễn toàn bộ nhóm và tin nhắn
    if (conv.created_by === user.id) {
      await supabaseAdmin.from('messages').delete().eq('conversation_id', groupId);
      await supabaseAdmin.from('conversations').delete().eq('id', groupId);
      return res.json({ success: true, action: 'deleted', message: 'Đã xóa và giải tán nhóm trò chuyện thành công' });
    }

    // Nếu là thành viên: Rời nhóm (gỡ user.id ra khỏi member_ids)
    const memberList: string[] = Array.isArray(conv.member_ids) ? conv.member_ids : [];
    const newMembers = memberList.filter(id => id !== user.id);
    await supabaseAdmin.from('conversations').update({ member_ids: newMembers }).eq('id', groupId);
    return res.json({ success: true, action: 'left', message: 'Bạn đã rời khỏi nhóm trò chuyện thành công' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Xóa cuộc trò chuyện cá nhân hoặc nhóm
 */
app.delete('/api/user/conversations/:id', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Missing Bearer token' });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) {
      return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn' });
    }

    const convId = req.params.id;
    const { data: conv, error: fetchErr } = await supabaseAdmin
      .from('conversations')
      .select('*')
      .eq('id', convId)
      .maybeSingle();

    if (fetchErr || !conv) {
      return res.status(404).json({ error: 'Không tìm thấy cuộc trò chuyện' });
    }

    if (conv.is_group) {
      if (conv.created_by === user.id) {
        await supabaseAdmin.from('messages').delete().eq('conversation_id', convId);
        await supabaseAdmin.from('conversations').delete().eq('id', convId);
        return res.json({ success: true, message: 'Đã giải tán nhóm thành công' });
      } else {
        const memberList: string[] = Array.isArray(conv.member_ids) ? conv.member_ids : [];
        const newMembers = memberList.filter(id => id !== user.id);
        await supabaseAdmin.from('conversations').update({ member_ids: newMembers }).eq('id', convId);
        return res.json({ success: true, message: 'Đã rời khỏi nhóm thành công' });
      }
    }

    if (conv.user_a !== user.id && conv.user_b !== user.id) {
      return res.status(403).json({ error: 'Bạn không có quyền xóa cuộc trò chuyện này' });
    }

    // Xóa messages trước, sau đó xóa conversation
    await supabaseAdmin.from('messages').delete().eq('conversation_id', convId);
    const { error: delErr } = await supabaseAdmin.from('conversations').delete().eq('id', convId);
    if (delErr) {
      return res.status(500).json({ error: delErr.message });
    }

    return res.json({ success: true, message: 'Đã xóa cuộc trò chuyện thành công' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Endpoint người dùng tự xóa tài khoản vĩnh viễn (Self-deletion)
 * Xác thực Bearer JWT token của Supabase Auth, sau đó xóa toàn bộ dữ liệu & auth user
 */
app.delete('/api/user/account', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token) {
      return res.status(401).json({ error: 'Missing Bearer token' });
    }

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) {
      return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn' });
    }

    const result = await wipeUserAccountCompletely(user.id);
    if (!result.success) {
      return res.status(500).json({ error: result.error || 'Lỗi khi xóa sạch tài khoản' });
    }

    return res.json({ success: true, message: 'Đã xóa vĩnh viễn và quét sạch toàn bộ dữ liệu tài khoản người dùng thành công.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// KHO ÂM NHẠC DORABOX CDN (Chọn nhanh 0ms & Lưu lịch sử nhạc đã tải)
// -------------------------------------------------------------

app.get('/api/music', async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    let currentUserId: string | null = null;

    if (token) {
      try {
        const { data: { user } } = await supabaseAdmin.auth.getUser(token);
        currentUserId = user?.id || null;
      } catch (_) {}
    }

    let query = supabaseAdmin
      .from('music_tracks')
      .select('id, title, artist, audio_url, duration_seconds, file_size, uploaded_by, is_system, play_count, created_at')
      .order('is_system', { ascending: false })
      .order('play_count', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(100);

    if (currentUserId) {
      query = query.or(`is_system.eq.true,uploaded_by.eq.${currentUserId}`);
    } else {
      query = query.eq('is_system', true);
    }

    if (q) {
      query = query.or(`title.ilike.%${q}%,artist.ilike.%${q}%`);
    }

    const { data, error } = await query;
    if (error) {
      if (/relation .*music_tracks.* does not exist/i.test(error.message || '')) {
        return res.json({ success: true, tracks: [], needsMigration: true });
      }
      throw error;
    }

    return res.json({ success: true, tracks: data || [] });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/music', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Missing Bearer token' });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ' });

    const title = String(req.body?.title || '').trim() || 'Âm thanh Dorabox';
    const artist = String(req.body?.artist || '').trim();
    const audioUrl = String(req.body?.audioUrl || req.body?.audio_url || '').trim();
    const durationSeconds = Math.max(0, Math.round(Number(req.body?.durationSeconds || req.body?.duration_seconds || 0) || 0));
    const fileSize = Math.max(0, Math.round(Number(req.body?.fileSize || req.body?.file_size || 0) || 0));

    if (!audioUrl) {
      return res.status(400).json({ error: 'Thiếu audioUrl' });
    }

    const { data, error } = await supabaseAdmin
      .from('music_tracks')
      .insert({
        title,
        artist,
        audio_url: audioUrl,
        duration_seconds: durationSeconds,
        file_size: fileSize,
        uploaded_by: user.id,
        is_system: false,
      })
      .select()
      .single();

    if (error) throw error;
    return res.json({ success: true, track: data });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/music/:id/play', async (req, res) => {
  try {
    const { id } = req.params;
    const { data: cur } = await supabaseAdmin
      .from('music_tracks')
      .select('play_count')
      .eq('id', id)
      .maybeSingle();
    if (cur) {
      await supabaseAdmin
        .from('music_tracks')
        .update({ play_count: (cur.play_count || 0) + 1 })
        .eq('id', id);
    }
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.delete('/api/music/:id', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Missing Bearer token' });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ' });

    const { id } = req.params;
    const { data: track } = await supabaseAdmin
      .from('music_tracks')
      .select('id, uploaded_by, is_system, audio_url')
      .eq('id', id)
      .maybeSingle();

    if (!track) return res.status(404).json({ error: 'Không tìm thấy bài hát' });
    if (track.is_system || track.uploaded_by !== user.id) {
      return res.status(403).json({ error: 'Bạn không có quyền xóa bài hát này' });
    }

    const { error } = await supabaseAdmin.from('music_tracks').delete().eq('id', id);
    if (error) throw error;

    if (track.audio_url) {
      await deleteFilesFromR2([track.audio_url]).catch(() => {});
    }
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

if (process.env.NODE_ENV !== 'production' || !process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`🚀 Dorabox Backend API running at http://localhost:${PORT}`);
  });
}

export default app;
