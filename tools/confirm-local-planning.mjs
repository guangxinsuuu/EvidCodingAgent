#!/usr/bin/env node
/** 操作员 CLI → 冻结包校验 → 独立私有确认。没有 HTTP/Agent 入口，不修改 Jira 原件。
 * 这是本机实验信任根的校准记录，不是企业签名，不授予执行或发布权。
 */
import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { resolve, dirname, basename, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { validateBundle, digest } from '../packages/verify-runtime/dist/types.js';
import { validateConfirmation } from '../packages/verify-runtime/dist/planning-confirmation.js';

const { values } = parseArgs({ options: {
  bundle: { type: 'string' }, output: { type: 'string' }, operator: { type: 'string' }, purpose: { type: 'string' },
  requirement: { type: 'string', multiple: true }, 'acknowledge-source-pending': { type: 'boolean', default: false },
}});
if (!values.bundle || !values.output || !values.operator || !values.purpose || !values.requirement?.length)
  throw new Error('REQUIRED: --bundle --output --operator lab:name --purpose --requirement Rn');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const parent = realpathSync(dirname(resolve(values.output)));
if (!['artifacts', 'tmp'].some(dir => parent.startsWith(resolve(root, dir) + sep)) || basename(values.output).toLowerCase() === 'readme.md' || parent.split(sep).includes('docs'))
  throw new Error('OUTPUT_MUST_BE_PRIVATE_EVIDENCE_DIRECTORY');
const bundle = validateBundle(JSON.parse(readFileSync(values.bundle, 'utf8')));
const confirmation = validateConfirmation(bundle, { schema_version: 1, authority: 'LOCAL_OPERATOR_CALIBRATION',
  operator_ref: values.operator, purpose: values.purpose, bundle_digest: digest(bundle), requirement_refs: values.requirement,
  acknowledged_gap_ids: values['acknowledge-source-pending'] ? ['source:pending-review'] : [],
  execution_authorized: false, release_authorized: false });
writeFileSync(resolve(parent, basename(values.output)), JSON.stringify(confirmation, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ status: 'LOCAL_PLANNING_CONFIRMED', bundle_digest: confirmation.bundle_digest,
  requirement_refs: confirmation.requirement_refs, execution_authorized: false, release_authorized: false }));
