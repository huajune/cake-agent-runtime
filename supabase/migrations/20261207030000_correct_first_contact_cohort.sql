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
  message_result := public.upsert_ops_event(
    p_corp_id, 'candidate.message_received', p_message_id, p_occurred_at, p_bot_im_id,
    p_manager_name, p_group_name, p_source_channel, p_user_id, p_chat_id, p_payload
  );
  first_reply := NOT EXISTS (
    SELECT FROM public.ops_events WHERE corp_id = p_corp_id AND chat_id = p_chat_id
      AND event_name = 'candidate.message_received' AND occurred_at < p_occurred_at
  );
  IF first_reply THEN
    PERFORM public.upsert_ops_event(
      p_corp_id, 'candidate.engaged', p_chat_id || ':engaged', p_occurred_at, p_bot_im_id,
      p_manager_name, p_group_name, p_source_channel, p_user_id, p_chat_id, p_payload
    );
    IF nullif(p_user_id, '') IS NOT NULL THEN
      PERFORM public.upsert_ops_event(
        p_corp_id, 'friend.added', p_user_id || ':friend_added', p_occurred_at, p_bot_im_id,
        p_manager_name, p_group_name, p_source_channel, p_user_id, p_chat_id
      );
    END IF;
  END IF;
  RETURN jsonb_build_object('message_recorded', message_result->'inserted', 'engaged', first_reply);
END;
$$;

-- 历史批次按原始事件实时汇总，邀群、报名和通过仍要求发生在入列之后。
CREATE OR REPLACE FUNCTION public.conversion_cohort_stats(
  p_base_start    date,
  p_base_end      date,
  p_observe_end   date,
  p_corp_id       text   DEFAULT NULL,
  p_groups        text[] DEFAULT NULL,
  p_group_bot_ids text[] DEFAULT NULL
)
RETURNS TABLE(
  cohort_date       date,
  bot_im_id         text,
  manager_name      text,
  group_name        text,
  first_occurred_at timestamptz,
  friend_added      bigint,
  break_ice         bigint,
  booking           bigint,
  group_invite      bigint,
  interview_pass    bigint
)
LANGUAGE sql
STABLE
AS $$
  WITH base AS (
    SELECT e.id, e.corp_id, e.idempotency_key, e.occurred_at, e.bot_im_id, e.manager_name, e.group_name,
           nullif(e.user_id, '') AS user_id,
           nullif(e.chat_id, '') AS chat_id,
           coalesce(nullif(e.user_id, ''), nullif(e.chat_id, '')) AS identity
    FROM public.ops_events e
    WHERE e.event_name = 'friend.added'
      AND e.report_date BETWEEN p_base_start AND p_base_end
      AND (p_corp_id IS NULL OR e.corp_id = p_corp_id)
      AND public.conversion_event_matches_groups(e.group_name, e.bot_im_id, p_groups, p_group_bot_ids)
  ),
  members AS (
    SELECT DISTINCT ON (identity)
           identity, id, corp_id, idempotency_key, occurred_at, user_id, chat_id, bot_im_id, manager_name, group_name
    FROM base
    WHERE identity IS NOT NULL
    ORDER BY identity, occurred_at, id
  ),
  down AS (
    SELECT e.event_name, e.occurred_at,
           nullif(e.user_id, '') AS user_id,
           nullif(e.chat_id, '') AS chat_id
    FROM public.ops_events e
    WHERE e.event_name IN ('candidate.engaged', 'booking.succeeded', 'interview.passed', 'group.invited')
      AND e.report_date BETWEEN p_base_start AND p_observe_end
      AND (p_corp_id IS NULL OR e.corp_id = p_corp_id)
      AND public.conversion_event_matches_groups(e.group_name, e.bot_im_id, p_groups, p_group_bot_ids)
  ),
  -- chat_id 回退索引：同一 chat_id 对应多个成员时取最晚入列者（对齐 Node 侧 Map 后写覆盖）。
  -- 预先去重成映射表走 hash join；逐行 LATERAL 在「全部」档（数万下游事件 × 数万成员）会超时。
  members_by_chat AS (
    SELECT DISTINCT ON (chat_id) chat_id, identity, occurred_at
    FROM members
    WHERE chat_id IS NOT NULL
    ORDER BY chat_id, occurred_at DESC, id DESC
  ),
  matched AS (
    SELECT d.event_name, d.occurred_at,
           coalesce(mu.identity, mc.identity)       AS identity,
           coalesce(mu.occurred_at, mc.occurred_at) AS member_at
    FROM down d
    LEFT JOIN members mu ON d.user_id IS NOT NULL AND mu.user_id = d.user_id
    LEFT JOIN members_by_chat mc
      ON mu.identity IS NULL AND d.chat_id IS NOT NULL AND mc.chat_id = d.chat_id
  ),
  qualified AS (
    SELECT identity, event_name FROM matched
    WHERE identity IS NOT NULL AND occurred_at >= member_at
    UNION ALL
    -- 旧版消息兜底在破冰 RPC 返回后才记录好友。120 秒为单次 RPC 的客户端超时。
    -- 按原会话和两种写入键认领倒序首条回复，跨零点也保留原好友批次。
    SELECT m.identity, e.event_name
    FROM members m
    JOIN public.ops_events e ON e.corp_id = m.corp_id AND e.event_name = 'candidate.engaged'
      AND e.idempotency_key = m.chat_id || ':engaged'
      AND e.user_id = m.user_id AND e.chat_id = m.chat_id AND e.bot_im_id = m.bot_im_id
      AND e.id < m.id AND e.occurred_at < m.occurred_at
      AND e.occurred_at >= m.occurred_at - interval '2 minutes'
    WHERE m.idempotency_key = m.user_id || ':friend_added'
      AND e.report_date BETWEEN p_base_start - 1 AND least(p_base_end, p_observe_end)
      AND public.conversion_event_matches_groups(e.group_name, e.bot_im_id, p_groups, p_group_bot_ids)
      AND EXISTS (
        SELECT FROM public.ops_events msg
        WHERE msg.corp_id = e.corp_id AND msg.chat_id = e.chat_id
          AND msg.event_name = 'candidate.message_received' AND msg.report_date = e.report_date
          AND msg.report_date BETWEEN p_base_start - 1 AND least(p_base_end, p_observe_end)
          AND msg.occurred_at = e.occurred_at AND msg.user_id = e.user_id AND msg.bot_im_id = e.bot_im_id
      )
  ),
  flags AS (
    SELECT identity,
           bool_or(event_name = 'candidate.engaged') AS be,
           bool_or(event_name = 'booking.succeeded') AS bk,
           bool_or(event_name = 'interview.passed')  AS ip,
           bool_or(event_name = 'group.invited')     AS gi
    FROM qualified
    GROUP BY identity
  )
  SELECT (m.occurred_at AT TIME ZONE 'Asia/Shanghai')::date,
         m.bot_im_id,
         (array_agg(m.manager_name ORDER BY m.occurred_at, m.id))[1],
         (array_agg(m.group_name   ORDER BY m.occurred_at, m.id))[1],
         min(m.occurred_at),
         count(*),
         count(*) FILTER (WHERE f.be),
         count(*) FILTER (WHERE f.be AND f.bk),
         count(*) FILTER (WHERE f.be AND f.gi),
         count(*) FILTER (WHERE f.be AND f.bk AND f.ip)
  FROM members m
  LEFT JOIN flags f USING (identity)
  GROUP BY 1, 2;
$$;
