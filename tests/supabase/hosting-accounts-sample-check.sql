DO $$
BEGIN
 ASSERT (SELECT count(*)=17 FROM tenant_members WHERE hosting_group_id IS NOT NULL);
 ASSERT (SELECT count(*)=12 AND count(member_id)=12 AND count(*) FILTER (WHERE hosting_enabled)=7 FROM hosting_accounts);
 ASSERT NOT EXISTS (SELECT FROM sample_groups g
   JOIN tenant_members m ON m.name=g.id
   LEFT JOIN hosting_accounts a ON a.group_id=g.id
   GROUP BY g.id,g.bots,g.paused,g.org,m.id,m.hosting_group_id
   HAVING count(a.bot_im_id)<>g.bots OR m.hosting_group_id<>g.id OR
    bool_or(a.member_id<>m.id OR a.tenant_id<>g.org OR a.hosting_enabled=g.paused));
END $$;
