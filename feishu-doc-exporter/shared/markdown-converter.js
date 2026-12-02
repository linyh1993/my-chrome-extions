/**
 * Feishu / Lark Document Block Tree -> Markdown Converter.
 * Zero external dependencies. Works in Browser and Node.js.
 */
(function initMarkdownConverter(root) {
  'use strict';

  function safeDecodeUri(raw) {
    if (typeof raw !== 'string') return '';
    try {
      // Feishu frequently stores link attributes percent-encoded (e.g. https%3A%2F%2F...)
      if (/^https?%3A%2F%2F/i.test(raw) || /^mailto%3A/i.test(raw)) {
        return decodeURIComponent(raw);
      }
      return raw;
    } catch (_) {
      return raw;
    }
  }

  function wrapInlineFormatting(text, prefix, suffix) {
    if (!text) return '';
    const leadMatch = text.match(/^(\s*)/);
    const trailMatch = text.match(/(\s*)$/);
    const lead = leadMatch ? leadMatch[1] : '';
    const trail = trailMatch ? trailMatch[1] : '';
    const core = text.slice(lead.length, text.length - trail.length);
    if (!core) return text;
    return `${lead}${prefix}${core}${suffix}${trail}`;
  }

  function formatInlineCode(text) {
    if (!text) return '';
    const maxRun = Math.max(
      0,
      ...(text.match(/`+/g) || []).map((m) => m.length)
    );
    const fence = '`'.repeat(maxRun + 1);
    const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
    return `${fence}${pad}${text}${pad}${fence}`;
  }

  function escapeMarkdownLinkText(text) {
    return String(text || '').replace(/([\[\]])/g, '\\$1');
  }

  function escapeMarkdownLinkUrl(url) {
    return String(url || '').replace(/\s/g, '%20').replace(/\)/g, '%29');
  }

  function parseInlineComponent(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  /**
   * Convert Feishu zoneState.content.ops into inline Markdown.
   */
  function opsToMarkdown(ops, fallbackPlainText) {
    if (!Array.isArray(ops) || ops.length === 0) {
      return String(fallbackPlainText || '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    }

    const parts = [];
    for (const op of ops) {
      if (!op || typeof op !== 'object') continue;
      const attrs = op.attributes && typeof op.attributes === 'object' ? op.attributes : {};

      if (attrs.fixEnter || attrs.lmkr) {
        continue;
      }

      if (attrs.equation) {
        const eq = String(attrs.equation).trim();
        if (eq) parts.push(`$${eq}$`);
        continue;
      }

      if (attrs['inline-component']) {
        const comp = parseInlineComponent(attrs['inline-component']);
        if (comp) {
          const data = comp.data || {};
          if (comp.type === 'mention_doc' && data.raw_url) {
            const title = escapeMarkdownLinkText(data.title || data.raw_url);
            parts.push(`[${title}](${escapeMarkdownLinkUrl(safeDecodeUri(data.raw_url))})`);
            continue;
          }
          if (data.title && data.url) {
            parts.push(`[${escapeMarkdownLinkText(data.title)}](${escapeMarkdownLinkUrl(safeDecodeUri(data.url))})`);
            continue;
          }
          if (data.name || data.title || data.text) {
            parts.push(String(data.name || data.title || data.text));
            continue;
          }
        }
      }

      let insert = typeof op.insert === 'string' ? op.insert : '';
      if (!insert || insert === '\n') continue;
      // Strip trailing soft newline inside single block op
      insert = insert.replace(/\r\n/g, '\n');

      let segment = insert;

      if (attrs.inlineCode || attrs.code) {
        segment = formatInlineCode(segment);
      } else {
        if (attrs.bold) {
          segment = wrapInlineFormatting(segment, '**', '**');
        }
        if (attrs.italic) {
          segment = wrapInlineFormatting(segment, '*', '*');
        }
        if (attrs.strikethrough || attrs.strike) {
          segment = wrapInlineFormatting(segment, '~~', '~~');
        }
      }

      if (attrs.link) {
        const href = safeDecodeUri(attrs.link);
        if (href) {
          const label = escapeMarkdownLinkText(segment.trim() || href);
          segment = `[${label}](${escapeMarkdownLinkUrl(href)})`;
        }
      }

      parts.push(segment);
    }

    const result = parts.join('').replace(/\n+$/, '');
    if (!result && fallbackPlainText) {
      return String(fallbackPlainText).replace(/\r\n/g, '\n').replace(/\n+$/, '');
    }
    return result;
  }

  function makeCodeFence(codeText, language) {
    const body = String(codeText || '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    const backtickRuns = body.match(/`{3,}/g) || [];
    const maxTicks = backtickRuns.reduce((max, s) => Math.max(max, s.length), 2);
    const fence = '`'.repeat(maxTicks + 1);
    const lang = String(language || '').trim().toLowerCase().replace(/[^a-z0-9_+#.-]/g, '');
    return `${fence}${lang}\n${body}\n${fence}`;
  }

  function prefixBlockquote(md) {
    const trimmed = String(md || '').trim();
    if (!trimmed) return '';
    return trimmed
      .split('\n')
      .map((line) => (line.trim() === '' ? '>' : `> ${line}`))
      .join('\n');
  }

  function indentLines(text, spaces) {
    const pad = ' '.repeat(spaces);
    return String(text || '')
      .split('\n')
      .map((line) => (line === '' ? '' : `${pad}${line}`))
      .join('\n');
  }

  function sanitizeCellText(md) {
    return String(md || '')
      .trim()
      .replace(/\r\n/g, '\n')
      .replace(/\n{2,}/g, '<br><br>')
      .replace(/\n/g, '<br>')
      .replace(/\|/g, '\\|');
  }

  function formatYamlValue(value) {
    const str = String(value || '').replace(/\r?\n/g, ' ').trim();
    if (!str) return '""';
    if (/[:#\[\]{}&*!|>'"%@`]/.test(str) || /^\s|\s$/.test(str)) {
      return JSON.stringify(str);
    }
    return str;
  }

  function inferExtension(mimeType, name, url) {
    const mimeMap = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/gif': 'gif',
      'image/webp': 'webp',
      'image/svg+xml': 'svg',
      'image/bmp': 'bmp',
      'image/avif': 'avif'
    };
    const normMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
    if (mimeMap[normMime]) return mimeMap[normMime];

    const fromName = String(name || '').match(/\.([a-zA-Z0-9]{2,5})$/);
    if (fromName) return fromName[1].toLowerCase();

    const fromUrl = String(url || '').split('?')[0].match(/\.([a-zA-Z0-9]{2,5})$/);
    if (fromUrl) return fromUrl[1].toLowerCase();

    return 'png';
  }

  function createMediaKey(block) {
    return block.token || block.id || block.recordId || block.src || '';
  }

  /**
   * Convert a normalized Feishu document object into Markdown + media list.
   *
   * @param {Object} doc - { title, url, engine, rootBlock }
   * @param {Object} options - { includeFrontmatter, assetMap, embedMode, exportedAt }
   *   assetMap: optional Map or plain object mapping mediaKey -> localPath or dataUrl
   */
  function convertDocToMarkdown(doc, options = {}) {
    const includeFrontmatter = options.includeFrontmatter !== false;
    const assetMap = options.assetMap || {};
    const exportedAt = options.exportedAt || new Date().toISOString();

    const mediaItems = [];
    const mediaIndexByKey = new Map();
    const stats = {
      blocks: 0,
      images: 0,
      whiteboards: 0,
      tables: 0,
      codeBlocks: 0,
      files: 0
    };

    function getMappedAsset(key) {
      if (!key) return null;
      if (assetMap instanceof Map) return assetMap.get(key) || null;
      return assetMap[key] || null;
    }

    function registerMedia(block, kind) {
      const key = createMediaKey(block) || `${kind}-${mediaItems.length + 1}`;
      if (mediaIndexByKey.has(key)) {
        return mediaItems[mediaIndexByKey.get(key)];
      }
      const index = mediaItems.length + 1;
      const ext = inferExtension(block.mimeType, block.name, block.src || block.originSrc);
      const prefix = kind === 'whiteboard' ? 'board' : 'img';
      const defaultPath = `assets/${prefix}-${String(index).padStart(3, '0')}.${ext}`;
      const item = {
        key,
        kind,
        index,
        token: block.token || '',
        recordId: block.recordId || block.id || '',
        name: block.name || '',
        caption: block.caption || '',
        mimeType: block.mimeType || '',
        src: block.src || '',
        originSrc: block.originSrc || '',
        dataUrl: block.dataUrl || '',
        assetPath: defaultPath
      };
      mediaIndexByKey.set(key, mediaItems.length);
      mediaItems.push(item);
      return item;
    }

    function renderBlocks(blocks, depth) {
      if (!Array.isArray(blocks) || blocks.length === 0) return '';
      const chunks = [];
      let orderedCounter = 0;

      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        if (!block || typeof block !== 'object') continue;

        if (block.type === 'ordered') {
          const explicitSeq = block.seq && /^\d+$/.test(String(block.seq))
            ? Number.parseInt(String(block.seq), 10)
            : null;
          orderedCounter = explicitSeq !== null ? explicitSeq : orderedCounter + 1;
        } else {
          orderedCounter = 0;
        }

        const rendered = renderBlock(block, depth, orderedCounter);
        if (!rendered) continue;

        const prevType = i > 0 && blocks[i - 1] ? blocks[i - 1].type : null;
        const isList = block.type === 'bullet' || block.type === 'ordered' || block.type === 'todo';
        const prevIsList = prevType === 'bullet' || prevType === 'ordered' || prevType === 'todo';

        if (chunks.length > 0) {
          // Keep consecutive list items tight; separate other blocks with blank line
          chunks.push(isList && prevIsList ? '\n' : '\n\n');
        }
        chunks.push(rendered);
      }

      return chunks.join('');
    }

    function renderTable(block) {
      stats.tables += 1;
      const children = Array.isArray(block.children) ? block.children : [];

      // Support DOM-extracted rows directly (block.rows = string[][])
      let grid = null;
      if (Array.isArray(block.rows) && block.rows.length > 0) {
        grid = block.rows.map((row) => row.map((cell) => sanitizeCellText(cell)));
      } else if (children.length > 0) {
        const colCount = Math.max(
          1,
          Number(block.columnsCount) || Number(block.cols) || 1
        );
        grid = [];
        for (let i = 0; i < children.length; i += colCount) {
          const slice = children.slice(i, i + colCount);
          const row = slice.map((cell) => {
            if (cell.type === 'table_cell') {
              const cellMd = renderBlocks(cell.children || [], 0);
              return sanitizeCellText(cellMd || opsToMarkdown(cell.ops, cell.plainText));
            }
            return sanitizeCellText(renderBlock(cell, 0, 0));
          });
          while (row.length < colCount) row.push('');
          grid.push(row);
        }
      }

      if (!grid || grid.length === 0) return '';
      const colCount = grid.reduce((max, r) => Math.max(max, r.length), 1);
      const normalized = grid.map((r) => {
        const copy = r.slice();
        while (copy.length < colCount) copy.push('');
        return copy;
      });

      const header = normalized[0];
      const sep = Array(colCount).fill('---');
      const lines = [
        `| ${header.join(' | ')} |`,
        `| ${sep.join(' | ')} |`
      ];
      for (let r = 1; r < normalized.length; r++) {
        lines.push(`| ${normalized[r].join(' | ')} |`);
      }
      return lines.join('\n');
    }

    function renderImage(block, kind) {
      if (kind === 'whiteboard') {
        stats.whiteboards += 1;
      } else {
        stats.images += 1;
      }

      const item = registerMedia(block, kind);
      const mapped = getMappedAsset(item.key);
      const resolvedUrl =
        mapped ||
        (options.embedMode === 'dataurl' && item.dataUrl ? item.dataUrl : '') ||
        (options.embedMode === 'assets' ? item.assetPath : '') ||
        item.src ||
        item.originSrc ||
        item.assetPath;

      const altText = escapeMarkdownLinkText(
        item.caption || item.name || (kind === 'whiteboard' ? '画板/图表' : `image-${item.index}`)
      );

      if (!resolvedUrl) {
        return `> [图片未加载: ${altText}]`;
      }
      return `![${altText}](${escapeMarkdownLinkUrl(resolvedUrl)})`;
    }

    function renderBlock(block, depth, orderedNumber) {
      stats.blocks += 1;
      const type = String(block.type || 'text').toLowerCase();
      const children = Array.isArray(block.children) ? block.children : [];

      if (type === 'page') {
        return renderBlocks(children, 0);
      }

      if (type === 'divider') {
        return '---';
      }

      const headingMatch = type.match(/^heading([1-9])$/);
      if (headingMatch) {
        const level = Number.parseInt(headingMatch[1], 10);
        const text = opsToMarkdown(block.ops, block.plainText).trim();
        const headLine = level <= 6
          ? `${'#'.repeat(level)} ${text}`
          : (text ? `**${text}**` : '');
        const childMd = renderBlocks(children, depth);
        if (headLine && childMd) return `${headLine}\n\n${childMd}`;
        return headLine || childMd;
      }

      if (type === 'text') {
        const text = opsToMarkdown(block.ops, block.plainText);
        const childMd = renderBlocks(children, depth);
        if (text && childMd) return `${text}\n\n${childMd}`;
        return text || childMd;
      }

      if (type === 'bullet' || type === 'ordered' || type === 'todo') {
        const text = opsToMarkdown(block.ops, block.plainText);
        let marker = '-';
        if (type === 'ordered') {
          marker = `${orderedNumber || 1}.`;
        } else if (type === 'todo') {
          marker = block.done ? '- [x]' : '- [ ]';
        }
        const indent = '  '.repeat(depth);
        const firstLine = `${indent}${marker} ${text}`.trimEnd();

        if (children.length === 0) {
          return firstLine;
        }
        const childMd = renderBlocks(children, depth + 1);
        if (!childMd) return firstLine;

        // Child list items already have their own indentation; non-list children need indenting
        const allChildrenAreLists = children.every((c) =>
          c && (c.type === 'bullet' || c.type === 'ordered' || c.type === 'todo')
        );
        if (allChildrenAreLists) {
          return `${firstLine}\n${childMd}`;
        }
        return `${firstLine}\n${indentLines(childMd, (depth + 1) * 2)}`;
      }

      if (type === 'code') {
        stats.codeBlocks += 1;
        const codeText = block.codeText != null
          ? block.codeText
          : (block.plainText != null ? block.plainText : opsToMarkdown(block.ops, ''));
        return makeCodeFence(codeText, block.language);
      }

      if (type === 'quote' || type === 'quote_container') {
        const ownText = opsToMarkdown(block.ops, block.plainText);
        const childMd = renderBlocks(children, 0);
        const combined = [ownText, childMd].filter(Boolean).join('\n\n');
        return prefixBlockquote(combined);
      }

      if (type === 'callout') {
        const emoji = block.emoji ? `${block.emoji} ` : '';
        const ownText = opsToMarkdown(block.ops, block.plainText);
        const childMd = renderBlocks(children, 0);
        const combined = [ownText, childMd].filter(Boolean).join('\n\n');
        if (!combined) return '';
        const withEmoji = emoji ? `${emoji}${combined}` : combined;
        return prefixBlockquote(withEmoji);
      }

      if (type === 'table') {
        return renderTable(block);
      }

      if (type === 'table_cell') {
        return renderBlocks(children, 0);
      }

      if (type === 'grid' || type === 'grid_column' || type === 'synced_source') {
        return renderBlocks(children, depth);
      }

      if (type === 'image') {
        return renderImage(block, 'image');
      }

      if (type === 'whiteboard' || type === 'diagram' || type === 'mindnote' || type === 'isv') {
        if (block.dataUrl || block.src || block.originSrc) {
          return renderImage(block, 'whiteboard');
        }
        const fallbackText = opsToMarkdown(block.ops, block.plainText).trim();
        const childMd = renderBlocks(children, 0);
        if (fallbackText || childMd) {
          return prefixBlockquote([`[${type}]`, fallbackText, childMd].filter(Boolean).join('\n\n'));
        }
        return `> [${type} 块 - 请在飞书原文档中查看交互内容]`;
      }

      if (type === 'file') {
        stats.files += 1;
        const name = block.name || '附件';
        const url = block.downloadUrl || block.url || '';
        return url
          ? `[📎 ${escapeMarkdownLinkText(name)}](${escapeMarkdownLinkUrl(url)})`
          : `> 📎 附件：${name}`;
      }

      if (type === 'view') {
        return renderBlocks(children, depth);
      }

      if (type === 'iframe') {
        const url = safeDecodeUri(block.url || '');
        if (!url) return '';
        return `[嵌入网页](${escapeMarkdownLinkUrl(url)})`;
      }

      if (type === 'sheet' || type === 'bitable') {
        if (Array.isArray(block.rows) && block.rows.length > 0) {
          return renderTable(block);
        }
        const title = block.name || block.plainText || (type === 'sheet' ? '飞书电子表格' : '飞书多维表格');
        return `> 📊 [${title}]（嵌入表格，建议在飞书原文档导出为 xlsx/csv）`;
      }

      // Graceful fallback: never silently discard readable text or children
      const fallbackText = opsToMarkdown(block.ops, block.plainText);
      const childMd = renderBlocks(children, depth);
      if (fallbackText && childMd) return `${fallbackText}\n\n${childMd}`;
      return fallbackText || childMd;
    }

    const rootBlock = doc && doc.rootBlock ? doc.rootBlock : { type: 'page', children: [] };
    const title = String(
      (doc && doc.title) ||
      opsToMarkdown(rootBlock.ops, rootBlock.plainText) ||
      '未命名飞书文档'
    ).trim();

    const bodyMd = renderBlock(rootBlock, 0, 0).trim();

    const sections = [];
    if (includeFrontmatter) {
      const fm = [
        '---',
        `title: ${formatYamlValue(title)}`,
        `source_url: ${formatYamlValue(doc && doc.url ? doc.url : '')}`,
        `exported_at: ${formatYamlValue(exportedAt)}`,
        `exporter: feishu-doc-exporter`,
        '---'
      ].join('\n');
      sections.push(fm);
    }

    // Add top-level H1 title if body doesn't already start with the exact same H1
    const firstLine = (bodyMd.split('\n')[0] || '').trim();
    if (title && firstLine !== `# ${title}`) {
      sections.push(`# ${title}`);
    }

    if (bodyMd) {
      sections.push(bodyMd);
    }

    return {
      title,
      markdown: `${sections.join('\n\n')}\n`,
      media: mediaItems,
      stats
    };
  }

  const api = {
    safeDecodeUri,
    opsToMarkdown,
    makeCodeFence,
    inferExtension,
    convertDocToMarkdown
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.FeishuMarkdownConverter = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
