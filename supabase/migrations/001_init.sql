-- Recipe Box: database schema and access rules.
-- Paste this whole file into Supabase > SQL Editor > New query, then Run.
--
-- Sharing model
--   * Every recipe has one owner. Only the owner can edit or delete it.
--   * A recipe can be private (group_id is null) or shared with a group.
--   * Members of a group can read every recipe shared with that group, and
--     can copy one into their own collection (a new row they own).
--   * People join a group with its invite code (see join_group below).

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- profiles
create table public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  display_name text not null default '',
  created_at   timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, display_name)
  values (
    new.id,
    coalesce(
      new.raw_user_meta_data ->> 'full_name',
      new.raw_user_meta_data ->> 'name',
      split_part(new.email, '@', 1),
      ''
    )
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ------------------------------------------------------------------ groups
create table public.groups (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 80),
  owner_id    uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  invite_code text not null unique default encode(gen_random_bytes(9), 'hex'),
  created_at  timestamptz not null default now()
);

create table public.group_members (
  group_id  uuid not null references public.groups (id) on delete cascade,
  user_id   uuid not null references public.profiles (id) on delete cascade,
  role      text not null default 'member' check (role in ('owner', 'member')),
  joined_at timestamptz not null default now(),
  primary key (group_id, user_id)
);

create index group_members_user_idx on public.group_members (user_id);

-- The group's creator becomes its first member.
create or replace function public.handle_new_group()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.group_members (group_id, user_id, role)
  values (new.id, new.owner_id, 'owner')
  on conflict do nothing;
  return new;
end;
$$;

create trigger on_group_created
  after insert on public.groups
  for each row execute function public.handle_new_group();

-- Helpers used by the access rules. SECURITY DEFINER so the rules on
-- group_members don't recurse into themselves.
create or replace function public.is_group_member(gid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.group_members
    where group_id = gid and user_id = auth.uid()
  );
$$;

create or replace function public.shares_group_with(other uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.group_members a
    join public.group_members b on a.group_id = b.group_id
    where a.user_id = auth.uid() and b.user_id = other
  );
$$;

-- Join a group by its invite code. Returns the group's id.
create or replace function public.join_group(code text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  gid uuid;
begin
  if auth.uid() is null then
    raise exception 'Sign in first';
  end if;
  select id into gid from public.groups where invite_code = trim(code);
  if gid is null then
    raise exception 'That invite link is not valid';
  end if;
  insert into public.group_members (group_id, user_id, role)
  values (gid, auth.uid(), 'member')
  on conflict do nothing;
  return gid;
end;
$$;

-- Group owner can replace the invite code (old links stop working).
create or replace function public.reset_invite_code(gid uuid)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  new_code text := encode(gen_random_bytes(9), 'hex');
begin
  update public.groups set invite_code = new_code
  where id = gid and owner_id = auth.uid();
  if not found then
    raise exception 'Only the group owner can do that';
  end if;
  return new_code;
end;
$$;

-- ----------------------------------------------------------------- recipes
create table public.recipes (
  id           uuid primary key default gen_random_uuid(),
  owner_id     uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  group_id     uuid references public.groups (id) on delete set null,
  title        text not null check (char_length(title) between 1 and 300),
  description  text not null default '',
  image_url    text not null default '',
  source_url   text not null default '',
  servings     text not null default '',
  prep_time    text not null default '',
  cook_time    text not null default '',
  total_time   text not null default '',
  -- Arrays of strings. A line starting with "# " is a section heading.
  ingredients  jsonb not null default '[]'::jsonb check (jsonb_typeof(ingredients) = 'array'),
  instructions jsonb not null default '[]'::jsonb check (jsonb_typeof(instructions) = 'array'),
  notes        text not null default '',
  copied_from  uuid references public.recipes (id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index recipes_owner_idx on public.recipes (owner_id);
create index recipes_group_idx on public.recipes (group_id);

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger recipes_touch
  before update on public.recipes
  for each row execute function public.touch_updated_at();

-- ------------------------------------------------------------ access rules
alter table public.profiles      enable row level security;
alter table public.groups        enable row level security;
alter table public.group_members enable row level security;
alter table public.recipes       enable row level security;

-- profiles: see yourself and people you share a group with; edit yourself.
create policy "profiles_select" on public.profiles for select to authenticated
  using (id = auth.uid() or public.shares_group_with(id));
create policy "profiles_update" on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- groups: members can see; anyone signed in can create; owner manages.
create policy "groups_select" on public.groups for select to authenticated
  using (owner_id = auth.uid() or public.is_group_member(id));
create policy "groups_insert" on public.groups for insert to authenticated
  with check (owner_id = auth.uid());
create policy "groups_update" on public.groups for update to authenticated
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy "groups_delete" on public.groups for delete to authenticated
  using (owner_id = auth.uid());

-- group_members: members see the member list. Joining only happens through
-- join_group(). You can leave; the owner can remove people.
create policy "members_select" on public.group_members for select to authenticated
  using (public.is_group_member(group_id));
create policy "members_delete" on public.group_members for delete to authenticated
  using (
    (user_id = auth.uid() and role <> 'owner')
    or exists (select 1 from public.groups g where g.id = group_id and g.owner_id = auth.uid())
  );

-- recipes: read your own and your groups'; only the owner can change them.
create policy "recipes_select" on public.recipes for select to authenticated
  using (
    owner_id = auth.uid()
    or (group_id is not null and public.is_group_member(group_id))
  );
create policy "recipes_insert" on public.recipes for insert to authenticated
  with check (
    owner_id = auth.uid()
    and (group_id is null or public.is_group_member(group_id))
  );
create policy "recipes_update" on public.recipes for update to authenticated
  using (owner_id = auth.uid())
  with check (
    owner_id = auth.uid()
    and (group_id is null or public.is_group_member(group_id))
  );
create policy "recipes_delete" on public.recipes for delete to authenticated
  using (owner_id = auth.uid());

-- Table privileges. Newer Supabase projects grant nothing by default, so
-- give signed-in users only what the app uses (the rules above still
-- decide which rows). Signed-out visitors get nothing. No TRUNCATE, which
-- would skip the row rules.
revoke all on public.profiles, public.groups, public.group_members, public.recipes from authenticated, anon;
grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.groups to authenticated;
grant select, delete on public.group_members to authenticated;
grant select, insert, update, delete on public.recipes to authenticated;
grant all on public.profiles, public.groups, public.group_members, public.recipes to service_role;
revoke execute on function public.join_group(text), public.reset_invite_code(uuid) from anon, public;
grant execute on function public.join_group(text), public.reset_invite_code(uuid) to authenticated;

-- Trigger functions are not callable directly; helpers only by signed-in users.
alter function public.touch_updated_at() set search_path = public;
revoke execute on function public.handle_new_user(), public.handle_new_group() from public, anon, authenticated;
revoke execute on function public.is_group_member(uuid), public.shares_group_with(uuid) from public, anon;
grant execute on function public.is_group_member(uuid), public.shares_group_with(uuid) to authenticated;
