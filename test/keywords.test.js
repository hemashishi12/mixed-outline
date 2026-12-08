const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const context = {
  module: { exports: {} },
  require(name) {
    if (name === '@codemirror/view') return {
      ViewPlugin: { fromClass: type => type },
      Decoration: {
        mark: spec => ({ range: (from, to) => ({ from, to, spec }) }),
        set: ranges => ranges,
      },
    };
    assert.equal(name, 'obsidian');
    return { Plugin: class {}, ItemView: class {}, PluginSettingTab: class {} };
  },
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8'), context);
const { createNoteKeywordEditorExtension, getListKeyword } = context.module.exports.__test;

test('Latin letters and digits survive optional single Chinese formatting spaces', () => {
  const settings = { maxListKeywordLength: 8, ignoreListKeywordFormattingSpaces: true };
  for (const word of ['ABC', '123', 'A2B', 'é2']) {
    assert.equal(getListKeyword(`会议 ${word} 纪要：下周`, settings), `会议 ${word} 纪要`);
  }
  assert.equal(getListKeyword('中文  ABC 中文', settings), '中文');
  assert.equal(getListKeyword('中文\t123 中文', settings), '中文');
  assert.equal(getListKeyword('API 123', settings), 'API');
  assert.equal(getListKeyword('会议 纪要', settings), '会议');
  assert.equal(getListKeyword('ABC123：更多', settings), 'ABC123');
  assert.equal(getListKeyword('中文 ABC\n继续', settings), '中文 ABC');
  assert.equal(getListKeyword('中文 ABC 中文', { ...settings, maxListKeywordLength: 4 }), '中文 AB');
  assert.equal(getListKeyword('中文 123 中文', { ...settings, ignoreListKeywordFormattingSpaces: false }), '中文');
});

test('editor marks use list content offsets and keep Markdown syntax outside the keyword', () => {
  const source = [
    '# Heading', '1. **发布** API2 计划：备注', '   1. [[API|二级]] 123 内容',
    '2. 下一个', '', '```md', '1. code', '```', '- Hidden branch', '  1. Hidden item',
  ].join('\n');
  const lines = [];
  let offset = 0;
  for (const [index, text] of source.split('\n').entries()) {
    lines.push({ from: offset, to: offset + text.length, number: index + 1 });
    offset += text.length + 1;
  }
  const view = {
    state: { doc: { toString: () => source, lineAt: pos => lines.find(line => pos <= line.to), line: n => lines[n - 1] } },
    visibleRanges: [{ from: 0, to: source.length }],
  };
  const Extension = createNoteKeywordEditorExtension({
    listKeywordColors: ['#123456', '#234567'], maxListKeywordLength: 8,
    ignoreListKeywordFormattingSpaces: true, stripMarkdownFormatting: true,
  });
  const decorations = new Extension(view);
  const read = () => Array.from(decorations.decorations, mark => [source.slice(mark.from, mark.to), mark.spec.attributes.style]);
  assert.deepEqual(read(), [
    ['发布', '--mixed-outline-keyword-color: #123456;'], [' API2 计划', '--mixed-outline-keyword-color: #123456;'],
    ['二级', '--mixed-outline-keyword-color: #234567;'], [' 123 内容', '--mixed-outline-keyword-color: #234567;'],
    ['下一个', '--mixed-outline-keyword-color: #123456;'],
  ]);
  view.visibleRanges = [{ from: lines[2].from, to: lines[2].to }];
  decorations.update({ docChanged: false, viewportChanged: true, view });
  assert.deepEqual(read().map(([text]) => text), ['二级', ' 123 内容']);
});
