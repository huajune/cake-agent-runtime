-- 跨组织只提示核对归属，同组织才说明当前托管渠道。保留原绑定事务及权限。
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
     IF account.tenant_id<>p_tenant THEN
       RAISE EXCEPTION '该企微号属于其他组织，请核对成员所属组织、企业 CorpID 和员工 UserID。' USING ERRCODE='23514';
     END IF;
     IF account.channel<>'wecom-peashot' THEN
       RAISE EXCEPTION '该企微号已归属 Stride，请联系运维切换到 PeaShot 后再绑定。' USING ERRCODE='23514';
     END IF;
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
