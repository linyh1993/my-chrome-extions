'use strict';

const assert = require('assert');
const {
  safeDecodeUri,
  opsToMarkdown,
  makeCodeFence,
  convertDocToMarkdown
} = require('../shared/markdown-converter.js');

// 1. Percent-encoded Feishu link decoding
{
  assert.strictEqual(
    safeDecodeUri('https%3A%2F%2Fexample.com%2Fpath%3Fa%3D1'),
    'https://example.com/path?a=1'
  );
  assert.strictEqual(safeDecodeUri('https://example.com/ok'), 'https://example.com/ok');
}

// 2. Rich text ops conversion (bold, italic, strike, code, link, equation, mention_doc, fixEnter)
{
  const ops = [
    { insert: 'Hello ', attributes: {} },
    { insert: ' bold ', attributes: { bold: true } },
    { insert: 'and ', attributes: {} },
    { insert: 'italic', attributes: { italic: true } },
    { insert: ' ', attributes: {} },
    { insert: 'gone', attributes: { strikethrough: true } },
    { insert: ' ', attributes: {} },
    { insert: 'const x = `a`', attributes: { inlineCode: true } },
    { insert: ' ', attributes: {} },
    { insert: 'OpenAI', attributes: { link: 'https%3A%2F%2Fopenai.com%2F' } },
    { insert: ' ', attributes: {} },
    { insert: '', attributes: { equation: 'E = mc^2' } },
    { insert: ' ', attributes: {} },
    {
      insert: '',
      attributes: {
        'inline-component': JSON.stringify({
          type: 'mention_doc',
          data: { title: 'SEO 实操文档', raw_url: 'https://my.feishu.cn/wiki/abc' }
        })
      }
    },
    { insert: '\n', attributes: { fixEnter: true } }
  ];

  const md = opsToMarkdown(ops);
  assert.ok(md.includes(' **bold** '), `Expected trimmed bold spacing, got: ${md}`);
  assert.ok(md.includes('*italic*'), `Expected italic, got: ${md}`);
  assert.ok(md.includes('~~gone~~'), `Expected strikethrough, got: ${md}`);
  assert.ok(md.includes('`` const x = `a` ``'), `Expected safe inline code fence, got: ${md}`);
  assert.ok(md.includes('[OpenAI](https://openai.com/)'), `Expected decoded link, got: ${md}`);
  assert.ok(md.includes('$E = mc^2$'), `Expected equation, got: ${md}`);
  assert.ok(md.includes('[SEO 实操文档](https://my.feishu.cn/wiki/abc)'), `Expected mention_doc link, got: ${md}`);
}

// 3. Code fence dynamically handles nested triple backticks
{
  const fenced = makeCodeFence('```js\nconsole.log(1);\n```', 'Markdown');
  assert.ok(fenced.startsWith('````markdown\n'), `Expected 4-backtick fence, got:\n${fenced}`);
  assert.ok(fenced.endsWith('\n````'), `Expected closing 4-backtick fence, got:\n${fenced}`);
}

// 4. Full Feishu document tree conversion (headings, toggle children, lists, todo, code, quote, callout, table, grid, synced, image, whiteboard, iframe, file)
{
  const sampleDoc = {
    title: '出海建站实操手册',
    url: 'https://my.feishu.cn/wiki/EPlHwX8U6iU0oUkj72Ac1h9Snwh',
    engine: 'pagemain',
    rootBlock: {
      id: 'root',
      type: 'page',
      plainText: '出海建站实操手册',
      children: [
        {
          id: 'h1',
          type: 'heading2',
          ops: [{ insert: '一、核心步骤', attributes: {} }],
          children: [
            // Toggle heading child paragraph
            {
              id: 'h1-child',
              type: 'text',
              ops: [{ insert: '折叠标题下的正文不会被丢失。', attributes: {} }],
              children: []
            }
          ]
        },
        {
          id: 'b1',
          type: 'bullet',
          ops: [{ insert: '外层无序项', attributes: {} }],
          children: [
            {
              id: 'b1-1',
              type: 'bullet',
              ops: [{ insert: '嵌套子项', attributes: {} }],
              children: []
            }
          ]
        },
        {
          id: 'o1',
          type: 'ordered',
          seq: '1',
          ops: [{ insert: '第一步', attributes: {} }],
          children: []
        },
        {
          id: 'o2',
          type: 'ordered',
          seq: 'auto',
          ops: [{ insert: '第二步', attributes: {} }],
          children: []
        },
        {
          id: 't1',
          type: 'todo',
          done: true,
          ops: [{ insert: '已完成事项', attributes: {} }],
          children: []
        },
        {
          id: 't2',
          type: 'todo',
          done: false,
          ops: [{ insert: '未完成事项', attributes: {} }],
          children: []
        },
        {
          id: 'c1',
          type: 'code',
          language: 'Python',
          codeText: 'print("hello")\n',
          children: []
        },
        {
          id: 'co1',
          type: 'callout',
          emoji: '💡',
          children: [
            {
              id: 'co1-p',
              type: 'text',
              ops: [{ insert: '高亮提示内容', attributes: {} }],
              children: []
            }
          ]
        },
        {
          id: 'tbl1',
          type: 'table',
          columnsCount: 2,
          children: [
            { id: 'c11', type: 'table_cell', children: [{ id: 'p11', type: 'text', ops: [{ insert: '指标', attributes: {} }] }] },
            { id: 'c12', type: 'table_cell', children: [{ id: 'p12', type: 'text', ops: [{ insert: '说明 | 备注', attributes: {} }] }] },
            { id: 'c21', type: 'table_cell', children: [{ id: 'p21', type: 'text', ops: [{ insert: 'KD', attributes: {} }] }] },
            { id: 'c22', type: 'table_cell', children: [{ id: 'p22', type: 'text', ops: [{ insert: '关键词难度', attributes: {} }] }] }
          ]
        },
        {
          id: 'grid1',
          type: 'grid',
          children: [
            {
              id: 'col1',
              type: 'grid_column',
              children: [{ id: 'gp1', type: 'text', ops: [{ insert: '左栏文案', attributes: {} }] }]
            },
            {
              id: 'col2',
              type: 'grid_column',
              children: [{ id: 'gp2', type: 'text', ops: [{ insert: '右栏文案', attributes: {} }] }]
            }
          ]
        },
        {
          id: 'sync1',
          type: 'synced_source',
          children: [{ id: 'sp1', type: 'text', ops: [{ insert: '同步块内容', attributes: {} }] }]
        },
        {
          id: 'img1',
          type: 'image',
          token: 'boxcnIMG001',
          mimeType: 'image/jpeg',
          caption: '流量曲线图',
          src: 'https://internal-api-drive-stream.feishu.cn/img/1',
          children: []
        },
        {
          id: 'wb1',
          type: 'whiteboard',
          recordId: 'wb-rec-1',
          dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          mimeType: 'image/png',
          children: []
        },
        {
          id: 'div1',
          type: 'divider',
          children: []
        },
        {
          id: 'if1',
          type: 'iframe',
          url: 'https://example.com/embed',
          children: []
        },
        {
          id: 'f1',
          type: 'file',
          name: '外链清单.xlsx',
          children: []
        }
      ]
    }
  };

  const result = convertDocToMarkdown(sampleDoc, {
    includeFrontmatter: true,
    embedMode: 'assets',
    exportedAt: '2026-12-02T10:00:00.000Z'
  });

  const md = result.markdown;
  assert.strictEqual(result.title, '出海建站实操手册');
  assert.strictEqual(result.media.length, 2, 'Should register 1 image + 1 whiteboard');
  assert.strictEqual(result.media[0].assetPath, 'assets/img-001.jpg');
  assert.strictEqual(result.media[1].assetPath, 'assets/board-002.png');

  assert.ok(md.includes('source_url: "https://my.feishu.cn/wiki/EPlHwX8U6iU0oUkj72Ac1h9Snwh"'));
  assert.ok(md.includes('# 出海建站实操手册'));
  assert.ok(md.includes('## 一、核心步骤'));
  assert.ok(md.includes('折叠标题下的正文不会被丢失。'));
  assert.ok(md.includes('- 外层无序项\n  - 嵌套子项'));
  assert.ok(md.includes('1. 第一步\n2. 第二步'));
  assert.ok(md.includes('- [x] 已完成事项\n- [ ] 未完成事项'));
  assert.ok(md.includes('```python\nprint("hello")\n```'));
  assert.ok(md.includes('> 💡 高亮提示内容'));
  assert.ok(md.includes('| 指标 | 说明 \\| 备注 |\n| --- | --- |\n| KD | 关键词难度 |'));
  assert.ok(md.includes('左栏文案'));
  assert.ok(md.includes('右栏文案'));
  assert.ok(md.includes('同步块内容'));
  assert.ok(md.includes('![流量曲线图](assets/img-001.jpg)'));
  assert.ok(md.includes('![画板/图表](assets/board-002.png)'));
  assert.ok(md.includes('---'));
  assert.ok(md.includes('[嵌入网页](https://example.com/embed)'));
  assert.ok(md.includes('📎 附件：外链清单.xlsx'));
}

console.log('PASS: converter.test.js');
