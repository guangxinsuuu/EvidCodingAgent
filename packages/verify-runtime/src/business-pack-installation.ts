import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseBusinessPackBinding, type BusinessPackBinding } from "@egap/contracts";
import { digest, requireThat, type Json } from "./types.js";

const roles = ["knowledge", "execution", "acceptance"] as const;
const hash = /^[0-9a-f]{64}$/;
const relativeFile = /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/;
const maxAssetBytes = 1024 * 1024;
const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

/** 从同一文件描述符验证类型、大小和 inode。限制实际读取，拒绝符号链接、管道和读取期间的大小变化。 */
function readInstalledFile(path: string | URL) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd, {bigint:true});
    requireThat(info.isFile() && info.size <= BigInt(maxAssetBytes), "BUSINESS_ASSET_FILE_INVALID");
    const data = Buffer.alloc(Number(info.size) + 1);
    let size = 0;
    while (size < data.length) {
      const read = readSync(fd, data, size, data.length - size, null);
      if (!read) break;
      size += read;
    }
    requireThat(size === Number(info.size), "BUSINESS_ASSET_FILE_CHANGED");
    return { data: data.subarray(0, size), identity: `${info.dev}:${info.ino}` };
  } finally { closeSync(fd); }
}

/**
 * 启动配置 → 业务安装锁 → 三组各自的版本和实物摘要。
 * 此入口只供受信安装器调用。任务、模型和候选仓库不提供 root、文件表或发布者。
 * 登记联调资产只具本地校准范围。公司级签名与独立发布流程需要自己的授权适配器。
 */
export function readBusinessPackInstallation(source:URL,installationRoot:URL,
  requiredFiles?:Partial<Record<(typeof roles)[number],readonly string[]>>):BusinessPackBinding {
  const record: unknown = JSON.parse(readInstalledFile(source).data.toString("utf8"));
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
    requireThat((requiredFiles?.[role]??[]).every(file=>Object.hasOwn(manifest,file)),"BUSINESS_ASSET_NOT_INSTALLED_FOR_ROLE");
    for (const [path, expected] of Object.entries(manifest)) {
      requireThat(relativeFile.test(path) && !path.split("/").some(part => part === "." || part === "..") &&
        typeof expected === "string" && hash.test(expected), "BUSINESS_ASSET_PATH_INVALID");
      const absolute = resolve(root, path);
      const physical = realpathSync(absolute);
      const inside = relative(root, physical);
      requireThat(absolute === physical && inside !== ".." && !inside.startsWith("../") && !isAbsolute(inside),
        "BUSINESS_ASSET_INSTALLATION_BOUNDARY");
      // 不同路径的硬链接仍是同一份可修改实物。三类资产按打开的 inode 去重。
      const asset = readInstalledFile(physical);
      requireThat(!identities.has(asset.identity), "BUSINESS_ASSET_INSTALLATION_BOUNDARY");
      identities.add(asset.identity);
      const observed = createHash("sha256").update(asset.data).digest("hex");
      requireThat(observed === expected, "BUSINESS_ASSET_BYTES_MISMATCH");
    }
  }
  return binding;
}
