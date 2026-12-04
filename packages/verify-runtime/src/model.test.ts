import assert from "node:assert/strict";
import {createServer,type ServerResponse} from "node:http";
import type {AddressInfo} from "node:net";
import {test,type TestContext} from "node:test";
import {invokeLocalModel,ModelInvocationError,validateModelConfig} from "./model.js";
import type {RuntimeConfig} from "./types.js";

test("服务器配置摘要只来自启动器；非法摘要不允许启动模型",()=>{
  const config:RuntimeConfig["model"]={endpoint:"http://127.0.0.1:1",name:"test",digest:"e".repeat(64),timeoutMs:1000,maxOutputTokens:128};
  validateModelConfig(config);validateModelConfig({...config,serverProfileDigest:"a".repeat(64)});
  for(const invalid of ["", "a".repeat(63), "A".repeat(64), "private://configuration",42,null])
    assert.throws(()=>validateModelConfig({...config,serverProfileDigest:invalid as string}),{message:"MODEL_SERVER_PROFILE_INVALID"});
});

/** 真实本机 HTTP 传输，响应为协议夹具；不冒充 LLM 推理或业务质量评测。 */
async function fixture(t:TestContext,reply:(response:ServerResponse)=>void,validIdentity=true) {
  let posts=0;
  const server=createServer(async(req,res)=>{
    if(req.url==="/api/tags") {
      res.end(JSON.stringify({models:[{name:"model-test",digest:(validIdentity ? "e" : "f").repeat(64)}]}));return;
    }
    for await(const _ of req){ /* 消费本测试请求后再注入响应阶段故障。 */ }
    posts++;reply(res);
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const config:RuntimeConfig["model"]={endpoint:`http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    name:"model-test",digest:"e".repeat(64),timeoutMs:250,maxOutputTokens:128};
  return {config,posts:()=>posts};
}

async function failure(config:RuntimeConfig["model"]) {
  try {await invokeLocalModel(config,'{"private":"not-for-transport-metadata"}');assert.fail("expected transport failure");}
  catch(error) {
    assert.ok(error instanceof ModelInvocationError);
    assert.doesNotMatch(JSON.stringify(error.observation),/private|127\.0\.0\.1|not-for-transport/);
    assert.equal(error.observation.outcome,"FAILED");
    return error.observation;
  }
}

test("模型 HTTP：完整接收失败状态也保留阶段、字节数和原件，不能混同模型通过",async t=>{
  const raw='{"error":"private-provider-error","eval_count":2}';
  const f=await fixture(t,res=>{res.statusCode=503;res.end(raw);});
  const result=await invokeLocalModel(f.config,"{}");
  assert.equal(result.raw,raw);assert.equal(result.httpStatus,503);assert.equal(f.posts(),1);
  const o=result.observation;
  assert.equal(o.phase,"RESPONSE_COMPLETE");assert.equal(o.outcome,"COMPLETED");assert.equal(o.failure_code,null);
  assert.equal(o.http_status,503);assert.equal(o.response_bytes_received,Buffer.byteLength(raw));
  const times=[o.identity_check_elapsed_ms,o.dispatch_started_elapsed_ms,o.response_headers_elapsed_ms,o.first_body_byte_elapsed_ms,o.elapsed_ms];
  assert.ok(times.every(value=>typeof value==="number"&&value>=0));
  assert.deepEqual(times,[...times].sort((a,b)=>Number(a)-Number(b)));
  assert.doesNotMatch(JSON.stringify(o),/private-provider-error/);
});

test("模型 HTTP：响应头到达前超时仅记录客户端尝试，未观察阶段为 null，且不重发",async t=>{
  const f=await fixture(t,()=>{});
  const o=await failure(f.config);
  assert.equal(o.phase,"AWAITING_RESPONSE_HEADERS");assert.equal(o.failure_code,"MODEL_TRANSPORT_TIMEOUT");
  assert.notEqual(o.dispatch_started_elapsed_ms,null);
  assert.equal(o.response_headers_elapsed_ms,null);assert.equal(o.first_body_byte_elapsed_ms,null);
  assert.equal(o.http_status,null);assert.equal(o.response_bytes_received,0);assert.equal(f.posts(),1);
});

test("模型 HTTP：收到头及部分 body 后超时，保留已有观察但不返回截断 JSON",async t=>{
  const partial='{"unfinished":';
  const f=await fixture(t,res=>{res.writeHead(200,{"content-type":"application/json"});res.flushHeaders();res.write(partial);});
  const o=await failure(f.config);
  assert.equal(o.phase,"READING_RESPONSE_BODY");assert.equal(o.failure_code,"MODEL_TRANSPORT_TIMEOUT");
  assert.notEqual(o.response_headers_elapsed_ms,null);assert.notEqual(o.first_body_byte_elapsed_ms,null);
  assert.equal(o.http_status,200);assert.equal(o.response_bytes_received,Buffer.byteLength(partial));assert.equal(f.posts(),1);
});

test("模型 HTTP：身份漂移阻止 POST，不能据此释放 Runtime 已预留预算",async t=>{
  const f=await fixture(t,res=>res.end("must not execute"),false);
  const o=await failure(f.config);
  assert.equal(o.phase,"VERIFYING_MODEL");assert.equal(o.failure_code,"MODEL_DIGEST_DRIFT");
  assert.equal(o.identity_check_elapsed_ms,null);assert.equal(o.dispatch_started_elapsed_ms,null);
  assert.equal(o.http_status,null);assert.equal(f.posts(),0);
});

test("模型 HTTP：超大 body 有界中止，诊断只保留接收量，不携带原始内容",async t=>{
  const f=await fixture(t,res=>res.end("private".repeat(25000)));
  const o=await failure(f.config);
  assert.equal(o.phase,"READING_RESPONSE_BODY");assert.equal(o.failure_code,"MODEL_RESPONSE_TOO_LARGE");
  assert.ok(o.response_bytes_received>131072);assert.equal(f.posts(),1);
});

test("模型 HTTP：连接提前关闭是未知传输结果，不伪装为超时或完整响应",async t=>{
  // 由 Provider 主动关闭本测试连接，不依赖定时器猜测中断发生在何时。
  const f=await fixture(t,res=>{res.writeHead(200);res.flushHeaders();res.socket!.destroy();});
  const o=await failure(f.config);
  assert.equal(o.failure_code,"MODEL_TRANSPORT_ERROR");assert.notEqual(o.phase,"RESPONSE_COMPLETE");
  assert.equal(f.posts(),1);
});
