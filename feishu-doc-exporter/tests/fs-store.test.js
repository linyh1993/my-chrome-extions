'use strict';

const assert = require('assert');
const {
  sanitizeSubdir,
  buildTargetPaths,
  writeExportToDirectory
} = require('../shared/fs-store.js');

// 1. Subdirectory & Windows-safe segment sanitization (no traversal, no trailing dots/spaces, MAX_PATH safe)
{
  assert.strictEqual(sanitizeSubdir('feishu-exports'), 'feishu-exports');
  assert.strictEqual(sanitizeSubdir('../evil/..\\docs/sub*dir/'), 'evil/docs/sub_dir');
  assert.strictEqual(sanitizeSubdir('   ///  '), 'feishu-exports');

  const longTitle = `${'很长的飞书文档标题测试'.repeat(12)}   ...`;
  const longPaths = buildTargetPaths(longTitle, { createSubfolder: true, downloadSubdir: 'feishu-exports' });
  assert.ok(longPaths.baseName.length <= 72, `Expected baseName <= 72, got ${longPaths.baseName.length}`);
  assert.ok(!/[.\s]$/.test(longPaths.baseName), 'baseName must not end with dot or whitespace');
  assert.ok(longPaths.downloadMarkdownPath.length < 180, 'Download path must stay safely below Windows MAX_PATH');

  const reserved = buildTargetPaths('CON', { createSubfolder: true });
  assert.strictEqual(reserved.baseName, 'feishu-doc');
}

// 2. Target path generation (subfolder enabled vs disabled)
{
  const withSub = buildTargetPaths('全自动化月上百站：实战SOP', {
    createSubfolder: true,
    downloadSubdir: 'feishu-exports'
  });
  assert.deepStrictEqual(withSub.folderSegments, ['全自动化月上百站：实战SOP']);
  assert.strictEqual(withSub.markdownFilename, '全自动化月上百站：实战SOP.md');
  assert.strictEqual(
    withSub.downloadMarkdownPath,
    'feishu-exports/全自动化月上百站：实战SOP/全自动化月上百站：实战SOP.md'
  );
  assert.strictEqual(
    withSub.downloadAssetPath('assets/img-001.png'),
    'feishu-exports/全自动化月上百站：实战SOP/assets/img-001.png'
  );

  const flat = buildTargetPaths('单篇笔记', {
    createSubfolder: false,
    downloadSubdir: 'my-docs'
  });
  assert.deepStrictEqual(flat.folderSegments, []);
  assert.strictEqual(flat.downloadMarkdownPath, 'my-docs/单篇笔记.md');
  assert.strictEqual(flat.downloadAssetPath('assets/img-002.jpg'), 'my-docs/assets/img-002.jpg');
}

// 3. Direct FileSystemDirectoryHandle writing (unpacked Markdown + assets)
function createMockDirHandle(name) {
  const dirs = new Map();
  const files = new Map();
  return {
    name,
    dirs,
    files,
    async getDirectoryHandle(subName, opts) {
      if (!dirs.has(subName)) {
        if (!opts || !opts.create) throw new Error(`Dir not found: ${subName}`);
        dirs.set(subName, createMockDirHandle(subName));
      }
      return dirs.get(subName);
    },
    async getFileHandle(fileName, opts) {
      if (!files.has(fileName) && (!opts || !opts.create)) {
        throw new Error(`File not found: ${fileName}`);
      }
      return {
        async createWritable() {
          const chunks = [];
          let closed = false;
          return {
            async write(data) {
              chunks.push(data);
            },
            async close() {
              closed = true;
              files.set(fileName, { chunks, closed });
            }
          };
        }
      };
    }
  };
}

(async () => {
  const rootHandle = createMockDirHandle('exports');
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

  const result = await writeExportToDirectory(rootHandle, {
    folderSegments: ['飞书实战文档'],
    markdownFilename: '飞书实战文档.md',
    markdown: '# 飞书实战文档\n\n![图1](assets/img-001.png)\n',
    assets: [
      { name: 'assets/img-001.png', data: pngBytes }
    ]
  });

  assert.strictEqual(result.folderName, '飞书实战文档');
  assert.strictEqual(result.assetCount, 1);

  const docDir = rootHandle.dirs.get('飞书实战文档');
  assert.ok(docDir, 'Expected document subfolder');
  const mdRecord = docDir.files.get('飞书实战文档.md');
  assert.ok(mdRecord && mdRecord.closed, 'Expected closed Markdown file');
  assert.strictEqual(mdRecord.chunks[0], '# 飞书实战文档\n\n![图1](assets/img-001.png)\n');

  const assetsDir = docDir.dirs.get('assets');
  assert.ok(assetsDir, 'Expected assets subfolder');
  const imgRecord = assetsDir.files.get('img-001.png');
  assert.ok(imgRecord && imgRecord.closed, 'Expected closed image file');
  assert.deepStrictEqual(Array.from(imgRecord.chunks[0]), [0x89, 0x50, 0x4e, 0x47]);

  console.log('PASS: fs-store.test.js');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
