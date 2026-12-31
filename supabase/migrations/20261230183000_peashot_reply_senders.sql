BEGIN;
SET LOCAL lock_timeout = '2s';

-- 只索引拿到桌面许可的真实派发，包括尚未结算的尝试。
CREATE INDEX IF NOT EXISTS dashboard_peashot_chat_permits
  ON public.agent_action_records (chat_id, created_at DESC)
  WHERE kind='wecom.reply_segment' AND mode='execute' AND wecom_permit IS NOT NULL;

-- 在已授权的详情内按消息号补标签，不改 source，也不向浏览器返回动作、许可或回执。
CREATE OR REPLACE FUNCTION public.dashboard_peashot_reply_senders(
  p_tenant_id text, p_chat_id text, p_message_ids text[]
) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp SET statement_timeout = '2s' AS $$
WITH messages AS MATERIALIZED (
  SELECT m.message_id, m.tenant_id, m.im_bot_id, m.hosting_connection_id, m.timestamp, m.content,
    -- 账号切换会保留创建时间。历史无渠道快照时，只能用下方的发送凭证认定 AI。
    m.payload->>'archiveHostingChannel'='wecom-peashot' AND h.created_at<=m.timestamp
      AND h.corp_id=m.payload->>'archiveCorpId' AND h.wecom_user_id=m.payload->>'archiveWecomUserId'
      AND m.payload->>'archiveHistoryOnly'='false' AS personal
  FROM public.tenant_visible_chat_messages m
  LEFT JOIN public.hosting_accounts h ON h.bot_im_id=m.im_bot_id AND h.tenant_id=m.tenant_id
  WHERE m.chat_id=p_chat_id AND (p_tenant_id IS NULL OR m.tenant_id=p_tenant_id)
    AND m.message_id=ANY(p_message_ids) AND cardinality(p_message_ids)<=2000
    AND m.channel_type='wecom-peashot' AND m.stride_chat_id IS NULL
    AND m.is_self AND m.role='assistant' AND NOT m.is_room AND m.message_type='TEXT'
    AND m.source='UNKNOWN' AND m.archive_seq IS NOT NULL AND m.upstream_msgid IS NOT NULL
), permits AS MATERIALIZED (
  -- 与 wecom_confirm_receipt 使用相同的存档时钟容差。保留未决许可，不能当作真人发送。
  SELECT a.account_id, a.wecom_route->>'tenantId' AS tenant_id,
    a.wecom_route->>'connectionId' AS connection_id,
    (a.wecom_permit->>'issuedAt')::timestamptz - interval '1 second' AS starts_at,
    (a.wecom_permit->>'until')::timestamptz + interval '10 seconds' AS ends_at,
    a.intent#>>'{parameters,text}' AS body, a.wecom_receipt_id AS receipt,
    a.status='succeeded' AND a.wecom_permit->>'attempt'=a.dispatch_attempt_id
      AND a.wecom_route->>'channel'='wecom-peashot' AS succeeded,
    a.wecom_desktop_evidence->>'outcome'='ui_observed'
      AND a.wecom_desktop_evidence->>'session'=a.wecom_permit->>'session'
      AND a.wecom_receipt_id='desktop:'||(a.wecom_permit->>'permit') AS observed
  FROM public.agent_action_records a
  WHERE a.chat_id=p_chat_id AND a.kind='wecom.reply_segment' AND a.mode='execute'
    AND a.wecom_permit IS NOT NULL
    AND a.created_at <= (SELECT max(timestamp) FROM messages) + interval '1 second'
  ORDER BY a.created_at DESC LIMIT 2001
), matched AS (
  SELECT m.message_id,
    CASE
      -- 管理员核验过的回执直接指向存档消息号。
      WHEN bool_or(p.succeeded AND p.receipt=m.message_id) THEN 'ai'
      -- 普通桌面回执只指向许可。双向唯一才能归属，包括详情页之外的同文存档。
      WHEN count(*) FILTER (WHERE p.body=m.content)=1 AND bool_or(
        p.succeeded AND p.observed AND p.body=m.content AND NOT EXISTS (
          SELECT FROM public.chat_messages other
          WHERE other.chat_id=p_chat_id AND other.tenant_id=m.tenant_id
            AND other.im_bot_id=m.im_bot_id AND other.is_self AND other.message_id<>m.message_id
            AND other.timestamp BETWEEN p.starts_at AND p.ends_at AND other.content=m.content
        )
      ) THEN 'ai'
      -- PeaShot 的桌面发送必有许可。仅对已登记个人号的实时单聊，在许可窗外判为手发。
      WHEN count(p.account_id)=0 AND m.personal THEN 'human'
    END AS sender
  FROM messages m LEFT JOIN permits p
    ON p.tenant_id=m.tenant_id AND p.account_id=m.im_bot_id
    AND p.connection_id=m.hosting_connection_id AND m.timestamp BETWEEN p.starts_at AND p.ends_at
  -- 超出单次预算时不使用截断的许可列表判断手发。
  WHERE (SELECT count(*) FROM permits)<=2000
  GROUP BY m.message_id, m.personal
)
SELECT coalesce(jsonb_object_agg(message_id,sender) FILTER (WHERE sender IS NOT NULL),'{}'::jsonb)
FROM matched
$$;
REVOKE ALL ON FUNCTION public.dashboard_peashot_reply_senders(text,text,text[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.dashboard_peashot_reply_senders(text,text,text[]) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
