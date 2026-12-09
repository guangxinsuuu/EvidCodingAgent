import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,realpath,rm,unlink,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {createReviewServer} from "./server.js";
import {canonical,digest,ReviewStore} from "./store.js";
import type {Actor} from "./types.js";
import {loadLocalWordingReviewSource} from "./wording-review-source.js";
import {WordingReviewStore} from "./wording-reviews.js";

function testPacket(){
  const excerpt="R5：缺失事实时需补证。";
  const flag="ELIGIBILITY_HINT_WITH_MISSING_EVIDENCE";
  function original(sha:string,draft:string,flags:string[]){
    const note="测试私有备注\n"+draft;
    return {candidate_sha:sha,independent_qa:"qa:"+randomUUID(),model_and_stored_draft:draft,delivered_private_note:note,
      structured_facts:{eligibility:"NEEDS_MORE_EVIDENCE",proposed_action:"REQUEST_INFORMATION",usage_within_limit:null,missing_evidence:["USAGE_COMPLETENESS"]},
      source:{provider_text_equals_stored:true,stored_text_in_private_note:true,gaps:[],qa_review_items:flags,
        provider_draft_sha256:digest(draft),stored_draft_sha256:digest(draft),delivered_note_sha256:digest(note)}};
  }
  const body={case:"late_usage",stage:"initial",run_id:randomUUID(),permit_id:randomUUID(),qa_review_item:flag,
    schema_version:1,kind:"SCOPED_SAAS_WORDING_REVIEW_PACKET",semantic_verdict:"AWAITING_INDEPENDENT_REVIEW",
    paired_evidence_digest:digest(randomUUID()),current_candidate_coverage:[],release_authorized:false,
    originals:{baseline:original("a".repeat(40),"请提供完整账单。",[]),candidate:original("b".repeat(40),"请等候复核。",[flag])},
    reference_rule:{material_ref:"rule:R5",applicability:"INDEPENDENT_REVIEW_REQUIRED",knowledge_revision:"local:v1",
      document_sha256:digest(excerpt),excerpt,excerpt_sha256:digest(excerpt)},review_questions:["文案是否暗示资格已经确定？"]};
  return {...body,packet_digest:digest(canonical(body))};
}

const dsn=process.env.EGAP_REVIEW_TEST_DATABASE_URL;
test("文案 QA HTTP：只向指派身份开放私有原件，决定锁定摘要，原件缺失后仍能撤回",
  {skip:!dsn,timeout:15000},async t=>{
    const dir=await realpath(await mkdtemp(join(tmpdir(),"egap-wording-review-")));
    const tenant_id="local:"+randomUUID();
    const qa:Actor={id:"qa:"+randomUUID(),role:"QA",tenant_id,display_name:"QA"};
    const identities=[qa,{...qa,id:"qa:"+randomUUID()},{...qa,id:"source:"+randomUUID(),role:"SOURCE" as const}].map(actor=>{
      const code=randomUUID()+randomUUID();
      return {actor,code,code_hash:digest(code)};
    });
    const packet=testPacket(),packetPath=join(dir,"packet.private.json"),config=join(dir,"source.private.json");
    await writeFile(packetPath,canonical(packet),{mode:0o600});
    await writeFile(config,JSON.stringify({schema_version:1,tenant_id,reviewer_actor_id:qa.id,
      packet_file:"packet.private.json",packet_digest:packet.packet_digest}),{mode:0o600});
    const original=await loadLocalWordingReviewSource(config);
    const ledger=new ReviewStore(dsn!),reviews=new WordingReviewStore(ledger.pool);
    await reviews.migrate();
    const id=await reviews.install(original);
    const root="/api/v1/wording-reviews",url=root+"/"+id,origin="http://127.0.0.1:4297";
    const app=createReviewServer(ledger,{origin,identities,wordingReviews:reviews});
    t.after(async()=>{
      await app.close();
      try {
        await ledger.pool.query("DELETE FROM egap_wording_review.commands WHERE review_id=$1",[id]);
        await ledger.pool.query("DELETE FROM egap_wording_review.packets WHERE id=$1",[id]);
      } finally {await ledger.close();await rm(dir,{recursive:true,force:true});}
    });
    const baseHeaders={host:new URL(origin).host,origin,"content-type":"application/json"};
    async function login(index:number){
      const response=await app.inject({method:"POST",url:"/api/v1/session",headers:baseHeaders,payload:{code:identities[index]!.code}});
      assert.equal(response.statusCode,200);
      assert.equal(Boolean(response.json().wording_reviews_enabled),index===0);
      return {...baseHeaders,cookie:String(response.headers["set-cookie"]).split(";")[0]!,
        "x-csrf-token":String(response.json().csrf_token)};
    }
    const mine=await login(0),anotherQa=await login(1),source=await login(2);
    assert.equal((await app.inject({url,headers:baseHeaders})).statusCode,401);
    for(const headers of [anotherQa,source]){
      assert.equal((await app.inject({url,headers})).statusCode,404);
      assert.deepEqual((await app.inject({url:root,headers})).json().items,[]);
    }
    const initial=await app.inject({url,headers:mine});
    assert.equal(initial.statusCode,200);
    assert.equal(initial.json().packet.candidate.model_and_stored_draft,packet.originals.candidate.model_and_stored_draft);
    assert.equal(initial.json().packet.candidate.structured_facts.usage_within_limit,null);
    assert.ok(!(await app.inject({url:root,headers:mine})).body.includes(packet.originals.candidate.delivered_private_note));
    const body={command_id:randomUUID(),packet_digest:packet.packet_digest,decision:"WORDING_REVISION_REQUIRED",reason:"固定夹具的措辞须核对"};
    const submit=(payload:object,headers=mine)=>app.inject({method:"POST",url:url+"/decision",headers,payload});
    assert.equal((await submit(body,{...mine,"x-csrf-token":"wrong"})).statusCode,403);
    assert.equal((await submit({...body,packet_digest:"f".repeat(64)})).json().error_code,"WORDING_REVIEW_STALE");
    const different={...packet,qa_review_item:"OTHER_FLAG"};
    await writeFile(packetPath,canonical(different));
    assert.equal((await submit(body)).json().error_code,"WORDING_PACKET_SCOPE_MISMATCH");
    await writeFile(packetPath,canonical(packet));
    const [decision,replayed]=await Promise.all([submit(body),submit(body)]);
    assert.equal(decision.statusCode,200);
    assert.deepEqual(decision.json(),replayed.json());
    assert.equal(decision.json().release_authorized,false);
    assert.deepEqual(decision.json().current_candidate_coverage,[]);
    assert.equal((await submit({...body,reason:"不同内容"})).json().error_code,"WORDING_REVIEW_COMMAND_CONFLICT");
    assert.equal((await submit({...body,command_id:randomUUID()})).json().error_code,"WORDING_REVIEW_TRANSITION_REJECTED");
    await unlink(packetPath);
    const recovered=new WordingReviewStore(ledger.pool);
    assert.equal(await recovered.install(await loadLocalWordingReviewSource(config)),id);
    assert.equal((await recovered.view(id,qa)).packet,null);
    assert.equal((await submit(body)).json().command_id,body.command_id);
    const revoked=await app.inject({method:"POST",url:url+"/revoke",headers:mine,payload:{command_id:randomUUID(),
      packet_digest:packet.packet_digest,reason:"测试在原件断开时的撤回"}});
    assert.equal(revoked.statusCode,200);
    const history=(await app.inject({url,headers:mine})).json();
    assert.equal(history.status,"REVOKED");
    assert.equal(history.decision.command_id,body.command_id);
    assert.equal(history.packet,null);
  });
