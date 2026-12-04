-- =========================================================================
-- DORABOX v5.2.2: ĐỒNG BỘ PHIÊN BẢN 5.2.2 (BUILD 64), VÔ HIỆU HÓA 100%
-- TOÀN BỘ PHIÊN BẢN CŨ (< v5.2.2 / BUILD < 64), DUY TRÌ TỐI ƯU REALTIME,
-- QUYỀN RIÊNG TƯ KHÓA TRANG BẠN BÈ, TÀI KHOẢN OA CÔNG KHAI & CHỈ MỤC
-- =========================================================================

-- -------------------------------------------------------------------------
-- 1. ĐẢM BẢO CỘT CẦN THIẾT TRÊN PROFILES VÀ CHỈ MỤC TIN NHẮN TỒN TẠI
-- -------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.profiles') is not null then
    alter table public.profiles
      add column if not exists allow_messages boolean not null default true;
    alter table public.profiles
      add column if not exists profile_lock_mode text not null default 'friends';
  end if;

  if to_regclass('public.messages') is not null then
    create index if not exists idx_messages_conversation_created_at
      on public.messages (conversation_id, created_at desc);
    alter table public.messages replica identity full;
  end if;

  if to_regclass('public.conversations') is not null then
    create index if not exists idx_conversations_last_message_at
      on public.conversations (last_message_at desc);
    alter table public.conversations replica identity full;
  end if;
end $$;

-- Đảm bảo bảng messages & conversations phát sự kiện Realtime đầy đủ
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if to_regclass('public.messages') is not null then
      begin
        alter publication supabase_realtime add table public.messages;
      exception when duplicate_object then null;
      end;
    end if;
    if to_regclass('public.conversations') is not null then
      begin
        alter publication supabase_realtime add table public.conversations;
      exception when duplicate_object then null;
      end;
    end if;
  end if;
end $$;

-- -------------------------------------------------------------------------
-- 2. GỠ BỎ KHÓA TRANG CÁ NHÂN TRÊN TOÀN BỘ TÀI KHOẢN OA & CẬP NHẬT RPC ADMIN
-- -------------------------------------------------------------------------
update public.profiles
set
  is_profile_locked = false,
  profile_locked_at = null,
  updated_at = timezone('utc'::text, now())
where coalesce(is_profile_locked, false) = true
  and lower(coalesce(verification_badge, '')) not in ('dev', 'cyan', 'developer', 'tech')
  and (
    coalesce(is_oa, false) = true
    or lower(coalesce(account_type, '')) = 'oa'
    or lower(coalesce(verification_badge, '')) = 'gold'
  );

create or replace function public.admin_set_user_profile_locked(
  p_user_id uuid,
  p_is_locked boolean
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_locked boolean := coalesce(p_is_locked, false);
  v_is_oa boolean := false;
  v_row jsonb;
begin
  select (
    lower(coalesce(verification_badge, '')) not in ('dev', 'cyan', 'developer', 'tech')
    and (
      coalesce(is_oa, false) = true
      or lower(coalesce(account_type, '')) = 'oa'
      or lower(coalesce(verification_badge, '')) = 'gold'
    )
  )
  into v_is_oa
  from public.profiles
  where id = p_user_id;

  if coalesce(v_is_oa, false) then
    update public.profiles
    set
      is_profile_locked = false,
      profile_locked_at = null,
      updated_at = timezone('utc'::text, now())
    where id = p_user_id;

    if v_locked then
      raise exception 'Tài khoản Official Account (OA) luôn hoạt động công khai và không sử dụng Khóa trang cá nhân.';
    end if;
  else
    update public.profiles
    set
      is_profile_locked = v_locked,
      profile_locked_at = case when v_locked then timezone('utc'::text, now()) else null end,
      updated_at = timezone('utc'::text, now())
    where id = p_user_id;
  end if;

  select to_jsonb(p) into v_row from public.profiles p where p.id = p_user_id;
  return v_row;
end;
$$;

revoke all on function public.admin_set_user_profile_locked(uuid, boolean) from public, anon, authenticated;
grant execute on function public.admin_set_user_profile_locked(uuid, boolean) to service_role;

-- -------------------------------------------------------------------------
-- 3. CẬP NHẬT RLS ĐỌC BÀI VIẾT: BẠN BÈ ĐƯỢC PHÉP XEM KHI KHÓA CHẾ ĐỘ 'friends'
--    VÀ TÀI KHOẢN OA LUÔN HOẠT ĐỘNG CÔNG KHAI
-- -------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.posts') is not null then
    drop policy if exists "Allow read posts with privacy" on public.posts;
    create policy "Allow read posts with privacy" on public.posts
    for select using (
      author_id = auth.uid()
      or (
        exists (
          select 1
          from public.profiles ap
          where ap.id = posts.author_id
            and coalesce(ap.is_hidden, false) = false
            and coalesce(ap.is_banned, false) = false
            and (
              (
                lower(coalesce(ap.verification_badge, '')) not in ('dev', 'cyan', 'developer', 'tech')
                and (
                  coalesce(ap.is_oa, false) = true
                  or lower(coalesce(ap.account_type, '')) = 'oa'
                  or lower(coalesce(ap.verification_badge, '')) = 'gold'
                )
              )
              or coalesce(ap.is_profile_locked, false) = false
              or (
                coalesce(ap.profile_lock_mode, 'friends') <> 'only_me'
                and auth.uid() is not null
                and exists (
                  select 1 from public.friendships f
                  where f.status = 'accepted'
                    and (
                      (f.sender_id = auth.uid() and f.receiver_id = posts.author_id)
                      or (f.receiver_id = auth.uid() and f.sender_id = posts.author_id)
                    )
                )
              )
            )
        )
        and (
          visibility is null
          or visibility = 'public'
          or exists (
            select 1 from public.profiles ap2
            where ap2.id = posts.author_id
              and lower(coalesce(ap2.verification_badge, '')) not in ('dev', 'cyan', 'developer', 'tech')
              and (
                coalesce(ap2.is_oa, false) = true
                or lower(coalesce(ap2.account_type, '')) = 'oa'
                or lower(coalesce(ap2.verification_badge, '')) = 'gold'
              )
              and coalesce(ap2.oa_always_public, true) = true
          )
          or (
            visibility = 'friends'
            and auth.uid() is not null
            and (
              exists (
                select 1 from public.friendships f
                where f.status = 'accepted'
                  and (
                    (f.sender_id = auth.uid() and f.receiver_id = posts.author_id)
                    or (f.receiver_id = auth.uid() and f.sender_id = posts.author_id)
                  )
              )
              or exists (
                select 1 from public.follows fl
                where fl.follower_id = auth.uid() and fl.following_id = posts.author_id
              )
              or exists (
                select 1 from public.user_follows uf
                where uf.follower_id = auth.uid() and uf.target_id = posts.author_id
              )
            )
          )
          or (
            visibility = 'custom'
            and auth.uid() is not null
            and (
              auth.uid() = any(allowed_user_ids)
              or auth.uid()::text = any(allowed_user_ids::text[])
            )
          )
        )
      )
    );
  end if;

  if to_regclass('public.follows') is not null then
    drop policy if exists "Mọi người đều có thể xem danh sách theo dõi" on public.follows;
    create policy "Mọi người đều có thể xem danh sách theo dõi"
      on public.follows for select using (
        follower_id = auth.uid()
        or following_id = auth.uid()
        or not exists (
          select 1 from public.profiles p
          where p.id = follows.following_id
            and coalesce(p.is_profile_locked, false) = true
            and not (
              lower(coalesce(p.verification_badge, '')) not in ('dev', 'cyan', 'developer', 'tech')
              and (
                coalesce(p.is_oa, false) = true
                or lower(coalesce(p.account_type, '')) = 'oa'
                or lower(coalesce(p.verification_badge, '')) = 'gold'
              )
            )
        )
        or exists (
          select 1 from public.friendships f
          where f.status = 'accepted'
            and (
              (f.sender_id = auth.uid() and f.receiver_id = follows.following_id)
              or (f.receiver_id = auth.uid() and f.sender_id = follows.following_id)
            )
        )
      );
  end if;
end $$;

-- -------------------------------------------------------------------------
-- 4. HÀM XÁC THỰC CLIENT VERSION >= 64 (v5.2.2+) TẠI TẦNG DATABASE
-- -------------------------------------------------------------------------
create or replace function public.is_dorabox_client_v522(p_allow_internal boolean default true)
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
    return v_build >= 64;
  end if;

  return false;
end;
$$;

-- Khóa 100% toàn bộ hàm kiểm tra các phiên bản cũ để mọi policy cũ đều đòi >= build 64
create or replace function public.is_dorabox_client_v512(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v522(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v511(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v522(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v501(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v522(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v500(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v522(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v400(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v522(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v346(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v522(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v345(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v522(p_allow_internal);
$$;

create or replace function public.is_dorabox_client_v313(p_allow_internal boolean default true)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_dorabox_client_v522(p_allow_internal);
$$;

revoke all on function public.is_dorabox_client_v522(boolean) from public;
grant execute on function public.is_dorabox_client_v522(boolean) to anon, authenticated, service_role;

revoke all on function public.is_dorabox_client_v512(boolean) from public;
grant execute on function public.is_dorabox_client_v512(boolean) to anon, authenticated, service_role;

revoke all on function public.is_dorabox_client_v511(boolean) from public;
grant execute on function public.is_dorabox_client_v511(boolean) to anon, authenticated, service_role;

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
-- 5. DUY TRÌ CHẶN GỬI TIN NHẮN KHI ĐỐI PHƯƠNG TẮT allow_messages TẠI DB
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
-- 6. ÁP DỤNG RESTRICTIVE RLS CHẶN 100% PHIÊN BẢN CŨ (< v5.2.2 / BUILD < 64)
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
      execute format('drop policy if exists "Require Dorabox v5.1.1+ client" on public.%I', v_tbl);
      execute format('drop policy if exists "Require Dorabox v5.1.2+ client" on public.%I', v_tbl);
      execute format('drop policy if exists "Require Dorabox v5.2.2+ client" on public.%I', v_tbl);
      execute format(
        'create policy "Require Dorabox v5.2.2+ client" on public.%I as restrictive for all to anon, authenticated using (public.is_dorabox_client_v522(true)) with check (public.is_dorabox_client_v522(false))',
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
    drop policy if exists "Require Dorabox v5.1.1+ client write profiles insert" on public.profiles;
    drop policy if exists "Require Dorabox v5.1.2+ client write profiles insert" on public.profiles;
    drop policy if exists "Require Dorabox v5.2.2+ client write profiles insert" on public.profiles;
    create policy "Require Dorabox v5.2.2+ client write profiles insert"
      on public.profiles as restrictive for insert to anon, authenticated
      with check (public.is_dorabox_client_v522(false));

    drop policy if exists "Require Dorabox v3.1.3+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.5+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.6+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v4.0.0+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v5.0.0+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v5.0.1+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v5.1.1+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v5.1.2+ client write profiles update" on public.profiles;
    drop policy if exists "Require Dorabox v5.2.2+ client write profiles update" on public.profiles;
    create policy "Require Dorabox v5.2.2+ client write profiles update"
      on public.profiles as restrictive for update to anon, authenticated
      using (public.is_dorabox_client_v522(false))
      with check (public.is_dorabox_client_v522(false));

    drop policy if exists "Require Dorabox v3.1.3+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.5+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v3.4.6+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v4.0.0+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v5.0.0+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v5.0.1+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v5.1.1+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v5.1.2+ client write profiles delete" on public.profiles;
    drop policy if exists "Require Dorabox v5.2.2+ client write profiles delete" on public.profiles;
    create policy "Require Dorabox v5.2.2+ client write profiles delete"
      on public.profiles as restrictive for delete to anon, authenticated
      using (public.is_dorabox_client_v522(false));
  end if;
end $$;

-- -------------------------------------------------------------------------
-- 7. CẬP NHẬT BẢNG SYSTEM_CONFIG LÊN V5.2.2 (BUILD 64 BẮT BUỘC)
-- -------------------------------------------------------------------------
insert into public.system_config (key, value, updated_at) values
  (
    'app_release',
    '{
      "latestVersion": "5.2.2",
      "latestBuild": 64,
      "minSupportedVersion": "5.2.2",
      "minSupportedBuild": 64,
      "forceUpdate": true,
      "apkUrl": "https://doraboxcdn.zpiltk.io.vn/apk/Dorabox-v5.2.2.apk"
    }'::jsonb,
    timezone('utc'::text, now())
  )
on conflict (key) do update set
  value = excluded.value,
  updated_at = excluded.updated_at;

update public.system_config
set
  value = jsonb_set(
    jsonb_set(value, '{title}', '"Dorabox đang bảo trì nâng cấp V5.2.2"'::jsonb),
    '{message}',
    '"Hệ thống đang được nâng cấp lên phiên bản V5.2.2 để mang lại trải nghiệm mượt mà và đồng bộ nhất. Vui lòng quay lại sau ít phút!"'::jsonb
  ),
  updated_at = timezone('utc'::text, now())
where key = 'maintenance_mode'
  and coalesce((value ->> 'enabled')::boolean, false) = false;
