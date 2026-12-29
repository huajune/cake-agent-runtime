-- 延续同一个 Stride 私聊。缺失的外部号不能作为身份凭据，也不能否决其余一致的证据。
CREATE OR REPLACE FUNCTION public.wecom_conversation(p_tenant text,p_bot text,p_external text,p_chat text,p_contact text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=public,pg_temp SET statement_timeout='3s' AS $$
DECLARE pairs jsonb; pair jsonb; org text; orgs int;
BEGIN
 IF nullif(btrim(p_external),'') IS NULL THEN
   -- 己方回调没有客户地址。来信漏传外部联系人号时还须匹配原生联系人，不能只凭会话猜人。
   SELECT min(nullif(external_user_id,'')) INTO p_external FROM chat_messages WHERE tenant_id=p_tenant
     AND im_bot_id=p_bot AND stride_chat_id=p_chat AND NOT is_self AND NOT is_room AND role='user'
     AND im_contact_id IS NOT NULL AND hosting_connection_id='stride-primary'
     AND (p_contact IS NULL OR stride_im_contact_id=p_contact)
     HAVING count(DISTINCT nullif(external_user_id,''))=1;
   IF p_external IS NULL THEN
     -- 纯 Stride 首条来信可能早于客户资料。沿用已验签回调的原生地址，不生成或推断外部号。
     IF NOT EXISTS (SELECT FROM wecom_bound_accounts WHERE tenant_id=p_tenant AND bot_im_id=p_bot
         AND stride_verified AND NOT archive_verified AND stride_bot_id=p_bot) THEN RETURN NULL; END IF;
     IF p_contact IS NULL THEN
       -- 己方手发只能接续该会话已入库的唯一来信地址。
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
 SELECT jsonb_agg(jsonb_build_object('chatId',chat_id,'imContactId',im_contact_id)) INTO pairs
 FROM (SELECT DISTINCT chat_id,im_contact_id FROM chat_messages
    WHERE tenant_id=p_tenant AND im_bot_id=p_bot AND external_user_id=p_external
      AND NOT is_room AND NOT is_self AND role='user' AND im_contact_id IS NOT NULL
      AND im_contact_id<>'' AND chat_id<>'' AND hosting_connection_id IS NOT NULL
      AND (hosting_connection_id='stride-primary' OR channel_type='wecom-peashot')
    LIMIT 2) found;
 IF jsonb_array_length(pairs)>1 THEN RETURN NULL; END IF;
 pair:=pairs->0;
 IF EXISTS(SELECT FROM chat_messages m WHERE tenant_id=p_tenant AND im_bot_id=p_bot AND NOT is_room AND NOT is_self
    AND role='user' AND hosting_connection_id='stride-primary' AND history_only_reason IS DISTINCT FROM 'wecom_identity_pending'
    AND (chat_id=p_chat OR stride_chat_id=p_chat OR im_contact_id=p_contact OR stride_im_contact_id=p_contact)
    -- 已核实的客户可能有少数旧行缺外部号。仅忽略稳定会话和联系人同时相同的空值。
    AND CASE WHEN nullif(external_user_id,'') IS NULL THEN
      (chat_id,im_contact_id) IS DISTINCT FROM
        (coalesce(pair->>'chatId',p_chat),coalesce(pair->>'imContactId',p_contact))
    ELSE external_user_id IS DISTINCT FROM p_external OR im_contact_id IS NULL END) THEN RETURN NULL; END IF;
 IF pair IS NULL THEN
   IF nullif(p_chat,'') IS NULL OR nullif(p_contact,'') IS NULL THEN RETURN NULL; END IF;
   pair:=jsonb_build_object('chatId',p_chat,'imContactId',p_contact);
 END IF;
 IF EXISTS(SELECT FROM chat_messages WHERE tenant_id=p_tenant AND chat_id=pair->>'chatId'
      AND im_bot_id IS DISTINCT FROM p_bot) THEN RETURN NULL; END IF;
 -- 已有回合能证明历史记忆键。优先保留历史 Stride 企业编号，不能从当前配置重构。
 SELECT min(scope),count(DISTINCT scope) INTO org,orgs FROM (
 SELECT coalesce(t.recovery#>>'{primary,memoryCorpId}',i.corp_id) AS scope FROM agent_reply_inputs i
 LEFT JOIN agent_reply_turns t USING(corp_id,logical_turn_id)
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
 IF org IS NOT NULL AND to_regclass('public.agent_long_term_memories') IS NOT NULL THEN
   IF EXISTS(SELECT FROM agent_long_term_memories l JOIN hosting_accounts a ON a.bot_im_id=p_bot
      WHERE l.corp_id=org AND l.user_id=pair->>'imContactId' AND l.tenant_id IS NULL
        AND (l.bot_user_id IS NULL OR l.bot_user_id=a.wecom_user_id)) THEN RETURN NULL; END IF;
 END IF;
 RETURN pair||jsonb_strip_nulls(jsonb_build_object('memoryCorpId',org,'externalUserId',p_external));
END
$$;
REVOKE ALL ON FUNCTION public.wecom_conversation(text,text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_conversation(text,text,text,text,text) TO service_role;

-- 仅供启动时从旧快照升级。持续托管的同一号不能因创建账号行丢掉重启期间到达的来信。
-- 仅沿用上次核对以来的权限，受到原小组、账号、开关时间和入站五分钟窗口共同限制。
CREATE OR REPLACE FUNCTION public.sync_stride_upgrade_directory(
 p_connection_id text,p_started_at timestamptz,p_groups jsonb,p_bots jsonb
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET statement_timeout='10s' AS $$
DECLARE previous hosting_directory_scans; last_switch timestamptz;
BEGIN
 IF p_connection_id IS DISTINCT FROM 'stride-primary' THEN RAISE insufficient_privilege; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.stride-primary',0));
 SELECT * INTO previous FROM hosting_directory_scans WHERE connection_id=p_connection_id;
 IF previous.started_at>=p_started_at THEN RETURN; END IF;
 SELECT max(updated_at) INTO last_switch FROM system_config WHERE key IN ('group_blacklist','ai_reply_enabled');
 INSERT INTO hosting_accounts(bot_im_id,corp_id,wecom_user_id,tenant_id,group_id,member_id,channel,hosting_enabled,effective_at)
 SELECT b.id,b.corp_id,b.employee_user_id,g.tenant_id,b.group_id,m.id,'wecom-stride',true,
    greatest(previous.checked_at,h.effective_from,g.effective_from,last_switch,clock_timestamp()-interval '5 minutes')
 FROM jsonb_to_recordset(previous.bots) old(id text,group_id text,corp_id text,employee_user_id text)
 JOIN jsonb_to_recordset(p_bots) b(id text,group_id text,corp_id text,employee_user_id text) USING(id,group_id)
 JOIN hosting_current_bots h ON h.connection_id=p_connection_id AND h.bot_im_id=b.id AND h.group_id=b.group_id
 JOIN hosting_current_groups g ON g.connection_id=h.connection_id AND g.group_id=b.group_id AND g.tenant_id IS NOT NULL
 LEFT JOIN tenant_members m ON m.organization=g.tenant_id AND m.hosting_group_id=g.group_id
 WHERE old.corp_id IS NULL AND old.employee_user_id IS NULL
   AND NOT EXISTS (SELECT FROM system_config c CROSS JOIN LATERAL jsonb_array_elements(c.value) x
                   WHERE c.key='group_blacklist' AND x->>'group_id'=b.group_id)
 ON CONFLICT DO NOTHING;
 -- 沿用正式同步的完整校验、停托号及新增号规则。失败时整个事务回滚。
 PERFORM sync_hosting_directory(p_connection_id,p_started_at,p_groups,p_bots);
END
$$;
REVOKE ALL ON FUNCTION public.sync_stride_upgrade_directory(text,timestamptz,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.sync_stride_upgrade_directory(text,timestamptz,jsonb,jsonb) TO service_role;
