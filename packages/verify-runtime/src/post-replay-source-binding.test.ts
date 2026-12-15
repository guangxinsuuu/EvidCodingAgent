import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {test} from "node:test";
import {saasPostReevaluationPlanning} from "./business-packs/saas-post-reevaluation-planning.js";
import type {Json, Material, ReleaseBundle} from "./types.js";

const path="services/genai-support-sut/src/genai_support/integrations/persistence.py";
const before=`class IntegrationStore:
    def operation(self, tenant, key, fingerprint):
        with self.transaction() as db:
            saved = db.execute("SELECT * FROM external_request_keys WHERE tenant_id=%s AND operation_key=%s", (tenant, key)).fetchone()
            if saved and saved["request_sha256"] != fingerprint:
                raise ValueError("conflict")
            return saved
`;
const candidate=before.replace("            return saved",`            if saved is not None:
                another = db.execute("SELECT job_id FROM support_jobs WHERE tenant_id=%s AND ticket_id IN (SELECT ticket_id FROM external_operations WHERE operation_key=%s) ORDER BY ticket_revision DESC LIMIT 1", (tenant, key)).fetchone()
                if another:
                    saved["job_id"] = another["job_id"]
            return saved`);

// 从未执行的 Python 原文经过真实装配器，再交给安装侧 R6 规则；避免手填 AST
// 行导致测试与 GitHub App 的来源格式脱节。
function impact(baseline:string,head:string):Json|undefined {
  const python=spawnSync("python3",["-c",`import json,sys,hashlib
from tools.registry.source_structure import source_structure_material
path,base,head=json.load(sys.stdin)
m=[{"material_ref":s,"content":v,"sha256":hashlib.sha256(v.encode()).hexdigest()} for s,v in (("baseline",base),("candidate",head))]
print(json.dumps(source_structure_material({"path":path,"baseline_material_ref":"baseline","candidate_material_ref":"candidate"},m,"a"*40,"b"*40)))`],
    {cwd:new URL("../../../",import.meta.url),input:JSON.stringify([path,baseline,head]),encoding:"utf8"});
  assert.equal(python.status,0,python.stderr);
  return saasPostReevaluationPlanning.describeSourceImpact!(JSON.parse(python.stdout) as Material,{} as ReleaseBundle);
}
function branch(value:Json|undefined) {return (value?.plan_input_contrast as Json|undefined)?.source_branch as Json|undefined;}

test("原键读回来自版本化的局部返回值来源，J2 后实验覆盖引入、修改和撤去写回三种变化",()=>{
  const added=impact(before,candidate);
  assert.equal(added?.sole_changed_operation,true);
  assert.equal(added?.business_outcome_observed,false);
  assert.equal(branch(added)?.change,"RANKED_OVERRIDE_ADDED");
  const guarded=candidate.replace("if saved is not None:","if saved is not None and saved['request_sha256'] == fingerprint:");
  assert.equal(branch(impact(candidate,guarded))?.change,"RANKED_OVERRIDE_CHANGED");
  const removed=branch(impact(guarded,before));
  assert.equal(removed?.change,"RANKED_OVERRIDE_REMOVED");
  assert.equal(removed?.source_side,"baseline");
  const normalized=guarded.replaceAll("saved","initial_row").replaceAll("another","recent_item")
    .replaceAll("fingerprint","request_digest").replace("SELECT job_id","select   job_id");
  assert.equal(branch(impact(guarded,normalized)),undefined);
});

test("超出局部写回、错误排序和未达返回点均保留调查，不把注释或字段相似当作实验证据",()=>{
  for(const [label,text] of [
    ["其他列",candidate.replace('saved["job_id"] =','saved["audit_id"] =')],
    ["不同字段",candidate.replace('= another["job_id"]','= another["unrelated"]')],
    ["相反顺序",candidate.replace("ticket_revision DESC","ticket_revision ASC")],
    ["过早返回",candidate.replace("if saved is not None:","return saved\n            if saved is not None:")],
    ["变量重绑定",candidate.replace("if another:","another = {}\n                if another:")],
    ["不可达分支",candidate.replace("if another:","if False:")],
    ["动态 SQL",candidate.replace('"SELECT job_id','f"SELECT {column}')],
    ["只看到变量未返回",candidate.replace("return saved","return dict()")],
    ["方法被包装",candidate.replace("    def operation","    @instrumented\n    def operation")],
    ["后定义覆盖",candidate+"    def operation(self, tenant, key, fingerprint):\n        return None\n"],
    ["注释",before.replace("return saved","# SELECT latest.job_id ... ORDER BY ticket_revision DESC LIMIT 1\n            return saved")],
  ] as const)assert.equal(branch(impact(before,text)),undefined,label);
  assert.equal(impact(before,candidate+"\nOTHER = 1\n")?.sole_changed_operation,undefined);
});
