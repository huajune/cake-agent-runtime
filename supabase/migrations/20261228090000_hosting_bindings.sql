-- 旧列保留到回退窗口结束。只在首次创建时导入，解绑后重放迁移不能复活旧授权。
DO $$
BEGIN
 IF to_regclass('public.hosting_bindings') IS NULL THEN
   LOCK TABLE public.tenant_members, public.hosting_accounts IN SHARE ROW EXCLUSIVE MODE;
   CREATE TABLE public.hosting_bindings (
     member_id uuid PRIMARY KEY REFERENCES public.tenant_members(id) ON DELETE RESTRICT,
     stride_group_id text UNIQUE CHECK (btrim(stride_group_id) <> '' AND btrim(stride_group_id)=stride_group_id),
     peashot_bot_im_id text UNIQUE REFERENCES public.hosting_accounts(bot_im_id) ON DELETE RESTRICT
   );
   INSERT INTO public.hosting_bindings
   SELECT m.id, m.hosting_group_id, a.bot_im_id FROM public.tenant_members m
   LEFT JOIN public.hosting_accounts a ON a.member_id=m.id AND a.channel='wecom-peashot'
     AND a.tenant_id=m.organization AND m.tenant_role='group_leader' AND m.login_name IS NULL
   WHERE m.hosting_group_id IS NOT NULL OR a.bot_im_id IS NOT NULL;
   -- 旧 CHECK 在个人绑定迁出后由事务中的关联校验替代。
   ALTER TABLE public.hosting_accounts DROP CONSTRAINT IF EXISTS hosting_accounts_check;
   DROP INDEX IF EXISTS public.hosting_accounts_member_uq;
   DROP INDEX IF EXISTS public.tenant_members_hosting_group_owner;
   UPDATE public.hosting_accounts a SET hosting_enabled=false
   WHERE a.channel='wecom-peashot' AND hosting_enabled AND NOT EXISTS
    (SELECT FROM public.hosting_bindings b JOIN public.tenant_members m ON m.id=b.member_id
     WHERE b.peashot_bot_im_id=a.bot_im_id AND NOT m.disabled AND m.user_id IS NOT NULL);
 END IF;
END $$;
ALTER TABLE public.hosting_bindings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.hosting_bindings FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.hosting_bindings TO service_role;

-- 单聊的稳定编号与当次平台地址分开。仅第一次升级时处理来源、方向和组织均已确认的原始行。
DO $$
BEGIN
 IF NOT EXISTS(SELECT FROM pg_attribute WHERE attrelid='public.chat_messages'::regclass
   AND attname='stride_chat_id' AND NOT attisdropped) THEN
   ALTER TABLE public.chat_messages ADD COLUMN stride_chat_id text, ADD COLUMN stride_im_contact_id text;
   UPDATE public.chat_messages m SET stride_chat_id=chat_id, stride_im_contact_id=im_contact_id
   WHERE hosting_connection_id='stride-primary' AND (channel_type IS NULL OR channel_type='wecom-stride')
     AND tenant_id IS NOT NULL AND NOT is_room AND NOT is_self AND role='user'
     AND nullif(external_user_id,'') IS NOT NULL AND nullif(im_contact_id,'') IS NOT NULL
     AND nullif(chat_id,'') IS NOT NULL AND nullif(im_bot_id,'') IS NOT NULL
     AND tenant_id=public.hosting_tenant_at(hosting_connection_id,im_bot_id,hosting_group_id,timestamp);
   -- 仅当原输入逐条能核实同一组织时补回原回合的租户。绝不重建动作、覆盖已有结论或改写原请求。
   WITH confirmed AS (
    SELECT t.corp_id,t.logical_turn_id,min(m.tenant_id) AS tenant
    FROM public.agent_reply_turns t
    JOIN public.agent_reply_inputs i USING(corp_id,logical_turn_id,account_id,chat_id)
    JOIN public.chat_messages m ON m.message_id=i.message_id AND m.im_bot_id=i.account_id AND m.chat_id=i.chat_id
    WHERE t.recovery->>'tenantId' IS NULL AND i.message_id=ANY(t.input_ids) AND m.tenant_id IS NOT NULL
     AND m.tenant_id=public.hosting_tenant_at(m.hosting_connection_id,m.im_bot_id,m.hosting_group_id,m.timestamp)
    GROUP BY t.corp_id,t.logical_turn_id,t.input_ids HAVING count(DISTINCT m.tenant_id)=1 AND count(*)=cardinality(t.input_ids)
   )
   UPDATE public.agent_reply_turns t SET recovery=jsonb_set(t.recovery,'{tenantId}',to_jsonb(x.tenant))
    FROM confirmed x WHERE t.corp_id=x.corp_id AND t.logical_turn_id=x.logical_turn_id;

   IF to_regclass('public.agent_long_term_memories') IS NOT NULL THEN
     WITH confirmed AS (
      SELECT i.corp_id,m.im_contact_id AS uid,a.employee_user_id AS emp,min(m.tenant_id) AS tenant
      FROM public.agent_reply_inputs i JOIN public.agent_reply_turns t USING(corp_id,logical_turn_id,account_id,chat_id)
      JOIN public.chat_messages m ON m.message_id=i.message_id AND m.chat_id=i.chat_id AND m.im_bot_id=i.account_id
      LEFT JOIN public.hosting_accounts a ON a.bot_im_id=i.account_id
      WHERE m.im_contact_id IS NOT NULL AND NOT m.is_self AND NOT m.is_room AND m.role='user'
      GROUP BY GROUPING SETS ((i.corp_id,m.im_contact_id,a.employee_user_id),(i.corp_id,m.im_contact_id)) HAVING count(DISTINCT m.tenant_id)=1
       AND bool_and(m.tenant_id IS NOT NULL AND a.tenant_id IS NOT NULL AND a.tenant_id=m.tenant_id AND (t.recovery->>'tenantId') IS NOT DISTINCT FROM m.tenant_id)
     )
     UPDATE public.agent_long_term_memories l SET tenant_id=x.tenant FROM confirmed x
      WHERE l.tenant_id IS NULL AND (l.corp_id,l.user_id,l.bot_user_id) IS NOT DISTINCT FROM (x.corp_id,x.uid,x.emp)
      AND NOT EXISTS(SELECT FROM public.agent_long_term_memories n WHERE
       (n.tenant_id,n.corp_id,n.user_id,n.bot_user_id) IS NOT DISTINCT FROM (x.tenant,x.corp_id,x.uid,x.emp));
   END IF;
 END IF;
END $$;
CREATE OR REPLACE VIEW public.tenant_visible_chat_messages WITH (security_invoker=true) AS
 SELECT * FROM public.chat_messages WHERE tenant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS chat_messages_wecom_identity ON public.chat_messages
 (tenant_id,im_bot_id,external_user_id,chat_id,im_contact_id)
 WHERE NOT is_room AND NOT is_self AND role='user' AND im_contact_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS chat_messages_stride_address ON public.chat_messages
 (tenant_id,im_bot_id,chat_id,im_contact_id,timestamp DESC)
 WHERE NOT is_room AND NOT is_self AND role='user' AND hosting_connection_id='stride-primary';

-- 登录停用或授权变化会使票据、旧消息和排队任务失效。组织变更不能转移个人权限。
CREATE OR REPLACE FUNCTION public.wecom_revision_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 IF TG_TABLE_NAME='hosting_accounts' THEN
   IF TG_OP='UPDATE' THEN
     IF (NEW.bot_im_id,NEW.corp_id,NEW.employee_user_id,NEW.tenant_id) IS DISTINCT FROM
        (OLD.bot_im_id,OLD.corp_id,OLD.employee_user_id,OLD.tenant_id) THEN RAISE EXCEPTION 'immutable_account'; END IF;
     NEW.effective_at:=clock_timestamp();
   END IF;
   IF NEW.channel='wecom-peashot' AND NEW.hosting_enabled AND NOT EXISTS(
     SELECT FROM hosting_bindings b JOIN tenant_members m ON m.id=b.member_id
      WHERE b.peashot_bot_im_id=NEW.bot_im_id AND m.organization=NEW.tenant_id AND m.user_id IS NOT NULL
        AND NOT m.disabled AND m.tenant_role='group_leader' AND m.login_name IS NULL)
     THEN RAISE EXCEPTION 'member_unavailable' USING ERRCODE='23514'; END IF;
   IF TG_OP='INSERT' THEN RETURN NEW; END IF;
 ELSIF (NEW.corp_id,NEW.archive_connection_id) IS DISTINCT FROM (OLD.corp_id,OLD.archive_connection_id)
   THEN RAISE EXCEPTION 'immutable_connection';
 END IF;
 NEW.revision:=OLD.revision+1;
 NEW.created_at:=OLD.created_at;
 NEW.updated_at:=clock_timestamp();
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wecom_revision ON public.hosting_accounts;
CREATE TRIGGER wecom_revision BEFORE INSERT OR UPDATE ON public.hosting_accounts FOR EACH ROW EXECUTE FUNCTION public.wecom_revision_guard();

CREATE OR REPLACE FUNCTION public.invalidate_member_hosting() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 UPDATE hosting_accounts a SET hosting_enabled=CASE WHEN a.channel='wecom-peashot' THEN false ELSE a.hosting_enabled END
 FROM hosting_bindings b WHERE b.member_id=OLD.id AND
  ((a.channel='wecom-peashot' AND a.bot_im_id=b.peashot_bot_im_id)
   OR (a.channel='wecom-stride' AND a.tenant_id=OLD.organization AND a.group_id=b.stride_group_id));
 IF NEW.organization<>OLD.organization THEN DELETE FROM hosting_bindings WHERE member_id=OLD.id;
 ELSIF NEW.tenant_role IS DISTINCT FROM 'group_leader' THEN
   UPDATE hosting_bindings SET peashot_bot_im_id=NULL WHERE member_id=OLD.id;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS invalidate_member_hosting ON public.tenant_members;
CREATE TRIGGER invalidate_member_hosting AFTER UPDATE ON public.tenant_members FOR EACH ROW
 WHEN ((OLD.organization,OLD.user_id,OLD.disabled,OLD.tenant_role) IS DISTINCT FROM
       (NEW.organization,NEW.user_id,NEW.disabled,NEW.tenant_role)) EXECUTE FUNCTION public.invalidate_member_hosting();

-- 同一份只读投影供目录、发送冻结和单次许可使用。个人授权不依赖 Stride 组。
CREATE OR REPLACE VIEW public.wecom_bound_accounts WITH (security_invoker=true) AS
 SELECT a.bot_im_id,a.corp_id,a.employee_user_id,a.tenant_id,a.group_id,a.channel,a.hosting_enabled,
        a.revision,a.effective_at,b.member_id,
        (m.user_id IS NOT NULL AND NOT m.disabled AND m.organization=a.tenant_id
          AND m.login_name IS NULL AND m.tenant_role='group_leader') AS member_active,
        coalesce((SELECT s->>'platform_id' FROM public.hosting_directory_scans d,
          jsonb_array_elements(d.bots) s WHERE d.connection_id='stride-primary' AND s->>'id'=a.bot_im_id),
          a.bot_im_id) AS stride_bot_id
 FROM public.hosting_accounts a
 LEFT JOIN public.hosting_bindings b ON b.peashot_bot_im_id=a.bot_im_id
 LEFT JOIN public.tenant_members m ON m.id=b.member_id;
REVOKE ALL ON public.wecom_bound_accounts FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.wecom_bound_accounts TO service_role;

CREATE OR REPLACE FUNCTION public.wecom_stride_authorized(org text,grp text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT FROM hosting_bindings b JOIN tenant_members m ON m.id=b.member_id
   WHERE b.stride_group_id=grp AND m.organization=org AND NOT m.disabled AND m.user_id IS NOT NULL);
$$;
REVOKE ALL ON FUNCTION public.wecom_stride_authorized(text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_stride_authorized(text,text) TO service_role;

CREATE OR REPLACE FUNCTION public.wecom_channel_directory() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object('corps',coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
  'corpId',corp_id,'name',name,'archiveConnectionId',archive_connection_id,'archiveEnabled',archive_enabled,
  'credentialRef',credential_ref,'revision',revision)) ORDER BY corp_id) FROM wecom_corporations),'[]'),
 'accounts',coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
  'imBotId',a.bot_im_id,'corpId',a.corp_id,'employeeUserId',a.employee_user_id,'tenantId',a.tenant_id,
  'groupId',a.group_id,'memberId',a.member_id,'channel',a.channel,'hostingEnabled',a.hosting_enabled,
  'effectiveAt',a.effective_at,'revision',a.revision,
  'memberActive',a.member_active,'strideBotId',a.stride_bot_id,
  'sourceSince',(SELECT b.effective_from FROM hosting_current_bots b WHERE b.bot_im_id=a.bot_im_id
   AND b.connection_id=CASE WHEN a.channel='wecom-peashot' THEN c.archive_connection_id ELSE 'stride-primary' END),
  'strideVerified',exists(SELECT FROM hosting_current_bots b JOIN hosting_current_groups g USING(connection_id,group_id)
    WHERE b.connection_id='stride-primary' AND b.bot_im_id=a.bot_im_id AND b.group_id=a.group_id AND g.tenant_id=a.tenant_id
      AND wecom_stride_authorized(a.tenant_id,a.group_id)),
  'archiveVerified',exists(SELECT FROM hosting_current_bots b JOIN hosting_current_groups g USING(connection_id,group_id)
    WHERE b.connection_id=c.archive_connection_id AND b.bot_im_id=a.bot_im_id AND b.group_id=a.group_id AND g.tenant_id=a.tenant_id)
 )) ORDER BY a.bot_im_id) FROM wecom_bound_accounts a JOIN wecom_corporations c USING(corp_id)),'[]'))
$$;

CREATE OR REPLACE FUNCTION public.change_wecom_channel(p_actor uuid, p_change jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET statement_timeout='5s' AS $$
DECLARE
 k text:=p_change->>'id'; v jsonb:=p_change->'value'; rev integer:=(p_change->>'revision')::int;
 a hosting_accounts; bound uuid; c wecom_corporations; grp text:=v->>'groupId'; org text:=v->>'tenantId';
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
 SELECT member_id INTO bound FROM hosting_bindings WHERE peashot_bot_im_id=k;
 IF coalesce(a.revision,0)<>rev OR (rev>0 AND ((a.corp_id,a.employee_user_id,a.tenant_id) IS DISTINCT FROM (c.corp_id,emp,org)
   OR (a.hosting_enabled AND (a.group_id,a.channel) IS DISTINCT FROM (grp,ch))))
   THEN RAISE EXCEPTION 'verify_rebinding_or_revision'; END IF;
 stopping:=rev>0 AND NOT enabled AND (a.group_id,a.channel) IS NOT DISTINCT FROM (grp,ch);
 IF NOT stopping THEN
   IF EXISTS (SELECT FROM agent_action_records ar WHERE ar.account_id=k AND ar.mode='execute'
       AND ar.kind='wecom.reply_segment' AND ar.status IN ('unknown','executing'))
     THEN RAISE EXCEPTION 'unresolved_wecom_attempt'; END IF;
   IF ch='wecom-peashot' AND member IS NOT NULL AND NOT EXISTS (SELECT FROM tenant_members WHERE id=member AND organization=org
     AND NOT disabled AND user_id IS NOT NULL AND tenant_role='group_leader' AND login_name IS NULL FOR UPDATE)
     THEN RAISE EXCEPTION 'member_unavailable'; END IF;
   IF ch='wecom-peashot' AND rev>0 AND member IS NOT NULL AND member IS DISTINCT FROM bound
     THEN RAISE EXCEPTION 'member_unavailable'; END IF;
   IF enabled AND (rev=0 OR (ch='wecom-peashot' AND (NOT c.archive_enabled OR member IS NULL OR member IS DISTINCT FROM bound)))
     THEN RAISE EXCEPTION 'verify_binding_before_enabling'; END IF;
   PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.stride-primary',0));
   IF ch='wecom-stride' AND NOT EXISTS(SELECT FROM hosting_current_bots b JOIN hosting_current_groups g USING(connection_id,group_id)
     WHERE b.connection_id='stride-primary' AND b.bot_im_id=k AND b.group_id=grp AND g.tenant_id=org AND (NOT enabled OR wecom_stride_authorized(org,grp)))
     THEN RAISE EXCEPTION 'verify_binding_before_enabling'; END IF;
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
     SELECT conn,k,grp,at_time WHERE (rev>0 AND ch='wecom-peashot' AND a.channel<>ch)
       OR NOT EXISTS (SELECT FROM hosting_current_bots WHERE connection_id=conn AND bot_im_id=k AND group_id=grp);
   IF rev>0 AND ch='wecom-stride' AND a.channel<>ch THEN
     INSERT INTO hosting_bot_memberships(connection_id,bot_im_id,group_id,effective_from) VALUES ('stride-primary',k,grp,at_time);
   END IF;
 END IF;
 IF rev=0 THEN
   INSERT INTO hosting_accounts(bot_im_id,corp_id,employee_user_id,tenant_id,group_id,channel,hosting_enabled,updated_by)
     VALUES(k,c.corp_id,emp,org,grp,ch,enabled,p_actor);
   -- 兼容已有管理端首次登记。换绑只接受带原值的成员接口。
   IF ch='wecom-peashot' AND member IS NOT NULL THEN
     INSERT INTO hosting_bindings(member_id,peashot_bot_im_id) VALUES(member,k)
     ON CONFLICT(member_id) DO UPDATE SET peashot_bot_im_id=k WHERE hosting_bindings.peashot_bot_im_id IS NULL;
     IF NOT FOUND THEN RAISE EXCEPTION 'wecom_duplicate_binding'; END IF;
   END IF;
 ELSE
   UPDATE hosting_accounts SET group_id=grp,channel=ch,hosting_enabled=enabled,updated_by=p_actor
     WHERE bot_im_id=k AND revision=rev;
 END IF;
EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'wecom_duplicate_binding';
END $$;

CREATE OR REPLACE FUNCTION public.wecom_delivery_route(bot text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('imBotId',bot,'employeeUserId',a.employee_user_id,'tenantId',a.tenant_id,
  'memberId',CASE WHEN a.channel='wecom-peashot' THEN a.member_id END,'corpId',a.corp_id,'channel',a.channel,'connectionId',b.connection_id,
  'revision',a.revision,'corpRevision',c.revision))
 FROM wecom_bound_accounts a JOIN wecom_corporations c USING(corp_id)
 JOIN hosting_current_bots b ON b.bot_im_id=a.bot_im_id AND b.group_id=a.group_id AND
   b.connection_id=CASE a.channel WHEN 'wecom-stride' THEN 'stride-primary' ELSE c.archive_connection_id END
 JOIN hosting_current_groups g ON g.connection_id=b.connection_id AND g.group_id=b.group_id AND g.tenant_id=a.tenant_id
 WHERE a.bot_im_id=bot AND a.hosting_enabled AND (a.channel='wecom-stride' OR c.archive_enabled)
 AND CASE WHEN a.channel='wecom-peashot' THEN a.member_active
          ELSE wecom_stride_authorized(a.tenant_id,a.group_id) END
$$;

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
    AND EXISTS (SELECT 1 FROM tenant_members tm JOIN hosting_bindings h ON h.member_id=tm.id
                WHERE h.peashot_bot_im_id=a.account_id AND tm.id::text=route->>'memberId'
                AND tm.user_id::text=p->>'userId' AND NOT tm.disabled AND tm.organization=route->>'tenantId'
                AND tm.tenant_role='group_leader' AND tm.login_name IS NULL FOR SHARE OF tm)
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

-- Roll 以本人 Cake 会话调用。仅对已核实的同一版本启停，不接受客户端更换账号或渠道。
CREATE OR REPLACE FUNCTION public.set_personal_hosting(p_user uuid,p_bot text,p_revision int,p_enabled boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE a hosting_accounts;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('cake.wecom.directory'));
 SELECT h.* INTO a FROM hosting_accounts h JOIN hosting_bindings b ON b.peashot_bot_im_id=h.bot_im_id
  JOIN tenant_members m ON m.id=b.member_id AND m.organization=h.tenant_id
  WHERE h.bot_im_id=p_bot AND h.channel='wecom-peashot' AND h.revision=p_revision
   AND NOT m.disabled AND m.user_id=p_user AND m.tenant_role='group_leader' AND m.login_name IS NULL FOR UPDATE OF h,m;
 IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
 IF p_enabled AND (NOT EXISTS(SELECT FROM wecom_corporations c WHERE c.corp_id=a.corp_id AND c.archive_enabled
    AND hosting_tenant_at(c.archive_connection_id,p_bot,NULL,clock_timestamp())=a.tenant_id)
    OR EXISTS(SELECT FROM agent_action_records WHERE account_id=p_bot AND kind='wecom.reply_segment'
      AND mode='execute' AND status IN ('executing','unknown')))
   THEN RAISE EXCEPTION 'verify_before_enabling'; END IF;
 UPDATE hosting_accounts SET hosting_enabled=p_enabled,updated_by=p_user WHERE bot_im_id=p_bot;
END $$;
REVOKE ALL ON FUNCTION public.set_personal_hosting(uuid,text,int,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.set_personal_hosting(uuid,text,int,boolean) TO service_role;

-- 每次按租户、稳定发件号和官方客户核实，最多取两对，不能用时间排序消除歧义。
CREATE OR REPLACE FUNCTION public.wecom_conversation(p_tenant text,p_bot text,p_external text,p_chat text,p_contact text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=public,pg_temp SET statement_timeout='3s' AS $$
DECLARE pairs jsonb; pair jsonb; org text; orgs int;
BEGIN
 IF nullif(btrim(p_external),'') IS NULL THEN
   -- 己方回调仅在该平台会话已有唯一客户证据时接续，员工字段不作为客户。
   IF p_contact IS NOT NULL THEN RETURN NULL; END IF;
   SELECT min(external_user_id) INTO p_external FROM chat_messages WHERE tenant_id=p_tenant
     AND im_bot_id=p_bot AND stride_chat_id=p_chat AND NOT is_self AND NOT is_room AND role='user'
     AND im_contact_id IS NOT NULL AND hosting_connection_id='stride-primary' HAVING count(DISTINCT external_user_id)=1;
   IF p_external IS NULL THEN RETURN NULL; END IF;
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
    AND (external_user_id IS DISTINCT FROM p_external OR im_contact_id IS NULL)) THEN RETURN NULL; END IF;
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
        AND (l.bot_user_id IS NULL OR l.bot_user_id=a.employee_user_id)) THEN RETURN NULL; END IF;
 END IF;
 RETURN pair||jsonb_strip_nulls(jsonb_build_object('memoryCorpId',org,'externalUserId',p_external));
END $$;
REVOKE ALL ON FUNCTION public.wecom_conversation(text,text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_conversation(text,text,text,text,text) TO service_role;
CREATE INDEX IF NOT EXISTS reply_input_wecom_account_chat ON public.agent_reply_inputs(account_id,chat_id,message_id);

-- 两个渠道同时首次写入时按同一客户串行核实，后到者重新走 Gateway，不能写出两对业务编号。
CREATE OR REPLACE FUNCTION public.guard_wecom_conversation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF NEW.ingress_claim IS NOT NULL AND EXISTS(SELECT FROM hosting_accounts WHERE bot_im_id=NEW.im_bot_id) THEN
   PERFORM 1 FROM hosting_accounts h JOIN wecom_corporations c USING(corp_id)
    JOIN wecom_bound_accounts a USING(bot_im_id)
    JOIN hosting_current_bots b ON b.bot_im_id=h.bot_im_id AND b.connection_id=NEW.hosting_connection_id
    WHERE h.bot_im_id=NEW.im_bot_id AND h.tenant_id=NEW.tenant_id AND b.group_id=h.group_id
      AND NEW.timestamp>=date_trunc('milliseconds',b.effective_from)
      AND CASE h.channel WHEN 'wecom-peashot' THEN a.member_active AND c.archive_enabled AND c.archive_connection_id=NEW.hosting_connection_id
      ELSE NEW.hosting_connection_id='stride-primary' AND wecom_stride_authorized(h.tenant_id,h.group_id) END
      AND split_part(regexp_replace(NEW.ingress_version,'^history/',''),'/',1)=h.revision::text
    FOR SHARE OF h;
   IF NOT FOUND THEN RAISE EXCEPTION 'wecom_source_changed'; END IF;
 END IF;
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
       AND (chat_id,im_contact_id) IS DISTINCT FROM (NEW.chat_id,NEW.im_contact_id))
     AND NOT EXISTS(SELECT FROM chat_messages WHERE message_id=NEW.message_id)
     THEN RAISE EXCEPTION 'wecom_identity_changed'; END IF;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_wecom_conversation ON public.chat_messages;
CREATE TRIGGER guard_wecom_conversation BEFORE INSERT ON public.chat_messages FOR EACH ROW EXECUTE FUNCTION public.guard_wecom_conversation();

-- 仅返回授权给 Stride 的当前发件号。未迁入的号沿用已有组织及目录授权。
CREATE OR REPLACE FUNCTION public.wecom_stride_senders(p_ids text[]) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
   'tenantId',g.tenant_id,'imBotId',b.bot_im_id,'groupId',b.group_id,
   'platformId',coalesce(a.stride_bot_id,b.bot_im_id),'employeeUserId',a.employee_user_id,
   'corpId',a.corp_id,'revision',coalesce(a.revision,0)))),'[]')
 FROM hosting_current_bots b JOIN hosting_current_groups g USING(connection_id,group_id)
 LEFT JOIN wecom_bound_accounts a ON a.bot_im_id=b.bot_im_id
 WHERE b.connection_id='stride-primary' AND (b.bot_im_id=ANY(p_ids) OR a.stride_bot_id=ANY(p_ids))
   AND wecom_stride_authorized(g.tenant_id,b.group_id)
   AND (a.bot_im_id IS NULL OR (a.channel='wecom-stride' AND a.hosting_enabled AND a.tenant_id=g.tenant_id AND a.group_id=b.group_id));
$$;
REVOKE ALL ON FUNCTION public.wecom_stride_senders(text[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_stride_senders(text[]) TO service_role;

-- 桌面只核对本次生效后连续的官方记录，不能跨过中途由 Stride 管理的消息拼接会话末尾。
CREATE OR REPLACE FUNCTION public.wecom_archive_tail(p_tenant text,p_connection text,p_bot text,p_chat text)
RETURNS TABLE(message_id text,upstream_msgid text,archive_seq text,chat_id text,im_contact_id text,external_user_id text,
 "timestamp" timestamptz,content text,is_self boolean,contact_type text,message_type text)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT m.message_id::text,m.upstream_msgid,m.archive_seq,m.chat_id::text,m.im_contact_id::text,m.external_user_id::text,
 m.timestamp,m.content::text,m.is_self,m.contact_type::text,m.message_type::text FROM chat_messages m
 WHERE m.tenant_id=p_tenant AND m.hosting_connection_id=p_connection AND m.im_bot_id=p_bot AND m.chat_id=p_chat AND m.archive_seq IS NOT NULL
 AND m.channel_type='wecom-peashot' AND EXISTS (SELECT FROM wecom_bound_accounts h JOIN wecom_corporations c USING(corp_id)
    JOIN hosting_current_bots b ON b.connection_id=p_connection AND b.bot_im_id=h.bot_im_id AND b.group_id=h.group_id
    WHERE h.channel='wecom-peashot' AND h.member_active AND m.timestamp>=date_trunc('milliseconds',b.effective_from)
      AND c.archive_enabled AND h.tenant_id=p_tenant AND h.bot_im_id=p_bot AND c.archive_connection_id=p_connection)
 ORDER BY m.archive_seq::numeric DESC LIMIT 5
$$;
REVOKE ALL ON FUNCTION public.wecom_archive_tail(text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_archive_tail(text,text,text,text) TO service_role;
