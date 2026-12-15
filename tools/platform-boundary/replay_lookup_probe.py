"""由临时产品进程执行真实的 IntegrationStore.operation。SQL 凭据只对该实验两套合成记录有 SELECT 权限。"""
from hashlib import sha256
import json
import os
from pathlib import Path
import sys


def run():
    source=Path("/opt/product/src/genai_support/integrations/persistence.py")
    observed=sha256(source.read_bytes()).hexdigest()
    if observed!=os.environ["LOOKUP_MODULE_SHA256"]:
        raise ValueError("PRODUCT_SOURCE_CHANGED")
    sys.path.insert(0,"/opt/product/src")
    import psycopg
    from genai_support.integrations.persistence import IntegrationStore
    from genai_support.store import StoreError
    results={}
    for stage in ("original_only","new_revision_present"):
        # 数据库由宿主预先布置，产品无迁移、写入及创建临时表的权限。每个查询通过真实 DAO 开启其原事务。
        dsn=psycopg.conninfo.make_conninfo(host="127.0.0.1",port=5432,dbname="lookup_"+stage,user="lookup_reader",
                                          password=os.environ["LOOKUP_READER_PASSWORD"])
        with psycopg.connect(dsn,connect_timeout=3) as conn:
            identity=conn.execute("""SELECT current_user,current_database(),current_setting('transaction_read_only'),
                has_database_privilege(current_database(),'TEMP,CREATE') OR has_schema_privilege('egap_support','CREATE') OR EXISTS (
                SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='egap_support'
                  AND c.relkind IN ('r','v','p','f') AND (has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') OR
                  has_any_column_privilege(c.oid,'INSERT,UPDATE')))""").fetchone()
        if identity!=("lookup_reader","lookup_"+stage,"on",False):
            raise ValueError("UNEXPECTED_COMPONENT_ROLE")
        product=IntegrationStore(dsn)
        row=product.operation("lookup-tenant","original","1"*64)
        job=row.get("job_id") if isinstance(row,dict) else None
        fresh=product.operation("lookup-tenant","new-key","3"*64)
        try:
            product.operation("lookup-tenant","original","4"*64)
            conflict=False
        except StoreError as exc:
            conflict=exc.code=="OPERATION_KEY_CONFLICT"
        results[stage]={"returned_job":{"1"*32:"J1","2"*32:"J2"}.get(job,"NO_ROW" if row is None else "OTHER"),
                        "new_key_has_no_result":fresh is None,"changed_fingerprint_conflicts":conflict}
    return {"schema_version":1,"module_sha256":observed,"stages":results}


if __name__=="__main__":
    try:
        print(json.dumps(run()))
    except Exception:
        print(json.dumps({"status":"COMPONENT_PROCESS_FAILED"}))
        raise SystemExit(2) from None
