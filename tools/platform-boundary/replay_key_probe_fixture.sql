-- 每个阶段由同一个嵌套事务从空表开始。两种受理键都指向 J1，备用键来自同输入复用。
-- PostgreSQL 的临时表保留受审产品迁移中的列和约束，原生方法只取得限定的 SELECT 端口。
INSERT INTO support_tickets(tenant_id,ticket_id,current_revision)
VALUES ('test-company','claim-A',__ORIGINAL_REVISION__);

INSERT INTO support_jobs(job_id,tenant_id,ticket_id,ticket_revision,status)
SELECT repeat(n::text,32),'test-company','claim-A',n,'QUEUED'
FROM generate_series(1,__ORIGINAL_REVISION__) AS n;

INSERT INTO external_operations
  (tenant_id,operation_key,request_sha256,job_id,subject,account_id,conversation_id,contact_id,invoice_id,message_sha256)
SELECT 'test-company',CASE WHEN n=1 THEN 'original' ELSE 'reevaluation' END,repeat(n::text,64),repeat(n::text,32),
       'same-person',10,20,30,'test-invoice',repeat('a',64)
FROM generate_series(1,__ORIGINAL_REVISION__) AS n;

INSERT INTO external_request_keys(tenant_id,operation_key,request_sha256,job_id)
SELECT tenant_id,operation_key,request_sha256,job_id FROM external_operations;

INSERT INTO external_request_keys(tenant_id,operation_key,request_sha256,job_id)
VALUES ('test-company','alias',repeat('1',64),repeat('1',32));

INSERT INTO support_tickets(tenant_id,ticket_id,current_revision)
SELECT 'test-company','claim-B',2 WHERE __ADD_OTHER_TICKET__;
INSERT INTO support_jobs(job_id,tenant_id,ticket_id,ticket_revision,status)
SELECT repeat((n+2)::text,32),'test-company','claim-B',n,'QUEUED'
FROM generate_series(1,2) AS n WHERE __ADD_OTHER_TICKET__;
