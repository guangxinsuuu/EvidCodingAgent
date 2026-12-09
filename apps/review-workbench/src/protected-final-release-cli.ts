import {createPublicKey} from "node:crypto";
import {dirname,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {ProtectedFinalReleaseApprovals,type ProtectedReleaseKey,type SignedFinalReleaseAuthorization} from "@egap/verify-runtime/protected-final-release";
import {ProtectedFinalStore,validateFinalCandidateScope} from "@egap/verify-runtime/protected-final";
import {assertLocalDatabase} from "./config.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";

type CommandConfig={schema_version:1;release_database_url_file:string;final_database_url_file?:string;keys_file?:string;
  scope_file?:string;authorization_file?:string;approval_id?:string;decision_ref?:string;release_writer_role?:string};
const id=/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/;
function check(ok:unknown,code:string):asserts ok{if(!ok)throw new Error(code);}
function fields(value:unknown,names:string[]){
  return value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length===names.length&&
    names.every(field=>Object.hasOwn(value,field));
}

function loadKeys(body:string):ProtectedReleaseKey[] {
  type Row=Omit<ProtectedReleaseKey,"public_key">&{public_key_pem:string;active:boolean};
  const rows=JSON.parse(body) as Row[];
  check(Array.isArray(rows)&&rows.length>0&&rows.length<=32,"FINAL_RELEASE_KEYRING_INVALID");
  const keys:ProtectedReleaseKey[]=[];
  for(const row of rows){
    check(fields(row,["key_id","reviewer_ref","tenant_id","project_id","public_key_pem","active"])&&
      [row.key_id,row.reviewer_ref,row.tenant_id,row.project_id].every(value=>typeof value==="string"&&id.test(value))&&
      typeof row.active==="boolean"&&typeof row.public_key_pem==="string"&&row.public_key_pem.length<=512&&
      /^-----BEGIN PUBLIC KEY-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END PUBLIC KEY-----(?:\r?\n)?$/.test(row.public_key_pem),
      "FINAL_RELEASE_KEYRING_INVALID");
    const {public_key_pem,active,...identity}=row;
    const key=createPublicKey(public_key_pem);
    check(key.asymmetricKeyType==="ed25519","FINAL_RELEASE_KEYRING_INVALID");
    if(active)keys.push({...identity,public_key:key});
  }
  return keys;
}

/** 本机操作员配置 → 受信发布人公钥 → 独立批准账本；CLI 只载入外部已签名的人员决定。 */
export async function protectedFinalReleaseMain(args=process.argv.slice(2)):Promise<void>{
  const command=args[0],migrating=command==="migrate",reserving=command==="reserve";
  check(args.length===3&&args[1]==="--config"&&!!command&&["migrate","register","reserve","revoke"].includes(command),
    "FINAL_RELEASE_CLI_USAGE_COMMAND_CONFIG");
  const filename=resolve(args[2]!),directory=dirname(filename);
  const read=async(name:string,max=16_384)=>(await readPhasePrivateFile(resolve(directory,name),max)).toString("utf8");
  const database=async(name:string)=>{
    const url=(await read(name,8192)).trim();
    assertLocalDatabase(url);
    return url;
  };
  const config=JSON.parse(await read(filename)) as CommandConfig;
  const required=["schema_version","release_database_url_file",...(migrating?
    config&&Object.hasOwn(config,"release_writer_role")?["release_writer_role"]:[]:["keys_file","scope_file",
    ...(reserving?["final_database_url_file","approval_id","decision_ref"]:["authorization_file"])])];
  check(fields(config,required)&&config.schema_version===1&&required.slice(1).every(field=>{
    const value=config[field as keyof CommandConfig];
    return typeof value==="string"&&value.trim().length>0;
  }),"FINAL_RELEASE_CLI_CONFIG_INVALID");
  const dsn=await database(config.release_database_url_file);
  if(migrating){
    const approvals=new ProtectedFinalReleaseApprovals(dsn);
    try {await approvals.migrate(config.release_writer_role);process.stdout.write(JSON.stringify({status:"FINAL_RELEASE_LEDGER_INSTALLED"})+"\n");}
    finally {await approvals.close();}
    return;
  }
  const scope:unknown=JSON.parse(await read(config.scope_file!));
  validateFinalCandidateScope(scope);
  const keys=loadKeys(await read(config.keys_file!,32768));
  const final=reserving?new ProtectedFinalStore(await database(config.final_database_url_file!)):undefined;
  const approvals=new ProtectedFinalReleaseApprovals(dsn,final,()=>keys);
  try{
    let result;
    if(reserving)result=await approvals.reserve(scope,config.approval_id!,config.decision_ref!);
    else {
      const input=JSON.parse(await read(config.authorization_file!)) as SignedFinalReleaseAuthorization;
      result=command==="register"?await approvals.register(scope,input):await approvals.revoke(scope,input);
    }
    process.stdout.write(JSON.stringify(result)+"\n");
  } finally {await approvals.close();await final?.close();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)
  void protectedFinalReleaseMain().catch(error=>{
    const code=error instanceof Error&&/^FINAL_[A-Z0-9_]+$/.test(error.message)?error.message:"FINAL_RELEASE_LEDGER_UNAVAILABLE";
    process.stderr.write(JSON.stringify({status:"FINAL_RELEASE_NOT_RESERVED",code})+"\n");process.exitCode=1;
  });
