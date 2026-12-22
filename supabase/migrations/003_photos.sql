-- Recipe photos uploaded from a phone or computer.
--
-- Files live in a private Storage bucket at <owner user id>/<random>.jpg.
-- recipes.image_path points at the file. Anyone who can see a recipe
-- (per the recipes table's own rules) can see its photo; only the person
-- who uploaded a file can add or delete files in their folder.

alter table public.recipes add column if not exists image_path text
  check (image_path is null or length(image_path) <= 300);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('recipe-photos', 'recipe-photos', false, 2097152, array['image/jpeg', 'image/webp'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "recipe photos: read if recipe visible" on storage.objects;
create policy "recipe photos: read if recipe visible" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'recipe-photos'
    and public.is_approved()
    and (
      (storage.foldername(name))[1] = (select auth.uid())::text
      -- recipes RLS applies inside this subquery, so this only matches
      -- recipes the reader is allowed to see.
      or exists (select 1 from public.recipes r where r.image_path = storage.objects.name)
    )
  );

drop policy if exists "recipe photos: upload to own folder" on storage.objects;
create policy "recipe photos: upload to own folder" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'recipe-photos'
    and public.is_approved()
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "recipe photos: delete own" on storage.objects;
create policy "recipe photos: delete own" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'recipe-photos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
