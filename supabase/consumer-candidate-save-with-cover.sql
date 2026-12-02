-- Review before applying to an isolated database with the Week 8 schema.
-- This installs a cover-aware service-role RPC alongside the existing RPC. The Consumer authenticates the actor
-- and validates the edited guide before calling it. The transaction rechecks
-- ownership, execution eligibility, and the link under a row lock.
begin;

create or replace function public.save_consumer_sidequest_candidate_with_cover(
  candidate_id uuid, actor_id uuid, edited_title text, edited_guide text, cover_photo jsonb
) returns table (sidequest_id uuid, title text, guide text, is_published boolean, photo jsonb)
language plpgsql security invoker set search_path = '' as $$
declare
  candidate record;
  saved public.sidequests%rowtype;
begin
  if actor_id is null or edited_title is null or edited_guide is null
    or pg_catalog.char_length(pg_catalog.btrim(edited_title)) not between 1 and 200
    or pg_catalog.char_length(pg_catalog.btrim(edited_guide)) not between 1 and 60000 then
    raise exception using errcode = '22023', message = 'Invalid candidate edit';
  end if;

  select o.sidequest_id as linked_sidequest, r.user_request, a.user_prompt, a.model_identifier
    into candidate
    from public.generated_outputs o
    join public.prompt_chain_runs c on c.id = o.chain_run_id
    join public.generation_requests r on r.id = c.request_id and r.mix_id = c.mix_id
    join public.llm_responses a on a.id = o.response_id and a.chain_run_id = c.id
    where o.id = candidate_id and r.requester_id = actor_id
      and r.request_constraints->>'mode' = 'consumer_active_mix'
      and r.status in ('succeeded', 'partially_succeeded')
      and c.status = 'succeeded' and a.status = 'accepted'
    for update of o;

  if not found then
    raise exception using errcode = 'P0002', message = 'Candidate unavailable';
  end if;

  if candidate.linked_sidequest is not null then
    select s.* into strict saved from public.sidequests s
      where s.id = candidate.linked_sidequest and s.user_id = actor_id;
  else
    if pg_catalog.jsonb_typeof(cover_photo) is distinct from 'object'
      or exists (
        select 1 from unnest(array['place', 'url', 'credit', 'license', 'sourceUrl']) as keys(field)
        where pg_catalog.jsonb_typeof(cover_photo->keys.field) is distinct from 'string'
          or pg_catalog.btrim(cover_photo->>keys.field) = ''
      )
      or cover_photo->>'url' !~ '^https://(upload|thumb)\.wikimedia\.org/'
      or cover_photo->>'sourceUrl' !~ '^https://commons\.wikimedia\.org/wiki/'
      or pg_catalog.lower(pg_catalog.btrim(cover_photo->>'credit')) = 'unknown photographer'
    then
      raise exception using errcode = '22023', message = 'An attributed Wikimedia cover photo is required';
    end if;

    insert into public.sidequests (user_id, user_request, title, generated_guide, is_published, photo)
      values (actor_id, candidate.user_request, pg_catalog.btrim(edited_title), pg_catalog.btrim(edited_guide), false, cover_photo)
      returning * into saved;

    if saved.is_published is distinct from false or saved.photo is distinct from cover_photo then
      raise exception 'Candidate saves must be unpublished with their cover';
    end if;

    insert into public.sidequest_generation_prompts (sidequest_id, user_id, prompt, model_name)
      values (saved.id, actor_id, candidate.user_prompt, candidate.model_identifier);
    update public.generated_outputs o set sidequest_id = saved.id
      where o.id = candidate_id and o.sidequest_id is null;
    if not found then
      raise exception 'Candidate link was not saved';
    end if;
  end if;

  return query select saved.id, saved.title::text, saved.generated_guide::text, saved.is_published, saved.photo::jsonb;
end;
$$;

revoke execute on function public.save_consumer_sidequest_candidate_with_cover(uuid,uuid,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.save_consumer_sidequest_candidate_with_cover(uuid,uuid,text,text,jsonb) to service_role;
commit;
