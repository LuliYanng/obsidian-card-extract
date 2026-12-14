const Module = require('module');
const assert = require('assert');
const path = require('path');

class Base { async saveData() {} async loadData() { return null; } }
class TFolder {}
const notices = [];
const mock = {
  Plugin: Base, Modal: Base, PluginSettingTab: Base, Setting: Base, TFolder,
  Notice: class { constructor(m) { notices.push(m); } },
  parseLinktext: (l) => { const i = l.indexOf('#'); return i < 0 ? { path: l, subpath: '' } : { path: l.slice(0, i), subpath: l.slice(i) }; },
  normalizePath: (p) => p.replace(/\/+/g, '/').replace(/^\/|\/$/g, ''),
  moment: () => ({ format: (f) => (f === 'HH:mm' ? '10:30' : f === 'YYYY-MM-DD' ? '2026-12-14' : `[${f}]`) }),
};
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'obsidian') return mock;
  return origLoad.call(this, req, ...rest);
};

const Plugin = require(path.resolve(process.argv[2] || path.join(__dirname, '..'), 'main.js'));
const { findAnchor, cleanContent, defaultTitle, renderTemplate } = Plugin.__test;

const mk = () => 'abc123';
const fa = (text, line) => findAnchor(text.split('\n'), line, mk);
let pass = 0;
function t(name, fn) { fn(); pass++; console.log('ok -', name); }

// ---- 定位 ----
t('段落：插在段末行', () => {
  const doc = '# 标题\n\n第一段第一行\n第一段第二行\n\n第二段';
  assert.deepStrictEqual(fa(doc, 2).insert, { line: 3, ch: 6, text: ' ^abc123' });
  assert.deepStrictEqual(fa(doc, 3).insert, { line: 3, ch: 6, text: ' ^abc123' });
  assert.deepStrictEqual(fa(doc, 5).insert, { line: 5, ch: 3, text: ' ^abc123' });
});
t('已有块标记就复用', () => {
  const a = fa('第一行\n结尾 ^old-1\n\n别的', 0);
  assert.deepStrictEqual(a, { kind: 'block', id: 'old-1', insert: null });
  const b = fa('段落\n^xyz789\n\n下面', 0);
  assert.deepStrictEqual(b, { kind: 'block', id: 'xyz789', insert: null });
});
t('列表项：只标那一项', () => {
  const doc = '- a\n- b\n  - c\n- d';
  assert.strictEqual(fa(doc, 1).insert.line, 1);
  assert.strictEqual(fa(doc, 2).insert.line, 2);
  const lazy = '- 列表项\n续行文字\n- 下一项';
  assert.strictEqual(fa(lazy, 1).insert.line, 1);
  assert.strictEqual(fa(lazy, 0).insert.line, 1);
});
t('段落后面紧跟列表', () => {
  assert.strictEqual(fa('段落\n- 列表', 0).insert.line, 0);
});
t('代码块：标记另起一行', () => {
  const doc = 'para\n\n```js\ncode\n```\nafter';
  assert.deepStrictEqual(fa(doc, 3).insert, { line: 4, ch: 3, text: '\n\n^abc123\n' });
});
t('表格', () => {
  const doc = '| a | b |\n|---|---|\n| 1 | 2 |\n\npara';
  assert.deepStrictEqual(fa(doc, 2).insert, { line: 2, ch: 9, text: '\n\n^abc123' });
  const reuse = '| a | b |\n|---|---|\n| 1 | 2 |\n\n^tbl1\n\npara';
  assert.deepStrictEqual(fa(reuse, 0), { kind: 'block', id: 'tbl1', insert: null });
});
t('引用 / callout', () => {
  const doc = '> [!note]\n> 内容\n\n下一段';
  assert.deepStrictEqual(fa(doc, 1).insert, { line: 1, ch: 4, text: '\n\n^abc123' });
});
t('标题用标题链接', () => {
  assert.deepStrictEqual(fa('## 第二章: 开始 ##\n正文', 0), { kind: 'heading', heading: '第二章 开始' });
});
t('frontmatter 和空行跳过', () => {
  const doc = '---\ntitle: x\n---\n\n正文';
  assert.strictEqual(fa(doc, 0).insert.line, 4);
  assert.strictEqual(fa('a\n\n\n\n正文', 1).insert.line, 4);
});
t('公式块', () => {
  assert.strictEqual(fa('$$\nx\n$$\n', 1).insert.line, 2);
});
t('一行里的 ``` 不是代码块', () => {
  assert.strictEqual(fa('用 ```code``` 写\n下一行', 0).insert.line, 1);
});
t('全是空的', () => {
  assert.deepStrictEqual(fa('\n\n', 0), { kind: 'file' });
});

// ---- 内容 / 标题 / 模板 ----
t('去掉复制内容里的块标记', () => {
  assert.strictEqual(cleanContent('第一段 ^abc123\n\n^tbl1\n\n第二段\n'), '第一段\n\n第二段');
});
t('默认标题取第一句', () => {
  assert.strictEqual(defaultTitle('复利的本质是时间。它需要耐心'), '复利的本质是时间');
  assert.strictEqual(defaultTitle('- **重点**：看[[原则|这里]]的说明'), '重点：看这里的说明');
  assert.strictEqual(defaultTitle('> [!tip] 小技巧\n内容'), '小技巧');
  assert.strictEqual(Array.from(defaultTitle('一'.repeat(50))).length, 30);
  assert.strictEqual(defaultTitle('a/b: c?'), 'a b c');
});
t('模板', () => {
  const out = renderTemplate('{{content}}|{{source}}|{{sourceTitle}}|{{date}}|{{date:YYYY}}|{{unknown}}',
    { content: '有 $& 和 {{x}}', source: 'L', sourcetitle: 'S', title: 'T' }, mock.moment);
  assert.strictEqual(out, '有 $& 和 {{x}}|L|S|2026-12-14|[YYYY]|{{unknown}}');
});

// ---- 完整流程 ----
function mockEditor(text) {
  let lines = text.split('\n');
  return {
    getValue: () => lines.join('\n'),
    replaceRange(t, pos) {
      const v = lines.join('\n');
      const off = lines.slice(0, pos.line).reduce((a, l) => a + l.length + 1, 0) + pos.ch;
      lines = (v.slice(0, off) + t + v.slice(off)).split('\n');
    },
  };
}
function mockApp() {
  const files = new Map();
  return {
    files,
    vault: {
      getAbstractFileByPath: (p) => files.get(p) || null,
      createFolder: async (p) => files.set(p, new TFolder()),
      create: async (p, data) => { const f = { path: p, data }; files.set(p, f); return f; },
    },
    metadataCache: { fileToLinktext: (file) => file.basename },
    fileManager: {
      generateMarkdownLink: (file, src, sub, alias) => `[[${file.basename}${sub}|${alias}]]`,
      processFrontMatter: async (file, fn) => {
        const fm = {}; fn(fm);
        const yaml = Object.entries(fm).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n');
        file.data = `---\n${yaml}\n---\n${file.data}`;
      },
    },
  };
}

(async () => {
  const p = new Plugin();
  p.app = mockApp();
  p.settings = { folder: '卡片/读书', openMode: 'none', template: '{{content}}\n', sourceProp: '来源', dateProp: '摘录日期', createdIds: {} };
  const src = { basename: '一篇长文', path: '剪藏/一篇长文.md' };
  const doc = '# 一篇长文\n\n复利的本质是时间。\n它需要耐心。\n\n- 要点一\n- 要点二';
  const ed = mockEditor(doc);

  const ok = await p.createCard({ editor: ed, sourceFile: src, fromLine: 3, content: '它需要耐心。', title: '耐心' });
  assert.strictEqual(ok, true);
  const card = p.app.files.get('卡片/读书/耐心.md');
  const id = ed.getValue().match(/它需要耐心。 \^([a-z0-9]{6})$/m)[1];
  assert.strictEqual(card.data, `---\n来源: "[[一篇长文#^${id}|一篇长文]]"\n摘录日期: "2026-12-14"\n---\n它需要耐心。\n`);
  assert.ok(p.app.files.get('卡片') instanceof TFolder && p.app.files.get('卡片/读书') instanceof TFolder);

  // 同一段再摘：复用同一个标记，原文不再变
  const before = ed.getValue();
  await p.createCard({ editor: ed, sourceFile: src, fromLine: 2, content: '复利的本质是时间。', title: '复利' });
  assert.strictEqual(ed.getValue(), before);
  assert.ok(p.app.files.get('卡片/读书/复利.md').data.includes(`#^${id}|`));

  // 两个属性名都留空：不写属性
  p.settings.sourceProp = ''; p.settings.dateProp = '';
  await p.createCard({ editor: ed, sourceFile: src, fromLine: 2, content: '无属性', title: '无属性' });
  assert.strictEqual(p.app.files.get('卡片/读书/无属性.md').data, '无属性\n');
  p.settings.sourceProp = '来源'; p.settings.dateProp = '摘录日期';

  // 同名：不建、原文不动
  const n0 = notices.length;
  assert.strictEqual(await p.createCard({ editor: ed, sourceFile: src, fromLine: 6, content: '要点二', title: '复利' }), false);
  assert.strictEqual(ed.getValue(), before);
  assert.ok(notices.length > n0);

  // 列表项
  await p.createCard({ editor: ed, sourceFile: src, fromLine: 6, content: '要点二', title: '要点二' });
  assert.match(ed.getValue(), /- 要点二 \^[a-z0-9]{6}$/);
  assert.match(ed.getValue(), /- 要点一\n/);

  assert.strictEqual(Object.keys(p.settings.createdIds).length, 2); // 复用的标记不重复登记
  console.log('ok - 完整流程');
  await deletionTests();
  console.log(`\nall passed (${pass} + flow)\n--- 原文最终样子 ---\n${ed.getValue()}`);
})().catch((e) => { console.error(e); process.exit(1); });

const { removeBlockId } = Plugin.__test;
t('删标记：段尾', () => {
  assert.strictEqual(removeBlockId('a\n段落 ^abc123\n\nb', 'abc123'), 'a\n段落\n\nb');
});
t('删标记：单独一行（表格后，下面紧跟正文）', () => {
  // 加标记时是 "\n\n^id\n"，删掉后多一个空行，收回去
  assert.strictEqual(removeBlockId('| a |\n|---|\n\n^abc123\n\n下一段', 'abc123'), '| a |\n|---|\n\n下一段');
});
t('删标记：单独一行在文末', () => {
  assert.strictEqual(removeBlockId('```\nx\n```\n\n^abc123\n', 'abc123'), '```\nx\n```\n');
});
t('删标记：不误删相似的', () => {
  const doc = '一 ^abc1234\n二 x^abc123\n三 ^abc123x';
  assert.strictEqual(removeBlockId(doc, 'abc123'), doc);
});

async function deletionTests() {
  const files = new Map();
  const add = (path, data, cache) => {
    const ext = path.split('.').pop();
    const f = { path, basename: path.split('/').pop().replace(/\.\w+$/, ''), extension: ext, data, cache };
    files.set(path, f); return f;
  };
  const fm = (id, key = '来源') => ({ frontmatterLinks: [{ key, link: `文章#^${id}` }] });
  const src = add('剪藏/文章.md', '段落一 ^aaa111\n\n段落二 ^bbb222\n\n| a |\n|---|\n\n^ccc333\n\n尾段 ^usr001\n\n再一段 ^ddd444', {});
  const c1 = add('卡片/c1.md', '', fm('aaa111'));
  const c2 = add('卡片/c2.md', '', fm('bbb222'));
  const c3 = add('卡片/c3.md', '', { links: [{ link: '文章#^bbb222' }] });
  const c4 = add('卡片/c4.md', '', fm('ccc333'));
  const c5 = add('卡片/c5.md', '', fm('usr001'));
  const c6 = add('卡片/c6.md', '', fm('ddd444'));
  add('白板.canvas', '{"nodes":[{"file":"剪藏/文章.md","subpath":"#^ddd444"}]}', null);

  const app = {
    vault: {
      getMarkdownFiles: () => [...files.values()].filter((f) => f.extension === 'md'),
      getFiles: () => [...files.values()],
      cachedRead: async (f) => f.data,
      process: async (f, fn) => { f.data = fn(f.data); },
    },
    metadataCache: {
      getFileCache: (f) => f.cache,
      getFirstLinkpathDest: (lp) => [...files.values()].find((f) => f.basename === lp && f.extension === 'md') || null,
    },
  };
  const p = new Plugin();
  p.app = app;
  p.settings = { folder: '卡片', sourceProp: '来源', cleanupOnDelete: true, createdIds: {}, trackingInit: false };

  // 旧卡片补登记：卡片文件夹里 来源 属性指向的标记都登记上（c3 的链接在正文里，不算）
  await p.registerExistingCards();
  assert.deepStrictEqual(Object.keys(p.settings.createdIds).sort(), ['aaa111', 'bbb222', 'ccc333', 'ddd444', 'usr001']);
  delete p.settings.createdIds.usr001; // 假装 usr001 是用户自己手动加的
  console.log('ok - 旧卡片补登记');

  const del = async (f) => { files.delete(f.path); await p.cleanupAfterDelete(f, f.cache); };

  await del(c1);
  assert.ok(src.data.startsWith('段落一\n\n段落二 ^bbb222'));
  assert.ok(!p.settings.createdIds.aaa111);
  console.log('ok - 删卡片：清掉段尾标记');

  await del(c2);
  assert.ok(src.data.includes('段落二 ^bbb222'), '还有 c3 在用，不能删');
  await del(c3);
  assert.ok(src.data.includes('段落二\n'), 'c3 也删了，才删');
  console.log('ok - 两张卡片共用一个标记：都删了才清');

  await del(c4);
  assert.ok(src.data.includes('|---|\n\n尾段'), JSON.stringify(src.data));
  console.log('ok - 删卡片：清掉单独一行的标记');

  await del(c5);
  assert.ok(src.data.includes('尾段 ^usr001'));
  console.log('ok - 不是插件加的标记不动');

  await del(c6);
  assert.ok(src.data.includes('再一段 ^ddd444'));
  console.log('ok - 白板里还在用的标记不动');

  p.settings.createdIds.zzz999 = 1;
  await p.cleanupAfterDelete({ path: 'x.md' }, null); // 没有缓存也不报错
  console.log(`\n--- 原文最终样子 ---\n${src.data}`);
}
