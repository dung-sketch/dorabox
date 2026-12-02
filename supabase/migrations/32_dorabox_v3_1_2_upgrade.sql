-- =========================================================================
-- DORABOX v3.1.2: NÂNG CẤP TOÀN DIỆN BẢO MẬT, KHÓA TRANG CÁ NHÂN,
-- KHO ÂM NHẠC BACKEND, PHÂN QUYỀN CHỤP/QUAY MÀN HÌNH & ADMIN RPC TỐC ĐỘ CAO
-- =========================================================================

-- -------------------------------------------------------------------------
-- 1. MỞ RỘNG BẢNG PROFILES (KHÓA TRANG CÁ NHÂN & QUYỀN CHỤP/QUAY MÀN HÌNH)
-- -------------------------------------------------------------------------
alter table public.profiles
  add column if not exists is_profile_locked boolean not null default false,
  add column if not exists profile_locked_at timestamp with time zone,
  add column if not exists allow_screen_capture boolean not null default false,
  add column if not exists secure_screen_protection boolean not null default true;

create index if not exists idx_profiles_locked on public.profiles (is_profile_locked);
create index if not exists idx_profiles_screen_capture on public.profiles (allow_screen_capture);
create index if not exists idx_profiles_created_at_desc on public.profiles (created_at desc);

-- Đảm bảo trường allow_screen_capture không bật tùy tiện khi chưa cấp phép
update public.profiles
set
  allow_screen_capture = coalesce(allow_screen_capture, false),
  secure_screen_protection = not coalesce(allow_screen_capture, false);

-- -------------------------------------------------------------------------
-- 2. BẢNG THƯ VIỆN ÂM NHẠC (KHO NHẠC DORABOX & NHẠC CÁ NHÂN)
-- -------------------------------------------------------------------------
create table if not exists public.music_tracks (
  id uuid default uuid_generate_v4() primary key,
  title text not null,
  artist text default '',
  audio_url text not null,
  duration_seconds integer default 0,
  file_size bigint default 0,
  uploaded_by uuid references public.profiles(id) on delete set null,
  is_system boolean not null default false,
  play_count integer not null default 0,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

create index if not exists idx_music_tracks_system_popular
  on public.music_tracks (is_system desc, play_count desc, created_at desc);
create index if not exists idx_music_tracks_uploader
  on public.music_tracks (uploaded_by, created_at desc);

alter table public.music_tracks enable row level security;

drop policy if exists "Allow read system or own music_tracks" on public.music_tracks;
create policy "Allow read system or own music_tracks"
  on public.music_tracks for select
  using (is_system = true or uploaded_by = auth.uid());

drop policy if exists "Allow users insert own music_tracks" on public.music_tracks;
create policy "Allow users insert own music_tracks"
  on public.music_tracks for insert to authenticated
  with check (uploaded_by = auth.uid() and is_system = false);

drop policy if exists "Allow users delete own music_tracks" on public.music_tracks;
create policy "Allow users delete own music_tracks"
  on public.music_tracks for delete to authenticated
  using (uploaded_by = auth.uid() and is_system = false);

drop policy if exists "Allow service role full access on music_tracks" on public.music_tracks;
create policy "Allow service role full access on music_tracks"
  on public.music_tracks for all to service_role
  using (true) with check (true);

grant select on public.music_tracks to anon, authenticated;
grant insert, delete on public.music_tracks to authenticated;
grant all on public.music_tracks to service_role;

-- -------------------------------------------------------------------------
-- 3. BẢNG CẤU HÌNH BỀN VỮNG & NHẬT KÝ QUẢN TRỊ (LOẠI BỎ LỆCH RAM SERVERLESS)
-- -------------------------------------------------------------------------
create table if not exists public.system_config (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamp with time zone default timezone('utc'::text, now()) not null
);

alter table public.system_config enable row level security;

drop policy if exists "Allow public read safe system_config" on public.system_config;
create policy "Allow public read safe system_config"
  on public.system_config for select
  using (key in ('maintenance_mode', 'feed_config', 'app_release'));

drop policy if exists "Allow service role all system_config" on public.system_config;
create policy "Allow service role all system_config"
  on public.system_config for all to service_role
  using (true) with check (true);

grant select on public.system_config to anon, authenticated;
grant all on public.system_config to service_role;

insert into public.system_config (key, value) values
  (
    'maintenance_mode',
    '{"enabled": false, "title": "Dorabox đang bảo trì nâng cấp V3.1.2", "message": "Hệ thống đang được nâng cấp lên phiên bản V3.1.2 để mang lại trải nghiệm tối ưu nhất. Vui lòng quay lại sau ít phút!"}'::jsonb
  ),
  (
    'feed_config',
    '{"shuffleEnabled": true, "freshFirstCount": 6}'::jsonb
  ),
  (
    'app_release',
    '{"latestVersion": "3.1.2", "minSupportedVersion": "3.0.0", "apkUrl": "https://doraboxcdn.zpiltk.io.vn/apk/Dorabox-v3.1.2.apk"}'::jsonb
  )
on conflict (key) do nothing;

create table if not exists public.admin_audit_logs (
  id uuid default uuid_generate_v4() primary key,
  type text not null,
  detail text not null,
  severity text not null default 'info' check (severity in ('info', 'warning', 'alert')),
  actor text default 'admin',
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

create index if not exists idx_admin_audit_logs_created_at
  on public.admin_audit_logs (created_at desc);

alter table public.admin_audit_logs enable row level security;

drop policy if exists "Allow service role all admin_audit_logs" on public.admin_audit_logs;
create policy "Allow service role all admin_audit_logs"
  on public.admin_audit_logs for all to service_role
  using (true) with check (true);

grant all on public.admin_audit_logs to service_role;

-- -------------------------------------------------------------------------
-- 4. SIẾT CHẶT RLS CHO BÀI VIẾT & THEO DÕI (ẨN / ĐÌNH CHỈ / KHÓA CÁ NHÂN)
-- -------------------------------------------------------------------------
drop policy if exists "Allow read posts with privacy" on public.posts;
create policy "Allow read posts with privacy" on public.posts
for select using (
  -- Tác giả luôn thấy bài viết của chính mình
  author_id = auth.uid()
  or (
    -- Tác giả không bị ẩn, không bị khóa tài khoản và không bật Khóa trang cá nhân
    exists (
      select 1
      from public.profiles ap
      where ap.id = posts.author_id
        and coalesce(ap.is_hidden, false) = false
        and coalesce(ap.is_banned, false) = false
        and coalesce(ap.is_profile_locked, false) = false
    )
    and (
      visibility is null
      or visibility = 'public'
      or exists (
        select 1 from public.profiles ap2
        where ap2.id = posts.author_id
          and (ap2.is_oa = true or ap2.account_type = 'oa' or ap2.is_vip = true)
          and coalesce(ap2.oa_always_public, true) = true
      )
      or (
        visibility = 'friends'
        and (
          exists (
            select 1 from public.friendships f
            where f.status = 'accepted'
              and ((f.sender_id = auth.uid() and f.receiver_id = posts.author_id)
                or (f.receiver_id = auth.uid() and f.sender_id = posts.author_id))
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
        and (
          auth.uid() = any(allowed_user_ids)
          or auth.uid()::text = any(allowed_user_ids::text[])
        )
      )
    )
  )
);

drop policy if exists "Mọi người đều có thể xem danh sách theo dõi" on public.follows;
create policy "Mọi người đều có thể xem danh sách theo dõi"
  on public.follows for select using (
    follower_id = auth.uid()
    or following_id = auth.uid()
    or not exists (
      select 1 from public.profiles p
      where p.id = follows.following_id
        and coalesce(p.is_profile_locked, false) = true
    )
  );

-- -------------------------------------------------------------------------
-- 5. CÁC HÀM RPC QUẢN TRỊ SECURITY DEFINER (CHỈ SERVICE_ROLE ĐƯỢC THỰC THI)
-- -------------------------------------------------------------------------

-- Thu hồi quyền thực thi công khai trên các hàm admin cũ nếu từng được mở
do $$
begin
  if to_regprocedure('public.admin_set_user_badge(uuid, text, boolean, boolean)') is not null then
    revoke all on function public.admin_set_user_badge(uuid, text, boolean, boolean) from public, anon, authenticated;
    grant execute on function public.admin_set_user_badge(uuid, text, boolean, boolean) to service_role;
  end if;
  if to_regprocedure('public.admin_set_user_ban(uuid, boolean, text, timestamp with time zone, text)') is not null then
    revoke all on function public.admin_set_user_ban(uuid, boolean, text, timestamp with time zone, text) from public, anon, authenticated;
    grant execute on function public.admin_set_user_ban(uuid, boolean, text, timestamp with time zone, text) to service_role;
  end if;
  if to_regprocedure('public.admin_set_user_hidden(uuid, boolean)') is not null then
    revoke all on function public.admin_set_user_hidden(uuid, boolean) from public, anon, authenticated;
    grant execute on function public.admin_set_user_hidden(uuid, boolean) to service_role;
  end if;
  if to_regprocedure('public.admin_set_user_role(uuid, text)') is not null then
    revoke all on function public.admin_set_user_role(uuid, text) from public, anon, authenticated;
    grant execute on function public.admin_set_user_role(uuid, text) to service_role;
  end if;
end $$;

-- 5a. Thống kê Dashboard Admin chỉ trong 1 truy vấn SQL (giảm độ trễ từ ~1500ms xuống <50ms)
create or replace function public.admin_get_dashboard_metrics()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total_users bigint := 0;
  v_verified_users bigint := 0;
  v_banned_users bigint := 0;
  v_hidden_users bigint := 0;
  v_locked_profiles bigint := 0;
  v_screen_capture_allowed bigint := 0;
  v_pending_oa bigint := 0;
  v_total_posts bigint := 0;
  v_total_comments bigint := 0;
  v_pending_violations bigint := 0;
  v_pending_badge_requests bigint := 0;
  v_resolved_reports bigint := 0;
  v_total_groups bigint := 0;
  v_total_music bigint := 0;
begin
  select
    count(*),
    count(*) filter (where is_verified = true),
    count(*) filter (where is_banned = true),
    count(*) filter (where is_hidden = true),
    count(*) filter (where is_profile_locked = true),
    count(*) filter (where allow_screen_capture = true),
    count(*) filter (where oa_pending_status = 'pending_approval')
  into
    v_total_users,
    v_verified_users,
    v_banned_users,
    v_hidden_users,
    v_locked_profiles,
    v_screen_capture_allowed,
    v_pending_oa
  from public.profiles;

  select count(*) into v_total_posts from public.posts;
  select count(*) into v_total_comments from public.comments;
  select count(*) into v_total_groups from public.conversations where is_group = true;
  select count(*) into v_total_music from public.music_tracks;

  select
    count(*) filter (
      where status = 'pending' and not (
        target_type = 'user' and (
          reporter_id = target_id
          or coalesce(reason, '') ~* '(yêu cầu|xét duyệt|tích|chụp|màn hình)'
        )
      )
    ),
    count(*) filter (
      where status = 'pending' and (
        target_type = 'user' and (
          reporter_id = target_id
          or coalesce(reason, '') ~* '(yêu cầu|xét duyệt|tích|chụp|màn hình)'
        )
      )
    ),
    count(*) filter (where status <> 'pending')
  into
    v_pending_violations,
    v_pending_badge_requests,
    v_resolved_reports
  from public.reports;

  return jsonb_build_object(
    'totalUsers', v_total_users,
    'verifiedUsers', v_verified_users,
    'bannedUsers', v_banned_users,
    'hiddenUsers', v_hidden_users,
    'lockedProfiles', v_locked_profiles,
    'screenCaptureAllowedUsers', v_screen_capture_allowed,
    'totalPosts', v_total_posts,
    'totalComments', v_total_comments,
    'pendingReports', v_pending_violations,
    'resolvedReports', v_resolved_reports,
    'pendingOaRequests', v_pending_oa,
    'pendingBadgeRequests', v_pending_badge_requests,
    'pendingRequests', v_pending_badge_requests + v_pending_oa,
    'totalGroups', v_total_groups,
    'totalMusicTracks', v_total_music
  );
end;
$$;

revoke all on function public.admin_get_dashboard_metrics() from public, anon, authenticated;
grant execute on function public.admin_get_dashboard_metrics() to service_role;

-- 5b. Cấp / Thu hồi quyền Chụp & Quay màn hình
create or replace function public.admin_set_screen_capture(
  p_user_id uuid,
  p_allowed boolean
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_allowed boolean := coalesce(p_allowed, false);
  v_row jsonb;
begin
  update public.profiles
  set
    allow_screen_capture = v_allowed,
    secure_screen_protection = not v_allowed,
    updated_at = timezone('utc'::text, now())
  where id = p_user_id;

  select to_jsonb(p) into v_row from public.profiles p where p.id = p_user_id;
  return v_row;
end;
$$;

revoke all on function public.admin_set_screen_capture(uuid, boolean) from public, anon, authenticated;
grant execute on function public.admin_set_screen_capture(uuid, boolean) to service_role;

-- 5c. Khóa / Mở khóa trang cá nhân từ Admin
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
  v_row jsonb;
begin
  update public.profiles
  set
    is_profile_locked = v_locked,
    profile_locked_at = case when v_locked then timezone('utc'::text, now()) else null end,
    allow_strangers_view = case when v_locked then false else allow_strangers_view end,
    updated_at = timezone('utc'::text, now())
  where id = p_user_id;

  select to_jsonb(p) into v_row from public.profiles p where p.id = p_user_id;
  return v_row;
end;
$$;

revoke all on function public.admin_set_user_profile_locked(uuid, boolean) from public, anon, authenticated;
grant execute on function public.admin_set_user_profile_locked(uuid, boolean) to service_role;

-- 5d. Xóa sạch dữ liệu người dùng theo thứ tự khóa ngoại an toàn
create or replace function public.admin_wipe_user_account(
  p_user_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted_profile_id uuid;
begin
  if p_user_id is null then
    return jsonb_build_object('success', false, 'error', 'Missing user_id');
  end if;

  -- 1. Phản ứng & bình luận
  delete from public.post_reactions
  where user_id = p_user_id
     or post_id in (select id from public.posts where author_id = p_user_id);

  if to_regclass('public.comment_reactions') is not null then
    delete from public.comment_reactions
    where user_id = p_user_id
       or comment_id in (
         select id from public.comments
         where user_id = p_user_id
            or post_id in (select id from public.posts where author_id = p_user_id)
       );
  end if;

  delete from public.comments
  where user_id = p_user_id
     or post_id in (select id from public.posts where author_id = p_user_id);

  -- 2. Bài viết
  delete from public.posts where author_id = p_user_id;

  -- 3. Tin nhắn & Hội thoại (cá nhân + rút khỏi nhóm + xóa nhóm do user tạo nếu cần)
  delete from public.messages
  where sender_id = p_user_id
     or conversation_id in (
       select id from public.conversations
       where coalesce(is_group, false) = false and (user_a = p_user_id or user_b = p_user_id)
     );

  update public.conversations
  set member_ids = member_ids - p_user_id::text
  where is_group = true
    and member_ids ? p_user_id::text;

  delete from public.messages
  where conversation_id in (
    select id from public.conversations
    where is_group = true
      and created_by = p_user_id
      and jsonb_array_length(coalesce(member_ids, '[]'::jsonb)) = 0
  );

  delete from public.conversations
  where (coalesce(is_group, false) = false and (user_a = p_user_id or user_b = p_user_id))
     or (is_group = true and created_by = p_user_id and jsonb_array_length(coalesce(member_ids, '[]'::jsonb)) = 0);

  update public.conversations set created_by = null where created_by = p_user_id;

  -- 4. Thông báo, báo cáo, chặn, bạn bè, theo dõi, ghi chú, nhạc cá nhân
  delete from public.notifications where recipient_id = p_user_id or actor_id = p_user_id;
  delete from public.reports where reporter_id = p_user_id or target_id = p_user_id;
  delete from public.user_blocks where blocker_id = p_user_id or blocked_id = p_user_id;

  if to_regclass('public.friendships') is not null then
    delete from public.friendships where sender_id = p_user_id or receiver_id = p_user_id;
  end if;
  if to_regclass('public.user_follows') is not null then
    delete from public.user_follows where follower_id = p_user_id or target_id = p_user_id;
  end if;
  if to_regclass('public.follows') is not null then
    delete from public.follows where follower_id = p_user_id or following_id = p_user_id;
  end if;
  if to_regclass('public.user_notes') is not null then
    delete from public.user_notes where user_id = p_user_id;
  end if;
  if to_regclass('public.story_reactions') is not null then
    delete from public.story_reactions where user_id = p_user_id;
  end if;
  if to_regclass('public.stories') is not null then
    delete from public.stories where user_id = p_user_id;
  end if;
  if to_regclass('public.music_tracks') is not null then
    delete from public.music_tracks where uploaded_by = p_user_id and is_system = false;
    update public.music_tracks set uploaded_by = null where uploaded_by = p_user_id;
  end if;

  -- 5. Xóa hồ sơ profiles
  delete from public.profiles where id = p_user_id returning id into v_deleted_profile_id;

  return jsonb_build_object(
    'success', true,
    'deleted_profile_id', v_deleted_profile_id
  );
end;
$$;

revoke all on function public.admin_wipe_user_account(uuid) from public, anon, authenticated;
grant execute on function public.admin_wipe_user_account(uuid) to service_role;

-- 5e. Phê duyệt / Từ chối hàng đợi xét duyệt tập trung (cập nhật đủ verification_badge + action_type notification)
create or replace function public.admin_review_badge_request(
  p_request_id uuid,
  p_action text,
  p_reason text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_action text := lower(trim(coalesce(p_action, 'approve')));
  v_profile public.profiles%rowtype;
  v_report public.reports%rowtype;
  v_pending jsonb;
  v_target_uid uuid;
  v_new_name text;
  v_new_username text;
  v_new_bio text;
  v_new_cat text;
  v_new_status text;
  v_reason_text text;
  v_msg text;
begin
  -- 1. Kiểm tra trường hợp OA đề xuất thay đổi thông tin (id = profile.id)
  select * into v_profile
  from public.profiles
  where id = p_request_id and oa_pending_status = 'pending_approval';

  if found then
    if v_action = 'approve' then
      v_pending := coalesce(v_profile.oa_pending_update, '{}'::jsonb);
      v_new_name := coalesce(nullif(trim(v_pending->>'display_name'), ''), v_profile.display_name);
      v_new_username := coalesce(nullif(trim(v_pending->>'username'), ''), v_profile.username);
      v_new_bio := case when v_pending ? 'bio' then v_pending->>'bio' else v_profile.bio end;
      v_new_cat := coalesce(nullif(trim(v_pending->>'oa_category'), ''), v_profile.oa_category);
      v_new_status := coalesce(nullif(trim(v_pending->>'oa_status'), ''), v_profile.oa_status);

      update public.profiles
      set
        display_name = v_new_name,
        username = v_new_username,
        bio = v_new_bio,
        oa_category = v_new_cat,
        oa_status = v_new_status,
        oa_pending_status = 'approved',
        oa_pending_update = null,
        updated_at = timezone('utc'::text, now())
      where id = v_profile.id;

      insert into public.notifications (recipient_id, actor_id, action_type, content)
      values (
        v_profile.id,
        v_profile.id,
        'system',
        format('🎉 Chúc mừng! Đề xuất thay đổi thông tin Official Account "%s" đã được phê duyệt!', v_new_name)
      );

      return jsonb_build_object(
        'success', true,
        'kind', 'oa_info_update',
        'target_user_id', v_profile.id,
        'display_name', v_new_name,
        'username', v_new_username,
        'message', format('Đã phê duyệt cập nhật thông tin Official Account "%s"!', v_new_name)
      );
    else
      v_reason_text := coalesce(nullif(trim(p_reason), ''), 'Thông tin không đạt tiêu chuẩn xét duyệt.');
      update public.profiles
      set
        oa_pending_status = 'rejected',
        oa_pending_update = null,
        updated_at = timezone('utc'::text, now())
      where id = v_profile.id;

      insert into public.notifications (recipient_id, actor_id, action_type, content)
      values (
        v_profile.id,
        v_profile.id,
        'system',
        format('⚠️ Đề xuất thay đổi thông tin OA chưa được phê duyệt. Lý do: %s', v_reason_text)
      );

      return jsonb_build_object(
        'success', true,
        'kind', 'oa_info_update_rejected',
        'target_user_id', v_profile.id,
        'message', 'Đã từ chối đề xuất cập nhật thông tin OA.'
      );
    end if;
  end if;

  -- 2. Kiểm tra yêu cầu trong bảng reports
  select * into v_report from public.reports where id = p_request_id;
  if not found then
    return jsonb_build_object('success', false, 'not_found', true, 'error', 'Không tìm thấy yêu cầu xét duyệt tương ứng.');
  end if;

  v_target_uid := coalesce(v_report.target_id, v_report.reporter_id);

  if v_action = 'approve' then
    if coalesce(v_report.reason, '') ~* '(chụp|quay màn hình|screen.?capture)' then
      update public.profiles
      set
        allow_screen_capture = true,
        secure_screen_protection = false,
        updated_at = timezone('utc'::text, now())
      where id = v_target_uid;

      v_msg := 'Đã phê duyệt quyền chụp & quay màn hình cho tài khoản!';
      insert into public.notifications (recipient_id, actor_id, action_type, content)
      values (v_target_uid, v_target_uid, 'system', '🔓 Tài khoản của bạn đã được cấp phép chụp và quay màn hình.');
    elsif coalesce(v_report.reason, '') ~* '(tích vàng|official|\boa\b)' then
      update public.profiles
      set
        is_oa = true,
        is_vip = true,
        is_verified = true,
        verification_badge = 'gold',
        account_type = 'oa',
        updated_at = timezone('utc'::text, now())
      where id = v_target_uid;

      v_msg := 'Đã phê duyệt và cấp Tích Vàng OA ⭐ cho người dùng thành công!';
      insert into public.notifications (recipient_id, actor_id, action_type, content)
      values (v_target_uid, v_target_uid, 'system', '⭐ Chúc mừng! Tài khoản của bạn đã được phê duyệt Tích Vàng Official Account!');
    else
      update public.profiles
      set
        is_verified = true,
        verification_badge = case when verification_badge in ('gold', 'dev', 'cyan', 'orange', 'green') then verification_badge else 'blue' end,
        updated_at = timezone('utc'::text, now())
      where id = v_target_uid;

      v_msg := 'Đã phê duyệt và cấp Tích Xanh ✓ cho người dùng thành công!';
      insert into public.notifications (recipient_id, actor_id, action_type, content)
      values (v_target_uid, v_target_uid, 'system', '✓ Chúc mừng! Tài khoản của bạn đã được phê duyệt huy hiệu Tích Xanh chính thức!');
    end if;

    update public.reports set status = 'reviewed' where id = p_request_id;

    return jsonb_build_object(
      'success', true,
      'kind', 'badge_approved',
      'target_user_id', v_target_uid,
      'message', v_msg
    );
  else
    v_reason_text := coalesce(nullif(trim(p_reason), ''), 'Chưa đáp ứng đủ tiêu chuẩn cộng đồng.');
    update public.reports set status = 'dismissed' where id = p_request_id;

    insert into public.notifications (recipient_id, actor_id, action_type, content)
    values (
      v_target_uid,
      v_target_uid,
      'system',
      format('⚠️ Yêu cầu xét duyệt của bạn chưa được phê duyệt. Lý do: %s', v_reason_text)
    );

    return jsonb_build_object(
      'success', true,
      'kind', 'badge_rejected',
      'target_user_id', v_target_uid,
      'message', 'Đã từ chối yêu cầu xét duyệt.'
    );
  end if;
end;
$$;

revoke all on function public.admin_review_badge_request(uuid, text, text) from public, anon, authenticated;
grant execute on function public.admin_review_badge_request(uuid, text, text) to service_role;

-- 5f. Dọn phản ứng spam & đồng bộ likes_count trong 1 giao dịch SQL (loại bỏ vòng lặp N+1)
create or replace function public.admin_clean_spam_reactions()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_scanned bigint := 0;
  v_cleaned bigint := 0;
  v_synced bigint := 0;
begin
  select count(*) into v_scanned from public.post_reactions;

  delete from public.post_reactions r
  where not exists (select 1 from public.posts p where p.id = r.post_id)
     or exists (select 1 from public.profiles u where u.id = r.user_id and u.is_banned = true);
  get diagnostics v_cleaned = row_count;

  with counts as (
    select post_id, count(*)::integer as cnt
    from public.post_reactions
    group by post_id
  )
  update public.posts p
  set likes_count = coalesce(c.cnt, 0)
  from counts c
  where p.id = c.post_id
    and p.likes_count is distinct from coalesce(c.cnt, 0);
  get diagnostics v_synced = row_count;

  update public.posts p
  set likes_count = 0
  where p.likes_count <> 0
    and not exists (select 1 from public.post_reactions r where r.post_id = p.id);

  return jsonb_build_object(
    'scannedReactions', v_scanned,
    'duplicatesCleaned', v_cleaned,
    'postsSynchronized', v_synced
  );
end;
$$;

revoke all on function public.admin_clean_spam_reactions() from public, anon, authenticated;
grant execute on function public.admin_clean_spam_reactions() to service_role;

-- 5g. Xóa bài viết / bình luận / nhóm từ Admin không bị vướng RLS
create or replace function public.admin_delete_post(p_post_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_media text[];
begin
  select media_urls into v_media from public.posts where id = p_post_id;
  if not found then
    return jsonb_build_object('success', false, 'not_found', true);
  end if;

  delete from public.post_reactions where post_id = p_post_id;
  if to_regclass('public.comment_reactions') is not null then
    delete from public.comment_reactions
    where comment_id in (select id from public.comments where post_id = p_post_id);
  end if;
  delete from public.comments where post_id = p_post_id;
  delete from public.reports where target_type = 'post' and target_id = p_post_id;
  delete from public.posts where id = p_post_id;

  return jsonb_build_object('success', true, 'media_urls', coalesce(to_jsonb(v_media), '[]'::jsonb));
end;
$$;

revoke all on function public.admin_delete_post(uuid) from public, anon, authenticated;
grant execute on function public.admin_delete_post(uuid) to service_role;

create or replace function public.admin_delete_comment(p_comment_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if to_regclass('public.comment_reactions') is not null then
    delete from public.comment_reactions where comment_id = p_comment_id;
  end if;
  delete from public.reports where target_type = 'comment' and target_id = p_comment_id;
  delete from public.comments where id = p_comment_id;
  return jsonb_build_object('success', true);
end;
$$;

revoke all on function public.admin_delete_comment(uuid) from public, anon, authenticated;
grant execute on function public.admin_delete_comment(uuid) to service_role;

create or replace function public.admin_delete_group(p_group_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.messages where conversation_id = p_group_id;
  delete from public.conversations where id = p_group_id;
  return jsonb_build_object('success', true);
end;
$$;

revoke all on function public.admin_delete_group(uuid) from public, anon, authenticated;
grant execute on function public.admin_delete_group(uuid) to service_role;
