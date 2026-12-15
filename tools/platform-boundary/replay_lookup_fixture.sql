-- 可信初始化器在两个新库各执行一次。两套记录只差一项：同一张工单是否已经存在第二次评估。
INSERT INTO egap_support.support_tickets(tenant_id,ticket_id,current_revision)
VALUES ('lookup-tenant','lookup-ticket',__STAGE_REVISION__);

INSERT INTO egap_support.support_jobs(job_id,tenant_id,ticket_id,ticket_revision,status)
SELECT repeat(n::text,32),'lookup-tenant','lookup-ticket',n,'QUEUED'
FROM generate_series(1,__STAGE_REVISION__) AS n;

INSERT INTO egap_support.external_operations
  (tenant_id,operation_key,request_sha256,job_id,subject,account_id,conversation_id,contact_id,invoice_id,message_sha256,parent_job_id,reevaluation_reason)
SELECT 'lookup-tenant',CASE WHEN n=1 THEN 'original' ELSE 'reevaluation' END,repeat(n::text,64),repeat(n::text,32),
       'lookup-subject',10,20,30,'lookup-invoice',repeat('a',64),
       CASE WHEN n=2 THEN repeat('1',32) END,CASE WHEN n=2 THEN 'fixture-new-revision' END
FROM generate_series(1,__STAGE_REVISION__) AS n;

INSERT INTO egap_support.external_request_keys(tenant_id,operation_key,request_sha256,job_id)
SELECT tenant_id,operation_key,request_sha256,job_id FROM egap_support.external_operations;
