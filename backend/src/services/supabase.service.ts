import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.SUPABASE_URL && process.env.SUPABASE_URL.startsWith('http')
  ? process.env.SUPABASE_URL
  : 'https://vcmsmyaupsksbjusnzoy.supabase.co';

const RAW_SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const FALLBACK_ANON_KEY = (process.env.SUPABASE_ANON_KEY || '').trim();

function decodeJwtRole(token: string): string {
  if (!token || token.split('.').length !== 3) return token ? 'invalid' : 'missing';
  try {
    const payloadJson = Buffer.from(token.split('.')[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(payloadJson);
    return typeof parsed?.role === 'string' ? parsed.role : 'unknown';
  } catch {
    return 'invalid';
  }
}

export const supabaseKeyRole = decodeJwtRole(RAW_SERVICE_KEY);
export const isServiceRoleConfigured = supabaseKeyRole === 'service_role';

if (!isServiceRoleConfigured) {
  console.warn(
    `⚠️ [SupabaseService] SUPABASE_SERVICE_ROLE_KEY hiện có role="${supabaseKeyRole}" (cần "service_role"). Các thao tác Admin (Ẩn/Xóa/Duyệt) có thể bị RLS từ chối cho tới khi cập nhật khóa service_role chuẩn.`
  );
}

const EFFECTIVE_KEY = RAW_SERVICE_KEY || FALLBACK_ANON_KEY;

// Supabase Admin Client cho Backend
export const supabaseAdmin = createClient(SUPABASE_URL, EFFECTIVE_KEY, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
});

export function formatSupabaseAdminError(err: any, fallbackMsg: string): string {
  const raw = err?.message || (typeof err === 'string' ? err : fallbackMsg);
  if (!isServiceRoleConfigured) {
    return `${raw} — [Cấu hình] SUPABASE_SERVICE_ROLE_KEY trên server đang là "${supabaseKeyRole}" thay vì "service_role". Vui lòng cập nhật Service Role Key trong Vercel/Env.`;
  }
  return raw;
}
