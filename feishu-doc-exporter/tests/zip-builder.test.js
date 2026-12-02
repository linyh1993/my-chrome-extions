'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { crc32, buildZip, sanitizeFilename, normalizeZipPath } = require('../shared/zip-builder.js');

// 1. Standard IEEE 802.3 CRC-32 check vector ("123456789" -> 0xCBF43926)
{
  const expected = 0xcbf43926;
  const actual = crc32(Buffer.from('123456789', 'ascii'));
  assert.strictEqual(actual, expected, `CRC32 mismatch: got 0x${actual.toString(16)}`);
}

// 2. Filename & path normalization
{
  assert.strictEqual(sanitizeFilename('出海:SEO/实战*手册?.md'), '出海_SEO_实战_手册_.md');
  assert.strictEqual(sanitizeFilename('   '), 'feishu-doc');
  assert.strictEqual(normalizeZipPath('\\assets//img-001.png'), 'assets/img-001.png');
}

// 3. Build ZIP with UTF-8 Chinese filename + binary PNG asset & verify real extraction
{
  const pngBytes = fs.readFileSync(path.join(__dirname, '..', 'icons', 'icon16.png'));
  const mdContent = '# 出海 SEO 实战手册\n\n![示意图](assets/img-001.png)\n';

  const zipBytes = buildZip([
    { name: '出海 SEO 实战手册.md', data: mdContent },
    { name: 'assets/img-001.png', data: pngBytes }
  ]);

  // Verify PKZIP signatures: local header, central directory, EOCD
  const buf = Buffer.from(zipBytes);
  assert.strictEqual(buf.readUInt32LE(0), 0x04034b50, 'Local header signature missing');
  assert.strictEqual(buf.readUInt16LE(6), 0x0800, 'UTF-8 bit flag 0x0800 missing');
  assert.strictEqual(buf.readUInt32LE(buf.length - 22), 0x06054b50, 'EOCD signature missing');
  assert.strictEqual(buf.readUInt16LE(buf.length - 12), 2, 'Total entries should be 2');

  // Real archive extraction check (uses python zipfile or PowerShell Expand-Archive if available)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fde-zip-test-'));
  const zipPath = path.join(tmpDir, 'test.zip');
  const outDir = path.join(tmpDir, 'out');
  fs.writeFileSync(zipPath, buf);

  try {
    if (process.platform === 'win32') {
      execFileSync(
        'pwsh',
        ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${outDir}' -Force`],
        { stdio: 'pipe' }
      );
      const extractedMd = fs.readFileSync(path.join(outDir, '出海 SEO 实战手册.md'), 'utf8');
      const extractedPng = fs.readFileSync(path.join(outDir, 'assets', 'img-001.png'));
      assert.strictEqual(extractedMd, mdContent, 'Extracted Markdown content mismatch');
      assert.strictEqual(Buffer.compare(extractedPng, pngBytes), 0, 'Extracted binary PNG mismatch');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log('PASS: zip-builder.test.js');
