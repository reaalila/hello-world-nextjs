-- Run only against a fresh, disposable local PostgreSQL cluster.
\if :{?sidequest_isolated_fixture}
\else
\quit 3
\endif
\set ON_ERROR_STOP on

create role anon;
create role authenticated;
create role service_role;
create table public.sidequests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null, user_request text not null, title text not null,
  generated_guide text not null, is_published boolean not null, photo jsonb
);
create table public.sidequest_generation_prompts (
  sidequest_id uuid references public.sidequests(id), user_id uuid, prompt text,
  model_name text check (model_name <> 'reject-metadata')
);
create table public.generation_requests (
  id int primary key, mix_id int, requester_id uuid, user_request text,
  request_constraints jsonb, status text
);
create table public.prompt_chain_runs (id int primary key, request_id int, mix_id int, status text);
create table public.llm_responses (
  id int primary key, chain_run_id int, user_prompt text, model_identifier text, status text
);
create table public.generated_outputs (
  id uuid primary key, chain_run_id int, response_id int,
  sidequest_id uuid unique references public.sidequests(id)
);

grant select, insert on public.sidequests, public.sidequest_generation_prompts to service_role;
grant select on public.generation_requests, public.prompt_chain_runs, public.llm_responses, public.generated_outputs to service_role;
grant update (sidequest_id) on public.generated_outputs to service_role;

\ir ../supabase/consumer-candidate-save-with-cover.sql

insert into public.generation_requests values
  (1, 1, '00000000-0000-0000-0000-000000000001', 'Fixture request', '{"mode":"consumer_active_mix"}', 'partially_succeeded'),
  (2, 2, '00000000-0000-0000-0000-000000000001', 'Admin request', '{"mode":"draft_mix"}', 'succeeded');
insert into public.prompt_chain_runs values (1, 1, 1, 'succeeded'), (2, 1, 1, 'succeeded'), (3, 2, 2, 'succeeded');
insert into public.llm_responses values
  (1, 1, 'Exact refined prompt', 'fixture-model', 'accepted'),
  (2, 2, 'Invalid metadata prompt', 'reject-metadata', 'accepted'),
  (3, 3, 'Admin prompt', 'fixture-model', 'accepted');
insert into public.generated_outputs values
  ('00000000-0000-0000-0000-000000000011', 1, 1, null),
  ('00000000-0000-0000-0000-000000000012', 2, 2, null),
  ('00000000-0000-0000-0000-000000000013', 3, 3, null);

do $$
begin
  if has_function_privilege('authenticated', 'public.save_consumer_sidequest_candidate_with_cover(uuid,uuid,text,text,jsonb)', 'execute')
    or has_function_privilege('anon', 'public.save_consumer_sidequest_candidate_with_cover(uuid,uuid,text,text,jsonb)', 'execute') then
    raise exception 'Candidate save is callable without its server role';
  end if;
end;
$$;

set role service_role;
do $$
declare
  chosen constant uuid := '00000000-0000-0000-0000-000000000011';
  actor constant uuid := '00000000-0000-0000-0000-000000000001';
  other_actor constant uuid := '00000000-0000-0000-0000-000000000002';
  rollback_output constant uuid := '00000000-0000-0000-0000-000000000012';
  admin_output constant uuid := '00000000-0000-0000-0000-000000000013';
  valid_cover constant jsonb := '{"place":"Example Place","url":"https://upload.wikimedia.org/example.jpg","credit":"Example Photographer","license":"CC BY-SA 4.0","sourceUrl":"https://commons.wikimedia.org/wiki/File:Example.jpg"}'::jsonb;
  saved record;
  retried record;
begin
  begin
    perform public.save_consumer_sidequest_candidate_with_cover(chosen, other_actor, 'Wrong actor', 'Wrong guide', valid_cover);
    raise exception 'Cross-user save unexpectedly succeeded';
  exception when no_data_found then null;
  end;
  begin
    perform public.save_consumer_sidequest_candidate_with_cover(admin_output, actor, 'Wrong mode', 'Wrong guide', valid_cover);
    raise exception 'An Admin preview output was eligible';
  exception when no_data_found then null;
  end;
  begin
    perform public.save_consumer_sidequest_candidate_with_cover(rollback_output, actor, 'Roll back', 'Roll back', valid_cover);
    raise exception 'Invalid prompt metadata unexpectedly succeeded';
  exception when check_violation then null;
  end;
  begin
    perform public.save_consumer_sidequest_candidate_with_cover(chosen, actor, 'No cover', 'No cover', null);
    raise exception 'Candidate without a cover unexpectedly saved';
  exception when invalid_parameter_value then null;
  end;
  if exists (select from public.sidequests) or exists (select from public.generated_outputs where sidequest_id is not null) then
    raise exception 'A failed save left a SideQuest or output link';
  end if;

  select * into saved from public.save_consumer_sidequest_candidate_with_cover(chosen, actor, 'Edited title', 'Edited guide', valid_cover);
  select * into retried from public.save_consumer_sidequest_candidate_with_cover(chosen, actor, 'Retry title', 'Retry guide', null);
  if saved.sidequest_id is null or saved.sidequest_id is distinct from retried.sidequest_id
    or retried.title is distinct from 'Edited title' or retried.guide is distinct from 'Edited guide'
    or retried.is_published is distinct from false
    or saved.photo is distinct from valid_cover or retried.photo is distinct from valid_cover
    or (select count(*) from public.sidequests) <> 1
    or (select count(*) from public.generated_outputs where sidequest_id = saved.sidequest_id) <> 1
    or (select count(*) from public.sidequest_generation_prompts where sidequest_id = saved.sidequest_id
      and user_id = actor and prompt = 'Exact refined prompt' and model_name = 'fixture-model') <> 1 then
    raise exception 'Candidate transaction failed to preserve the selected draft or metadata';
  end if;
end;
$$;
