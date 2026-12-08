const {
  ItemView,
  MarkdownRenderChild,
  MarkdownView,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  editorInfoField,
  setIcon,
} = require("obsidian");
const { Decoration, EditorView, ViewPlugin } = require("@codemirror/view");

const VIEW_TYPE_MIXED_OUTLINE = "mixed-outline-view";
const MAX_LIST_KEYWORD_LENGTH = 500;
const LIST_KEYWORD_PRESETS = [
  {
    id: "original",
    name: "Original seven colors / 初版七色",
    colors: ["#b84f34", "#237f70", "#805db2", "#276db2", "#9a640d", "#b34778", "#647323"],
  },
  {
    id: "macaron",
    name: "Cool Macaron / 冷调马卡龙",
    colors: ["#9bc7ee", "#96d9ca", "#c2b3ef", "#8fcdd9", "#a9b8ec", "#a9d8b8", "#d0b8e4"],
  },
  {
    id: "morandi",
    name: "Cool Morandi / 冷调莫兰迪",
    colors: ["#6f8ea8", "#648e82", "#9084a5", "#5d929f", "#737faa", "#829786", "#a088a1"],
  },
];
const keywordSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

const DEFAULT_SETTINGS = {
  showHeadings: true,
  showOrderedLists: true,
  highlightListKeywords: true,
  highlightListKeywordsInNote: false,
  ignoreListKeywordFormattingSpaces: true,
  maxListKeywordLength: 100,
  listKeywordColors: LIST_KEYWORD_PRESETS[0].colors,
  listKeywordPreset: "",
  listKeywordCustomPresets: {},
  stripMarkdownFormatting: true,
  maxItemLength: 160,
  openOnStartup: false,
  outlineMode: "remember",
};

class MixedOutlinePlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.currentFile = null;
    this.pendingEditorText = null;
    this.refreshTimer = null;
    this.scrollTimer = null;
    this.scrollSourceEl = null;
    this.scrollHandler = null;
    this.activeScrollPath = null;
    this.scrollSyncVersion = 0;
    this.suppressScrollSyncUntil = 0;
    this.cursorSyncRequest = 0;
    this.readingSections = new WeakMap();
    this.readingRoot = null;
    this.readingDocument = null;
    this.readingHandler = null;
    this.noteKeywordEditorExtensions = [];
    this.readingKeywordCleanups = new Set();
    this.readingKeywordSource = null;

    this.registerMarkdownPostProcessor((element, context) => {
      // Section boundaries belong to the document; list data-line offsets belong
      // to that section. Keep the context to resolve fresh bounds after rerenders.
      this.readingSections.set(element, {
        context, sourcePath: context.sourcePath,
        file: this.app.vault.getAbstractFileByPath?.(context.sourcePath),
      });
      if (this.colorsKeywordsInNote()) this.colorReadingKeywords(element, context);
    });

    if (this.colorsKeywordsInNote()) {
      this.noteKeywordEditorExtensions.push(createNoteKeywordEditorExtension(this.settings));
    }
    this.registerEditorExtension(this.noteKeywordEditorExtensions);

    this.registerEditorExtension(EditorView.updateListener.of((update) => {
      if (!update.view.hasFocus ||
          !(update.selectionSet || update.docChanged || update.focusChanged)) {
        return;
      }
      const info = update.state.field(editorInfoField, false);
      const view = info instanceof MarkdownView ? info : info?.view;
      if (view instanceof MarkdownView) {
        const line = update.state.doc.lineAt(update.state.selection.main.head).number - 1;
        this.scheduleCursorSync(view, line);
      }
    }));

    this.registerView(
      VIEW_TYPE_MIXED_OUTLINE,
      (leaf) => new MixedOutlineView(leaf, this)
    );

    const ribbonButton = this.addRibbonIcon("list-tree", "Open Mixed Outline", () => {
      this.activateView(true);
    });
    ribbonButton.addClass("mixed-outline-ribbon-button");

    this.addCommand({
      id: "open-mixed-outline",
      name: "Open mixed outline",
      callback: () => this.activateView(),
    });

    this.addCommand({
      id: "refresh-mixed-outline",
      name: "Refresh mixed outline",
      callback: () => this.refreshViews(),
    });

    this.addCommand({
      id: "jump-to-start",
      name: "Jump to start / 滚动到顶部",
      callback: () => this.jumpToStart(),
    });

    this.addCommand({
      id: "jump-to-end",
      name: "Jump to end / 跳转到最后（滚动到底部）",
      callback: () => this.jumpToEnd(),
    });

    this.addCommand({
      id: "toggle-auto-sync-to-scroll",
      name: "Toggle scroll following / 切换滚动跟随",
      callback: () => this.toggleAutoSyncToScroll(),
    });

    this.addSettingTab(new MixedOutlineSettingTab(this.app, this));

    this.registerEvent(
      this.app.workspace.on("editor-change", (editor, view) => {
        if (!(view instanceof MarkdownView) || !view.file) {
          return;
        }

        this.currentFile = view.file;
        this.pendingEditorText = editor.getValue();
        this.scheduleRefresh();
        this.scheduleScrollSync();
      })
    );

    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (isMarkdownFile(file)) {
          this.currentFile = file;
          this.pendingEditorText = null;
          this.scheduleRefresh();
          this.syncScrollListener();
        }
      })
    );

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        const view = leaf?.view;
        if (!(view instanceof MarkdownView) || !view.file) {
          return;
        }

        this.currentFile = view.file;
        this.pendingEditorText = view.editor.getValue();
        this.scheduleRefresh();
        this.syncScrollListener();
        this.scheduleCursorSync(view);
      })
    );

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (!isMarkdownFile(file) || file.path !== this.currentFile?.path) {
          return;
        }

        this.pendingEditorText = null;
        this.scheduleRefresh();
      })
    );

    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        this.syncScrollListener();
      })
    );

    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      this.cursorSyncRequest += 1;
      this.syncReadingListener();
      this.updateFoldViews(oldPath, file.path);
      const paths = Object.keys(this.foldStateByFile).filter(path => path === oldPath || path.startsWith(`${oldPath}/`));
      if (paths.length === 0) return;
      for (const path of paths) {
        this.foldStateByFile[file.path + path.slice(oldPath.length)] = this.foldStateByFile[path];
        delete this.foldStateByFile[path];
      }
      this.persistData().catch(error => console.error("Mixed Outline: could not move fold state", error));
    }));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      this.updateFoldViews(file.path, null);
      const paths = Object.keys(this.foldStateByFile).filter(path => path === file.path || path.startsWith(`${file.path}/`));
      if (paths.length === 0) return;
      for (const path of paths) delete this.foldStateByFile[path];
      this.persistData().catch(error => console.error("Mixed Outline: could not remove fold state", error));
    }));

    this.app.workspace.onLayoutReady(() => {
      this.captureCurrentMarkdownFile();
      this.syncScrollListener();
      if (this.colorsKeywordsInNote()) this.rerenderKeywordPreviews();
      if (this.settings.openOnStartup) {
        this.activateView(false);
      } else {
        this.refreshViews();
      }
    });
  }

  onunload() {
    this.cursorSyncRequest += 1;
    if (this.refreshTimer) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }

    if (this.scrollTimer) {
      window.clearTimeout(this.scrollTimer);
      this.scrollTimer = null;
    }

    this.detachScrollListener();
    this.detachReadingListener();
    this.clearReadingKeywords();
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_MIXED_OUTLINE);
  }

  async loadSettings() {
    const data = await this.loadData() ?? {};
    const { foldStateByFile, outlineBehavior, autoSyncToCursor, autoSyncToScroll, ...settings } = data;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, settings);
    if (typeof settings.highlightListKeywords !== "boolean") {
      this.settings.highlightListKeywords = DEFAULT_SETTINGS.highlightListKeywords;
    }
    if (typeof settings.highlightListKeywordsInNote !== "boolean") {
      this.settings.highlightListKeywordsInNote = DEFAULT_SETTINGS.highlightListKeywordsInNote;
    }
    if (typeof settings.ignoreListKeywordFormattingSpaces !== "boolean") {
      this.settings.ignoreListKeywordFormattingSpaces = DEFAULT_SETTINGS.ignoreListKeywordFormattingSpaces;
    }
    if (!isValidListKeywordLength(settings.maxListKeywordLength)) {
      this.settings.maxListKeywordLength = DEFAULT_SETTINGS.maxListKeywordLength;
    }
    const savedColors = Array.isArray(settings.listKeywordColors) ? settings.listKeywordColors : [];
    this.settings.listKeywordColors = DEFAULT_SETTINGS.listKeywordColors.map((fallback, index) => {
      const color = savedColors[index];
      return isListKeywordColor(color) ? color : fallback;
    });
    const customPresets = settings.listKeywordCustomPresets;
    const customEntries = customPresets && typeof customPresets === "object" && !Array.isArray(customPresets)
      ? Object.entries(customPresets) : [];
    this.settings.listKeywordCustomPresets = Object.fromEntries(customEntries.filter(([name, colors]) =>
      name.trim() && Array.isArray(colors) && colors.length === DEFAULT_SETTINGS.listKeywordColors.length &&
      colors.every(isListKeywordColor)
    ));
    if (typeof settings.listKeywordPreset !== "string") {
      this.settings.listKeywordPreset = DEFAULT_SETTINGS.listKeywordPreset;
    }
    if (!["remember", "cursor", "scroll", "both"].includes(settings.outlineMode)) {
      // Preserve existing follow preferences; new installs start in remember mode.
      const hasLegacyMode = ["outlineBehavior", "autoSyncToCursor", "autoSyncToScroll"]
        .some(key => Object.prototype.hasOwnProperty.call(data, key));
      const cursor = typeof autoSyncToCursor === "boolean" ? autoSyncToCursor : true;
      const scroll = typeof autoSyncToScroll === "boolean" ? autoSyncToScroll : false;
      this.settings.outlineMode = !hasLegacyMode || outlineBehavior === "remember"
        ? "remember" : cursor ? (scroll ? "both" : "cursor") : (scroll ? "scroll" : "remember");
    }
    this.foldStateByFile = Object.create(null);
    if (foldStateByFile && typeof foldStateByFile === "object" && !Array.isArray(foldStateByFile)) {
      for (const [filePath, states] of Object.entries(foldStateByFile)) {
        if (!states || typeof states !== "object" || Array.isArray(states)) continue;
        this.foldStateByFile[filePath] = Object.fromEntries(
          Object.entries(states).filter(([, collapsed]) => typeof collapsed === "boolean")
        );
      }
    }
  }

  isFollowingOutline() {
    return this.settings.outlineMode !== "remember";
  }

  followsCursor() {
    return ["cursor", "both"].includes(this.settings.outlineMode);
  }

  followsScroll() {
    return ["scroll", "both"].includes(this.settings.outlineMode);
  }

  persistData() {
    // Serialize snapshots so a slow earlier write cannot overwrite a newer fold.
    const data = JSON.parse(JSON.stringify({ ...this.settings, foldStateByFile: this.foldStateByFile }));
    this.dataSavePromise = (this.dataSavePromise ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.saveData(data));
    return this.dataSavePromise;
  }

  rememberFoldState(filePath, nodes, collapsed) {
    // Keep preferences for nodes temporarily hidden by display settings.
    const states = Object.assign(Object.create(null), this.foldStateByFile[filePath]);
    for (const node of nodes) {
      if (node.children.length > 0) states[node.foldKey] = collapsed.has(node.id);
    }
    this.foldStateByFile[filePath] = states;
    return this.persistData().catch(error => {
      console.error("Mixed Outline: could not save fold state", error);
      new Notice("Mixed Outline: could not save outline folding. Please try again.");
    });
  }

  updateFoldViews(oldPath, newPath) {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_MIXED_OUTLINE)) {
      const view = leaf.view;
      const path = view?.lastRenderedFilePath;
      if (!(view instanceof MixedOutlineView) ||
          !(path === oldPath || path?.startsWith(`${oldPath}/`))) continue;
      view.renderVersion += 1;
      if (newPath === null) {
        view.lastRenderedFilePath = null;
        view.lastNodes = [];
        view.collapsed.clear();
        view.activeNodeId = null;
      } else {
        view.lastRenderedFilePath = newPath + path.slice(oldPath.length);
        for (const node of view.lastNodes) {
          const previousId = node.id;
          node.filePath = view.lastRenderedFilePath;
          node.id = makeNodeId(node.filePath, node.type, node.line);
          if (view.collapsed.delete(previousId)) view.collapsed.add(node.id);
          if (view.activeNodeId === previousId) view.activeNodeId = node.id;
        }
      }
    }
    this.scheduleRefresh();
  }

  async saveSettings() {
    this.cursorSyncRequest += 1;
    this.activeScrollPath = null;
    if (this.scrollTimer) {
      window.clearTimeout(this.scrollTimer);
      this.scrollTimer = null;
    }
    this.detachScrollListener();
    this.detachReadingListener();
    this.suppressScrollSyncUntil = 0;
    await this.persistData();
    this.syncScrollListener();
    this.scheduleCursorSync(this.getCurrentMarkdownView());
    await this.refreshViews();
  }

  colorsKeywordsInNote() {
    return this.settings.highlightListKeywords && this.settings.highlightListKeywordsInNote;
  }

  async saveKeywordSettings() {
    if (this.colorsKeywordsInNote() || this.noteKeywordEditorExtensions.length > 0) {
      this.noteKeywordEditorExtensions.length = 0;
      if (this.colorsKeywordsInNote()) {
        this.noteKeywordEditorExtensions.push(createNoteKeywordEditorExtension(this.settings));
      }
      this.app.workspace.updateOptions();
      this.clearReadingKeywords();
      if (this.colorsKeywordsInNote()) this.rerenderKeywordPreviews();
    }
    await this.persistData();
    await this.refreshViews();
  }

  rerenderKeywordPreviews() {
    for (const { view } of this.app.workspace.getLeavesOfType("markdown")) {
      view.previewMode?.rerender(true);
    }
  }

  clearReadingKeywords() {
    for (const clear of this.readingKeywordCleanups) clear();
    this.readingKeywordSource = null;
  }

  colorReadingKeywords(element, context) {
    const items = element.querySelectorAll("ol > li[data-line]");
    if (items.length === 0) return;
    const info = context.getSectionInfo(element);
    if (!info || typeof info.text !== "string") return;
    if (this.readingKeywordSource?.text !== info.text) {
      this.readingKeywordSource = { text: info.text, items: getNoteListItems(info.text, this.settings) };
    }

    const marks = [];
    for (const item of items) {
      const offset = item.getAttribute("data-line");
      if (!/^\d+$/.test(offset ?? "")) continue;
      const line = info.lineStart + Number(offset);
      if (line > info.lineEnd) continue;
      const entry = this.readingKeywordSource.items.get(line);
      if (!entry) continue;
      const keyword = getListKeyword(entry.title, this.settings);
      if (keyword) marks.push(...markReadingKeyword(item, keyword, getListKeywordColor(entry, this.settings)));
    }

    if (marks.length > 0) {
      const clear = () => {
        for (const mark of marks) mark.replaceWith(...mark.childNodes);
        this.readingKeywordCleanups.delete(clear);
      };
      const child = new MarkdownRenderChild(element);
      child.register(clear);
      this.readingKeywordCleanups.add(clear);
      context.addChild(child);
    }
  }

  async toggleAutoSyncToScroll() {
    const nextMode = { remember: "scroll", scroll: "remember", cursor: "both", both: "cursor" };
    this.settings.outlineMode = nextMode[this.settings.outlineMode];
    await this.saveSettings();
    const tab = this.app.setting?.activeTab;
    if (tab?.plugin === this) tab.display();
    new Notice(
      `Mixed Outline: auto sync to scroll ${
        this.followsScroll() ? "enabled" : "disabled"
      }`
    );
  }

  captureCurrentMarkdownFile() {
    const view = this.getCurrentMarkdownView();
    if (!view?.file) {
      return;
    }

    this.currentFile = view.file;
    this.pendingEditorText = view.editor.getValue();
  }

  getCurrentMarkdownView() {
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView?.file) {
      return activeView;
    }

    const markdownLeaves = this.app.workspace.getLeavesOfType("markdown");
    const matchingLeaf = markdownLeaves.find((leaf) => {
      const view = leaf.view;
      return (
        view instanceof MarkdownView &&
        view.file?.path === this.currentFile?.path
      );
    });

    if (matchingLeaf?.view instanceof MarkdownView) {
      return matchingLeaf.view;
    }

    const firstMarkdownLeaf = markdownLeaves.find(
      (leaf) => leaf.view instanceof MarkdownView && leaf.view.file
    );

    return firstMarkdownLeaf?.view ?? null;
  }

  async getOutlineSource() {
    const view = this.getCurrentMarkdownView();
    if (view?.file) {
      this.currentFile = view.file;
      this.pendingEditorText = view.editor.getValue();
      return {
        file: view.file,
        source: this.pendingEditorText,
      };
    }

    if (this.currentFile) {
      return {
        file: this.currentFile,
        source: await this.app.vault.cachedRead(this.currentFile),
      };
    }

    return {
      file: null,
      source: "",
    };
  }

  scheduleRefresh(delay = 80) {
    if (this.refreshTimer) {
      window.clearTimeout(this.refreshTimer);
    }

    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      this.refreshViews();
    }, delay);
  }

  scheduleCursorSync(view, line = view?.editor?.getCursor?.().line) {
    if (!this.followsCursor() || !Number.isFinite(line)) return;
    const request = ++this.cursorSyncRequest;
    // Finish the CodeMirror update first, without waiting for a debounce timer.
    Promise.resolve().then(() => {
      if (request !== this.cursorSyncRequest || !this.followsCursor() ||
          !(view instanceof MarkdownView) || !view.file ||
          view.getMode() !== "source" ||
          this.app.workspace.getActiveViewOfType(MarkdownView) !== view) return;
      if (this.scrollTimer) {
        window.clearTimeout(this.scrollTimer);
        this.scrollTimer = null;
      }
      // Cursor movement can scroll the editor. Keep that scroll from replacing
      // the selected line with the first visible line.
      this.suppressScrollSync(200);
      this.currentFile = view.file;
      this.pendingEditorText = view.editor.getValue();
      this.activeScrollPath = { filePath: view.file.path, line, source: "cursor" };
      this.scrollSyncVersion += 1;
      return this.refreshViews();
    }).catch(error => console.error("Mixed Outline: cursor sync failed", error));
  }

  getReadingRoot(view) {
    return view.previewMode?.containerEl ?? view.contentEl?.querySelector?.(".markdown-preview-view");
  }

  getReadingLine(view, target) {
    if (view.getMode?.() !== "preview" || !view.file) return null;
    const root = this.getReadingRoot(view);
    const element = target?.nodeType === 1 ? target : target?.parentElement;
    if (!element || !root?.contains(element) || element.isConnected === false ||
        element.closest?.(".markdown-embed, .internal-embed")) return null;
    let section = element;
    while (section && root.contains(section)) {
      const record = this.readingSections.get(section);
      if (record) {
        if ((record.file?.path ?? record.sourcePath) !== view.file.path ||
            (record.file && record.file !== view.file)) return null;
        let info;
        try { info = record.context.getSectionInfo(section); } catch { return null; }
        if (!Number.isInteger(info?.lineStart) || info.lineStart < 0 ||
            !Number.isInteger(info.lineEnd) || info.lineEnd < info.lineStart) return null;
        const item = element.closest?.("li[data-line]");
        if (item && section.contains(item)) {
          const offset = item.getAttribute("data-line");
          if (!/^\d+$/.test(offset ?? "")) return null;
          const line = info.lineStart + Number(offset);
          return Number.isSafeInteger(line) && line <= info.lineEnd ? line : null;
        }
        return info.lineStart;
      }
      if (section === root) break;
      section = section.parentElement;
    }
    return null;
  }

  scheduleReadingSync(view, line) {
    if (!this.followsCursor() || !Number.isInteger(line) || line < 0 || !view?.file) return;
    const filePath = view.file.path;
    const request = ++this.cursorSyncRequest;
    Promise.resolve().then(() => {
      if (request !== this.cursorSyncRequest || !this.followsCursor() ||
          !(view instanceof MarkdownView) || view.getMode() !== "preview" ||
          view.file?.path !== filePath || this.getCurrentMarkdownView() !== view ||
          (this.app.vault.getAbstractFileByPath &&
           this.app.vault.getAbstractFileByPath(filePath) !== view.file)) return;
      if (this.scrollTimer) {
        window.clearTimeout(this.scrollTimer);
        this.scrollTimer = null;
      }
      this.suppressScrollSync(200);
      this.currentFile = view.file;
      this.pendingEditorText = null;
      this.activeScrollPath = { filePath, line, source: "cursor" };
      this.scrollSyncVersion += 1;
      return this.refreshViews();
    }).catch(error => console.error("Mixed Outline: reading selection sync failed", error));
  }

  syncReadingListener() {
    this.detachReadingListener();
    if (!this.followsCursor()) return;
    const view = this.getCurrentMarkdownView();
    if (!(view instanceof MarkdownView) || view.getMode() !== "preview" || !view.file) return;
    const root = this.getReadingRoot(view);
    if (!root?.ownerDocument) return;
    const doc = root.ownerDocument;
    const filePath = view.file.path;
    const handler = event => {
      if (this.readingRoot !== root || view.file?.path !== filePath ||
          (event.type === "pointerup" && event.button > 0)) return;
      const interactive = 'a, button, input, textarea, select, [contenteditable="true"], .collapse-indicator';
      const eventElement = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
      if (eventElement?.closest?.(interactive)) return;
      const selection = doc.getSelection();
      const target = event.type === "pointerup" && (!selection || selection.isCollapsed)
        ? event.target : selection?.focusNode;
      const element = target?.nodeType === 1 ? target : target?.parentElement;
      if (element?.closest?.(interactive)) return;
      const line = this.getReadingLine(view, target);
      if (line !== null) this.scheduleReadingSync(view, line);
    };
    this.readingRoot = root;
    this.readingDocument = doc;
    this.readingHandler = handler;
    root.addEventListener("pointerup", handler);
    // selectionchange also covers keyboard selection. Keyup alone can report
    // an old selection after PageDown scrolls, overriding scroll following.
    doc.addEventListener("selectionchange", handler);
  }

  detachReadingListener() {
    if (this.readingHandler) {
      this.readingRoot?.removeEventListener("pointerup", this.readingHandler);
      this.readingDocument?.removeEventListener("selectionchange", this.readingHandler);
    }
    this.readingRoot = null;
    this.readingDocument = null;
    this.readingHandler = null;
  }

  syncScrollListener() {
    this.syncReadingListener();
    this.detachScrollListener();

    if (!this.followsScroll()) {
      return;
    }

    const view = this.getCurrentMarkdownView();
    if (!(view instanceof MarkdownView) || !view.file) {
      return;
    }

    const scrollEl = getMarkdownScrollElement(view);
    if (!scrollEl) {
      return;
    }

    this.scrollSourceEl = scrollEl;
    this.scrollHandler = () => this.scheduleScrollSync();
    scrollEl.addEventListener("scroll", this.scrollHandler, { passive: true });
    this.scheduleScrollSync(0);
  }

  detachScrollListener() {
    if (this.scrollSourceEl && this.scrollHandler) {
      this.scrollSourceEl.removeEventListener("scroll", this.scrollHandler);
    }

    this.scrollSourceEl = null;
    this.scrollHandler = null;
  }

  scheduleScrollSync(delay = 80) {
    if (!this.followsScroll()) {
      return;
    }

    if (this.scrollTimer) {
      window.clearTimeout(this.scrollTimer);
    }

    this.scrollTimer = window.setTimeout(() => {
      this.scrollTimer = null;
      this.updateActiveOutlineFromScroll();
    }, delay);
  }

  suppressScrollSync(duration = 700) {
    this.suppressScrollSyncUntil = Date.now() + duration;
  }

  async updateActiveOutlineFromScroll() {
    if (!this.followsScroll()) {
      return;
    }

    if (Date.now() < this.suppressScrollSyncUntil) {
      return;
    }

    const view = this.getCurrentMarkdownView();
    if (!(view instanceof MarkdownView) || !view.file) {
      return;
    }

    const visibleLine = getCurrentVisibleLine(view);
    if (!Number.isFinite(visibleLine)) {
      return;
    }

    this.currentFile = view.file;
    this.pendingEditorText = view.editor?.getValue?.() ?? this.pendingEditorText;
    this.activeScrollPath = {
      filePath: view.file.path,
      line: Math.max(0, visibleLine),
      source: "scroll",
    };
    this.scrollSyncVersion += 1;

    await this.refreshViews();
  }

  async refreshViews() {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_MIXED_OUTLINE);
    await Promise.all(
      leaves.map(async (leaf) => {
        if (leaf.view instanceof MixedOutlineView) {
          await leaf.view.render();
        }
      })
    );
  }

  async activateView(reveal = true) {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_MIXED_OUTLINE)[0];

    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      await leaf.setViewState({
        type: VIEW_TYPE_MIXED_OUTLINE,
        active: true,
      });
    }

    if (reveal) {
      this.app.workspace.revealLeaf(leaf);
    }

    await this.refreshViews();
  }

  async revealNode(node) {
    if (!node || typeof node.filePath !== "string" ||
        !Number.isInteger(node.line) || node.line < 0) {
      return;
    }

    const request = this.revealNodeRequest = (this.revealNodeRequest ?? 0) + 1;
    const file = this.app.vault.getAbstractFileByPath(node.filePath);
    if (!(file instanceof TFile)) {
      new Notice("Mixed Outline: file not found");
      return;
    }

    let leaf = this.findMarkdownLeaf(file);

    if (!leaf) {
      leaf = this.app.workspace.getMostRecentLeaf?.();
      if (!leaf || leaf.view?.getViewType?.() === VIEW_TYPE_MIXED_OUTLINE) {
        leaf = this.app.workspace.getLeaf("tab");
      }
      await leaf.openFile(file, { active: true });
    } else {
      this.app.workspace.setActiveLeaf(leaf, { focus: true });
    }

    const view = leaf.view;
    // Opening a closed note is asynchronous. A later click or file switch must
    // not move the cursor in the note that replaced the requested target.
    if (request !== this.revealNodeRequest || !(view instanceof MarkdownView) ||
        view.file?.path !== file.path) {
      return;
    }

    if (view.getMode() === "preview") {
      // Obsidian applies the line after the preview is ready. Rendered data-line
      // attributes can be block-relative, so they cannot locate a document line.
      leaf.setEphemeralState({ line: node.line, focus: true });
      this.pendingEditorText = null;
      this.scheduleReadingSync(view, node.line);
    } else {
      const pos = { line: node.line, ch: node.ch ?? 0 };
      view.editor.setCursor(pos);
      view.editor.scrollIntoView({ from: pos, to: pos }, true);
      view.editor.focus();
      this.pendingEditorText = view.editor.getValue();
    }

    this.currentFile = file;
  }

  async jumpToStart() {
    if (this.jumpingToStart || this.jumpingToEnd) return;

    const view = this.getCurrentMarkdownView();
    if (!view?.file) {
      new Notice("Mixed Outline: open a Markdown note first.");
      return;
    }

    this.jumpingToStart = true;
    const file = view.file;
    const leaf = view.leaf;
    try {
      if (view.getMode() === "preview") {
        await leaf.setViewState({
          ...leaf.getViewState(),
          state: { ...view.getState(), mode: "source" },
        });
      }
      await this.app.workspace.revealLeaf(leaf);
      if (!(leaf.view instanceof MarkdownView) || leaf.view.file !== file) return;

      this.app.workspace.setActiveLeaf(leaf, { focus: true });
      const editor = leaf.view.editor;
      const pos = { line: 0, ch: 0 };
      editor.setCursor(pos);
      editor.focus();
      editor.scrollIntoView({ from: pos, to: pos }, true);

      this.currentFile = file;
      this.pendingEditorText = editor.getValue();
      this.syncScrollListener();
      this.scheduleRefresh();
    } catch (error) {
      console.error("Mixed Outline: jump to start failed", error);
      new Notice("Mixed Outline: could not jump to the start of this note.");
    } finally {
      this.jumpingToStart = false;
    }
  }

  async jumpToEnd() {
    if (this.jumpingToEnd || this.jumpingToStart) return;

    const view = this.getCurrentMarkdownView();
    if (!view?.file) {
      new Notice("Mixed Outline: open a Markdown note first.");
      return;
    }

    this.jumpingToEnd = true;
    const file = view.file;
    const leaf = view.leaf;
    try {
      // Reading view has no editable caret; retain the note's other view state.
      if (view.getMode() === "preview") {
        await leaf.setViewState({
          ...leaf.getViewState(),
          state: { ...view.getState(), mode: "source" },
        });
      }
      await this.app.workspace.revealLeaf(leaf);

      // A note may have changed while the view was being opened.
      if (!(leaf.view instanceof MarkdownView) || leaf.view.file !== file) return;

      this.app.workspace.setActiveLeaf(leaf, { focus: true });
      const editor = leaf.view.editor;
      let line = editor.lastLine();
      const lastText = editor.getLine(line);
      // Reuse an existing empty final line, so repeated clicks do not add blanks.
      if (lastText.length > 0) {
        editor.replaceRange("\n", { line, ch: lastText.length });
        line += 1;
      }
      const pos = { line, ch: 0 };
      editor.setCursor(pos);
      editor.focus();
      editor.scrollIntoView({ from: pos, to: pos }, true);

      this.currentFile = file;
      this.pendingEditorText = editor.getValue();
      this.syncScrollListener();
      this.scheduleRefresh();
    } catch (error) {
      console.error("Mixed Outline: jump to end failed", error);
      new Notice("Mixed Outline: could not jump to the end of this note.");
    } finally {
      this.jumpingToEnd = false;
    }
  }

  findMarkdownLeaf(file) {
    return this.app.workspace.getLeavesOfType("markdown").find((leaf) => {
      const view = leaf.view;
      return view instanceof MarkdownView && view.file?.path === file.path;
    });
  }
}

class MixedOutlineView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.collapsed = new Set();
    this.lastNodes = [];
    this.lastRenderedFilePath = null;
    this.lastAppliedScrollSyncVersion = -1;
    this.lastOutlineBehavior = null;
    this.renderVersion = 0;
  }

  getViewType() {
    return VIEW_TYPE_MIXED_OUTLINE;
  }

  getDisplayText() {
    return "Mixed Outline";
  }

  getIcon() {
    return "list-tree";
  }

  async onOpen() {
    this.contentEl.addClass("mixed-outline-view");
    await this.render();
  }

  async render() {
    const renderVersion = ++this.renderVersion;
    const { file, source } = await this.plugin.getOutlineSource();
    if (renderVersion !== this.renderVersion) return;
    const container = this.contentEl;
    const previousTreeEl = container.querySelector(".mixed-outline-tree");
    const previousScrollTop = previousTreeEl?.scrollTop ?? 0;
    const previousFilePath = this.lastRenderedFilePath;

    container.empty();
    container.addClass("mixed-outline-view");

    const toolbar = container.createDiv("mixed-outline-toolbar");
    const titleEl = toolbar.createDiv("mixed-outline-title");
    titleEl.setText(file ? file.basename : "No active Markdown file");

    const actionsEl = toolbar.createDiv("mixed-outline-actions");
    const startButton = createIconButton(
      actionsEl,
      "arrow-up-to-line",
      "滚动到顶部 / Jump to start",
      () => this.plugin.jumpToStart()
    );
    startButton.addClass("mixed-outline-jump-to-start");
    startButton.disabled = !file;
    createIconButton(actionsEl, "chevrons-down-up", "Collapse all", () => {
      this.collapseAll();
    });
    createIconButton(actionsEl, "chevrons-up-down", "Expand all", () => {
      this.expandAll();
    });

    const jumpButton = createIconButton(
      actionsEl,
      "arrow-down-to-line",
      "跳转到最后 / Jump to end",
      () => this.plugin.jumpToEnd()
    );
    jumpButton.addClass("mixed-outline-jump-to-end");
    jumpButton.disabled = !file;

    if (!file) {
      this.lastRenderedFilePath = null;
      container.createDiv({
        cls: "mixed-outline-empty",
        text: "Open a Markdown file to show its mixed outline.",
      });
      this.lastNodes = [];
      return;
    }

    const root = buildMixedOutlineTree(source, file.path, this.plugin.settings);
    assignFoldKeys(root.children, source);
    this.lastNodes = flattenTree(root.children);
    const remember = !this.plugin.isFollowingOutline();
    const syncEnabled = this.plugin.activeScrollPath?.source === "cursor"
      ? this.plugin.followsCursor()
      : this.plugin.followsScroll();
    const hasScrollSyncForFile =
      !remember &&
      syncEnabled &&
      this.plugin.activeScrollPath?.filePath === file.path;
    const shouldSyncToScroll =
      hasScrollSyncForFile &&
      this.lastAppliedScrollSyncVersion !== this.plugin.scrollSyncVersion;

    if (remember) {
      this.restoreFoldState(root.children, file.path);
      this.activeNodeId = null;
    } else if (shouldSyncToScroll) {
      this.syncCollapsedToLine(root.children, this.plugin.activeScrollPath.line,
        this.plugin.activeScrollPath.source === "cursor");
      this.lastAppliedScrollSyncVersion = this.plugin.scrollSyncVersion;
    } else if (!hasScrollSyncForFile) {
      this.activeNodeId = null;
    }

    if (!remember && !shouldSyncToScroll &&
        (previousFilePath !== file.path || this.lastOutlineBehavior !== "follow")) {
      this.collapsed.clear();
      this.collapseNodesDeeperThanDepth(root.children, 0);
    }
    this.lastRenderedFilePath = file.path;
    this.lastOutlineBehavior = remember ? "remember" : "follow";

    if (root.children.length === 0) {
      container.createDiv({
        cls: "mixed-outline-empty",
        text: "No headings or list items found.",
      });
      return;
    }

    const treeEl = container.createDiv("mixed-outline-tree");
    for (const child of root.children) {
      this.renderNode(child, treeEl, 0);
    }

    if (shouldSyncToScroll && this.activeNodeId) {
      scrollNodeIntoView(treeEl, this.activeNodeId);
    }

    if (!shouldSyncToScroll && previousFilePath === file.path) {
      restoreScrollTop(treeEl, previousScrollTop);
    }
  }

  renderNode(node, parentEl, depth) {
    const itemEl = parentEl.createDiv("mixed-outline-item");
    itemEl.addClass(`is-${node.type}`);

    const rowEl = itemEl.createDiv("mixed-outline-row");
    rowEl.setAttribute("data-line", String(node.line + 1));
    rowEl.setAttribute("data-node-id", node.id);
    rowEl.style.paddingLeft = `${4 + depth * 14}px`;
    if (node.id === this.activeNodeId) {
      rowEl.addClass("is-active");
    }

    const toggleEl = rowEl.createDiv("mixed-outline-toggle");
    const hasChildren = node.children.length > 0;
    const isCollapsed = this.collapsed.has(node.id);

    if (hasChildren) {
      toggleEl.setAttribute("role", "button");
      toggleEl.setAttribute("aria-label", isCollapsed ? "Expand" : "Collapse");
      setIcon(toggleEl, isCollapsed ? "chevron-right" : "chevron-down");
      toggleEl.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.toggleNode(node);
      });
    } else {
      toggleEl.addClass("is-placeholder");
    }

    const markerEl = rowEl.createDiv("mixed-outline-marker");
    markerEl.setText(getNodeMarker(node));

    const textEl = rowEl.createDiv("mixed-outline-text");
    const settings = this.plugin.settings;
    const keyword = node.ordered && settings.highlightListKeywords
      ? getListKeyword(node.title, settings)
      : "";
    if (keyword) {
      const keywordEl = textEl.createEl("span", { cls: "mixed-outline-keyword", text: keyword });
      keywordEl.style.color = getListKeywordColor(node, settings);
      textEl.append(node.title.slice(keyword.length));
    } else {
      textEl.setText(node.title || "(empty)");
    }

    rowEl.addEventListener("click", () => {
      if (hasChildren && this.collapsed.has(node.id)) {
        this.plugin.suppressScrollSync();
        this.expandNode(node);
      }
      this.plugin.revealNode(node);
    });

    if (!hasChildren || isCollapsed) {
      return;
    }

    const childrenEl = itemEl.createDiv("mixed-outline-children");
    for (const child of node.children) {
      this.renderNode(child, childrenEl, depth + 1);
    }
  }

  async toggleNode(node) {
    this.lastAppliedScrollSyncVersion = this.plugin.scrollSyncVersion;

    if (this.collapsed.has(node.id)) {
      this.collapsed.delete(node.id);
    } else {
      this.collapsed.add(node.id);
    }

    await this.rememberFoldState();
    await this.render();
  }

  async expandNode(node) {
    this.lastAppliedScrollSyncVersion = this.plugin.scrollSyncVersion;
    this.collapsed.delete(node.id);
    await this.rememberFoldState();
    await this.render();
  }

  async collapseAll() {
    this.lastAppliedScrollSyncVersion = this.plugin.scrollSyncVersion;
    this.collapseNodesWithChildren(this.lastNodes);
    await this.rememberFoldState();
    await this.render();
  }

  collapseNodesWithChildren(nodes) {
    for (const node of nodes) {
      if (node.children.length > 0) {
        this.collapsed.add(node.id);
      }
    }
  }

  async expandAll() {
    this.lastAppliedScrollSyncVersion = this.plugin.scrollSyncVersion;
    this.collapsed.clear();
    this.activeNodeId = null;
    await this.rememberFoldState();
    await this.render();
  }

  rememberFoldState() {
    if (this.plugin.isFollowingOutline() || !this.lastRenderedFilePath) return;
    return this.plugin.rememberFoldState(this.lastRenderedFilePath, this.lastNodes, this.collapsed);
  }

  restoreFoldState(nodes, filePath) {
    this.collapsed.clear();
    this.collapseNodesDeeperThanDepth(nodes, 0);
    const states = this.plugin.foldStateByFile[filePath] ?? {};
    for (const node of flattenTree(nodes)) {
      if (node.children.length === 0) continue;
      if (states[node.foldKey] === true) this.collapsed.add(node.id);
      else if (states[node.foldKey] === false) this.collapsed.delete(node.id);
    }
  }

  syncCollapsedToLine(nodes, line, expandActive = false) {
    const activePath = findNodePathForLine(nodes, line);
    const activeNode = activePath[activePath.length - 1] ?? null;
    const expandedIds = new Set(
      (expandActive ? activePath : activePath.slice(0, -1)).map((node) => node.id)
    );

    this.activeNodeId = activeNode?.id ?? null;
    this.collapsed.clear();

    for (const node of flattenTree(nodes)) {
      if (node.children.length > 0 && !expandedIds.has(node.id)) {
        this.collapsed.add(node.id);
      }
    }
  }

  collapseNodesDeeperThanDepth(nodes, expandedDepth, depth = 0) {
    for (const node of nodes) {
      if (node.children.length > 0 && depth > expandedDepth) {
        this.collapsed.add(node.id);
      }

      this.collapseNodesDeeperThanDepth(node.children, expandedDepth, depth + 1);
    }
  }
}

class MixedOutlineSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl, plugin } = this;
    const { settings } = plugin;
    const label = (english, chinese) => `${english} / ${chinese}`;
    containerEl.empty();

    const page = containerEl.createDiv("mixed-outline-settings");
    const addGroup = (title) => {
      const group = page.createEl("section", { cls: "mixed-outline-settings-group" });
      group.createEl("h3", { cls: "mixed-outline-settings-group-title", text: title });
      return group.createDiv("mixed-outline-settings-rows");
    };

    const display = addGroup(label("Outline display", "大纲显示"));
    new Setting(display)
      .setName(label("Show headings", "显示标题"))
      .addToggle(toggle => toggle.setValue(settings.showHeadings).onChange(async value => {
        settings.showHeadings = value;
        await plugin.saveSettings();
      }));

    new Setting(display)
      .setName(label("Show numbered lists", "显示数字列表"))
      .addToggle(toggle => toggle.setValue(settings.showOrderedLists).onChange(async value => {
        settings.showOrderedLists = value;
        await plugin.saveSettings();
      }));

    new Setting(display)
      .setName(label("Simplify Markdown formatting", "简化 Markdown 格式"))
      .setDesc("Hide inline markers for bold, links, and similar formatting.\n在大纲条目中隐藏粗体、链接等行内标记。")
      .addToggle(toggle => toggle.setValue(settings.stripMarkdownFormatting).onChange(async value => {
        settings.stripMarkdownFormatting = value;
        await plugin.saveKeywordSettings();
      }));

    new Setting(display)
      .setName(label("Maximum item length", "最大条目长度"))
      .setDesc("Trim outline labels to 20–500 characters.\n大纲条目的显示长度可设为 20–500 字。")
      .addText(text => {
        text.inputEl.inputMode = "numeric";
        text
          .setPlaceholder(String(DEFAULT_SETTINGS.maxItemLength))
          .setValue(String(settings.maxItemLength))
          .onChange(async value => {
            const parsed = Number.parseInt(value, 10);
            settings.maxItemLength = Number.isFinite(parsed)
              ? Math.max(20, Math.min(parsed, 500))
              : DEFAULT_SETTINGS.maxItemLength;
            await plugin.saveKeywordSettings();
          });
        text.inputEl.addEventListener("blur", () => text.setValue(String(settings.maxItemLength)));
      });

    const behavior = addGroup(label("Startup and following", "启动与跟随"));
    new Setting(behavior)
      .setName(label("Open on startup", "启动时打开大纲"))
      .addToggle(toggle => toggle.setValue(settings.openOnStartup).onChange(async value => {
        settings.openOnStartup = value;
        await plugin.saveSettings();
      }));

    new Setting(behavior)
      .setClass("mixed-outline-mode-setting")
      .setName(label("Outline mode", "大纲模式"))
      .setDesc("In Reading view, cursor following responds to clicks and text selections.\n阅读模式下，跟随光标会响应点击与文字选择。")
      .addDropdown(dropdown => dropdown.addOptions({
        remember: label("Remember manual folds", "按文件记住手动折叠"),
        cursor: label("Follow cursor", "跟随光标"),
        scroll: label("Follow scroll", "跟随滚动"),
        both: label("Follow cursor and scroll", "同时跟随光标与滚动"),
      })
        .setValue(settings.outlineMode)
        .onChange(async value => {
          settings.outlineMode = value;
          await plugin.saveSettings();
        }));

    this.displayListKeywordSettings(addGroup(label("Numbered-list colors", "数字列表着色")), label);
  }

  displayListKeywordSettings(group, label) {
    const { plugin } = this;
    const { settings } = plugin;

    new Setting(group)
      .setName(label("Color list keywords", "启用关键词着色"))
      .setDesc("Color the start of each numbered item, up to punctuation, whitespace, or the character limit.\n为侧栏中编号后的文字着色，遇到首个标点、空白或字数上限时停止。")
      .addToggle(toggle => toggle.setValue(settings.highlightListKeywords).onChange(async value => {
        settings.highlightListKeywords = value;
        await plugin.saveKeywordSettings();
      }));

    const options = group.createEl("details", { cls: "mixed-outline-keyword-options" });
    options.open = this.keywordOptions?.open ?? false;
    this.keywordOptions = options;
    options.createEl("summary", { text: label("Color options", "着色选项") });

    new Setting(options)
      .setName(label("Show keyword colors in notes", "正文显示关键词颜色"))
      .setDesc("Use the sidebar colors in editing and Reading view.\n编辑和阅读模式中的正文使用侧栏颜色。")
      .addToggle(toggle => toggle.setValue(settings.highlightListKeywordsInNote).onChange(async value => {
        settings.highlightListKeywordsInNote = value;
        await plugin.saveKeywordSettings();
      }));

    new Setting(options)
      .setName(label("Ignore formatting spaces", "忽略中英和中数间的格式空格"))
      .setDesc("Continue coloring across single spaces between Chinese and Latin letters or digits. Spaces do not count.\n汉字与英文字母或数字之间的单个空格延续着色，且不占字数。")
      .addToggle(toggle => toggle.setValue(settings.ignoreListKeywordFormattingSpaces).onChange(async value => {
        settings.ignoreListKeywordFormattingSpaces = value;
        await plugin.saveKeywordSettings();
      }));

    new Setting(options)
      .setName(label("Maximum colored characters", "最多着色字数"))
      .setDesc(`Set a limit from 1 to ${MAX_LIST_KEYWORD_LENGTH} characters, including letters and digits.\n可设为 1–${MAX_LIST_KEYWORD_LENGTH} 字，字母和数字计入。`)
      .addText(text => {
        text.inputEl.type = "number";
        text.inputEl.min = "1";
        text.inputEl.max = String(MAX_LIST_KEYWORD_LENGTH);
        text.setValue(String(settings.maxListKeywordLength));
        text.onChange(async value => {
          const length = Number(value);
          if (!isValidListKeywordLength(length) || length === settings.maxListKeywordLength) return;
          settings.maxListKeywordLength = length;
          await plugin.saveKeywordSettings();
        });
        text.inputEl.addEventListener("blur", () => text.setValue(String(settings.maxListKeywordLength)));
      });

    this.displayListKeywordPalette(options, label);
  }

  displayListKeywordPalette(options, label) {
    const { plugin } = this;
    const { settings } = plugin;
    const palette = options.createDiv("mixed-outline-palette");
    const paletteHeader = palette.createDiv("mixed-outline-palette-header");
    const paletteTitle = paletteHeader.createDiv();
    paletteTitle.createEl("h4", { text: label("Colors by level", "各级列表颜色") });
    paletteTitle.createDiv({ cls: "setting-item-description", text: "Levels 8 and deeper use the level 7 color.\n第 8 级及更深的列表沿用第 7 级颜色。" });
    const controls = paletteHeader.createDiv("mixed-outline-palette-controls");
    controls.createEl("label", { text: label("Preset", "配色预设"), attr: { for: "mixed-outline-preset-select" } });
    const saveButton = controls.createEl("button", {
      text: label("Save preset", "保存预设"),
      attr: { type: "button", "aria-expanded": "false", "aria-controls": "mixed-outline-preset-form" },
    });
    const select = controls.createEl("select", { cls: "dropdown", attr: { id: "mixed-outline-preset-select" } });
    const form = palette.createEl("form", { cls: "mixed-outline-preset-form", attr: { id: "mixed-outline-preset-form" } });
    form.hidden = true;

    const colors = palette.createDiv("mixed-outline-color-grid");
    const pickers = [];
    for (const [index, color] of settings.listKeywordColors.entries()) {
      const level = index + 1;
      const row = new Setting(colors)
        .setName(`Level ${level}\n第 ${level} 级`)
        .addColorPicker(picker => {
          pickers.push(picker);
          picker.setValue(color).onChange(async value => {
            settings.listKeywordColors[index] = value;
            settings.listKeywordPreset = "";
            selectCurrentPalette();
            await plugin.saveKeywordSettings();
          });
        });
      row.controlEl.querySelector('input[type="color"]')?.setAttribute(
        "aria-label", label(`Level ${level} color`, `第 ${level} 级颜色`)
      );
    }

    const palettes = [
      ...LIST_KEYWORD_PRESETS,
      ...Object.entries(settings.listKeywordCustomPresets).map(([name, colors]) => ({ id: `custom:${name}`, name, colors })),
    ];
    select.createEl("option", { text: label("Current colors", "当前配色"), attr: { value: "" } }).disabled = true;
    const addOption = ({ id, name }) => select.createEl("option", { text: name, attr: { value: id } });
    palettes.forEach(addOption);
    const selectCurrentPalette = () => {
      const paletteMatches = preset => preset.colors.every((color, index) =>
        color.toLowerCase() === settings.listKeywordColors[index].toLowerCase()
      );
      const selected = palettes.find(preset => preset.id === settings.listKeywordPreset && paletteMatches(preset))
        ?? palettes.find(paletteMatches);
      select.value = selected?.id ?? "";
    };
    selectCurrentPalette();

    select.addEventListener("change", async () => {
      const preset = palettes.find(preset => preset.id === select.value);
      if (!preset) return;
      settings.listKeywordPreset = preset.id;
      settings.listKeywordColors = [...preset.colors];
      pickers.forEach((picker, index) => picker.setValue(preset.colors[index]));
      await plugin.saveKeywordSettings();
    });

    form.createEl("label", { text: label("Preset name", "预设名称"), attr: { for: "mixed-outline-preset-name" } });
    const fields = form.createDiv("mixed-outline-preset-fields");
    const nameInput = fields.createEl("input", {
      attr: { id: "mixed-outline-preset-name", type: "text", required: "" },
    });
    fields.createEl("button", { text: label("Save", "保存"), attr: { type: "submit" } });
    const cancel = fields.createEl("button", { text: label("Cancel", "取消"), attr: { type: "button" } });
    const error = form.createDiv({ cls: "setting-item-description", attr: { role: "alert" } });
    const showForm = open => {
      form.hidden = !open;
      saveButton.setAttribute("aria-expanded", String(open));
      error.textContent = "";
      if (open) nameInput.focus();
      else {
        nameInput.value = "";
        saveButton.focus();
      }
    };
    saveButton.addEventListener("click", () => showForm(form.hidden));
    cancel.addEventListener("click", () => showForm(false));
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const name = nameInput.value.trim();
      if (!name || palettes.some(preset => preset.name.toLowerCase() === name.toLowerCase())) {
        error.textContent = name
          ? label("This preset name is already in use.", "此预设名称已使用。")
          : label("Enter a preset name.", "请输入预设名称。");
        nameInput.focus();
        return;
      }
      const preset = { id: `custom:${name}`, name, colors: [...settings.listKeywordColors] };
      settings.listKeywordCustomPresets = { ...settings.listKeywordCustomPresets, [name]: preset.colors };
      settings.listKeywordPreset = preset.id;
      palettes.push(preset);
      addOption(preset);
      select.value = preset.id;
      showForm(false);
      await plugin.persistData();
    });
  }
}

function buildMixedOutlineTree(source, filePath, settings) {
  const entries = addDisplayMarkers(
    parseMixedOutlineEntries(source, filePath, settings)
  );
  const root = {
    id: `${filePath}:root`,
    type: "root",
    effectiveLevel: 0,
    children: [],
  };
  const stack = [root];

  for (const entry of entries) {
    // A heading ends the preceding list, even when heading levels are skipped.
    // Only headings can be ancestors of another heading.
    while (
      stack.length > 1 &&
      ((entry.type === "heading" && stack[stack.length - 1].type === "list") ||
        stack[stack.length - 1].effectiveLevel >= entry.effectiveLevel)
    ) {
      stack.pop();
    }

    const parent = stack[stack.length - 1];
    parent.children.push(entry);
    entry.children = [];
    stack.push(entry);
  }

  return root;
}

function parseMixedOutlineEntries(source, filePath, settings) {
  const lines = source.split(/\r\n|\n|\r/);
  const entries = [];
  const headingStack = [];
  const listStack = [];
  let nextListRunId = 1;
  let fence = null;
  let afterBlank = false;
  let inFrontmatter = lines[0]?.trim() === "---";

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (inFrontmatter) {
      if (index > 0 && /^(---|\.\.\.)\s*$/.test(line.trim())) {
        inFrontmatter = false;
      }
      continue;
    }

    if (!line.trim()) {
      afterBlank = true;
      continue;
    }

    const indent = getVisualIndent(line.match(/^[ \t]*/)[0]);
    if (fence) {
      // A fence nested in a list ends when the containing item ends, even if
      // the author did not include a closing fence before the next item.
      if (indent >= fence.contentIndent) {
        const closing = line.trim().match(/^(`{3,}|~{3,})[ \t]*$/);
        if (
          indent <= fence.contentIndent + 3 &&
          closing &&
          closing[1][0] === fence.char &&
          closing[1].length >= fence.length
        ) {
          fence = null;
          afterBlank = true;
        }
        continue;
      }
      fence = null;
    }

    const heading = parseHeading(line, settings);
    if (heading) {
      while (listStack.length && indent < listStack[listStack.length - 1].contentIndent) {
        listStack.pop();
      }
      if (listStack[listStack.length - 1]?.hidden) {
        continue;
      }
      while (
        headingStack.length > 0 &&
        headingStack[headingStack.length - 1].level >= heading.level
      ) {
        headingStack.pop();
      }

      headingStack.push({ level: heading.level, line: index });
      listStack.length = 0;
      afterBlank = false;

      if (settings.showHeadings) {
        entries.push({
          id: makeNodeId(filePath, "heading", index),
          filePath,
          type: "heading",
          title: heading.title,
          line: index,
          ch: heading.ch,
          headingLevel: heading.level,
          effectiveLevel: heading.level,
          children: [],
        });
      }

      continue;
    }

    const thematicBreak = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line);
    const listItem = thematicBreak ? null : parseListItem(line, settings);
    if (!listItem) {
      const opening = line.trim().match(/^(`{3,}|~{3,})(.*)$/);
      // Loose lists retain their ancestry across blank/continuation lines.
      // A dedented paragraph after a blank or an explicit block boundary ends it.
      if (afterBlank || opening || /^\s*>/.test(line) || thematicBreak) {
        while (listStack.length && indent < listStack[listStack.length - 1].contentIndent) {
          listStack.pop();
        }
      }
      const parent = listStack[listStack.length - 1];
      const contentIndent = parent?.contentIndent ?? 0;
      if (
        opening &&
        indent >= contentIndent && indent <= contentIndent + 3 &&
        (opening[1][0] !== "`" || !opening[2].includes("`"))
      ) {
        fence = { char: opening[1][0], length: opening[1].length, contentIndent };
      }
      afterBlank = Boolean(opening || thematicBreak || /^\s*>/.test(line));
      continue;
    }

    let previousSibling = null;
    while (listStack.length && indent < listStack[listStack.length - 1].contentIndent) {
      previousSibling = listStack.pop();
    }

    const parentList = listStack[listStack.length - 1];
    const contentIndent = parentList?.contentIndent ?? 0;
    if (indent >= contentIndent + 4) {
      // Four extra columns are an indented code block, not a nested list.
      afterBlank = false;
      continue;
    }

    const listRunId =
      previousSibling &&
      previousSibling.ordered === listItem.ordered &&
      previousSibling.delimiter === listItem.marker.slice(-1)
        ? previousSibling.runId
        : nextListRunId++;
    const hidden = listItem.hidden || Boolean(parentList?.hidden);
    listStack.push({
      indent,
      contentIndent: listItem.contentIndent,
      line: index,
      runId: listRunId,
      ordered: listItem.ordered,
      delimiter: listItem.marker.slice(-1),
      hidden,
    });
    afterBlank = false;

    const opening = listItem.rawText.match(/^(`{3,}|~{3,})(.*)$/);
    if (opening && (opening[1][0] !== "`" || !opening[2].includes("`"))) {
      fence = {
        char: opening[1][0], length: opening[1].length,
        contentIndent: listItem.contentIndent,
      };
    }

    if (hidden) {
      continue;
    }

    const baseHeadingLevel =
      headingStack.length > 0 ? headingStack[headingStack.length - 1].level : 0;
    const listNesting = listStack.length - 1;

    entries.push({
      id: makeNodeId(filePath, "list", index),
      filePath,
      type: "list",
      title: listItem.title,
      line: index,
      ch: listItem.ch,
      ordered: listItem.ordered,
      task: listItem.task,
      marker: listItem.marker,
      startNumber: listItem.startNumber,
      listLevel: listNesting + 1,
      contentCh: listItem.contentCh,
      rawText: listItem.rawText,
      listRunId,
      effectiveLevel: baseHeadingLevel + listNesting + 1,
      children: [],
    });
  }

  return entries;
}

function parseHeading(line, settings) {
  const match = line.match(/^( {0,3})(#{1,6})(?:[ \t]+|$)(.*)$/);
  if (!match) {
    return null;
  }

  const rawText = match[3].replace(/[ \t]+#+[ \t]*$/, "");
  return {
    level: match[2].length,
    title: cleanDisplayText(rawText, settings),
    ch: match[1].length,
  };
}

function parseListItem(line, settings) {
  const match = line.match(/^([ \t]*)(?:(\d{1,9})([.)])|([-+*]))(?:([ \t]+)(.*)|$)/);
  if (!match) {
    return null;
  }

  const ordered = match[2] != null;
  const marker = ordered ? `${match[2]}${match[3]}` : match[4];
  const startNumber = ordered ? Number.parseInt(match[2], 10) : null;
  const rawText = match[6] ?? "";
  const task = /^\[[ xX-]\](?:[ \t]+|$)/.test(rawText);
  const markerEnd = getVisualIndent(match[1]) + marker.length;
  const padding = getVisualIndent(match[5] ?? " ", markerEnd) - markerEnd;

  const hidden = task || !ordered || !settings.showOrderedLists;

  return {
    indent: match[1],
    contentIndent: markerEnd + (padding <= 4 ? padding : 1),
    rawText,
    ordered,
    marker,
    startNumber,
    task,
    hidden,
    title: cleanDisplayText(rawText.replace(/^\[[ xX-]\](?:[ \t]+|$)/, ""), settings),
    ch: match[1].length,
    contentCh: match[1].length + marker.length + (match[5]?.length ?? 0),
  };
}

function addDisplayMarkers(entries) {
  const counters = new Map();

  for (const entry of entries) {
    if (entry.type === "heading") {
      for (const key of [...counters.keys()]) {
        const [, level] = key.split(":");
        if (Number(level) >= entry.effectiveLevel) {
          counters.delete(key);
        }
      }
      continue;
    }

    if (entry.type !== "list") {
      continue;
    }

    for (const key of [...counters.keys()]) {
      const [, level] = key.split(":");
      if (Number(level) > entry.effectiveLevel) {
        counters.delete(key);
      }
    }

    const counterKey = `${entry.listRunId}:${entry.effectiveLevel}`;
    const currentNumber =
      counters.get(counterKey) ??
      (Number.isFinite(entry.startNumber) ? entry.startNumber - 1 : 0);
    const nextNumber = currentNumber + 1;
    counters.set(counterKey, nextNumber);
    entry.displayMarker = `${nextNumber}${entry.marker.endsWith(")") ? ")" : "."}`;
  }

  return entries;
}

function isValidListKeywordLength(length) {
  return Number.isInteger(length) && length >= 1 && length <= MAX_LIST_KEYWORD_LENGTH;
}

function isListKeywordColor(color) {
  return typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color);
}

function getListKeyword(title, settings) {
  const maxLength = settings.maxListKeywordLength;
  const segments = keywordSegmenter?.segment(title) ?? Array.from(title, segment => ({ segment }));
  let end = 0;
  let count = 0;
  for (const { segment } of segments) {
    if (count === maxLength) break;
    if (/^[\s\p{P}]/u.test(segment)) {
      if (segment !== " " || !settings.ignoreListKeywordFormattingSpaces || !isFormattingSpace(title, end)) break;
    } else {
      count += 1;
    }
    end += segment.length;
  }
  return title.slice(0, end);
}

function isFormattingSpace(text, index) {
  const before = text.slice(0, index);
  const after = text.slice(index + 1);
  return (/\p{Script=Han}[\p{M}\uFE0F]*$/u.test(before) && /^[\p{Script=Latin}\p{Nd}]/u.test(after)) ||
    (/[\p{Script=Latin}\p{Nd}][\p{M}]*$/u.test(before) && /^\p{Script=Han}/u.test(after));
}

function getListKeywordColor(entry, settings) {
  const colors = settings.listKeywordColors;
  return colors[Math.min(entry.listLevel, colors.length) - 1];
}

function getNoteListItems(source, settings) {
  const noteSettings = { ...settings, showHeadings: false, showOrderedLists: true };
  const entries = parseMixedOutlineEntries(source, "", noteSettings);
  return new Map(entries.map(entry => [entry.line, entry]));
}

function createNoteKeywordEditorExtension(settings) {
  return ViewPlugin.fromClass(class {
    constructor(view) {
      this.items = getNoteListItems(view.state.doc.toString(), settings);
      this.decorations = this.decorate(view);
    }

    update(update) {
      if (update.docChanged) this.items = getNoteListItems(update.state.doc.toString(), settings);
      if (update.docChanged || update.viewportChanged) this.decorations = this.decorate(update.view);
    }

    decorate(view) {
      const ranges = [];
      for (const { from, to } of view.visibleRanges) {
        const doc = view.state.doc;
        const lastLine = doc.lineAt(to).number;
        for (let number = doc.lineAt(from).number; number <= lastLine; number += 1) {
          const entry = this.items.get(number - 1);
          if (!entry) continue;
          const keyword = getListKeyword(entry.title, settings);
          if (!keyword) continue;

          const start = doc.line(number).from + entry.contentCh;
          const color = getListKeywordColor(entry, settings);
          const mark = Decoration.mark({
            class: "mixed-outline-note-keyword",
            attributes: { style: `--mixed-outline-keyword-color: ${color};` },
          });
          for (const segment of findEditorKeywordRanges(entry, keyword)) {
            const markFrom = Math.max(from, start + segment.from);
            const markTo = Math.min(to, start + segment.to);
            if (markFrom < markTo) ranges.push(mark.range(markFrom, markTo));
          }
        }
      }
      return Decoration.set(ranges, true);
    }
  }, { decorations: plugin => plugin.decorations });
}

function findEditorKeywordRanges(entry, keyword) {
  const raw = entry.rawText;
  if (raw.startsWith(keyword)) return [{ from: 0, to: keyword.length }];

  // Search only the characters retained by the sidebar's Markdown cleanup, in source order.
  const { text, positions } = cleanInlineMarkdown(raw, true);
  const start = text.search(/\S/u);
  if (start < 0 || !text.startsWith(keyword, start)) return [];
  const ranges = [];
  for (const from of positions.slice(start, start + keyword.length)) {
    const previous = ranges[ranges.length - 1];
    if (previous?.to === from) previous.to += 1;
    else ranges.push({ from, to: from + 1 });
  }
  return ranges;
}

function markReadingKeyword(item, keyword, color) {
  const document = item.ownerDocument;
  const nodes = [];
  const { SHOW_ELEMENT, SHOW_TEXT, FILTER_ACCEPT, FILTER_SKIP, FILTER_REJECT } = document.defaultView.NodeFilter;
  const walker = document.createTreeWalker(item, SHOW_ELEMENT | SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === 3) return FILTER_ACCEPT;
      if (node.matches("ol, ul, pre, svg, .collapse-indicator, .markdown-embed, .internal-embed, .mixed-outline-reading-keyword")) return FILTER_REJECT;
      return FILTER_SKIP;
    },
  });
  let match = "";
  while (match.length < keyword.length && walker.nextNode()) {
    const node = walker.currentNode;
    const value = match ? node.data : node.data.trimStart();
    if (!value) continue;
    const length = Math.min(value.length, keyword.length - match.length);
    const part = value.slice(0, length);
    if (!keyword.startsWith(part, match.length)) return [];
    match += part;
    nodes.push({ node, start: node.length - value.length, length });
  }
  if (match !== keyword) return [];

  return nodes.map(({ node, start, length }) => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + length);
    const mark = document.createElement("span");
    mark.className = "mixed-outline-reading-keyword";
    mark.style.color = color;
    range.surroundContents(mark);
    return mark;
  });
}

const INLINE_MARKDOWN = [
  [/!\[([^\]]*)\]\([^)]+\)/gd, 1],
  [/\[([^\]]+)\]\([^)]+\)/gd, 1],
  [/\[\[([^\]|]+)\|([^\]]+)\]\]/gd, 2],
  [/\[\[([^\]]+)\]\]/gd, 1],
  [/`([^`]+)`/gd, 1],
  [/(\*\*|__)(.*?)\1/gd, 2],
  [/(\*|_)(.*?)\1/gd, 2],
  [/~~(.*?)~~/gd, 1],
  [/<[^>]+>/gd, 0],
];

function cleanInlineMarkdown(text, mapPositions = false) {
  let positions = mapPositions ? Array.from({ length: text.length }, (_, index) => index) : null;
  for (const [pattern, group] of INLINE_MARKDOWN) {
    if (!mapPositions) {
      text = text.replace(pattern, group ? `$${group}` : "");
      continue;
    }

    let start = 0;
    let clean = "";
    const nextPositions = [];
    for (const match of text.matchAll(pattern)) {
      clean += text.slice(start, match.index) + (group ? match[group] : "");
      for (let index = start; index < match.index; index += 1) nextPositions.push(positions[index]);
      if (group) {
        const [captureStart, captureEnd] = match.indices[group];
        for (let index = captureStart; index < captureEnd; index += 1) nextPositions.push(positions[index]);
      }
      start = match.index + match[0].length;
    }
    if (start) {
      clean += text.slice(start);
      for (let index = start; index < text.length; index += 1) nextPositions.push(positions[index]);
      text = clean;
      positions = nextPositions;
    }
  }
  return { text, positions };
}

function cleanDisplayText(text, settings) {
  let value = String(text ?? "").trim();

  if (settings.stripMarkdownFormatting) {
    value = cleanInlineMarkdown(value).text;
  }

  const maxLength = Number.isFinite(settings.maxItemLength)
    ? settings.maxItemLength
    : DEFAULT_SETTINGS.maxItemLength;

  if (value.length > maxLength) {
    return `${value.slice(0, Math.max(0, maxLength - 1)).trimEnd()}...`;
  }

  return value;
}

function getVisualIndent(indent, startColumn = 0) {
  let width = startColumn;
  for (const char of indent) {
    width += char === "\t" ? 4 - (width % 4) : 1;
  }
  return width;
}

function makeNodeId(filePath, type, line) {
  return `${filePath}:${type}:${line}`;
}

function assignFoldKeys(nodes, source) {
  const lines = source.split(/\r\n|\n|\r/);
  function visit(children, parentKey = "") {
    const occurrences = new Map();
    for (const node of children) {
      const label = String(lines[node.line] ?? node.title)
        .replace(node.type === "heading" ? /^ {0,3}#{1,6}(?:[ \t]+|$)/ : /^[ \t]*\d{1,9}[.)][ \t]+/, "")
        .replace(node.type === "heading" ? /[ \t]+#+[ \t]*$/ : /$^/, "")
        .trim().replace(/[ \t]+/g, " ");
      const identity = `${node.type}:${hashFoldIdentity(label)}`;
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      node.foldKey = `${parentKey}/${identity}:${occurrence}`;
      visit(node.children, node.foldKey);
    }
  }
  visit(nodes);
}

function hashFoldIdentity(value) {
  // Store opaque identities, not note titles. Two independent 32-bit hashes
  // keep keys compact without relying on Node APIs (the plugin also runs mobile).
  let first = 2166136261;
  let second = 5381;
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charCodeAt(index);
    first = Math.imul(first ^ char, 16777619);
    second = Math.imul(second, 33) ^ char;
  }
  return `${(first >>> 0).toString(36)}.${(second >>> 0).toString(36)}`;
}

function flattenTree(nodes) {
  const result = [];
  const stack = [...nodes].reverse();

  while (stack.length > 0) {
    const node = stack.pop();
    result.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push(node.children[index]);
    }
  }

  return result;
}

function findNodePathForLine(nodes, line) {
  let bestPath = [];

  function visit(node, path) {
    if (node.line <= line) {
      bestPath = [...path, node];
    }

    for (const child of node.children) {
      if (child.line > line) {
        break;
      }
      visit(child, [...path, node]);
    }
  }

  for (const node of nodes) {
    if (node.line > line) {
      break;
    }
    visit(node, []);
  }

  return bestPath;
}

function getNodeMarker(node) {
  if (node.type === "heading") {
    return `H${node.headingLevel}`;
  }

  if (node.task) {
    return "[]";
  }

  return node.displayMarker ?? node.marker ?? (node.ordered ? "1." : "-");
}

function createIconButton(parentEl, icon, label, onClick) {
  const button = parentEl.createEl("button", {
    cls: "clickable-icon mixed-outline-icon-button",
    attr: {
      "aria-label": label,
      title: label,
      type: "button",
    },
  });

  setIcon(button, icon);
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });

  return button;
}

function restoreScrollTop(element, scrollTop) {
  element.scrollTop = scrollTop;

  if (typeof window?.requestAnimationFrame === "function") {
    window.requestAnimationFrame(() => {
      element.scrollTop = scrollTop;
    });
  }
}

function scrollNodeIntoView(treeEl, nodeId) {
  if (typeof window?.requestAnimationFrame !== "function") {
    return;
  }

  window.requestAnimationFrame(() => {
    const rowEl = treeEl.querySelector(
      `[data-node-id="${cssEscape(nodeId)}"]`
    );
    rowEl?.scrollIntoView?.({ block: "nearest" });
  });
}

function getCurrentVisibleLine(view) {
  if (view.getMode?.() === "preview") return getPreviewVisibleLine(view);
  const editor = view.editor;

  try {
    const scrollInfo = editor?.getScrollInfo?.();
    if (scrollInfo && typeof editor?.lineAtHeight === "function") {
      const line = editor.lineAtHeight(scrollInfo.top + 24, "local");
      if (Number.isFinite(line)) {
        return line;
      }
    }
  } catch (error) {
    // Fall back to rendered Markdown line markers below.
  }

  const previewLine = getPreviewVisibleLine(view);
  if (Number.isFinite(previewLine)) {
    return previewLine;
  }

  const cursor = editor?.getCursor?.();
  return Number.isFinite(cursor?.line) ? cursor.line : null;
}

function getPreviewVisibleLine(view) {
  try {
    // Reading view reports its document line through the public view state.
    // DOM data-line markers are block-relative; the hidden editor is unrelated.
    const scroll = view.getEphemeralState?.()?.scroll;
    return Number.isFinite(scroll) ? Math.max(0, Math.floor(scroll)) : null;
  } catch (error) {
    return null;
  }
}

function getMarkdownScrollElement(view) {
  const candidates = [
    view.contentEl.querySelector(".cm-scroller"),
    view.contentEl.querySelector(".markdown-preview-view"),
    view.contentEl.querySelector(".view-content"),
  ].filter(Boolean);

  return (
    candidates.find((element) => element.scrollHeight > element.clientHeight) ??
    candidates[0] ??
    null
  );
}

function cssEscape(value) {
  if (typeof window?.CSS?.escape === "function") {
    return window.CSS.escape(value);
  }

  return String(value).replace(/["\\]/g, "\\$&");
}

function isMarkdownFile(file) {
  return file instanceof TFile && file.extension === "md";
}

module.exports = MixedOutlinePlugin;
module.exports.__test = {
  MixedOutlineView,
  assignFoldKeys,
  buildMixedOutlineTree,
  createNoteKeywordEditorExtension,
  getListKeyword,
  parseMixedOutlineEntries,
  addDisplayMarkers,
  findNodePathForLine,
};
