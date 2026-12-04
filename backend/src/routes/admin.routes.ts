import express, { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import dotenv from 'dotenv';
dotenv.config();
import { supabaseAdmin, isServiceRoleConfigured, supabaseKeyRole, formatSupabaseAdminError } from '../services/supabase.service.js';
import { sendFcmHttpV1Message, getFirebaseProjectId } from '../services/firebase.service.js';
import { deleteFilesFromR2, uploadBufferToR2, generateUploadUrl } from '../services/r2.service.js';

const router = Router();

// Cache cấu hình ngắn hạn (5s) đồng bộ qua Supabase system_config để không lệch giữa Serverless instances
const configCache = new Map<string, { value: any; fetchedAt: number }>();
const CONFIG_TTL_MS = 5000;

export async function getSystemConfig<T>(key: string, fallback: T): Promise<T> {
  const cached = configCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < CONFIG_TTL_MS) {
    return cached.value as T;
  }
  try {
    const { data, error } = await supabaseAdmin
      .from('system_config')
      .select('value')
      .eq('key', key)
      .maybeSingle();
    if (!error && data?.value !== undefined && data?.value !== null) {
      configCache.set(key, { value: data.value, fetchedAt: Date.now() });
      return data.value as T;
    }
  } catch (_) {}
  return fallback;
}

export async function setSystemConfig<T>(key: string, value: T): Promise<{ success: boolean; error?: string }> {
  try {
    const { error } = await supabaseAdmin
      .from('system_config')
      .upsert({
        key,
        value: value as any,
        updated_at: new Date().toISOString(),
      });
    if (error) {
      return { success: false, error: formatSupabaseAdminError(error, 'Không thể lưu cấu hình hệ thống') };
    }
    configCache.set(key, { value, fetchedAt: Date.now() });
    return { success: true };
  } catch (err: any) {
    return { success: false, error: formatSupabaseAdminError(err, 'Lỗi lưu system_config') };
  }
}

// Khóa bảo mật Admin - được nạp động từ biến môi trường
function getAdminSecret(): string {
  return (process.env.ADMIN_SECRET_KEY || '').trim();
}

// Hàm so sánh chuỗi bảo mật chống tấn công Timing Attack bằng SHA-256 Digest và crypto.timingSafeEqual
function secureCompare(a: string, b: string): boolean {
  if (!a || !b) return false;
  try {
    const hashA = crypto.createHash('sha256').update(String(a)).digest();
    const hashB = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(hashA, hashB);
  } catch (_) {
    return false;
  }
}

// Bộ lưu trữ IP chống Brute-Force đăng nhập Admin (Tối đa 5 lần thử sai, khóa 15 phút)
interface LoginAttemptRecord {
  failures: number;
  lockedUntil: number;
}
const loginAttemptsMap = new Map<string, LoginAttemptRecord>();
const MAX_LOGIN_FAILURES = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 phút

// Tạo session token bảo mật dựa trên Secret Key và ngày hiện tại
function generateAdminToken(): string {
  const secret = getAdminSecret();
  if (!secret) return '';
  return crypto
    .createHmac('sha256', secret)
    .update('dorabox_admin_session_' + new Date().toDateString())
    .digest('hex');
}

export type SecurityEventType =
  | 'admin_login'
  | 'role_change'
  | 'user_ban'
  | 'user_unban'
  | 'verify_toggle'
  | 'spam_clean'
  | 'broadcast'
  | 'rate_limit'
  | 'account_wiped'
  | 'group_deleted'
  | 'profile_lock'
  | 'screen_capture'
  | 'music_admin';

// Cấu trúc Nhật ký Bảo mật & Audit Log hệ thống
export interface SecurityAuditLog {
  id: string;
  timestamp: string;
  eventType: SecurityEventType;
  severity: 'info' | 'warning' | 'alert';
  actor: string;
  details: string;
  ip?: string;
}

const auditLogsBuffer: SecurityAuditLog[] = [
  {
    id: 'log-boot-01',
    timestamp: new Date().toISOString(),
    eventType: 'admin_login',
    severity: 'info',
    actor: 'system',
    details: 'Hệ thống bảo vệ Dorabox Security Shield v5.2.2 sẵn sàng.'
  }
];

export function logSecurityEvent(
  eventType: SecurityAuditLog['eventType'],
  details: string,
  severity: SecurityAuditLog['severity'] = 'info',
  actor = 'superadmin',
  ip?: string
) {
  const logItem: SecurityAuditLog = {
    id: 'log-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
    timestamp: new Date().toISOString(),
    eventType,
    severity,
    actor,
    details,
    ip
  };
  auditLogsBuffer.unshift(logItem);
  if (auditLogsBuffer.length > 200) {
    auditLogsBuffer.pop();
  }
  // Ghi bền vững vào bảng admin_audit_logs (bất đồng bộ an toàn)
  Promise.resolve(
    supabaseAdmin.from('admin_audit_logs').insert({
      type: eventType,
      detail: ip ? `${details} [IP: ${ip}]` : details,
      severity,
      actor,
    })
  ).catch(() => {});
}

/**
 * Middleware kiểm tra bảo mật nghiêm ngặt cho tất cả các API Quản trị
 */
export function requireAdminAuth(req: Request, res: Response, next: NextFunction) {
  const adminSecret = getAdminSecret();
  if (!adminSecret || adminSecret.length < 24) {
    return res.status(500).json({
      success: false,
      error: 'Bảo mật máy chủ: ADMIN_SECRET_KEY chưa được thiết lập an toàn trên Server (Yêu cầu tối thiểu 24 ký tự mã hóa).'
    });
  }

  const authHeader = req.headers.authorization;
  const adminKeyHeader = req.headers['x-admin-key'];

  const token = authHeader?.replace(/^Bearer\s+/i, '') || (typeof adminKeyHeader === 'string' ? adminKeyHeader : '');

  if (!token) {
    return res.status(401).json({
      success: false,
      error: 'Bảo mật: Yêu cầu đăng nhập Quản trị viên (Thiếu Admin Token/Key).'
    });
  }

  const validToken = generateAdminToken();
  if (secureCompare(token, adminSecret) || (validToken && secureCompare(token, validToken))) {
    return next();
  }

  return res.status(403).json({
    success: false,
    error: 'Bảo mật: Khóa bảo mật không chính xác hoặc phiên quản trị đã hết hạn.'
  });
}

// -------------------------------------------------------------
// 0. AUTHENTICATION & LOGIN (Không cần token để login)
// -------------------------------------------------------------

router.post('/login', async (req, res) => {
  try {
    const { password } = req.body;
    const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || 'unknown';
    const now = Date.now();

    // 1. Kiểm tra khóa Brute-Force đối với IP hiện tại
    const attempt = loginAttemptsMap.get(clientIp);
    if (attempt && attempt.lockedUntil > now) {
      const remainingSeconds = Math.ceil((attempt.lockedUntil - now) / 1000);
      logSecurityEvent(
        'rate_limit',
        `Chặn yêu cầu đăng nhập từ IP bị tạm khóa: ${clientIp} (Còn ${remainingSeconds}s)`,
        'alert',
        'security_shield',
        clientIp
      );
      return res.status(429).json({
        success: false,
        error: `Bảo mật: IP của bạn đã bị tạm khóa do nhập sai khóa quản trị quá 5 lần. Vui lòng thử lại sau ${remainingSeconds} giây.`
      });
    }

    // 2. Chống timing attack nhẹ bằng random jitter trễ
    const jitter = 150 + Math.floor(Math.random() * 150);
    await new Promise(resolve => setTimeout(resolve, jitter));

    // 3. Kiểm tra tính hợp lệ của ADMIN_SECRET cấu hình trên máy chủ
    const adminSecret = getAdminSecret();
    if (!adminSecret || adminSecret.length < 24) {
      logSecurityEvent(
        'admin_login',
        'Cảnh báo nghiêm trọng: Máy chủ chưa cấu hình ADMIN_SECRET_KEY đủ an toàn (yêu cầu >= 24 ký tự)',
        'alert',
        'system'
      );
      return res.status(500).json({
        success: false,
        error: 'Cấu hình bảo mật máy chủ: ADMIN_SECRET_KEY chưa được cấu hình hoặc chưa đạt tiêu chuẩn mã hóa.'
      });
    }

    // 4. So sánh mật khẩu an toàn theo thời gian thực (Constant-Time Comparison)
    const isMatched = typeof password === 'string' && secureCompare(password.trim(), adminSecret);

    if (!isMatched) {
      const currentFailures = (attempt ? attempt.failures : 0) + 1;
      const isLocking = currentFailures >= MAX_LOGIN_FAILURES;

      loginAttemptsMap.set(clientIp, {
        failures: isLocking ? 0 : currentFailures,
        lockedUntil: isLocking ? now + LOCKOUT_DURATION_MS : 0,
      });

      logSecurityEvent(
        'admin_login',
        `Nhập sai Master Key lần ${currentFailures}/${MAX_LOGIN_FAILURES} từ IP: ${clientIp}${isLocking ? ' -> KHÓA IP 15 PHÚT' : ''}`,
        isLocking ? 'alert' : 'warning',
        'unknown',
        clientIp
      );

      return res.status(401).json({
        success: false,
        error: isLocking
          ? 'Bạn đã nhập sai quá 5 lần. IP này đã bị khóa 15 phút vì lý do an toàn.'
          : `Khóa bảo mật không chính xác! Còn lại ${MAX_LOGIN_FAILURES - currentFailures} lần thử trước khi bị khóa tạm thời.`
      });
    }

    // 5. Đăng nhập thành công -> Xóa bộ nhớ đếm sai cho IP này
    loginAttemptsMap.delete(clientIp);

    const token = generateAdminToken();
    logSecurityEvent(
      'admin_login',
      'Quản trị viên đăng nhập thành công vào phiên điều hành Master Console',
      'info',
      'superadmin',
      clientIp
    );

    return res.json({
      success: true,
      message: 'Xác thực Quản trị viên thành công.',
      token,
      expiresIn: '24h'
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Kiểm tra token còn hiệu lực không
router.get('/auth/check', requireAdminAuth, (req, res) => {
  res.json({ success: true, authenticated: true, role: 'superadmin' });
});

// TẤT CẢ CÁC ROUTE PHÍA DƯỚI ĐỀU PHẢI QUA BẢO MẬT REQUIRE ADMIN AUTH
router.use(requireAdminAuth);

// -------------------------------------------------------------
// 1. DASHBOARD METRICS (Thống kê thời gian thực)
// -------------------------------------------------------------

router.get('/metrics', async (req, res) => {
  try {
    // 1. Ưu tiên RPC đơn truy vấn SQL tốc độ cao
    const { data: rpcMetrics, error: rpcErr } = await supabaseAdmin.rpc('admin_get_dashboard_metrics');
    if (!rpcErr && rpcMetrics && typeof rpcMetrics === 'object') {
      return res.json({
        success: true,
        metrics: rpcMetrics,
        serviceRole: {
          configured: isServiceRoleConfigured,
          role: supabaseKeyRole,
        },
      });
    }

    // 2. Fallback song song nếu migration 32 chưa chạy
    const [
      usersRes,
      verifiedRes,
      bannedRes,
      postsRes,
      commentsRes,
      pendingReportsRes,
      resolvedReportsRes,
      pendingOaRes,
      groupsRes
    ] = await Promise.all([
      supabaseAdmin.from('profiles').select('id', { count: 'exact', head: true }),
      supabaseAdmin.from('profiles').select('id', { count: 'exact', head: true }).eq('is_verified', true),
      supabaseAdmin.from('profiles').select('id', { count: 'exact', head: true }).eq('is_banned', true),
      supabaseAdmin.from('posts').select('id', { count: 'exact', head: true }),
      supabaseAdmin.from('comments').select('id', { count: 'exact', head: true }),
      supabaseAdmin.from('reports').select('id, target_type, target_id, reporter_id, reason').eq('status', 'pending'),
      supabaseAdmin.from('reports').select('id', { count: 'exact', head: true }).neq('status', 'pending'),
      supabaseAdmin.from('profiles').select('id', { count: 'exact', head: true }).eq('oa_pending_status', 'pending_approval'),
      supabaseAdmin.from('conversations').select('id', { count: 'exact', head: true }).eq('is_group', true),
    ]);

    let pendingViolationsCount = 0;
    let pendingBadgeRequestsCount = 0;

    const pendingReportRows = (pendingReportsRes.data || []) as any[];
    pendingReportRows.forEach(r => {
      const reasonStr = String(r.reason || '');
      const isReq = r.target_type === 'user' && (
        r.reporter_id === r.target_id ||
        /(yêu cầu|xét duyệt|tích|chụp|màn hình)/i.test(reasonStr)
      );
      if (isReq) {
        pendingBadgeRequestsCount++;
      } else {
        pendingViolationsCount++;
      }
    });

    const pendingOaCount = pendingOaRes.count || 0;
    const totalPendingRequests = pendingBadgeRequestsCount + pendingOaCount;

    return res.json({
      success: true,
      metrics: {
        totalUsers: usersRes.count || 0,
        verifiedUsers: verifiedRes.count || 0,
        bannedUsers: bannedRes.count || 0,
        totalPosts: postsRes.count || 0,
        totalComments: commentsRes.count || 0,
        pendingReports: pendingViolationsCount,
        resolvedReports: resolvedReportsRes.count || 0,
        pendingOaRequests: pendingOaCount,
        pendingBadgeRequests: pendingBadgeRequestsCount,
        pendingRequests: totalPendingRequests,
        totalGroups: groupsRes.count || 0,
      },
      serviceRole: {
        configured: isServiceRoleConfigured,
        role: supabaseKeyRole,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể tải thống kê') });
  }
});

// -------------------------------------------------------------
// 2. USER MANAGEMENT (Quản lý Thành viên)
// -------------------------------------------------------------

router.get('/users', async (req, res) => {
  try {
    const { q, filter } = req.query;
    const baseCols = 'id, username, display_name, avatar_url, bio, is_verified, is_vip, is_oa, account_type, is_banned, ban_type, banned_until, ban_reason, is_hidden, verification_badge, role, created_at, oa_category, oa_status, oa_info_edited_count, oa_pending_status, oa_pending_update, oa_always_public';
    const extendedCols = `${baseCols}, is_profile_locked, profile_locked_at`;

    const buildQuery = (cols: string) => {
      let query = supabaseAdmin
        .from('profiles')
        .select(cols)
        .order('created_at', { ascending: false });

      if (q && typeof q === 'string' && q.trim()) {
        const term = q.trim();
        query = query.or(`username.ilike.%${term}%,display_name.ilike.%${term}%`);
      }

      if (filter === 'verified') {
        query = query.eq('is_verified', true);
      } else if (filter === 'oa' || filter === 'vip') {
        query = query.or('is_oa.eq.true,is_vip.eq.true,account_type.eq.oa');
      } else if (filter === 'banned') {
        query = query.eq('is_banned', true);
      } else if (filter === 'hidden') {
        query = query.eq('is_hidden', true);
      } else if (filter === 'locked') {
        query = query.eq('is_profile_locked', true);
      } else if (filter === 'admin') {
        query = query.or('role.eq.admin,role.eq.moderator');
      }
      return query.limit(150);
    };

    let { data, error } = await buildQuery(extendedCols);
    // Fallback an toàn nếu cột v3.1.2 chưa tạo
    if (error && /column .* does not exist/i.test(error.message || '')) {
      const retry = await buildQuery(baseCols);
      data = retry.data;
      error = retry.error;
    }

    if (error) throw error;

    return res.json({ success: true, users: data || [] });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể tải danh sách người dùng') });
  }
});

// Cấp / Gỡ Tích Xanh
router.post('/users/:id/toggle-verify', async (req, res) => {
  try {
    const { id } = req.params;
    const isVerified = Boolean(req.body?.isVerified);

    let userResult: any = null;
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('admin_set_user_badge', {
      p_user_id: id,
      p_badge: isVerified ? 'blue' : 'none',
      p_is_verified: isVerified,
      p_is_oa: false,
    });

    if (!rpcErr && rpcData) {
      userResult = rpcData;
    } else {
      const { data, error } = await supabaseAdmin
        .from('profiles')
        .update({
          is_verified: isVerified,
          verification_badge: isVerified ? 'blue' : 'none',
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .select()
        .maybeSingle();

      if (error) throw error;
      if (!data) return res.status(404).json({ error: 'Không tìm thấy tài khoản người dùng.' });
      userResult = data;
    }

    logSecurityEvent(
      'verify_toggle',
      `${isVerified ? 'Cấp' : 'Gỡ'} Tích Xanh ✓ cho tài khoản (UID: ${id.substring(0, 8)}...)`,
      'info'
    );

    return res.json({ success: true, user: userResult, message: isVerified ? 'Đã cấp tích xanh ✓' : 'Đã gỡ tích xanh' });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Lỗi cập nhật Tích Xanh') });
  }
});

// Khóa / Đình chỉ / Mở Khóa Tài Khoản (Hỗ trợ tạm đình chỉ theo giờ và đình chỉ vĩnh viễn)
router.post('/users/:id/toggle-ban', async (req, res) => {
  try {
    const { id } = req.params;
    const { isBanned, banType = 'permanent', durationHours, banReason } = req.body;

    const banned = Boolean(isBanned);
    let bannedUntil: string | null = null;
    let effectiveBanType = 'none';

    if (banned) {
      effectiveBanType = banType === 'temporary' ? 'temporary' : 'permanent';
      if (effectiveBanType === 'temporary') {
        const hours = Number(durationHours) || 24;
        bannedUntil = new Date(Date.now() + hours * 3600 * 1000).toISOString();
      }
    }

    let userResult: any = null;
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('admin_set_user_ban', {
      p_user_id: id,
      p_is_banned: banned,
      p_ban_type: effectiveBanType,
      p_banned_until: bannedUntil,
      p_ban_reason: banned ? (banReason || 'Vi phạm tiêu chuẩn cộng đồng Dorabox.') : null,
    });

    if (!rpcErr && rpcData) {
      userResult = rpcData;
    } else {
      const { data, error } = await supabaseAdmin
        .from('profiles')
        .update({
          is_banned: banned,
          ban_type: effectiveBanType,
          banned_until: bannedUntil,
          ban_reason: banned ? (banReason || 'Vi phạm tiêu chuẩn cộng đồng Dorabox.') : null,
        })
        .eq('id', id)
        .select()
        .single();
      if (error) throw error;
      userResult = data;
    }

    // Đồng bộ trạng thái khóa trực tiếp vào Supabase Auth
    try {
      let authDuration = 'none';
      if (banned) {
        authDuration = effectiveBanType === 'temporary' ? `${Number(durationHours) || 24}h` : '876000h';
      }
      await supabaseAdmin.auth.admin.updateUserById(id, {
        ban_duration: authDuration,
      });
    } catch (authBanErr) {
      console.warn('👉 Notice on updateUserById ban_duration:', authBanErr);
    }

    logSecurityEvent(
      banned ? 'user_ban' : 'user_unban',
      `${banned ? (effectiveBanType === 'temporary' ? `TẠM ĐÌNH CHỈ (${durationHours || 24}h)` : 'KHÓA VĨNH VIỄN') : 'Mở khóa hoạt động'} cho tài khoản (UID: ${id.substring(0, 8)}...)`,
      banned ? 'alert' : 'info'
    );

    return res.json({
      success: true,
      user: userResult,
      message: banned
        ? (effectiveBanType === 'temporary' ? `Đã tạm đình chỉ tài khoản ${durationHours || 24} giờ.` : 'Đã khóa tài khoản vĩnh viễn.')
        : 'Đã mở khóa tài khoản thành công.'
    });
  } catch (err: any) {
    console.error('Final error in toggle-ban:', err);
    return res.status(500).json({ error: err.message || 'Đã có lỗi xảy ra khi xử lý đình chỉ tài khoản.' });
  }
});

// Cập nhật Huy hiệu xác minh đa màu sắc (none, blue, gold, orange, green, cyan)
router.post('/users/:id/set-badge', async (req, res) => {
  try {
    const { id } = req.params;
    const { badge } = req.body;

    const badgeStr = String(badge || 'none').toLowerCase().trim();
    const isVerified = badgeStr === 'blue';
    const isOA = badgeStr === 'gold';
    const isDev = badgeStr === 'dev' || badgeStr === 'orange' || badgeStr === 'cyan';

    let userResult: any = null;
    let badgeForDb = badgeStr;
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('admin_set_user_badge', {
      p_user_id: id,
      p_badge: badgeStr,
      p_is_verified: isVerified,
      p_is_oa: isOA,
    });

    if (!rpcErr && rpcData) {
      userResult = rpcData;
    } else {
      if (rpcErr) {
        console.warn('admin_set_user_badge RPC notice:', rpcErr.message || rpcErr);
      }
      // Thử cập nhật trực tiếp bảng profiles
      const profileUpdate: Record<string, any> = {
        verification_badge: badgeForDb,
        is_verified: isVerified,
        is_oa: isOA,
        account_type: isOA ? 'oa' : 'personal',
        updated_at: new Date().toISOString(),
      };
      if (isOA) {
        profileUpdate.is_profile_locked = false;
        profileUpdate.profile_locked_at = null;
      }
      let { data, error } = await supabaseAdmin
        .from('profiles')
        .update(profileUpdate)
        .eq('id', id)
        .select()
        .maybeSingle();

      // Nếu db cũ chưa có 'dev' constraint, tự động map sang 'cyan'
      if (error && badgeForDb === 'dev') {
        badgeForDb = 'cyan';
        const retry = await supabaseAdmin
          .from('profiles')
          .update({
            verification_badge: badgeForDb,
            is_verified: isVerified,
            is_oa: isOA,
            updated_at: new Date().toISOString(),
          })
          .eq('id', id)
          .select()
          .maybeSingle();
        data = retry.data;
        error = retry.error;
      }

      if (error) throw error;
      userResult = data;
    }

    if (isOA) {
      await supabaseAdmin
        .from('profiles')
        .update({ is_profile_locked: false, profile_locked_at: null })
        .eq('id', id);
    }

    logSecurityEvent(
      'verify_toggle',
      `Cập nhật huy hiệu [${badgeStr.toUpperCase()}] cho tài khoản (UID: ${id.substring(0, 8)}...)`,
      'info'
    );

    return res.json({
      success: true,
      user: userResult,
      message: `Đã cập nhật huy hiệu xác minh: ${badgeStr.toUpperCase()}`,
    });
  } catch (err: any) {
    console.error('Final error in set-badge:', err);
    return res.status(500).json({ error: err.message || 'Đã có lỗi xảy ra khi cập nhật huy hiệu.' });
  }
});

// Ẩn / Hiện Toàn Bộ Tài Khoản Khỏi Hệ Thống & Tìm Kiếm
router.post('/users/:id/toggle-hide', async (req, res) => {
  try {
    const { id } = req.params;
    const hidden = Boolean(req.body?.isHidden);

    let userResult: any = null;
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('admin_set_user_hidden', {
      p_user_id: id,
      p_is_hidden: hidden,
    });

    if (!rpcErr && rpcData) {
      userResult = rpcData;
    } else {
      const { data, error } = await supabaseAdmin
        .from('profiles')
        .update({ is_hidden: hidden, updated_at: new Date().toISOString() })
        .eq('id', id)
        .select()
        .maybeSingle();

      if (error) throw error;
      if (!data) {
        const msg = rpcErr
          ? formatSupabaseAdminError(rpcErr, 'Không tìm thấy hoặc không thể cập nhật trạng thái ẩn')
          : 'Không tìm thấy tài khoản người dùng.';
        return res.status(rpcErr ? 500 : 404).json({ error: msg });
      }
      userResult = data;
    }

    logSecurityEvent(
      'role_change',
      `${hidden ? 'ẨN TOÀN BỘ' : 'HIỂN THỊ LẠI'} tài khoản khỏi hệ thống & tìm kiếm (UID: ${id.substring(0, 8)}...)`,
      hidden ? 'warning' : 'info'
    );

    return res.json({
      success: true,
      user: userResult,
      message: hidden ? 'Đã ẩn tài khoản khỏi hệ thống & tìm kiếm.' : 'Đã khôi phục hiển thị tài khoản.',
    });
  } catch (err: any) {
    console.error('Final error in toggle-hide:', err);
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Đã có lỗi xảy ra khi cập nhật trạng thái ẩn tài khoản.') });
  }
});

// Cấp / Thu hồi quyền Chụp & Quay màn hình (allow_screen_capture)
router.post('/users/:id/toggle-screen-capture', async (req, res) => {
  try {
    const { id } = req.params;
    const allowed = Boolean(req.body?.allowScreenCapture);

    let userResult: any = null;
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('admin_set_screen_capture', {
      p_user_id: id,
      p_allowed: allowed,
    });

    if (!rpcErr && rpcData) {
      userResult = rpcData;
    } else {
      const { data, error } = await supabaseAdmin
        .from('profiles')
        .update({
          allow_screen_capture: allowed,
          secure_screen_protection: !allowed,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .select()
        .maybeSingle();

      if (error) throw error;
      if (!data) {
        return res.status(rpcErr ? 500 : 404).json({
          error: rpcErr ? formatSupabaseAdminError(rpcErr, 'Lỗi cập nhật quyền chụp màn hình') : 'Không tìm thấy người dùng.',
        });
      }
      userResult = data;
    }

    logSecurityEvent(
      'screen_capture',
      `${allowed ? 'CẤP PHÉP' : 'THU HỒI'} quyền chụp & quay màn hình (UID: ${id.substring(0, 8)}...)`,
      allowed ? 'warning' : 'info'
    );

    return res.json({
      success: true,
      user: userResult,
      message: allowed
        ? '🔓 Đã cấp phép tài khoản chụp và quay màn hình.'
        : '🔒 Đã thu hồi quyền chụp và quay màn hình (bắt buộc FLAG_SECURE).',
    });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Lỗi cập nhật quyền chụp màn hình.') });
  }
});

// Khóa / Mở khóa trang cá nhân từ Admin
router.post('/users/:id/toggle-profile-lock', async (req, res) => {
  try {
    const { id } = req.params;
    const locked = Boolean(req.body?.isProfileLocked);

    const { data: targetProfile } = await supabaseAdmin
      .from('profiles')
      .select('id, is_oa, account_type, verification_badge')
      .eq('id', id)
      .maybeSingle();

    if (!targetProfile) {
      return res.status(404).json({ error: 'Không tìm thấy người dùng.' });
    }

    const vBadge = String(targetProfile.verification_badge || '').toLowerCase().trim();
    const isDevBadge = vBadge === 'dev' || vBadge === 'cyan' || vBadge === 'developer' || vBadge === 'tech';
    const isOA = !isDevBadge &&
      (targetProfile.is_oa === true || targetProfile.account_type === 'oa' || vBadge === 'gold');

    if (isOA) {
      await supabaseAdmin
        .from('profiles')
        .update({
          is_profile_locked: false,
          profile_locked_at: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id);

      if (locked) {
        return res.status(400).json({
          error: 'Tài khoản Official Account (OA) luôn hoạt động công khai và không sử dụng Khóa trang cá nhân.',
        });
      }
      return res.json({
        success: true,
        user: { ...targetProfile, is_profile_locked: false },
        message: '🔓 Tài khoản OA luôn công khai (không áp dụng khóa trang cá nhân).',
      });
    }

    let userResult: any = null;
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('admin_set_user_profile_locked', {
      p_user_id: id,
      p_is_locked: locked,
    });

    if (!rpcErr && rpcData) {
      userResult = rpcData;
    } else {
      const { data, error } = await supabaseAdmin
        .from('profiles')
        .update({
          is_profile_locked: locked,
          profile_locked_at: locked ? new Date().toISOString() : null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .select()
        .maybeSingle();

      if (error) throw error;
      if (!data) return res.status(404).json({ error: 'Không tìm thấy người dùng.' });
      userResult = data;
    }

    logSecurityEvent(
      'profile_lock',
      `${locked ? 'KHÓA' : 'MỞ KHÓA'} trang cá nhân (UID: ${id.substring(0, 8)}...)`,
      'info'
    );

    return res.json({
      success: true,
      user: userResult,
      message: locked ? '🔒 Đã bật Khóa trang cá nhân.' : '🔓 Đã mở khóa trang cá nhân.',
    });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Lỗi cập nhật khóa trang cá nhân.') });
  }
});

// Cấp / Gỡ Huy hiệu VIP
router.post('/users/:id/toggle-vip', async (req, res) => {
  try {
    const { id } = req.params;
    const { isVip } = req.body;

    const { data, error } = await supabaseAdmin
      .from('profiles')
      .update({ 
        is_vip: Boolean(isVip),
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    logSecurityEvent(
      'verify_toggle',
      `${isVip ? 'Cấp' : 'Gỡ'} Huy hiệu Thành viên VIP ⭐ cho tài khoản (UID: ${id.substring(0, 8)}...)`,
      'info'
    );

    return res.json({ success: true, user: data, message: isVip ? 'Đã kích hoạt Thành viên VIP ⭐' : 'Đã hủy Thành viên VIP' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Cập nhật vai trò (role: 'user' | 'moderator' | 'admin')
router.post('/users/:id/change-role', async (req, res) => {
  try {
    const { id } = req.params;
    const { role } = req.body;

    if (!['user', 'moderator', 'admin'].includes(role)) {
      return res.status(400).json({ error: 'Vai trò không hợp lệ (phải là user, moderator hoặc admin)' });
    }

    let userResult: any = null;
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('admin_set_user_role', {
      p_user_id: id,
      p_role: role,
    });

    if (!rpcErr && rpcData) {
      userResult = rpcData;
    } else {
      const { data, error } = await supabaseAdmin
        .from('profiles')
        .update({ role })
        .eq('id', id)
        .select()
        .single();
      if (error) throw error;
      userResult = data;
    }

    logSecurityEvent(
      'role_change',
      `Phân quyền tài khoản (UID: ${id.substring(0, 8)}...) thành vai trò: [${role.toUpperCase()}]`,
      'alert'
    );

    return res.json({ success: true, user: userResult, message: `Đã phân quyền tài khoản thành: ${role}` });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Hàm dọn dẹp và xóa sạch 100% toàn bộ dữ liệu tài khoản
export async function wipeUserAccountCompletely(userId: string): Promise<{ success: boolean; error?: string }> {
  try {
    console.log(`🧹 [Account Wipe] Bắt đầu xóa sạch toàn bộ dữ liệu người dùng: ${userId}`);

    // 1. Lấy thông tin profile (FCM token, avatar, cover) trước khi xóa
    let prof: any = null;
    try {
      const { data } = await supabaseAdmin.from('profiles').select('fcm_token, avatar_url, cover_url').eq('id', userId).maybeSingle();
      prof = data;
      if (prof?.fcm_token) {
        await sendFcmHttpV1Message({
          token: prof.fcm_token,
          title: 'Tài khoản đã bị xóa',
          body: 'Tài khoản của bạn đã bị xóa khỏi hệ thống.',
          data: {
            type: 'FORCE_LOGOUT',
            reason: 'account_deleted',
          },
        }).catch(() => {});
      }
    } catch (_) {}

    // 2. Thu thập và xóa toàn bộ media của tài khoản trên R2 (avatar, cover, bài viết, nhạc cá nhân)
    try {
      const [postsRes, musicRes] = await Promise.all([
        supabaseAdmin.from('posts').select('media_urls').eq('author_id', userId),
        supabaseAdmin.from('music_tracks').select('audio_url').eq('uploaded_by', userId).eq('is_system', false),
      ]);

      const allMediaToDelete: string[] = [];
      if (prof?.avatar_url) allMediaToDelete.push(prof.avatar_url);
      if (prof?.cover_url) allMediaToDelete.push(prof.cover_url);
      for (const p of (postsRes.data || []) as any[]) {
        if (Array.isArray(p.media_urls)) {
          allMediaToDelete.push(...p.media_urls);
        }
      }
      for (const m of (musicRes.data || []) as any[]) {
        if (m.audio_url) allMediaToDelete.push(m.audio_url);
      }

      if (allMediaToDelete.length > 0) {
        await deleteFilesFromR2(allMediaToDelete).catch((e) =>
          console.error(`Lỗi dọn R2 khi xóa tài khoản ${userId}:`, e)
        );
      }
    } catch (_) {}

    // 3. Xóa sạch toàn bộ dữ liệu bảng phụ thuộc + profiles qua RPC SECURITY DEFINER (tránh lỗi RLS/FK)
    let profileWiped = false;
    const { data: wipeRpcData, error: wipeRpcErr } = await supabaseAdmin.rpc('admin_wipe_user_account', {
      p_user_id: userId,
    });

    if (!wipeRpcErr && wipeRpcData?.success) {
      profileWiped = true;
    } else {
      // Fallback nếu chưa chạy migration 32
      if (wipeRpcErr) {
        console.warn('admin_wipe_user_account RPC fallback notice:', wipeRpcErr.message || wipeRpcErr);
      }
      await Promise.allSettled([
        Promise.resolve(supabaseAdmin.from('post_reactions').delete().eq('user_id', userId)),
        Promise.resolve(supabaseAdmin.from('comment_reactions').delete().eq('user_id', userId)),
        Promise.resolve(supabaseAdmin.from('comments').delete().eq('user_id', userId)),
        Promise.resolve(supabaseAdmin.from('posts').delete().eq('author_id', userId)),
        Promise.resolve(supabaseAdmin.from('messages').delete().eq('sender_id', userId)),
        Promise.resolve(supabaseAdmin.from('conversations').delete().or(`user_a.eq.${userId},user_b.eq.${userId}`)),
        Promise.resolve(supabaseAdmin.from('notifications').delete().or(`recipient_id.eq.${userId},actor_id.eq.${userId}`)),
        Promise.resolve(supabaseAdmin.from('reports').delete().or(`reporter_id.eq.${userId},target_id.eq.${userId}`)),
        Promise.resolve(supabaseAdmin.from('user_blocks').delete().or(`blocker_id.eq.${userId},blocked_id.eq.${userId}`)),
        Promise.resolve(supabaseAdmin.from('friendships').delete().or(`sender_id.eq.${userId},receiver_id.eq.${userId}`)),
        Promise.resolve(supabaseAdmin.from('user_follows').delete().or(`follower_id.eq.${userId},target_id.eq.${userId}`)),
        Promise.resolve(supabaseAdmin.from('follows').delete().or(`follower_id.eq.${userId},following_id.eq.${userId}`)),
        Promise.resolve(supabaseAdmin.from('user_notes').delete().eq('user_id', userId)),
      ]);

      const { error: profDelErr } = await supabaseAdmin.from('profiles').delete().eq('id', userId);
      if (profDelErr) {
        return { success: false, error: formatSupabaseAdminError(profDelErr, 'Không thể xóa hồ sơ người dùng khỏi database') };
      }
      // Kiểm tra lại xem row profiles còn tồn tại do RLS chặn âm thầm hay không
      const { data: stillExists } = await supabaseAdmin.from('profiles').select('id').eq('id', userId).maybeSingle();
      if (stillExists) {
        return {
          success: false,
          error: formatSupabaseAdminError(
            { message: 'Hồ sơ vẫn tồn tại sau khi DELETE (bị RLS từ chối)' },
            'RLS chặn quyền xóa'
          ),
        };
      }
      profileWiped = true;
    }

    // 4. Xóa tài khoản Supabase Auth (auth.users) — KHÔNG nuốt lỗi phân quyền!
    const { error: authErr } = await supabaseAdmin.auth.admin.deleteUser(userId);
    if (authErr && !/user not found/i.test(authErr.message || '')) {
      return {
        success: false,
        error: formatSupabaseAdminError(
          authErr,
          profileWiped
            ? 'Đã dọn bảng dữ liệu nhưng không thể xóa tài khoản đăng nhập Auth'
            : 'Không thể xóa tài khoản Auth'
        ),
      };
    }

    logSecurityEvent(
      'account_wiped',
      `XÓA SẠCH TOÀN BỘ dữ liệu tài khoản (UID: ${userId.substring(0, 8)}...)`,
      'alert'
    );

    console.log(`✅ [Account Wipe Success] Đã xóa sạch toàn bộ dữ liệu tài khoản: ${userId}`);
    return { success: true };
  } catch (err: any) {
    console.error('❌ Error in wipeUserAccountCompletely:', err);
    return { success: false, error: formatSupabaseAdminError(err, 'Lỗi không xác định khi xóa tài khoản') };
  }
}

// Xóa tài khoản thành viên (Admin)
router.delete('/users/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await wipeUserAccountCompletely(id);
    if (!result.success) {
      return res.status(500).json({ error: result.error || 'Lỗi khi xóa tài khoản' });
    }

    return res.json({ success: true, message: 'Đã xóa vĩnh viễn và quét sạch toàn bộ dữ liệu tài khoản người dùng.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 3. POSTS MANAGEMENT (Quản lý Bài viết)
// -------------------------------------------------------------

router.get('/posts', async (req, res) => {
  try {
    const { q } = req.query;
    let query = supabaseAdmin
      .from('posts')
      .select('id, author_id, content, media_urls, link_url, link_title, likes_count, comments_count, is_pinned, created_at, profiles:author_id(id, username, display_name, avatar_url, is_verified)')
      .order('created_at', { ascending: false });

    if (q && typeof q === 'string' && q.trim()) {
      query = query.ilike('content', `%${q.trim()}%`);
    }

    let postsData: any[] = [];
    const resFirst = await query.limit(80);
    if (resFirst.error) {
      // Fallback nếu cột link_title chưa chạy migration
      let fallbackQuery = supabaseAdmin
        .from('posts')
        .select('id, author_id, content, media_urls, link_url, likes_count, comments_count, is_pinned, created_at, profiles:author_id(id, username, display_name, avatar_url, is_verified)')
        .order('created_at', { ascending: false });
      if (q && typeof q === 'string' && q.trim()) {
        fallbackQuery = fallbackQuery.ilike('content', `%${q.trim()}%`);
      }
      const fallbackRes = await fallbackQuery.limit(80);
      if (fallbackRes.error) throw fallbackRes.error;
      postsData = fallbackRes.data || [];
    } else {
      postsData = resFirst.data || [];
    }

    const posts = postsData.map((p: any) => {
      const prof = Array.isArray(p.profiles) ? p.profiles[0] : p.profiles;
      return {
        ...p,
        author: prof || null,
      };
    });

    return res.json({ success: true, posts });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Chỉnh sửa bài viết (Nội dung, Hình ảnh media_urls, Link URL, Link Title)
router.put('/posts/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { content, media_urls, link_url, link_title } = req.body;

    const basePayload: any = {
      content: typeof content === 'string' ? content.trim() : '',
      media_urls: Array.isArray(media_urls) ? media_urls : [],
      link_url: link_url && typeof link_url === 'string' && link_url.trim() ? link_url.trim() : null,
    };

    // Cập nhật kèm link_title
    let updateRes = await supabaseAdmin
      .from('posts')
      .update({
        ...basePayload,
        link_title: link_title && typeof link_title === 'string' && link_title.trim() ? link_title.trim() : null,
      })
      .eq('id', id)
      .select()
      .single();

    if (updateRes.error) {
      // Fallback nếu cột link_title chưa có trong schema Supabase
      updateRes = await supabaseAdmin
        .from('posts')
        .update(basePayload)
        .eq('id', id)
        .select()
        .single();
    }

    if (updateRes.error) throw updateRes.error;

    return res.json({
      success: true,
      post: updateRes.data,
      message: 'Đã cập nhật bài viết thành công!',
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Ghim / Bỏ ghim bài viết
router.post('/posts/:id/toggle-pin', async (req, res) => {
  try {
    const { id } = req.params;
    const { isPinned } = req.body;

    const { data, error } = await supabaseAdmin
      .from('posts')
      .update({ is_pinned: Boolean(isPinned) })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    return res.json({ success: true, post: data, message: isPinned ? 'Đã ghim bài viết lên đầu' : 'Đã bỏ ghim bài viết' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Xóa bài viết vi phạm (kèm dọn sạch R2)
router.delete('/posts/:id', async (req, res) => {
  try {
    const { id } = req.params;
    let mediaUrls: string[] = [];

    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('admin_delete_post', { p_post_id: id });
    if (!rpcErr && rpcData) {
      if (rpcData.not_found) {
        return res.status(404).json({ error: 'Không tìm thấy bài viết.' });
      }
      mediaUrls = Array.isArray(rpcData.media_urls) ? rpcData.media_urls : [];
    } else {
      const { data: postData } = await supabaseAdmin
        .from('posts')
        .select('id, media_urls')
        .eq('id', id)
        .maybeSingle();

      const { error } = await supabaseAdmin.from('posts').delete().eq('id', id);
      if (error) throw error;
      await supabaseAdmin.from('reports').update({ status: 'reviewed' }).eq('target_id', id);
      mediaUrls = Array.isArray(postData?.media_urls) ? postData!.media_urls : [];
    }

    if (mediaUrls.length > 0) {
      await deleteFilesFromR2(mediaUrls).catch((e) =>
        console.error(`[Admin] Lỗi dọn R2 cho bài viết ${id}:`, e)
      );
    }

    return res.json({ success: true, message: 'Đã xóa bài viết vi phạm và dọn sạch dữ liệu R2 thành công.' });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể xóa bài viết') });
  }
});

// Trạng thái cấu hình Bảng tin hệ thống (đồng bộ qua system_config trên Supabase)
export const feedConfigState = {
  shuffle_enabled: true,
  updated_at: new Date().toISOString()
};

export async function getFeedConfigState() {
  const cfg = await getSystemConfig<{ shuffleEnabled?: boolean; shuffle_enabled?: boolean }>('feed_config', {
    shuffleEnabled: feedConfigState.shuffle_enabled,
  });
  const enabled = typeof cfg.shuffle_enabled === 'boolean'
    ? cfg.shuffle_enabled
    : (typeof cfg.shuffleEnabled === 'boolean' ? cfg.shuffleEnabled : feedConfigState.shuffle_enabled);
  feedConfigState.shuffle_enabled = enabled;
  return {
    shuffle_enabled: enabled,
    updated_at: feedConfigState.updated_at,
  };
}

// Lấy cấu hình Bảng tin
router.get('/feed-config', async (req, res) => {
  const state = await getFeedConfigState();
  return res.json({ success: true, ...state });
});

// Cập nhật cấu hình Bảng tin (Bật/Tắt xáo trộn thông minh ngẫu nhiên)
router.post('/feed-config', async (req, res) => {
  try {
    const { shuffle_enabled } = req.body;
    if (typeof shuffle_enabled === 'boolean') {
      feedConfigState.shuffle_enabled = shuffle_enabled;
      feedConfigState.updated_at = new Date().toISOString();
      await setSystemConfig('feed_config', { shuffleEnabled: shuffle_enabled, shuffle_enabled });
      logSecurityEvent(
        'admin_login',
        `Quản trị viên đã ${shuffle_enabled ? 'BẬT' : 'TẮT'} chế độ xáo trộn bài viết bảng tin ngẫu nhiên.`,
        'info',
        'superadmin'
      );
    }
    return res.json({ success: true, ...feedConfigState });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Lỗi cập nhật feed config') });
  }
});

// -------------------------------------------------------------
// 4. COMMENTS MANAGEMENT (Quản lý Bình luận)
// -------------------------------------------------------------

router.get('/comments', async (req, res) => {
  try {
    const { q } = req.query;
    let query = supabaseAdmin
      .from('comments')
      .select('id, post_id, user_id, content, created_at, profiles:user_id(id, username, display_name, avatar_url), posts:post_id(content)')
      .order('created_at', { ascending: false });

    if (q && typeof q === 'string' && q.trim()) {
      query = query.ilike('content', `%${q.trim()}%`);
    }

    const { data, error } = await query.limit(100);
    if (error) throw error;

    const comments = (data || []).map((c: any) => {
      const prof = Array.isArray(c.profiles) ? c.profiles[0] : c.profiles;
      return {
        ...c,
        user: prof || null,
        post: c.posts || null,
      };
    });

    return res.json({ success: true, comments });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Xóa bình luận vi phạm
router.delete('/comments/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { error: rpcErr } = await supabaseAdmin.rpc('admin_delete_comment', { p_comment_id: id });
    if (rpcErr) {
      const { error } = await supabaseAdmin.from('comments').delete().eq('id', id);
      if (error) throw error;
      await supabaseAdmin.from('reports').update({ status: 'reviewed' }).eq('target_id', id);
    }
    return res.json({ success: true, message: 'Đã xóa bình luận thành công.' });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể xóa bình luận') });
  }
});

// -------------------------------------------------------------
// 5. REPORTS MODERATION (Kiểm duyệt Báo cáo Vi phạm Tiêu chuẩn Cộng đồng)
// -------------------------------------------------------------

router.get('/reports', async (req, res) => {
  try {
    const { data: rawReports, error } = await supabaseAdmin
      .from('reports')
      .select('id, reporter_id, target_type, target_id, reason, status, created_at, profiles:reporter_id(id, display_name, username, avatar_url)')
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) throw error;

    // LỌC BỎ các yêu cầu cấp tích hoặc yêu cầu người dùng (không phải vi phạm)
    const violationReports = (rawReports || []).filter(r => {
      const isReq = r.target_type === 'user' && (
        r.reporter_id === r.target_id ||
        (r.reason && (r.reason.includes('yêu cầu') || r.reason.includes('xét duyệt') || r.reason.includes('Tích') || r.reason.includes('tích')))
      );
      return !isReq;
    });

    // Gom target_id theo loại để truy vấn chi tiết nội dung bị tố cáo
    const postIds = violationReports.filter(r => r.target_type === 'post').map(r => r.target_id);
    const commentIds = violationReports.filter(r => r.target_type === 'comment').map(r => r.target_id);
    const userIds = violationReports.filter(r => r.target_type === 'user').map(r => r.target_id);

    const [postsMap, commentsMap, usersMap] = await Promise.all([
      postIds.length ? supabaseAdmin.from('posts').select('id, content, media_urls, author_id, profiles:author_id(display_name, username, avatar_url)').in('id', postIds) : { data: [] },
      commentIds.length ? supabaseAdmin.from('comments').select('id, content, user_id, post_id, profiles:user_id(display_name, username, avatar_url)').in('id', commentIds) : { data: [] },
      userIds.length ? supabaseAdmin.from('profiles').select('id, display_name, username, avatar_url, bio, is_banned').in('id', userIds) : { data: [] },
    ]);

    const postDict = new Map((postsMap.data || []).map((p: any) => [p.id, p]));
    const commentDict = new Map((commentsMap.data || []).map((c: any) => [c.id, c]));
    const userDict = new Map((usersMap.data || []).map((u: any) => [u.id, u]));

    const reports = violationReports.map((r: any) => {
      let target_data: any = null;
      let is_deleted = false;

      if (r.target_type === 'post') {
        const post: any = postDict.get(r.target_id);
        if (post) {
          const prof = Array.isArray(post.profiles) ? post.profiles[0] : post.profiles;
          target_data = {
            id: post.id,
            author_id: post.author_id,
            content: post.content || '',
            media_urls: post.media_urls || [],
            author: prof || null,
          };
        } else {
          is_deleted = true;
        }
      } else if (r.target_type === 'comment') {
        const comment: any = commentDict.get(r.target_id);
        if (comment) {
          const prof = Array.isArray(comment.profiles) ? comment.profiles[0] : comment.profiles;
          target_data = {
            id: comment.id,
            user_id: comment.user_id,
            post_id: comment.post_id,
            content: comment.content || '',
            author: prof || null,
          };
        } else {
          is_deleted = true;
        }
      } else if (r.target_type === 'user') {
        const usr: any = userDict.get(r.target_id);
        if (usr) {
          target_data = {
            id: usr.id,
            display_name: usr.display_name,
            username: usr.username,
            avatar_url: usr.avatar_url,
            bio: usr.bio,
            is_banned: usr.is_banned,
          };
        } else {
          is_deleted = true;
        }
      }

      const repProf = Array.isArray(r.profiles) ? r.profiles[0] : r.profiles;

      return {
        id: r.id,
        reporter_id: r.reporter_id,
        reporter: repProf || null,
        target_type: r.target_type,
        target_id: r.target_id,
        target_data,
        is_deleted,
        reason: r.reason,
        status: r.status,
        created_at: r.created_at,
      };
    });

    return res.json({ success: true, reports });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Xử lý báo cáo vi phạm
router.post(['/reports/:id/action', '/reports/:id/resolve'], async (req, res) => {
  try {
    const { id } = req.params;
    const { action } = req.body; // 'dismiss', 'delete_target', 'delete_content', 'ban_user'

    const { data: report, error: repErr } = await supabaseAdmin
      .from('reports')
      .select('*')
      .eq('id', id)
      .single();

    if (repErr || !report) {
      return res.status(404).json({ error: 'Không tìm thấy báo cáo vi phạm.' });
    }

    if (action === 'dismiss') {
      await supabaseAdmin
        .from('reports')
        .update({ status: 'dismissed' })
        .eq('id', id);

      return res.json({ success: true, message: 'Đã bác bỏ báo cáo vi phạm.' });
    }

    if (action === 'delete_target' || action === 'delete_content') {
      if (report.target_type === 'post') {
        await supabaseAdmin.from('posts').delete().eq('id', report.target_id);
      } else if (report.target_type === 'comment') {
        await supabaseAdmin.from('comments').delete().eq('id', report.target_id);
      } else if (report.target_type === 'user') {
        await supabaseAdmin.from('profiles').update({ is_banned: true }).eq('id', report.target_id);
        try {
          await supabaseAdmin.auth.admin.updateUserById(report.target_id, { ban_duration: '876000h' });
        } catch (_) {}
      }

      await supabaseAdmin
        .from('reports')
        .update({ status: 'reviewed' })
        .eq('id', id);

      return res.json({ success: true, message: 'Đã xóa nội dung vi phạm thành công.' });
    }

    if (action === 'ban_user') {
      const targetUserId = report.target_type === 'user' ? report.target_id : null;
      if (targetUserId) {
        await supabaseAdmin.from('profiles').update({ is_banned: true }).eq('id', targetUserId);
        try {
          await supabaseAdmin.auth.admin.updateUserById(targetUserId, { ban_duration: '876000h' });
        } catch (_) {}
      }

      await supabaseAdmin
        .from('reports')
        .update({ status: 'reviewed' })
        .eq('id', id);

      return res.json({ success: true, message: 'Đã khóa tài khoản người dùng vi phạm!' });
    }

    return res.status(400).json({ error: 'Hành động không hợp lệ.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 5.1. USER REQUESTS & VERIFICATIONS (Hàng đợi Xét duyệt Hồ sơ & Đề xuất OA)
// -------------------------------------------------------------

router.get('/requests', async (req, res) => {
  try {
    // 1. Chỉ lấy các yêu cầu CHỜ DUYỆT (status = 'pending') từ bảng reports
    const { data: badgeReports, error: repErr } = await supabaseAdmin
      .from('reports')
      .select('id, reporter_id, target_type, target_id, reason, status, created_at, profiles:reporter_id(id, display_name, username, avatar_url, bio, is_verified, is_oa, verification_badge, account_type, created_at)')
      .eq('status', 'pending')
      .order('created_at', { ascending: false });

    if (repErr) throw repErr;

    const badgeRequests = (badgeReports || []).filter(r => {
      const reasonStr = String(r.reason || '');
      if (/(chụp|quay màn hình|screen.?capture)/i.test(reasonStr)) {
        return false;
      }
      return r.target_type === 'user' && (
        r.reporter_id === r.target_id ||
        /(yêu cầu|xét duyệt|tích)/i.test(reasonStr)
      );
    }).map((r: any) => {
      const reasonStr = String(r.reason || '');
      let request_type = 'verified_badge';
      let title = 'Hồ sơ xin cấp Tích Xanh ✓';
      let badge_type = 'verified';

      if (/(tích vàng|official|\boa\b)/i.test(reasonStr)) {
        request_type = 'oa_badge';
        title = 'Hồ sơ xin cấp Tích Vàng OA ⭐';
        badge_type = 'oa';
      } else if (/đổi tên/i.test(reasonStr)) {
        request_type = 'reverify_badge';
        title = 'Xét duyệt lại huy hiệu sau khi đổi tên';
        badge_type = 'reverify';
      }

      const applicantProfile = Array.isArray(r.profiles) ? r.profiles[0] : r.profiles;

      return {
        id: r.id,
        source: 'report',
        request_type,
        badge_type,
        title,
        applicant: applicantProfile || { id: r.reporter_id, display_name: 'Người dùng', username: '' },
        reason: r.reason,
        status: r.status,
        created_at: r.created_at,
        current_info: applicantProfile || {},
        proposed_changes: null,
      };
    });

    // 2. Lấy các đề xuất thay đổi thông tin OA từ bảng profiles
    const { data: oaProfiles, error: oaErr } = await supabaseAdmin
      .from('profiles')
      .select('id, username, display_name, avatar_url, bio, oa_category, oa_status, oa_info_edited_count, oa_pending_update, oa_pending_status, updated_at')
      .eq('oa_pending_status', 'pending_approval')
      .order('updated_at', { ascending: false });

    if (oaErr) throw oaErr;

    const oaUpdateRequests = (oaProfiles || []).map((p: any) => {
      return {
        id: p.id,
        source: 'profile_oa',
        request_type: 'oa_info_update',
        badge_type: 'oa_update',
        title: 'Đề xuất cập nhật thông tin Official Account',
        applicant: {
          id: p.id,
          display_name: p.display_name,
          username: p.username,
          avatar_url: p.avatar_url,
          bio: p.bio,
          oa_category: p.oa_category,
        },
        reason: 'Chủ sở hữu Official Account đề xuất thay đổi thông tin nhận diện thương hiệu.',
        status: 'pending',
        created_at: p.updated_at,
        current_info: {
          display_name: p.display_name,
          username: p.username,
          bio: p.bio,
          oa_category: p.oa_category,
        },
        proposed_changes: p.oa_pending_update || {},
      };
    });

    const allRequests = [...badgeRequests, ...oaUpdateRequests].sort((a, b) => {
      return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
    });

    return res.json({ success: true, requests: allRequests });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể tải hàng đợi xét duyệt') });
  }
});

// Phê duyệt yêu cầu (Tích xanh / Tích vàng OA / Cập nhật OA / Quyền chụp màn hình)
router.post(['/requests/:id/approve', '/oa-requests/:id/approve'], async (req, res) => {
  try {
    const id = String(req.params.id);

    // 1. Ưu tiên RPC tập trung
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('admin_review_badge_request', {
      p_request_id: id,
      p_action: 'approve',
      p_reason: null,
    });

    if (!rpcErr && rpcData) {
      if (rpcData.not_found) {
        return res.status(404).json({ error: rpcData.error || 'Không tìm thấy yêu cầu xét duyệt tương ứng.' });
      }
      if (rpcData.kind === 'oa_info_update' && rpcData.target_user_id) {
        await supabaseAdmin.auth.admin.updateUserById(rpcData.target_user_id, {
          user_metadata: {
            display_name: rpcData.display_name,
            username: rpcData.username,
          }
        }).catch(() => {});
      }
      logSecurityEvent('verify_toggle', rpcData.message || `Phê duyệt yêu cầu ${id}`, 'info');
      return res.json({ success: true, message: rpcData.message });
    }

    // 2. Fallback an toàn (kiểm tra lỗi rõ ràng thay vì bỏ qua RLS)
    const { data: profile } = await supabaseAdmin
      .from('profiles')
      .select('id, display_name, username, bio, oa_category, oa_status, oa_pending_update, oa_pending_status')
      .eq('id', id)
      .maybeSingle();

    if (profile && profile.oa_pending_status === 'pending_approval') {
      const pending = profile.oa_pending_update as any;
      const newDisplayName = pending?.display_name?.trim() || profile.display_name;
      const newUsername = pending?.username?.trim() || profile.username;
      const newBio = pending?.bio !== undefined ? pending.bio : profile.bio;
      const newCategory = pending?.oa_category?.trim() || profile.oa_category;
      const newStatus = pending?.oa_status?.trim() || profile.oa_status;

      const { error: oaUpdErr } = await supabaseAdmin
        .from('profiles')
        .update({
          display_name: newDisplayName,
          username: newUsername,
          bio: newBio,
          oa_category: newCategory,
          oa_status: newStatus,
          oa_pending_status: 'approved',
          oa_pending_update: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id);

      if (oaUpdErr) throw oaUpdErr;

      await supabaseAdmin.auth.admin.updateUserById(id, {
        user_metadata: { display_name: newDisplayName, username: newUsername }
      }).catch(() => {});

      await supabaseAdmin.from('notifications').insert({
        recipient_id: id,
        actor_id: id,
        action_type: 'system',
        content: `🎉 Chúc mừng! Đề xuất thay đổi thông tin Official Account "${newDisplayName}" đã được phê duyệt!`,
      }).then(() => {}, () => {});

      logSecurityEvent('verify_toggle', `Phê duyệt thay đổi thông tin OA: "${newDisplayName}" (@${newUsername})`, 'info');
      return res.json({ success: true, message: `Đã phê duyệt cập nhật thông tin Official Account "${newDisplayName}"!` });
    }

    const { data: report } = await supabaseAdmin.from('reports').select('*').eq('id', id).maybeSingle();
    if (!report) {
      return res.status(rpcErr ? 500 : 404).json({
        error: rpcErr ? formatSupabaseAdminError(rpcErr, 'Lỗi xét duyệt') : 'Không tìm thấy yêu cầu xét duyệt tương ứng.'
      });
    }

    const targetUserId = report.target_id || report.reporter_id;
    const reasonStr = String(report.reason || '');
    const isOA = /(tích vàng|official|\boa\b)/i.test(reasonStr);

    const profilePatch = isOA
      ? {
          is_oa: true,
          is_vip: true,
          is_verified: true,
          verification_badge: 'gold',
          account_type: 'oa',
          is_profile_locked: false,
          profile_locked_at: null,
          updated_at: new Date().toISOString(),
        }
      : { is_verified: true, verification_badge: 'blue', updated_at: new Date().toISOString() };

    const { error: profErr } = await supabaseAdmin.from('profiles').update(profilePatch).eq('id', targetUserId);
    if (profErr) throw profErr;

    const { error: repUpdErr } = await supabaseAdmin.from('reports').update({ status: 'reviewed' }).eq('id', id);
    if (repUpdErr) throw repUpdErr;

    const notifText = isOA
      ? '⭐ Chúc mừng! Tài khoản của bạn đã được phê duyệt Tích Vàng Official Account!'
      : '✓ Chúc mừng! Tài khoản của bạn đã được phê duyệt huy hiệu Tích Xanh chính thức!';

    await supabaseAdmin.from('notifications').insert({
      recipient_id: targetUserId,
      actor_id: targetUserId,
      action_type: 'system',
      content: notifText,
    }).then(() => {}, () => {});

    const okMsg = isOA
      ? 'Đã phê duyệt và cấp Tích Vàng OA ⭐ cho người dùng thành công!'
      : 'Đã phê duyệt và cấp Tích Xanh ✓ cho người dùng thành công!';

    logSecurityEvent('verify_toggle', `${okMsg} (UID: ${targetUserId})`, 'info');
    return res.json({ success: true, message: okMsg });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể phê duyệt yêu cầu') });
  }
});

// Từ chối yêu cầu (Tích xanh / Tích vàng OA / Cập nhật OA / Quyền chụp màn hình)
router.post(['/requests/:id/reject', '/oa-requests/:id/reject'], async (req, res) => {
  try {
    const id = String(req.params.id);
    const { reason } = req.body;

    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('admin_review_badge_request', {
      p_request_id: id,
      p_action: 'reject',
      p_reason: reason || null,
    });

    if (!rpcErr && rpcData) {
      if (rpcData.not_found) {
        return res.status(404).json({ error: rpcData.error || 'Không tìm thấy yêu cầu xét duyệt.' });
      }
      return res.json({ success: true, message: rpcData.message });
    }

    const { data: profile } = await supabaseAdmin
      .from('profiles')
      .select('id, oa_pending_status')
      .eq('id', id)
      .maybeSingle();

    if (profile && profile.oa_pending_status === 'pending_approval') {
      const { error: oaRejErr } = await supabaseAdmin
        .from('profiles')
        .update({
          oa_pending_status: 'rejected',
          oa_pending_update: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id);
      if (oaRejErr) throw oaRejErr;

      await supabaseAdmin.from('notifications').insert({
        recipient_id: id,
        actor_id: id,
        action_type: 'system',
        content: `⚠️ Đề xuất thay đổi thông tin OA của bạn chưa được phê duyệt. Lý do: ${reason || 'Thông tin không đạt tiêu chuẩn xét duyệt.'}`,
      }).then(() => {}, () => {});

      return res.json({ success: true, message: 'Đã từ chối đề xuất cập nhật thông tin OA.' });
    }

    const { data: report } = await supabaseAdmin.from('reports').select('*').eq('id', id).maybeSingle();
    if (!report) {
      return res.status(rpcErr ? 500 : 404).json({
        error: rpcErr ? formatSupabaseAdminError(rpcErr, 'Lỗi từ chối yêu cầu') : 'Không tìm thấy yêu cầu xét duyệt.'
      });
    }

    const { error: repRejErr } = await supabaseAdmin.from('reports').update({ status: 'dismissed' }).eq('id', id);
    if (repRejErr) throw repRejErr;

    const targetUserId = report.target_id || report.reporter_id;
    await supabaseAdmin.from('notifications').insert({
      recipient_id: targetUserId,
      actor_id: targetUserId,
      action_type: 'system',
      content: `⚠️ Yêu cầu xét duyệt của bạn chưa được phê duyệt. Lý do: ${reason || 'Chưa đáp ứng đủ tiêu chuẩn cộng đồng.'}`,
    }).then(() => {}, () => {});

    return res.json({ success: true, message: 'Đã từ chối yêu cầu xét duyệt.' });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể từ chối yêu cầu') });
  }
});

// Backward compatibility cho các route oa-requests cũ
router.get('/oa-requests', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('profiles')
      .select('id, username, display_name, avatar_url, bio, oa_category, oa_status, oa_info_edited_count, oa_pending_update, oa_pending_status, updated_at')
      .eq('oa_pending_status', 'pending_approval')
      .order('updated_at', { ascending: false });

    if (error) throw error;
    return res.json({ success: true, requests: data || [] });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});



// Cấp lại lượt chỉnh sửa trực tiếp (1 lần) cho tài khoản OA
router.post('/users/:id/reset-oa-edit', async (req, res) => {
  try {
    const { id } = req.params;

    const { data: updated, error } = await supabaseAdmin
      .from('profiles')
      .update({
        oa_info_edited_count: 0,
        oa_pending_status: null,
        oa_pending_update: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    logSecurityEvent(
      'verify_toggle',
      `Cấp lại lượt chỉnh sửa thông tin trực tiếp (1/1) cho tài khoản OA (UID: ${id.substring(0, 8)}...)`,
      'info'
    );

    return res.json({
      success: true,
      user: updated,
      message: 'Đã cấp lại lượt chỉnh sửa trực tiếp cho tài khoản OA thành công!'
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// 6. GROUP CHATS MANAGEMENT (Quản lý Nhóm trò chuyện)
// -------------------------------------------------------------

router.get('/groups', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const search = (req.query.search as string || '').trim();

    let query = supabaseAdmin
      .from('conversations')
      .select('*', { count: 'exact' })
      .eq('is_group', true)
      .order('created_at', { ascending: false });

    if (search) {
      query = query.ilike('name', `%${search}%`);
    }

    const from = (page - 1) * limit;
    const to = from + limit - 1;
    const { data, count, error } = await query.range(from, to);
    if (error) throw error;

    const groups = data || [];

    // Lấy thông tin người tạo nhóm
    const creatorIds = Array.from(new Set(groups.map((g: any) => g.created_by).filter(Boolean)));
    const creatorsMap: Record<string, any> = {};
    if (creatorIds.length > 0) {
      const { data: creators } = await supabaseAdmin
        .from('profiles')
        .select('id, username, display_name, avatar_url, is_verified, is_oa')
        .in('id', creatorIds);
      (creators || []).forEach((cr: any) => {
        creatorsMap[cr.id] = cr;
      });
    }

    const enrichedGroups = groups.map((g: any) => ({
      id: g.id,
      name: g.name || 'Nhóm chưa đặt tên',
      avatar_url: g.avatar_url,
      created_by: g.created_by,
      creator: creatorsMap[g.created_by] || null,
      member_count: Array.isArray(g.member_ids) ? g.member_ids.length : 0,
      member_ids: g.member_ids || [],
      nicknames: g.nicknames || {},
      last_message: g.last_message || 'Chưa có tin nhắn',
      last_message_at: g.last_message_at || g.created_at,
      created_at: g.created_at
    }));

    return res.json({
      success: true,
      groups: enrichedGroups,
      pagination: {
        page,
        limit,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / limit)
      }
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

router.get('/groups/:id/members', async (req, res) => {
  try {
    const groupId = req.params.id;
    const { data: conv, error: convErr } = await supabaseAdmin
      .from('conversations')
      .select('*')
      .eq('id', groupId)
      .single();

    if (convErr || !conv || !conv.is_group) {
      return res.status(404).json({ error: 'Không tìm thấy nhóm trò chuyện' });
    }

    const memberIds: string[] = Array.isArray(conv.member_ids) ? conv.member_ids : [];
    let memberProfiles: any[] = [];
    if (memberIds.length > 0) {
      const { data: profiles } = await supabaseAdmin
        .from('profiles')
        .select('id, username, display_name, avatar_url, is_verified, is_oa')
        .in('id', memberIds);
      memberProfiles = profiles || [];
    }

    const nicknames = conv.nicknames || {};
    const members = memberProfiles.map((p: any) => ({
      ...p,
      nickname: nicknames[p.id] || null,
      is_creator: p.id === conv.created_by
    }));

    return res.json({
      success: true,
      group: {
        id: conv.id,
        name: conv.name,
        avatar_url: conv.avatar_url,
        created_by: conv.created_by,
        created_at: conv.created_at
      },
      members
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

router.delete('/groups/:id', async (req, res) => {
  try {
    const groupId = req.params.id;
    const { data: conv } = await supabaseAdmin
      .from('conversations')
      .select('name')
      .eq('id', groupId)
      .maybeSingle();

    const { error: rpcErr } = await supabaseAdmin.rpc('admin_delete_group', { p_group_id: groupId });
    if (rpcErr) {
      const { error: msgErr } = await supabaseAdmin.from('messages').delete().eq('conversation_id', groupId);
      if (msgErr) throw msgErr;
      const { error: convErr } = await supabaseAdmin.from('conversations').delete().eq('id', groupId);
      if (convErr) throw convErr;
    }

    const groupName = conv?.name || groupId;
    logSecurityEvent('group_deleted', `Admin giải tán và xóa vĩnh viễn nhóm "${groupName}" (ID: ${groupId})`, 'alert', 'superadmin');

    return res.json({
      success: true,
      message: `Đã giải tán và xóa sạch toàn bộ dữ liệu nhóm "${groupName}" thành công.`
    });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể xóa nhóm trò chuyện') });
  }
});

// -------------------------------------------------------------
// 7. SYSTEM BROADCAST (Phát thông báo toàn hệ thống)
// -------------------------------------------------------------

router.post('/broadcast', async (req, res) => {
  try {
    const { title, body } = req.body;
    if (!title || !body) {
      return res.status(400).json({ error: 'Vui lòng cung cấp đầy đủ Tiêu đề và Nội dung thông báo.' });
    }

    const { data: users, error: userErr } = await supabaseAdmin
      .from('profiles')
      .select('id, fcm_token')
      .limit(500);

    if (userErr) throw userErr;

    if (!users || users.length === 0) {
      return res.json({ success: true, count: 0, message: 'Chưa có thành viên nào trong hệ thống.' });
    }

    const { data: adminProfile } = await supabaseAdmin
      .from('profiles')
      .select('id')
      .or('role.eq.admin,username.ilike.%dorabox%')
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();

    const systemActorId = adminProfile?.id || users[0]?.id;
    const notifs = users.map(u => ({
      recipient_id: u.id,
      actor_id: systemActorId,
      action_type: 'admin_broadcast',
      target_id: null,
      content: `${title}: ${body}`,
      is_read: false,
    }));

    const { error: notifErr } = await supabaseAdmin.from('notifications').insert(notifs);
    if (notifErr) {
      console.warn('[Admin Broadcast] Lỗi chèn notifications:', notifErr.message);
    }

    // Gửi FCM theo lô song song 25 token mỗi batch để giảm độ trễ tối đa
    const tokens = Array.from(
      new Set(users.map(u => u.fcm_token).filter((t): t is string => typeof t === 'string' && t.trim().length > 10))
    );
    let fcmSentCount = 0;
    const BATCH_SIZE = 25;

    for (let i = 0; i < tokens.length; i += BATCH_SIZE) {
      const chunk = tokens.slice(i, i + BATCH_SIZE);
      const settled = await Promise.allSettled(
        chunk.map((token) =>
          sendFcmHttpV1Message({
            token,
            title,
            body,
            data: {
              type: 'admin_broadcast',
              click_action: 'FLUTTER_NOTIFICATION_CLICK',
              sender: 'Dorabox',
              avatar: 'icon/ic.png'
            }
          })
        )
      );
      for (const item of settled) {
        if (item.status === 'fulfilled' && item.value?.success) {
          fcmSentCount++;
        }
      }
    }

    logSecurityEvent(
      'broadcast',
      `Phát thông báo toàn hệ thống: "${title}" tới ${users.length} tài khoản (${fcmSentCount} thiết bị nhận Push FCM)`,
      'info'
    );

    return res.json({
      success: true,
      count: users.length,
      fcmSent: fcmSentCount,
      message: `Đã phát thông báo thành công tới ${users.length} tài khoản (${fcmSentCount} thiết bị nhận Push FCM tức thì)!`
    });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Lỗi phát thông báo toàn hệ thống') });
  }
});

// -------------------------------------------------------------
// 7. SECURITY AUDIT LOGS & ANTI-SPAM CLEANUP
// -------------------------------------------------------------

router.get(['/security-logs', '/system/audit-logs'], async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('admin_audit_logs')
      .select('id, type, detail, severity, actor, created_at')
      .order('created_at', { ascending: false })
      .limit(150);

    const logs: SecurityAuditLog[] = (!error && Array.isArray(data) && data.length > 0)
      ? data.map((row: any) => ({
          id: String(row.id),
          timestamp: row.created_at,
          eventType: row.type,
          severity: row.severity || 'info',
          actor: row.actor || 'admin',
          details: row.detail || '',
        }))
      : auditLogsBuffer;

    return res.json({
      success: true,
      logs,
      stats: {
        totalLogs: logs.length,
        alerts: logs.filter(l => l.severity === 'alert').length,
        warnings: logs.filter(l => l.severity === 'warning').length,
        info: logs.filter(l => l.severity === 'info').length,
      }
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Quét & dọn sạch phản ứng spam trùng lặp, đồng bộ lượt thích chuẩn xác (1 câu SQL RPC)
router.post(['/clean-spam-reactions', '/system/clean-spam'], async (req, res) => {
  try {
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('admin_clean_spam_reactions');
    if (!rpcErr && rpcData) {
      const summary = `Bảo trì hoàn tất: Quét ${rpcData.scannedReactions || 0} phản ứng, dọn ${rpcData.duplicatesCleaned || 0} rác, đồng bộ ${rpcData.postsSynchronized || 0} bài viết.`;
      logSecurityEvent('spam_clean', summary, (rpcData.duplicatesCleaned || 0) > 0 ? 'warning' : 'info');
      return res.json({
        success: true,
        ...rpcData,
        message: summary,
      });
    }

    // Fallback nếu chưa chạy migration 32
    const { data: reactions, error: rErr } = await supabaseAdmin
      .from('post_reactions')
      .select('post_id, user_id')
      .order('created_at', { ascending: false });
    if (rErr) throw rErr;

    const [postsRes, bannedRes] = await Promise.all([
      supabaseAdmin.from('posts').select('id'),
      supabaseAdmin.from('profiles').select('id').eq('is_banned', true),
    ]);

    const validPostIds = new Set<string>((postsRes.data || []).map(p => p.id));
    const bannedUserIds = new Set<string>((bannedRes.data || []).map(u => u.id));
    let cleanedSpamCount = 0;
    const postReactionCounts = new Map<string, number>();

    for (const r of (reactions || [])) {
      if (!validPostIds.has(r.post_id) || bannedUserIds.has(r.user_id)) {
        await supabaseAdmin.from('post_reactions').delete().match({ post_id: r.post_id, user_id: r.user_id });
        cleanedSpamCount++;
      } else {
        postReactionCounts.set(r.post_id, (postReactionCounts.get(r.post_id) || 0) + 1);
      }
    }

    let updatedPostsCount = 0;
    const allPosts = postsRes.data || [];
    for (let i = 0; i < allPosts.length; i += 20) {
      const chunk = allPosts.slice(i, i + 20);
      await Promise.allSettled(
        chunk.map((p) =>
          supabaseAdmin.from('posts').update({ likes_count: postReactionCounts.get(p.id) || 0 }).eq('id', p.id)
        )
      );
      updatedPostsCount += chunk.length;
    }

    const msg = `Đã hoàn tất bảo trì: Quét ${reactions?.length || 0} phản ứng, dọn sạch ${cleanedSpamCount} phản ứng spam/rác và đồng bộ chính xác ${updatedPostsCount} bài viết.`;
    logSecurityEvent('spam_clean', msg, cleanedSpamCount > 0 ? 'warning' : 'info');

    return res.json({
      success: true,
      scannedReactions: reactions?.length || 0,
      duplicatesCleaned: cleanedSpamCount,
      postsSynchronized: updatedPostsCount,
      message: msg,
    });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể chạy dọn spam') });
  }
});

// -------------------------------------------------------------
// 6a. KHO ÂM NHẠC HỆ THỐNG (Admin Music Library)
// -------------------------------------------------------------
router.get('/music', async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    let query = supabaseAdmin
      .from('music_tracks')
      .select('id, title, artist, audio_url, duration_seconds, file_size, uploaded_by, is_system, play_count, created_at')
      .order('is_system', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(150);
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
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể tải kho âm nhạc') });
  }
});

router.post(
  '/music/upload',
  express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '4400kb' }),
  async (req: Request, res: Response) => {
    try {
      const bodyBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (bodyBuf.length === 0) {
        return res.status(400).json({ error: 'Không nhận được dữ liệu tệp âm thanh.' });
      }
      const rawExt = String(req.headers['x-file-ext'] || 'mp3')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '') || 'mp3';
      const mimeType = String(req.headers['x-mime-type'] || 'audio/mpeg').trim() || 'audio/mpeg';

      const uploaded = await uploadBufferToR2({
        buffer: bodyBuf,
        folder: 'music',
        userId: 'system',
        contentType: mimeType,
        fileExt: rawExt,
      });

      return res.json({
        success: true,
        publicUrl: uploaded.publicUrl,
        key: uploaded.key,
        fileSize: bodyBuf.length,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Lỗi tải tệp âm thanh lên R2 CDN' });
    }
  }
);

router.post('/upload/presigned-url', async (req: Request, res: Response) => {
  try {
    const userId = String(req.body?.userId || 'system').trim() || 'system';
    const folderRaw = String(req.body?.folder || 'music').trim();
    const contentType = String(req.body?.contentType || 'audio/mpeg').trim() || 'audio/mpeg';
    const fileExt = req.body?.fileExt ? String(req.body.fileExt).trim() : undefined;

    const allowedFolders = ['avatars', 'chat', 'covers', 'audio', 'music'] as const;
    const safeFolder = allowedFolders.includes(folderRaw as any)
      ? (folderRaw as typeof allowedFolders[number])
      : 'posts';

    const result = await generateUploadUrl(userId, safeFolder, contentType, fileExt);
    return res.json({
      success: true,
      data: result,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Không tạo được Presigned URL' });
  }
});

router.post('/music/signed-upload', async (req: Request, res: Response) => {
  try {
    if (!isServiceRoleConfigured) {
      return res.status(500).json({ error: 'Chưa cấu hình SUPABASE_SERVICE_ROLE_KEY.' });
    }

    const rawExt = String(req.body?.fileExt || 'mp3')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '') || 'mp3';
    const objectPath = `tracks/admin_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${rawExt}`;

    const { data, error } = await supabaseAdmin.storage
      .from('music')
      .createSignedUploadUrl(objectPath);

    if (error || !data?.signedUrl) {
      return res.status(500).json({
        error: formatSupabaseAdminError(error || new Error('Signed URL rỗng'), 'Không tạo được liên kết tải nhạc'),
      });
    }

    const { data: pubData } = supabaseAdmin.storage.from('music').getPublicUrl(objectPath);
    return res.json({
      success: true,
      signedUrl: data.signedUrl,
      token: data.token,
      path: objectPath,
      publicUrl: pubData.publicUrl,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Lỗi tạo liên kết tải nhạc dự phòng' });
  }
});

router.post('/music', async (req, res) => {
  try {
    const title = String(req.body?.title || '').trim();
    const artist = String(req.body?.artist || '').trim();
    const audioUrl = String(req.body?.audioUrl || req.body?.audio_url || '').trim();
    const durationSeconds = Number(req.body?.durationSeconds || req.body?.duration_seconds || 0) || 0;
    const isSystem = req.body?.isSystem !== false;

    if (!title || !audioUrl) {
      return res.status(400).json({ error: 'Vui lòng nhập tên bài hát và URL âm thanh.' });
    }

    const { data, error } = await supabaseAdmin
      .from('music_tracks')
      .insert({
        title,
        artist,
        audio_url: audioUrl,
        duration_seconds: durationSeconds,
        is_system: isSystem,
      })
      .select()
      .single();

    if (error) throw error;

    logSecurityEvent('music_admin', `Đã thêm bài hát "${title}" vào Kho nhạc hệ thống`, 'info');
    return res.json({ success: true, track: data, message: `Đã thêm bài hát "${title}" vào kho nhạc!` });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể thêm bài hát') });
  }
});

router.delete('/music/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { data: track } = await supabaseAdmin
      .from('music_tracks')
      .select('id, title, audio_url')
      .eq('id', id)
      .maybeSingle();

    const { error } = await supabaseAdmin.from('music_tracks').delete().eq('id', id);
    if (error) throw error;

    if (track?.audio_url) {
      const sbMatch = String(track.audio_url).match(/\/storage\/v1\/object\/public\/music\/([^?#]+)/i);
      if (sbMatch && sbMatch[1]) {
        const storagePath = decodeURIComponent(sbMatch[1]);
        await supabaseAdmin.storage.from('music').remove([storagePath]).catch(() => {});
      } else {
        await deleteFilesFromR2([track.audio_url]).catch(() => {});
      }
    }

    logSecurityEvent('music_admin', `Đã xóa bài hát "${track?.title || id}" khỏi Kho nhạc`, 'warning');
    return res.json({ success: true, message: 'Đã xóa bài hát khỏi kho nhạc.' });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể xóa bài hát') });
  }
});

// -------------------------------------------------------------
// 6b. BANNED / RESERVED USERNAMES MANAGEMENT
// -------------------------------------------------------------

let memoryBannedUsernames: Array<{ id: string; username: string; reason: string; created_at: string }> = [
  { id: 'def-1', username: 'admin', reason: 'Bảo lưu tài khoản quản trị hệ thống', created_at: new Date().toISOString() },
  { id: 'def-2', username: 'administrator', reason: 'Bảo lưu tài khoản quản trị hệ thống', created_at: new Date().toISOString() },
  { id: 'def-3', username: 'superadmin', reason: 'Bảo lưu siêu quản trị viên', created_at: new Date().toISOString() },
  { id: 'def-4', username: 'dorabox', reason: 'Tên thương hiệu chính thức Dorabox', created_at: new Date().toISOString() },
  { id: 'def-5', username: 'dorabox_admin', reason: 'Bảo lưu ban quản trị Dorabox', created_at: new Date().toISOString() },
  { id: 'def-6', username: 'official', reason: 'Bảo lưu tài khoản chính thức', created_at: new Date().toISOString() },
  { id: 'def-7', username: 'support', reason: 'Bảo lưu bộ phận hỗ trợ khách hàng', created_at: new Date().toISOString() },
  { id: 'def-8', username: 'help', reason: 'Bảo lưu trung tâm trợ giúp', created_at: new Date().toISOString() },
  { id: 'def-9', username: 'moderator', reason: 'Bảo lưu kiểm duyệt viên', created_at: new Date().toISOString() },
  { id: 'def-10', username: 'system', reason: 'Bảo lưu tiến trình hệ thống', created_at: new Date().toISOString() },
  { id: 'def-11', username: 'root', reason: 'Bảo lưu tài khoản quản trị gốc', created_at: new Date().toISOString() },
  { id: 'def-12', username: 'security', reason: 'Bảo lưu an ninh bảo mật', created_at: new Date().toISOString() },
  { id: 'def-13', username: 'api', reason: 'Bảo lưu cổng kết nối hệ thống', created_at: new Date().toISOString() },
  { id: 'def-14', username: 'null', reason: 'Từ khóa bảo lưu kỹ thuật', created_at: new Date().toISOString() },
  { id: 'def-15', username: 'undefined', reason: 'Từ khóa bảo lưu kỹ thuật', created_at: new Date().toISOString() },
  { id: 'def-16', username: 'doraemon', reason: 'Tên nhân vật bảo lưu bản quyền', created_at: new Date().toISOString() }
];

router.get('/banned-usernames', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('banned_usernames')
      .select('*')
      .order('created_at', { ascending: false });

    if (error || !data) {
      return res.json({ success: true, bannedUsernames: memoryBannedUsernames });
    }

    return res.json({ success: true, bannedUsernames: data });
  } catch (err: any) {
    return res.json({ success: true, bannedUsernames: memoryBannedUsernames });
  }
});

router.post('/banned-usernames', async (req, res) => {
  try {
    const { username, reason } = req.body;
    if (!username || typeof username !== 'string') {
      return res.status(400).json({ error: 'Tên người dùng không hợp lệ' });
    }

    const cleanUsername = username.trim().toLowerCase().replace(/^@/, '');
    if (cleanUsername.length < 2) {
      return res.status(400).json({ error: 'Tên người dùng phải có ít nhất 2 ký tự' });
    }

    const cleanReason = (reason && typeof reason === 'string' && reason.trim())
      ? reason.trim()
      : 'Bảo lưu bởi Ban Quản Trị';

    // Chèn vào Supabase (không tự lùi về RAM nếu lỗi RLS/phân quyền)
    const { data, error } = await supabaseAdmin
      .from('banned_usernames')
      .insert({
        username: cleanUsername,
        reason: cleanReason
      })
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        return res.status(400).json({ error: 'Tên người dùng này đã có trong danh sách cấm' });
      }
      return res.status(500).json({ error: formatSupabaseAdminError(error, 'Không thể lưu tên cấm vào database') });
    }

    logSecurityEvent('role_change', `Đã thêm tên cấm "@${cleanUsername}": ${cleanReason}`, 'warning');
    return res.json({ success: true, item: data });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Lỗi thêm tên người dùng bị cấm') });
  }
});

router.delete('/banned-usernames/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ error: 'Thiếu id tên cấm' });

    const { error } = await supabaseAdmin.from('banned_usernames').delete().eq('id', id);
    if (error) {
      return res.status(500).json({ error: formatSupabaseAdminError(error, 'Không thể xóa tên cấm khỏi database') });
    }

    memoryBannedUsernames = memoryBannedUsernames.filter(b => b.id !== id && b.username !== id);
    logSecurityEvent('role_change', `Đã gỡ bỏ tên cấm ID: ${id}`, 'info');

    return res.json({ success: true, message: 'Đã xóa tên cấm thành công' });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Lỗi xóa tên cấm') });
  }
});

// -------------------------------------------------------------
// 7. SYSTEM HEALTH & CLOUD SERVICES METRICS
// -------------------------------------------------------------

router.get(['/system-health', '/system/health'], async (req, res) => {
  try {
    const startTime = Date.now();
    const { error: dbErr } = await supabaseAdmin.from('profiles').select('id', { count: 'exact', head: true }).limit(1);
    const dbLatency = Date.now() - startTime;

    const memoryUsage = process.memoryUsage();

    return res.json({
      success: true,
      health: {
        status: dbErr || !isServiceRoleConfigured ? 'degraded' : 'healthy',
        uptimeSeconds: Math.floor(process.uptime()),
        nodeVersion: process.version,
        supabaseServiceRole: {
          configured: isServiceRoleConfigured,
          role: supabaseKeyRole,
        },
        database: {
          status: dbErr ? 'error' : 'connected',
          latencyMs: dbLatency,
          url: process.env.SUPABASE_URL || 'Configured',
        },
        cloudflareR2: {
          status: Boolean(process.env.R2_ACCOUNT_ID) ? 'ready' : 'not_configured',
          bucket: process.env.R2_BUCKET_NAME || 'Not set',
          cdnDomain: process.env.R2_PUBLIC_URL || 'Not set',
        },
        firebaseFcm: {
          status: 'ready_http_v1',
          projectId: getFirebaseProjectId(),
        },
        memory: {
          rssMb: Math.round(memoryUsage.rss / 1024 / 1024),
          heapUsedMb: Math.round(memoryUsage.heapUsed / 1024 / 1024),
          heapTotalMb: Math.round(memoryUsage.heapTotal / 1024 / 1024),
        }
      }
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// CHẾ ĐỘ BẢO TRÌ HỆ THỐNG (SYSTEM MAINTENANCE ENGINE)
// -------------------------------------------------------------
export interface MaintenanceConfig {
  enabled: boolean;
  title: string;
  message: string;
  estimated_end: string | null;
  updated_at: string;
}

export let maintenanceConfigState: MaintenanceConfig = {
  enabled: false,
  title: 'Dorabox đang bảo trì hệ thống',
  message: 'Hệ thống đang được nâng cấp lên phiên bản V5.2.2 để mang lại trải nghiệm mượt mà và đồng bộ nhất. Vui lòng quay lại sau ít phút!',
  estimated_end: null,
  updated_at: new Date().toISOString(),
};

export async function getMaintenanceConfigState(): Promise<MaintenanceConfig> {
  const cfg = await getSystemConfig<Partial<MaintenanceConfig>>('maintenance_mode', maintenanceConfigState);
  maintenanceConfigState = {
    enabled: Boolean(cfg.enabled),
    title: cfg.title || maintenanceConfigState.title,
    message: cfg.message || maintenanceConfigState.message,
    estimated_end: cfg.estimated_end ?? null,
    updated_at: cfg.updated_at || maintenanceConfigState.updated_at,
  };
  return maintenanceConfigState;
}

router.get(['/system/maintenance', '/maintenance'], async (req, res) => {
  const maintenance = await getMaintenanceConfigState();
  return res.json({
    success: true,
    maintenance,
  });
});

router.post(['/system/maintenance', '/maintenance'], async (req, res) => {
  try {
    const { enabled, title, message, estimated_end } = req.body;
    const current = await getMaintenanceConfigState();

    maintenanceConfigState = {
      enabled: Boolean(enabled),
      title: title ? String(title).trim() : current.title,
      message: message ? String(message).trim() : current.message,
      estimated_end: estimated_end || null,
      updated_at: new Date().toISOString(),
    };

    const saveRes = await setSystemConfig('maintenance_mode', maintenanceConfigState);
    if (!saveRes.success) {
      return res.status(500).json({ error: saveRes.error });
    }

    logSecurityEvent(
      'role_change',
      `Quản trị viên đã ${maintenanceConfigState.enabled ? 'KÍCH HOẠT' : 'TẮT'} CHẾ ĐỘ BẢO TRÌ HỆ THỐNG: "${maintenanceConfigState.title}"`,
      maintenanceConfigState.enabled ? 'warning' : 'info'
    );

    return res.json({
      success: true,
      maintenance: maintenanceConfigState,
      message: maintenanceConfigState.enabled
        ? 'Đã bật chế độ bảo trì hệ thống thành công.'
        : 'Đã tắt chế độ bảo trì. Hệ thống hoạt động bình thường.'
    });
  } catch (err: any) {
    return res.status(500).json({ error: formatSupabaseAdminError(err, 'Không thể cập nhật chế độ bảo trì') });
  }
});

// Catch-all 404 cho API Admin: Đảm bảo LUÔN trả về JSON, không bao giờ trả về HTML
router.use((req, res) => {
  return res.status(404).json({
    success: false,
    error: `Admin endpoint không tồn tại: ${req.method} ${req.baseUrl}${req.path}`
  });
});

export default router;
