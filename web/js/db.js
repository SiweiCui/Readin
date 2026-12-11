// IndexedDB 封装：书的元信息、转换结果（JSON）、裁剪出来的图片（Blob）
const DB_NAME = 'readin';
const DB_VER = 3;

let dbp = null;

export function openDb() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('content')) db.createObjectStore('content', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('notes')) {
        db.createObjectStore('notes', { keyPath: 'id' }).createIndex('bookId', 'bookId', { unique: false });
      }
      // 原 PDF：云同步要上传它，解析器升级后也可能靠它重新解析。没有这个 store 的老库
      // 在升级时不用补数据——老书就是没有源文件，界面会提示重新导入。
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function tx(db, names, mode) {
  return db.transaction(names, mode);
}

function done(t) {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

function reqp(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export async function putBook(meta) {
  const db = await openDb();
  const t = tx(db, ['books'], 'readwrite');
  t.objectStore('books').put(meta);
  await done(t);
}

export async function listBooks() {
  const db = await openDb();
  const all = await reqp(tx(db, ['books'], 'readonly').objectStore('books').getAll());
  return all.sort((a, b) => (b.lastRead || b.addedAt || 0) - (a.lastRead || a.addedAt || 0));
}

export async function getBook(id) {
  const db = await openDb();
  return reqp(tx(db, ['books'], 'readonly').objectStore('books').get(id));
}

export async function putContent(id, book) {
  const db = await openDb();
  const t = tx(db, ['content'], 'readwrite');
  t.objectStore('content').put({ id, book });
  await done(t);
}

export async function getContent(id) {
  const db = await openDb();
  const r = await reqp(tx(db, ['content'], 'readonly').objectStore('content').get(id));
  return r ? r.book : null;
}

export async function putImage(key, blob) {
  const db = await openDb();
  const t = tx(db, ['images'], 'readwrite');
  t.objectStore('images').put({ key, blob });
  await done(t);
}

export async function getImage(key) {
  const db = await openDb();
  const r = await reqp(tx(db, ['images'], 'readonly').objectStore('images').get(key));
  return r ? r.blob : null;
}

// ---- 原始 PDF（只给云同步和重新解析用）
export async function putFile(id, blob, info = {}) {
  const db = await openDb();
  const t = tx(db, ['files'], 'readwrite');
  t.objectStore('files').put({ id, blob, name: info.name || '', size: blob.size, savedAt: Date.now() });
  await done(t);
}

export async function getFile(id) {
  const db = await openDb();
  const r = await reqp(tx(db, ['files'], 'readonly').objectStore('files').get(id));
  return r ? r : null;
}

export async function deleteFile(id) {
  const db = await openDb();
  const t = tx(db, ['files'], 'readwrite');
  t.objectStore('files').delete(id);
  await done(t);
}

export async function deleteBook(id) {
  const db = await openDb();
  const t = tx(db, ['books', 'content', 'images', 'notes', 'files'], 'readwrite');
  t.objectStore('books').delete(id);
  t.objectStore('content').delete(id);
  t.objectStore('files').delete(id);
  const idx = t.objectStore('images').openCursor();
  await new Promise((resolve, reject) => {
    idx.onsuccess = () => {
      const c = idx.result;
      if (!c) return resolve();
      if (String(c.key).startsWith(id + ':')) c.delete();
      c.continue();
    };
    idx.onerror = () => reject(idx.error);
  });
  await new Promise((resolve, reject) => {
    const cur = t.objectStore('notes').index('bookId').openCursor(id);
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c) return resolve();
      c.delete();
      c.continue();
    };
    cur.onerror = () => reject(cur.error);
  });
  await done(t);
}

// ---- 高亮 / 评论
export async function listNotes(bookId) {
  const db = await openDb();
  const all = await reqp(tx(db, ['notes'], 'readonly').objectStore('notes').index('bookId').getAll(bookId));
  return all.sort((a, b) => a.block - b.block || a.start - b.start || a.createdAt - b.createdAt);
}

export async function putNote(n) {
  const db = await openDb();
  const t = tx(db, ['notes'], 'readwrite');
  t.objectStore('notes').put(n);
  await done(t);
}

export async function deleteNote(id) {
  const db = await openDb();
  const t = tx(db, ['notes'], 'readwrite');
  t.objectStore('notes').delete(id);
  await done(t);
}

// 导入批注时一次写一批：一个事务，要么全写进去要么全不写，不会留下半截
export async function putNotes(list) {
  if (!list || !list.length) return;
  const db = await openDb();
  const t = tx(db, ['notes'], 'readwrite');
  const s = t.objectStore('notes');
  for (const n of list) s.put(n);
  await done(t);
}

// 同步时删一批（别的设备上删掉的）：同样一个事务
export async function deleteNotes(ids) {
  if (!ids || !ids.length) return;
  const db = await openDb();
  const t = tx(db, ['notes'], 'readwrite');
  const s = t.objectStore('notes');
  for (const id of ids) s.delete(id);
  await done(t);
}
