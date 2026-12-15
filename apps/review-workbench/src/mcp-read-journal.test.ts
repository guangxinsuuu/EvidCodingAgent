import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {randomUUID,createHash} from "node:crypto";
import {mkdtempSync,realpathSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {McpReadJournal} from "./mcp-read-journal.js";
import {createBoundedReadMcpServer,McpArchiveReader,type ArchiveRead} from "./evidence-mcp.js";

const content="before\nafter",sha=(v:string)=>createHash("sha256").update(v).digest("hex");
const material={material_ref:"calibration:phase-return",content,sha256:sha(content)},binding=sha("independent source");
const result={material_ref:material.material_ref,sha256:material.sha256,start_line:2,end_line:2,content:"after",segment_sha256:sha("after")};
const owned=()=>realpathSync(mkdtempSync(join(tmpdir(),"egap-read-witness-")));
const request=(id:string):ArchiveRead=>({run_id:id,operation_id:randomUUID(),material_ref:material.material_ref,
  sha256:material.sha256,start_line:2,end_line:2});

test("MCP 读取回执落盘后经新的服务和连接对账；权限丢失和原选择器改变均不回读",async()=>{
  const dir=owned(),id=randomUUID(),input=request(id),token="a".repeat(64);
  let allow=true,invocations=0;
  const authorized=async()=>{if(!allow)throw new Error("READ_REVOKED");};
  const source={list:()=>[],async read(){invocations++;return {...result};}};
  async function serve(){
    const journal=new McpReadJournal(dir,id,binding,[material],1,authorized);
    const app=createBoundedReadMcpServer(journal.wrap(source),token,"component_result");
    const client=new McpArchiveReader(await app.listen({host:"127.0.0.1",port:0})+"/mcp",token,2500,"component.results.read");
    return {client,async close(){await app.close();journal.close();}};
  }
  try {
    const first=await serve();
    try {
      assert.equal((await first.client.lookupReceipt(input)).state,"NOT_OBSERVED");
      assert.deepEqual(await first.client.read(input),result);
    } finally {await first.close();}
    const second=await serve();
    try {
      const receipt=await second.client.lookupReceipt(input);
      assert.equal(receipt.state,"CONFIRMED");assert.equal(receipt.operation_id,input.operation_id);
      assert.equal(receipt.segment_sha256,result.segment_sha256);assert.equal("content" in receipt,false);
      await assert.rejects(second.client.read(input),/MCP_READ_REJECTED/);
      await assert.rejects(second.client.read(request(id)),/MCP_READ_REJECTED/);
      for(const changed of [{run_id:randomUUID()},{start_line:1}])
        await assert.rejects(second.client.lookupReceipt({...input,...changed}),/MCP_RECEIPT_LOOKUP_UNVERIFIED/);
      allow=false;await assert.rejects(second.client.lookupReceipt(input),/MCP_RECEIPT_LOOKUP_UNVERIFIED/);
      assert.equal(invocations,1);
    } finally {await second.close();}
    assert.throws(()=>new McpReadJournal(dir,id,sha("changed"),[material],1,authorized),/BINDING_CHANGED/);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test("来源进程在封存前或封存后被终止，对账区分原读取未确认与已完成",async()=>{
  const dir=owned(),id=randomUUID(),first=request(id),second=request(id);
  const module=new URL("./mcp-read-journal.js",import.meta.url).href;
  const program=`import {McpReadJournal} from ${JSON.stringify(module)};
    const [dir,id,binding,raw,input,output,mode]=process.argv.slice(1);
    const j=new McpReadJournal(dir,id,binding,[JSON.parse(raw)],2,async()=>{});
    await j.read(JSON.parse(input),async()=>{if(mode==='inside')process.exit(78);return JSON.parse(output);});
    process.exit(79);`;
  try {
    for(const [input,mode,code] of [[first,"inside",78],[second,"sealed",79]] as const) {
      assert.throws(()=>execFileSync(process.execPath,["--input-type=module","-e",program,dir,id,binding,JSON.stringify(material),
        JSON.stringify(input),JSON.stringify(result),mode],{stdio:"pipe"}),(error:unknown)=>(error as {status:number}).status===code);
    }
    const reopened=new McpReadJournal(dir,id,binding,[material],2,async()=>{});
    try {
      assert.equal((await reopened.lookup(first)).state,"UNCONFIRMED");
      assert.equal((await reopened.lookup(second)).state,"CONFIRMED");
      let resend=0;await assert.rejects(reopened.read(first,()=>{resend++;return result;}),/RECONCILIATION_REQUIRED/);
      assert.equal(resend,0);
    } finally {reopened.close();}
  } finally {rmSync(dir,{recursive:true,force:true});}
});
