-- ============================================================
-- jnyxjg · 模特资料管理  建库脚本（Supabase / PostgreSQL）
-- 用法：Supabase 控制台 → 左侧 SQL Editor → New query → 整段粘贴 → Run
-- 说明：脚本可重复执行（全部使用 if not exists / create or replace / drop policy if exists）
-- ============================================================

-- ---------- 0. 基础扩展 ----------
create extension if not exists pgcrypto;

-- ============================================================
-- 1. 账号与角色
-- ============================================================
create table if not exists public.profiles (
  id           uuid primary key references auth.users(id) on delete cascade,
  email        text,
  display_name text,
  role         text not null default 'pending' check (role in ('pending','viewer','admin')),
  active       boolean not null default true,
  created_at   timestamptz not null default now()
);

-- 新注册用户自动建档：默认 pending（未开通，看不到任何资料）
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.profiles (id, email, display_name, role)
  values (new.id, new.email, split_part(coalesce(new.email,''),'@',1), 'pending')
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_user();

-- 权限判定函数
create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'admin' and p.active
  );
$$;

create or replace function public.can_read()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.active and p.role in ('admin','viewer')
  );
$$;

-- ============================================================
-- 2. 模特资料主表
-- ============================================================
create table if not exists public.models (
  id                 uuid primary key default gen_random_uuid(),
  code               text,
  name               text not null,
  height             numeric(5,1),
  weight             numeric(5,1),
  education          text,
  blood_type         text,
  interests          text[] not null default '{}',
  hometown           text,
  residence          text,
  eye_color          text,
  eyelid             text,
  hair_color         text,
  genetic_disease    boolean,
  genetic_note       text,
  infectious_disease boolean,
  infectious_note    text,
  has_medical_report boolean,
  medical_report_path text,
  smoking            boolean,
  drinking           boolean,
  accept_relocate    text check (accept_relocate in ('接受','不接受','可商议')),
  accept_abroad      text check (accept_abroad in ('接受','不接受','可商议')),
  note               text,
  custom             jsonb not null default '{}'::jsonb,
  created_by         uuid references auth.users(id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

create index if not exists models_updated_idx on public.models (updated_at desc);
create index if not exists models_name_idx on public.models (name);

-- 照片表（文件存放在私有 bucket，表里存路径）
create table if not exists public.model_photos (
  id         uuid primary key default gen_random_uuid(),
  model_id   uuid not null references public.models(id) on delete cascade,
  path       text not null,
  sort       int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists model_photos_model_idx on public.model_photos (model_id);

-- 自定义字段定义表
create table if not exists public.custom_fields (
  id           uuid primary key default gen_random_uuid(),
  key          text unique not null,
  label        text not null,
  type         text not null check (type in ('text','textarea','number','select','multiselect','boolean','date')),
  options      jsonb not null default '[]'::jsonb,
  required     boolean not null default false,
  show_in_list boolean not null default true,
  sort_order   int not null default 0,
  created_at   timestamptz not null default now()
);

-- 操作日志
create table if not exists public.audit_logs (
  id          bigserial primary key,
  actor       uuid,
  actor_email text,
  action      text,
  target      text,
  detail      jsonb,
  created_at  timestamptz not null default now()
);

-- updated_at 自动维护
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists models_touch on public.models;
create trigger models_touch before update on public.models
for each row execute function public.touch_updated_at();

-- ============================================================
-- 3. 行级安全（RLS）：访客只读，管理员可写，未开通账号零访问
-- ============================================================
alter table public.profiles      enable row level security;
alter table public.models        enable row level security;
alter table public.model_photos  enable row level security;
alter table public.custom_fields enable row level security;
alter table public.audit_logs    enable row level security;

-- profiles
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated using (id = auth.uid() or public.is_admin());

drop policy if exists profiles_admin_update on public.profiles;
create policy profiles_admin_update on public.profiles
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- models
drop policy if exists models_select on public.models;
create policy models_select on public.models
  for select to authenticated using (public.can_read());

drop policy if exists models_admin_write on public.models;
create policy models_admin_write on public.models
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- model_photos
drop policy if exists photos_select on public.model_photos;
create policy photos_select on public.model_photos
  for select to authenticated using (public.can_read());

drop policy if exists photos_admin_write on public.model_photos;
create policy photos_admin_write on public.model_photos
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- custom_fields
drop policy if exists fields_select on public.custom_fields;
create policy fields_select on public.custom_fields
  for select to authenticated using (public.can_read());

drop policy if exists fields_admin_write on public.custom_fields;
create policy fields_admin_write on public.custom_fields
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- audit_logs
drop policy if exists logs_admin_read on public.audit_logs;
create policy logs_admin_read on public.audit_logs
  for select to authenticated using (public.is_admin());

drop policy if exists logs_admin_insert on public.audit_logs;
create policy logs_admin_insert on public.audit_logs
  for insert to authenticated with check (public.is_admin());

-- ============================================================
-- 4. 表权限（Data API）
-- ============================================================
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.models        to authenticated;
grant select, insert, update, delete on public.model_photos  to authenticated;
grant select, insert, update, delete on public.custom_fields to authenticated;
grant select, update                 on public.profiles      to authenticated;
grant select, insert                 on public.audit_logs    to authenticated;
grant usage, select on all sequences in schema public to authenticated;

-- ============================================================
-- 5. 私有存储桶（照片 / 体检报告）
-- ============================================================
insert into storage.buckets (id, name, public)
values ('model-photos','model-photos', false)
on conflict (id) do nothing;

insert into storage.buckets (id, name, public)
values ('model-reports','model-reports', false)
on conflict (id) do nothing;

drop policy if exists storage_model_read on storage.objects;
create policy storage_model_read on storage.objects
  for select to authenticated
  using (bucket_id in ('model-photos','model-reports') and public.can_read());

drop policy if exists storage_model_insert on storage.objects;
create policy storage_model_insert on storage.objects
  for insert to authenticated
  with check (bucket_id in ('model-photos','model-reports') and public.is_admin());

drop policy if exists storage_model_update on storage.objects;
create policy storage_model_update on storage.objects
  for update to authenticated
  using (bucket_id in ('model-photos','model-reports') and public.is_admin());

drop policy if exists storage_model_delete on storage.objects;
create policy storage_model_delete on storage.objects
  for delete to authenticated
  using (bucket_id in ('model-photos','model-reports') and public.is_admin());

-- ============================================================
-- 6. 实时推送（跨设备自动刷新）
-- ============================================================
do $$
begin
  begin
    alter publication supabase_realtime add table public.models;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.model_photos;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.custom_fields;
  exception when duplicate_object then null;
  end;
end $$;

-- ============================================================
-- 7. 示例自定义字段
-- ============================================================
insert into public.custom_fields (key, label, type, options, required, show_in_list, sort_order)
values
  ('language','语言能力','multiselect','["普通话","英语","粤语","日语","韩语","其他"]'::jsonb, false, true, 10),
  ('shoot_experience','拍摄经验','select','["无经验","1年以内","1-3年","3年以上"]'::jsonb, false, true, 20)
on conflict (key) do nothing;

-- ============================================================
-- 8. 把某个账号设为管理员（首次部署必做一次）
--    注册账号后，把下面的邮箱换成你自己的，然后运行这一句：
-- ============================================================
-- update public.profiles set role = 'admin', active = true where email = '你的邮箱@example.com';

-- 查看所有账号：
-- select email, role, active, created_at from public.profiles order by created_at;
