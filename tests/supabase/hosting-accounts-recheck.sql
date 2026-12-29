DO $$
BEGIN
 ASSERT to_regclass('public.hosting_bindings') IS NULL AND to_regclass('public.wecom_corporations') IS NULL;
 ASSERT (SELECT count(*)=12 AND count(member_id)=7 AND count(*) FILTER(WHERE hosting_enabled)=7
   FROM hosting_accounts WHERE channel='wecom-stride');
 ASSERT NOT EXISTS (SELECT FROM hosting_accounts a LEFT JOIN tenant_members m ON m.hosting_group_id=a.group_id
  WHERE a.channel='wecom-stride' AND (a.member_id IS DISTINCT FROM m.id OR a.hosting_enabled<>(a.group_id='G')));
 ASSERT EXISTS(SELECT FROM tenant_members WHERE hosting_group_id='empty-legacy');
 ASSERT EXISTS(SELECT FROM hosting_accounts WHERE bot_im_id='B' AND member_id IS NULL AND group_id IS NULL);
 ASSERT EXISTS(SELECT FROM dashboard_member_bindings WHERE name='Manager' AND peashot_employee_id='bound');
 ASSERT (SELECT count(*)=3 FROM chat_messages);
 ASSERT EXISTS(SELECT FROM agent_action_records WHERE status='unknown' AND request_id='req' AND attempts=1);
 ASSERT wecom_delivery_route('A')->>'channel'='wecom-stride';
 ASSERT wecom_delivery_route('S2')->>'corpRevision'='0';
 ASSERT wecom_delivery_route('S12') IS NULL;
 ASSERT jsonb_array_length(wecom_stride_senders(ARRAY['S12']))=1;
END $$;
