-- 在已迁移的测试库执行。全部测试事件和投影在同一事务回滚。
BEGIN;
SET LOCAL ROLE service_role;
DO $test$
DECLARE
  corp constant text := 'qa-cohort-first-contact';
  instant constant timestamptz := '2026-05-02 00:00:00+08';
  result jsonb;
  row_counts record;
  response_time timestamptz;
  all_counts record;
BEGIN
  result := public.check_and_record_first_engaged(corp,'session-live','live-message',instant,
    'account','经理','同批组','unknown','live');
  IF result <> '{"message_recorded":true,"engaged":true}'::jsonb THEN
    RAISE EXCEPTION 'unexpected inbound receipt %', result;
  END IF;
  -- RPC 重放及旧版本应用的额外补记都只能投影一次。
  PERFORM public.check_and_record_first_engaged(corp,'session-live','live-message',instant,
    'account','经理','同批组','unknown','live');
  PERFORM public.upsert_ops_event(corp,'friend.added','live:friend_added',instant + interval '1 second',
    'account','经理','同批组','unknown','live','session-live');
  SELECT min(occurred_at) INTO response_time FROM public.ops_events
    WHERE corp_id=corp AND user_id='live' AND event_name='friend.added';
  IF response_time IS DISTINCT FROM instant OR
     (SELECT count(*) FROM public.ops_events WHERE corp_id=corp AND user_id='live') <> 3 OR
     (SELECT sum(friends_added_count) FROM public.daily_ops_report WHERE corp_id=corp) IS DISTINCT FROM 1::numeric
     THEN RAISE EXCEPTION 'atomic friend time, event count or daily projection drifted'; END IF;

  IF NOT EXISTS (
    SELECT FROM public.ops_events f JOIN public.ops_events msg
      ON msg.corp_id=f.corp_id AND msg.user_id=f.user_id AND msg.event_name='candidate.message_received'
    WHERE f.corp_id=corp AND f.user_id='live' AND f.event_name='friend.added' AND f.id<msg.id
  ) THEN RAISE EXCEPTION 'first contact must acquire the friend key before projecting a message'; END IF;

  -- 较早的独立加好友回调保留原始获客账号；握手语本身不会产生破冰。
  PERFORM public.upsert_ops_event(corp,'friend.added','quiet:friend_added',instant,
    'account','经理','同批组','unknown','quiet',NULL);
  PERFORM public.upsert_ops_event(corp,'friend.added','transferred:friend_added',instant,
    'account','经理','同批组','unknown','transferred',NULL);
  PERFORM public.check_and_record_first_engaged(corp,'later-session','later-message',instant+interval '1 minute',
    'other-account','另一账号','同批组','unknown','transferred');
  PERFORM public.upsert_ops_event(corp,'booking.succeeded','after-transfer',instant+interval '2 minutes',
    'other-account','另一账号','同批组','unknown','transferred','later-session');

  -- 跨午夜的旧版兜底。早于好友的邀群、面试，以及观察期后的报名都应被排除。
  -- 同一时间形态下分别构造缺少真实消息、错账号、远早于入列、独立回调、非写入键和错小组。
  INSERT INTO public.ops_events(corp_id,event_name,idempotency_key,report_date,occurred_at,
    bot_im_id,manager_name,group_name,user_id,chat_id)
  SELECT corp,'candidate.message_received',s || ':message',DATE '2026-05-01',instant-gap,
         'account','经理','同批组',s,s FROM (VALUES
    ('legacy',interval '83 seconds'),('wrong-bot',interval '1 second'),('old',interval '1 day'),
    ('callback',interval '1 second'),('import',interval '1 second'),('group-change',interval '1 second'),
    ('wrong-corp',interval '1 second'),('wrong-user',interval '1 second')) x(s,gap);
  INSERT INTO public.ops_events(corp_id,event_name,idempotency_key,report_date,occurred_at,
    bot_im_id,manager_name,group_name,user_id,chat_id)
  SELECT CASE WHEN s='wrong-corp' THEN corp||'-other' ELSE corp END,'candidate.engaged',s||':engaged',
    DATE '2026-05-01',instant-gap,CASE WHEN s='wrong-bot' THEN 'other-account' ELSE 'account' END,
    '经理',CASE WHEN s='group-change' THEN '其他组' ELSE '同批组' END,
    CASE WHEN s='wrong-user' THEN 'other-user' ELSE s END,s FROM (VALUES
    ('legacy',interval '83 seconds'),('absent-message',interval '1 second'),('wrong-bot',interval '1 second'),
    ('old',interval '1 day'),('callback',interval '1 second'),('import',interval '1 second'),
    ('group-change',interval '1 second'),('wrong-corp',interval '1 second'),('wrong-user',interval '1 second')) x(s,gap);
  INSERT INTO public.ops_events(corp_id,event_name,idempotency_key,report_date,occurred_at,
    bot_im_id,manager_name,group_name,user_id,chat_id)
  SELECT corp,'friend.added',CASE WHEN s='import' THEN 'imported' ELSE s||':friend_added' END,
    DATE '2026-05-02',instant,'account','经理','同批组',s,CASE WHEN s='callback' THEN NULL ELSE s END
  FROM unnest(ARRAY['legacy','absent-message','wrong-bot','old','callback','import','group-change','wrong-corp','wrong-user']) s;
  INSERT INTO public.ops_events(corp_id,event_name,idempotency_key,report_date,occurred_at,bot_im_id,manager_name,group_name,user_id,chat_id)
  SELECT corp,stage,stage||s,(at_time AT TIME ZONE 'Asia/Shanghai')::date,at_time,'account','经理','同批组',s,s
  FROM (VALUES ('booking.succeeded','legacy',instant),('booking.succeeded','absent-message',instant),
    ('group.invited','legacy',instant-interval '1 millisecond'),('group.invited','live',instant),
    ('interview.passed','legacy',instant-interval '1 millisecond'),
    ('booking.succeeded','live',instant+interval '1 day')) v(stage,s,at_time);

  SELECT * INTO STRICT row_counts FROM public.conversion_cohort_stats('2026-05-02','2026-05-02','2026-05-02',
    corp, ARRAY['同批组'],NULL);
  IF (row_counts.friend_added,row_counts.break_ice,row_counts.group_invite,row_counts.booking,row_counts.interview_pass)
     IS DISTINCT FROM (12::bigint,3::bigint,1::bigint,2::bigint,0::bigint) THEN
    RAISE EXCEPTION 'unexpected filtered cohort %', row_to_json(row_counts);
  END IF;
  SELECT sum(break_ice) AS replies,sum(booking) AS bookings INTO all_counts
    FROM public.conversion_cohort_stats('2026-05-02','2026-05-02','2026-05-02') WHERE bot_im_id='account';
  IF (all_counts.replies,all_counts.bookings) IS DISTINCT FROM (4::numeric,2::numeric) THEN
    RAISE EXCEPTION 'wrong unfiltered/group/corp matching %', row_to_json(all_counts);
  END IF;
END $test$;
ROLLBACK;
