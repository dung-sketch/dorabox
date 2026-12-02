-- =========================================================================
-- DORABOX v3.4.5: VÔ HIỆU HÓA 100% PHIÊN BẢN CŨ (<= v3.1.3 / BUILD < 45)
-- VÀ CẬP NHẬT CẤU HÌNH PHÁT HÀNH MỚI NHẤT
-- =========================================================================

-- -------------------------------------------------------------------------
-- 1. HÀM XÁC THỰC CLIENT VERSION >= 45 (v3.4.5+) TẠI TẦNG DATABASE
-- -------------------------------------------------------------------------
create or replace function public.is_dorabox_client_v345(p_allow_internal boolean default true)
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
    return v_build >= 45;
  end if;

  return false;
end;
$$;

-- Đồng bộ luôn hàm cũ để mọi policy đang tham chiếu không lọt phiên bản cũ
create or replace function public.is_dorabox_client_v313(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v345(p_allow_internal);
$$;

revoke all on function public.is_dorabox_client_v345(boolean) from public;
grant execute on function public.is_dorabox_client_v345(boolean) to anon, authenticated, service_role;

revoke all on function public.is_dorabox_client_v313(boolean) from public;
grant execute on function public.is_dorabox_client_v313(boolean) to anon, authenticated, service_role;

-- -------------------------------------------------------------------------
-- 2. ÁP DỤNG RESTRICTIVE RLS CHẶN MỌI PHIÊN BẢN CŨ (< v3.4.5 / BUILD < 45)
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
      execute format(
        'create policy "Require Dorabox v3.4.5+ client" on public.%I as restrictive for all to anon, authenticated using (public.is_dorabox_client_v345(true)) with check (public.is_dorabox_client_v345(false))',
        v_tbl
      );
    end if;
  end loop;
end $$;

-- Chặn mọi phiên bản cũ chỉnh sửa hồ sơ cá nhân (vẫn giữ SELECT để app cũ nhận trạng thái bảo trì/nâng cấp sạch sẽ)
do $$
begin
  if to_regclass('public.profiles') is not null then
    drop policy if exists "Require Dorabox v3.1.3+ client write profiles insert" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.5+ client write profiles insert" on public.profiles;
    create policy "Require Dorabox v3.4.5+ client write profiles insert"
      on public.profiles as restrictive for insert to anon, authenticated
      with check (public.is_dorabox_client_v345(false));

    drop policy if exists "Require Dorabox v3.1.3+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.5+ client write profiles update" on public.profiles;
    create policy "Require Dorabox v3.4.5+ client write profiles update"
      on public.profiles as restrictive for update to anon, authenticated
      using (public.is_dorabox_client_v345(false))
      with check (public.is_dorabox_client_v345(false));

    drop policy if exists "Require Dorabox v3.1.3+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.5+ client write profiles delete" on public.profiles;
    create policy "Require Dorabox v3.4.5+ client write profiles delete"
      on public.profiles as restrictive for delete to anon, authenticated
      using (public.is_dorabox_client_v345(false));
  end if;
end $$;

-- -------------------------------------------------------------------------
-- 3. CẬP NHẬT BẢNG SYSTEM_CONFIG LÊN V3.4.5 (BUILD 45 BẮT BUỘC)
-- -------------------------------------------------------------------------
insert into public.system_config (key, value, updated_at) values
  (
    'app_release',
    '{
      "latestVersion": "3.4.5",
      "latestBuild": 45,
      "minSupportedVersion": "3.4.5",
      "minSupportedBuild": 45,
      "forceUpdate": true,
      "apkUrl": "https://doraboxcdn.zpiltk.io.vn/apk/Dorabox-v3.4.5.apk"
    }'::jsonb,
    timezone('utc'::text, now())
  )
on conflict (key) do update set
  value = excluded.value,
  updated_at = excluded.updated_at;

update public.system_config
set
  value = jsonb_set(
    jsonb_set(value, '{title}', '"Dorabox đang bảo trì nâng cấp V3.4.5"'::jsonb),
    '{message}',
    '"Hệ thống đang được nâng cấp lên phiên bản V3.4.5 để mang lại trải nghiệm mượt mà và tối ưu nhất. Vui lòng quay lại sau ít phút!"'::jsonb
  ),
  updated_at = timezone('utc'::text, now())
where key = 'maintenance_mode'
  and coalesce((value ->> 'enabled')::boolean, false) = false;
