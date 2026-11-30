-- Recent Calls needs evidence of speech, without reading the transcript bodies.
create function public.recorded_call_sessions(p_workspace uuid, p_viewer uuid, p_sessions text[])
returns table(session_id text, capture_id uuid, last_speech_at timestamptz, ended_at timestamptz)
language sql stable security invoker set search_path = ''
as $$
  with allowed as (
    select s.session_id, s.capture_id
    from public.meet_capture_subscribers s
    where s.workspace_id = p_workspace and s.owner_id = p_viewer
      and s.session_id = any(p_sessions)
    union
    select b.session_id, b.id
    from public.meet_capture_access a
    join public.meet_bots b on b.workspace_id = a.workspace_id and b.id = a.capture_id
    where a.workspace_id = p_workspace and a.user_id = p_viewer and a.revoked_at is null
      and b.session_id = any(p_sessions)
  )
  select allowed.session_id, b.id, speech.created_at, b.ended_at
  from allowed
  join public.meet_bots b on b.workspace_id = p_workspace and b.id = allowed.capture_id
  cross join lateral (
    select u.created_at from public.meet_utterances u
    where u.workspace_id = b.workspace_id and u.session_id = b.session_id and u.bot_id = b.bot_id
      and length(trim(u.text)) > 0
    order by u.created_at desc limit 1
  ) speech
$$;
revoke all on function public.recorded_call_sessions(uuid, uuid, text[]) from public, anon, authenticated;
grant execute on function public.recorded_call_sessions(uuid, uuid, text[]) to service_role;
