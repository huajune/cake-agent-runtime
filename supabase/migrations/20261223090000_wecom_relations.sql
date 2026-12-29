-- 旧配置仅保留作核对。没有权威身份证据的账号不自动迁入。
CREATE TABLE IF NOT EXISTS public.wecom_corporations (
  corp_id text PRIMARY KEY CHECK (corp_id ~ '^[A-Za-z0-9][A-Za-z0-9_@.-]{0,79}$' AND corp_id <> 'group_callback_org'),
  name text NOT NULL CHECK (name ~ '[^[:space:]]' AND length(name)<=80),
  archive_connection_id text NOT NULL UNIQUE CHECK (archive_connection_id ~ '^[A-Za-z0-9][A-Za-z0-9_@.-]{0,95}$' AND archive_connection_id <> 'stride-primary'),
  archive_enabled boolean NOT NULL DEFAULT false,
  credential_ref text UNIQUE CHECK (credential_ref ~ '^[A-Za-z0-9][A-Za-z0-9_@.-]{0,95}$'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  CHECK (NOT archive_enabled OR credential_ref IS NOT NULL)
);
CREATE TABLE IF NOT EXISTS public.hosting_accounts (
  bot_im_id text PRIMARY KEY CHECK (bot_im_id ~ '^[A-Za-z0-9][A-Za-z0-9_@.-]{0,95}$'),
  corp_id text NOT NULL REFERENCES public.wecom_corporations(corp_id) ON DELETE RESTRICT,
  employee_user_id text NOT NULL CHECK (employee_user_id ~ '^[A-Za-z0-9][A-Za-z0-9_@.-]{0,95}$'),
  tenant_id text NOT NULL REFERENCES public.tenants(id) ON DELETE RESTRICT CHECK(tenant_id ~ '[^[:space:]]'),
  group_id text NOT NULL CHECK (group_id ~ '^[A-Za-z0-9][A-Za-z0-9_@.-]{0,95}$'),
  member_id uuid REFERENCES public.tenant_members(id) ON DELETE RESTRICT,
  channel text NOT NULL CHECK (channel IN ('wecom-stride','wecom-peashot')),
  hosting_enabled boolean NOT NULL DEFAULT false,
  effective_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  UNIQUE(corp_id,employee_user_id),
  CHECK (NOT hosting_enabled OR channel <> 'wecom-peashot' OR member_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS hosting_accounts_member_uq ON public.hosting_accounts(member_id) WHERE member_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS hosting_accounts_scope ON public.hosting_accounts(tenant_id,group_id);
ALTER TABLE public.wecom_corporations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hosting_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.wecom_corporations,public.hosting_accounts FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.wecom_corporations,public.hosting_accounts TO service_role;

CREATE OR REPLACE FUNCTION public.wecom_revision_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 IF TG_TABLE_NAME='hosting_accounts' THEN
   IF (NEW.bot_im_id,NEW.corp_id,NEW.employee_user_id,NEW.tenant_id) IS DISTINCT FROM
      (OLD.bot_im_id,OLD.corp_id,OLD.employee_user_id,OLD.tenant_id) THEN RAISE EXCEPTION 'immutable_account'; END IF;
   NEW.effective_at:=CASE WHEN (NEW.group_id,NEW.member_id,NEW.channel,NEW.hosting_enabled) IS DISTINCT FROM
      (OLD.group_id,OLD.member_id,OLD.channel,OLD.hosting_enabled) THEN clock_timestamp() ELSE OLD.effective_at END;
 ELSIF (NEW.corp_id,NEW.archive_connection_id) IS DISTINCT FROM (OLD.corp_id,OLD.archive_connection_id)
   THEN RAISE EXCEPTION 'immutable_connection';
 END IF;
 NEW.revision:=OLD.revision+1;
 NEW.created_at:=OLD.created_at;
 NEW.updated_at:=clock_timestamp();
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wecom_revision ON public.wecom_corporations;
CREATE TRIGGER wecom_revision BEFORE UPDATE ON public.wecom_corporations FOR EACH ROW EXECUTE FUNCTION public.wecom_revision_guard();
DROP TRIGGER IF EXISTS wecom_revision ON public.hosting_accounts;
CREATE TRIGGER wecom_revision BEFORE UPDATE ON public.hosting_accounts FOR EACH ROW EXECUTE FUNCTION public.wecom_revision_guard();

CREATE OR REPLACE FUNCTION public.wecom_channel_directory() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object('corps',coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
  'corpId',corp_id,'name',name,'archiveConnectionId',archive_connection_id,'archiveEnabled',archive_enabled,
  'credentialRef',credential_ref,'revision',revision)) ORDER BY corp_id) FROM wecom_corporations),'[]'),
 'accounts',coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
  'imBotId',a.bot_im_id,'corpId',a.corp_id,'employeeUserId',a.employee_user_id,'tenantId',a.tenant_id,
  'groupId',a.group_id,'memberId',a.member_id,'channel',a.channel,'hostingEnabled',a.hosting_enabled,
  'effectiveAt',a.effective_at,'revision',a.revision,
  'memberActive',m.user_id IS NOT NULL,
  'strideVerified',exists(SELECT FROM hosting_current_bots b JOIN hosting_current_groups g USING(connection_id,group_id)
    WHERE b.connection_id='stride-primary' AND b.bot_im_id=a.bot_im_id AND b.group_id=a.group_id AND g.tenant_id=a.tenant_id),
  'archiveVerified',exists(SELECT FROM hosting_current_bots b JOIN hosting_current_groups g USING(connection_id,group_id)
    WHERE b.connection_id=c.archive_connection_id AND b.bot_im_id=a.bot_im_id AND b.group_id=a.group_id AND g.tenant_id=a.tenant_id)
 )) ORDER BY a.bot_im_id) FROM hosting_accounts a JOIN wecom_corporations c USING(corp_id)
 LEFT JOIN tenant_members m ON m.id=a.member_id AND m.organization=a.tenant_id AND NOT m.disabled
   AND (m.hosting_group_id IS NULL OR m.hosting_group_id=a.group_id)),'[]'))
$$;

CREATE OR REPLACE FUNCTION public.wecom_check_admin(actor uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF NOT EXISTS (SELECT FROM tenant_members WHERE user_id=actor AND NOT disabled AND login_name='cakeadmin'
   AND organization='headquarters' FOR SHARE) THEN RAISE insufficient_privilege; END IF;
END $$;
REVOKE ALL ON FUNCTION public.wecom_check_admin(uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.change_wecom_channel(p_actor uuid, p_change jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET statement_timeout='5s' AS $$
DECLARE
 k text:=p_change->>'id'; v jsonb:=p_change->'value'; rev integer:=(p_change->>'revision')::int;
 a hosting_accounts; c wecom_corporations; grp text:=v->>'groupId'; org text:=v->>'tenantId';
 ch text:=v->>'channel'; emp text:=v->>'employeeUserId'; member uuid:=(v->>'memberId')::uuid;
 enabled boolean:=coalesce((v->>'hostingEnabled')::boolean,false);
 conn text:=v->>'archiveConnectionId'; stopping boolean; at_time timestamptz;
BEGIN
 PERFORM wecom_check_admin(p_actor);
 IF k IS NULL OR rev IS NULL OR rev<0 OR jsonb_typeof(v) IS DISTINCT FROM 'object'
 THEN RAISE EXCEPTION 'invalid_wecom_change'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('cake.wecom.directory'));
 IF p_change->>'kind'='corp' THEN
   SELECT * INTO c FROM wecom_corporations WHERE corp_id=k FOR UPDATE;
   IF coalesce(c.revision,0)<>rev OR (rev>0 AND conn IS DISTINCT FROM c.archive_connection_id)
     THEN RAISE EXCEPTION 'invalid_corp_revision_or_connection'; END IF;
   IF rev=0 THEN
     PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.'||conn,0));
     IF EXISTS(SELECT FROM hosting_group_ownership WHERE connection_id=conn)
       OR EXISTS(SELECT FROM hosting_bot_memberships WHERE connection_id=conn)
       OR EXISTS(SELECT FROM hosting_directory_scans WHERE connection_id=conn)
       THEN RAISE EXCEPTION 'occupied_connection'; END IF;
     INSERT INTO wecom_corporations(corp_id,name,archive_connection_id,archive_enabled,credential_ref,updated_by)
       VALUES(k,v->>'name',conn,coalesce((v->>'archiveEnabled')::boolean,false),v->>'credentialRef',p_actor);
   ELSE
     UPDATE wecom_corporations SET name=v->>'name',archive_enabled=(v->>'archiveEnabled')::boolean,
       credential_ref=v->>'credentialRef',updated_by=p_actor WHERE corp_id=k AND revision=rev;
   END IF;
   RETURN;
 END IF;
 IF p_change->>'kind' IS DISTINCT FROM 'account' OR ch IS NULL OR org IS NULL OR grp IS NULL OR emp IS NULL
   THEN RAISE EXCEPTION 'invalid_account'; END IF;
 SELECT * INTO STRICT c FROM wecom_corporations WHERE corp_id=v->>'corpId' FOR UPDATE;
 SELECT * INTO a FROM hosting_accounts WHERE bot_im_id=k FOR UPDATE;
 IF coalesce(a.revision,0)<>rev OR (rev>0 AND ((a.corp_id,a.employee_user_id,a.tenant_id) IS DISTINCT FROM (c.corp_id,emp,org)
   OR (a.hosting_enabled AND (a.group_id,a.member_id,a.channel) IS DISTINCT FROM (grp,member,ch))))
   THEN RAISE EXCEPTION 'verify_rebinding_or_revision'; END IF;
 stopping:=rev>0 AND NOT enabled AND (a.group_id,a.member_id,a.channel) IS NOT DISTINCT FROM (grp,member,ch);
 IF NOT stopping THEN
   IF EXISTS (SELECT FROM agent_action_records ar WHERE ar.account_id=k AND ar.mode='execute'
       AND ar.kind='wecom.reply_segment' AND ar.status IN ('unknown','executing'))
     THEN RAISE EXCEPTION 'unresolved_wecom_attempt'; END IF;
   IF member IS NOT NULL AND NOT EXISTS (SELECT FROM tenant_members WHERE id=member AND organization=org
     AND NOT disabled AND user_id IS NOT NULL AND (hosting_group_id IS NULL OR hosting_group_id=grp) FOR UPDATE)
     THEN RAISE EXCEPTION 'member_unavailable'; END IF;
   IF enabled AND (rev=0 OR (ch='wecom-peashot' AND (NOT c.archive_enabled OR member IS NULL)))
     THEN RAISE EXCEPTION 'verify_binding_before_enabling'; END IF;
   PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.stride-primary',0));
   IF ch='wecom-stride' AND NOT EXISTS(SELECT FROM hosting_current_bots b JOIN hosting_current_groups g USING(connection_id,group_id)
     WHERE b.connection_id='stride-primary' AND b.bot_im_id=k AND b.group_id=grp AND g.tenant_id=org)
     THEN RAISE EXCEPTION 'verify_binding_before_enabling'; END IF;
   IF EXISTS (SELECT FROM hosting_current_bots b LEFT JOIN hosting_current_groups g USING(connection_id,group_id)
       WHERE b.connection_id='stride-primary' AND b.bot_im_id=k AND (g.tenant_id IS DISTINCT FROM org OR b.group_id IS DISTINCT FROM grp))
     THEN RAISE EXCEPTION 'conflicting_stride_owner'; END IF;
   conn:=c.archive_connection_id;
   PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.'||conn,0));
   at_time:=clock_timestamp();
   IF EXISTS(SELECT FROM hosting_current_groups WHERE connection_id=conn AND group_id=grp AND tenant_id IS DISTINCT FROM org)
      OR EXISTS(SELECT FROM hosting_current_bots WHERE connection_id=conn AND bot_im_id=k
             AND (rev=0 OR group_id IS DISTINCT FROM a.group_id))
     THEN RAISE EXCEPTION 'conflicting_wecom_owner'; END IF;
   INSERT INTO hosting_group_ownership(connection_id,group_id,tenant_id,effective_from)
     SELECT conn,grp,org,at_time WHERE NOT EXISTS (SELECT FROM hosting_current_groups WHERE connection_id=conn AND group_id=grp);
   INSERT INTO hosting_bot_memberships(connection_id,bot_im_id,group_id,effective_from)
     SELECT conn,k,grp,at_time WHERE NOT EXISTS (SELECT FROM hosting_current_bots WHERE connection_id=conn AND bot_im_id=k AND group_id=grp);
 END IF;
 IF rev=0 THEN
   INSERT INTO hosting_accounts(bot_im_id,corp_id,employee_user_id,tenant_id,group_id,member_id,channel,hosting_enabled,updated_by)
     VALUES(k,c.corp_id,emp,org,grp,member,ch,enabled,p_actor);
 ELSE
   UPDATE hosting_accounts SET group_id=grp,member_id=member,channel=ch,hosting_enabled=enabled,updated_by=p_actor
     WHERE bot_im_id=k AND revision=rev;
 END IF;
EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'wecom_duplicate_binding';
END $$;

-- 预览走真实约束，用子事务整体回滚。相同管理员对原批次重试只允许完全一致的初始登记。
-- 新增数由持锁事务返回。两个请求同时确认同一预览时，只有一个能报告新增。
DROP FUNCTION IF EXISTS public.wecom_stride_batch(uuid,jsonb,boolean);
CREATE FUNCTION public.wecom_stride_batch(p_actor uuid,p_items jsonb,p_apply boolean) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET statement_timeout='8s' AS $$
DECLARE inserted integer:=0; item jsonb; cmd jsonb; v jsonb; a hosting_accounts; enabled boolean;
BEGIN
 PERFORM wecom_check_admin(p_actor);
 IF p_apply IS NULL OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 25
 OR (SELECT count(DISTINCT x->>'id') FROM jsonb_array_elements(p_items) x)<>jsonb_array_length(p_items)
 THEN RAISE EXCEPTION 'invalid_batch'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('cake.wecom.directory'));
 PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.stride-primary',0));
 BEGIN
   FOR item IN SELECT jsonb_array_elements(p_items) LOOP
     v:=item->'value';
     IF v->>'channel' IS DISTINCT FROM 'wecom-stride' OR jsonb_typeof(v->'hostingEnabled') IS DISTINCT FROM 'boolean'
       OR v ? 'memberId' OR NOT EXISTS (SELECT FROM wecom_corporations WHERE corp_id=v->>'corpId'
         AND revision=(item->>'corpRevision')::int FOR UPDATE)
       OR NOT EXISTS (SELECT FROM hosting_current_bots b JOIN hosting_current_groups g USING(connection_id,group_id)
         WHERE b.connection_id='stride-primary' AND b.bot_im_id=item->>'id' AND b.group_id=v->>'groupId' AND g.tenant_id=v->>'tenantId')
       OR EXISTS (SELECT FROM agent_action_records WHERE account_id=item->>'id' AND mode='execute'
         AND kind='wecom.reply_segment' AND status IN ('unknown','executing'))
       THEN RAISE EXCEPTION 'unverified_batch'; END IF;
     enabled:=(v->>'hostingEnabled')::boolean;
     SELECT * INTO a FROM hosting_accounts WHERE bot_im_id=item->>'id' FOR UPDATE;
     IF FOUND THEN
       IF NOT p_apply OR (a.corp_id,a.employee_user_id,a.group_id,a.tenant_id,a.updated_by,a.channel,a.hosting_enabled,a.revision)
        IS DISTINCT FROM (v->>'corpId',v->>'employeeUserId',v->>'groupId',v->>'tenantId',p_actor,'wecom-stride'::text,enabled,1+enabled::int)
        OR a.member_id IS NOT NULL THEN RAISE EXCEPTION 'batch_revision_changed'; END IF;
       CONTINUE;
     END IF;
     cmd:=jsonb_build_object('kind','account','id',item->>'id','revision',0,'value',v);
     PERFORM change_wecom_channel(p_actor,jsonb_set(cmd,'{value,hostingEnabled}','false'));
     inserted:=inserted+1;
     IF enabled THEN PERFORM change_wecom_channel(p_actor,jsonb_set(cmd,'{revision}','1')); END IF;
   END LOOP;
   IF NOT p_apply THEN RAISE EXCEPTION USING ERRCODE='PS001'; END IF;
   IF inserted NOT IN (0,jsonb_array_length(p_items)) THEN RAISE EXCEPTION 'batch_revision_changed'; END IF;
   RETURN inserted;
 EXCEPTION WHEN SQLSTATE 'PS001' THEN IF p_apply THEN RAISE; END IF; RETURN 0;
 END;
END $$;

CREATE OR REPLACE FUNCTION public.wecom_source_on_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
 NEW.channel_type:=CASE WHEN NEW.hosting_connection_id='stride-primary' THEN 'wecom-stride'
   WHEN EXISTS (SELECT FROM wecom_corporations c JOIN hosting_accounts a USING(corp_id)
     WHERE c.archive_connection_id=NEW.hosting_connection_id AND c.archive_enabled AND a.bot_im_id=NEW.im_bot_id)
   THEN 'wecom-peashot' END;
 IF NEW.ingress_hash IS NOT NULL AND NEW.channel_type IS NULL THEN RAISE EXCEPTION 'unregistered_inbound_source'; END IF;
 IF NEW.channel_type='wecom-peashot' AND hosting_tenant_at(NEW.hosting_connection_id,NEW.im_bot_id,NULL,NEW.timestamp) IS NULL
 THEN RAISE EXCEPTION 'archive_bot_not_registered'; END IF;
 IF NEW.channel_type='wecom-peashot' THEN
   SELECT group_id INTO NEW.hosting_group_id FROM hosting_bot_memberships
    WHERE connection_id=NEW.hosting_connection_id AND bot_im_id=NEW.im_bot_id AND effective_from<=NEW.timestamp
    ORDER BY effective_from DESC LIMIT 1;
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.wecom_delivery_route(bot text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('imBotId',bot,'employeeUserId',a.employee_user_id,'tenantId',a.tenant_id,
  'memberId',a.member_id,'corpId',a.corp_id,'channel',a.channel,'connectionId',b.connection_id,
  'revision',a.revision,'corpRevision',c.revision))
 FROM hosting_accounts a JOIN wecom_corporations c USING(corp_id)
 JOIN hosting_current_bots b ON b.bot_im_id=a.bot_im_id AND b.group_id=a.group_id AND
   b.connection_id=CASE a.channel WHEN 'wecom-stride' THEN 'stride-primary' ELSE c.archive_connection_id END
 JOIN hosting_current_groups g ON g.connection_id=b.connection_id AND g.group_id=b.group_id AND g.tenant_id=a.tenant_id
 WHERE a.bot_im_id=bot AND a.hosting_enabled AND (a.channel='wecom-stride' OR c.archive_enabled)
 AND (a.member_id IS NULL OR EXISTS(SELECT FROM tenant_members m WHERE m.id=a.member_id AND m.user_id IS NOT NULL
   AND NOT m.disabled AND m.organization=a.tenant_id AND (m.hosting_group_id IS NULL OR m.hosting_group_id=a.group_id)))
$$;

CREATE OR REPLACE FUNCTION public.freeze_wecom_route() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
 IF NEW.kind='wecom.reply_segment' AND NEW.mode='execute' THEN
   PERFORM pg_advisory_xact_lock_shared(hashtext('cake.wecom.directory'));
   NEW.wecom_route:=wecom_delivery_route(NEW.account_id);
   IF NEW.wecom_route IS NULL THEN
     IF EXISTS (SELECT FROM hosting_accounts WHERE bot_im_id=NEW.account_id)
       THEN RAISE EXCEPTION 'disabled_wecom_route'; END IF;
     NEW.wecom_route:='{"channel":"wecom-stride","connectionId":"stride-primary","legacy":true}'::jsonb;
   ELSIF NEW.wecom_route->>'corpId' IS DISTINCT FROM NEW.corp_id THEN RAISE EXCEPTION 'wecom_corp_mismatch';
   END IF;
 END IF;
 RETURN NEW;
END $$;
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
    AND a.wecom_desktop_evidence IS NULL AND a.wecom_receipt_id IS NULL
    AND a.account_id=t.account_id AND a.logical_turn_id=t.logical_turn_id AND a.chat_id=t.chat_id AND t.mode='execute'
    AND t.generation_until>clock_timestamp() AND t.status='planned' AND t.owner=p->>'owner' AND t.fence=(p->>'fence')::integer
    AND (p->>'until')::timestamptz>clock_timestamp() AND (p->>'until')::timestamptz<=clock_timestamp()+interval '60 seconds'
    AND route->>'channel'='wecom-peashot' AND route=wecom_delivery_route(a.account_id)
    AND EXISTS (SELECT 1 FROM tenant_members tm JOIN hosting_accounts h ON h.member_id=tm.id
                WHERE h.bot_im_id=a.account_id AND tm.id::text=route->>'memberId'
                AND tm.user_id::text=p->>'userId' AND NOT tm.disabled AND tm.organization=route->>'tenantId'
                AND (tm.hosting_group_id IS NULL OR tm.hosting_group_id=h.group_id) FOR SHARE OF tm)
    AND t.recovery->>'tenantId'=route->>'tenantId' AND route->>'corpId'=a.corp_id
    AND nullif(p->>'session','') IS NOT NULL AND nullif(p->>'permit','') IS NOT NULL
    AND NOT EXISTS(SELECT FROM agent_action_records x WHERE x.account_id=a.account_id AND x.mode='execute'
       AND x.kind='wecom.reply_segment' AND x.status IN ('unknown','executing') AND x.chat_id=a.chat_id
       AND (x.action_id,x.corp_id)<>(a.action_id,a.corp_id))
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
 PERFORM wecom_check_admin(p_actor);
 -- 与签发许可保持相同锁序。不能先锁动作，再反向等待回合。
 PERFORM 1 FROM agent_reply_turns t JOIN agent_action_records ar USING(corp_id,account_id,logical_turn_id)
 WHERE ar.corp_id=p->>'corpId' AND ar.request_id=p->>'requestId' AND ar.dispatch_attempt_id=p->>'attemptId'
   AND ar.kind='wecom.reply_segment' FOR UPDATE OF t;
 IF NOT FOUND THEN RETURN false; END IF;
 SELECT * INTO STRICT a FROM agent_action_records WHERE corp_id=p->>'corpId' AND request_id=p->>'requestId'
  AND dispatch_attempt_id=p->>'attemptId' AND kind='wecom.reply_segment' FOR UPDATE;
 IF (p->>'verifiedOriginalAttempt') IS DISTINCT FROM 'true'
   OR NOT EXISTS(SELECT FROM hosting_accounts h JOIN wecom_corporations c USING(corp_id)
     WHERE h.bot_im_id=a.account_id AND h.corp_id=a.corp_id AND h.tenant_id=a.wecom_route->>'tenantId'
       AND h.employee_user_id=a.wecom_route->>'employeeUserId' AND c.archive_connection_id=a.wecom_route->>'connectionId')
   OR a.wecom_permit IS NULL OR a.wecom_route->>'channel' IS DISTINCT FROM 'wecom-peashot'
   OR a.wecom_permit->>'attempt' IS DISTINCT FROM a.dispatch_attempt_id THEN RETURN false; END IF;
 IF a.wecom_receipt_id IS NOT NULL THEN RETURN a.wecom_receipt_id=receipt; END IF;
 IF a.mode<>'execute' OR a.status NOT IN ('executing','unknown') OR a.retention_redacted
    OR a.wecom_desktop_evidence->>'outcome' IN ('not_sent','duplicate')
    OR (a.wecom_desktop_evidence ? 'session' AND a.wecom_desktop_evidence->>'session' IS DISTINCT FROM a.wecom_permit->>'session')
   THEN RETURN false; END IF;
 SELECT * INTO STRICT m FROM chat_messages WHERE message_id=receipt AND chat_id=a.chat_id AND im_bot_id=a.account_id
  AND tenant_id=a.wecom_route->>'tenantId' AND hosting_connection_id=a.wecom_route->>'connectionId'
  AND channel_type='wecom-peashot' AND is_self AND role='assistant' AND message_type='TEXT'
  AND upstream_msgid IS NOT NULL AND archive_seq IS NOT NULL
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
 -- 使原持有者失效，只允许既有恢复器按实际凭证结算前缀，禁止恢复器重发或继续后缀。
 UPDATE agent_reply_turns SET generation_until=now(),next_check_at=now(),
   recovery=recovery-'resumeUntil',updated_at=now()
 WHERE corp_id=a.corp_id AND account_id=a.account_id AND logical_turn_id=a.logical_turn_id
   AND status='planned' AND recovery ? 'replySegments';
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.wecom_confirm_receipt(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_confirm_receipt(uuid,jsonb) TO service_role;

-- 保留旧 Stride 回调兼容。没有冻结快照的历史动作仍需匹配原请求及唯一尝试。
-- 即使请求号与文本相同，Stride 也不能代替官方存档为桌面动作提供完成证据。
CREATE OR REPLACE FUNCTION public.append_agent_reply_callback(p_input jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE r agent_action_records; v_completion jsonb; m chat_messages;
BEGIN
 -- 与许可、核实和恢复保持一致的锁顺序。兼容没有新回合记录的历史动作。
 PERFORM 1 FROM agent_reply_turns t JOIN agent_action_records ar USING(corp_id,account_id,logical_turn_id)
 WHERE ar.corp_id=p_input->>'corpId' AND ar.account_id=p_input->>'accountId' AND ar.chat_id=p_input->>'chatId'
   AND ar.request_id=p_input->>'requestId' AND ar.kind='wecom.reply_segment' FOR UPDATE OF t;
 SELECT * INTO r FROM agent_action_records WHERE corp_id=p_input->>'corpId'
   AND account_id=p_input->>'accountId' AND chat_id=p_input->>'chatId' AND request_id=p_input->>'requestId'
   AND kind='wecom.reply_segment' AND mode='execute' LIMIT 1 FOR UPDATE;
 IF NOT FOUND OR coalesce(p_input->>'messageId','')='' OR r.retention_redacted
    OR r.status NOT IN ('executing','unknown','succeeded') OR r.dispatch_attempt_id IS NULL
    OR r.wecom_permit IS NOT NULL OR r.wecom_desktop_evidence IS NOT NULL OR r.wecom_receipt_id IS NOT NULL
    OR (r.wecom_route IS NOT NULL AND (r.wecom_route->>'channel' IS DISTINCT FROM 'wecom-stride'
        OR r.wecom_route->>'connectionId' IS DISTINCT FROM 'stride-primary'))
    OR p_input->>'messageType' IS DISTINCT FROM '7'
    OR r.intent#>>'{parameters,text}' IS DISTINCT FROM p_input->>'text'
    OR EXISTS(SELECT FROM agent_action_evidence WHERE corp_id=r.corp_id AND action_id=r.action_id
        AND attempt_id<>r.dispatch_attempt_id) THEN RETURN false; END IF;
 -- 同文重放不能给首次入库的己方记录换请求号。旧回合没有新投影时仍保留原回调语义。
 SELECT * INTO m FROM chat_messages WHERE message_id=p_input->>'messageId';
 IF FOUND THEN
   IF m.im_bot_id IS DISTINCT FROM r.account_id OR m.chat_id IS DISTINCT FROM r.chat_id
     OR m.role IS DISTINCT FROM 'assistant' OR m.is_self IS NOT TRUE OR m.message_type IS DISTINCT FROM 'TEXT'
     OR m.content IS DISTINCT FROM p_input->>'text'
     OR m.hosting_connection_id IS DISTINCT FROM 'stride-primary'
     OR m.payload->>'externalRequestId' IS DISTINCT FROM r.request_id
     OR (r.wecom_route ? 'tenantId' AND m.tenant_id IS DISTINCT FROM r.wecom_route->>'tenantId')
   THEN RETURN false; END IF;
 ELSIF r.wecom_route ? 'tenantId' THEN RETURN false;
 END IF;
 v_completion:=jsonb_build_object('status','succeeded','result',jsonb_build_object('channelMessageId',p_input->>'messageId','stage','delivery_callback'),
   'evidence',jsonb_build_object('kind','completed','requestTerminated',true,'externalId',p_input->>'messageId','detail','provider_self_message_callback; not_read_receipt'));
 PERFORM store_action_completion(r.corp_id,r.action_id,r.dispatch_attempt_id,v_completion);
 UPDATE agent_action_records SET next_check_at=now() WHERE corp_id=r.corp_id AND action_id=r.action_id AND status IN ('executing','unknown');
 UPDATE agent_reply_turns SET next_check_at=now() WHERE corp_id=r.corp_id AND logical_turn_id=r.logical_turn_id AND status='planned';
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.append_agent_reply_callback(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.append_agent_reply_callback(jsonb) TO service_role;


CREATE OR REPLACE FUNCTION public.wecom_archive_tail(p_tenant text,p_connection text,p_bot text,p_chat text)
RETURNS TABLE(message_id text,upstream_msgid text,archive_seq text,chat_id text,im_contact_id text,external_user_id text,
 "timestamp" timestamptz,content text,is_self boolean,contact_type text,message_type text)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT m.message_id::text,m.upstream_msgid,m.archive_seq,m.chat_id::text,m.im_contact_id::text,m.external_user_id::text,
 m.timestamp,m.content::text,m.is_self,m.contact_type::text,m.message_type::text FROM chat_messages m
 WHERE m.tenant_id=p_tenant AND m.hosting_connection_id=p_connection AND m.im_bot_id=p_bot AND m.chat_id=p_chat AND m.archive_seq IS NOT NULL
 AND m.channel_type='wecom-peashot' AND EXISTS (SELECT FROM hosting_accounts h JOIN wecom_corporations c USING(corp_id)
    WHERE c.archive_enabled AND h.tenant_id=p_tenant AND h.bot_im_id=p_bot AND c.archive_connection_id=p_connection)
 ORDER BY m.archive_seq::numeric DESC LIMIT 5
$$;
REVOKE ALL ON FUNCTION public.wecom_archive_tail(text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_archive_tail(text,text,text,text) TO service_role;

REVOKE ALL ON FUNCTION public.wecom_channel_directory(),public.change_wecom_channel(uuid,jsonb),
 public.wecom_stride_batch(uuid,jsonb,boolean),public.wecom_delivery_route(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_channel_directory(),public.change_wecom_channel(uuid,jsonb),
 public.wecom_stride_batch(uuid,jsonb,boolean),public.wecom_delivery_route(text) TO service_role;

-- 丢失 Redis 进度时仅用已入库的最后一条官方记录核实可回溯窗口，不以最大序号推测整页已经完成。
CREATE INDEX IF NOT EXISTS wecom_archive_anchor_idx ON public.chat_messages(hosting_connection_id,(archive_seq::numeric) DESC)
 WHERE channel_type='wecom-peashot' AND archive_seq IS NOT NULL;
CREATE OR REPLACE FUNCTION public.wecom_archive_anchor(p_corp text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object('seq',archive_seq,'msgid',upstream_msgid)
 FROM chat_messages WHERE channel_type='wecom-peashot' AND archive_seq IS NOT NULL
   AND hosting_connection_id=(SELECT archive_connection_id FROM wecom_corporations WHERE corp_id=p_corp AND archive_enabled)
 ORDER BY archive_seq::numeric DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.wecom_archive_anchor(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_archive_anchor(text) TO service_role;
