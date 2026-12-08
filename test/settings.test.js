const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DEFAULT_COLORS = ['#b84f34', '#237f70', '#805db2', '#276db2', '#9a640d', '#b34778', '#647323'];
const MACARON_COLORS = ['#9bc7ee', '#96d9ca', '#c2b3ef', '#8fcdd9', '#a9b8ec', '#a9d8b8', '#d0b8e4'];
const MORANDI_COLORS = ['#6f8ea8', '#648e82', '#9084a5', '#5d929f', '#737faa', '#829786', '#a088a1'];

function createElement(tag, options = {}) {
  return {
    tag,
    text: options.text,
    value: options.attr?.value ?? '',
    attributes: { ...options.attr },
    children: [],
    addEventListener(event, callback) { this[event] = callback; },
    setAttribute(name, value) { this.attributes[name] = value; },
    focus() {},
    createEl(tag, options) {
      const child = createElement(tag, options);
      this.children.push(child);
      return child;
    },
    createDiv(options) { return this.createEl('div', options); },
  };
}

function findElement(parent, predicate) {
  if (predicate(parent)) return parent;
  for (const child of parent.children) {
    const match = findElement(child, predicate);
    if (match) return match;
  }
}

async function setup(data = {}) {
  const controls = [];
  const commands = [];
  const saved = [];
  const notices = [];
  let shown = true;
  const containerEl = {
    ...createElement('div'),
    isShown: () => shown,
    isConnected: true,
    offsetParent: {},
    style: {},
    empty() { controls.length = 0; this.children.length = 0; },
  };
  class Plugin {
    async loadData() { return structuredClone(data); }
    async saveData(value) { saved.push(structuredClone(value)); }
    registerEditorExtension() {}
    registerMarkdownPostProcessor() {}
    registerView() {}
    addRibbonIcon() { return { addClass() {} }; }
    addCommand(command) { commands.push(command); }
    addSettingTab(tab) { this.testSettingsTab = tab; }
    registerEvent() {}
  }
  class PluginSettingTab {
    constructor() { this.containerEl = containerEl; }
  }
  class Setting {
    constructor(parentEl) {
      this.control = { parentEl };
      this.controlEl = { querySelector: () => null };
      controls.push(this.control);
    }
    setClass() { return this; }
    setName(name) { this.control.name = name; return this; }
    setDesc(description) { this.control.description = description; return this; }
    addDropdown(callback) { return this.addControl('dropdown', callback); }
    addToggle(callback) { return this.addControl('toggle', callback); }
    addText(callback) { return this.addControl('text', callback); }
    addColorPicker(callback) { return this.addControl('color', callback); }
    addControl(type, callback) {
      const record = this.control;
      record.type = type;
      record.options = {};
      const component = {
        inputEl: { addEventListener(event, callback) { record[event] = callback; } },
        addOption(key, label) { record.options[key] = label; return this; },
        addOptions(options) { Object.assign(record.options, options); return this; },
        setValue(value) { record.value = value; return this; },
        setDisabled(value) { record.disabled = value; return this; },
        setPlaceholder(value) { record.placeholder = value; return this; },
        onChange(callback) {
          // Obsidian updates the select element before dispatching onChange.
          record.change = async value => { record.value = value; await callback(value); };
          return this;
        },
      };
      callback(component);
      return this;
    }
  }
  const context = {
    module: { exports: {} }, window: { clearTimeout, setTimeout }, console,
    require(name) {
      if (name === '@codemirror/view') return {
        EditorView: { updateListener: { of: listener => listener } },
        ViewPlugin: { fromClass: type => type },
      };
      assert.equal(name, 'obsidian');
      return {
        Plugin, PluginSettingTab, Setting, MarkdownView: class {}, ItemView: class {},
        Notice: class { constructor(message) { notices.push(message); } },
      };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8'), context);
  const plugin = new context.module.exports();
  plugin.app = {
    workspace: {
      on() {}, onLayoutReady() {}, getActiveViewOfType: () => null,
      getLeavesOfType: () => [], detachLeavesOfType() {}, updateOptions() {},
    },
    vault: { on() {} },
  };
  plugin.manifest = { id: 'mixed-outline' };
  await plugin.onload();
  plugin.testSettingsTab.id = 'mixed-outline';
  plugin.app.setting = { activeTab: plugin.testSettingsTab };
  return { plugin, controls, commands, saved, notices, containerEl,
    setShown(value) { shown = value; },
  };
}

function assertNoLegacyFields(settings) {
  for (const field of ['outlineBehavior', 'autoSyncToCursor', 'autoSyncToScroll']) {
    assert.equal(Object.hasOwn(settings, field), false, `legacy ${field} should be removed`);
  }
}

test('new installs default to remembered manual folding with one canonical mode field', async () => {
  const f = await setup();
  assert.equal(f.plugin.settings.outlineMode, 'remember');
  assertNoLegacyFields(f.plugin.settings);
  assert.equal(f.plugin.followsCursor(), false);
  assert.equal(f.plugin.followsScroll(), false);
  assert.equal(f.plugin.isFollowingOutline(), false);
});

test('settings show English before Chinese and collapse the color options independently of the master switch', async () => {
  const f = await setup({ highlightListKeywords: false });
  const tab = f.plugin.testSettingsTab;
  tab.display();
  const groups = f.containerEl.children[0].children;
  assert.deepEqual(groups.map(group => group.children[0].text), [
    'Outline display / 大纲显示', 'Startup and following / 启动与跟随', 'Numbered-list colors / 数字列表着色',
  ]);
  const colorGroup = groups[2].children[1];
  const details = colorGroup.children[0];
  assert.equal(details.tag, 'details');
  assert.equal(details.children[0].tag, 'summary');
  assert.equal(details.children[0].text, 'Color options / 着色选项');
  assert.equal(details.open, false);
  const master = f.controls.find(control => control.parentEl === colorGroup);
  assert.equal(master.name, 'Color list keywords / 启用关键词着色');
  assert.match(master.description, /^Color the start .*\n为侧栏/u);
  assert.equal(f.controls.find(control => control.parentEl === details).name, 'Show keyword colors in notes / 正文显示关键词颜色');

  details.open = true;
  tab.display();
  assert.equal(tab.keywordOptions.open, true);
  assert.equal(f.saved.length, 0, 'displaying and expanding settings should not save data');
});

test('ordered-list keyword settings default on and save a length and a color for each level', async () => {
  const f = await setup({ outlineMode: 'cursor' });
  f.plugin.testSettingsTab.display();
  const toggle = f.controls.find(control => /Color list keywords/.test(control.name));
  const length = f.controls.find(control => /Maximum colored characters/.test(control.name));
  const inNote = f.controls.find(control => /Show keyword colors in notes/.test(control.name));
  const spacing = f.controls.find(control => /Ignore formatting spaces/.test(control.name));
  assert.equal(toggle.value, true);
  assert.equal(length.value, '100');
  assert.equal(inNote.value, false);
  assert.equal(spacing.value, true);

  await inNote.change(true);
  assert.equal(f.plugin.noteKeywordEditorExtensions.length, 1);
  await spacing.change(false);
  assert.equal(f.plugin.noteKeywordEditorExtensions.length, 1);

  await toggle.change(false);
  assert.equal(f.plugin.noteKeywordEditorExtensions.length, 0);
  await length.change('5');
  await length.change('501');
  length.blur();
  assert.equal(length.value, '5');

  const pickers = () => f.controls.filter(control => control.type === 'color');
  assert.deepEqual(pickers().map(control => control.value), DEFAULT_COLORS);
  await pickers()[0].change('#123456');
  await pickers()[1].change('#345678');
  await pickers()[6].change('#456789');

  const reloaded = await setup(f.saved.at(-1));
  assert.equal(reloaded.plugin.settings.outlineMode, 'cursor');
  assert.equal(reloaded.plugin.settings.highlightListKeywords, false);
  assert.equal(reloaded.plugin.settings.highlightListKeywordsInNote, true);
  assert.equal(reloaded.plugin.settings.ignoreListKeywordFormattingSpaces, false);
  assert.equal(reloaded.plugin.settings.maxListKeywordLength, 5);
  const expectedColors = [...DEFAULT_COLORS];
  expectedColors[0] = '#123456';
  expectedColors[1] = '#345678';
  expectedColors[6] = '#456789';
  assert.deepEqual(Array.from(reloaded.plugin.settings.listKeywordColors), expectedColors);
});

test('invalid saved keyword settings fall back to usable defaults', async () => {
  const f = await setup({ highlightListKeywords: null, maxListKeywordLength: 0,
    highlightListKeywordsInNote: 'true', ignoreListKeywordFormattingSpaces: null,
    listKeywordColors: [null, '#456789', '', null] });
  assert.equal(f.plugin.settings.highlightListKeywords, true);
  assert.equal(f.plugin.settings.highlightListKeywordsInNote, false);
  assert.equal(f.plugin.settings.ignoreListKeywordFormattingSpaces, true);
  assert.equal(f.plugin.settings.maxListKeywordLength, 100);
  const expectedColors = [...DEFAULT_COLORS];
  expectedColors[1] = '#456789';
  assert.deepEqual(Array.from(f.plugin.settings.listKeywordColors), expectedColors);
});

test('switching built-in palettes updates all seven levels and preserves other saved options', async () => {
  const savedOptions = {
    showHeadings: false,
    outlineMode: 'scroll',
    highlightListKeywordsInNote: true,
    ignoreListKeywordFormattingSpaces: false,
    maxListKeywordLength: 23,
    foldStateByFile: { 'A.md': { branch: true } },
  };
  const f = await setup({ ...savedOptions, listKeywordColors: MACARON_COLORS });
  const tab = f.plugin.testSettingsTab;
  tab.display();
  tab.keywordOptions.open = true;
  const controls = f.controls.filter(control => control.type === 'color');
  const select = findElement(tab.keywordOptions, node => node.tag === 'select');
  assert.equal(select.value, 'macaron');
  assert.deepEqual(controls.map(control => control.value), MACARON_COLORS);
  assert.equal(f.saved.length, 0);
  assert.deepEqual(select.children.filter(option => option.value).map(option => option.text), [
    'Original seven colors / 初版七色', 'Cool Macaron / 冷调马卡龙', 'Cool Morandi / 冷调莫兰迪',
  ]);

  for (const [id, colors] of [['morandi', MORANDI_COLORS], ['original', DEFAULT_COLORS]]) {
    const before = f.plugin.noteKeywordEditorExtensions[0];
    const expected = structuredClone({
      ...f.plugin.settings, ...savedOptions, listKeywordPreset: id, listKeywordColors: colors,
    });
    select.value = id;
    await select.change();
    assert.deepEqual(controls.map(control => control.value), colors);
    assert.deepEqual(f.saved.at(-1), expected);
    assert.equal(tab.keywordOptions.open, true);
    assert.notEqual(f.plugin.noteKeywordEditorExtensions[0], before);
  }
  assert.equal(f.saved.length, 2);
  const reloaded = await setup(f.saved.at(-1));
  assert.deepEqual(Array.from(reloaded.plugin.settings.listKeywordColors), DEFAULT_COLORS);
});

test('custom presets persist, respect duplicate names, and stay independent of subsequent picker changes', async () => {
  const f = await setup();
  const tab = f.plugin.testSettingsTab;
  tab.display();
  const find = predicate => findElement(tab.keywordOptions, predicate);
  const saveButton = find(node => node.text === 'Save preset / 保存预设');
  const nameInput = find(node => node.attributes.id === 'mixed-outline-preset-name');
  const form = find(node => node.tag === 'form');
  const select = find(node => node.tag === 'select');
  const controls = f.controls.filter(control => control.type === 'color');
  assert.equal(select.value, 'original');
  await controls[0].change('#123456');
  assert.equal(select.value, '');

  saveButton.click();
  assert.equal(form.hidden, false);
  nameInput.value = '  Moonlight 月光  ';
  await form.submit({ preventDefault() {} });
  assert.equal(form.hidden, true);
  assert.equal(select.value, 'custom:Moonlight 月光');
  assert.equal(f.saved.at(-1).listKeywordCustomPresets['Moonlight 月光'][0], '#123456');

  await controls[0].change('#abcdef');
  assert.equal(select.value, '');
  const saveCount = f.saved.length;
  saveButton.click();
  nameInput.value = 'moonlight 月光';
  await form.submit({ preventDefault() {} });
  assert.equal(form.hidden, false);
  assert.equal(f.saved.length, saveCount);

  const reloaded = await setup(f.saved.at(-1));
  reloaded.plugin.testSettingsTab.display();
  const reloadedSelect = findElement(reloaded.plugin.testSettingsTab.keywordOptions, node => node.tag === 'select');
  assert.equal(reloadedSelect.value, '');
  assert.equal(reloadedSelect.children.find(option => option.value === 'custom:Moonlight 月光').text, 'Moonlight 月光');
  reloadedSelect.value = 'custom:Moonlight 月光';
  await reloadedSelect.change();
  assert.equal(reloaded.plugin.settings.listKeywordColors[0], '#123456');
  assert.equal(reloaded.saved.at(-1).listKeywordPreset, 'custom:Moonlight 月光');
});

for (const mode of ['remember', 'cursor', 'scroll', 'both']) {
  test(`valid ${mode} mode wins over contradictory legacy settings`, async () => {
    const f = await setup({ outlineMode: mode, outlineBehavior: 'remember', autoSyncToCursor: false, autoSyncToScroll: true });
    assert.equal(f.plugin.settings.outlineMode, mode);
    assert.equal(f.plugin.isFollowingOutline(), mode !== 'remember');
    assert.equal(f.plugin.followsCursor(), ['cursor', 'both'].includes(mode));
    assert.equal(f.plugin.followsScroll(), ['scroll', 'both'].includes(mode));
    assertNoLegacyFields(f.plugin.settings);
    await f.plugin.saveSettings();
    assert.equal(f.saved.at(-1).outlineMode, mode);
    assertNoLegacyFields(f.saved.at(-1));
  });
}

for (const [cursor, scroll, expected] of [
  [true, false, 'cursor'], [false, true, 'scroll'],
  [true, true, 'both'], [false, false, 'remember'],
]) {
  for (const behavior of [undefined, 'follow', 'invalid']) {
    test(`legacy ${String(behavior)} + cursor=${cursor}, scroll=${scroll} migrates to ${expected}`, async () => {
      const f = await setup({ outlineBehavior: behavior, autoSyncToCursor: cursor, autoSyncToScroll: scroll });
      assert.equal(f.plugin.settings.outlineMode, expected);
      assertNoLegacyFields(f.plugin.settings);
    });
  }
}

test('legacy remember mode takes precedence over enabled old follow toggles', async () => {
  const f = await setup({ outlineBehavior: 'remember', autoSyncToCursor: true, autoSyncToScroll: true });
  assert.equal(f.plugin.settings.outlineMode, 'remember');
});

for (const invalid of [null, '', 'follow', 'invalid', 4, false]) {
  test(`invalid new mode ${String(invalid)} falls back to legacy migration`, async () => {
    const f = await setup({ outlineMode: invalid, autoSyncToCursor: false, autoSyncToScroll: true });
    assert.equal(f.plugin.settings.outlineMode, 'scroll');
    assertNoLegacyFields(f.plugin.settings);
  });
}

test('missing or malformed old booleans use their historical defaults', async () => {
  for (const data of [
    { outlineBehavior: 'follow' }, { autoSyncToCursor: null, autoSyncToScroll: null },
    { autoSyncToCursor: 'false', autoSyncToScroll: 'true' },
  ]) {
    const f = await setup(data);
    assert.equal(f.plugin.settings.outlineMode, 'cursor');
  }
  const scroll = await setup({ autoSyncToScroll: true });
  assert.equal(scroll.plugin.settings.outlineMode, 'both');
  const noCursor = await setup({ autoSyncToCursor: false });
  assert.equal(noCursor.plugin.settings.outlineMode, 'remember');
});

test('invalid new mode without legacy fields falls back to the manual default', async () => {
  const f = await setup({ outlineMode: 'invalid' });
  assert.equal(f.plugin.settings.outlineMode, 'remember');
});

test('1.4.0 settings and manual folds survive the new settings tab and a color change', async () => {
  const { foldStateByFile, ...oldSettings } = {
    showHeadings: false,
    showOrderedLists: false,
    stripMarkdownFormatting: false,
    maxItemLength: 83,
    openOnStartup: true,
    outlineMode: 'both',
    foldStateByFile: { 'A.md': { 'opaque-key': true, 'other-key': false }, 'B.md': { branch: true } },
  };
  const f = await setup({ ...oldSettings, foldStateByFile });
  f.plugin.testSettingsTab.display();
  assert.equal(f.saved.length, 0);
  const control = name => f.controls.find(item => item.name.split(/ \/ |\n/u)[0] === name);
  assert.equal(control('Show headings').value, false);
  assert.equal(control('Show numbered lists').value, false);
  assert.equal(control('Simplify Markdown formatting').value, false);
  assert.equal(control('Maximum item length').value, '83');
  assert.equal(control('Open on startup').value, true);
  assert.equal(control('Outline mode').value, 'both');
  assert.equal(control('Color list keywords').value, true);
  assert.equal(findElement(f.plugin.testSettingsTab.keywordOptions, node => node.tag === 'select').value, 'original');
  assert.deepEqual(f.controls.filter(item => item.type === 'color').map(item => item.value), DEFAULT_COLORS);
  await control('Level 7').change('#abcdef');

  const saved = f.saved.at(-1);
  const reloaded = await setup(saved);
  for (const [key, value] of Object.entries(oldSettings)) {
    assert.equal(saved[key], value, key);
    assert.equal(reloaded.plugin.settings[key], value, key);
  }
  assert.deepEqual(saved.foldStateByFile, foldStateByFile);
  assert.deepEqual(JSON.parse(JSON.stringify(reloaded.plugin.foldStateByFile)), foldStateByFile);
  assert.equal(reloaded.plugin.settings.listKeywordColors[6], '#abcdef');
});

test('settings expose a single outline mode dropdown with all four choices', async () => {
  const f = await setup();
  f.plugin.testSettingsTab.display();
  const dropdowns = f.controls.filter(control => control.type === 'dropdown');
  assert.equal(dropdowns.length, 1);
  assert.equal(dropdowns[0].name, 'Outline mode / 大纲模式');
  assert.deepEqual(dropdowns[0].options, {
    remember: 'Remember manual folds / 按文件记住手动折叠',
    cursor: 'Follow cursor / 跟随光标',
    scroll: 'Follow scroll / 跟随滚动',
    both: 'Follow cursor and scroll / 同时跟随光标与滚动',
  });
  assert.equal(dropdowns[0].value, 'remember');
  assert.equal(f.controls.some(control => /Outline behavior|大纲行为|Follow cursor|跟随光标|Auto sync to scroll position/.test(control.name)), false);
});

test('each dropdown choice saves the mode and keeps the rendered selection current', async () => {
  const f = await setup();
  f.plugin.testSettingsTab.display();
  for (const mode of ['cursor', 'scroll', 'both', 'remember']) {
    const dropdown = f.controls.find(control => control.type === 'dropdown');
    await dropdown.change(mode);
    assert.equal(f.plugin.settings.outlineMode, mode);
    assert.equal(f.saved.at(-1).outlineMode, mode);
    assert.equal(f.controls.find(control => control.type === 'dropdown').value, mode);
  }
});

for (const [initial, expected] of [
  ['remember', 'scroll'], ['scroll', 'remember'],
  ['cursor', 'both'], ['both', 'cursor'],
]) {
  test(`existing scroll toggle command maps ${initial} to ${expected} and refreshes open settings`, async () => {
    const f = await setup({ outlineMode: initial });
    f.plugin.testSettingsTab.display();
    const command = f.commands.find(command => command.id === 'toggle-auto-sync-to-scroll');
    assert.ok(command, 'the previous command ID must remain available for existing shortcuts');
    const before = f.controls.find(control => control.type === 'dropdown');
    assert.equal(before.value, initial);
    f.plugin.activeScrollPath = { filePath: 'A.md', line: 5, source: initial === 'cursor' ? 'cursor' : 'scroll' };
    await command.callback();
    assert.equal(f.plugin.settings.outlineMode, expected);
    assert.equal(f.saved.at(-1).outlineMode, expected);
    assert.equal(f.controls.find(control => control.type === 'dropdown').value, expected);
    assert.equal(f.plugin.activeScrollPath, null);
    assertNoLegacyFields(f.saved.at(-1));
  });
}

test('changing this plugin settings does not redraw another active settings tab', async () => {
  const f = await setup({ outlineMode: 'cursor' });
  f.plugin.app.setting.activeTab = { plugin: {}, display() { assert.fail('unrelated settings tab was redrawn'); } };
  await f.plugin.toggleAutoSyncToScroll();
  assert.equal(f.plugin.settings.outlineMode, 'both');
  assert.equal(f.saved.at(-1).outlineMode, 'both');
});

test('rapid scroll shortcut presses persist the latest mode and show it in open settings', async () => {
  const f = await setup({ outlineMode: 'cursor' });
  f.plugin.testSettingsTab.display();
  await Promise.all([f.plugin.toggleAutoSyncToScroll(), f.plugin.toggleAutoSyncToScroll()]);
  assert.equal(f.plugin.settings.outlineMode, 'cursor');
  assert.equal(f.saved.at(-1).outlineMode, 'cursor');
  assert.equal(f.controls.find(control => control.type === 'dropdown').value, 'cursor');
});
