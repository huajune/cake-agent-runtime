-- 2026-12-29 测试目录的脱敏分布。仅使用三个组织的小组人数和启停状态，不复制真实标识或消息。
BEGIN;
CREATE TEMP TABLE sample_groups AS
 SELECT 'group-'||n AS id, org, bots, paused FROM (VALUES
 (0,'henan',1,true),(1,'henan',1,true),(2,'henan',1,true),(3,'henan',2,true),
 (4,'headquarters',1,false),(5,'headquarters',1,false),(6,'henan',1,false),
 (7,'shanghai_recruitment',1,false),(8,'shanghai_recruitment',1,false),
 (9,'shanghai_recruitment',0,false),(10,'shanghai_recruitment',0,false),
 (11,'shanghai_recruitment',1,false),(12,'shanghai_recruitment',0,true),
 (13,'shanghai_recruitment',1,false),(14,'shanghai_recruitment',0,false),
 (15,'shanghai_recruitment',0,false),(16,'shanghai_recruitment',0,false)) v(n,org,bots,paused);
INSERT INTO tenant_members(id,name,organization,tenant_role)
 SELECT gen_random_uuid(),id,org,'group_leader' FROM sample_groups;
INSERT INTO hosting_bindings(member_id,stride_group_id)
 SELECT m.id,g.id FROM sample_groups g JOIN tenant_members m ON m.name=g.id;
INSERT INTO hosting_group_ownership SELECT 'stride-primary',id,now()-interval '1 day',org FROM sample_groups;
SELECT set_hosting_group_blacklisted(id,true) FROM sample_groups WHERE paused;
SELECT sync_hosting_directory('stride-primary',clock_timestamp(),
 (SELECT jsonb_agg(jsonb_build_object('id',id,'name',id)) FROM sample_groups),
 (SELECT jsonb_agg(jsonb_build_object('id','bot-'||id||i,'group_id',id,'corp_id','ww_test','employee_user_id','user-'||id||i))
  FROM sample_groups, LATERAL generate_series(1,bots) i));
