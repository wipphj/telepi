#!/usr/bin/env node
/**
 * telepi 会话归档：把 pi SDK 的单个 session JSONL 拆成「按天分片」的冷存储。
 *
 * 设计要点（详见 docs/session-storage-sharding.md）：
 *   1. 绝不修改 SDK 的热文件 —— 热文件仍由 pi 自己写、自己 continueRecent，
 *      parentId 链和 /resume 全部保持可用。本脚本只做「只读派生」。
 *   2. 分片一旦 seal 即不可变 —— 读侧无锁，写侧靠 O_EXCL 锁文件串行化。
 *   3. 崩溃安全 —— 先落分片、再原子换 manifest；manifest 缺失时从 .prev 恢复，
 *      孤儿分片由 --gc 清理，重复执行幂等。
 *   4. 断点续跑 —— manifest.sources 记录每个源文件的 (游标, 头/尾指纹)，
 *      源文件增长后自动开新 segment，不覆盖旧分片。
 *
 * 用法：
 *   node scripts/migrate-sessions-shard.mjs                 # 预览（默认 dry-run）
 *   node scripts/migrate-sessions-shard.mjs --apply         # 实际写入
 *   node scripts/migrate-sessions-shard.mjs --verify        # 校验分片与 manifest
 *   node scripts/migrate-sessions-shard.mjs --rollback      # 回滚到上一代 manifest
 *   node scripts/migrate-sessions-shard.mjs --gc            # 清理孤儿分片/临时文件
 *   node scripts/migrate-sessions-shard.mjs --status        # 只读查看归档现状
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Writable } from 'node:stream';

const FORMAT = 'telepi-session-archive';
const FORMAT_VERSION = 1;
const TOOL = 'migrate-sessions-shard.mjs';

/* ------------------------------------------------------------------ *
 * 参数
 * ------------------------------------------------------------------ */

const DEFAULTS = {
  dest: path.join(os.homedir(), '.local/share/telepi/session-archive'),
  source: [path.join(os.homedir(), '.pi/agent/sessions/--home-evan-telepi--')],
  tz: 'utc',
  lockStaleMs: 10 * 60 * 1000,
};

function parseArgs(argv) {
  const opts = {
    ...DEFAULTS,
    source: [...DEFAULTS.source],
    apply: false,
    verify: false,
    rollback: false,
    gc: false,
    status: false,
    force: false,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} 需要一个值`);
      return v;
    };
    switch (a) {
      case '--apply': opts.apply = true; break;
      case '--verify': opts.verify = true; break;
      case '--rollback': opts.rollback = true; break;
      case '--gc': opts.gc = true; break;
      case '--status': opts.status = true; break;
      case '--force': opts.force = true; break;
      case '--verbose': case '-v': opts.verbose = true; break;
      case '--dest': opts.dest = path.resolve(next()); break;
      case '--source':
        opts.source = next().split(',').map((p) => path.resolve(p.trim())).filter(Boolean);
        break;
      case '--tz': {
        const v = next();
        if (v !== 'utc' && v !== 'local') throw new Error('--tz 只接受 utc | local');
        opts.tz = v;
        break;
      }
      case '--lock-stale-ms': opts.lockStaleMs = Number(next()); break;
      case '--help': case '-h': opts.help = true; break;
      default: throw new Error(`未知参数：${a}`);
    }
  }
  return opts;
}

const HELP = `telepi 会话归档迁移工具

  --source <dir[,dir]>   源目录（默认 ~/.pi/agent/sessions/--home-evan-telepi--）
  --dest <dir>           归档根目录（默认 ~/.local/share/telepi/session-archive）
  --tz utc|local         日期归属时区（默认 utc，与 logs/audit-*.log 一致）
  --apply                真正写入（不带则为预览）
  --verify               校验所有分片（解压 + sha256 + 行数）
  --rollback             回滚到上一代 manifest
  --gc                   删除未被 manifest 引用的分片与临时文件
  --status               打印归档现状
  --force                忽略游标，重新归档全部源文件
  -v, --verbose          逐文件打印
`;

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

const LOG = (...a) => console.log(...a);
const VLOG = (opts, ...a) => opts.verbose && console.log('   ', ...a);

function sha256() {
  return crypto.createHash('sha256');
}

function sha256File(p) {
  return new Promise((resolve, reject) => {
    const h = sha256();
    const s = fs.createReadStream(p);
    s.on('error', reject);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

function fsyncFile(p) {
  const fd = fs.openSync(p, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function fsyncDir(dir) {
  // 某些文件系统（overlay/fuse）不支持目录 fsync，忽略
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* ignore */ }
}

/** 原子写 JSON：tmp + fsync + rename + 目录 fsync */
function writeJSONAtomic(file, obj) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf-8');
  fsyncFile(tmp);
  fs.renameSync(tmp, file);
  fsyncDir(dir);
}

function readJSON(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return fallback; }
}

function bootId() {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim(); } catch { return 'unknown'; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/* ------------------------------------------------------------------ *
 * 单写者锁
 * ------------------------------------------------------------------ */

class Lock {
  constructor(file, staleMs) {
    this.file = file;
    this.staleMs = staleMs;
    this.held = false;
  }

  acquire() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const payload = JSON.stringify({
      pid: process.pid,
      host: os.hostname(),
      bootId: bootId(),
      tool: TOOL,
      startedAt: new Date().toISOString(),
    });

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fd = fs.openSync(this.file, 'wx'); // O_CREAT|O_EXCL：原子
        try {
          fs.writeFileSync(fd, payload, 'utf-8');
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fsyncDir(path.dirname(this.file));
        this.held = true;
        return;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        const owner = readJSON(this.file, null);
        if (this.isStale(owner)) {
          LOG(`⚠️  清理陈旧锁（owner=${owner?.pid ?? '?'} ${owner?.host ?? '?'}）`);
          try { fs.unlinkSync(this.file); } catch { /* 竞争失败则重试 */ }
          continue;
        }
        throw new Error(
          `归档目录已被占用：${this.file}\n  owner pid=${owner?.pid} host=${owner?.host} since=${owner?.startedAt}\n` +
          `  同一份归档只能有一个写者。若确认对方已死，手动删除该锁文件后重试。`
        );
      }
    }
    throw new Error('无法获取归档锁（多次重试失败）');
  }

  isStale(owner) {
    if (!owner || !owner.pid) return true;
    // 跨机器：只要本机不是 owner 的 host，就不敢判定——按超时判断
    if (owner.host !== os.hostname()) {
      const age = Date.now() - Date.parse(owner.startedAt ?? 0);
      return Number.isFinite(age) && age > this.staleMs;
    }
    // 同机：reboot 过 → 必然陈旧；pid 复用靠 bootId + 进程存活双判
    if (owner.bootId && owner.bootId !== bootId()) return true;
    if (pidAlive(owner.pid)) return false;
    return true;
  }

  release() {
    if (!this.held) return;
    try { fs.unlinkSync(this.file); } catch { /* ignore */ }
    this.held = false;
  }
}

/* ------------------------------------------------------------------ *
 * 日期归属
 * ------------------------------------------------------------------ */

function dayOfTimestamp(ts, tz) {
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  if (tz === 'utc') return d.toISOString().slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** session JSONL 里 timestamp 既可能是 ISO 字符串，也可能是 epoch ms 数字 */
function recordTimestamp(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const t = obj.timestamp ?? obj.message?.timestamp;
  if (typeof t === 'number') return t;
  if (typeof t === 'string') return t;
  return null;
}

/* ------------------------------------------------------------------ *
 * 归档根布局
 * ------------------------------------------------------------------ */

function layout(dest) {
  return {
    root: dest,
    lock: path.join(dest, '.lock'),
    manifest: path.join(dest, 'manifest.json'),
    manifestPrev: path.join(dest, 'manifest.json.prev'),
    manifestTmp: path.join(dest, 'manifest.json.tmp'),
    days: path.join(dest, 'days'),
    tmp: path.join(dest, 'tmp'),
  };
}

function ensureLayout(L) {
  fs.mkdirSync(L.days, { recursive: true });
  fs.mkdirSync(L.tmp, { recursive: true });
}

/** 崩溃恢复：manifest 缺失但 .prev 在 → 说明死在两次 rename 之间 */
function recoverManifest(L) {
  const hasM = fs.existsSync(L.manifest);
  const hasP = fs.existsSync(L.manifestPrev);
  if (!hasM && hasP) {
    LOG('⚠️  检测到 manifest 缺失但 .prev 存在（疑似上次提交中断），从 .prev 恢复');
    fs.renameSync(L.manifestPrev, L.manifest);
    fsyncDir(L.root);
  }
  if (fs.existsSync(L.manifestTmp)) {
    try { fs.unlinkSync(L.manifestTmp); } catch { /* ignore */ }
  }
}

/** 提交新 manifest（先 .prev 再换正式文件，两步都原子） */
function commitManifest(L, manifest) {
  fs.writeFileSync(L.manifestTmp, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
  fsyncFile(L.manifestTmp);
  if (fs.existsSync(L.manifest)) {
    try { fs.unlinkSync(L.manifestPrev); } catch { /* ignore */ }
    fs.renameSync(L.manifest, L.manifestPrev); // 同一目录内原子
  }
  fs.renameSync(L.manifestTmp, L.manifest);
  fsyncDir(L.root);
}

/* ------------------------------------------------------------------ *
 * 扫描源文件
 * ------------------------------------------------------------------ */

function scanSources(dirs) {
  const out = [];
  for (const dir of dirs) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) {
      LOG(`⚠️  跳过不可读源目录 ${dir}: ${err.code}`);
      continue;
    }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      const p = path.join(dir, e.name);
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (st.size === 0) continue; // SDK 刚建的空文件
      out.push({
        path: p,
        name: e.name,
        size: st.size,
        mtimeMs: Math.floor(st.mtimeMs),
        // 文件名约定：2026-10-22T00-23-32-766Z_<uuid>.jsonl
        sessionIdFromName: e.name.replace(/\.jsonl$/, '').split('_').pop(),
      });
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/* ------------------------------------------------------------------ *
 * 单文件归档：pass1 按天分桶 → pass2 压缩 seal
 * ------------------------------------------------------------------ */

/** 对文件某个字节区间取指纹（用于检测 SDK compact 后的原地重写） */
async function rangeFingerprint(file, start, end) {
  if (end <= start) return null;
  const h = sha256();
  const s = fs.createReadStream(file, { start, end: end - 1 });
  for await (const c of s) h.update(c);
  return h.digest('hex');
}

/** 磁盘上该 session 已存在的最大 segment（保证新分片永不覆盖旧文件） */
function maxSegmentOnDisk(L, sessionId) {
  let max = -1;
  let days;
  try { days = fs.readdirSync(L.days, { withFileTypes: true }); } catch { return max; }
  for (const d of days) {
    if (!d.isDirectory()) continue;
    let files;
    try { files = fs.readdirSync(path.join(L.days, d.name)); } catch { continue; }
    for (const f of files) {
      const m = f.match(new RegExp(`^${sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@s(\\d+)\\.jsonl\\.gz$`));
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return max;
}

/**
 * 单文件归档。
 * ctx: { sessionId, segment, startOffset, seedLastDay }
 * 只从 startOffset 起读（字节游标续跑），产出若干「按天」的不可变分片。
 */
async function archiveSource(src, opts, L, ctx) {
  const { sessionId, segment } = ctx;
  const startOffset = ctx.startOffset ?? 0;
  const workDir = path.join(L.tmp, `${sessionId}.seg${segment}`);
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  let lastDay = ctx.seedLastDay ?? null;
  let consumed = startOffset;   // 已归档到的字节位置（只会停在换行边界）
  let totalLines = 0;
  let undated = 0;
  let unparsable = 0;
  let crlf = 0;
  let headerSeen = false;
  const buckets = new Map(); // day -> { path, stream, lines, bytes, tsMin, tsMax, hash }

  const openBucket = (day) => {
    let b = buckets.get(day);
    if (b) return b;
    const p = path.join(workDir, `${day}.jsonl`);
    const stream = fs.createWriteStream(p, { flags: 'a' });
    b = { path: p, stream, lines: 0, bytes: 0, tsMin: null, tsMax: null, hash: sha256() };
    buckets.set(day, b);
    return b;
  };

  const handleLine = async (lineBuf) => {
    let raw = lineBuf;
    if (raw.length && raw[raw.length - 1] === 0x0d) { raw = raw.subarray(0, raw.length - 1); crlf++; }
    const line = raw.toString('utf-8');
    if (line.length === 0) return; // 空行不写盘

    totalLines++;
    const out = line + '\n'; // 统一以 \n 结尾（源文件末行可能无换行）

    let obj = null;
    try { obj = JSON.parse(line); } catch { unparsable++; }
    if (obj?.type === 'session') headerSeen = true;

    let day = dayOfTimestamp(recordTimestamp(obj), opts.tz);
    if (!day) {
      undated++;
      // 无时间戳：跟随上一条已知日期；整文件都坏则退回文件名里的日期
      day = lastDay ?? src.name.slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) day = 'undated';
    }
    lastDay = day;

    const b = openBucket(day);
    b.lines++;
    const n = Buffer.byteLength(out);
    b.bytes += n;
    b.hash.update(out, 'utf-8');
    const ts = recordTimestamp(obj);
    if (ts !== null) {
      const ms = typeof ts === 'number' ? ts : Date.parse(ts);
      if (Number.isFinite(ms)) {
        const iso = new Date(ms).toISOString();
        if (!b.tsMin || iso < b.tsMin) b.tsMin = iso;
        if (!b.tsMax || iso > b.tsMax) b.tsMax = iso;
      }
    }
    if (!b.stream.write(out)) await new Promise((res) => b.stream.once('drain', res));
  };

  // ---- pass 1：按字节切行（readline 拿不到偏移，故自己切），按天分桶 ----
  let buf = Buffer.alloc(0);
  let bufStart = startOffset; // buf[0] 对应的绝对文件偏移
  const rstream = fs.createReadStream(src.path, { start: startOffset, highWaterMark: 1 << 20 });
  for await (const chunk of rstream) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    let from = 0;
    for (;;) {
      const nl = buf.indexOf(0x0a, from);
      if (nl === -1) break;
      await handleLine(buf.subarray(from, nl));
      consumed = bufStart + nl + 1; // 只在换行之后推进游标
      from = nl + 1;
    }
    if (from > 0) {
      buf = Buffer.from(buf.subarray(from));
      bufStart += from;
    }
  }
  // 尾部没有换行的残行：不消费（等 SDK 写完换行后下次再取），绝不丢也不重复
  const trailingPartialBytes = src.size - consumed;
  await Promise.all([...buckets.values()].map((b) => new Promise((res) => b.stream.end(res))));

  // ---- pass 2：压缩 + 原子 seal ----
  const shards = [];
  for (const [day, b] of buckets) {
    const shardRel = path.posix.join('days', day, `${sessionId}@s${segment}.jsonl.gz`);
    const shardAbs = path.join(L.root, shardRel.split('/').join(path.sep));
    fs.mkdirSync(path.dirname(shardAbs), { recursive: true });
    const partAbs = `${shardAbs}.part`;

    await pipeline(
      fs.createReadStream(b.path),
      zlib.createGzip({ level: 6 }),
      fs.createWriteStream(partAbs, { flags: 'w' })
    );
    fsyncFile(partAbs);

    if (!opts.apply) {
      fs.unlinkSync(partAbs); // 预览不落盘
    } else {
      fs.renameSync(partAbs, shardAbs); // 原子 seal：要么没有，要么完整
      fsyncDir(path.dirname(shardAbs));
    }

    shards.push({
      day,
      sessionId,
      segment,
      sourcePath: src.path,
      path: shardRel,
      bytesStart: startOffset,
      bytesEnd: consumed,
      lines: b.lines,
      rawBytes: b.bytes,
      tsMin: b.tsMin,
      tsMax: b.tsMax,
      sha256Raw: b.hash.digest('hex'),
      sha256Gz: opts.apply ? await sha256File(shardAbs) : null,
    });
  }

  fs.rmSync(workDir, { recursive: true, force: true });

  return {
    sessionId,
    segment,
    consumed,
    trailingPartialBytes,
    shards,
    stats: { lines: totalLines, undated, unparsable, crlf, headerSeen, days: buckets.size },
  };
}

/* ------------------------------------------------------------------ *
 * 校验
 * ------------------------------------------------------------------ */

async function verifyShard(L, shard) {
  const abs = path.join(L.root, shard.path);
  if (!fs.existsSync(abs)) return { ok: false, reason: 'missing' };

  const gzSha = await sha256File(abs);
  if (shard.sha256Gz && gzSha !== shard.sha256Gz) {
    return { ok: false, reason: `sha256Gz mismatch (${gzSha.slice(0, 12)}… != ${shard.sha256Gz.slice(0, 12)}…)` };
  }

  const raw = sha256();
  let lines = 0;
  let bytes = 0;
  const sink = new Writable({
    write(chunk, _enc, cb) {
      raw.update(chunk);
      bytes += chunk.length;
      for (let i = 0; i < chunk.length; i++) if (chunk[i] === 0x0a) lines++;
      cb();
    },
  });
  await pipeline(fs.createReadStream(abs), zlib.createGunzip(), sink);

  if (lines !== shard.lines) return { ok: false, reason: `line count ${lines} != ${shard.lines}` };
  if (bytes !== shard.rawBytes) return { ok: false, reason: `byte count ${bytes} != ${shard.rawBytes}` };
  if (shard.sha256Raw && raw.digest('hex') !== shard.sha256Raw) {
    return { ok: false, reason: 'sha256Raw mismatch' };
  }
  return { ok: true, lines, bytes };
}

async function verifyAll(L, manifest, opts) {
  let bad = 0;
  const seen = new Set();
  for (const shard of manifest.shards ?? []) {
    if (seen.has(shard.path)) { // 同一分片可能被多个源条目引用（幂等重跑）
      continue;
    }
    seen.add(shard.path);
    const r = await verifyShard(L, shard);
    if (r.ok) {
      VLOG(opts, `ok ${shard.path} (${r.lines} 行)`);
    } else {
      bad++;
      LOG(`✗ ${shard.path}: ${r.reason}`);
    }
  }
  LOG(`校验完成：${seen.size} 个分片，${bad} 个失败`);
  return bad === 0;
}

/* ------------------------------------------------------------------ *
 * GC / 回滚
 * ------------------------------------------------------------------ */

function collectReferenced(manifest) {
  const set = new Set();
  for (const s of manifest?.shards ?? []) set.add(path.normalize(path.join('days', s.path.replace(/^days\//, ''))));
  return set;
}

function gcOrphans(L, manifest) {
  const referenced = collectReferenced(manifest);
  let removed = 0;
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { walk(abs); continue; }
      const rel = path.relative(L.root, abs);
      if (rel.includes(`${path.sep}tmp${path.sep}`) || rel.startsWith('tmp' + path.sep)) {
        fs.rmSync(abs, { force: true });
        removed++;
        continue;
      }
      if (!e.name.endsWith('.jsonl.gz')) continue;
      if (!referenced.has(path.normalize(rel))) {
        LOG(`  - 删除孤儿分片 ${rel}`);
        fs.rmSync(abs, { force: true });
        removed++;
      }
    }
  };
  walk(L.days);
  LOG(`GC 完成：删除 ${removed} 个文件`);
  return removed;
}

function rollback(L) {
  if (!fs.existsSync(L.manifestPrev)) {
    throw new Error(`没有可回滚的 ${L.manifestPrev}（只在至少提交过一次新 manifest 后才存在）`);
  }
  const prev = readJSON(L.manifestPrev);
  if (!prev || prev.format !== FORMAT) throw new Error('manifest.prev 格式不正确，拒绝回滚');

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (fs.existsSync(L.manifest)) {
    fs.renameSync(L.manifest, path.join(L.root, `manifest.rejected-${stamp}.json`));
  }
  fs.renameSync(L.manifestPrev, L.manifest);
  fsyncDir(L.root);
  LOG(`已回滚到 generation=${prev.generation}（${prev.updatedAt}），${prev.shards?.length ?? 0} 个分片`);
  return prev;
}

/* ------------------------------------------------------------------ *
 * 状态
 * ------------------------------------------------------------------ */

function printStatus(L, manifest) {
  if (!manifest) { LOG('归档尚未初始化（无 manifest）。'); return; }
  const days = new Map();
  let bytes = 0;
  let lines = 0;
  for (const s of manifest.shards ?? []) {
    const d = days.get(s.day) ?? { shards: 0, lines: 0, bytes: 0 };
    d.shards++; d.lines += s.lines; d.bytes += s.rawBytes;
    days.set(s.day, d);
    bytes += s.rawBytes; lines += s.lines;
  }
  LOG(`归档 ${L.root}`);
  LOG(`  format=${manifest.format} v${manifest.version} generation=${manifest.generation} updated=${manifest.updatedAt}`);
  LOG(`  ${manifest.sources?.length ?? 0} 个源文件 → ${manifest.shards?.length ?? 0} 个分片，${lines} 行，原始 ${(bytes / 1048576).toFixed(2)} MiB，覆盖 ${days.size} 天`);
  for (const [day, d] of [...days].sort()) {
    LOG(`    ${day}  ${String(d.shards).padStart(3)} 片  ${String(d.lines).padStart(6)} 行  ${(d.bytes / 1048576).toFixed(2)} MiB`);
  }
  const done = (manifest.sources ?? []).filter((x) => Number.isInteger(x.bytesConsumed));
  const lag = done.filter((x) => x.size > x.bytesConsumed);
  LOG(`  游标：${done.length} 个源文件已归档` + (lag.length ? `，${lag.length} 个有未归档尾部（含正在写入的会话）` : ''));
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { LOG(HELP); return; }

  const L = layout(opts.dest);
  ensureLayout(L);
  recoverManifest(L);

  const existing = readJSON(L.manifest, null);
  /** 游标只存在 manifest.sources 里（单一事实来源），不再另存 checkpoint 文件 */
  const cursors = new Map((existing?.sources ?? []).map((x) => [x.path, x]));

  // --status / --verify / --rollback / --gc 都是只读或半只读操作，不抢写锁
  if (opts.status) { printStatus(L, existing); return; }

  if (opts.rollback) {
    const lock = new Lock(L.lock, opts.lockStaleMs);
    lock.acquire();
    try {
      const prev = rollback(L);
      printStatus(L, prev);
      LOG('回滚本身不删除分片；确认无误后可执行 --gc 清掉无人引用的分片。');
    } finally { lock.release(); }
    return;
  }

  if (opts.verify) {
    if (!existing) throw new Error('没有 manifest，无法校验');
    const ok = await verifyAll(L, existing, opts);
    process.exitCode = ok ? 0 : 1;
    return;
  }

  if (opts.gc) {
    const lock = new Lock(L.lock, opts.lockStaleMs);
    lock.acquire();
    try { gcOrphans(L, existing ?? { shards: [] }); } finally { lock.release(); }
    return;
  }

  // ---- 迁移 ----
  const sources = scanSources(opts.source);
  if (sources.length === 0) {
    LOG(`源目录里没有 .jsonl 会话文件：${opts.source.join(', ')}`);
    return;
  }
  LOG(`${opts.apply ? '🚚 迁移' : '🔍 预览（dry-run，加 --apply 才写入）'}`);
  LOG(`   源：${opts.source.join(', ')}`);
  LOG(`   目标：${L.root}`);
  LOG(`   日期归属：${opts.tz}`);

  const lock = new Lock(L.lock, opts.lockStaleMs);
  if (opts.apply) lock.acquire();

  try {
    const manifest = existing ?? {
      format: FORMAT,
      version: FORMAT_VERSION,
      generation: 0,
      createdAt: new Date().toISOString(),
      updatedAt: null,
      tool: TOOL,
      tz: opts.tz,
      sources: [],
      shards: [],
    };
    // 每次 run 只重写本次归档到的源条目
    const freshSources = [];
    const freshShards = [];
    let changed = 0;
    let skipped = 0;

    /** 被「整文件重归档」取代的源文件：提交时要丢掉它们旧的分片 */
    const superseded = new Set();

    for (const src of sources) {
      const ck = cursors.get(src.path);
      if (!opts.force && ck && ck.size === src.size && ck.mtimeMs === src.mtimeMs) {
        skipped++;
        VLOG(opts, `skip ${src.name}（游标命中，${src.size} B）`);
        continue;
      }
      changed++;

      // ---- 续跑判定：只在「纯追加」且指纹对得上时走增量 ----
      let mode = 'full';
      let startOffset = 0;
      if (!opts.force && ck && Number.isInteger(ck.bytesConsumed) && src.size > ck.bytesConsumed) {
        const headEnd = Math.min(ck.bytesConsumed, 65536);
        const tailStart = Math.max(0, ck.bytesConsumed - 65536);
        const headNow = await rangeFingerprint(src.path, 0, headEnd);
        const tailNow = await rangeFingerprint(src.path, tailStart, ck.bytesConsumed);
        if (headNow === ck.headSha256 && tailNow === ck.tailSha256) {
          mode = 'delta';
          startOffset = ck.bytesConsumed;
        } else {
          LOG(`     ⚠️  源文件与前次指纹不一致（疑似 compact/重写），整文件重归档`);
        }
      } else if (ck && src.size < (ck.size ?? 0)) {
        LOG(`     ⚠️  源文件变小（${ck.size} → ${src.size} B），按重写处理`);
      }

      const floorSeg = Math.max(
        mode === 'delta' ? (ck.segment ?? 0) + 1 : 0,
        maxSegmentOnDisk(L, ck?.sessionId ?? src.sessionIdFromName) + 1
      );
      const segment = floorSeg;
      if (mode === 'full' && ck) superseded.add(src.path);

      LOG(`\n   ${mode === 'delta' ? '↻ 增量追加' : '→ 全量归档'} ${src.name}`);
      LOG(`     ${(src.size / 1048576).toFixed(2)} MiB, mtime=${new Date(src.mtimeMs).toISOString()}` +
        (mode === 'delta' ? `，从字节 ${startOffset} 起` : ''));

      const res = await archiveSource(src, opts, L, {
        sessionId: ck?.sessionId ?? src.sessionIdFromName,
        segment,
        startOffset,
        seedLastDay: mode === 'delta' ? ck.lastDay ?? null : null,
      });
      const st = res.stats;
      LOG(
        `     ${st.lines} 行 → ${st.days} 个日分片` +
        (st.undated ? `，${st.undated} 行无时间戳（跟随前一条）` : '') +
        (st.unparsable ? `，${st.unparsable} 行非法 JSON（原样保留）` : '') +
        (res.trailingPartialBytes ? `，尾部 ${res.trailingPartialBytes} B 无换行暂不归档` : '')
      );
      for (const sh of res.shards) {
        LOG(`     - ${sh.day}  ${String(sh.lines).padStart(5)} 行  ${(sh.rawBytes / 1024).toFixed(1)} KiB  ${sh.path}`);
      }

      freshShards.push(...res.shards);

      // 游标 + 指纹随 manifest 一起原子提交，回滚时自动回退游标
      const headEnd = Math.min(res.consumed, 65536);
      const tailStart = Math.max(0, res.consumed - 65536);
      freshSources.push({
        path: src.path,
        size: src.size,
        mtimeMs: src.mtimeMs,
        sessionId: res.sessionId,
        segment,
        bytesConsumed: res.consumed,
        lastDay: res.shards.map((x) => x.day).sort().pop() ?? ck?.lastDay ?? null,
        headSha256: await rangeFingerprint(src.path, 0, headEnd),
        tailSha256: await rangeFingerprint(src.path, tailStart, res.consumed),
        linesDone: (ck?.linesDone ?? 0) + st.lines,
        archivedAt: new Date().toISOString(),
      });
    }

    if (!opts.apply) {
      LOG(`\n预览结束：${changed} 个文件待归档，${skipped} 个已是最新。未写入任何文件。`);
      if (changed === 0) LOG('   （--force 可强制重跑全部文件）');
      return;
    }

    if (changed === 0) {
      LOG(`\n全部源文件都已归档（${skipped} 个），无变更。`);
      return;
    }

    // 源条目按 path 合并（保留历史），分片按 path 累积
    const byPath = new Map((manifest.sources ?? []).map((x) => [x.path, x]));
    for (const x of freshSources) byPath.set(x.path, x);

    const byShard = new Map();
    for (const sh of manifest.shards ?? []) {
      if (superseded.has(sh.sourcePath)) continue; // 被取代的旧分片：立即从清单剔除
      byShard.set(sh.path, sh);
    }
    for (const sh of freshShards) byShard.set(sh.path, sh);

    const next = {
      ...manifest,
      generation: (manifest.generation ?? 0) + 1,
      updatedAt: new Date().toISOString(),
      tz: opts.tz,
      sources: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)),
      shards: [...byShard.values()].sort((a, b) => (a.day + a.path).localeCompare(b.day + b.path)),
    };
    commitManifest(L, next); // 分片已 seal + fsync 后才换 manifest，二者不会撕裂

    LOG(`\n✅ 已提交 generation=${next.generation}：${next.shards.length} 个分片`);
    LOG(`   回滚：node ${path.basename(process.argv[1])} --rollback --dest ${L.root}`);
    printStatus(L, next);
  } finally {
    if (opts.apply) lock.release();
  }
}

main().catch((err) => {
  console.error(`\n❌ ${err.message}`);
  if (process.env.DEBUG) console.error(err);
  process.exitCode = 1;
});
