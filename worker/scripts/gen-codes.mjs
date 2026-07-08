#!/usr/bin/env node
/**
 * 生成兑换码并写入 D1。
 * 用法：node scripts/gen-codes.mjs --count 10 --credits 600 --batch 2026Q3-afdian [--remote]
 * 生成后从 stdout 复制码表（也会存到 codes-<batch>.txt），上架到爱发电/面包多。
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1]?.startsWith('--') || arr[i + 1] === undefined ? 'true' : arr[i + 1]]);
    return acc;
  }, []),
);

const count = Number(args.count ?? 10);
const credits = Number(args.credits ?? 600);
const batch = args.batch ?? new Date().toISOString().slice(0, 10);
const remote = args.remote === 'true';

if (!Number.isInteger(count) || count <= 0 || count > 1000) throw new Error('--count 需在 1–1000');
if (!Number.isInteger(credits) || credits <= 0) throw new Error('--credits 需为正整数');

// Crockford Base32（去掉易混淆的 I/L/O/U），格式 SB-XXXXX-XXXXX，约 50 bit 熵
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function genCode() {
  const bytes = randomBytes(10);
  const chars = [...bytes].map((b) => ALPHABET[b % 32]);
  return `SB-${chars.slice(0, 5).join('')}-${chars.slice(5).join('')}`;
}

const codes = new Set();
while (codes.size < count) codes.add(genCode());

const sql = [...codes]
  .map((c) => `INSERT INTO redeem_codes (code, credits, batch) VALUES ('${c}', ${credits}, '${batch.replace(/'/g, '')}');`)
  .join('\n');

const sqlFile = `codes-${batch}.sql`;
const txtFile = `codes-${batch}.txt`;
writeFileSync(sqlFile, sql + '\n');
writeFileSync(txtFile, [...codes].join('\n') + '\n');

execFileSync('npx', ['wrangler', 'd1', 'execute', 'smart-bookmarks', remote ? '--remote' : '--local', `--file=${sqlFile}`], {
  stdio: 'inherit',
});

console.log(`\n✅ 已写入${remote ? '远程' : '本地'} D1：${count} 个码，每个 ${credits} 积分，批次 ${batch}`);
console.log(`   码表：${txtFile}（勿提交 git）`);
