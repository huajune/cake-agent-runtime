-- 20261229 迁移后按组织、账号和单号状态核对。只输出汇总。
BEGIN READ ONLY;
SET LOCAL statement_timeout = '20s';
SELECT a.channel,count(*) AS accounts,count(a.member_id) AS bound,
 count(*) FILTER(WHERE a.hosting_enabled) AS enabled,
 count(*) FILTER(WHERE a.channel='wecom-stride' AND a.stride_verified) AS stride_verified,
 count(*) FILTER(WHERE a.channel='wecom-stride' AND a.stride_verified AND a.hosting_enabled) AS stride_enabled_verified,
 count(*) FILTER(WHERE a.member_id IS NOT NULL AND a.tenant_id IS DISTINCT FROM m.organization) AS wrong_tenant,
 count(*) FILTER(WHERE a.channel='wecom-stride' AND a.member_id IS DISTINCT FROM g.id) AS wrong_owner,
 count(*) FILTER(WHERE a.channel='wecom-stride' AND a.hosting_enabled=EXISTS(
 SELECT FROM system_config c CROSS JOIN LATERAL jsonb_array_elements(c.value) x
 WHERE c.key='group_blacklist' AND x->>'group_id'=a.group_id)) AS wrong_switch
 FROM wecom_bound_accounts a LEFT JOIN tenant_members m ON a.member_id=m.id
 LEFT JOIN tenant_members g ON a.group_id=g.hosting_group_id AND g.organization=a.tenant_id GROUP BY a.channel;
SELECT count(*) AS directory_only FROM hosting_current_bots b LEFT JOIN hosting_accounts h USING(bot_im_id)
 WHERE b.connection_id='stride-primary' AND b.group_id IS NOT NULL AND h.bot_im_id IS NULL;
SELECT count(*) AS messages,
 count(*) FILTER (WHERE tenant_id IS NULL) AS unresolved_tenant,
 count(*) FILTER (WHERE channel_type='wecom-peashot' AND (stride_chat_id IS NOT NULL OR stride_im_contact_id IS NOT NULL)) AS unexpected_address,
 count(*) FILTER (WHERE NOT is_self AND NOT is_room AND role='user' AND nullif(external_user_id,'') IS NULL) AS missing_customer,
 count(*) FILTER (WHERE history_only_reason='wecom_identity_pending') AS pending_identity,
 count(*) FILTER (WHERE stride_chat_id IS NOT NULL AND stride_im_contact_id IS NOT NULL) AS verified_pairs
 FROM chat_messages;
SELECT count(*) AS customers_with_conflicting_pairs FROM (
 SELECT 1 FROM chat_messages WHERE NOT is_room AND NOT is_self AND role='user'
   AND tenant_id IS NOT NULL AND im_bot_id IS NOT NULL AND nullif(external_user_id,'') IS NOT NULL
   AND nullif(im_contact_id,'') IS NOT NULL AND (hosting_connection_id='stride-primary' OR channel_type='wecom-peashot')
 GROUP BY tenant_id,im_bot_id,external_user_id HAVING count(DISTINCT (chat_id,im_contact_id))>1
) conflicts;
SELECT
 (SELECT count(*) FROM agent_long_term_memories WHERE tenant_id IS NULL) AS legacy_memories,
 (SELECT count(*) FROM agent_reply_turns WHERE recovery->>'tenantId' IS NULL) AS unresolved_turns,
 (SELECT count(*) FROM agent_action_records WHERE mode='execute' AND kind='wecom.reply_segment'
   AND status IN ('executing','unknown')) AS unsettled_actions;
ROLLBACK;
