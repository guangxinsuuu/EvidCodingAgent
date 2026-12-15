import {createHash} from "node:crypto";
import {closeSync,constants,fstatSync,lstatSync,openSync,realpathSync} from "node:fs";
import {isAbsolute,join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {evidenceReviewDigest} from "@egap/contracts";
import type {EvidenceReadWitness} from "@egap/verify-runtime";
import type {ArchiveRead,ArchiveReadResult,BoundedReadRegistry} from "./evidence-mcp.js";

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash=/^[a-f0-9]{64}$/;
const sha=(v:string)=>createHash("sha256").update(v).digest("hex");
function check(value:unknown,code:string):asserts value {if(!value)throw new Error(code);}
interface Material {material_ref:string;sha256:string;content:string}

export type McpReadWitness=EvidenceReadWitness;

/**
 * 本机 MCP 来源的单 Run 回执库。先独占登记操作，再调用实际来源，最后以 FULL 同步提交
 * 原件片段摘要。RPC 响应丢失或来源进程重启后，Runtime 可按原操作对账。
 * 只保存身份和摘要；原文与读取权限始终属于原数据源。这里的证明范围是本机受信来源。
 */
export class McpReadJournal {
  private readonly db:DatabaseSync;
  private readonly materials:Map<string,Material>;
  constructor(directory:string,readonly runId:string,readonly bindingSha256:string,materials:readonly Material[],
    private readonly readBudget:number,private readonly authorize:()=>Promise<void>) {
    check(isAbsolute(directory)&&realpathSync(directory)===directory&&uuid.test(runId)&&hash.test(bindingSha256),"MCP_JOURNAL_IDENTITY_INVALID");
    const dir=lstatSync(directory);
    check(dir.isDirectory()&&(dir.mode&0o077)===0&&dir.uid===process.getuid?.(),"MCP_JOURNAL_PRIVATE_DIRECTORY_REQUIRED");
    this.materials=new Map(materials.map(m=>[m.material_ref,{...m}]));
    check(materials.length===this.materials.size&&materials.length>0&&materials.every(m=>sha(m.content)===m.sha256)&&
      Number.isSafeInteger(readBudget)&&readBudget>=1,"MCP_JOURNAL_MATERIALS_INVALID");
    const file=join(directory,runId+".sqlite");
    const fd=openSync(file,constants.O_RDWR|constants.O_CREAT|constants.O_NOFOLLOW|constants.O_NONBLOCK,0o600);
    try {
      const stat=fstatSync(fd);
      check(stat.isFile()&&stat.nlink===1&&stat.uid===dir.uid&&(stat.mode&0o077)===0,"MCP_JOURNAL_PRIVATE_FILE_REQUIRED");
    } finally {closeSync(fd);}
    this.db=new DatabaseSync(file);
    try {
      this.db.exec(`PRAGMA busy_timeout=2500; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS binding(singleton INTEGER PRIMARY KEY CHECK(singleton=1), digest TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, selector TEXT NOT NULL, segment TEXT);
        BEGIN IMMEDIATE;`);
      const identity=evidenceReviewDigest({protocol:"MCP_READ_RECEIPT_V1",runId,bindingSha256,readBudget,
        materials:materials.map(m=>[m.material_ref,m.sha256])});
      this.db.prepare("INSERT OR IGNORE INTO binding VALUES(1,?)").run(identity);
      check(this.db.prepare("SELECT digest FROM binding WHERE singleton=1").get()?.digest===identity,"MCP_JOURNAL_BINDING_CHANGED");
      this.db.exec("COMMIT");
    } catch(error) {this.db.close();throw error;}
  }
  close() {this.db.close();}

  private selector(input:ArchiveRead) {
    const keys=["run_id","operation_id","material_ref","sha256","start_line","end_line"];
    check(input&&Object.keys(input).length===keys.length&&keys.every(k=>Object.hasOwn(input,k))&&
      input.run_id===this.runId&&uuid.test(input.operation_id),"MCP_JOURNAL_SCOPE_DENIED");
    const material=this.materials.get(input.material_ref),start=input.start_line,end=input.end_line;
    check(material&&material.sha256===input.sha256&&Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&
      start>=1&&end>=start&&end-start<200,"MCP_JOURNAL_SCOPE_DENIED");
    const lines=material.content.split("\n");
    check(end<=lines.length,"MCP_JOURNAL_SCOPE_DENIED");
    const content=lines.slice(start-1,end).join("\n");
    check(Buffer.byteLength(content)<=16_384,"MCP_JOURNAL_SCOPE_DENIED");
    return {request:evidenceReviewDigest(input),content};
  }

  /** 真正执行来源读取的唯一入口。即使同时进来两个相同 RPC，至多一个能调用 read。 */
  async read(input:ArchiveRead,read:(input:ArchiveRead)=>Promise<ArchiveReadResult>|ArchiveReadResult):Promise<ArchiveReadResult> {
    const {request,content}=this.selector(input);
    await this.authorize();
    // 独占写语句中复查 Run 的读取额度。并发申请不能越额，结果未明的原操作保留预算。
    const insert=this.db.prepare("INSERT OR IGNORE INTO operations(id,selector) SELECT ?,? WHERE (SELECT count(*) FROM operations) < ?")
      .run(input.operation_id,request,this.readBudget);
    if(insert.changes!==1) {
      const prior=this.db.prepare("SELECT selector FROM operations WHERE id=?").get(input.operation_id);
      check(prior,"MCP_JOURNAL_READ_BUDGET_EXHAUSTED");
      check(prior?.selector===request,"MCP_JOURNAL_OPERATION_CONFLICT");
      throw new Error("MCP_ORIGINAL_READ_RECONCILIATION_REQUIRED");
    }
    const result=await read(input);
    check(result.material_ref===input.material_ref&&result.sha256===input.sha256&&result.start_line===input.start_line&&
      result.end_line===input.end_line&&result.content===content&&result.segment_sha256===sha(content),"MCP_JOURNAL_RESULT_CHANGED");
    await this.authorize();
    const saved=this.db.prepare("UPDATE operations SET segment=? WHERE id=? AND selector=? AND segment IS NULL")
      .run(result.segment_sha256,input.operation_id,request);
    check(saved.changes===1,"MCP_JOURNAL_OPERATION_CONFLICT");
    return result;
  }

  /** 对账只查询该操作原有的落盘摘要。缺行和已派发未封存都有单独状态；均不重新派发。 */
  async lookup(input:ArchiveRead):Promise<McpReadWitness> {
    const {request,content}=this.selector(input);
    await this.authorize();
    const row=this.db.prepare("SELECT selector,segment FROM operations WHERE id=?").get(input.operation_id);
    check(!row||row.selector===request,"MCP_JOURNAL_OPERATION_CONFLICT");
    const common={protocol:"MCP_READ_RECEIPT_V1" as const,run_id:this.runId,operation_id:input.operation_id,
      binding_sha256:this.bindingSha256,request_sha256:request};
    if(!row)return {...common,state:"NOT_OBSERVED"};
    if(row.segment===null)return {...common,state:"UNCONFIRMED"};
    check(typeof row.segment==="string"&&row.segment===sha(content),"MCP_JOURNAL_RESULT_CHANGED");
    return {...common,state:"CONFIRMED",segment_sha256:row.segment};
  }

  wrap(source:BoundedReadRegistry) {
    return {list:(run:string)=>source.list(run),read:(input:ArchiveRead)=>this.read(input,i=>source.read(i)),
      lookupReceipt:(input:ArchiveRead)=>this.lookup(input)};
  }
}
