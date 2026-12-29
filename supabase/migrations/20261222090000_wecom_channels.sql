-- 企微渠道。先迁移再启用。保留 Stride 历史 ID、空来源和现有唯一约束。
ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS channel_type text,
  ADD COLUMN IF NOT EXISTS upstream_msgid text,
  ADD COLUMN IF NOT EXISTS archive_seq text,
  ADD COLUMN IF NOT EXISTS ingress_hash text,
  ADD COLUMN IF NOT EXISTS ingress_pending boolean,
  ADD COLUMN IF NOT EXISTS ingress_claim uuid,
  ADD COLUMN IF NOT EXISTS ingress_expires timestamptz,
  ADD COLUMN IF NOT EXISTS ingress_version text;

CREATE INDEX IF NOT EXISTS chat_messages_pending_receipt_idx
  ON public.chat_messages (created_at,message_id) WHERE ingress_pending IS TRUE;

ALTER TABLE public.system_config ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS wecom_config_private ON public.system_config;
CREATE POLICY wecom_config_private ON public.system_config AS RESTRICTIVE FOR ALL TO anon,authenticated
  USING (key <> 'hosting_member_config' AND NOT starts_with(key,'wecom_corp:'))
  WITH CHECK (key <> 'hosting_member_config' AND NOT starts_with(key,'wecom_corp:'));
CREATE UNIQUE INDEX IF NOT EXISTS wecom_archive_connection_uq ON public.system_config ((value->>'archiveConnectionId'))
  WHERE starts_with(key,'wecom_corp:');
CREATE UNIQUE INDEX IF NOT EXISTS wecom_archive_credential_uq ON public.system_config ((value->>'credentialRef'))
  WHERE starts_with(key,'wecom_corp:');

-- 成员资料里还有其它业务凭据。仅返回经过投影的关联，禁用账号的绑定不会消失。
CREATE OR REPLACE FUNCTION public.wecom_channel_directory() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 WITH corps AS (
   SELECT substr(key,12) AS id, value AS v FROM system_config WHERE starts_with(key,'wecom_corp:')
 ), bots AS (
   SELECT b.key AS id,b.value->'wecom' AS v
   FROM system_config s CROSS JOIN LATERAL jsonb_each(s.value->'members') b
   WHERE s.key='hosting_member_config' AND b.value ? 'wecom'
 )
 SELECT jsonb_build_object('corps',coalesce((SELECT jsonb_agg((v-'actor')||jsonb_build_object('corpId',id) ORDER BY id) FROM corps),'[]'),
 'accounts',coalesce((SELECT jsonb_agg((b.v-'actor')||jsonb_build_object(
 'imBotId',b.id,
 'memberActive',exists(SELECT FROM tenant_members t WHERE t.id::text=b.v->>'memberId' AND t.organization=b.v->>'tenantId'
 AND NOT t.disabled AND t.user_id IS NOT NULL AND (t.hosting_group_id IS NULL OR t.hosting_group_id=b.v->>'groupId')),
 'strideVerified',exists(SELECT FROM hosting_current_bots cb JOIN hosting_current_groups g USING(connection_id,group_id)
   WHERE cb.connection_id='stride-primary' AND cb.bot_im_id=b.id AND cb.group_id=b.v->>'groupId' AND g.tenant_id=b.v->>'tenantId'),
 'archiveVerified',exists(SELECT FROM hosting_current_bots cb JOIN hosting_current_groups g USING(connection_id,group_id)
   WHERE cb.connection_id=c.v->>'archiveConnectionId' AND cb.bot_im_id=b.id AND cb.group_id=b.v->>'groupId' AND g.tenant_id=b.v->>'tenantId')
 ) ORDER BY b.id) FROM bots b LEFT JOIN corps c ON c.id=b.v->>'corpId'),'[]'))
$$;
REVOKE ALL ON FUNCTION public.wecom_channel_directory() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_channel_directory() TO service_role;

-- 同一把事务锁保护主体、成员 JSON 和按时间生效的两张已有归属表。
CREATE OR REPLACE FUNCTION public.change_wecom_channel(p_actor uuid, p_change jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE
 k text:=p_change->>'id'; v jsonb:=p_change->'value'; prev jsonb; cfg jsonb; corp jsonb; conn text;
 rev integer:=(p_change->>'revision')::int; at_time timestamptz; grp text:=v->>'groupId'; org text:=v->>'tenantId';
BEGIN
 IF p_actor IS NULL OR k IS NULL OR k='' OR rev IS NULL OR rev<0 OR jsonb_typeof(v) IS DISTINCT FROM 'object'
 THEN RAISE EXCEPTION 'invalid_wecom_change'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('cake.wecom.directory'));
 at_time:=clock_timestamp();
 v:=v||jsonb_build_object('revision',rev+1,'actor',p_actor);
 IF p_change->>'kind'='corp' THEN
   SELECT value INTO prev FROM system_config WHERE key='wecom_corp:'||k FOR UPDATE;
   IF coalesce((prev->>'revision')::int,0)<>rev OR nullif(v->>'archiveConnectionId','') IS NULL OR v->>'archiveConnectionId'='stride-primary'
     OR (prev IS NOT NULL AND prev->>'archiveConnectionId' IS DISTINCT FROM v->>'archiveConnectionId')
     OR (prev IS NULL AND EXISTS(SELECT FROM hosting_group_ownership WHERE connection_id=v->>'archiveConnectionId'))
     OR ((v->>'archiveEnabled')::boolean AND nullif(v->>'credentialRef','') IS NULL)
   THEN RAISE EXCEPTION 'invalid_corp_revision_or_connection'; END IF;
   INSERT INTO system_config(key,value,description) VALUES('wecom_corp:'||k,v,'企微主体')
   ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=at_time;
   RETURN;
 END IF;
 IF p_change->>'kind' IS DISTINCT FROM 'account' OR v->>'channel' NOT IN ('wecom-stride','wecom-peashot')
   OR org IS NULL OR grp IS NULL OR nullif(v->>'employeeUserId','') IS NULL THEN RAISE EXCEPTION 'invalid_account'; END IF;
 SELECT value INTO STRICT corp FROM system_config WHERE key='wecom_corp:'||(v->>'corpId') FOR UPDATE;
 conn:=corp->>'archiveConnectionId';
 INSERT INTO system_config(key,value) VALUES('hosting_member_config','{"members":{}}') ON CONFLICT(key) DO NOTHING;
 SELECT value INTO STRICT cfg FROM system_config WHERE key='hosting_member_config' FOR UPDATE;
 prev:=cfg#>ARRAY['members',k,'wecom'];
 IF coalesce((prev->>'revision')::int,0)<>rev OR (prev IS NOT NULL AND (
   prev->>'corpId' IS DISTINCT FROM v->>'corpId' OR prev->>'employeeUserId' IS DISTINCT FROM v->>'employeeUserId' OR
   prev->>'tenantId' IS DISTINCT FROM org OR ((prev->>'hostingEnabled')::boolean AND
    (prev->>'memberId' IS DISTINCT FROM v->>'memberId' OR prev->>'groupId' IS DISTINCT FROM grp OR prev->>'channel' IS DISTINCT FROM v->>'channel'))))
 THEN RAISE EXCEPTION 'verify_rebinding_or_revision'; END IF;
 -- 关闭托管始终可行。存在未决动作时，禁止通过换渠道、换人或重启托管绕过核实。
 IF (prev IS NULL OR (v->>'hostingEnabled')::boolean OR prev->>'channel' IS DISTINCT FROM v->>'channel'
     OR prev->>'memberId' IS DISTINCT FROM v->>'memberId' OR prev->>'groupId' IS DISTINCT FROM grp)
   AND EXISTS (SELECT 1 FROM agent_action_records ar WHERE ar.account_id=k AND ar.mode='execute'
               AND ar.kind='wecom.reply_segment' AND ar.status IN ('unknown','executing'))
 THEN RAISE EXCEPTION 'unresolved_wecom_attempt'; END IF;
 IF EXISTS (SELECT FROM jsonb_each(cfg->'members') x WHERE x.key<>k AND
 ((x.value#>>'{wecom,corpId}'=v->>'corpId' AND x.value#>>'{wecom,employeeUserId}'=v->>'employeeUserId')
 OR x.value#>>'{wecom,memberId}'=v->>'memberId')) THEN RAISE EXCEPTION 'wecom_duplicate_binding'; END IF;
 IF v ? 'memberId' AND (prev IS NULL OR (v->>'hostingEnabled')::boolean
    OR prev->>'memberId' IS DISTINCT FROM v->>'memberId' OR prev->>'groupId' IS DISTINCT FROM grp)
    AND NOT EXISTS (SELECT FROM tenant_members WHERE id=(v->>'memberId')::uuid
   AND organization=org AND NOT disabled AND user_id IS NOT NULL AND (hosting_group_id IS NULL OR hosting_group_id=grp) FOR SHARE)
 THEN RAISE EXCEPTION 'member_unavailable'; END IF;
 IF EXISTS(SELECT FROM hosting_current_bots cb JOIN hosting_current_groups g USING(connection_id,group_id)
    WHERE cb.connection_id='stride-primary' AND cb.bot_im_id=k AND (g.tenant_id IS DISTINCT FROM org OR cb.group_id<>grp))
 THEN RAISE EXCEPTION 'conflicting_stride_owner'; END IF;
 IF (v->>'hostingEnabled')::boolean THEN
   IF prev IS NULL OR (v->>'channel'='wecom-peashot' AND (NOT coalesce((corp->>'archiveEnabled')::boolean,false) OR v->>'memberId' IS NULL))
   OR (v->>'channel'='wecom-stride' AND NOT EXISTS (SELECT FROM hosting_current_bots cb JOIN hosting_current_groups g USING(connection_id,group_id)
     WHERE cb.connection_id='stride-primary' AND cb.bot_im_id=k AND cb.group_id=grp AND g.tenant_id=org))
   THEN RAISE EXCEPTION 'verify_binding_before_enabling'; END IF;
 END IF;
 IF EXISTS (SELECT FROM hosting_current_groups WHERE connection_id=conn AND group_id=grp AND tenant_id IS DISTINCT FROM org)
 THEN RAISE EXCEPTION 'conflicting_wecom_owner'; END IF;
 INSERT INTO hosting_group_ownership(connection_id,group_id,tenant_id,effective_from)
 SELECT conn,grp,org,at_time WHERE NOT EXISTS (SELECT FROM hosting_current_groups WHERE connection_id=conn AND group_id=grp);
 INSERT INTO hosting_bot_memberships(connection_id,bot_im_id,group_id,effective_from)
 SELECT conn,k,grp,at_time WHERE NOT EXISTS (SELECT FROM hosting_current_bots WHERE connection_id=conn AND bot_im_id=k AND group_id=grp);
 v:=v||jsonb_build_object('effectiveAt',at_time);
 UPDATE system_config SET value=jsonb_set(cfg,'{members}',coalesce(cfg->'members','{}')||
   jsonb_build_object(k,coalesce(cfg#>ARRAY['members',k],'{}')||jsonb_build_object('wecom',v))),
   updated_at=at_time WHERE key='hosting_member_config';
END $$;
REVOKE ALL ON FUNCTION public.change_wecom_channel(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.change_wecom_channel(uuid,jsonb) TO service_role;

-- 首次迁移按小批次核验。预览走同一事务约束，回滚子事务，不留下绑定或历史变更。
CREATE OR REPLACE FUNCTION public.wecom_stride_batch(p_actor uuid,p_items jsonb,p_apply boolean) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE item jsonb; cmd jsonb;
BEGIN
 IF p_actor IS NULL OR p_apply IS NULL OR jsonb_typeof(p_items) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 25 THEN RAISE EXCEPTION 'invalid_batch'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('cake.wecom.directory'));
 BEGIN
   FOR item IN SELECT jsonb_array_elements(p_items) LOOP
     IF item#>>'{value,channel}' IS DISTINCT FROM 'wecom-stride' OR item#>>'{value,hostingEnabled}' IS DISTINCT FROM 'true'
       OR NOT EXISTS(SELECT FROM system_config WHERE key='wecom_corp:'||(item#>>'{value,corpId}') AND value->'revision'=item->'corpRevision')
     THEN RAISE EXCEPTION 'unverified_batch'; END IF;
     cmd:=jsonb_build_object('kind','account','id',item->>'id','revision',0,'value',item->'value');
     PERFORM change_wecom_channel(p_actor,jsonb_set(cmd,'{value,hostingEnabled}','false'));
     PERFORM change_wecom_channel(p_actor,jsonb_set(cmd,'{revision}','1'));
   END LOOP;
   IF NOT p_apply THEN RAISE EXCEPTION USING ERRCODE='PS001',MESSAGE='preview_only'; END IF;
 EXCEPTION WHEN SQLSTATE 'PS001' THEN
   IF p_apply THEN RAISE; END IF;
 END;
END $$;
REVOKE ALL ON FUNCTION public.wecom_stride_batch(uuid,jsonb,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_stride_batch(uuid,jsonb,boolean) TO service_role;

-- 连接映射由服务端持久化，历史记录不会随托管账号重新选路。
CREATE OR REPLACE FUNCTION public.wecom_source_on_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
 NEW.channel_type:=CASE WHEN NEW.hosting_connection_id='stride-primary' THEN 'wecom-stride'
   WHEN EXISTS (SELECT FROM system_config WHERE starts_with(key,'wecom_corp:') AND value->>'archiveConnectionId'=NEW.hosting_connection_id)
   THEN 'wecom-peashot' END;
 IF NEW.ingress_hash IS NOT NULL AND NEW.channel_type IS NULL THEN RAISE EXCEPTION 'unregistered_inbound_source'; END IF;
 IF NEW.channel_type='wecom-peashot' AND NOT EXISTS(
   SELECT FROM hosting_bot_memberships b WHERE b.connection_id=NEW.hosting_connection_id AND b.bot_im_id=NEW.im_bot_id
     AND b.effective_from<=NEW.timestamp AND b.group_id IS NOT NULL
     AND b.effective_from=(SELECT max(effective_from) FROM hosting_bot_memberships
       WHERE connection_id=b.connection_id AND bot_im_id=b.bot_im_id AND effective_from<=NEW.timestamp))
 THEN RAISE EXCEPTION 'archive_bot_not_registered'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wecom_source_on_insert ON public.chat_messages;
CREATE TRIGGER wecom_source_on_insert BEFORE INSERT ON public.chat_messages FOR EACH ROW EXECUTE FUNCTION public.wecom_source_on_insert();
CREATE OR REPLACE VIEW public.tenant_visible_chat_messages WITH (security_invoker=true) AS
 SELECT * FROM public.chat_messages WHERE tenant_id IS NOT NULL;


-- 每个新动作与既有动作账本同一事务选路。已经开始的动作只能复用原路。
ALTER TABLE public.agent_action_records ADD COLUMN IF NOT EXISTS wecom_route jsonb,
 ADD COLUMN IF NOT EXISTS wecom_permit jsonb, ADD COLUMN IF NOT EXISTS wecom_desktop_evidence jsonb,
 ADD COLUMN IF NOT EXISTS wecom_receipt_id text;
CREATE INDEX IF NOT EXISTS wecom_unresolved_by_account ON public.agent_action_records(account_id)
 WHERE mode='execute' AND kind='wecom.reply_segment' AND status IN ('unknown','executing');
CREATE UNIQUE INDEX IF NOT EXISTS wecom_once_per_receipt ON public.agent_action_records(wecom_receipt_id)
 WHERE wecom_receipt_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.wecom_delivery_route(bot text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('imBotId',bot,'employeeUserId',b->>'employeeUserId',
  'tenantId',b->>'tenantId','memberId',b->>'memberId','corpId',b->>'corpId','channel',b->>'channel',
  'connectionId',CASE b->>'channel' WHEN 'wecom-stride' THEN 'stride-primary' ELSE c->>'archiveConnectionId' END,
  'revision',b->'revision','corpRevision',c->'revision'))
 FROM (SELECT value#>ARRAY['members',bot,'wecom'] AS b FROM system_config WHERE key='hosting_member_config') a
 JOIN LATERAL (SELECT value AS c FROM system_config WHERE key='wecom_corp:'||(b->>'corpId')) d ON true
$$;
REVOKE ALL ON FUNCTION public.wecom_delivery_route(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_delivery_route(text) TO service_role;

CREATE OR REPLACE FUNCTION public.freeze_wecom_route() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
 IF NEW.kind='wecom.reply_segment' AND NEW.mode='execute' THEN
  NEW.wecom_route:=coalesce(wecom_delivery_route(NEW.account_id),
      '{"channel":"wecom-stride","connectionId":"stride-primary","legacy":true}'::jsonb);
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS freeze_wecom_route ON public.agent_action_records;
CREATE TRIGGER freeze_wecom_route BEFORE INSERT ON public.agent_action_records
 FOR EACH ROW EXECUTE FUNCTION public.freeze_wecom_route();

-- 只有受信服务能够申请一次许可。旧租约、过期回合、已撤销绑定或更新的会话内容都拒绝。
CREATE OR REPLACE FUNCTION public.wecom_issue_permit(p jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE a agent_action_records; t agent_reply_turns; route jsonb:=p->'route'; last_id text;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('cake.wecom.directory'));
 SELECT * INTO STRICT t FROM agent_reply_turns WHERE corp_id=p->>'corpId' AND logical_turn_id=p->>'turn' FOR UPDATE;
 SELECT * INTO STRICT a FROM agent_action_records WHERE corp_id=t.corp_id AND action_id=p->>'action' FOR UPDATE;
 IF (a.kind='wecom.reply_segment' AND a.mode='execute' AND a.status='executing' AND a.next_check_at>clock_timestamp()
    AND a.dispatch_attempt_id=p->>'attempt' AND a.request_id=p->>'request' AND a.wecom_route=route AND a.wecom_permit IS NULL
    AND a.account_id=t.account_id AND a.logical_turn_id=t.logical_turn_id AND a.chat_id=t.chat_id AND t.mode='execute'
    AND t.generation_until>clock_timestamp() AND t.status='planned' AND t.owner=p->>'owner' AND t.fence=(p->>'fence')::integer
    AND (p->>'until')::timestamptz>clock_timestamp() AND (p->>'until')::timestamptz<=clock_timestamp()+interval '60 seconds'
    AND route->>'channel'='wecom-peashot' AND route=wecom_delivery_route(a.account_id)
    AND EXISTS (SELECT 1 FROM tenant_members tm WHERE tm.id::text=route->>'memberId'
                AND tm.user_id::text=p->>'userId' AND NOT tm.disabled AND tm.organization=route->>'tenantId' FOR SHARE)
    AND t.recovery->>'tenantId'=route->>'tenantId' AND route->>'corpId'=a.corp_id
    AND EXISTS(SELECT FROM jsonb_array_elements(wecom_channel_directory()->'accounts') b
      WHERE b->>'imBotId'=a.account_id AND b->>'memberActive'='true' AND b->>'hostingEnabled'='true' AND b->>'archiveVerified'='true')
    AND EXISTS(SELECT FROM system_config WHERE key='wecom_corp:'||a.corp_id AND value->>'archiveEnabled'='true')
   ) IS NOT TRUE THEN RETURN false; END IF;
 SELECT message_id INTO last_id FROM chat_messages WHERE tenant_id=route->>'tenantId' AND hosting_connection_id=route->>'connectionId'
    AND im_bot_id=a.account_id AND chat_id=a.chat_id AND archive_seq IS NOT NULL ORDER BY archive_seq::numeric DESC LIMIT 1;
 IF last_id IS NULL OR last_id IS DISTINCT FROM t.input_ids[cardinality(t.input_ids)] THEN RETURN false; END IF;
 UPDATE agent_action_records SET wecom_permit=jsonb_build_object('session',p->>'session','attempt',a.dispatch_attempt_id,
   'permit',p->>'permit','until',p->>'until','issuedAt',clock_timestamp()) WHERE corp_id=a.corp_id AND action_id=a.action_id;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.wecom_issue_permit(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_issue_permit(jsonb) TO service_role;

-- 无原请求关联的气泡或同文存档永不自动结算。由管理员核实原尝试和唯一外部凭证后追加既有证据。
CREATE OR REPLACE FUNCTION public.wecom_confirm_receipt(p_actor uuid,p jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE a agent_action_records; m chat_messages; receipt text:=p->>'messageId';
BEGIN
 SELECT * INTO STRICT a FROM agent_action_records WHERE corp_id=p->>'corpId' AND request_id=p->>'requestId'
  AND dispatch_attempt_id=p->>'attemptId' AND kind='wecom.reply_segment' FOR UPDATE;
 IF p_actor IS NULL OR a.wecom_permit IS NULL OR a.wecom_route->>'channel' IS DISTINCT FROM 'wecom-peashot'
   OR a.wecom_permit->>'attempt' IS DISTINCT FROM a.dispatch_attempt_id THEN RETURN false; END IF;
 IF a.wecom_receipt_id IS NOT NULL THEN RETURN a.wecom_receipt_id=receipt; END IF;
 IF a.status NOT IN ('executing','unknown') THEN RETURN false; END IF;
 SELECT * INTO STRICT m FROM chat_messages WHERE message_id=receipt AND chat_id=a.chat_id AND im_bot_id=a.account_id
  AND tenant_id=a.wecom_route->>'tenantId' AND hosting_connection_id=a.wecom_route->>'connectionId'
  AND is_self AND upstream_msgid IS NOT NULL AND archive_seq IS NOT NULL
  AND content=a.intent#>>'{parameters,text}' AND "timestamp">=(a.wecom_permit->>'issuedAt')::timestamptz-interval '1 second'
  AND "timestamp"<=(a.wecom_permit->>'until')::timestamptz+interval '10 seconds';
 IF EXISTS(SELECT FROM chat_messages WHERE chat_id=a.chat_id AND tenant_id=m.tenant_id AND im_bot_id=a.account_id
    AND message_id<>receipt AND is_self AND content=m.content
    AND "timestamp" BETWEEN (a.wecom_permit->>'issuedAt')::timestamptz-interval '1 second'
    AND (a.wecom_permit->>'until')::timestamptz+interval '10 seconds') THEN RETURN false; END IF;
 PERFORM store_action_completion(a.corp_id,a.action_id,a.dispatch_attempt_id,jsonb_build_object(
  'status','succeeded','result',jsonb_build_object('stage','delivery_callback','channelMessageId',receipt),
  'evidence',jsonb_build_object('kind','completed','externalId',receipt,'requestTerminated',true,'detail','wecom_verified_by_operator')));
 UPDATE agent_action_records SET wecom_receipt_id=receipt,
   wecom_desktop_evidence=coalesce(wecom_desktop_evidence,'{}')||jsonb_build_object('confirmedBy',p_actor,'confirmedAt',clock_timestamp()),
   next_check_at=CASE WHEN status='unknown' THEN now() ELSE next_check_at END
  WHERE corp_id=a.corp_id AND action_id=a.action_id;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.wecom_confirm_receipt(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_confirm_receipt(uuid,jsonb) TO service_role;


CREATE OR REPLACE FUNCTION public.wecom_archive_tail(p_tenant text,p_connection text,p_bot text,p_chat text)
RETURNS TABLE(message_id text,upstream_msgid text,archive_seq text,chat_id text,im_contact_id text,external_user_id text,
 "timestamp" timestamptz,content text,is_self boolean,contact_type text,message_type text)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT m.message_id::text,m.upstream_msgid,m.archive_seq,m.chat_id::text,m.im_contact_id::text,m.external_user_id::text,
 m.timestamp,m.content::text,m.is_self,m.contact_type::text,m.message_type::text FROM chat_messages m
 WHERE m.tenant_id=p_tenant AND m.hosting_connection_id=p_connection AND m.im_bot_id=p_bot AND m.chat_id=p_chat AND m.archive_seq IS NOT NULL
 ORDER BY m.archive_seq::numeric DESC LIMIT 5
$$;
REVOKE ALL ON FUNCTION public.wecom_archive_tail(text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_archive_tail(text,text,text,text) TO service_role;
CREATE INDEX IF NOT EXISTS chat_archive_order_idx ON public.chat_messages
 (tenant_id,hosting_connection_id,im_bot_id,chat_id,(archive_seq::numeric) DESC) WHERE archive_seq IS NOT NULL;

-- 历史无连接时保留未知。只认已知准确值，不按连接名猜测。
CREATE OR REPLACE FUNCTION public.wecom_message_counts(p_start timestamptz,p_end timestamptz,p_tenant text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object(
 'wecom-stride',count(*) FILTER(WHERE hosting_connection_id='stride-primary'),
 'wecom-peashot',count(*) FILTER(WHERE channel_type='wecom-peashot'),
 'unknown',count(*) FILTER(WHERE hosting_connection_id IS DISTINCT FROM 'stride-primary' AND channel_type IS DISTINCT FROM 'wecom-peashot'))
 FROM chat_messages WHERE "timestamp">=p_start AND "timestamp"<p_end AND (p_tenant IS NULL OR tenant_id=p_tenant)
$$;
REVOKE ALL ON FUNCTION public.wecom_message_counts(timestamptz,timestamptz,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_message_counts(timestamptz,timestamptz,text) TO service_role;
CREATE OR REPLACE FUNCTION public.tenant_dashboard_chat_read(
  p_kind text, p_tenant_id text, p_start date, p_end date, p_params jsonb
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = public, pg_temp SET statement_timeout = '4s'
AS $$
DECLARE v_result jsonb;
  v_start timestamptz := p_start::timestamp AT TIME ZONE 'Asia/Shanghai';
  v_end timestamptz := (p_end + 1)::timestamp AT TIME ZONE 'Asia/Shanghai';
  v_limit int := least(greatest(coalesce((p_params->>'limit')::int,600),1),600);
BEGIN
  IF p_tenant_id IS NULL OR p_start IS NULL OR p_end IS NULL OR p_start>p_end OR p_end-p_start>365 THEN
    RAISE EXCEPTION 'invalid tenant or bounded range';
  END IF;
  IF p_kind = 'messages' THEN
    SELECT jsonb_build_object('chatId',p_params->>'chatId','messages',coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.timestamp),'[]')) INTO v_result FROM (
      SELECT message_id AS id,message_id AS "messageId",chat_id AS "chatId",role,content,
        extract(epoch FROM timestamp)*1000 AS timestamp,candidate_name AS "candidateName",manager_name AS "managerName",
        message_type AS "messageType",source,
        CASE WHEN hosting_connection_id='stride-primary' THEN 'wecom-stride' ELSE channel_type END AS "channelType",is_self AS "isSelf",avatar,contact_type AS "contactType",
        public.center_chat_media_payload(payload,message_type) AS payload
      FROM public.tenant_visible_chat_messages WHERE tenant_id=p_tenant_id AND chat_id=p_params->>'chatId'
      ORDER BY timestamp DESC LIMIT 2000
    ) m;
  ELSIF p_kind = 'chat-stats' THEN
    SELECT jsonb_build_object('byChannel',public.wecom_message_counts(v_start,v_end,p_tenant_id),'totalSessions',count(DISTINCT chat_id),'totalMessages',count(*),
      'activeSessions',count(DISTINCT chat_id) FILTER(WHERE timestamp>now()-interval '1 hour')) INTO v_result
      FROM public.tenant_visible_chat_messages WHERE tenant_id=p_tenant_id AND timestamp>=v_start AND timestamp<v_end;
  ELSIF p_kind = 'sessions' THEN
    WITH sessions AS MATERIALIZED (
      SELECT chat_id,max(candidate_name) AS candidate_name,max(manager_name) AS manager_name,count(*) AS cnt,max(timestamp) AS last_at
      FROM public.tenant_visible_chat_messages WHERE tenant_id=p_tenant_id AND timestamp>=v_start AND timestamp<v_end
      GROUP BY chat_id
    ), filtered AS MATERIALIZED (
      SELECT * FROM sessions WHERE coalesce(p_params->>'search','')='' OR
        strpos(lower(coalesce(candidate_name,'')||' '||coalesce(manager_name,'')||' '||chat_id),lower(p_params->>'search'))>0
    ), page AS (
      SELECT * FROM filtered WHERE p_params->>'cursorTimestamp' IS NULL OR
        (last_at,chat_id)<((p_params->>'cursorTimestamp')::timestamptz,p_params->>'cursorChatId')
      ORDER BY last_at DESC,chat_id DESC LIMIT v_limit
    ), rows AS (
      SELECT p.chat_id AS "chatId",p.candidate_name AS "candidateName",p.manager_name AS "managerName",p.cnt AS "messageCount",
        extract(epoch FROM p.last_at)*1000 AS "lastTimestamp",m.content AS "lastMessage",m.avatar,m.contact_type AS "contactType"
      FROM page p LEFT JOIN LATERAL (
        SELECT content,avatar,contact_type FROM public.tenant_visible_chat_messages
        WHERE tenant_id=p_tenant_id AND chat_id=p.chat_id AND timestamp>=v_start AND timestamp<v_end
        ORDER BY timestamp DESC LIMIT 1
      ) m ON true ORDER BY p.last_at DESC,p.chat_id DESC
    ), tail AS (SELECT * FROM page ORDER BY last_at,chat_id LIMIT 1)
    SELECT jsonb_build_object('sessions',(SELECT coalesce(jsonb_agg(to_jsonb(rows)),'[]') FROM rows),
      'total',(SELECT count(*) FROM filtered),'nextCursor',
      CASE WHEN EXISTS(SELECT 1 FROM filtered f,tail t WHERE (f.last_at,f.chat_id)<(t.last_at,t.chat_id))
      THEN (SELECT jsonb_build_object('timestamp',last_at,'chatId',chat_id) FROM tail) ELSE NULL END) INTO v_result;
  ELSIF p_kind='chat-trend' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.date),'[]') INTO v_result FROM (
      SELECT (timestamp AT TIME ZONE 'Asia/Shanghai')::date AS date,count(*) AS "messageCount",count(DISTINCT chat_id) AS "sessionCount"
      FROM public.tenant_visible_chat_messages WHERE tenant_id=p_tenant_id AND timestamp>=v_start AND timestamp<v_end GROUP BY 1
    ) t;
  ELSE RAISE EXCEPTION 'unsupported center chat read'; END IF;
  RETURN v_result;
END $$;

REVOKE ALL ON FUNCTION public.tenant_dashboard_chat_read(text,text,date,date,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_dashboard_chat_read(text,text,date,date,jsonb) TO service_role;
