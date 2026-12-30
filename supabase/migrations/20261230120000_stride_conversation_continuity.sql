BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

-- 先定位员工记忆，再用已确定的企业、客户归属补旧的无员工记忆。
-- 两步分开，让第二步能看到第一步的结果。按唯一键分列等值反连接，保留已有记忆。
WITH owners AS (
  SELECT wecom_user_id, min(tenant_id) AS tenant_id
  FROM public.hosting_accounts
  GROUP BY wecom_user_id HAVING count(DISTINCT tenant_id) = 1
)
UPDATE public.agent_long_term_memories l SET tenant_id = o.tenant_id
FROM owners o
WHERE l.tenant_id IS NULL AND l.bot_user_id = o.wecom_user_id
  AND NOT EXISTS (
    SELECT FROM public.agent_long_term_memories n
    WHERE n.tenant_id = o.tenant_id AND n.corp_id = l.corp_id
      AND n.user_id = l.user_id AND n.bot_user_id = l.bot_user_id
  );

WITH owners AS (
  SELECT corp_id, user_id, min(tenant_id) AS tenant_id
  FROM public.agent_long_term_memories WHERE tenant_id IS NOT NULL
  GROUP BY corp_id, user_id HAVING count(DISTINCT tenant_id) = 1
)
UPDATE public.agent_long_term_memories l SET tenant_id = o.tenant_id
FROM owners o
WHERE l.tenant_id IS NULL AND l.bot_user_id IS NULL
  AND l.corp_id = o.corp_id AND l.user_id = o.user_id
  AND NOT EXISTS (
    SELECT FROM public.agent_long_term_memories n
    WHERE n.tenant_id = o.tenant_id AND n.corp_id = o.corp_id
      AND n.user_id = o.user_id AND n.bot_user_id IS NULL
  );

-- v11.25.2 实例仍传五参。旧实例和回滚窗口全部退出后可取消按账号渠道推断。
DROP FUNCTION IF EXISTS public.wecom_conversation(text,text,text,text,text);
CREATE OR REPLACE FUNCTION public.wecom_conversation(
  p_tenant text, p_bot text, p_external text, p_chat text, p_contact text,
  p_is_stride boolean DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=public,pg_temp SET statement_timeout='3s' AS $$
DECLARE
  v_is_stride boolean;
  contacts int;
  archives int;
  pair jsonb;
  exact_pair jsonb;
  org text;
  orgs int;
BEGIN
  v_is_stride := coalesce(p_is_stride, EXISTS (
    SELECT FROM hosting_accounts
    WHERE tenant_id=p_tenant AND bot_im_id=p_bot AND channel='wecom-stride'
  ));
  IF nullif(btrim(p_external),'') IS NULL THEN
    -- 官方存档必须自带外部号，不能借用同名的 Stride 地址。
    IF NOT v_is_stride THEN RETURN NULL; END IF;
    SELECT min(nullif(external_user_id,'')) INTO p_external FROM chat_messages
    WHERE tenant_id=p_tenant AND im_bot_id=p_bot AND stride_chat_id=p_chat
      AND NOT is_self AND NOT is_room AND role='user' AND im_contact_id IS NOT NULL
      AND hosting_connection_id='stride-primary' AND (p_contact IS NULL OR stride_im_contact_id=p_contact)
    HAVING count(DISTINCT nullif(external_user_id,''))=1;
    IF p_external IS NULL THEN
      IF NOT EXISTS (SELECT FROM wecom_bound_accounts WHERE tenant_id=p_tenant AND bot_im_id=p_bot
         AND stride_verified AND stride_bot_id=p_bot) THEN RETURN NULL; END IF;
      IF p_contact IS NULL THEN
        -- 己方回执只认该原生会话中已核实的唯一来信人。
        SELECT min(im_contact_id) INTO p_contact FROM chat_messages
        WHERE tenant_id=p_tenant AND im_bot_id=p_bot AND chat_id=p_chat AND stride_chat_id=p_chat
          AND im_contact_id=stride_im_contact_id AND hosting_connection_id='stride-primary'
          AND NOT is_self AND NOT is_room AND role='user' AND ingress_hash IS NOT NULL
          AND history_only_reason IS DISTINCT FROM 'wecom_identity_pending'
        HAVING count(DISTINCT im_contact_id)=1;
      END IF;
      IF nullif(btrim(p_contact),'') IS NULL OR nullif(btrim(p_chat),'') IS NULL THEN RETURN NULL; END IF;
    END IF;
  END IF;

  -- 以稳定会话对分组。唯一的官方会话优先，其次为本次 Stride 地址，最后按活跃时间续接。
  WITH pairs AS (
    SELECT chat_id, im_contact_id, max("timestamp") AS last_at,
      bool_or(channel_type='wecom-peashot') IS TRUE AS archived,
      chat_id=p_chat OR bool_or(stride_chat_id=p_chat) AS same_chat,
      (chat_id=p_chat AND im_contact_id=p_contact)
        OR bool_or(stride_chat_id=p_chat AND stride_im_contact_id=p_contact) AS exact_match,
      jsonb_build_object('chatId',chat_id,'imContactId',im_contact_id) AS identity
    FROM chat_messages
    WHERE tenant_id=p_tenant AND im_bot_id=p_bot AND external_user_id=p_external
      AND NOT is_room AND NOT is_self AND role='user' AND im_contact_id IS NOT NULL
      AND im_contact_id<>'' AND chat_id<>'' AND hosting_connection_id IS NOT NULL
      AND (hosting_connection_id='stride-primary' OR channel_type='wecom-peashot')
    GROUP BY chat_id, im_contact_id
  )
  SELECT count(DISTINCT im_contact_id), count(*) FILTER (WHERE archived),
    (array_agg(identity ORDER BY archived DESC, (v_is_stride AND same_chat IS TRUE) DESC,
      last_at DESC, chat_id, im_contact_id))[1],
    (array_agg(identity ORDER BY last_at DESC, chat_id, im_contact_id) FILTER (WHERE exact_match))[1]
  INTO contacts, archives, pair, exact_pair FROM pairs;

  IF contacts>1 OR archives>1 THEN
    IF NOT v_is_stride THEN RETURN NULL; END IF;
    pair := exact_pair;
  END IF;
  IF pair IS NULL THEN
    IF nullif(p_chat,'') IS NULL OR nullif(p_contact,'') IS NULL THEN RETURN NULL; END IF;
    pair := jsonb_build_object('chatId',p_chat,'imContactId',p_contact);
  END IF;

  IF EXISTS (
    SELECT FROM chat_messages
    WHERE tenant_id=p_tenant AND im_bot_id=p_bot AND NOT is_room AND NOT is_self
      AND role='user' AND hosting_connection_id='stride-primary'
      AND history_only_reason IS DISTINCT FROM 'wecom_identity_pending'
      AND (chat_id=p_chat OR stride_chat_id=p_chat OR im_contact_id=p_contact OR stride_im_contact_id=p_contact)
      AND (im_contact_id IS NULL OR CASE WHEN nullif(external_user_id,'') IS NULL THEN
        (chat_id,im_contact_id) IS DISTINCT FROM (pair->>'chatId',pair->>'imContactId')
        AND (chat_id,im_contact_id) IS DISTINCT FROM (p_chat,p_contact)
        AND im_contact_id IS DISTINCT FROM pair->>'imContactId'
      ELSE external_user_id IS DISTINCT FROM p_external END)
  ) THEN RETURN NULL; END IF;
  IF EXISTS (SELECT FROM chat_messages WHERE tenant_id=p_tenant AND chat_id=pair->>'chatId'
      AND im_bot_id IS DISTINCT FROM p_bot) THEN RETURN NULL; END IF;

  -- 记忆键只取原回合与来信证据。未明确归属的旧记忆仍不可见，也不阻断当前会话。
  SELECT min(scope), count(DISTINCT scope) INTO org, orgs FROM (
    SELECT coalesce(t.recovery#>>'{primary,memoryCorpId}',i.corp_id) AS scope
    FROM agent_reply_inputs i LEFT JOIN agent_reply_turns t USING(corp_id,logical_turn_id)
    JOIN chat_messages m ON m.message_id=i.message_id AND m.chat_id=i.chat_id AND m.im_bot_id=i.account_id
    WHERE m.tenant_id=p_tenant AND i.account_id=p_bot AND i.chat_id=pair->>'chatId'
      AND m.external_user_id=p_external AND m.im_contact_id=pair->>'imContactId'
    UNION ALL
    SELECT m.payload->>'wecomMemoryCorpId' FROM chat_messages m
    WHERE m.tenant_id=p_tenant AND m.im_bot_id=p_bot AND m.chat_id=pair->>'chatId'
      AND m.external_user_id=p_external AND m.im_contact_id=pair->>'imContactId'
      AND m.ingress_hash IS NOT NULL AND NOT m.is_room AND NOT m.is_self AND m.role='user'
  ) evidence;
  IF orgs>1 THEN RETURN NULL; END IF;
  RETURN pair||jsonb_strip_nulls(jsonb_build_object('memoryCorpId',org,'externalUserId',p_external));
END
$$;
REVOKE ALL ON FUNCTION public.wecom_conversation(text,text,text,text,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_conversation(text,text,text,text,text,boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.guard_wecom_conversation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.hosting_connection_id<>'stride-primary' THEN
    NEW.stride_chat_id:=NULL; NEW.stride_im_contact_id:=NULL;
  END IF;
  IF NEW.is_self THEN NEW.stride_im_contact_id:=NULL; END IF;
  IF NEW.ingress_hash IS NOT NULL AND NOT NEW.is_self AND NOT NEW.is_room
     AND NEW.im_contact_id IS NOT NULL AND NEW.external_user_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(NEW.tenant_id,NEW.im_bot_id,NEW.external_user_id)::text,0));
    IF EXISTS(SELECT FROM chat_messages WHERE tenant_id=NEW.tenant_id AND im_bot_id=NEW.im_bot_id
        AND external_user_id=NEW.external_user_id AND NOT is_room AND NOT is_self AND role='user'
        AND im_contact_id IS NOT NULL AND im_contact_id<>'' AND hosting_connection_id IS NOT NULL
        AND (hosting_connection_id='stride-primary' OR channel_type='wecom-peashot')
        AND (chat_id,im_contact_id) IS DISTINCT FROM (NEW.chat_id,NEW.im_contact_id)
        AND (im_contact_id IS DISTINCT FROM NEW.im_contact_id OR channel_type='wecom-peashot'))
      AND NOT EXISTS(SELECT FROM chat_messages WHERE message_id=NEW.message_id)
      THEN RAISE EXCEPTION 'wecom_identity_changed'; END IF;
  END IF;
  RETURN NEW;
END
$$;
NOTIFY pgrst, 'reload schema';
COMMIT;
