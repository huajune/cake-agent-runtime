-- 与 Gateway 同批切换。迁移事务内锁住两套写入入口，旧表存在时才读取一次。
SELECT pg_advisory_xact_lock(hashtext('cake.wecom.directory'));
SELECT pg_advisory_xact_lock(hashtextextended('cake.hosting.stride-primary',0));
DROP TRIGGER IF EXISTS wecom_revision ON public.hosting_accounts;
DROP TRIGGER IF EXISTS invalidate_member_hosting ON public.tenant_members;
DROP TRIGGER IF EXISTS invalidate_stride_membership ON public.hosting_bot_memberships;
DROP FUNCTION IF EXISTS public.invalidate_stride_membership();
DROP FUNCTION IF EXISTS public.wecom_stride_batch(uuid,jsonb,boolean);
DROP FUNCTION IF EXISTS public.change_wecom_channel(uuid,jsonb);
DROP FUNCTION IF EXISTS public.set_personal_hosting(uuid,text,integer,boolean);
DROP VIEW IF EXISTS public.dashboard_member_bindings;
DROP VIEW IF EXISTS public.wecom_bound_accounts;
ALTER TABLE public.hosting_accounts DROP CONSTRAINT IF EXISTS hosting_accounts_corp_id_fkey,
 ALTER COLUMN group_id DROP NOT NULL, ALTER COLUMN updated_by DROP NOT NULL,
 ADD COLUMN IF NOT EXISTS execution_expires_at timestamptz;

DO $$
BEGIN
 IF to_regclass('public.wecom_corporations') IS NOT NULL THEN
   -- 只迁出连接和凭据文件引用。未授权的旧引用封存，不能因升级开始拉取。
   INSERT INTO public.system_config(key,value,description)
    SELECT 'wecom_corp:'||corp_id,jsonb_strip_nulls(jsonb_build_object(
      'name',name,'archiveConnectionId',archive_connection_id,'revision',revision,
      'credentialRef',CASE WHEN archive_enabled THEN credential_ref END,
      'inactiveRef',CASE WHEN NOT archive_enabled THEN credential_ref END)),'企微存档服务端连接'
    FROM public.wecom_corporations
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now();
 END IF;
 IF EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.hosting_accounts'::regclass
    AND attname='employee_user_id' AND NOT attisdropped) THEN
   ALTER TABLE public.hosting_accounts RENAME COLUMN employee_user_id TO wecom_user_id;
 END IF;
 IF to_regclass('public.hosting_bindings') IS NOT NULL THEN
   LOCK TABLE public.hosting_bindings,public.tenant_members,public.hosting_accounts IN SHARE ROW EXCLUSIVE MODE;
   IF EXISTS (SELECT FROM public.hosting_bindings b JOIN public.tenant_members m ON m.id=b.member_id
       LEFT JOIN public.hosting_accounts a ON a.bot_im_id=b.peashot_bot_im_id
       LEFT JOIN public.hosting_current_groups g ON g.connection_id='stride-primary' AND g.group_id=b.stride_group_id
       WHERE a.tenant_id<>m.organization OR a.channel<>'wecom-peashot' OR g.tenant_id<>m.organization)
     THEN RAISE EXCEPTION '先核实冲突的成员、企微渠道和组织'; END IF;
   -- 包括已删除绑定及显式解绑。旧列中的残值没有授权效力。
   UPDATE public.tenant_members m SET hosting_group_id=(SELECT stride_group_id FROM public.hosting_bindings WHERE member_id=m.id)
    WHERE m.hosting_group_id IS DISTINCT FROM (SELECT stride_group_id FROM public.hosting_bindings WHERE member_id=m.id);
   UPDATE public.hosting_accounts a SET member_id=(SELECT member_id FROM public.hosting_bindings WHERE peashot_bot_im_id=a.bot_im_id),
     group_id=NULL,hosting_enabled=false,effective_at=clock_timestamp(),revision=revision+1,updated_at=now()
     WHERE channel='wecom-peashot';
 END IF;
 IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.hosting_accounts'::regclass AND conname='hosting_channel_scope') THEN
   ALTER TABLE public.hosting_accounts ADD CONSTRAINT hosting_channel_scope CHECK (
     corp_id ~ '^[A-Za-z0-9][A-Za-z0-9_@.-]{0,79}$' AND corp_id<>'group_callback_org' AND
     ((channel='wecom-peashot' AND group_id IS NULL AND (NOT hosting_enabled OR (member_id IS NOT NULL AND execution_expires_at IS NOT NULL)))
      OR (channel='wecom-stride' AND group_id IS NOT NULL AND execution_expires_at IS NULL)));
 END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS tenant_members_hosting_group_owner ON public.tenant_members(hosting_group_id) WHERE hosting_group_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS hosting_accounts_personal_owner ON public.hosting_accounts(member_id)
 WHERE channel='wecom-peashot' AND member_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS hosting_accounts_member ON public.hosting_accounts(tenant_id,member_id);
CREATE INDEX IF NOT EXISTS hosting_accounts_expiry ON public.hosting_accounts(execution_expires_at)
 WHERE channel='wecom-peashot' AND hosting_enabled;

-- 复用已限制到服务端的 system_config 命名空间。没有存档连接也能绑定或使用 Stride。
CREATE OR REPLACE VIEW public.wecom_archive_connections WITH (security_invoker=true) AS
 SELECT substr(key,length('wecom_corp:')+1) AS corp_id,value->>'name' AS name,
        value->>'archiveConnectionId' AS archive_connection_id,value->>'credentialRef' AS credential_ref,
        (value->>'revision')::integer AS revision
 FROM public.system_config WHERE starts_with(key,'wecom_corp:');
REVOKE ALL ON public.wecom_archive_connections FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.wecom_archive_connections TO service_role;

CREATE OR REPLACE FUNCTION public.wecom_revision_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 IF TG_OP='UPDATE' THEN
   IF (NEW.bot_im_id,NEW.corp_id,NEW.wecom_user_id,NEW.tenant_id) IS DISTINCT FROM
      (OLD.bot_im_id,OLD.corp_id,OLD.wecom_user_id,OLD.tenant_id) THEN RAISE EXCEPTION 'immutable_account'; END IF;
   -- 同一执行连接续租不改变已经接收的消息版本。
   IF NEW.execution_expires_at IS DISTINCT FROM OLD.execution_expires_at
     AND NEW.hosting_enabled AND OLD.hosting_enabled AND OLD.execution_expires_at>clock_timestamp()
     AND (NEW.member_id,NEW.channel) IS NOT DISTINCT FROM (OLD.member_id,OLD.channel)
     THEN RETURN NEW; END IF;
   NEW.revision:=OLD.revision+1;
   NEW.created_at:=OLD.created_at;
   NEW.updated_at:=clock_timestamp();
   NEW.effective_at:=NEW.updated_at;
 END IF;
 IF NEW.channel='wecom-peashot' AND NEW.hosting_enabled AND NOT EXISTS(
    SELECT FROM tenant_members m WHERE m.id=NEW.member_id AND m.organization=NEW.tenant_id
      AND m.user_id IS NOT NULL AND NOT m.disabled AND m.tenant_role='group_leader' AND m.login_name IS NULL)
   THEN RAISE EXCEPTION 'member_unavailable' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER wecom_revision BEFORE INSERT OR UPDATE ON public.hosting_accounts FOR EACH ROW EXECUTE FUNCTION public.wecom_revision_guard();

CREATE OR REPLACE FUNCTION public.invalidate_member_hosting() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF TG_OP='UPDATE' THEN
   IF (NEW.organization,NEW.user_id,NEW.disabled,NEW.tenant_role) IS DISTINCT FROM
      (OLD.organization,OLD.user_id,OLD.disabled,OLD.tenant_role) THEN
     UPDATE hosting_accounts SET hosting_enabled=false,execution_expires_at=NULL,
       member_id=CASE WHEN NEW.organization=OLD.organization AND NEW.tenant_role='group_leader' THEN OLD.id END
       WHERE channel='wecom-peashot' AND member_id=OLD.id;
   END IF;
   IF NEW.hosting_group_id IS NOT DISTINCT FROM OLD.hosting_group_id AND NEW.organization=OLD.organization THEN RETURN NEW; END IF;
   UPDATE hosting_accounts SET member_id=NULL WHERE channel='wecom-stride' AND tenant_id=OLD.organization
     AND group_id=OLD.hosting_group_id AND member_id=OLD.id;
 END IF;
 UPDATE hosting_accounts SET member_id=NEW.id WHERE channel='wecom-stride' AND tenant_id=NEW.organization
   AND group_id=NEW.hosting_group_id AND member_id IS DISTINCT FROM NEW.id;
 RETURN NEW;
END $$;
CREATE TRIGGER invalidate_member_hosting AFTER INSERT OR UPDATE OF organization,user_id,disabled,tenant_role,hosting_group_id
 ON public.tenant_members FOR EACH ROW EXECUTE FUNCTION public.invalidate_member_hosting();

-- 名册保留上游字段名。缺少双标识不能凭姓名建号。组级设置独立存放，空组和转组使用同一规则。
CREATE OR REPLACE FUNCTION public.refresh_stride_accounts(p_group text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET statement_timeout='8s' AS $$
DECLARE blocked jsonb;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.stride-primary',0));
 SELECT value INTO blocked FROM system_config WHERE key='group_blacklist';
 INSERT INTO hosting_accounts AS a(bot_im_id,corp_id,wecom_user_id,tenant_id,group_id,member_id,channel,hosting_enabled)
 SELECT b.id,b.corp_id,b.employee_user_id,g.tenant_id,b.group_id,m.id,'wecom-stride',
   NOT EXISTS(SELECT FROM jsonb_array_elements(blocked) x WHERE x->>'group_id'=b.group_id)
 FROM hosting_directory_scans d CROSS JOIN LATERAL
   jsonb_to_recordset(d.bots) b(id text,corp_id text,employee_user_id text,group_id text)
 JOIN hosting_current_groups g ON g.connection_id='stride-primary' AND g.group_id=b.group_id
 JOIN hosting_current_bots h ON h.connection_id=g.connection_id AND h.bot_im_id=b.id AND h.group_id=b.group_id
 LEFT JOIN tenant_members m ON m.organization=g.tenant_id AND m.hosting_group_id=g.group_id
 WHERE d.connection_id='stride-primary' AND (p_group IS NULL OR b.group_id=p_group)
   AND nullif(b.corp_id,'') IS NOT NULL AND nullif(b.employee_user_id,'') IS NOT NULL
 ON CONFLICT(corp_id,wecom_user_id) DO UPDATE SET group_id=excluded.group_id,member_id=excluded.member_id,
   hosting_enabled=excluded.hosting_enabled,updated_by=NULL
 WHERE a.channel='wecom-stride' AND a.tenant_id=excluded.tenant_id AND
  (a.group_id,a.member_id,a.hosting_enabled) IS DISTINCT FROM (excluded.group_id,excluded.member_id,excluded.hosting_enabled);
END $$;
REVOKE ALL ON FUNCTION public.refresh_stride_accounts(text) FROM PUBLIC,anon,authenticated,service_role;
SELECT public.refresh_stride_accounts();

CREATE OR REPLACE FUNCTION public.invalidate_stride_membership() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 UPDATE hosting_accounts SET hosting_enabled=false,member_id=NULL WHERE bot_im_id=NEW.bot_im_id AND channel='wecom-stride';
 RETURN NEW;
END $$;
CREATE TRIGGER invalidate_stride_membership AFTER INSERT ON public.hosting_bot_memberships
 FOR EACH ROW WHEN (NEW.connection_id='stride-primary' AND NEW.group_id IS NULL) EXECUTE FUNCTION public.invalidate_stride_membership();
CREATE OR REPLACE FUNCTION public.set_hosting_group_blacklisted(
  p_group_id text, p_blacklisted boolean, p_reason text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '4s'
SET lock_timeout = '3s'
AS $$
DECLARE v_items jsonb;
BEGIN
  IF p_group_id IS NULL OR btrim(p_group_id) = '' OR p_blacklisted IS NULL THEN
    RAISE EXCEPTION 'group_id and blacklisted are required';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.stride-primary',0));
  INSERT INTO public.system_config(key, value, description)
    VALUES ('group_blacklist', '[]'::jsonb, '小组黑名单（不触发AI回复但记录历史）')
    ON CONFLICT (key) DO NOTHING;
  SELECT value INTO v_items FROM public.system_config
    WHERE key = 'group_blacklist' FOR UPDATE;
  IF jsonb_typeof(v_items) <> 'array' THEN
    RAISE EXCEPTION 'invalid group blacklist';
  END IF;
  SELECT coalesce(jsonb_agg(item), '[]'::jsonb) INTO v_items
    FROM jsonb_array_elements(v_items) AS item
    WHERE item->>'group_id' IS DISTINCT FROM p_group_id;
  IF p_blacklisted THEN
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'group_id', p_group_id, 'reason', p_reason,
      'added_at', floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
    ));
  END IF;
  UPDATE public.system_config SET value = v_items, updated_at = now()
    WHERE key = 'group_blacklist';
  UPDATE hosting_accounts a SET hosting_enabled=NOT p_blacklisted,updated_by=NULL
   FROM hosting_current_groups g JOIN hosting_current_bots b USING(connection_id,group_id)
   WHERE g.connection_id='stride-primary' AND g.group_id=p_group_id AND g.tenant_id=a.tenant_id
     AND a.group_id=g.group_id AND a.bot_im_id=b.bot_im_id AND a.channel='wecom-stride'
     AND a.hosting_enabled=p_blacklisted;
  RETURN v_items;
END;
$$;

CREATE OR REPLACE FUNCTION public.set_tenant_hosting_group_blacklisted(
  p_connection_id text, p_tenant_id text, p_group_id text, p_blacklisted boolean, p_reason text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
SET statement_timeout = '4s' SET lock_timeout = '3s' AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('cake.hosting.' || p_connection_id, 0));
  IF p_connection_id IS DISTINCT FROM 'stride-primary' OR NOT EXISTS (
    SELECT FROM public.hosting_current_groups
    WHERE connection_id = p_connection_id AND group_id = p_group_id AND tenant_id = p_tenant_id
  ) THEN
    RAISE EXCEPTION '无权操作此小组' USING ERRCODE = '42501';
  END IF;
  RETURN public.set_hosting_group_blacklisted(p_group_id, p_blacklisted, p_reason);
END;
$$;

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
      ON a.corp_id=b->>'corp_id' AND a.wecom_user_id=b->>'employee_user_id';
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
  PERFORM refresh_stride_accounts();
END
$$;

CREATE OR REPLACE FUNCTION public.save_hosting_bindings(
 p_connection_id text,p_member_id uuid,p_tenant text,p_actor uuid,p_stride jsonb DEFAULT NULL,p_peashot jsonb DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET statement_timeout='10s' AS $$
DECLARE
 member tenant_members; owner_id uuid; scan hosting_directory_scans;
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
 IF p_stride IS NOT NULL THEN
   IF grp IS NOT NULL THEN
     SELECT * INTO scan FROM hosting_directory_scans WHERE connection_id=p_connection_id;
     IF scan.checked_at IS NULL OR scan.checked_at<clock_timestamp()-interval '10 minutes'
       OR NOT EXISTS(SELECT FROM jsonb_to_recordset(scan.groups) g(id text) WHERE id=grp)
       THEN RAISE EXCEPTION '请同步 Stride 目录后重新选择小组' USING ERRCODE='23514'; END IF;
     IF EXISTS(SELECT FROM hosting_current_groups WHERE connection_id=p_connection_id AND group_id=grp AND tenant_id IS DISTINCT FROM p_tenant)
       THEN RAISE EXCEPTION '小组不属于本组织' USING ERRCODE='23514'; END IF;
     SELECT id INTO owner_id FROM tenant_members WHERE hosting_group_id=grp FOR UPDATE;
   END IF;
   IF member.hosting_group_id IS DISTINCT FROM grp THEN
     IF owner_id IS DISTINCT FROM (p_stride->>'previousOwnerId')::uuid OR member.hosting_group_id IS DISTINCT FROM p_stride->>'previousGroupId'
       OR EXISTS(SELECT FROM tenant_members WHERE id=owner_id AND organization<>p_tenant)
       THEN RAISE EXCEPTION '小组负责人已变化，请刷新后核对交接' USING ERRCODE='23514'; END IF;
     UPDATE tenant_members SET hosting_group_id=NULL WHERE id=owner_id;
     UPDATE tenant_members SET hosting_group_id=grp WHERE id=p_member_id;
     INSERT INTO hosting_owner_changes(connection_id,group_id,previous_member,member_id,member_previous_group,actor_id)
      VALUES(p_connection_id,coalesce(grp,member.hosting_group_id),owner_id,p_member_id,member.hosting_group_id,p_actor);
   END IF;
   IF grp IS NOT NULL THEN
     PERFORM register_hosting_directory(p_connection_id,jsonb_build_array(jsonb_build_object(
       'group_id',grp,'tenant_id',p_tenant,'bot_im_ids',
       (SELECT coalesce(jsonb_agg(b.id),'[]') FROM jsonb_to_recordset(scan.bots) b(id text,group_id text) WHERE b.group_id=grp))),false);
     PERFORM refresh_stride_accounts(grp);
   END IF;
 END IF;
 IF p_peashot IS NULL THEN RETURN; END IF;
 SELECT bot_im_id INTO old_bot FROM hosting_accounts
   WHERE channel='wecom-peashot' AND tenant_id=p_tenant AND member_id=p_member_id FOR UPDATE;
 IF old_bot IS DISTINCT FROM p_peashot->>'previousBotId' OR (corp IS NULL)<>(emp IS NULL)
   OR member.user_id IS NULL OR (corp IS NULL AND old_bot IS NULL)
   THEN RAISE EXCEPTION '请刷新并核对个人企微原绑定及两个 ID' USING ERRCODE='23514'; END IF;
 IF corp IS NOT NULL THEN
   SELECT * INTO account FROM hosting_accounts WHERE corp_id=corp AND wecom_user_id=emp FOR UPDATE;
   IF FOUND THEN
     IF account.tenant_id<>p_tenant OR account.channel<>'wecom-peashot'
       THEN RAISE EXCEPTION '企微归属或托管渠道不符' USING ERRCODE='23514'; END IF;
     IF account.member_id IS NOT NULL AND account.member_id<>p_member_id
       THEN RAISE EXCEPTION '小组或个人企微已由其他成员绑定' USING ERRCODE='23514'; END IF;
     bot:=account.bot_im_id;
   ELSE
     bot:='wb_'||replace(gen_random_uuid()::text,'-','');
     INSERT INTO hosting_accounts(bot_im_id,corp_id,wecom_user_id,tenant_id,channel,updated_by)
      VALUES(bot,corp,emp,p_tenant,'wecom-peashot',p_actor);
   END IF;
 END IF;
 IF old_bot IS NOT DISTINCT FROM bot THEN RETURN; END IF;
 -- 撤销立即生效。在途动作仍按冻结的原请求对账，不能把结果转给新成员。
 UPDATE hosting_accounts SET member_id=NULL,hosting_enabled=false,execution_expires_at=NULL,updated_by=p_actor
  WHERE bot_im_id=old_bot AND tenant_id=p_tenant AND channel='wecom-peashot';
 UPDATE hosting_accounts SET member_id=p_member_id,hosting_enabled=false,execution_expires_at=NULL,updated_by=p_actor
  WHERE bot_im_id=bot AND tenant_id=p_tenant AND channel='wecom-peashot';
EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION '小组或个人企微已由其他成员绑定' USING ERRCODE='23514';
END
$$;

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
      LEFT JOIN tenant_members a ON a.hosting_group_id=g.id LEFT JOIN bot_lists l ON l.group_id=g.id
  ),'[]'))
$$;

CREATE OR REPLACE FUNCTION public.import_dashboard_staff_roster(members jsonb, validate_only boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE m record; a public.tenant_members%ROWTYPE;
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
        WHERE phone=m.phone OR feishu_open_id=m.feishu_open_id OR hosting_group_id=m.hosting_group_id;
    EXCEPTION WHEN no_data_found THEN
      IF NOT validate_only THEN
        INSERT INTO public.tenant_members(name,phone,organization,tenant_role,hosting_group_id,feishu_open_id)
        VALUES(m.name,m.phone,m.organization,coalesce(m.tenant_role,'group_leader'),m.hosting_group_id,m.feishu_open_id);
      END IF;
      CONTINUE;
    END;
    IF a.hosting_group_id=m.hosting_group_id AND a.phone IS NOT NULL AND m.phone IS NOT NULL AND a.phone<>m.phone
      THEN RAISE unique_violation; END IF;
    IF a.name <> m.name OR a.organization <> m.organization
      OR (a.user_id IS NOT NULL AND NOT a.disabled AND m.tenant_role IS NOT NULL AND m.tenant_role <> a.tenant_role)
      OR (a.phone IS NOT NULL AND a.phone <> m.phone)
      OR (a.hosting_group_id IS NOT NULL AND a.hosting_group_id <> m.hosting_group_id)
      OR (a.feishu_open_id IS NOT NULL AND a.feishu_open_id <> m.feishu_open_id) THEN
      RAISE EXCEPTION 'Staff identity conflicts with an existing account' USING ERRCODE='23514';
    END IF;
    IF NOT validate_only AND NOT a.disabled THEN
      UPDATE public.tenant_members SET phone=coalesce(a.phone,m.phone),
        tenant_role=CASE WHEN a.user_id IS NULL THEN coalesce(m.tenant_role,a.tenant_role) ELSE a.tenant_role END,
        hosting_group_id=coalesce(a.hosting_group_id,m.hosting_group_id),
        feishu_open_id=coalesce(a.feishu_open_id,m.feishu_open_id)
        WHERE id=a.id;
    END IF;
  END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION public.current_dashboard_account()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'memberId', m.id, 'userId', m.user_id, 'loginName', m.login_name,
    'name', m.name, 'organization', m.organization, 'tenantRole', m.tenant_role,
    'phone', m.phone, 'disabled', m.disabled, 'hostingGroupId', m.hosting_group_id,
    'tenant', jsonb_build_object('name', t.name, 'readsAllTenants', t.reads_all_tenants)
  )
  FROM auth.sessions s
  JOIN auth.users u ON u.id = s.user_id
  JOIN public.tenant_members m ON m.user_id = u.id
  JOIN public.tenants t ON t.id = m.organization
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

CREATE OR REPLACE FUNCTION public.hosting_tenant_at(
  p_connection_id text,p_bot_im_id text,p_group_id text,p_occurred_at timestamptz
) RETURNS text LANGUAGE plpgsql STABLE SET search_path=public,pg_temp AS $$
DECLARE registered_group text; bot_owner text; event_owner text;
BEGIN
  -- 官方连接依据企业和不可跨组织变更的账号归属。旧历史的原有证据仍保留。
  IF p_connection_id<>'stride-primary' AND EXISTS (
      SELECT FROM wecom_archive_connections WHERE archive_connection_id=p_connection_id) THEN
    RETURN (SELECT a.tenant_id FROM hosting_accounts a JOIN wecom_archive_connections c USING(corp_id)
             WHERE a.bot_im_id=p_bot_im_id AND c.archive_connection_id=p_connection_id);
  END IF;
  SELECT group_id INTO registered_group FROM hosting_bot_memberships
    WHERE connection_id=p_connection_id AND bot_im_id=p_bot_im_id AND effective_from<=p_occurred_at
    ORDER BY effective_from DESC LIMIT 1;
  IF FOUND THEN
    IF registered_group IS NULL THEN RETURN NULL; END IF;
    SELECT tenant_id INTO bot_owner FROM hosting_group_ownership
      WHERE connection_id=p_connection_id AND group_id=registered_group AND effective_from<=p_occurred_at
      ORDER BY effective_from DESC LIMIT 1;
    IF p_group_id IS NULL OR p_group_id=registered_group THEN RETURN bot_owner; END IF;
  END IF;
  SELECT tenant_id INTO event_owner FROM hosting_group_ownership
    WHERE connection_id=p_connection_id AND group_id=p_group_id AND effective_from<=p_occurred_at
    ORDER BY effective_from DESC LIMIT 1;
  IF registered_group IS NOT NULL AND bot_owner IS DISTINCT FROM event_owner THEN RETURN NULL; END IF;
  RETURN event_owner;
END
$$;

CREATE OR REPLACE VIEW public.wecom_bound_accounts WITH (security_invoker=true) AS
 SELECT a.bot_im_id,a.corp_id,a.wecom_user_id,a.tenant_id,a.group_id,a.channel,
        a.hosting_enabled AND (a.channel='wecom-stride' OR a.execution_expires_at>now()) AS hosting_enabled,
        a.revision,a.effective_at,a.member_id,
        (m.user_id IS NOT NULL AND NOT m.disabled AND m.organization=a.tenant_id
          AND m.login_name IS NULL AND m.tenant_role='group_leader') AS member_active,
        coalesce(sb.platform_id,a.bot_im_id) AS stride_bot_id,sb.name AS stride_name,sb.status AS stride_status,
        (a.channel='wecom-stride' AND b.group_id IS NOT NULL AND g.tenant_id IS NOT DISTINCT FROM a.tenant_id
         AND sb.group_id IS NOT DISTINCT FROM a.group_id AND sb.corp_id IS NOT DISTINCT FROM a.corp_id
         AND sb.employee_user_id IS NOT DISTINCT FROM a.wecom_user_id) AS stride_verified,
        c.archive_connection_id,c.revision AS corp_revision,c.credential_ref IS NOT NULL AS archive_verified,
        coalesce(c.name,a.corp_id) AS corp_name,
        floor(extract(epoch FROM b.effective_from)*1000)::bigint AS stride_revision
 FROM public.hosting_accounts a
 LEFT JOIN public.tenant_members m ON m.id=a.member_id
 LEFT JOIN public.wecom_archive_connections c USING(corp_id)
 LEFT JOIN public.hosting_current_bots b ON b.connection_id='stride-primary' AND b.bot_im_id=a.bot_im_id AND b.group_id=a.group_id
 LEFT JOIN public.hosting_current_groups g ON g.connection_id=b.connection_id AND g.group_id=b.group_id
 LEFT JOIN public.hosting_directory_scans d ON d.connection_id='stride-primary'
 LEFT JOIN LATERAL jsonb_to_recordset(d.bots) sb(id text,platform_id text,name text,group_id text,corp_id text,employee_user_id text,status int)
   ON sb.id=a.bot_im_id;
REVOKE ALL ON public.wecom_bound_accounts FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.wecom_bound_accounts TO service_role;

CREATE OR REPLACE VIEW public.dashboard_member_bindings WITH (security_invoker=true) AS
 SELECT m.id,m.user_id,m.login_name,m.name,m.organization,m.tenant_role,m.phone,m.disabled,
   m.hosting_group_id,sg.name AS hosting_group_name,pa.bot_im_id AS peashot_bot_im_id,
   pa.corp_id AS peashot_corp_id,pa.wecom_user_id AS peashot_employee_id,
   coalesce((SELECT jsonb_agg(jsonb_build_object(
      'channel',a.channel,'imBotId',a.bot_im_id,'name',coalesce(a.stride_name,a.wecom_user_id),
      'corpName',a.corp_name,'employeeUserId',a.wecom_user_id,
      'hostingEnabled',a.hosting_enabled,'strideStatus',CASE WHEN a.channel='wecom-stride' THEN a.stride_status END)
      ORDER BY a.channel DESC,a.bot_im_id)
    FROM public.wecom_bound_accounts a WHERE a.member_id=m.id AND a.tenant_id=m.organization),'[]') AS wecom_details,
   jsonb_build_object('name',t.name,'readsAllTenants',t.reads_all_tenants) AS tenant_summary
 FROM public.tenant_members m JOIN public.tenants t ON t.id=m.organization
 LEFT JOIN public.hosting_accounts pa ON pa.member_id=m.id AND pa.tenant_id=m.organization AND pa.channel='wecom-peashot'
 LEFT JOIN public.hosting_directory_scans scan ON scan.connection_id='stride-primary' AND m.hosting_group_id IS NOT NULL
 LEFT JOIN LATERAL jsonb_to_recordset(scan.groups) sg(id text,name text) ON sg.id=m.hosting_group_id;
REVOKE ALL ON public.dashboard_member_bindings FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.dashboard_member_bindings TO service_role;

CREATE OR REPLACE FUNCTION public.wecom_channel_directory() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object('corps',coalesce((SELECT jsonb_agg(jsonb_build_object(
  'corpId',corp_id,'name',name,'archiveConnectionId',archive_connection_id,
  'credentialRef',credential_ref,'revision',revision) ORDER BY corp_id)
  FROM wecom_archive_connections WHERE credential_ref IS NOT NULL),'[]'),
 'accounts',coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
  'imBotId',bot_im_id,'corpId',corp_id,'employeeUserId',wecom_user_id,'tenantId',tenant_id,
  'groupId',group_id,'memberId',member_id,'channel',channel,'hostingEnabled',hosting_enabled,
  'effectiveAt',effective_at,'revision',revision,'memberActive',member_active,
  'strideBotId',stride_bot_id,'strideRevision',stride_revision,'strideVerified',stride_verified,'archiveVerified',archive_verified
 )) ORDER BY bot_im_id) FROM wecom_bound_accounts),'[]'))
$$;

CREATE OR REPLACE FUNCTION public.wecom_delivery_route(bot text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('imBotId',bot,'employeeUserId',wecom_user_id,'tenantId',tenant_id,
  'memberId',CASE WHEN channel='wecom-peashot' THEN member_id END,'corpId',corp_id,'channel',channel,
  'connectionId',CASE WHEN channel='wecom-peashot' THEN archive_connection_id ELSE 'stride-primary' END,
  'revision',revision,'corpRevision',CASE WHEN channel='wecom-peashot' THEN corp_revision ELSE 0 END))
 FROM wecom_bound_accounts WHERE bot_im_id=bot AND hosting_enabled
 AND (stride_verified OR (channel='wecom-peashot' AND member_active AND archive_verified))
$$;

-- 主动任务只校验 Stride 归属和地址。小组开关和负责人变更都不取消已有提醒。
CREATE OR REPLACE FUNCTION public.wecom_stride_senders(p_ids text[]) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'tenantId',tenant_id,'imBotId',bot_im_id,'groupId',group_id,'platformId',stride_bot_id,
   'employeeUserId',wecom_user_id,'corpId',corp_id,'revision',stride_revision)),'[]')
 FROM wecom_bound_accounts WHERE stride_verified AND (bot_im_id=ANY(p_ids) OR stride_bot_id=ANY(p_ids))
$$;
DROP FUNCTION IF EXISTS public.wecom_stride_authorized(text,text);

-- 仅服务端已校验的 v4 心跳可启用或续期。版本同时隔离换绑、重连和旧连接迟到的 close。
CREATE OR REPLACE FUNCTION public.wecom_execution_heartbeat(p_user uuid,p_bot text,p_revision integer,p_enabled boolean)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET statement_timeout='3s' AS $$
DECLARE a hosting_accounts; rev integer;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('cake.wecom.directory'));
 SELECT h.* INTO a FROM hosting_accounts h JOIN tenant_members m ON m.id=h.member_id AND m.organization=h.tenant_id
  WHERE h.bot_im_id=p_bot AND h.channel='wecom-peashot' AND h.revision=p_revision
   AND NOT m.disabled AND m.user_id=p_user AND m.tenant_role='group_leader' AND m.login_name IS NULL FOR UPDATE OF h,m;
 IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
 IF p_enabled AND (NOT EXISTS(SELECT FROM wecom_archive_connections c WHERE c.corp_id=a.corp_id AND credential_ref IS NOT NULL)
   OR ((NOT a.hosting_enabled OR a.execution_expires_at<=clock_timestamp()) AND EXISTS(
     SELECT FROM agent_action_records WHERE account_id=p_bot AND kind='wecom.reply_segment'
      AND mode='execute' AND status IN ('executing','unknown'))))
   THEN RAISE EXCEPTION 'verify_before_enabling'; END IF;
 UPDATE hosting_accounts SET hosting_enabled=p_enabled,updated_by=p_user,
   execution_expires_at=CASE WHEN p_enabled THEN clock_timestamp()+interval '40 seconds' END
 WHERE bot_im_id=p_bot RETURNING revision INTO rev;
 RETURN rev;
END $$;
CREATE OR REPLACE FUNCTION public.expire_wecom_connections() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp SET statement_timeout='3s' AS $$
 UPDATE hosting_accounts SET hosting_enabled=false,execution_expires_at=NULL
  WHERE channel='wecom-peashot' AND hosting_enabled AND execution_expires_at<=now()
$$;
REVOKE ALL ON FUNCTION public.wecom_execution_heartbeat(uuid,text,integer,boolean),public.expire_wecom_connections()
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wecom_execution_heartbeat(uuid,text,integer,boolean),public.expire_wecom_connections() TO service_role;

CREATE OR REPLACE FUNCTION public.wecom_source_on_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
 NEW.channel_type:=CASE WHEN NEW.hosting_connection_id='stride-primary' THEN 'wecom-stride'
   WHEN EXISTS (SELECT FROM wecom_archive_connections c WHERE c.archive_connection_id=NEW.hosting_connection_id
    AND c.credential_ref IS NOT NULL AND (EXISTS (SELECT FROM hosting_accounts a WHERE a.corp_id=c.corp_id AND a.bot_im_id=NEW.im_bot_id)
      OR (NEW.tenant_id IS NULL AND NEW.history_only_reason='wecom_identity_pending' AND NEW.payload->>'archiveCorpId'=c.corp_id)))
   THEN 'wecom-peashot' END;
 IF NEW.ingress_hash IS NOT NULL AND NEW.channel_type IS NULL THEN RAISE EXCEPTION 'unregistered_inbound_source'; END IF;
 IF NEW.channel_type='wecom-peashot' THEN NEW.hosting_group_id:=NULL; END IF;
 RETURN NEW;
END $$;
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
        AND (l.bot_user_id IS NULL OR l.bot_user_id=a.wecom_user_id)) THEN RETURN NULL; END IF;
 END IF;
 RETURN pair||jsonb_strip_nulls(jsonb_build_object('memoryCorpId',org,'externalUserId',p_external));
END
$$;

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
       AND (chat_id,im_contact_id) IS DISTINCT FROM (NEW.chat_id,NEW.im_contact_id))
     AND NOT EXISTS(SELECT FROM chat_messages WHERE message_id=NEW.message_id)
     THEN RAISE EXCEPTION 'wecom_identity_changed'; END IF;
 END IF;
 RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION public.freeze_wecom_route() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
 IF NEW.kind='wecom.reply_segment' AND NEW.mode='execute' THEN
   PERFORM pg_advisory_xact_lock_shared(hashtext('cake.wecom.directory'));
   NEW.wecom_route:=wecom_delivery_route(NEW.account_id);
   IF NEW.wecom_route IS NULL THEN
     RAISE EXCEPTION 'disabled_wecom_route';
   ELSIF NEW.wecom_route->>'corpId' IS DISTINCT FROM NEW.corp_id THEN RAISE EXCEPTION 'wecom_corp_mismatch';
   END IF;
 END IF;
 RETURN NEW;
END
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
    AND EXISTS (SELECT 1 FROM tenant_members tm JOIN hosting_accounts h ON h.member_id=tm.id
                WHERE h.bot_im_id=a.account_id AND h.channel='wecom-peashot' AND h.execution_expires_at>clock_timestamp() AND h.tenant_id=tm.organization AND tm.id::text=route->>'memberId'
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
END
$$;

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
   OR NOT EXISTS(SELECT FROM hosting_accounts h JOIN wecom_archive_connections c USING(corp_id)
     WHERE h.bot_im_id=a.account_id AND h.corp_id=a.corp_id AND h.tenant_id=a.wecom_route->>'tenantId'
       AND h.wecom_user_id=a.wecom_route->>'employeeUserId' AND c.archive_connection_id=a.wecom_route->>'connectionId')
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
END
$$;

CREATE OR REPLACE FUNCTION public.wecom_archive_anchor(p_corp text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object('seq',archive_seq,'msgid',upstream_msgid)
 FROM chat_messages WHERE channel_type='wecom-peashot' AND archive_seq IS NOT NULL
   AND hosting_connection_id=(SELECT archive_connection_id FROM wecom_archive_connections WHERE corp_id=p_corp AND credential_ref IS NOT NULL)
 ORDER BY archive_seq::numeric DESC LIMIT 1
$$;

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
 ORDER BY m.archive_seq::numeric DESC LIMIT 5
$$;

-- 不使用 CASCADE。若环境中仍有未迁出的依赖，整批回滚。
DO $$
BEGIN
 IF EXISTS(SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.prosrc ~ '\m(wecom_corporations|hosting_bindings|archive_enabled)\M')
    THEN RAISE EXCEPTION '仍有函数依赖旧托管关系'; END IF;
END $$;
DROP TABLE IF EXISTS public.hosting_bindings;
DROP TABLE IF EXISTS public.wecom_corporations;
NOTIFY pgrst,'reload schema';

