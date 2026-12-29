BEGIN;
SET LOCAL lock_timeout='2s';
-- 第六段需要同时保留最后一条入站及五条前序段。
CREATE OR REPLACE FUNCTION public.wecom_archive_tail(p_tenant text,p_connection text,p_bot text,p_chat text)
RETURNS TABLE(message_id text,upstream_msgid text,archive_seq text,chat_id text,im_contact_id text,external_user_id text,
 "timestamp" timestamptz,content text,is_self boolean,contact_type text,message_type text)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT m.message_id::text,m.upstream_msgid,m.archive_seq,m.chat_id::text,m.im_contact_id::text,m.external_user_id::text,
 m.timestamp,m.content::text,m.is_self,m.contact_type::text,m.message_type::text FROM chat_messages m
 WHERE m.tenant_id=p_tenant AND m.hosting_connection_id=p_connection AND m.im_bot_id=p_bot AND m.chat_id=p_chat AND m.archive_seq IS NOT NULL
 AND m.channel_type='wecom-peashot' AND EXISTS (SELECT FROM wecom_bound_accounts h
    WHERE h.channel='wecom-peashot' AND h.member_active AND h.archive_verified
      AND h.tenant_id=p_tenant AND h.bot_im_id=p_bot AND h.archive_connection_id=p_connection)
 ORDER BY m.archive_seq::numeric DESC LIMIT 6
$$;

CREATE OR REPLACE FUNCTION public.wecom_issue_permit(p jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE a agent_action_records; t agent_reply_turns; route jsonb:=p->'route'; idx integer; anchor numeric; n integer:=0; m record;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('cake.wecom.directory'));
 SELECT * INTO STRICT t FROM agent_reply_turns WHERE corp_id=p->>'corpId' AND logical_turn_id=p->>'turn' FOR UPDATE;
 SELECT * INTO STRICT a FROM agent_action_records WHERE corp_id=t.corp_id AND action_id=p->>'action' FOR UPDATE;
 IF (a.kind='wecom.reply_segment' AND a.mode='execute' AND a.status='executing' AND a.next_check_at>clock_timestamp()
    AND a.dispatch_attempt_id=p->>'attempt' AND a.request_id=p->>'request' AND a.wecom_route=route AND a.wecom_permit IS NULL
    AND a.wecom_desktop_evidence IS NULL AND a.wecom_receipt_id IS NULL
    AND a.account_id=t.account_id AND a.logical_turn_id=t.logical_turn_id AND a.chat_id=t.chat_id AND t.mode='execute'
    AND t.generation_until>clock_timestamp() AND t.status='planned' AND t.owner=p->>'owner' AND t.fence=(p->>'fence')::integer
    AND (p->>'until')::timestamptz>clock_timestamp() AND (p->>'until')::timestamptz<=clock_timestamp()+interval '60 seconds'
    AND route->>'channel'='wecom-peashot' AND route=wecom_delivery_route(a.account_id)
    AND EXISTS (SELECT 1 FROM tenant_members tm JOIN hosting_accounts h ON h.member_id=tm.id
                WHERE h.bot_im_id=a.account_id AND h.channel='wecom-peashot' AND h.execution_expires_at>clock_timestamp() AND h.tenant_id=tm.organization AND tm.id::text=route->>'memberId'
                AND tm.user_id::text=p->>'userId' AND NOT tm.disabled AND tm.organization=route->>'tenantId'
                AND tm.tenant_role='group_leader' AND tm.login_name IS NULL FOR SHARE OF tm)
    AND t.recovery->>'tenantId'=route->>'tenantId' AND route->>'corpId'=a.corp_id
    AND nullif(p->>'session','') IS NOT NULL AND nullif(p->>'permit','') IS NOT NULL
    AND NOT EXISTS(SELECT FROM agent_action_records x WHERE x.account_id=a.account_id AND x.mode='execute'
       AND x.kind='wecom.reply_segment' AND x.status IN ('unknown','executing')
       AND (x.action_id,x.corp_id)<>(a.action_id,a.corp_id))
   ) IS NOT TRUE THEN RETURN false; END IF;
 -- 允许同轮已结算的己方前缀，不能跳过客户新来信或人工回复。
 idx:=(a.intent#>>'{parameters,index}')::integer;
 IF idx IS NULL OR idx NOT BETWEEN 0 AND 5 OR a.intent#>>'{parameters,text}' IS DISTINCT FROM t.recovery->'replySegments'->>idx
    OR EXISTS(SELECT FROM generate_series(0,idx-1) i WHERE NOT EXISTS(
      SELECT FROM agent_action_records x WHERE x.corp_id=a.corp_id AND x.account_id=a.account_id AND x.chat_id=a.chat_id
       AND x.logical_turn_id=t.logical_turn_id AND x.mode='execute' AND x.kind=a.kind AND x.status='succeeded'
       AND x.wecom_route=route AND x.wecom_desktop_evidence->>'outcome'='ui_observed' AND x.wecom_receipt_id IS NOT NULL
       AND x.intent#>>'{parameters,index}'=i::text AND x.intent#>>'{parameters,text}'=t.recovery->'replySegments'->>i))
   THEN RETURN false; END IF;
 SELECT archive_seq::numeric INTO anchor FROM chat_messages WHERE tenant_id=route->>'tenantId' AND hosting_connection_id=route->>'connectionId'
    AND im_bot_id=a.account_id AND chat_id=a.chat_id AND message_id=t.input_ids[cardinality(t.input_ids)] AND NOT is_self;
 IF anchor IS NULL THEN RETURN false; END IF;
 FOR m IN SELECT is_self,message_type,content FROM chat_messages WHERE tenant_id=route->>'tenantId'
     AND hosting_connection_id=route->>'connectionId' AND im_bot_id=a.account_id AND chat_id=a.chat_id AND archive_seq::numeric>anchor
     ORDER BY archive_seq::numeric LIMIT 6 LOOP
   IF n>=idx OR m.is_self IS NOT TRUE OR m.message_type IS DISTINCT FROM 'TEXT'
      OR m.content IS DISTINCT FROM t.recovery->'replySegments'->>n THEN RETURN false; END IF;
   n:=n+1;
 END LOOP;
 UPDATE agent_action_records SET wecom_permit=jsonb_build_object('session',p->>'session','attempt',a.dispatch_attempt_id,
   'permit',p->>'permit','until',p->>'until','issuedAt',clock_timestamp()) WHERE corp_id=a.corp_id AND action_id=a.action_id;
 RETURN true;
END
$$;

-- 与业务动作共用结算函数。回执、终态与原尝试的证据在同一事务提交。
CREATE OR REPLACE FUNCTION public.wecom_observe_reply(p jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE a agent_action_records; route jsonb:=p->'route'; receipt text:='desktop:'||(p->>'permit'); settled jsonb;
BEGIN
 SELECT * INTO a FROM agent_action_records WHERE corp_id=route->>'corpId' AND action_id=p->>'action'
   AND account_id=route->>'imBotId' AND logical_turn_id=p->>'turn' AND kind='wecom.reply_segment' AND mode='execute'
   AND dispatch_attempt_id=p->>'attempt' AND request_id=p->>'request' AND wecom_route=route
   AND wecom_permit->>'session'=p->>'session' AND wecom_permit->>'permit'=p->>'permit'
   AND wecom_permit->>'attempt'=p->>'attempt' AND NOT retention_redacted;
 IF NOT FOUND OR route->>'channel' IS DISTINCT FROM 'wecom-peashot' THEN RETURN false; END IF;
 IF a.wecom_receipt_id IS NOT NULL THEN RETURN a.wecom_receipt_id=receipt AND a.status='succeeded'; END IF;
 IF a.status<>'executing' OR a.wecom_desktop_evidence IS NOT NULL OR (a.wecom_permit->>'until')::timestamptz<=clock_timestamp()
    OR route IS DISTINCT FROM wecom_delivery_route(a.account_id) THEN RETURN false; END IF;
 settled:=transition_agent_action('settle',jsonb_build_object('corpId',a.corp_id,'actionId',a.action_id,
   'dispatchAttemptId',a.dispatch_attempt_id,'owner',a.owner,'fence',a.fence,
   'completion',jsonb_build_object('status','succeeded','result',jsonb_build_object('stage','accepted'),
     'evidence',jsonb_build_object('kind','accepted','requestTerminated',true,'detail','desktop_ui_observed'))));
 IF settled#>>'{record,status}' IS DISTINCT FROM 'succeeded' THEN RAISE EXCEPTION 'receipt_conflict'; END IF;
 UPDATE agent_action_records SET wecom_receipt_id=receipt,
   wecom_desktop_evidence=jsonb_build_object('session',p->>'session','outcome','ui_observed','draftTouched',true,'at',clock_timestamp())
 WHERE corp_id=a.corp_id AND action_id=a.action_id AND dispatch_attempt_id=a.dispatch_attempt_id
   AND wecom_permit=a.wecom_permit AND wecom_route=route AND wecom_receipt_id IS NULL AND wecom_desktop_evidence IS NULL;
 IF NOT FOUND AND settled#>>'{record,wecom_receipt_id}' IS DISTINCT FROM receipt THEN RAISE EXCEPTION 'receipt_changed'; END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.wecom_observe_reply(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_observe_reply(jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
