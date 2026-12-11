// 同步合并内核的性质检查：纯 node，秒级，不开浏览器。
// notesio.js 是纯 ESM，而 tools/package.json 是 commonjs，所以用 data: URL 载入。
// 用法: node test_plansync.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(ROOT, 'web/js/notesio.js'), 'utf8');
const nio = await import('data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64'));

let fails = 0;
const ok = (name, cond, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`);
};

// ---------------------------------------------------------------- 样本
const blocks = [
  { type: 'p', zh: '这是第一段的中文内容，用来放批注。', en: 'This is the first paragraph of English text for annotations.' },
  { type: 'p', zh: '第二段：这里再放一段中文。', en: 'Second paragraph: another bit of English here.' },
  { type: 'h', zh: '第三章 标题', en: 'Chapter 3 Heading' },
  { type: 'fig', zh: '', en: '', imgs: { zh: { key: 'k' } } }, // 图块：批注落不到它上面
];
const meta = { id: 'b1', title: '样本', fingerprint: 'fnv1a32:1a2b3c4d' };
const T1 = '中文内容'; // 第一段
const T2 = '用来放批注'; // 第一段
const T3 = '这里再放一段'; // 第二段
const T4 = 'first paragraph'; // 第一段英文

/** 这段文字在本机第几块的哪个位置 */
const at = (text, side = 'zh', block = null) => {
  for (let i = 0; i < blocks.length; i++) {
    if (block !== null && i !== block) continue;
    const raw = blocks[i][side];
    if (typeof raw !== 'string') continue;
    const k = raw.indexOf(text);
    if (k >= 0) return { block: i, side, start: k, end: k + text.length, text };
  }
  throw new Error('样本里没有 ' + text);
};

let seq = 0;
/** 一条批注；o 里给的 id / 时间 / 颜色 / 评论会盖掉默认值 */
const mk = (text, o = {}) => {
  const p = at(text, o.side || 'zh');
  return {
    id: o.id || 'n' + ++seq,
    bookId: 'b1',
    block: o.block !== undefined ? o.block : p.block,
    side: o.side || p.side,
    start: o.start !== undefined ? o.start : p.start,
    end: o.end !== undefined ? o.end : p.end,
    text,
    color: o.color || 'y',
    comment: o.comment || '',
    createdAt: o.createdAt || 1000,
    updatedAt: o.updatedAt || 1000,
  };
};
/** 远端文件里的一条：和本机批注同形状，但没有 id / bookId */
const far = (text, o = {}) => {
  const n = mk(text, o);
  delete n.id;
  delete n.bookId;
  return n;
};
const tomb = (text, o = {}) => {
  const p = at(text, o.side || 'zh');
  return {
    block: o.block !== undefined ? o.block : p.block,
    side: o.side || p.side,
    start: o.start !== undefined ? o.start : p.start,
    end: o.end !== undefined ? o.end : p.end,
    text,
    deletedAt: o.deletedAt || 2000,
  };
};
const run = (notes, remote, tombstones = []) => nio.planSync({ notes, tombstones }, remote || { notes: [], deleted: [] }, blocks);

// ---------------------------------------------------------------- 远端批注 → 本机
{
  const p = run([], { notes: [far(T1)], deleted: [] });
  const pos = at(T1);
  ok(
    '远端新批注：按摘录落回本机坐标',
    p.add.length === 1 && p.add[0].block === pos.block && p.add[0].side === pos.side && p.add[0].start === pos.start && p.add[0].end === pos.end,
    JSON.stringify(p.add),
  );
  ok('远端新批注不带 id / bookId（调用方补本机新 id）', p.add.length === 1 && !('id' in p.add[0]) && !('bookId' in p.add[0]));
  ok('没有变化时 add / update / remove 都是空的', p.update.length === 0 && p.remove.length === 0 && p.unmatched === 0);
}
{
  const local = mk(T1, { id: 'mine', updatedAt: 1000 });
  const p = run([local], { notes: [far(T1, { updatedAt: 1000 })], deleted: [] });
  ok('同一条批注两边都在：既不新增也不改', p.add.length === 0 && p.update.length === 0 && p.remove.length === 0);
}
{
  const local = mk(T1, { id: 'mine', color: 'g', comment: '本机的', updatedAt: 1000 });
  const p = run([local], { notes: [far(T1, { color: 'b', comment: '远端新的', updatedAt: 3000 })], deleted: [] });
  const u = p.update[0];
  ok(
    '后写赢：远端更新就改评论 / 颜色',
    p.update.length === 1 && u.comment === '远端新的' && u.color === 'b' && u.updatedAt === 3000,
    JSON.stringify(p.update),
  );
  ok('改的是本机那一条：id / bookId / 坐标都不动', !!u && u.id === 'mine' && u.bookId === 'b1' && u.start === local.start && u.end === local.end && u.createdAt === 1000);
}
{
  const local = mk(T1, { id: 'mine', color: 'g', comment: '一样的', updatedAt: 3000 });
  const p = run([local], { notes: [far(T1, { color: 'g', comment: '一样的', updatedAt: 5000 })], deleted: [] });
  ok('内容一样就算时间戳更新也不写库（省一次 put）', p.update.length === 0 && p.add.length === 0);
}
{
  const local = mk(T1, { id: 'mine', color: 'g', comment: '本机新的', updatedAt: 5000 });
  const p = run([local], { notes: [far(T1, { color: 'b', comment: '远端旧的', updatedAt: 1000 })], deleted: [] });
  ok('后写赢：本机更新就留住本机的（同步不吃旧文件）', p.update.length === 0 && p.add.length === 0 && p.remove.length === 0, JSON.stringify(p));
}
{
  // 手动导入那条路会「文件里有评论而本机没有就补上」，同步不能这样
  const local = mk(T1, { id: 'mine', comment: '', updatedAt: 5000 });
  const old = far(T1, { comment: '旧文件里的', updatedAt: 1000 });
  const merge = nio.planMerge([local], [old], blocks);
  const sync = run([local], { notes: [old], deleted: [] });
  ok('手动导入的 planMerge 没被改动：旧文件里的评论照样补上', merge.update.length === 1 && merge.update[0].comment === '旧文件里的');
  ok('同步不吃这一套：旧文件的评论不补', sync.update.length === 0 && sync.add.length === 0);
}
{
  const ghost = { block: 0, side: 'zh', start: 0, end: 5, text: '这段话书里根本没有', color: 'y', comment: '', createdAt: 1, updatedAt: 1 };
  const p = run([], { notes: [ghost, far(T2)], deleted: [] });
  ok('对不上的远端批注只计数，不硬塞进来', p.unmatched === 1 && p.add.length === 1 && p.add[0].text === T2, JSON.stringify({ u: p.unmatched, add: p.add.map((n) => n.text) }));
}
{
  // 短摘录 + 没有硬证据（坐标和前后文都指不上）→ 宁可不导
  const short = { block: 999999, side: 'zh', start: 0, end: 3, text: '第三章', color: 'y', comment: '', createdAt: 1, updatedAt: 1 };
  const p = run([], { notes: [short], deleted: [] });
  ok('三个字的摘录没有硬证据就不导', p.unmatched === 1 && p.add.length === 0);
}
{
  // 坐标全是错的（别的设备解析结果不一样）也能靠摘录找回来
  const wrong = { block: 999999, side: 'zh', start: 0, end: 1, text: T3, color: 'y', comment: '', createdAt: 1, updatedAt: 1 };
  const p = run([], { notes: [wrong], deleted: [] });
  const pos = at(T3);
  ok('远端坐标越界也能按摘录落回本机', p.add.length === 1 && p.add[0].block === pos.block && p.add[0].start === pos.start && p.add[0].end === pos.end);
}
{
  const p = run([], { notes: [far(T4, { side: 'en' })], deleted: [] });
  ok('英文一侧的批注落在 en 上', p.add.length === 1 && p.add[0].side === 'en' && p.add[0].block === 0);
}

// ---------------------------------------------------------------- 墓碑（删除记录）
{
  const local = mk(T1, { id: 'mine', updatedAt: 1000 });
  const p = run([local], null, [tomb(T1, { deletedAt: 2000 })]);
  ok('本机删掉的批注：同步后给出要删的 id', p.remove.length === 1 && p.remove[0] === 'mine', JSON.stringify(p.remove));
  ok('墓碑原样留着（跟着文件推上去）', p.tombstones.length === 1 && p.tombstones[0].text === T1 && p.tombstones[0].deletedAt === 2000);
  ok('返回的墓碑不带内部标记 anchored', p.tombstones.length === 1 && !('anchored' in p.tombstones[0]), JSON.stringify(p.tombstones[0]));
}
{
  const local = mk(T1, { id: 'mine', updatedAt: 5000 });
  const p = run([local], null, [tomb(T1, { deletedAt: 2000 })]);
  ok('删除之后又改过的批注留下（编辑比删除新）', p.remove.length === 0 && p.add.length === 0);
}
{
  const p = run([], { notes: [far(T1, { updatedAt: 1000 })], deleted: [tomb(T1, { deletedAt: 2000 })] });
  ok('远端先删、这台设备还没见过：直接不导入', p.add.length === 0 && p.remove.length === 0 && p.tombstones.length === 1);
}
{
  const local = mk(T1, { id: 'mine', updatedAt: 1000 });
  const p = run([local], { notes: [], deleted: [tomb(T1, { deletedAt: 2000 })] });
  ok('远端的删除记录对回本机坐标后也删得掉', p.remove.length === 1 && p.remove[0] === 'mine' && p.tombstones.length === 1 && p.tombstones[0].block === at(T1).block);
}
{
  // 两台设备各删各的，同一段话：两条记录都留着（按摘录 + 时间去重，不按坐标），批注照样删掉
  const local = mk(T1, { id: 'mine', updatedAt: 1000 });
  const p = run([local], { notes: [], deleted: [tomb(T1, { deletedAt: 3000 })] }, [tomb(T1, { deletedAt: 2000 })]);
  ok('同一条删除两边时间不同：两条都留着，批注照样删掉', p.tombstones.length === 2 && p.remove.length === 1, JSON.stringify(p.tombstones));
}
{
  // 同一段话删了两次（两处都有批注）→ 两条都留着，不合成一条
  const p = run([], { notes: [], deleted: [tomb(T1, { deletedAt: 2000 })] }, [tomb(T1, { deletedAt: 3000 })]);
  ok('删除时间不同的两条不合并（同一段话两处都删了）', p.tombstones.length === 2);
}
{
  const p = run([mk(T1, { updatedAt: 1000 })], { notes: [], deleted: [{ block: 0, side: 'zh', start: 0, end: 1, text: '这段话书里根本没有', deletedAt: 2000 }] });
  ok('对不上本机的远端墓碑原样留着（只负责继续传播），不乱删', p.tombstones.length === 1 && p.remove.length === 0, JSON.stringify(p));
}
{
  // 本机那条墓碑位置是烂的（老数据 / 手改过）：认不回来，但远端那条对得上 → 用远端那条的坐标
  const local = mk(T1, { id: 'mine', updatedAt: 1000 });
  const bad = { block: -1, side: 'zh', start: -1, end: -1, text: T1, deletedAt: 2000 };
  const p = run([local], { notes: [], deleted: [tomb(T1, { deletedAt: 2000 })] }, [bad]);
  const pos = at(T1);
  ok('位置烂掉的本机墓碑不乱删，远端那条对得上就顶上来', p.remove.length === 1 && p.tombstones.length === 1 && p.tombstones[0].block === pos.block && p.tombstones[0].start === pos.start);
}
{
  const many = [];
  for (let i = 0; i < 505; i++) many.push(tomb(T1, { deletedAt: 1000 + i }));
  const p = run([], null, many);
  const ds = p.tombstones.map((t) => t.deletedAt);
  ok('墓碑超上限：丢最老的', p.tombstones.length === nio.MAX_TOMBSTONES && p.dropped === 5 && Math.min(...ds) === 1005, JSON.stringify({ n: p.tombstones.length, dropped: p.dropped, min: Math.min(...ds) }));
}
{
  const n = mk(T1, { id: 'mine' });
  const t = nio.tombstoneOf(n, blocks, 4242);
  ok('tombstoneOf：带摘录、位置、前后文和删除时间', !!t && t.text === T1 && t.block === n.block && t.side === n.side && t.start === n.start && t.end === n.end && t.deletedAt === 4242 && typeof t.pre === 'string' && typeof t.post === 'string' && t.pre.endsWith('的') && t.post.startsWith('，'), JSON.stringify(t));
  ok('tombstoneOf：没给时间就用现在', Math.abs(nio.tombstoneOf(n, blocks).deletedAt - Date.now()) < 5000);
  ok('tombstoneOf：没有摘录的批注留不下记录', nio.tombstoneOf({ ...n, text: '' }, blocks) === null);
}

// ---------------------------------------------------------------- sameContent：只在语义变了的时候才推
const fileOf = (notes, deleted = []) => nio.buildExport(meta, blocks, notes, { fingerprint: meta.fingerprint, deleted });
{
  const a = fileOf([mk(T1, { comment: 'x', updatedAt: 1 })]);
  const b = fileOf([mk(T1, { comment: 'x', updatedAt: 1, block: 1, start: 0, end: 3 })]);
  ok('坐标 / srcId / 前后文 / 导出时间不同都算一样', nio.sameContent(a, b) === true);
  ok('顺序不同算一样', nio.sameContent(fileOf([mk(T1), mk(T2)]), fileOf([mk(T2), mk(T1)])) === true);
  ok('评论不同算不一样', nio.sameContent(a, fileOf([mk(T1, { comment: 'y', updatedAt: 1 })])) === false);
  ok('颜色不同算不一样', nio.sameContent(a, fileOf([mk(T1, { comment: 'x', color: 'g', updatedAt: 1 })])) === false);
  ok('时间戳不同算不一样', nio.sameContent(a, fileOf([mk(T1, { comment: 'x', updatedAt: 2 })])) === false);
  ok('多一条批注算不一样', nio.sameContent(a, fileOf([mk(T1, { comment: 'x', updatedAt: 1 }), mk(T2)])) === false);
  ok('多一条墓碑算不一样（纯删除也得推上去）', nio.sameContent(a, fileOf([mk(T1, { comment: 'x', updatedAt: 1 })], [tomb(T2)])) === false);
  ok('墓碑的删除时间不同算不一样', nio.sameContent(fileOf([], [tomb(T2, { deletedAt: 1 })]), fileOf([], [tomb(T2, { deletedAt: 2 })])) === false);
  ok('空对空算一样', nio.sameContent(fileOf([]), fileOf([])) === true);
}

// ---------------------------------------------------------------- buildExport / parseImport 的同步扩展
{
  const notes = [mk(T1)];
  const plain = nio.buildExport(meta, blocks, notes);
  ok('手动导出不带 deleted', !('deleted' in plain), JSON.stringify(Object.keys(plain)));
  ok('不传 opts 就现算指纹', plain.book.fingerprint === nio.bookFingerprint(blocks));
  const synced = fileOf(notes, [tomb(T2, { deletedAt: 7 })]);
  ok('同步导出带 deleted，版本号还是 1', Array.isArray(synced.deleted) && synced.deleted.length === 1 && synced.version === 1 && synced.format === 'readin-notes');
  ok('opts.fingerprint 盖掉现算的指纹（路由键要稳定）', synced.book.fingerprint === meta.fingerprint && synced.book.fingerprint !== nio.bookFingerprint(blocks));
  ok('deleted 为空数组时不写这个字段', !('deleted' in nio.buildExport(meta, blocks, notes, { deleted: [] })));
  ok('墓碑没有摘录就丢掉', !('deleted' in nio.buildExport(meta, blocks, notes, { deleted: [{ block: 0, side: 'zh', start: 0, end: 1, text: '  ', deletedAt: 1 }] })));
  const p = nio.parseImport(nio.serialize(synced));
  ok('parseImport 把 deleted 读回来', !p.error && p.file.deleted.length === 1 && p.file.deleted[0].text === T2 && p.file.deleted[0].deletedAt === 7 && p.bad === 0, JSON.stringify(p.error || p.file.deleted));
  const p2 = nio.parseImport(nio.serialize(plain));
  ok('手动导出的文件解析出来 deleted 是空的（导入路径不读它）', !p2.error && p2.file.deleted.length === 0);
  const bad = nio.parseImport(JSON.stringify({ format: 'readin-notes', version: 1, notes: [], deleted: [{ text: '' }, { text: T1 }, null, 7] }));
  ok('烂掉的墓碑静默丢掉，不计入 bad', !bad.error && bad.file.deleted.length === 1 && bad.bad === 0, JSON.stringify(bad));
}

// ---------------------------------------------------------------- 来回同步不会互相推空提交
const roundTrip = (notes, tombstones = [], remoteFile = null) => {
  const plan = nio.planSync({ notes, tombstones }, remoteFile || { notes: [], deleted: [] }, blocks);
  const now = notes.filter((n) => !plan.remove.includes(n.id)).concat(plan.add.map((n) => ({ ...n, id: 'x' + n.start, bookId: 'b1' })));
  const merged = nio.buildExport(meta, blocks, now, { fingerprint: meta.fingerprint, deleted: plan.tombstones });
  return { plan, merged, now };
};
{
  // A 有一条批注 → 推上去 → B 拉下来 → B 再同步时远端和本地语义上一样，不该再推
  const a = [mk(T1, { id: 'a1', comment: 'A 写的', updatedAt: 1000 })];
  const pushed = nio.buildExport(meta, blocks, a, { fingerprint: meta.fingerprint, deleted: [] });
  const remote = nio.parseImport(nio.serialize(pushed)).file;
  const b = roundTrip([], [], remote);
  ok('B 拉下来后不该再推（否则两台设备来回推空提交）', nio.sameContent(remote, b.merged) === true && b.plan.add.length === 1, JSON.stringify({ same: nio.sameContent(remote, b.merged) }));
  // A 自己再同步一次：也没有任何变化
  const a2 = roundTrip(a, [], remote);
  ok('A 把自己推上去的文件再同步一遍：零变化', a2.plan.add.length === 0 && a2.plan.update.length === 0 && a2.plan.remove.length === 0 && nio.sameContent(remote, a2.merged) === true);
}
{
  // A 删掉一条 → 推上去 → B 同步后也删掉 → B 再同步不该再推
  const a = [];
  const t = [tomb(T1, { deletedAt: 2000 })];
  const pushed = nio.buildExport(meta, blocks, a, { fingerprint: meta.fingerprint, deleted: t });
  const remote = nio.parseImport(nio.serialize(pushed)).file;
  const b = roundTrip([mk(T1, { id: 'b1', updatedAt: 1000 })], [], remote);
  ok('B 同步后删掉了同一条', b.plan.remove.length === 1 && b.now.length === 0);
  ok('B 这边也没有要推的（墓碑语义相同）', nio.sameContent(remote, b.merged) === true, JSON.stringify({ remote: remote.deleted, mine: b.merged.deleted }));
  // A 再同步一次：远端带着墓碑回来，A 本机也有，坐标不同但语义一样
  const a2 = roundTrip(a, t, remote);
  ok('A 再同步一次：零变化、零提交', a2.plan.add.length === 0 && a2.plan.remove.length === 0 && a2.plan.tombstones.length === 1 && nio.sameContent(remote, a2.merged) === true);
}
{
  // B 上有人重新高亮了同一段话（比删除新）→ 复活，A 同步后也拿得到
  const remote = nio.parseImport(nio.serialize(nio.buildExport(meta, blocks, [], { fingerprint: meta.fingerprint, deleted: [tomb(T1, { deletedAt: 2000 })] }))).file;
  const b = roundTrip([mk(T1, { id: 'b9', updatedAt: 9000, comment: '又画了一遍' })], [], remote);
  ok('删除之后重新高亮的那条活下来，并且要推上去', b.plan.remove.length === 0 && b.now.length === 1 && nio.sameContent(remote, b.merged) === false);
  const a = roundTrip([], [tomb(T1, { deletedAt: 2000 })], b.merged);
  ok('A 同步后也拿得到这条（远端更新）', a.plan.add.length === 1 && a.plan.add[0].comment === '又画了一遍');
}
{
  // 两台设备各加各的 → 合并后两边都有
  const a = [mk(T1, { id: 'a1', updatedAt: 1000 })];
  const b = [mk(T2, { id: 'b1', updatedAt: 1001 })];
  const fromA = nio.parseImport(nio.serialize(nio.buildExport(meta, blocks, a, { fingerprint: meta.fingerprint }))).file;
  const b2 = roundTrip(b, [], fromA);
  ok('两台设备各加各的：合起来两条都在', b2.now.length === 2 && b2.plan.add.length === 1 && b2.plan.add[0].text === T1);
  const backToA = roundTrip(a, [], b2.merged);
  ok('推回去之后 A 那边也多一条，且不再有差异', backToA.plan.add.length === 1 && backToA.plan.add[0].text === T2 && nio.sameContent(b2.merged, backToA.merged) === true);
}

console.log(fails ? `FAIL ${fails} 项没过` : 'errors: none');
process.exit(fails ? 1 : 0);
