-- 旧列还指向 Fixture，旧表已解绑。另建一个保留中的绑定。
INSERT INTO auth.users(id,phone,raw_app_meta_data) VALUES('cccccccc-cccc-4ccc-8ccc-cccccccccccc','12025550109',
 '{"cake_dashboard_account":{"name":"Manager","organization":"henan"}}');
SELECT save_hosting_bindings('stride-primary',(SELECT id FROM tenant_members WHERE name='Manager'),'henan',
 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',NULL,'{"corpId":"ww_test","employeeUserId":"bound"}');
SELECT set_hosting_group_blacklisted('paused',true);
INSERT INTO hosting_group_ownership VALUES('stride-primary','paused',now()-interval '2 days','henan');
SELECT sync_hosting_directory('stride-primary',clock_timestamp(),
 '[{"id":"G","name":"G"},{"id":"paused","name":"Paused"}]',
 (SELECT jsonb_agg(jsonb_build_object('id',bot,'name',bot,'corp_id','ww_test','employee_user_id','user-'||bot,
  'group_id',CASE WHEN i<=7 THEN 'G' ELSE 'paused' END))
  FROM generate_series(1,12) i,LATERAL (SELECT CASE WHEN i=1 THEN 'A' ELSE 'S'||i END bot) x));
