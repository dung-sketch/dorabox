-- =========================================================================
-- DORABOX v5.0.1: ĐỒNG BỘ PHIÊN BẢN 5.0.1 (BUILD 61), KHÓA 100% BẢN CŨ
-- (< v5.0.1 / BUILD < 61) & BẢO VỆ QUYỀN NHẮN TIN + KHÓA TRANG CÁ NHÂN
-- =========================================================================

-- -------------------------------------------------------------------------
-- 1. ĐẢM BẢO CỘT CẦN THIẾT TRÊN PROFILES TỒN TẠI
-- -------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.profiles') is not null then
    alter table public.profiles
      add column if not exists allow_messages boolean not null default true;
    alter table public.profiles
      add column if not exists profile_lock_mode text not null default 'friends';
  end if;
end $$;

-- -------------------------------------------------------------------------
-- 2. HÀM XÁC THỰC CLIENT VERSION >= 61 (v5.0.1+) TẠI TẦNG DATABASE
-- -------------------------------------------------------------------------
create or replace function public.is_dorabox_client_v501(p_allow_internal boolean default true)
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
    return v_build >= 61;
  end if;

  return false;
end;
$$;

-- Khóa luôn toàn bộ các hàm kiểm tra phiên bản cũ để mọi policy cũ đều đòi >= build 61
create or replace function public.is_dorabox_client_v500(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v501(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v400(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v501(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v346(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v501(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v345(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v501(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v313(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v501(p_allow_internal);
$$;

revoke all on function public.is_dorabox_client_v501(boolean) from public;
grant execute on function public.is_dorabox_client_v501(boolean) to anon, authenticated, service_role;

revoke all on function public.is_dorabox_client_v500(boolean) from public;
grant execute on function public.is_dorabox_client_v500(boolean) to anon, authenticated, service_role;

revoke all on function public.is_dorabox_client_v400(boolean) from public;
grant execute on function public.is_dorabox_client_v400(boolean) to anon, authenticated, service_role;

revoke all on function public.is_dorabox_client_v346(boolean) from public;
grant execute on function public.is_dorabox_client_v346(boolean) to anon, authenticated, service_role;

revoke all on function public.is_dorabox_client_v345(boolean) from public;
grant execute on function public.is_dorabox_client_v345(boolean) to anon, authenticated, service_role;

revoke all on function public.is_dorabox_client_v313(boolean) from public;
grant execute on function public.is_dorabox_client_v313(boolean) to anon, authenticated, service_role;

-- -------------------------------------------------------------------------
-- 3. CHẶN GỬI TIN NHẮN KHI ĐỐI PHƯƠNG TẮT allow_messages TẠI TẦNG DATABASE
-- -------------------------------------------------------------------------
create or replace function public.can_send_message_to_conversation(
  p_conversation_id uuid,
  p_sender_id uuid
)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_conv record;
  v_peer_id uuid;
  v_peer record;
begin
  if p_conversation_id is null or p_sender_id is null then
    return false;
  end if;

  if coalesce(auth.role(), '') = 'service_role' or current_user in ('postgres', 'supabase_admin') then
    return true;
  end if;

  select id, user_a, user_b, coalesce(is_group, false) as is_group, member_ids
    into v_conv
  from public.conversations
  where id = p_conversation_id;

  if not found then
    return false;
  end if;

  if v_conv.is_group then
    return (
      v_conv.user_a = p_sender_id
      or v_conv.user_b = p_sender_id
      or (v_conv.member_ids is not null and v_conv.member_ids ? p_sender_id::text)
    );
  end if;

  if v_conv.user_a = p_sender_id then
    v_peer_id := v_conv.user_b;
  elsif v_conv.user_b = p_sender_id then
    v_peer_id := v_conv.user_a;
  else
    return false;
  end if;

  select
    coalesce(allow_messages, true) as allow_messages,
    coalesce(is_banned, false) as is_banned,
    coalesce(is_hidden, false) as is_hidden
    into v_peer
  from public.profiles
  where id = v_peer_id;

  if not found then
    return false;
  end if;

  return v_peer.allow_messages and not v_peer.is_banned and not v_peer.is_hidden;
end;
$$;

revoke all on function public.can_send_message_to_conversation(uuid, uuid) from public;
grant execute on function public.can_send_message_to_conversation(uuid, uuid) to authenticated, service_role;

do $$
begin
  if to_regclass('public.messages') is not null then
    drop policy if exists "Enforce peer allow_messages on insert" on public.messages;
    create policy "Enforce peer allow_messages on insert"
      on public.messages
      as restrictive
      for insert
      to authenticated
      with check (
        sender_id = auth.uid()
        and public.can_send_message_to_conversation(conversation_id, sender_id)
      );
  end if;
end $$;

-- -------------------------------------------------------------------------
-- 4. ÁP DỤNG RESTRICTIVE RLS CHẶN 100% PHIÊN BẢN CŨ (< v5.0.1 / BUILD < 61)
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
      execute format('drop policy if exists "Require Dorabox v5.0.0+ client" on public.%I', v_tbl);
      execute format('drop policy if exists "Require Dorabox v5.0.1+ client" on public.%I', v_tbl);
      execute format(
        'create policy "Require Dorabox v5.0.1+ client" on public.%I as restrictive for all to anon, authenticated using (public.is_dorabox_client_v501(true)) with check (public.is_dorabox_client_v501(false))',
        v_tbl
      );
    end if;
  end loop;
end $$;

-- Chặn mọi phiên bản cũ chỉnh sửa hồ sơ cá nhân
do $$
begin
  if to_regclass('public.profiles') is not null then
    drop policy if exists "Require Dorabox v3.1.3+ client write profiles insert" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.5+ client write profiles insert" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.6+ client write profiles insert" on public.profiles;
    drop policy if exists "Require Dorabox v4.0.0+ client write profiles insert" on public.profiles;
    drop policy if exists "Require Dorabox v5.0.0+ client write profiles insert" on public.profiles;
    drop policy if exists "Require Dorabox v5.0.1+ client write profiles insert" on public.profiles;
    create policy "Require Dorabox v5.0.1+ client write profiles insert"
      on public.profiles as restrictive for insert to anon, authenticated
      with check (public.is_dorabox_client_v501(false));

    drop policy if exists "Require Dorabox v3.1.3+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.5+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.6+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v4.0.0+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v5.0.0+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v5.0.1+ client write profiles update" on public.profiles;
    create policy "Require Dorabox v5.0.1+ client write profiles update"
      on public.profiles as restrictive for update to anon, authenticated
      using (public.is_dorabox_client_v501(false))
      with check (public.is_dorabox_client_v501(false));

    drop policy if exists "Require Dorabox v3.1.3+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.5+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.6+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v4.0.0+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v5.0.0+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v5.0.1+ client write profiles delete" on public.profiles;
    create policy "Require Dorabox v5.0.1+ client write profiles delete"
      on public.profiles as restrictive for delete to anon, authenticated
      using (public.is_dorabox_client_v501(false));
  end if;
end $$;

-- Dọn bỏ các yêu cầu xin cấp quyền chụp màn hình cũ
do $$
begin
  if to_regclass('public.reports') is not null then
    update public.reports
    set status = 'dismissed'
    where status = 'pending'
      and target_type = 'user'
      and reason ~* '(chụp|quay màn hình|screen.?capture)';
  end if;
end $$;

-- -------------------------------------------------------------------------
-- 5. CẬP NHẬT BẢNG SYSTEM_CONFIG LÊN V5.0.1 (BUILD 61 BẮT BUỘC)
-- -------------------------------------------------------------------------
insert into public.system_config (key, value, updated_at) values
  (
    'app_release',
    '{
      "latestVersion": "5.0.1",
      "latestBuild": 61,
      "minSupportedVersion": "5.0.1",
      "minSupportedBuild": 61,
      "forceUpdate": true,
      "apkUrl": "https://doraboxcdn.zpiltk.io.vn/apk/Dorabox-v5.0.1.apk"
    }'::jsonb,
    timezone('utc'::text, now())
  )
on conflict (key) do update set
  value = excluded.value,
  updated_at = excluded.updated_at;

update public.system_config
set
  value = jsonb_set(
    jsonb_set(value, '{title}', '"Dorabox đang bảo trì nâng cấp V5.0.1"'::jsonb),
    '{message}',
    '"Hệ thống đang được nâng cấp lên phiên bản V5.0.1 để mang lại trải nghiệm mượt mà và đồng bộ nhất. Vui lòng quay lại sau ít phút!"'::jsonb
  ),
  updated_at = timezone('utc'::text, now())
where key = 'maintenance_mode'
  and coalesce((value ->> 'enabled')::boolean, false) = false;
