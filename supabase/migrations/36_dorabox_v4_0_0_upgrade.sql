-- =========================================================================
-- DORABOX v4.0.0: ĐỒNG BỘ PHIÊN BẢN 4.0.0 (BUILD 50) & VÔ HIỆU HÓA 100%
-- TOÀN BỘ CÁC PHIÊN BẢN TRƯỚC ĐÓ (< v4.0.0 / BUILD < 50)
-- =========================================================================

-- -------------------------------------------------------------------------
-- 1. ĐẢM BẢO CỘT PHÂN QUYỀN KHÓA TRANG CÁ NHÂN TỒN TẠI
-- -------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.profiles') is not null then
    alter table public.profiles
      add column if not exists profile_lock_mode text not null default 'friends';

    if not exists (
      select 1 from pg_constraint
      where conname = 'profiles_profile_lock_mode_check'
    ) then
      alter table public.profiles
        add constraint profiles_profile_lock_mode_check
        check (profile_lock_mode in ('friends', 'only_me'));
    end if;
  end if;
end $$;

-- -------------------------------------------------------------------------
-- 2. HÀM XÁC THỰC CLIENT VERSION >= 50 (v4.0.0+) TẠI TẦNG DATABASE
-- -------------------------------------------------------------------------
create or replace function public.is_dorabox_client_v400(p_allow_internal boolean default true)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_raw_headers text;
  v_headers jsonb;
  v_build_text text;
  v_build integer;
begin
  if coalesce(auth.role(), '') = 'service_role' or current_user in ('postgres', 'supabase_admin') then
    return true;
  end if;

  v_raw_headers := nullif(current_setting('request.headers', true), '');
  if v_raw_headers is null then
    -- Giữ hoạt động nội bộ (Realtime / DB Triggers) khi không có HTTP request.headers
    return p_allow_internal;
  end if;

  begin
    v_headers := v_raw_headers::jsonb;
  exception when others then
    return false;
  end;

  v_build_text := coalesce(v_headers ->> 'x-dorabox-build', '');
  if v_build_text ~ '^\d+$' then
    v_build := v_build_text::integer;
    return v_build >= 50;
  end if;

  return false;
end;
$$;

-- Khóa luôn toàn bộ các hàm kiểm tra phiên bản cũ để mọi policy cũ đều đòi >= build 50
create or replace function public.is_dorabox_client_v346(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v400(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v345(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v400(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v313(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v400(p_allow_internal);
$$;

revoke all on function public.is_dorabox_client_v400(boolean) from public;
grant execute on function public.is_dorabox_client_v400(boolean) to anon, authenticated, service_role;

revoke all on function public.is_dorabox_client_v346(boolean) from public;
grant execute on function public.is_dorabox_client_v346(boolean) to anon, authenticated, service_role;

revoke all on function public.is_dorabox_client_v345(boolean) from public;
grant execute on function public.is_dorabox_client_v345(boolean) to anon, authenticated, service_role;

revoke all on function public.is_dorabox_client_v313(boolean) from public;
grant execute on function public.is_dorabox_client_v313(boolean) to anon, authenticated, service_role;

-- -------------------------------------------------------------------------
-- 3. ÁP DỤNG RESTRICTIVE RLS CHẶN 100% PHIÊN BẢN CŨ (< v4.0.0 / BUILD < 50)
-- -------------------------------------------------------------------------
do $$
declare
  v_tbl text;
  v_tables text[] := array[
    'posts',
    'comments',
    'post_reactions',
    'comment_reactions',
    'messages',
    'conversations',
    'friendships',
    'follows',
    'user_follows',
    'notifications',
    'user_notes',
    'music_tracks',
    'reports',
    'user_blocks'
  ];
begin
  foreach v_tbl in array v_tables loop
    if to_regclass('public.' || v_tbl) is not null then
      execute format('alter table public.%I enable row level security', v_tbl);
      execute format('drop policy if exists "Require Dorabox v3.1.3+ client" on public.%I', v_tbl);
      execute format('drop policy if exists "Require Dorabox v3.4.5+ client" on public.%I', v_tbl);
      execute format('drop policy if exists "Require Dorabox v3.4.6+ client" on public.%I', v_tbl);
      execute format('drop policy if exists "Require Dorabox v4.0.0+ client" on public.%I', v_tbl);
      execute format(
        'create policy "Require Dorabox v4.0.0+ client" on public.%I as restrictive for all to anon, authenticated using (public.is_dorabox_client_v400(true)) with check (public.is_dorabox_client_v400(false))',
        v_tbl
      );
    end if;
  end loop;
end $$;

-- Chặn mọi phiên bản cũ chỉnh sửa hồ sơ cá nhân (vẫn giữ SELECT để app cũ nhận trạng thái nâng cấp bắt buộc)
do $$
begin
  if to_regclass('public.profiles') is not null then
    drop policy if exists "Require Dorabox v3.1.3+ client write profiles insert" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.5+ client write profiles insert" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.6+ client write profiles insert" on public.profiles;
    drop policy if exists "Require Dorabox v4.0.0+ client write profiles insert" on public.profiles;
    create policy "Require Dorabox v4.0.0+ client write profiles insert"
      on public.profiles as restrictive for insert to anon, authenticated
      with check (public.is_dorabox_client_v400(false));

    drop policy if exists "Require Dorabox v3.1.3+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.5+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.6+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v4.0.0+ client write profiles update" on public.profiles;
    create policy "Require Dorabox v4.0.0+ client write profiles update"
      on public.profiles as restrictive for update to anon, authenticated
      using (public.is_dorabox_client_v400(false))
      with check (public.is_dorabox_client_v400(false));

    drop policy if exists "Require Dorabox v3.1.3+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.5+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.6+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v4.0.0+ client write profiles delete" on public.profiles;
    create policy "Require Dorabox v4.0.0+ client write profiles delete"
      on public.profiles as restrictive for delete to anon, authenticated
      using (public.is_dorabox_client_v400(false));
  end if;
end $$;

-- -------------------------------------------------------------------------
-- 4. CẬP NHẬT BẢNG SYSTEM_CONFIG LÊN V4.0.0 (BUILD 50 BẮT BUỘC)
-- -------------------------------------------------------------------------
insert into public.system_config (key, value, updated_at) values
  (
    'app_release',
    '{
      "latestVersion": "4.0.0",
      "latestBuild": 50,
      "minSupportedVersion": "4.0.0",
      "minSupportedBuild": 50,
      "forceUpdate": true,
      "apkUrl": "https://doraboxcdn.zpiltk.io.vn/apk/Dorabox-v4.0.0.apk"
    }'::jsonb,
    timezone('utc'::text, now())
  )
on conflict (key) do update set
  value = excluded.value,
  updated_at = excluded.updated_at;

update public.system_config
set
  value = jsonb_set(
    jsonb_set(value, '{title}', '"Dorabox đang bảo trì nâng cấp V4.0.0"'::jsonb),
    '{message}',
    '"Hệ thống đang được nâng cấp lên phiên bản V4.0.0 để mang lại trải nghiệm mượt mà và đồng bộ nhất. Vui lòng quay lại sau ít phút!"'::jsonb
  ),
  updated_at = timezone('utc'::text, now())
where key = 'maintenance_mode'
  and coalesce((value ->> 'enabled')::boolean, false) = false;
