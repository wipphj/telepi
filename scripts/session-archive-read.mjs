#!/usr/bin/env node
/**
 * telepi 会话归档只读读取器（无锁、无写）。
 *
 *   node scripts/session-archive-read.mjs --dest <dir> [--day 2026-10-24] [--session <id>] [--json]
 *
 * 输出顺序：day → session → segment → 行（分片 seal 后不可变，故无需加锁）。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import readline from 'node:readline';

// 管道被 head/jq 提前关闭时不刷栈
process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(0); });

const args = process.argv.slice(2);
const opt = {
  dest: path.join(os.homedir(), '.local/share/telepi/session-archive'),
  day: null,
  session: null,
  json: false,
};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dest') opt.dest = path.resolve(args[++i]);
  else if (a === '--day') opt.day = args[++i];
  else if (a === '--session') opt.session = args[++i];
  else if (a === '--json') opt.json = true;
  else { console.error(`未知参数 ${a}`); process.exit(1); }
}

const manifestPath = path.join(opt.dest, 'manifest.json');
if (!fs.existsSync(manifestPath)) {
  console.error(`没有找到 manifest：${manifestPath}`);
  process.exit(1);
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));

let shards = manifest.shards ?? [];
if (opt.day) shards = shards.filter((s) => s.day === opt.day);
if (opt.session) shards = shards.filter((s) => s.sessionId.includes(opt.session));
shards.sort((a, b) => (a.day + a.sessionId + String(a.segment).padStart(6, '0'))
  .localeCompare(b.day + b.sessionId + String(b.segment).padStart(6, '0')));

if (!opt.json) {
  console.log(`# ${opt.dest}  generation=${manifest.generation}  updated=${manifest.updatedAt}`);
}

/** 从 message.content（字符串或 block 数组）里抽一段纯文本预览 */
function preview(content, n = 140) {
  if (typeof content === 'string') return content.slice(0, n).replace(/\s+/g, ' ');
  if (Array.isArray(content)) {
    const text = content
      .map((b) => (typeof b === 'string' ? b : b?.type === 'text' ? b.text ?? '' : ''))
      .join(' ');
    return text.slice(0, n).replace(/\s+/g, ' ');
  }
  return '';
}

function lines(shardAbs) {
  return readline.createInterface({
    input: fs.createReadStream(shardAbs).pipe(zlib.createGunzip()),
    crlfDelay: Infinity,
  });
}

let total = 0;
for (const s of shards) {
  const abs = path.join(opt.dest, s.path);
  if (!opt.day) {
    if (!opt.json) {
      console.log(`${s.day}  ${s.sessionId.slice(0, 8)}@s${s.segment}  ${String(s.lines).padStart(5)} 行  ${(s.rawBytes / 1024).toFixed(1)} KiB`);
    }
    total += s.lines;
    continue;
  }
  for await (const line of lines(abs)) {
    if (!line) continue;
    total++;
    let o;
    try { o = JSON.parse(line); } catch { o = null; }
    if (opt.json) {
      // ndjson：一行一条，管道友好（jq -c . 直接用）
      process.stdout.write(JSON.stringify({ day: s.day, sessionId: s.sessionId, segment: s.segment, rec: o ?? line }) + '\n');
      continue;
    }
    if (!o) { console.log(`${line.slice(0, 140)}  ← 非法 JSON，原样输出`); continue; }
    const role = o.message?.role ?? o.type ?? '-';
    const text = preview(o.message?.content);
    console.log(`${o.timestamp ?? '-'}  ${String(role).padEnd(9)} ${text}`);
  }
}
if (!opt.json) console.log(`# 合计 ${total} 条`);
