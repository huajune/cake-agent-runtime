-- 首条真实消息、破冰和消息兜底好友属于同一次接触，共用业务时间与事务。
-- 既有好友（独立回调或握手语）由原幂等键保留最初的时间和获客账号。
CREATE OR REPLACE FUNCTION public.check_and_record_first_engaged(
  p_corp_id text, p_chat_id text, p_message_id text, p_occurred_at timestamptz DEFAULT now(),
  p_bot_im_id text DEFAULT NULL, p_manager_name text DEFAULT NULL, p_group_name text DEFAULT NULL,
  p_source_channel text DEFAULT NULL, p_user_id text DEFAULT NULL, p_payload jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SET search_path = public, pg_temp
AS $$
DECLARE
  message_result jsonb;
  first_reply boolean;
BEGIN
  first_reply := NOT EXISTS (
    SELECT FROM public.ops_events WHERE corp_id = p_corp_id AND chat_id = p_chat_id
      AND event_name = 'candidate.message_received' AND occurred_at < p_occurred_at
  );
  -- 好友回调先占好友幂等键，再更新当天账号的日报。首条消息也按该顺序写，
  -- 避免一个事务等好友键、另一个事务等日报行。并行回合仍由两种事件的唯一键去重。
  IF first_reply AND nullif(p_user_id, '') IS NOT NULL THEN
    PERFORM public.upsert_ops_event(
      p_corp_id, 'friend.added', p_user_id || ':friend_added', p_occurred_at, p_bot_im_id,
      p_manager_name, p_group_name, p_source_channel, p_user_id, p_chat_id
    );
  END IF;
  message_result := public.upsert_ops_event(
    p_corp_id, 'candidate.message_received', p_message_id, p_occurred_at, p_bot_im_id,
    p_manager_name, p_group_name, p_source_channel, p_user_id, p_chat_id, p_payload
  );
  IF first_reply THEN
    PERFORM public.upsert_ops_event(
      p_corp_id, 'candidate.engaged', p_chat_id || ':engaged', p_occurred_at, p_bot_im_id,
      p_manager_name, p_group_name, p_source_channel, p_user_id, p_chat_id, p_payload
    );
  END IF;
  RETURN jsonb_build_object('message_recorded', message_result->'inserted', 'engaged', first_reply);
END;
$$;
