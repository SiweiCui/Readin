// 批注同步的编排：一个私仓管书架上所有书的批注。
// 合并规则在 notesio.js，网络在 gitsync.js；界面和库通过 hooks 传进来（这里不 import app.js）。
//
// 每本书一个文件：<prefix>/books/<指纹>.json。远端永不删除任何东西；
// 冲突后写赢；删掉的批注留一条删除记录（墓碑）跟着文件走。
//
// 三条硬规矩（都是踩过才知道的）：
//   1. 看不懂的远端文件绝不覆盖（解析失败 / 超过 1 MB）——宁可这一本不同步。
//   2. 有批注对不上本机（unmatched > 0）就不推：推上去等于把对不上的那几条从文件里挤掉。
//   3. 只在语义真的变了的时候才推（sameContent），否则两台设备会互相推空提交。

import * as db from './db.js';
import * as nio from './notesio.js';
import * as gs from './gitsync.js';

let syncing = false;

/** 正在同步时别动批注：写入口（高亮 / 改色 / 删除 / 写评论 / 导入）都先问这一句 */
export function isSyncing() {
  return syncing;
}

function flatBlocks(content) {
  const out = [];
  for (const ch of (content && content.chapters) || []) for (const b of ch.blocks || []) out.push(b);
  return out;
}

function sameTitle(a, b) {
  const n = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const x = n(a);
  return !!x && x === n(b);
}

function countClose(a, b) {
  if (!(a > 0) || !(b > 0)) return false;
  return Math.abs(a - b) <= 0.2 * Math.max(a, b);
}

function commitMessage(meta, st) {
  const parts = [];
  if (st.add) parts.push('+' + st.add);
  if (st.update) parts.push('~' + st.update);
  if (st.remove) parts.push('-' + st.remove);
  return `readin: 同步《${meta.title || '未命名'}》批注${parts.length ? ' ' + parts.join(' ') : ''}`;
}

async function patchMeta(hooks, id, fields) {
  if (hooks.patchMeta) return hooks.patchMeta(id, fields);
  const m = await db.getBook(id);
  if (!m) return;
  Object.assign(m, fields);
  await db.putBook(m);
}

async function syncOne(c, cd, hooks, out) {
  const { meta, blocks } = cd;
  const title = meta.title || '未命名';
  // 认上了远端的文件就以它为准：写回同一个路径、指纹也跟它走（按书名认上的那本，
  // 下次同步就能按指纹直接命中，不用再走兜底）
  const fp = cd.match && cd.match.file.book.fingerprint ? cd.match.file.book.fingerprint : cd.fp;
  const ownName = gs.fingerprintToFileName(cd.fp);
  const ownPath = cd.match ? cd.match.entry.path : gs.bookPath(c.prefix, cd.fp);
  const brokenOwn = out.broken.find((b) => b.name === ownName);
  if (!cd.match && brokenOwn) return { id: meta.id, title, skipped: '远端的文件读不懂，没有覆盖它（' + brokenOwn.why + '）' };

  const st = { id: meta.id, title, add: 0, update: 0, remove: 0, unmatched: 0, dropped: 0, pushed: false, created: false, changed: [] };
  let rem = cd.match ? cd.match.file : null; // 远端内容
  let sha = cd.match ? cd.match.entry.sha : '';
  let branch = c.branch;
  let attempts = 0;
  for (;;) {
    const notes = await db.listNotes(meta.id);
    const plan = nio.planSync({ notes, tombstones: meta.tombstones }, rem || { notes: [], deleted: [] }, blocks);
    const fresh = plan.add.map((n) => ({ ...n, id: hooks.newNoteId(), bookId: meta.id }));
    const removedBlocks = notes.filter((n) => plan.remove.includes(n.id)).map((n) => n.block);
    // 先落库，写成功了再动界面——和手动导入一个规矩
    if (fresh.length || plan.update.length) await db.putNotes(fresh.concat(plan.update));
    if (plan.remove.length) await db.deleteNotes(plan.remove);
    const now = await db.listNotes(meta.id); // 以库为准，不信计划里的内存对象
    const merged = nio.buildExport(meta, blocks, now, { fingerprint: fp, deleted: plan.tombstones });
    await patchMeta(hooks, meta.id, { fingerprint: fp, tombstones: plan.tombstones });
    meta.tombstones = plan.tombstones; // 409 重试时别把刚接受的远端墓碑再当成本机没有的
    st.add += fresh.length;
    st.update += plan.update.length;
    st.remove += plan.remove.length;
    st.dropped += plan.dropped;
    st.unmatched = plan.unmatched; // 最后一次看到的远端为准
    st.changed = [...new Set(st.changed.concat(fresh.concat(plan.update).map((n) => n.block), removedBlocks))];
    // 推不推：远端没这个文件而本机有东西；或者合并结果和远端语义上不一样（且没有对不上的条目）
    const needPut = rem ? plan.unmatched === 0 && !nio.sameContent(rem, merged) : !!(now.length || plan.tombstones.length);
    if (!needPut) return st;
    try {
      await gs.putFile(c, ownPath, { message: commitMessage(meta, st), text: nio.serialize(merged), sha, branch });
      st.pushed = true;
      st.created = !rem;
      return st;
    } catch (e) {
      if (attempts++ >= 2) throw e;
      // 带 branch 写不进去：只有仓库一个提交都没有时才真的是「分支还不存在」，去掉 branch 再试。
      // 非空仓库不能这么兜底——分支名写错了就悄悄写到默认分支上去了。
      if ((e.kind === 'nobranch' || (e.kind === 'conflict' && !sha)) && branch) {
        let empty = false;
        try {
          empty = await gs.isEmptyRepo(c);
        } catch (err) {
          empty = false; // 判断不了就当它不是空的：宁可报错，也不往默认分支上写
        }
        if (empty) {
          branch = '';
          continue;
        }
      }
      if (e.kind !== 'conflict') throw e;
      // 409：远端在我们读和写之间被改了（另一台设备刚同步完），重新读一遍再合一次
      const again = await gs.getFile(c, ownPath);
      if (!again) {
        rem = null;
        sha = '';
      } else {
        const p = nio.parseImport(again.text);
        if (p.error) throw new gs.GhError('parse', '远端的文件读不懂，没有覆盖它：' + p.error);
        rem = p.file;
        sha = again.sha;
      }
    }
  }
}

function summarize(out) {
  const done = out.books.filter((b) => !b.skipped && !b.error);
  const skipped = out.books.filter((b) => b.skipped);
  const failed = out.books.filter((b) => b.error);
  const bits = [];
  if (done.length) {
    const p = [];
    if (out.add) p.push(`拉下 ${out.add} 条`);
    if (out.update) p.push(`更新 ${out.update} 条`);
    if (out.remove) p.push(`删掉 ${out.remove} 条`);
    if (out.pushed) p.push(`推上 ${out.pushed} 本`);
    bits.push(p.length ? p.join('、') : '没有变化');
  } else if (!skipped.length && !failed.length) {
    return '书架上没有书可以同步';
  }
  if (out.unmatched) bits.push(`${out.unmatched} 条没对上，这几本没有推回去`);
  if (out.dropped) bits.push(`丢弃 ${out.dropped} 条旧的删除记录`);
  if (out.remoteOnly) bits.push(`远端还有 ${out.remoteOnly} 本你没导入的书`);
  if (out.broken.length) bits.push(`${out.broken.length} 个远端文件读不懂`);
  for (const b of skipped) bits.push(`《${b.title || '未命名'}》跳过：${b.skipped}`);
  for (const b of failed) bits.push(`《${b.title || '未命名'}》失败：${b.error}`);
  for (const w of out.warnings) bits.push(w);
  return (failed.length ? '同步没全成功：' : '同步完成：') + bits.join('；');
}

/**
 * 同步一批书。bookIds 传 null = 书架上全部。
 * hooks: { newNoteId(), patchMeta(id, fields), onProgress(text) }（都能省）。
 * 返回 { books: [{id, title, add, update, remove, unmatched, pushed, created, changed[], skipped?, error?}], ...汇总, summary }。
 * 仓库级的问题（token 错了、连不上）直接抛 GhError，别的书照样同步完。
 */
export async function runSync({ cfg, bookIds = null, hooks = {} }) {
  if (syncing) return { error: '正在同步…' };
  syncing = true;
  const h = { ...hooks };
  if (!h.newNoteId) h.newNoteId = () => 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  hooks = h;
  const out = { books: [], add: 0, update: 0, remove: 0, pushed: 0, created: 0, unmatched: 0, dropped: 0, remoteOnly: 0, broken: [], warnings: [], summary: '' };
  try {
    const repo = await gs.getRepo(cfg);
    const c = { ...cfg, branch: cfg.branch || repo.defaultBranch || '' };
    const entries = (await gs.listDir(c, gs.booksDir(c.prefix))).filter((e) => e.type !== 'dir' && /\.json$/i.test(e.name));

    // 1. 远端的文件全读出来（一次同步 N 本就是 N 个请求，5000 次/小时足够）
    const remote = [];
    for (const e of entries) {
      let text;
      try {
        const f = await gs.getFile(c, e.path);
        if (!f) continue;
        text = f.text;
      } catch (err) {
        out.broken.push({ name: e.name, why: gs.describeError(err) });
        continue;
      }
      const p = nio.parseImport(text);
      if (p.error) {
        out.broken.push({ name: e.name, why: p.error });
        continue;
      }
      remote.push({ entry: e, file: p.file });
    }

    // 冲突判断靠时间戳：远端的时间比本机快太多说明有台设备的时钟不准
    let ahead = 0;
    const nowMs = Date.now();
    for (const r of remote) {
      for (const n of r.file.notes) ahead = Math.max(ahead, (n.updatedAt || 0) - nowMs);
      for (const t of r.file.deleted || []) ahead = Math.max(ahead, (t.deletedAt || 0) - nowMs);
    }
    if (ahead > 300000) out.warnings.push('有批注的时间比这台设备快 5 分钟以上（时钟不准），冲突时可能判错');

    // 2. 本机参与同步的书（按导入时间排序：同一本书导入两次时，最早那本认领远端文件）
    const all = await db.listBooks();
    const scope = (bookIds ? all.filter((b) => bookIds.includes(b.id)) : all.slice()).sort(
      (a, b) => (a.addedAt || 0) - (b.addedAt || 0) || String(a.id).localeCompare(String(b.id)),
    );
    const cands = [];
    for (const meta of scope) {
      const content = await db.getContent(meta.id);
      if (!content) {
        out.books.push({ id: meta.id, title: meta.title, skipped: '读不出正文' });
        continue;
      }
      const blocks = flatBlocks(content);
      cands.push({ meta, blocks, fp: meta.fingerprint || nio.bookFingerprint(blocks), match: null, dead: false });
    }

    // 3. 按指纹认书；同一本书在远端有两份文件时，取文件名对得上的、路径靠前的
    const claimed = new Set();
    const byFp = new Map();
    for (const r of remote) {
      const fp = r.file.book.fingerprint;
      if (!fp) continue;
      if (!byFp.has(fp)) byFp.set(fp, []);
      byFp.get(fp).push(r);
    }
    const seenFp = new Set();
    for (const cd of cands) {
      if (seenFp.has(cd.fp)) {
        cd.dead = true;
        out.books.push({ id: cd.meta.id, title: cd.meta.title, skipped: '和另一本书内容一样，共用一份远端批注' });
        continue;
      }
      seenFp.add(cd.fp);
      const same = byFp.get(cd.fp);
      if (!same || !same.length) continue;
      const own = gs.fingerprintToFileName(cd.fp);
      const rank = (r) => (r.entry.name === own ? 0 : 1);
      same.sort((x, y) => rank(x) - rank(y) || String(x.entry.path).localeCompare(String(y.entry.path)));
      cd.match = same[0];
      claimed.add(cd.match.entry.path);
      if (same.length > 1) out.warnings.push(`《${cd.meta.title || '未命名'}》在远端有 ${same.length} 份文件，只用了 ${cd.match.entry.name}`);
    }

    // 4. 指纹对不上（解析器版本不同）时按书名兜底：四个条件全满足才认
    for (const cd of cands) {
      if (cd.dead || cd.match) continue;
      const title = cd.meta.title;
      if (!title) continue;
      if (cands.filter((x) => !x.dead && sameTitle(x.meta.title, title)).length !== 1) continue; // 本机不止一本叫这个名
      const hits = remote.filter((r) => !claimed.has(r.entry.path) && sameTitle(r.file.book.title, title));
      if (hits.length !== 1) continue; // 远端不止一份叫这个名
      if (!countClose(hits[0].file.book.blockCount, cd.meta.blockCount)) continue; // 块数差太多，多半不是同一本
      cd.match = hits[0];
      claimed.add(cd.match.entry.path);
      out.warnings.push(`《${title}》的解析结果和远端不一样（指纹不同），按书名认上了`);
    }

    // 5. 远端有、本机没有的书：只计数，不建书、不动文件（单本同步时不报，不然会误导）
    if (!bookIds) out.remoteOnly = remote.filter((r) => !claimed.has(r.entry.path)).length;

    const live = cands.filter((cd) => !cd.dead);
    for (let i = 0; i < live.length; i++) {
      if (hooks.onProgress) hooks.onProgress(`正在同步 ${i + 1}/${live.length}：《${live[i].meta.title || '未命名'}》`);
      try {
        out.books.push(await syncOne(c, live[i], hooks, out));
      } catch (e) {
        out.books.push({ id: live[i].meta.id, title: live[i].meta.title, error: gs.describeError(e) });
      }
    }

    for (const b of out.books) {
      if (b.skipped || b.error) continue;
      out.add += b.add || 0;
      out.update += b.update || 0;
      out.remove += b.remove || 0;
      out.unmatched += b.unmatched || 0;
      out.dropped += b.dropped || 0;
      if (b.pushed) out.pushed++;
      if (b.created) out.created++;
    }
    out.summary = summarize(out);
    return out;
  } finally {
    syncing = false;
  }
}
