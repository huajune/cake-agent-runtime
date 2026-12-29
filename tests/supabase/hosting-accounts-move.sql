-- 同一员工换地址、转空组、再移出。仅转组才改变主动任务所属范围。
DO $$
DECLARE a hosting_accounts; previous_sender jsonb; scan_groups jsonb; others jsonb; row_data jsonb;
BEGIN
 SELECT * INTO STRICT a FROM hosting_accounts WHERE group_id='group-11';
 SELECT groups,(SELECT jsonb_agg(x) FROM jsonb_array_elements(bots) x WHERE x->>'id'<>a.bot_im_id)
 INTO scan_groups,others FROM hosting_directory_scans WHERE connection_id='stride-primary';
 previous_sender:=wecom_stride_senders(ARRAY[a.bot_im_id]);
 PERFORM set_hosting_group_blacklisted(a.group_id,true);
 ASSERT wecom_delivery_route(a.bot_im_id) IS NULL AND wecom_stride_senders(ARRAY[a.bot_im_id])=previous_sender;
 PERFORM set_hosting_group_blacklisted(a.group_id,false);
 row_data:=jsonb_build_object('id','rotated','corp_id',a.corp_id,'employee_user_id',a.wecom_user_id,'group_id','group-12');
 PERFORM sync_hosting_directory('stride-primary',clock_timestamp(),scan_groups,others||row_data);
 ASSERT EXISTS(SELECT FROM wecom_bound_accounts h JOIN tenant_members m ON m.id=h.member_id
    WHERE h.bot_im_id=a.bot_im_id AND h.stride_bot_id='rotated' AND h.stride_verified AND h.group_id='group-12'
      AND m.hosting_group_id=h.group_id AND NOT h.hosting_enabled);
 PERFORM sync_hosting_directory('stride-primary',clock_timestamp(),scan_groups,others||(row_data||'{"group_id":"group-11"}'));
 ASSERT EXISTS(SELECT FROM hosting_accounts WHERE bot_im_id=a.bot_im_id AND member_id=a.member_id AND hosting_enabled);
 PERFORM sync_hosting_directory('stride-primary',clock_timestamp(),scan_groups,
   others||(row_data||'{"group_id":"group-11"}')||'{"id":"fresh","corp_id":"ww_test","employee_user_id":"new-user","group_id":"group-12"}');
 ASSERT EXISTS(SELECT FROM hosting_accounts h JOIN tenant_members m ON h.member_id=m.id
  WHERE bot_im_id='fresh' AND NOT hosting_enabled AND m.hosting_group_id='group-12');
 ASSERT (SELECT count(*)=13 AND count(*) FILTER(WHERE hosting_enabled)=7 FROM hosting_accounts);
END $$;
ROLLBACK;
