import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseBusinessPackBinding, type BusinessPackBinding } from "@egap/contracts";
import { digest, requireThat, type Json } from "./types.js";

const roles = ["knowledge", "execution", "acceptance"] as const;
const hash = /^[0-9a-f]{64}$/;
const relativeFile = /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/;
const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * 启动配置 → 业务安装锁 → 三组各自的版本和实物摘要。
 * 此入口只供受信安装器调用。任务、模型和候选仓库不提供 root、文件表或发布者。
 * 登记联调资产只具本地校准范围。公司级签名与独立发布流程需要自己的授权适配器。
 */
export function readBusinessPackInstallation(source: URL, installationRoot: URL): BusinessPackBinding {
  const record: unknown = JSON.parse(readFileSync(source, "utf8"));
  requireThat(isObject(record) && Object.keys(record).length === 4 &&
    record.schema_version === 1 && record.authority_scope === "LOCAL_CALIBRATION" &&
    isObject(record.files) && Object.keys(record.files).length === roles.length, "BUSINESS_PACK_INSTALLATION_INVALID");
  const binding = parseBusinessPackBinding(record.binding);
  const root = realpathSync(fileURLToPath(installationRoot));
  const identities = new Set<string>();
  for (const role of roles) {
    const manifest = record.files[role];
    requireThat(isObject(manifest) && Object.keys(manifest).length >= 1 && Object.keys(manifest).length <= 64 &&
      digest(manifest) === binding[role].sha256, "BUSINESS_ASSET_MANIFEST_MISMATCH");
    for (const [path, expected] of Object.entries(manifest)) {
      requireThat(relativeFile.test(path) && !path.split("/").some(part => part === "." || part === "..") &&
        typeof expected === "string" && hash.test(expected), "BUSINESS_ASSET_PATH_INVALID");
      const absolute = resolve(root, path);
      const physical = realpathSync(absolute);
      const inside = relative(root, physical);
      // 不跨目录或跟随符号链接。一个已登记实物也不能同时充当执行和验收资产。
      requireThat(absolute === physical && inside !== ".." && !inside.startsWith("../") && !isAbsolute(inside) &&
        !identities.has(physical), "BUSINESS_ASSET_INSTALLATION_BOUNDARY");
      identities.add(physical);
      const info = statSync(physical);
      requireThat(info.isFile() && info.size <= 1024 * 1024, "BUSINESS_ASSET_FILE_INVALID");
      const observed = createHash("sha256").update(readFileSync(physical)).digest("hex");
      requireThat(observed === expected, "BUSINESS_ASSET_BYTES_MISMATCH");
    }
  }
  return binding;
}
