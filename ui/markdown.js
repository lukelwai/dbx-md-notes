/*
 * Markdown 渲染器（无外部依赖，纯前端）—— 移植自 MIKO.MD 的独立渲染器并做本插件适配。
 * 暴露：
 *   window.MDNotes.renderMarkdown(src)        -> HTML 字符串（预览用，与旧接口兼容）
 *   window.MDNotes.renderWithBlocks(src)      -> {html, blocks:[{bs,be}]}（所见即所得用）
 *     - html 里每个顶层块包一层 <div class="wz-block" data-bs="N" data-be="M">，
 *       bs/be 是该块在源码里的起止行号（0-based、be 不含），供块级编辑映射回源码。
 * 支持：标题、粗斜/删除线、行内代码、围栏代码块（```sql 走 SQL 高亮）、引用、
 *       有序/无序列表（含嵌套）、任务列表、表格（对齐）、分隔线、链接、图片、段落、硬换行。
 * 图片规则（沿用本插件约定）：
 *   - assets/… 相对路径 -> <img class="md-img" data-src="…">，字节由 app.js 异步取（沙箱无磁盘权限）；
 *   - 外链 / 绝对路径 / data: 等 -> 降级成 <span class="md-img-ext">，不留破图。
 * 安全：文本先转义；javascript:/data:/file:/blob: 等不渲染成链接或图片。
 */
(function (global) {
  "use strict";

  var ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return ESC_MAP[c]; }); }

  /* ── 行内语法 ─────────────────────────────────────────────── */
  var PH = "\u0000", PHE = "\u0001";

  function findBracket(s, open) {
    var depth = 0;
    for (var j = open; j < s.length; j++) {
      var c = s.charAt(j);
      if (c === "\\") { j++; continue; }
      if (c === "[") depth++;
      else if (c === "]") { depth--; if (depth === 0) return j; }
    }
    return -1;
  }

  function parseLinkAt(s, open) {
    var close = findBracket(s, open);
    if (close < 0 || s.charAt(close + 1) !== "(") return null;
    var end = -1;
    for (var j = close + 2; j < s.length; j++) {
      var c = s.charAt(j);
      if (c === "\\") { j++; continue; }
      if (c === ")") { end = j; break; }
    }
    if (end < 0) return null;
    var label = s.slice(open + 1, close);
    var target = s.slice(close + 2, end).trim();
    var t = /^(\S+)\s+["'(].*$/.exec(target);
    if (t) target = t[1];
    return { label: label, target: target, end: end + 1 };
  }

  function unwrap(t) {
    t = String(t || "").trim();
    if (t.length > 1 && t.charAt(0) === "<" && t.charAt(t.length - 1) === ">") { t = t.slice(1, -1); }
    return t;
  }

  function classify(t) {
    var u = unwrap(t);
    if (!u) return { kind: "none", url: "" };
    var flat = u.replace(/[\u0000-\u0020]/g, "");
    if (/^(?:javascript|vbscript|data|file|blob|about):/i.test(flat)) { return { kind: "none", url: u }; }
    if (/^https?:\/\//i.test(u) || /^mailto:/i.test(u)) { return { kind: "external", url: u }; }
    if (/^[a-z][a-z0-9+.\-]*:/i.test(u)) { return { kind: "none", url: u }; }
    return { kind: "relative", url: u };
  }

  function relPath(u) {
    var out = unwrap(u).replace(/^\.\//, "");
    try { out = decodeURIComponent(out); } catch (e) { /* 非法编码保持原样 */ }
    return out;
  }

  // 本插件约定：相对图片走 data-src 占位，由 app.js 的 resolveMarkdownImages 补字节
  function imageHtml(link) {
    var alt = link.label.replace(/[*_~`]/g, "").trim();
    var cls = classify(link.target);
    var a = esc(alt);
    if (cls.kind !== "relative") { return '<span class="md-img-ext" title="' + esc(cls.url) + '">🖼 ' + (a || "外链图片") + "</span>"; }
    var rel = relPath(cls.url);
    // 只认 assets/ 下的相对图片，其它相对路径按外链降级（避免指向笔记目录外的文件）
    if (!/^assets\/[A-Za-z0-9._\-\/]+$/.test(rel)) { return '<span class="md-img-ext" title="' + esc(rel) + '">🖼 ' + (a || "图片") + "</span>"; }
    return '<img class="md-img" data-src="' + esc(rel) + '" alt="' + a + '">';
  }

  function linkHtml(link, opts) {
    var labelHtml = link.label ? inline(link.label, opts) : esc(unwrap(link.target));
    var cls = classify(link.target);
    if (cls.kind === "external") {
      return '<a class="md-link is-external" href="' + esc(cls.url) + '" target="_blank" rel="noopener" title="' + esc(cls.url) + '">' + labelHtml + "</a>";
    }
    if (cls.kind === "relative") {
      var rel = relPath(cls.url);
      if (/\.(md|markdown)$/i.test(rel.replace(/[#?].*$/, ""))) {
        return '<a class="md-link md-note-link" data-note="' + esc(rel) + '" title="' + esc(rel) + '">' + labelHtml + "</a>";
      }
    }
    return "<span>" + labelHtml + "</span>";
  }

  function emphasize(html) {
    return html
      .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[\s(])__(?=\S)([\s\S]*?\S)__(?=$|[\s).,;:!?])/g, "$1<strong>$2</strong>")
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>")
      .replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*/g, "$1<em>$2</em>")
      .replace(/(^|[^_\w])_(?=\S)([^_\n]*?\S)_(?=$|[^_\w])/g, "$1<em>$2</em>");
  }

  function inline(raw, opts) {
    var tokens = [], out = "", buf = "", i = 0;
    function flush() { if (buf) { out += esc(buf); buf = ""; } }
    function hold(html) { tokens.push(html); out += PH + (tokens.length - 1) + PHE; }
    while (i < raw.length) {
      var c = raw.charAt(i);
      if (c === "\\" && i + 1 < raw.length && /[\\`*_{}\[\]()#+\-.!~|>]/.test(raw.charAt(i + 1))) {
        buf += raw.charAt(i + 1); i += 2; continue;
      }
      if (c === "`") {
        var code = /^(`+)([\s\S]*?)\1/.exec(raw.slice(i));
        if (code) { flush(); hold("<code>" + esc(code[2]) + "</code>"); i += code[0].length; continue; }
      }
      if (c === "!" && raw.charAt(i + 1) === "[") {
        var img = parseLinkAt(raw, i + 1);
        if (img) { flush(); hold(imageHtml(img, opts)); i = img.end; continue; }
      }
      if (c === "[") {
        var lnk = parseLinkAt(raw, i);
        if (lnk) { flush(); hold(linkHtml(lnk, opts)); i = lnk.end; continue; }
      }
      buf += c; i++;
    }
    flush();
    return emphasize(out).replace(/\u0000(\d+)\u0001/g, function (_, n) { return tokens[+n]; });
  }

  /* ── 块级语法 ─────────────────────────────────────────────── */
  function listMatch(line) { return /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(line); }

  function isTableStart(lines, i) {
    if (i + 1 >= lines.length) return false;
    var head = lines[i];
    if (head.indexOf("|") < 0) return false;
    var sep = lines[i + 1];
    if (sep.indexOf("-") < 0 || !/^\s{0,3}\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(sep)) return false;
    return sep.indexOf("|") >= 0 || head.split("|").length > 2;
  }

  function splitRow(line) {
    var s = line.trim();
    if (s.charAt(0) === "|") s = s.slice(1);
    if (s.charAt(s.length - 1) === "|") s = s.slice(0, -1);
    var cells = [], cur = "", escNext = false;
    for (var k = 0; k < s.length; k++) {
      var ch = s.charAt(k);
      if (escNext) { cur += ch; escNext = false; continue; }
      if (ch === "\\") { escNext = true; continue; }
      if (ch === "|") { cells.push(cur); cur = ""; continue; }
      cur += ch;
    }
    cells.push(cur);
    return cells.map(function (c) { return c.trim(); });
  }

  function cellHtml(tag, text, align, opts) {
    return "<" + tag + (align ? ' style="text-align:' + align + '"' : "") + ">" + inline(text, opts) + "</" + tag + ">";
  }

  function parseTable(lines, start, opts) {
    var head = splitRow(lines[start]), sep = splitRow(lines[start + 1]);
    var align = sep.map(function (c) {
      var left = c.charAt(0) === ":", right = c.charAt(c.length - 1) === ":";
      if (left && right) return "center";
      if (right) return "right";
      if (left) return "left";
      return "";
    });
    var rows = [], i = start + 2;
    while (i < lines.length && lines[i].trim() && lines[i].indexOf("|") >= 0) { rows.push(splitRow(lines[i])); i++; }
    var html = '<div class="md-table-wrap"><table class="md-table"><thead><tr>';
    for (var c = 0; c < head.length; c++) html += cellHtml("th", head[c], align[c] || "", opts);
    html += "</tr></thead><tbody>";
    for (var r = 0; r < rows.length; r++) {
      html += "<tr>";
      for (var c2 = 0; c2 < head.length; c2++) html += cellHtml("td", rows[r][c2] == null ? "" : rows[r][c2], align[c2] || "", opts);
      html += "</tr>";
    }
    return { html: html + "</tbody></table></div>", next: i };
  }

  function isBlockStart(lines, i) {
    var l = lines[i];
    if (!l.trim()) return true;
    if (/^\s{0,3}(#{1,6})\s+/.test(l)) return true;
    if (/^\s{0,3}(`{3,}|~{3,})/.test(l)) return true;
    if (/^\s{0,3}>/.test(l)) return true;
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(l)) return true;
    if (listMatch(l)) return true;
    return isTableStart(lines, i);
  }

  function parseList(lines, start, opts) {
    var first = listMatch(lines[start]);
    var baseIndent = first[1].length;
    var ordered = /\d/.test(first[2]);
    var items = [], i = start;
    while (i < lines.length) {
      var m = listMatch(lines[i]);
      if (!m) {
        if (!lines[i].trim()) {
          var j = i + 1;
          while (j < lines.length && !lines[j].trim()) j++;
          var nm = j < lines.length ? listMatch(lines[j]) : null;
          if (nm && nm[1].length >= baseIndent && /\d/.test(nm[2]) === ordered) { i = j; continue; }
        }
        break;
      }
      if (m[1].length < baseIndent) break;
      if (m[1].length > baseIndent) {
        if (!items.length) break;
        var cut = Math.min(m[1].length, baseIndent + 2);
        var item = items[items.length - 1];
        while (i < lines.length) {
          var mm = listMatch(lines[i]);
          if (mm && mm[1].length <= baseIndent) break;
          if (!lines[i].trim()) { i++; continue; }
          item.extra.push(lines[i].slice(Math.min(cut, lines[i].length)));
          i++;
        }
        continue;
      }
      if (m[1].length === baseIndent && /\d/.test(m[2]) !== ordered) break;
      var current = { content: m[3], extra: [], ordered: /\d/.test(m[2]) };
      items.push(current);
      i++;
      while (i < lines.length) {
        if (!lines[i].trim() || listMatch(lines[i])) break;
        var ind = /^\s*/.exec(lines[i])[0].length;
        if (ind < baseIndent + 2) break;
        current.extra.push(lines[i].slice(baseIndent + 2));
        i++;
      }
    }
    var tag = ordered ? "ol" : "ul";
    var html = '<' + tag + ' class="md-' + tag + '">';
    for (var k = 0; k < items.length; k++) {
      var it = items[k];
      var task = /^\[([ xX])\]\s+/.exec(it.content);
      var inner;
      if (task) {
        var body = inline(it.content.slice(task[0].length), opts);
        var extra = it.extra.length ? renderBlocks(it.extra, opts) : "";
        inner = '<span class="md-task"><span class="md-task-box' + (task[1] === " " ? "" : " is-done") + '"></span>' + body + "</span>" + extra;
      } else {
        var inner2 = [it.content].concat(it.extra);
        inner = renderBlocks(inner2, opts);
        if (/^<p>[\s\S]*<\/p>$/.test(inner)) { inner = inner.slice(3, -4); }
      }
      html += "<li" + (task ? ' class="md-task-item"' : "") + ">" + inner + "</li>";
    }
    return { html: html + "</" + tag + ">", next: i };
  }

  function codeHtml(code, lang, opts) {
    var label = lang ? '<span class="md-code-lang">' + esc(lang) + "</span>" : "";
    var inner;
    if (lang && /^sql/i.test(lang) && global.MDNotes && typeof global.MDNotes.highlightSQL === "function") {
      try { inner = global.MDNotes.highlightSQL(code); }
      catch (e) { inner = esc(code); }
    } else { inner = esc(code); }
    return '<pre class="md-code"' + (lang ? ' data-lang="' + esc(lang) + '"' : "") + ">" + label + "<code>" + inner + "</code></pre>";
  }

  function paragraph(lines, opts) {
    var html = "";
    for (var k = 0; k < lines.length; k++) {
      var hard = / {2,}$/.test(lines[k]);
      html += inline(lines[k].replace(/[ \t]+$/, ""), opts);
      if (k < lines.length - 1) { html += hard ? "<br>" : " "; }
    }
    return html;
  }

  /** 渲染一个行数组；opts.wz && top 时，把每个顶层块包成带行范围的 div。 */
  function renderBlocks(lines, opts, top) {
    var out = [], blocks = [], i = 0;
    function emit(html, start, end) {
      if (top && opts && opts.wz) {
        blocks.push({ bs: start, be: end });
        out.push('<div class="wz-block" data-bs="' + start + '" data-be="' + end + '">' + html + "</div>");
      } else {
        out.push(html);
      }
    }
    while (i < lines.length) {
      var line = lines[i];
      if (!line.trim()) { i++; continue; }

      var start = i;
      var fence = /^\s{0,3}(`{3,}|~{3,})\s*([^`\s]*)\s*$/.exec(line);
      if (fence) {
        var ch = fence[1].charAt(0), len = fence[1].length, body = [];
        var closeRe = new RegExp("^\\s{0,3}" + (ch === "`" ? "`" : "~") + "{" + len + ",}\\s*$");
        i++;
        while (i < lines.length && !closeRe.test(lines[i])) { body.push(lines[i]); i++; }
        if (i < lines.length) { i++; }
        emit(codeHtml(body.join("\n"), fence[2] || "", opts), start, i);
        continue;
      }

      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) { emit("<hr>", start, i + 1); i++; continue; }

      var h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (h) {
        emit("<h" + h[1].length + ">" + inline(h[2], opts) + "</h" + h[1].length + ">", start, i + 1);
        i++; continue;
      }

      if (isTableStart(lines, i)) {
        var table = parseTable(lines, i, opts);
        emit(table.html, start, table.next);
        i = table.next; continue;
      }

      if (/^\s{0,3}>/.test(line)) {
        var quote = [];
        while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s{0,3}>\s?/, "")); i++;
        }
        emit("<blockquote>" + renderBlocks(quote, opts) + "</blockquote>", start, i);
        continue;
      }

      if (listMatch(line)) {
        var list = parseList(lines, i, opts);
        emit(list.html, start, list.next);
        i = list.next; continue;
      }

      var para = [];
      while (i < lines.length && !isBlockStart(lines, i)) { para.push(lines[i]); i++; }
      if (!para.length) { para.push(lines[i]); i++; }
      emit("<p>" + paragraph(para, opts) + "</p>", start, i);
    }
    return (top && opts && opts.wz) ? { html: out.join("\n"), blocks: blocks } : out.join("\n");
  }

  function normalize(src) { return String(src == null ? "" : src).replace(/\r\n?/g, "\n").replace(/\t/g, "    "); }

  function renderMarkdown(src, options) {
    var text = normalize(src);
    if (!text.trim()) return "";
    return renderBlocks(text.split("\n"), options || {});
  }

  function renderWithBlocks(src, options) {
    var text = normalize(src);
    if (!text.trim()) { return { html: "", blocks: [] }; }
    var opts = options || {};
    opts.wz = true;
    return renderBlocks(text.split("\n"), opts, true);
  }

  global.MDNotes = global.MDNotes || {};
  global.MDNotes.renderMarkdown = renderMarkdown;
  global.MDNotes.renderWithBlocks = renderWithBlocks;
  global.MDNotes.markdownVersion = "miko-1.0";
})(typeof window !== "undefined" ? window : globalThis);
