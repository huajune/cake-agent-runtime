-- 组和个人可各自修改。未提交与清空用 SQL NULL 和显式空字段区分。
CREATE OR REPLACE FUNCTION public.save_hosting_bindings(
 p_connection_id text,p_member_id uuid,p_tenant text,p_actor uuid,p_stride jsonb DEFAULT NULL,p_peashot jsonb DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET statement_timeout='10s' AS $$
DECLARE
 member tenant_members; prev hosting_bindings; owner_id uuid; scan hosting_directory_scans;
 grp text:=p_stride->>'groupId'; corp text:=p_peashot->>'corpId'; emp text:=p_peashot->>'employeeUserId';
 account hosting_accounts; bot text; old_bot text;
BEGIN
 PERFORM wecom_check_admin(p_actor);
 PERFORM pg_advisory_xact_lock(hashtext('cake.wecom.directory'));
 IF p_connection_id IS DISTINCT FROM 'stride-primary' OR (p_stride IS NULL AND p_peashot IS NULL)
  THEN RAISE EXCEPTION '无效的绑定请求' USING ERRCODE='23514'; END IF;
 IF p_stride IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.'||p_connection_id,0)); END IF;
 SELECT * INTO member FROM tenant_members WHERE id=p_member_id FOR UPDATE;
 IF NOT FOUND OR member.disabled OR member.login_name IS NOT NULL OR member.tenant_role IS DISTINCT FROM 'group_leader'
    OR member.organization IS DISTINCT FROM p_tenant THEN RAISE EXCEPTION '请核对组织及组长身份' USING ERRCODE='23514'; END IF;
 INSERT INTO hosting_bindings(member_id) VALUES(p_member_id) ON CONFLICT DO NOTHING;
 SELECT * INTO STRICT prev FROM hosting_bindings WHERE member_id=p_member_id FOR UPDATE;
 IF p_stride IS NOT NULL THEN
   IF grp IS NOT NULL THEN
     SELECT * INTO scan FROM hosting_directory_scans WHERE connection_id=p_connection_id;
     IF scan.checked_at IS NULL OR scan.checked_at<clock_timestamp()-interval '10 minutes'
       OR NOT EXISTS(SELECT FROM jsonb_to_recordset(scan.groups) g(id text) WHERE id=grp)
       THEN RAISE EXCEPTION '请同步 Stride 目录后重新选择小组' USING ERRCODE='23514'; END IF;
     IF EXISTS(SELECT FROM hosting_current_groups WHERE connection_id=p_connection_id AND group_id=grp AND tenant_id IS DISTINCT FROM p_tenant)
       THEN RAISE EXCEPTION '小组不属于本组织' USING ERRCODE='23514'; END IF;
     SELECT b.member_id INTO owner_id FROM hosting_bindings b WHERE b.stride_group_id=grp FOR UPDATE;
   END IF;
   IF prev.stride_group_id IS DISTINCT FROM grp THEN
     IF owner_id IS DISTINCT FROM (p_stride->>'previousOwnerId')::uuid OR prev.stride_group_id IS DISTINCT FROM p_stride->>'previousGroupId'
       OR EXISTS(SELECT FROM tenant_members WHERE id=owner_id AND organization<>p_tenant)
       THEN RAISE EXCEPTION '小组负责人已变化，请刷新后核对交接' USING ERRCODE='23514'; END IF;
     UPDATE hosting_bindings SET stride_group_id=NULL WHERE member_id=owner_id;
     UPDATE hosting_bindings SET stride_group_id=grp WHERE member_id=p_member_id;
     INSERT INTO hosting_owner_changes(connection_id,group_id,previous_member,member_id,member_previous_group,actor_id)
      VALUES(p_connection_id,coalesce(grp,prev.stride_group_id),owner_id,p_member_id,prev.stride_group_id,p_actor);
     UPDATE hosting_accounts SET updated_by=p_actor WHERE channel='wecom-stride' AND tenant_id=p_tenant AND group_id IN (prev.stride_group_id,grp);
   END IF;
   IF grp IS NOT NULL THEN
     PERFORM register_hosting_directory(p_connection_id,jsonb_build_array(jsonb_build_object(
       'group_id',grp,'tenant_id',p_tenant,'bot_im_ids',
       (SELECT coalesce(jsonb_agg(b.id),'[]') FROM jsonb_to_recordset(scan.bots) b(id text,group_id text) WHERE b.group_id=grp))),false);
   END IF;
 END IF;
 IF p_peashot IS NULL THEN RETURN; END IF;
 old_bot:=prev.peashot_bot_im_id;
 IF old_bot IS DISTINCT FROM p_peashot->>'previousBotId' OR (corp IS NULL)<>(emp IS NULL)
   OR member.user_id IS NULL OR (corp IS NULL AND old_bot IS NULL)
   THEN RAISE EXCEPTION '请刷新并核对个人企微原绑定及两个 ID' USING ERRCODE='23514'; END IF;
 IF corp IS NOT NULL THEN
   IF NOT EXISTS(SELECT FROM wecom_corporations WHERE corp_id=corp FOR SHARE)
    THEN RAISE EXCEPTION '请先登记企微企业' USING ERRCODE='23514'; END IF;
   SELECT * INTO account FROM hosting_accounts WHERE corp_id=corp AND employee_user_id=emp FOR UPDATE;
   IF FOUND THEN
     IF account.tenant_id<>p_tenant THEN RAISE EXCEPTION '企微归属不符' USING ERRCODE='23514'; END IF;
     bot:=account.bot_im_id;
   ELSE
     bot:='wb_'||replace(gen_random_uuid()::text,'-','');
     PERFORM change_wecom_channel(p_actor,jsonb_build_object('id',bot,'kind','account','revision',0,'value',
       jsonb_build_object('corpId',corp,'employeeUserId',emp,'tenantId',p_tenant,'groupId',bot,'channel','wecom-peashot')));
   END IF;
 END IF;
 IF old_bot IS NOT DISTINCT FROM bot THEN RETURN; END IF;
 IF old_bot IS NOT NULL THEN
   PERFORM 1 FROM hosting_accounts WHERE bot_im_id=old_bot AND tenant_id=p_tenant FOR UPDATE;
   IF NOT FOUND OR EXISTS(SELECT FROM hosting_accounts WHERE bot_im_id=old_bot AND channel='wecom-peashot' AND hosting_enabled)
     OR EXISTS(SELECT FROM agent_action_records WHERE account_id=old_bot AND kind='wecom.reply_segment'
       AND mode='execute' AND status IN ('unknown','executing'))
     THEN RAISE EXCEPTION '请先停托，核实原尝试后再解绑' USING ERRCODE='23514'; END IF;
 END IF;
 UPDATE hosting_bindings SET peashot_bot_im_id=bot WHERE member_id=p_member_id;
 IF account.bot_im_id IS NOT NULL AND account.channel='wecom-peashot' THEN
    INSERT INTO hosting_bot_memberships(connection_id,bot_im_id,group_id,effective_from)
    SELECT c.archive_connection_id,bot,account.group_id,clock_timestamp() FROM wecom_corporations c WHERE c.corp_id=account.corp_id;
 END IF;
 UPDATE hosting_accounts SET updated_by=p_actor WHERE channel='wecom-peashot' AND
   (bot_im_id=old_bot OR (bot_im_id=bot AND account.bot_im_id IS NOT NULL));
EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION '小组或个人企微已由其他成员绑定' USING ERRCODE='23514';
END $$;
REVOKE ALL ON FUNCTION public.save_hosting_bindings(text,uuid,text,uuid,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.save_hosting_bindings(text,uuid,text,uuid,jsonb,jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.bind_dashboard_hosting_group(
 p_connection_id text,p_member_id uuid,p_tenant text,p_group_id text,p_previous_group text,p_previous_owner uuid,p_actor uuid
) RETURNS void LANGUAGE sql SET search_path=public,pg_temp AS $$
 SELECT save_hosting_bindings(p_connection_id,p_member_id,p_tenant,p_actor,jsonb_build_object(
   'groupId',p_group_id,'previousGroupId',p_previous_group,'previousOwnerId',p_previous_owner));
$$;

CREATE OR REPLACE FUNCTION public.bind_hosting_group_on_account_open() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE profile jsonb:=NEW.raw_app_meta_data->'cake_dashboard_account'; member uuid;
BEGIN
 IF TG_OP='UPDATE' AND OLD.raw_app_meta_data ? 'cake_dashboard_account' THEN RETURN NEW; END IF;
 SELECT id INTO STRICT member FROM public.tenant_members WHERE user_id=NEW.id;
 PERFORM public.save_hosting_bindings('stride-primary',member,profile->>'organization',
   coalesce(profile#>>'{hosting_binding,actor}',profile#>>'{peashot_binding,actor}')::uuid,
   profile->'hosting_binding',profile->'peashot_binding');
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS dashboard_hosting_on_open ON auth.users;
CREATE TRIGGER dashboard_hosting_on_open AFTER INSERT OR UPDATE OF raw_app_meta_data ON auth.users
 FOR EACH ROW WHEN (NEW.raw_app_meta_data->'cake_dashboard_account' ?| ARRAY['hosting_binding','peashot_binding'])
 EXECUTE FUNCTION public.bind_hosting_group_on_account_open();

-- 只读视图保持原分页列。无组、空组及同一企微的多条资料均保留。
CREATE OR REPLACE VIEW public.dashboard_member_bindings WITH (security_invoker=true) AS
 SELECT m.id,m.user_id,m.login_name,m.name,m.organization,m.tenant_role,m.phone,m.disabled,
   b.stride_group_id AS hosting_group_id,sg.name AS hosting_group_name,b.peashot_bot_im_id,
   pa.corp_id AS peashot_corp_id,pa.employee_user_id AS peashot_employee_id,
   coalesce((SELECT jsonb_agg(jsonb_build_object(
      'channel',r.channel,'imBotId',r.bot,'name',coalesce(sb.name,a.employee_user_id,r.bot),
      'corpName',coalesce(c.name,sb.corp_id),'employeeUserId',coalesce(a.employee_user_id,sb.employee_user_id),
      'hostingEnabled',CASE WHEN r.channel='wecom-stride' AND a.channel='wecom-stride'
           AND a.group_id=b.stride_group_id THEN a.hosting_enabled END) ORDER BY coalesce(sb.name,a.employee_user_id,r.bot),r.bot,r.channel)
    FROM (
     SELECT 'wecom-stride' AS channel,x.bot_im_id AS bot FROM public.hosting_current_bots x
       JOIN public.hosting_current_groups g USING(connection_id,group_id)
       WHERE x.connection_id='stride-primary' AND x.group_id=b.stride_group_id AND g.tenant_id=m.organization
     UNION ALL
     SELECT 'wecom-peashot',b.peashot_bot_im_id WHERE b.peashot_bot_im_id IS NOT NULL
    ) r LEFT JOIN public.hosting_accounts a ON a.bot_im_id=r.bot AND a.tenant_id=m.organization
    LEFT JOIN public.wecom_corporations c USING(corp_id)
    LEFT JOIN LATERAL jsonb_to_recordset(scan.bots) sb(id text,name text,corp_id text,employee_user_id text) ON r.channel='wecom-stride' AND sb.id=r.bot
   ),'[]') AS wecom_details,
   jsonb_build_object('name',t.name,'readsAllTenants',t.reads_all_tenants) AS tenant_summary
 FROM public.tenant_members m JOIN public.tenants t ON t.id=m.organization LEFT JOIN public.hosting_bindings b ON b.member_id=m.id
 LEFT JOIN public.hosting_accounts pa ON pa.bot_im_id=b.peashot_bot_im_id AND pa.tenant_id=m.organization
 LEFT JOIN public.hosting_directory_scans scan ON scan.connection_id='stride-primary' AND b.stride_group_id IS NOT NULL
 LEFT JOIN LATERAL jsonb_to_recordset(scan.groups) sg(id text,name text) ON sg.id=b.stride_group_id;
REVOKE ALL ON public.dashboard_member_bindings FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.dashboard_member_bindings TO service_role;

CREATE OR REPLACE FUNCTION public.hosting_management_directory(p_connection_id text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
  WITH scan AS (SELECT * FROM hosting_directory_scans WHERE connection_id=p_connection_id),
    groups AS (SELECT g.* FROM scan,jsonb_to_recordset(scan.groups) g(id text,name text)),
    bots AS (SELECT b.* FROM scan,jsonb_to_recordset(scan.bots) b(id text,name text,group_id text)),
    bot_lists AS (SELECT group_id,jsonb_agg(jsonb_build_object('id',id,'name',name) ORDER BY name,id) AS items
      FROM bots GROUP BY group_id)
  SELECT jsonb_build_object('tenants', (SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name) ORDER BY name,id),'[]') FROM tenants),
    'checkedAt',(SELECT checked_at FROM scan),'groups',coalesce((
    SELECT jsonb_agg(jsonb_build_object('id',g.id,'name',g.name,'tenantId',o.tenant_id,'ownerId',a.id,
        'ownerName',a.name,'bots',coalesce(l.items,'[]')) ORDER BY g.name,g.id)
    FROM groups g LEFT JOIN hosting_current_groups o ON o.connection_id=p_connection_id AND o.group_id=g.id
      LEFT JOIN hosting_bindings hb ON hb.stride_group_id=g.id LEFT JOIN tenant_members a ON a.id=hb.member_id LEFT JOIN bot_lists l ON l.group_id=g.id
  ),'[]'))
$$;

CREATE OR REPLACE FUNCTION public.import_dashboard_staff_roster(members jsonb, validate_only boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE m record; a public.tenant_members%ROWTYPE; grp text;
BEGIN
  IF NOT validate_only THEN LOCK TABLE public.tenant_members IN SHARE ROW EXCLUSIVE MODE; END IF;
  FOR m IN SELECT * FROM jsonb_to_recordset(members)
    AS x(name text, phone text, organization text, tenant_role text, hosting_group_id text, feishu_open_id text)
  LOOP
    IF m.name IS NULL OR btrim(m.name) = '' OR m.organization IS NULL
      OR (m.tenant_role IS NOT NULL AND m.tenant_role NOT IN ('tenant_admin','group_leader'))
      OR NOT EXISTS (SELECT FROM public.tenants WHERE id=m.organization)
      OR (m.phone IS NOT NULL AND m.phone !~ '^\+[1-9][0-9]{7,14}$')
      OR num_nonnulls(m.phone, m.hosting_group_id, m.feishu_open_id) = 0 THEN
      RAISE EXCEPTION 'Invalid staff identity' USING ERRCODE='23514';
    END IF;
    BEGIN
      SELECT * INTO STRICT a FROM public.tenant_members
        WHERE phone=m.phone OR feishu_open_id=m.feishu_open_id OR id IN (SELECT member_id FROM public.hosting_bindings WHERE stride_group_id=m.hosting_group_id);
      SELECT stride_group_id INTO grp FROM public.hosting_bindings WHERE member_id=a.id;
    EXCEPTION WHEN no_data_found THEN
      IF NOT validate_only THEN
        INSERT INTO public.tenant_members(name,phone,organization,tenant_role,feishu_open_id)
        VALUES(m.name,m.phone,m.organization,coalesce(m.tenant_role,'group_leader'),m.feishu_open_id) RETURNING * INTO a;
        IF m.hosting_group_id IS NOT NULL THEN
          INSERT INTO public.hosting_bindings(member_id,stride_group_id) VALUES(a.id,m.hosting_group_id);
        END IF;
      END IF;
      CONTINUE;
    END;
    IF grp=m.hosting_group_id AND a.phone IS NOT NULL AND m.phone IS DISTINCT FROM a.phone AND m.phone IS NOT NULL
      THEN RAISE unique_violation; END IF;
    IF a.name <> m.name OR a.organization <> m.organization
      OR (a.user_id IS NOT NULL AND NOT a.disabled AND m.tenant_role IS NOT NULL AND m.tenant_role <> a.tenant_role)
      OR (a.phone IS NOT NULL AND a.phone <> m.phone)
      OR (grp IS NOT NULL AND grp <> m.hosting_group_id)
      OR (a.feishu_open_id IS NOT NULL AND a.feishu_open_id <> m.feishu_open_id) THEN
      RAISE EXCEPTION 'Staff identity conflicts with an existing account' USING ERRCODE='23514';
    END IF;
    IF NOT validate_only AND NOT a.disabled THEN
      UPDATE public.tenant_members SET phone=coalesce(a.phone,m.phone),
        tenant_role=CASE WHEN a.user_id IS NULL THEN coalesce(m.tenant_role,a.tenant_role) ELSE a.tenant_role END,
        feishu_open_id=coalesce(a.feishu_open_id,m.feishu_open_id)
        WHERE id=a.id;
      IF grp IS NULL AND m.hosting_group_id IS NOT NULL THEN
        INSERT INTO public.hosting_bindings(member_id,stride_group_id) VALUES(a.id,m.hosting_group_id)
        ON CONFLICT(member_id) DO UPDATE SET stride_group_id=excluded.stride_group_id WHERE hosting_bindings.stride_group_id IS NULL;
        IF NOT FOUND THEN RAISE EXCEPTION 'Concurrent roster update'; END IF;
      END IF;
    END IF;
  END LOOP;
END $$;


CREATE OR REPLACE FUNCTION public.import_dashboard_henan_roster(members jsonb) RETURNS void
LANGUAGE sql SET search_path='' AS $$
 SELECT public.import_dashboard_staff_roster(coalesce(jsonb_agg(x||'{"organization":"henan"}'::jsonb),'[]'),false)
 FROM jsonb_array_elements(members) x;
$$;

-- PostgREST verifies the bearer JWT before this function runs. Read the current
-- session, verified Auth identity and membership together, on every request.
CREATE OR REPLACE FUNCTION public.current_dashboard_account()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'memberId', m.id, 'userId', m.user_id, 'loginName', m.login_name,
    'name', m.name, 'organization', m.organization, 'tenantRole', m.tenant_role,
    'phone', m.phone, 'disabled', m.disabled, 'hostingGroupId', b.stride_group_id,
    'tenant', jsonb_build_object('name', t.name, 'readsAllTenants', t.reads_all_tenants)
  )
  FROM auth.sessions s
  JOIN auth.users u ON u.id = s.user_id
  JOIN public.tenant_members m ON m.user_id = u.id
  JOIN public.tenants t ON t.id = m.organization
  LEFT JOIN public.hosting_bindings b ON b.member_id=m.id
  WHERE s.id = nullif(auth.jwt()->>'session_id', '')::uuid
    AND u.id = auth.uid()
    AND (s.not_after IS NULL OR s.not_after > now())
    AND u.deleted_at IS NULL AND (u.banned_until IS NULL OR u.banned_until <= now())
    AND NOT m.disabled
    AND (
      (m.login_name IS NULL AND u.phone_confirmed_at IS NOT NULL
        AND m.phone = '+' || ltrim(nullif(u.phone, ''), '+'))
      OR (m.login_name = 'cakeadmin' AND m.organization = 'headquarters'
        AND nullif(u.phone, '') IS NULL AND u.email = 'cakeadmin@dashboard.cake.invalid'
        AND u.email_confirmed_at IS NOT NULL
        AND u.raw_app_meta_data #>> '{cake_dashboard_account,login_name}' = 'cakeadmin')
    );
$$;
REVOKE ALL ON FUNCTION public.current_dashboard_account() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.current_dashboard_account() TO authenticated;

-- A registered group and its Bots belong to one organization. Only the group within that organization may change.

CREATE OR REPLACE FUNCTION public.register_hosting_directory(
  p_connection_id text, p_groups jsonb, p_check_only boolean DEFAULT true
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE g record; bot text; prev text; previous_tenant text; observed_at timestamptz;
BEGIN
  IF nullif(btrim(p_connection_id),'') IS NULL OR p_connection_id<>btrim(p_connection_id)
    OR jsonb_typeof(p_groups) IS DISTINCT FROM 'array' OR jsonb_array_length(p_groups) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'invalid hosting directory';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.' || p_connection_id, 0));
  observed_at := clock_timestamp();
  IF EXISTS (SELECT FROM jsonb_array_elements(p_groups) item GROUP BY item.value->>'group_id' HAVING count(*)>1)
    OR EXISTS (SELECT FROM jsonb_array_elements(p_groups) item, jsonb_array_elements_text(item.value->'bot_im_ids') b
               GROUP BY b.value HAVING count(*)>1) THEN RAISE EXCEPTION 'duplicate directory identity'; END IF;
  FOR g IN SELECT * FROM jsonb_to_recordset(p_groups) AS x(group_id text,tenant_id text,bot_im_ids text[]) LOOP
    IF nullif(btrim(g.group_id),'') IS NULL OR g.group_id<>btrim(g.group_id) OR g.bot_im_ids IS NULL OR
      NOT EXISTS (SELECT FROM public.tenants t WHERE t.id=g.tenant_id) THEN RAISE EXCEPTION 'invalid tenant or group'; END IF;
    SELECT h.tenant_id INTO prev FROM public.hosting_group_ownership h
      WHERE h.connection_id=p_connection_id AND h.group_id=g.group_id AND h.effective_from<=observed_at
      ORDER BY h.effective_from DESC LIMIT 1;
    IF FOUND THEN
      IF prev IS DISTINCT FROM g.tenant_id THEN RAISE EXCEPTION '小组已登记在其他组织，请核对目录' USING ERRCODE='23514'; END IF;
    ELSIF p_check_only IS FALSE THEN
      INSERT INTO public.hosting_group_ownership VALUES(p_connection_id,g.group_id,observed_at,g.tenant_id);
    END IF;
    FOREACH bot IN ARRAY g.bot_im_ids LOOP
      IF nullif(btrim(bot),'') IS NULL OR bot<>btrim(bot) THEN RAISE EXCEPTION 'invalid bot identity'; END IF;
      SELECT m.group_id, org.tenant_id INTO prev, previous_tenant
        FROM public.hosting_current_bots m
        LEFT JOIN public.hosting_current_groups org ON org.connection_id=m.connection_id AND org.group_id=m.group_id
        WHERE m.connection_id=p_connection_id AND m.bot_im_id=bot;
      IF FOUND AND prev IS NOT NULL AND previous_tenant IS DISTINCT FROM g.tenant_id THEN
        RAISE EXCEPTION '托管号和小组所属组织不一致，请核对 Stride 目录' USING ERRCODE='23514';
      END IF;
      IF EXISTS(SELECT FROM public.hosting_accounts h WHERE h.bot_im_id=bot AND h.tenant_id<>g.tenant_id)
        THEN RAISE EXCEPTION '企微号组织不符' USING ERRCODE='23514'; END IF;
      IF prev IS DISTINCT FROM g.group_id AND p_check_only IS FALSE THEN
        INSERT INTO public.hosting_bot_memberships VALUES(p_connection_id,bot,observed_at,g.group_id);
      END IF;
    END LOOP;
  END LOOP;
END $$;

REVOKE INSERT ON public.hosting_group_ownership,public.hosting_bot_memberships FROM service_role;

CREATE OR REPLACE FUNCTION public.sync_hosting_directory(
  p_connection_id text,p_started_at timestamptz,p_groups jsonb,p_bots jsonb
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET statement_timeout='8s' AS $$
DECLARE previous_start timestamptz; checked timestamptz; registered jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.'||p_connection_id,0));
  IF p_connection_id IS DISTINCT FROM 'stride-primary' THEN RAISE insufficient_privilege; END IF;
  -- 仅凭企业和员工双标识把平台编号转为已登记的稳定编号。保留平台号供发送。
  SELECT coalesce(jsonb_agg(CASE WHEN a.bot_im_id IS NULL THEN b ELSE
     b||jsonb_build_object('id',a.bot_im_id,'platform_id',b->>'id') END),'[]') INTO p_bots
    FROM jsonb_array_elements(p_bots) b LEFT JOIN hosting_accounts a
      ON a.corp_id=b->>'corp_id' AND a.employee_user_id=b->>'employee_user_id';
  SELECT started_at INTO previous_start FROM hosting_directory_scans WHERE connection_id=p_connection_id;
  IF previous_start>=p_started_at THEN RETURN; END IF;
  checked := clock_timestamp();
  IF p_started_at IS NULL OR abs(extract(epoch FROM checked-p_started_at))>120
    OR jsonb_typeof(p_groups) IS DISTINCT FROM 'array' OR jsonb_typeof(p_bots) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_groups)>2000 OR jsonb_array_length(p_bots)>10000
    THEN RAISE EXCEPTION '目录未完整读取或快照已过期' USING ERRCODE='22023'; END IF;
  IF EXISTS (SELECT FROM jsonb_to_recordset(p_groups) g(id text,name text)
             GROUP BY id HAVING count(*)>1 OR nullif(btrim(id),'') IS NULL OR bool_or(name IS NULL))
    OR EXISTS (SELECT FROM jsonb_to_recordset(p_bots) b(id text,group_id text) GROUP BY id
               HAVING count(*)>1 OR nullif(btrim(id),'') IS NULL)
    OR EXISTS (SELECT FROM jsonb_to_recordset(p_bots) b(group_id text)
               LEFT JOIN jsonb_to_recordset(p_groups) g(id text) ON g.id=b.group_id WHERE g.id IS NULL)
    THEN RAISE EXCEPTION '两份 Stride 目录不一致，请重新同步' USING ERRCODE='22023'; END IF;

  -- Only registered groups can assign an organization. Absence from a scan does not change ownership.
  WITH bot_lists AS (
    SELECT b.group_id, jsonb_agg(b.id) AS ids FROM jsonb_to_recordset(p_bots) b(id text,group_id text)
    GROUP BY b.group_id
  )
  SELECT jsonb_agg(jsonb_build_object('group_id',g.id,'tenant_id',o.tenant_id,'bot_im_ids',coalesce(b.ids,'[]')))
    INTO registered FROM jsonb_to_recordset(p_groups) g(id text)
    JOIN hosting_current_groups o ON o.connection_id=p_connection_id AND o.group_id=g.id AND o.tenant_id IS NOT NULL
    LEFT JOIN bot_lists b ON b.group_id=g.id;
  IF registered IS NOT NULL THEN
    PERFORM register_hosting_directory(p_connection_id,registered,false);
  END IF;

  INSERT INTO hosting_directory_scans VALUES(p_connection_id,p_started_at,checked,p_groups,p_bots)
    ON CONFLICT(connection_id) DO UPDATE SET started_at=excluded.started_at,checked_at=excluded.checked_at,
      groups=excluded.groups,bots=excluded.bots;
END $$;

-- 必须依据近期完整目录显式确认单号移出。未同步或普通缺席均不会自动解绑。
CREATE OR REPLACE FUNCTION public.end_stride_membership(p_connection_id text,p_actor uuid,p_bot text,p_group text,p_tenant text,p_revision integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 PERFORM wecom_check_admin(p_actor);
 PERFORM pg_advisory_xact_lock(hashtext('cake.wecom.directory'));
 PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.stride-primary',0));
 IF p_connection_id IS DISTINCT FROM 'stride-primary' OR
    NOT EXISTS(SELECT FROM hosting_current_bots b JOIN hosting_current_groups g USING(connection_id,group_id)
      WHERE b.connection_id=p_connection_id AND b.bot_im_id=p_bot AND b.group_id=p_group AND g.tenant_id=p_tenant)
    OR NOT EXISTS(SELECT FROM hosting_directory_scans d WHERE d.connection_id=p_connection_id
      AND checked_at>=clock_timestamp()-interval '10 minutes'
      AND NOT EXISTS(SELECT FROM jsonb_array_elements(d.bots) x WHERE x->>'id'=p_bot))
    OR NOT EXISTS(SELECT FROM hosting_accounts WHERE bot_im_id=p_bot AND tenant_id=p_tenant
       AND channel='wecom-stride' AND group_id=p_group AND revision=p_revision AND NOT hosting_enabled FOR UPDATE)
    OR EXISTS(SELECT FROM agent_action_records WHERE account_id=p_bot AND mode='execute'
       AND kind='wecom.reply_segment' AND status IN ('unknown','executing'))
   THEN RAISE EXCEPTION '请停托、核实原尝试和最新目录' USING ERRCODE='23514'; END IF;
 INSERT INTO hosting_bot_memberships VALUES(p_connection_id,p_bot,clock_timestamp(),NULL);
END $$;
REVOKE ALL ON FUNCTION public.end_stride_membership(text,uuid,text,text,text,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.end_stride_membership(text,uuid,text,text,text,integer) TO service_role;

CREATE OR REPLACE FUNCTION public.invalidate_stride_membership() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 UPDATE hosting_accounts SET hosting_enabled=false WHERE bot_im_id=NEW.bot_im_id AND channel='wecom-stride';
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS invalidate_stride_membership ON public.hosting_bot_memberships;
CREATE TRIGGER invalidate_stride_membership AFTER INSERT ON public.hosting_bot_memberships
 FOR EACH ROW WHEN (NEW.connection_id='stride-primary') EXECUTE FUNCTION public.invalidate_stride_membership();
NOTIFY pgrst,'reload schema';
