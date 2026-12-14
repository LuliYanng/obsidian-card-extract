/*
 * 摘卡片：选中文字 → 新建一张卡片笔记。
 * 原文只在那一段末尾多一个块标记（^xxxxxx，阅读视图里看不见），
 * 卡片的属性里记下 来源: [[原文#^xxxxxx|原文]] 和摘录日期，点链接就能回到原段落看上下文。
 */
'use strict';

const obsidian = require('obsidian');

const DEFAULT_TEMPLATE = '{{content}}\n';

const DEFAULT_SETTINGS = {
  folder: '卡片',
  openMode: 'split',
  template: DEFAULT_TEMPLATE,
  sourceProp: '来源',
  dateProp: '摘录日期',
  cleanupOnDelete: true,
  // 插件自己加进原文的块标记（只清理这些，你手动加的不碰）
  createdIds: {},
  trackingInit: false,
};

const OPEN_MODES = {
  split: '右侧分栏（连续摘录时复用同一栏）',
  tab: '新标签页',
  current: '当前标签页（替换原文）',
  none: '不打开',
};

// ---------- 纯文本处理：不依赖 Obsidian，可以单独测试 ----------

const BLOCK_ID_AT_END = /\s\^([A-Za-z0-9-]+)\s*$/;
const BLOCK_ID_LINE = /^\s*\^([A-Za-z0-9-]+)\s*$/;
const HEADING = /^\s{0,3}#{1,6}(\s|$)/;
const LIST_ITEM = /^\s*([-*+]|\d{1,9}[.)])(\s|$)/;
const QUOTE = /^\s{0,3}>/;
const THEMATIC = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const isBlank = (s) => s.trim() === '';

function fenceOpen(line) {
  const m = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
  if (m) {
    if (m[1][0] === '`' && m[2].includes('`')) return null; // 一行里的 ```code```，不是代码块
    return { kind: 'code', ch: m[1][0], len: m[1].length };
  }
  const t = line.trim();
  if (t.startsWith('$$') && !(t.length > 2 && t.endsWith('$$'))) return { kind: 'math' };
  return null;
}

function fenceCloses(line, open) {
  if (open.kind === 'math') return line.trim().endsWith('$$');
  const m = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  return !!m && m[1][0] === open.ch && m[1].length >= open.len;
}

// 遇到这些行，说明上一个段落 / 列表项已经结束
function startsNewBlock(line) {
  return (
    isBlank(line) ||
    HEADING.test(line) ||
    QUOTE.test(line) ||
    THEMATIC.test(line) ||
    !!fenceOpen(line) ||
    BLOCK_ID_LINE.test(line)
  );
}

function blockEnd(lines, start) {
  let e = start;
  while (e + 1 < lines.length) {
    const next = lines[e + 1];
    if (startsNewBlock(next) || LIST_ITEM.test(next)) break;
    e++;
  }
  return e;
}

// 段落、列表项：块标记直接接在最后一行末尾
function inlineAnchor(lines, e, makeId) {
  const next = lines[e + 1];
  if (next !== undefined && BLOCK_ID_LINE.test(next)) {
    return { kind: 'block', id: next.match(BLOCK_ID_LINE)[1], insert: null };
  }
  const m = lines[e].match(BLOCK_ID_AT_END);
  if (m) return { kind: 'block', id: m[1], insert: null };
  const id = makeId();
  return { kind: 'block', id, insert: { line: e, ch: lines[e].length, text: ` ^${id}` } };
}

// 引用、callout、代码块、表格、公式：块标记要单独占一行，前面空一行
function structuredAnchor(lines, e, makeId) {
  const n = lines.length;
  let j = e + 1;
  if (j < n && isBlank(lines[j])) j++;
  if (j < n && BLOCK_ID_LINE.test(lines[j])) {
    return { kind: 'block', id: lines[j].match(BLOCK_ID_LINE)[1], insert: null };
  }
  const id = makeId();
  const tail = e + 1 < n && !isBlank(lines[e + 1]) ? '\n' : '';
  return { kind: 'block', id, insert: { line: e, ch: lines[e].length, text: `\n\n^${id}${tail}` } };
}

function tableRange(lines, L) {
  const isRow = (s) => s !== undefined && !isBlank(s) && s.includes('|');
  if (!isRow(lines[L])) return null;
  let s = L;
  let e = L;
  while (isRow(lines[s - 1])) s--;
  while (isRow(lines[e + 1])) e++;
  for (let i = s; i <= e; i++) {
    if (lines[i].includes('-') && TABLE_SEP.test(lines[i])) return [s, e];
  }
  return null;
}

function headingText(line) {
  return line
    .replace(/^\s{0,3}#{1,6}\s*/, '')
    .replace(/\s+#+\s*$/, '')
    .replace(/[#|^:\[\]\\]|%%/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 找到选区开头所在的块，返回该怎么链接到它：
 *   { kind: 'block', id, insert: {line, ch, text} | null }  —— insert 为 null 表示这段已经有块标记，直接复用
 *   { kind: 'heading', heading }
 *   { kind: 'file' }
 */
function findAnchor(lines, fromLine, makeId) {
  const n = lines.length;

  let bodyStart = 0;
  if (n > 0 && /^---\s*$/.test(lines[0])) {
    for (let i = 1; i < n; i++) {
      if (/^(---|\.\.\.)\s*$/.test(lines[i])) {
        bodyStart = i + 1;
        break;
      }
    }
  }

  const fences = [];
  let open = null;
  for (let i = bodyStart; i < n; i++) {
    if (open) {
      if (fenceCloses(lines[i], open)) {
        fences.push([open.start, i]);
        open = null;
      }
    } else {
      const o = fenceOpen(lines[i]);
      if (o) open = Object.assign(o, { start: i });
    }
  }
  if (open) fences.push([open.start, n - 1]);
  const fenceAt = (i) => fences.find(([s, e]) => s <= i && i <= e);

  let L = Math.max(fromLine, bodyStart);
  while (L < n && !fenceAt(L) && (isBlank(lines[L]) || BLOCK_ID_LINE.test(lines[L]) || THEMATIC.test(lines[L]))) L++;
  if (L >= n) return { kind: 'file' };

  const fence = fenceAt(L);
  if (fence) return structuredAnchor(lines, fence[1], makeId);

  const line = lines[L];

  if (HEADING.test(line)) {
    const heading = headingText(line);
    return heading ? { kind: 'heading', heading } : { kind: 'file' };
  }

  if (QUOTE.test(line)) {
    let e = L;
    while (e + 1 < n && QUOTE.test(lines[e + 1])) e++;
    return structuredAnchor(lines, e, makeId);
  }

  const table = tableRange(lines, L);
  if (table) return structuredAnchor(lines, table[1], makeId);

  // 列表项，包括紧跟在列表项下面的续行
  for (let i = L; i >= bodyStart; i--) {
    if (i < L && (startsNewBlock(lines[i]) || fenceAt(i))) break;
    if (LIST_ITEM.test(lines[i])) return inlineAnchor(lines, blockEnd(lines, i), makeId);
  }

  return inlineAnchor(lines, blockEnd(lines, L), makeId);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 从原文里删掉某个块标记，尽量还原成加标记之前的样子
function removeBlockId(text, id) {
  const lines = text.split('\n');
  const inline = new RegExp(`\\s+\\^${escapeRe(id)}\\s*$`);
  const own = new RegExp(`^\\s*\\^${escapeRe(id)}\\s*$`);
  let changed = false;
  for (let k = 0; k < lines.length; k++) {
    if (own.test(lines[k])) {
      lines.splice(k, 1);
      // 加标记时前面补过一个空行，删掉后会多出一个空行，收回去
      if (k > 0 && isBlank(lines[k - 1]) && (k >= lines.length || isBlank(lines[k]))) {
        lines.splice(k - 1, 1);
        k--;
      }
      k--;
      changed = true;
    } else if (inline.test(lines[k])) {
      lines[k] = lines[k].replace(inline, '');
      changed = true;
    }
  }
  return changed ? lines.join('\n') : text;
}

// 一个笔记里所有指向块的链接（正文、嵌入、属性）：[{ path, id }]
function blockRefs(cache, onlyId) {
  if (!cache) return [];
  const all = [].concat(cache.links || [], cache.embeds || [], cache.frontmatterLinks || []);
  const out = [];
  for (const ref of all) {
    if (!ref.link || !ref.link.includes('#^')) continue;
    if (onlyId && !ref.link.includes(`#^${onlyId}`)) continue;
    const { path, subpath } = obsidian.parseLinktext(ref.link);
    const m = subpath && subpath.match(/^#\^([A-Za-z0-9-]+)$/);
    if (m && (!onlyId || m[1] === onlyId)) out.push({ path, id: m[1], key: ref.key });
  }
  return out;
}

function newBlockId(text) {
  for (let i = 0; i < 100; i++) {
    const id = Math.random().toString(36).slice(2, 8);
    if (/^[a-z0-9]{6}$/.test(id) && !text.includes(`^${id}`)) return id;
  }
  return Date.now().toString(36);
}

// 复制过来的内容里去掉块标记，免得卡片里也带着 ^xxxxxx
function cleanContent(s) {
  return s
    .split('\n')
    .filter((l) => !BLOCK_ID_LINE.test(l))
    .map((l) => l.replace(BLOCK_ID_AT_END, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function sanitizeFileName(s) {
  return (s || '')
    .replace(/\.md$/i, '')
    .replace(/[\\/:*?"<>|#^\[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .trim();
}

// 默认标题：第一句话，最多 30 个字
function defaultTitle(content) {
  let first = content.split('\n').find((l) => !isBlank(l) && !fenceOpen(l)) || '';
  first = first
    .replace(/^\s*(?:>\s*|#{1,6}\s+|[-*+]\s+(?:\[.\]\s+)?|\d+[.)]\s+)*/, '')
    .replace(/^\[![^\]]*\][+-]?\s*/, '')
    .replace(/!\[\[[^\]]*\]\]/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*=~`]/g, '')
    .trim();
  const m = first.match(/^(.+?)(?:[。！？；!?;]|\.(?:\s|$))/);
  if (m && m[1].trim()) first = m[1];
  const chars = Array.from(first.trim());
  return sanitizeFileName(chars.slice(0, 30).join(''));
}

function renderTemplate(tpl, vars, moment) {
  return tpl.replace(/\{\{\s*(\w+)(?::([^}]*))?\s*\}\}/g, (all, key, fmt) => {
    const k = key.toLowerCase();
    if (k === 'date') return moment().format(fmt ? fmt.trim() : 'YYYY-MM-DD');
    if (k === 'time') return moment().format(fmt ? fmt.trim() : 'HH:mm');
    if (Object.prototype.hasOwnProperty.call(vars, k)) return vars[k];
    return all;
  });
}

function normalizeFolder(folder) {
  const f = (folder || '').trim().replace(/^\/+|\/+$/g, '');
  return f ? obsidian.normalizePath(f) : '';
}

// ---------- Obsidian 部分 ----------

class TitleModal extends obsidian.Modal {
  constructor(app, { title, folder, onSubmit }) {
    super(app);
    this.initial = title;
    this.folder = folder;
    this.onSubmit = onSubmit;
    this.busy = false;
  }

  onOpen() {
    this.titleEl.setText('摘成卡片');
    const { contentEl } = this;

    const input = contentEl.createEl('input', { type: 'text' });
    input.value = this.initial;
    input.placeholder = '卡片标题';
    input.style.width = '100%';
    this.input = input;

    contentEl.createDiv({
      cls: 'setting-item-description',
      text: `保存到：${this.folder ? this.folder + '/' : '库的根目录'}`,
    }).style.marginTop = '6px';

    const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
    buttons.createEl('button', { text: '取消' }).addEventListener('click', () => this.close());
    buttons.createEl('button', { text: '创建卡片', cls: 'mod-cta' }).addEventListener('click', () => this.submit());

    input.addEventListener('keydown', (e) => {
      // 输入法选字时按的回车不算提交
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        this.submit();
      }
    });

    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  }

  async submit() {
    if (this.busy) return;
    this.busy = true;
    try {
      if (await this.onSubmit(this.input.value)) this.close();
    } finally {
      this.busy = false;
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

class CardSettingTab extends obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();

    new obsidian.Setting(containerEl)
      .setName('卡片保存位置')
      .setDesc('新卡片放进哪个文件夹，不存在会自动建。留空就放在库的根目录。')
      .addText((t) =>
        t
          .setPlaceholder('卡片')
          .setValue(s.folder)
          .onChange(async (v) => {
            s.folder = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName('建好后在哪打开')
      .addDropdown((d) =>
        d
          .addOptions(OPEN_MODES)
          .setValue(s.openMode)
          .onChange(async (v) => {
            s.openMode = v;
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName('来源属性名')
      .setDesc('跳回原段落的链接写进卡片的这个属性。留空就不写。')
      .addText((t) =>
        t
          .setPlaceholder('来源')
          .setValue(s.sourceProp)
          .onChange(async (v) => {
            s.sourceProp = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName('日期属性名')
      .setDesc('摘录日期（YYYY-MM-DD）写进卡片的这个属性。留空就不写。')
      .addText((t) =>
        t
          .setPlaceholder('摘录日期')
          .setValue(s.dateProp)
          .onChange(async (v) => {
            s.dateProp = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName('删卡片时清理原文标记')
      .setDesc('删掉一张卡片后，如果原文里那个标记是插件加的、也没有别的笔记再链接它，就顺手删掉。')
      .addToggle((t) =>
        t.setValue(s.cleanupOnDelete).onChange(async (v) => {
          s.cleanupOnDelete = v;
          await this.plugin.saveSettings();
        })
      );

    new obsidian.Setting(containerEl)
      .setName('卡片正文模板')
      .setDesc(
        '可用占位符：{{content}} 选中的内容，{{source}} 跳回原段落的链接，{{sourceTitle}} 原文标题，' +
          '{{title}} 卡片标题，{{date}}、{{time}}，也可以写 {{date:YYYY-MM-DD HH:mm}}。' +
          '来源和日期已经写在属性里，正文一般只要 {{content}}。'
      )
      .addTextArea((ta) => {
        ta.setValue(s.template).onChange(async (v) => {
          s.template = v;
          await this.plugin.saveSettings();
        });
        ta.inputEl.rows = 8;
        ta.inputEl.style.width = '100%';
      })
      .addExtraButton((b) =>
        b
          .setIcon('rotate-ccw')
          .setTooltip('恢复默认模板')
          .onClick(async () => {
            s.template = DEFAULT_TEMPLATE;
            await this.plugin.saveSettings();
            this.display();
          })
      );
  }
}

class CardExtractPlugin extends obsidian.Plugin {
  async onload() {
    await this.loadSettings();
    this.cardLeaf = null;

    this.addCommand({
      id: 'extract-selection-to-card',
      name: '把选中内容摘成卡片',
      editorCheckCallback: (checking, editor, ctx) => {
        if (!editor.somethingSelected() || !ctx.file) return false;
        if (!checking) this.extract(editor, ctx.file);
        return true;
      },
    });

    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, editor, info) => {
        if (!editor.somethingSelected() || !info || !info.file) return;
        menu.addItem((item) =>
          item
            .setTitle('摘成卡片')
            .setIcon('file-plus')
            .onClick(() => this.extract(editor, info.file))
        );
      })
    );

    this.cleanupQueue = Promise.resolve();
    this.registerEvent(
      this.app.metadataCache.on('deleted', (file, prevCache) => {
        if (!this.settings.cleanupOnDelete) return;
        this.cleanupQueue = this.cleanupQueue
          .then(() => this.cleanupAfterDelete(file, prevCache))
          .catch((e) => console.error('[摘卡片] 清理原文标记失败', e));
      })
    );

    this.addSettingTab(new CardSettingTab(this.app, this));
    this.app.workspace.onLayoutReady(() => this.registerExistingCards());
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.settings.createdIds = Object.assign({}, this.settings.createdIds);
  }

  // 0.3 以前建的卡片没登记过标记：第一次运行时，从卡片文件夹里各卡片的来源属性补登记
  async registerExistingCards() {
    if (this.settings.trackingInit) return;
    const folder = normalizeFolder(this.settings.folder);
    const prop = (this.settings.sourceProp || '').trim();
    if (folder && prop) {
      for (const f of this.app.vault.getMarkdownFiles()) {
        if (!f.path.startsWith(folder + '/')) continue;
        for (const r of blockRefs(this.app.metadataCache.getFileCache(f))) {
          if (r.key === prop) this.settings.createdIds[r.id] = 1;
        }
      }
    }
    this.settings.trackingInit = true;
    await this.saveSettings();
  }

  // 卡片删掉后：它指向的标记如果是插件加的、而且没有别的笔记再用，就从原文里删掉
  async cleanupAfterDelete(deleted, prevCache) {
    const seen = new Set();
    for (const { path, id } of blockRefs(prevCache)) {
      if (!path || !this.settings.createdIds[id] || seen.has(id)) continue;
      seen.add(id);
      const source = this.app.metadataCache.getFirstLinkpathDest(path, deleted.path);
      if (!source || source.path === deleted.path) continue;
      if (await this.isBlockReferenced(source, id, deleted.path)) continue;

      let removed = false;
      await this.app.vault.process(source, (text) => {
        const next = removeBlockId(text, id);
        removed = next !== text;
        return next;
      });
      delete this.settings.createdIds[id];
      await this.saveSettings();
      if (removed) new obsidian.Notice(`卡片删了，已清掉「${source.basename}」里对应的标记`);
    }
  }

  async isBlockReferenced(source, id, excludePath) {
    const { metadataCache, vault } = this.app;
    for (const f of vault.getMarkdownFiles()) {
      if (f.path === excludePath) continue;
      for (const r of blockRefs(metadataCache.getFileCache(f), id)) {
        const dest = r.path ? metadataCache.getFirstLinkpathDest(r.path, f.path) : f;
        if (dest && dest.path === source.path) return true;
      }
    }
    // 白板（.canvas）里的引用不在缓存里，直接搜文本，宁可少删
    for (const f of vault.getFiles()) {
      if (f.extension !== 'canvas' || f.path === excludePath) continue;
      if ((await vault.cachedRead(f)).includes(`^${id}`)) return true;
    }
    return false;
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  extract(editor, sourceFile) {
    const content = cleanContent(editor.getSelection());
    if (!content) {
      new obsidian.Notice('先选中要摘的内容');
      return;
    }
    const fromLine = editor.getCursor('from').line;
    new TitleModal(this.app, {
      title: defaultTitle(content),
      folder: normalizeFolder(this.settings.folder),
      onSubmit: (title) => this.createCard({ editor, sourceFile, fromLine, content, title }),
    }).open();
  }

  // 返回 true 表示建好了，弹窗可以关
  async createCard({ editor, sourceFile, fromLine, content, title }) {
    title = sanitizeFileName(title);
    if (!title) {
      new obsidian.Notice('标题不能为空');
      return false;
    }
    const folder = normalizeFolder(this.settings.folder);
    const path = obsidian.normalizePath(folder ? `${folder}/${title}.md` : `${title}.md`);
    if (this.app.vault.getAbstractFileByPath(path)) {
      new obsidian.Notice(`已经有同名笔记：${path}，换个标题吧`);
      return false;
    }

    const text = editor.getValue();
    const anchor = findAnchor(text.split('\n'), fromLine, () => newBlockId(text));
    const subpath =
      anchor.kind === 'block' ? `#^${anchor.id}` : anchor.kind === 'heading' ? `#${anchor.heading}` : '';
    const link = this.app.fileManager.generateMarkdownLink(sourceFile, path, subpath, sourceFile.basename);
    const body = renderTemplate(
      this.settings.template,
      { content, source: link, sourcetitle: sourceFile.basename, title },
      obsidian.moment
    );

    // 先在原文加块标记（可以 Cmd+Z 撤销），再建卡片
    if (anchor.insert) {
      editor.replaceRange(anchor.insert.text, { line: anchor.insert.line, ch: anchor.insert.ch });
      this.settings.createdIds[anchor.id] = 1;
      await this.saveSettings();
    }

    let card;
    try {
      await this.ensureFolder(folder);
      card = await this.app.vault.create(path, body);
    } catch (e) {
      new obsidian.Notice(`卡片没建成：${e && e.message ? e.message : e}`);
      return false;
    }

    // 属性里只认 [[ ]] 链接，所以这里不管库的链接格式设置，固定写成 wikilink
    const props = {};
    const sourceProp = (this.settings.sourceProp || '').trim();
    const dateProp = (this.settings.dateProp || '').trim();
    if (sourceProp) {
      const linktext = this.app.metadataCache.fileToLinktext(sourceFile, path, true);
      props[sourceProp] = `[[${linktext}${subpath}|${sourceFile.basename}]]`;
    }
    if (dateProp) props[dateProp] = obsidian.moment().format('YYYY-MM-DD');
    if (Object.keys(props).length) {
      try {
        await this.app.fileManager.processFrontMatter(card, (fm) => Object.assign(fm, props));
      } catch (e) {
        new obsidian.Notice(`卡片建好了，但属性没写进去：${e && e.message ? e.message : e}`);
      }
    }

    await this.openCard(card, sourceFile);
    new obsidian.Notice(`已摘成卡片：${title}`);
    return true;
  }

  async ensureFolder(folder) {
    if (!folder) return;
    let cur = '';
    for (const part of folder.split('/')) {
      cur = cur ? `${cur}/${part}` : part;
      const f = this.app.vault.getAbstractFileByPath(cur);
      if (!f) await this.app.vault.createFolder(cur);
      else if (!(f instanceof obsidian.TFolder)) throw new Error(`${cur} 不是文件夹`);
    }
  }

  isLeafAlive(leaf) {
    let alive = false;
    this.app.workspace.iterateAllLeaves((l) => {
      if (l === leaf) alive = true;
    });
    return alive;
  }

  async openCard(file, sourceFile) {
    const mode = this.settings.openMode;
    if (mode === 'none') return;
    const ws = this.app.workspace;
    let leaf;
    if (mode === 'split') {
      const reusable =
        this.cardLeaf &&
        this.isLeafAlive(this.cardLeaf) &&
        !(this.cardLeaf.view && this.cardLeaf.view.file && this.cardLeaf.view.file.path === sourceFile.path);
      leaf = reusable ? this.cardLeaf : ws.getLeaf('split', 'vertical');
      this.cardLeaf = leaf;
    } else if (mode === 'tab') {
      leaf = ws.getLeaf('tab');
    } else {
      leaf = ws.getLeaf(false);
    }
    await leaf.openFile(file, { active: true });
  }
}

CardExtractPlugin.__test = {
  findAnchor,
  cleanContent,
  defaultTitle,
  sanitizeFileName,
  renderTemplate,
  newBlockId,
  removeBlockId,
};

module.exports = CardExtractPlugin;
