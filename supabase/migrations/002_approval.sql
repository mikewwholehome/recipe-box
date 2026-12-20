-- Approval for new accounts.
-- Anyone can sign up, but a new account can't see or change anything until
-- an admin approves it from the Friends page. Run after 001_init.sql.
-- The project owner is made the first admin at the end of this file.

alter table public.profiles
  add column approved boolean not null default false,
  add column is_admin boolean not null default false;

-- People may change only their display name, never their own approval.
revoke update on public.profiles from authenticated;
grant update (display_name) on public.profiles to authenticated;

create or replace function public.is_approved()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select approved from public.profiles where id = auth.uid()), false);
$$;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select is_admin and approved from public.profiles where id = auth.uid()), false);
$$;

-- ------------------------------------------------- rules now need approval
drop policy "profiles_select" on public.profiles;
create policy "profiles_select" on public.profiles for select to authenticated
  using (id = auth.uid() or (public.is_approved() and public.shares_group_with(id)));

drop policy "groups_select" on public.groups;
drop policy "groups_insert" on public.groups;
drop policy "groups_update" on public.groups;
drop policy "groups_delete" on public.groups;
create policy "groups_select" on public.groups for select to authenticated
  using (public.is_approved() and (owner_id = auth.uid() or public.is_group_member(id)));
create policy "groups_insert" on public.groups for insert to authenticated
  with check (public.is_approved() and owner_id = auth.uid());
create policy "groups_update" on public.groups for update to authenticated
  using (public.is_approved() and owner_id = auth.uid())
  with check (owner_id = auth.uid());
create policy "groups_delete" on public.groups for delete to authenticated
  using (public.is_approved() and owner_id = auth.uid());

drop policy "members_select" on public.group_members;
drop policy "members_delete" on public.group_members;
create policy "members_select" on public.group_members for select to authenticated
  using (public.is_approved() and public.is_group_member(group_id));
create policy "members_delete" on public.group_members for delete to authenticated
  using (
    public.is_approved() and (
      (user_id = auth.uid() and role <> 'owner')
      or exists (select 1 from public.groups g where g.id = group_id and g.owner_id = auth.uid())
    )
  );

drop policy "recipes_select" on public.recipes;
drop policy "recipes_insert" on public.recipes;
drop policy "recipes_update" on public.recipes;
drop policy "recipes_delete" on public.recipes;
create policy "recipes_select" on public.recipes for select to authenticated
  using (
    public.is_approved() and (
      owner_id = auth.uid()
      or (group_id is not null and public.is_group_member(group_id))
    )
  );
create policy "recipes_insert" on public.recipes for insert to authenticated
  with check (
    public.is_approved() and owner_id = auth.uid()
    and (group_id is null or public.is_group_member(group_id))
  );
create policy "recipes_update" on public.recipes for update to authenticated
  using (public.is_approved() and owner_id = auth.uid())
  with check (
    owner_id = auth.uid()
    and (group_id is null or public.is_group_member(group_id))
  );
create policy "recipes_delete" on public.recipes for delete to authenticated
  using (public.is_approved() and owner_id = auth.uid());

-- -------------------------------------------------------- admin functions
-- Accounts waiting for approval, with their email, for admins only.
create or replace function public.list_pending_users()
returns table (id uuid, display_name text, email text, created_at timestamptz)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Only an admin can do that';
  end if;
  return query
    select p.id, p.display_name, u.email::text, p.created_at
    from public.profiles p
    join auth.users u on u.id = p.id
    where not p.approved
    order by p.created_at;
end;
$$;

create or replace function public.approve_user(uid uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Only an admin can do that';
  end if;
  update public.profiles set approved = true where id = uid;
end;
$$;

-- Turn away a pending sign-up: deletes the account. They could sign up
-- again later, and would be pending again.
create or replace function public.reject_user(uid uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Only an admin can do that';
  end if;
  if exists (select 1 from public.profiles where id = uid and (approved or is_admin)) then
    raise exception 'Only accounts still waiting for approval can be turned away';
  end if;
  delete from auth.users where id = uid;
end;
$$;

revoke execute on function
  public.is_approved(), public.is_admin(), public.list_pending_users(),
  public.approve_user(uuid), public.reject_user(uuid)
  from public, anon;
grant execute on function
  public.is_approved(), public.is_admin(), public.list_pending_users(),
  public.approve_user(uuid), public.reject_user(uuid)
  to authenticated;

-- The project owner: the first account created becomes the approved admin.
update public.profiles set approved = true, is_admin = true
where id = (select id from auth.users order by created_at limit 1);
