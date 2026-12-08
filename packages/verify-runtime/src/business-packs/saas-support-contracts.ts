import { readFileSync } from "node:fs";
import { freezeInstalledContract } from "../planning-capability-registry.js";
import { digest, type Json } from "../types.js";

const capabilityDirectory = new URL("../../../../protocols/verify-agent/capabilities/", import.meta.url);
function readContract(name: string): Json {
  return freezeInstalledContract(JSON.parse(readFileSync(new URL(name, capabilityDirectory), "utf8")) as Json);
}

/** 本地客服包的原合同保留原身份。阶段模块、可信交接工具和 Runtime 共享这份安装来源。 */
export const capabilityContract = readContract("commercial-decision.v1.json");
export const capabilityContractDigest = digest(capabilityContract);
export const phaseContract = readContract("phase-review-plan.v2.json");
