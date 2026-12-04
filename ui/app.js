/*
 * AI.MD 笔记 主逻辑
 * 依赖（按 index.html 加载顺序）：sql-highlight.js、markdown.js、storage.js
 *
 * 本版修复：
 *  - 笔记丢失：存储层多后端探测 + 写入失败可见；仅在「确实没有任何数据」时才初始化示例
 *  - 目录树：笔记/文件夹图标区分、支持移动到任意文件夹（对话框 + 拖拽）、右键菜单
 *  - 导出：文件名安全化、重名处理、沙箱禁用下载时降级为「可复制」弹窗、支持文件夹导出 zip
 *  - 体验：状态栏（存储后端/字数/视图切换）、空状态、Toast、快捷键、明暗主题跟随 DBX
 */
(function () {
  "use strict";

  var S = window.MDNotes.storage;
  function $(id) { return document.getElementById(id); }

  /**
   * 安全绑定：元素不存在时记一条诊断日志并跳过，绝不抛错中断启动。
   * 历史事故：index.html 里 `btn-copy-sql` 被注释掉，而 bindEvents 里仍写
   *   `$("btn-copy-sql").onclick = copySqlToDbx;`
   * → TypeError: Cannot set properties of null
   * → bindEvents 在这里中断（后面 40 多个绑定全部没执行）
   * → boot() 第一行就抛错 → applyTheme/renderStatus/S.init 从未执行
   * → 表现为「所有按钮点不动 + 存储状态一直停在 unknown + 笔记永远不落盘」。
   * 现在改成：缺元素只记日志，不再连坐后面所有绑定。
   */
  function on(id, evName, handler, optional) {
    var el = $(id);
    if (!el) {
      S.log("绑定 " + evName + " → #" + id, optional ? null : false,
        optional
          ? "元素不存在（HTML 里未启用），该功能按未启用处理"
          : "DOM 中不存在该元素（被注释/删除），该功能不可用；其余绑定不受影响（已不再连坐）");
      return null;
    }
    el[evName] = handler;
    return el;
  }
  function click(id, handler, optional) { return on(id, "onclick", handler, optional); }

  /** 页面级错误捕获：任何未捕获异常都进置顶诊断条，不再静默失败 */
  window.addEventListener("error", function (e) {
    var where = (e && e.filename)
      ? " @ " + String(e.filename).split(/[\\/]/).pop() + ":" + (e.lineno || 0) + ":" + (e.colno || 0)
      : "";
    S.log("页面 JS 错误", false, ((e && e.message) || "未知错误") + where);
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e && e.reason;
    S.log("未处理的 Promise 异常", false, (r && (r.message || r.stack)) || String(r));
  });

  var state = {
    nodes: [],        // [{id,type:'folder'|'note',name,parentId,content,createdAt,updatedAt}]
    activeId: null,
    expanded: {},
    view: "live",
    query: "",
    loaded: false,
    // 本会话内【用户显式删掉】的节点 id（删文件夹时含其全部子节点）。
    // 只累积、不清理：多带一次已删的 id 是无害的，而漏带就会让删除不生效。
    // 后端只认这个列表，绝不把「快照里没有」当成删除 —— 否则另一端（同目录的另一个
    // 连接）保存旧快照时就会把这边新建的笔记删掉。
    deletedIds: [],
    // 正文没读上来的笔记 id：这类笔记【不许】把正文写回（会把磁盘上的正文清空）。
    // 由 notes/load 的 contentMissing 标记填充。
    contentMissing: {},
    // 乐观锁冲突后暂停自动保存，等用户重新载入（避免旧快照反复被拒、反复弹提示）
    conflict: false
  };
  var manualTheme = null;
  var configuredDir = "";   // 连接表单里填的「笔记存储目录」（宿主传入，前端只能读不能写）
  var dragId = null; // 保留兼容，指针拖拽使用 pdrag
  var pdrag = null; // 指针拖拽状态：{id, n, row, startX, startY, moved, ghost}
  var previewTimer = null;
  var toastTimer = null;

  // ---------------- 基础工具 ----------------
  function uid() {
    return "n" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function nowISO() { return new Date().toISOString(); }

  function byId(id) {
    for (var i = 0; i < state.nodes.length; i++) {
      if (state.nodes[i].id === id) { return state.nodes[i]; }
    }
    return null;
  }
  function childrenOf(pid) {
    var p = pid || null;
    return state.nodes.filter(function (n) { return (n.parentId || null) === p; });
  }
  function isDescendant(id, ancestorId) {
    var n = byId(id), guard = 0;
    while (n && n.parentId && guard < 64) {
      if (n.parentId === ancestorId) { return true; }
      n = byId(n.parentId); guard++;
    }
    return false;
  }
  function countNotes(pid) {
    var total = 0;
    childrenOf(pid).forEach(function (n) {
      // 与侧栏统计保持一致：正文读不到的冻结空壳不计入笔记数。
      if (n.type === "note") { if (!n.contentMissing) { total++; } }
      else { total += countNotes(n.id); }
    });
    return total;
  }
  function sortNodes(list) {
    return list.slice().sort(function (a, b) {
      if (a.type !== b.type) { return a.type === "folder" ? -1 : 1; }
      return String(a.name).localeCompare(String(b.name), "zh-Hans-CN");
    });
  }
  function uniqueName(pid, name, excludeId) {
    var taken = {};
    childrenOf(pid).forEach(function (n) {
      if (n.id !== excludeId) { taken[String(n.name).toLowerCase()] = true; }
    });
    if (!taken[String(name).toLowerCase()]) { return name; }
    var i = 2;
    while (taken[(name + " (" + i + ")").toLowerCase()]) { i++; }
    return name + " (" + i + ")";
  }
  function stripExt(name) {
    return String(name || "").replace(/\.(md|markdown|txt)$/i, "");
  }
  function activeNote() {
    var n = state.activeId ? byId(state.activeId) : null;
    return n && n.type === "note" ? n : null;
  }
  function selectedNode() {
    return state.activeId ? byId(state.activeId) : null;
  }
  /** 新建笔记时默认落到哪个文件夹：当前选中文件夹 → 当前笔记所在文件夹 → 根目录 */
  function targetFolderId() {
    var n = selectedNode();
    if (!n) { return null; }
    return n.type === "folder" ? n.id : (n.parentId || null);
  }

  // ---------------- 持久化 ----------------
  function snapshot() {
    // 正文没读上来的笔记【省略 content 字段】：后端见到"没带正文"就原样保留磁盘内容。
    // 若这里发一个空串，后端会把它当作"用户把正文清空了"写盘 —— 笔记就真的没了。
    var nodes = state.nodes.map(function (n) {
      if (n.type !== "note" || !state.contentMissing[n.id]) { return n; }
      var copy = {};
      for (var k in n) { if (k !== "content") { copy[k] = n[k]; } }
      return copy;
    });
    return {
      version: 2,
      nodes: nodes,
      deletedIds: state.deletedIds.slice(),
      activeId: state.activeId,
      expanded: state.expanded,
      view: state.view,
      updatedAt: Date.now()
    };
  }
  function persist(debounce) {
    if (!state.loaded || state.conflict) { return; }
    S.save(snapshot(), debounce !== false);
  }

  /** 记录哪些笔记的正文没读上来（后端 contentMissing 标记），并给出可见提示 */
  function indexContentMissing(nodes) {
    state.contentMissing = {};
    var n = 0;
    (nodes || []).forEach(function (x) {
      if (x && x.type === "note" && x.contentMissing) { state.contentMissing[x.id] = true; n++; }
    });
    if (n) {
      toast(n + " 篇笔记的正文文件读不到，已冻结（不会写回覆盖）。请检查存储目录。", "warn");
      S.log("载入发现正文缺失的笔记", false, n + " 篇已冻结");
    }
    return n;
  }

  /**
   * 把「载入结果」套用到 state，成功返回 true。
   *
   * 坑：S.init() / S.reload() resolve 的是 {data:{nodes,...}, firstRun, ...}，
   * 笔记数据在 .data 这一层，不在顶层。取错层会静默失败（守卫条件不成立），
   * 于是「换存储目录」或「恢复备份」后界面仍显示旧状态，而紧接着的那次
   * persist 又把旧状态写回磁盘 —— 等于把刚写好的结果原地抹掉。
   */
  function applyLoaded(res) {
    var d = (res && res.data) ? res.data : res;
    if (!d || Object.prototype.toString.call(d.nodes) !== "[object Array]") { return false; }
    // 任何一次成功载入都代表已拿到最新 rev：同步解除 UI 侧的冲突暂停，
    // 与存储层 reload 时解冻写链保持一致（切换目录 / 恢复备份也走这里）。
    state.conflict = false;
    state.nodes = d.nodes;
    state.activeId = d.activeId || null;
    state.expanded = d.expanded || {};
    if (d.view) { setView(d.view); }
    // 重新载入 = 世界被整体替换：此前累积的删除记录作废，缺正文标记按新数据重建。
    state.deletedIds = [];
    indexContentMissing(d.nodes);
    if (state.activeId && !byId(state.activeId)) { state.activeId = null; }
    if (!state.activeId) {
      var firsts = state.nodes.filter(function (n) { return n.type === "note"; });
      if (firsts.length) { state.activeId = firsts[0].id; }
    }
    return true;
  }

  // ---------------- 图标 ----------------
  var ICONS = {
    folder: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
      '<path d="M2 4.3c0-.6.5-1.1 1.1-1.1h2.5l1.3 1.6h6c.6 0 1.1.5 1.1 1.1v5.8c0 .6-.5 1.1-1.1 1.1H3.1c-.6 0-1.1-.5-1.1-1.1z" ' +
      'fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
    note: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
      '<path d="M4 2.2h5.3L12 4.9V13.8H4z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>' +
      '<path d="M6 7.4h4.4M6 9.8h4.4M6 12.1h2.9" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
    chevron: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">' +
      '<path d="M6 4.2l4 3.8-4 3.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  };
  function iconSpan(kind, cls) {
    var s = document.createElement("span");
    s.className = "ico " + (cls || kind);
    s.innerHTML = ICONS[kind] || "";
    return s;
  }

  // ---------------- 主题 ----------------
  function hostTheme() {
    try {
      var d = window.dbxPlugin;
      if (d && typeof d.theme === "string") { return d.theme; }
      if (d && d.theme && typeof d.theme.mode === "string") { return d.theme.mode; }
      var attr = document.documentElement.getAttribute("data-dbx-theme");
      if (attr) { return attr.indexOf("dark") >= 0 ? "dark" : "light"; }
    } catch (e) { /* ignore */ }
    try {
      if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) { return "dark"; }
    } catch (e) { /* ignore */ }
    return "light";
  }
  function applyTheme() {
    var m = manualTheme || hostTheme();
    document.documentElement.setAttribute("data-theme", m);
    if (m === "dark") { document.body.classList.add("dark"); } else { document.body.classList.remove("dark"); }
  }

  // ---------------- Toast ----------------
  function toast(msg, kind) {
    var t = $("toast");
    t.textContent = msg;
    t.className = "toast" + (kind ? " " + kind : "");
    t.hidden = false;
    if (toastTimer) { clearTimeout(toastTimer); }
    toastTimer = setTimeout(function () { t.hidden = true; }, 2600);
  }

  // ---------------- 通用弹窗 ----------------
  function closeModal() {
    var m = $("modal");
    m.hidden = true;
    m.textContent = "";
    m.onclick = null;
  }
  function openModal(build) {
    var m = $("modal");
    closeModal();
    m.hidden = false;
    var card = document.createElement("div");
    card.className = "modal-card";
    build(card);
    m.appendChild(card);
    m.onclick = function (e) { if (e.target === m) { closeModal(); } };
    var first = card.querySelector("input,textarea");
    if (first) { first.focus(); if (first.select) { first.select(); } }
  }
  function modalButtons(parent, buttons) {
    var wrap = document.createElement("div");
    wrap.className = "modal-actions";
    buttons.forEach(function (b) {
      var el = document.createElement("button");
      el.textContent = b.text;
      if (b.primary) { el.className = "primary"; }
      if (b.danger) { el.className = "danger"; }
      el.onclick = b.onClick;
      wrap.appendChild(el);
    });
    parent.appendChild(wrap);
    return wrap;
  }
  /* ---------------- 乐观锁冲突 ----------------
   * 侧车发现「本实例基于的 rev 已过期」时会拒绝整次保存。这里暂停自动保存，
   * 用自定义浮层解释原因并提供「重新载入」入口 —— 沙箱里 window.confirm 被拦，
   * 且冲突后继续用旧快照保存只会一直被拒。 */
  function showConflict(pl) {
    if (state.conflict) { return; }   // 已提示过，别叠弹窗
    state.conflict = true;
    var changed = (pl && pl.changed) || [];
    var sample = changed.slice(0, 3).map(function (c) { return c.name || c.id; }).join("、");
    openModal(function (card) {
      var h = document.createElement("h3");
      h.textContent = "检测到其他窗口修改了笔记";
      card.appendChild(h);
      var p1 = document.createElement("p");
      p1.textContent = "这个存储目录同时被另一个插件实例使用，对方已经写入了新内容。"
        + "为避免覆盖，本次保存已被阻止。请重新载入后再继续编辑。";
      card.appendChild(p1);
      if (sample) {
        var p2 = document.createElement("p");
        p2.textContent = "发生变化的笔记：" + sample
          + (changed.length > 3 ? " 等 " + changed.length + " 条" : "");
        card.appendChild(p2);
      }
      var p3 = document.createElement("p");
      p3.textContent = "本窗口的未保存修改不会被丢弃，但重新载入后需要用新内容为准。";
      card.appendChild(p3);
      modalButtons(card, [
        { text: "暂不处理", onClick: function () { closeModal(); } },
        { text: "重新载入", primary: true, onClick: function () {
            closeModal();
            S.reload().then(function (data) {
              state.conflict = false;
              if (applyLoaded(data)) { render(); }
              renderStatus();
              toast("已重新载入最新笔记，可以继续编辑");
            }).catch(function (e) {
              // 载入失败就【保持冻结】：此时存储层的写链仍是锁住的，
              // 若在这里解冻 UI，用户继续编辑只会得到一次次静默的保存失败。
              toast("重新载入失败，写入仍已暂停：" + (e && e.message ? e.message : e)
                + "。请稍后重试或刷新页面。", "warn");
            });
          } }
      ]);
    });
  }

  function promptModal(title, label, value, okText) {
    return new Promise(function (resolve) {
      var input;
      openModal(function (card) {
        var h = document.createElement("h3"); h.textContent = title; card.appendChild(h);
        var lb = document.createElement("label"); lb.className = "m-label"; lb.textContent = label; card.appendChild(lb);
        input = document.createElement("input");
        input.className = "m-input";
        input.value = value || "";
        input.onkeydown = function (e) {
          if (e.key === "Enter") { done(true); }
          if (e.key === "Escape") { done(false); }
        };
        card.appendChild(input);
        modalButtons(card, [
          { text: "取消", onClick: function () { done(false); } },
          { text: okText || "确定", primary: true, onClick: function () { done(true); } }
        ]);
      });
      function done(ok) {
        if (!ok) { closeModal(); resolve(null); return; }
        var v = String(input.value || "").trim();
        if (!v) { toast("名称不能为空", "warn"); return; }
        closeModal(); resolve(v);
      }
    });
  }
  function confirmModal(title, message, okText, danger) {
    return new Promise(function (resolve) {
      openModal(function (card) {
        var h = document.createElement("h3"); h.textContent = title; card.appendChild(h);
        var p = document.createElement("p"); p.className = "m-msg"; p.textContent = message; card.appendChild(p);
        modalButtons(card, [
          { text: "取消", onClick: function () { closeModal(); resolve(false); } },
          { text: okText || "确定", primary: !danger, danger: !!danger, onClick: function () { closeModal(); resolve(true); } }
        ]);
      });
    });
  }
  function moveModal(node) {
    return new Promise(function (resolve) {
      var sel;
      openModal(function (card) {
        var h = document.createElement("h3"); h.textContent = "移动到…"; card.appendChild(h);
        var p = document.createElement("p");
        p.className = "m-msg";
        p.textContent = "把「" + node.name + "」移动到：" + (node.type === "folder" ? "（整棵子树一起移动）" : "");
        card.appendChild(p);
        sel = document.createElement("select");
        sel.className = "m-input";
        folderOptions(node.id).forEach(function (o) {
          var op = document.createElement("option");
          op.value = o.id; op.textContent = o.label;
          sel.appendChild(op);
        });
        card.appendChild(sel);
        modalButtons(card, [
          { text: "取消", onClick: function () { closeModal(); resolve(null); } },
          { text: "移动", primary: true, onClick: function () { closeModal(); resolve(sel.value); } }
        ]);
      });
    });
  }
  function folderOptions(excludeId) {
    var out = [{ id: "", label: "（根目录）" }];
    function walk(pid, depth) {
      sortNodes(childrenOf(pid)).forEach(function (n) {
        if (n.type !== "folder") { return; }
        if (excludeId && (n.id === excludeId || isDescendant(n.id, excludeId))) { return; }
        out.push({ id: n.id, label: new Array(depth + 1).join("　") + n.name });
        walk(n.id, depth + 1);
      });
    }
    walk(null, 0);
    return out;
  }

  // ---------------- 目录树渲染 ----------------
  function highlightInto(el, text, q) {
    el.textContent = "";
    var s = String(text || "");
    if (!q) { el.textContent = s; return; }
    var lower = s.toLowerCase(), needle = q.toLowerCase(), from = 0, idx;
    while ((idx = lower.indexOf(needle, from)) >= 0) {
      if (idx > from) { el.appendChild(document.createTextNode(s.slice(from, idx))); }
      var mk = document.createElement("mark");
      mk.textContent = s.slice(idx, idx + needle.length);
      el.appendChild(mk);
      from = idx + needle.length;
    }
    if (from < s.length) { el.appendChild(document.createTextNode(s.slice(from))); }
  }

  function rowEl(n, depth, forceOpen) {
    var row = document.createElement("div");
    row.className = "node" + (n.id === state.activeId ? " active" : "");
    row.setAttribute("data-id", n.id);
    row.setAttribute("data-type", n.type);
    // 这里【绝对不能】写 draggable="true"：
    // 目录树的拖拽是上面用指针事件自实现的；一旦元素可原生拖拽，浏览器会在拖到几像素时
    // 抢走手势 → 触发原生 HTML5 拖拽 → 随即发 pointercancel 掐断我们的 pointermove，
    // 结果就是「拖不动 + 一路禁止光标」。2026-09-21 的实际事故正是这一行遗留属性。
    row.style.paddingLeft = (8 + depth * 14) + "px";

    var tw = document.createElement("span");
    tw.className = "twisty";
    if (n.type === "folder") {
      tw.appendChild(iconSpan("chevron"));
      if (state.expanded[n.id] || forceOpen) { tw.classList.add("open"); }
      tw.onclick = function (e) {
        e.stopPropagation();
        state.expanded[n.id] = !state.expanded[n.id];
        persist(true);
        renderTree();
      };
    }
    row.appendChild(tw);

    row.appendChild(iconSpan(n.type));

    var lb = document.createElement("span");
    lb.className = "node-label";
    lb.title = n.name || "";
    highlightInto(lb, n.name, state.query.trim());
    row.appendChild(lb);

    if (n.type === "folder") {
      var cnt = document.createElement("span");
      cnt.className = "node-count";
      cnt.textContent = String(countNotes(n.id));
      row.appendChild(cnt);
    }

    row.onclick = function () { select(n.id); };
    row.ondblclick = function () { renameNode(n); };
    row.oncontextmenu = function (e) { e.preventDefault(); select(n.id); showCtxMenu(e.clientX, e.clientY, n); };

    // 指针拖拽（不依赖 HTML5 DnD API，在沙箱/插件 webview 中更可靠）
    row.addEventListener("pointerdown", function (e) {
      if (e.button !== undefined && e.button !== 0) { return; }
      // 展开箭头/按钮上不启动拖拽，保证点击展开、重命名等交互正常
      if (e.target && e.target.closest && (e.target.closest(".twisty") || e.target.closest("button"))) { return; }
      pdragBegin(e, n, row);
    });
    return row;
  }

  function clearDropMarks() {
    var els = document.querySelectorAll(".node.drop-target");
    for (var i = 0; i < els.length; i++) { els[i].classList.remove("drop-target"); }
  }

  function showDropMark(row) {
    clearDropMarks();
    row.classList.add("drop-target");
  }

  // ---------------- 指针拖拽（替代 HTML5 DnD，避免沙箱内 dragover 不生效/无放置光标） ----------------

  function pdragBegin(e, n, row) {
    pdrag = { id: n.id, n: n, row: row, startX: e.clientX, startY: e.clientY, moved: false, ghost: null };
  }

  function makeGhost(n) {
    var g = document.createElement("div");
    g.className = "drag-ghost";
    g.textContent = (n.type === "folder" ? "[文件夹] " : "[笔记] ") + (n.name || "");
    document.body.appendChild(g);
    return g;
  }

  function elementToNode(x, y) {
    var el = document.elementFromPoint(x, y);
    while (el && el !== document.body && el.nodeType === 1) {
      if (el.classList && el.classList.contains("node")) { return el; }
      el = el.parentNode;
    }
    return null;
  }

  // 返回落点：文件夹 id=移入；笔记 id=成为同级（取其父级）；null=根目录；undefined=取消（无效/自身/子文件夹）
  function computeDropTarget(x, y, srcId) {
    var nodeEl = elementToNode(x, y);
    if (!nodeEl) {
      var tree = $("tree");
      var under = document.elementFromPoint(x, y);
      if (tree && under && tree.contains(under)) { return null; } // 树空白区 = 根目录
      return undefined; // 落在插件区域外，视为取消
    }
    var id = nodeEl.getAttribute("data-id");
    if (id === srcId) { return undefined; }
    var tn = byId(id);
    if (!tn) { return undefined; }
    if (tn.type === "folder" && isDescendant(id, srcId)) { return undefined; }
    if (tn.type === "folder") { return id; }
    return tn.parentId || null;
  }

  function updateDropTarget(x, y, srcId) {
    clearDropMarks();
    var nodeEl = elementToNode(x, y);
    if (!nodeEl) { return; }
    var id = nodeEl.getAttribute("data-id");
    if (id === srcId) { return; }
    var tn = byId(id);
    if (!tn) { return; }
    if (tn.type === "folder" && isDescendant(id, srcId)) { return; }
    nodeEl.classList.add("drop-target");
  }

  function pdragMove(e) {
    if (!pdrag) { return; }
    if (!pdrag.moved) {
      var dx = e.clientX - pdrag.startX, dy = e.clientY - pdrag.startY;
      if (dx * dx + dy * dy < 36) { return; } // 阈值 ~6px，区分点击与拖拽
      pdrag.moved = true;
      document.body.classList.add("dragging-active");
      if (pdrag.row) { pdrag.row.classList.add("dragging"); }
      pdrag.ghost = makeGhost(pdrag.n);
    }
    if (pdrag.ghost) {
      pdrag.ghost.style.left = e.clientX + "px";
      pdrag.ghost.style.top = e.clientY + "px";
    }
    updateDropTarget(e.clientX, e.clientY, pdrag.id);
  }

  function pdragEnd(e) {
    if (!pdrag) { return; }
    var moved = pdrag.moved;
    var id = pdrag.id;
    if (pdrag.ghost && pdrag.ghost.parentNode) { pdrag.ghost.parentNode.removeChild(pdrag.ghost); }
    if (pdrag.row) { pdrag.row.classList.remove("dragging"); }
    clearDropMarks();
    document.body.classList.remove("dragging-active");
    pdrag = null;
    if (moved) {
      var dest = computeDropTarget(e.clientX, e.clientY, id);
      if (dest !== undefined) { doMove(id, dest); }
    }
  }

  // 全局指针监听（仅在拖拽进行中生效，否则直接 return，不影响其它交互）
  document.addEventListener("pointermove", pdragMove);
  document.addEventListener("pointerup", pdragEnd);
  document.addEventListener("pointercancel", pdragEnd);

  // 兜底闸门：任何情况下都不允许原生 HTML5 拖拽接管目录树。
  // 原生拖拽一旦启动会立刻发 pointercancel 掐断指针拖拽，并显示禁止光标 —— 加这一层
  // 是为了让「日后有人再加回 draggable / 或从别处拖入元素」也不会把拖拽功能搞死。
  document.addEventListener("dragstart", function (e) {
    var t = e.target;
    if (t && t.closest && t.closest("#tree")) { e.preventDefault(); }
  });

  function renderTree() {
    var tree = $("tree");
    tree.textContent = "";
    var q = state.query.trim().toLowerCase();

    var hit = {};
    if (q) {
      state.nodes.forEach(function (n) {
        if (n.type === "note") {
          if (String(n.name || "").toLowerCase().indexOf(q) >= 0 ||
            String(n.content || "").toLowerCase().indexOf(q) >= 0) { hit[n.id] = true; }
        } else if (String(n.name || "").toLowerCase().indexOf(q) >= 0) {
          hit[n.id] = true;
        }
      });
      // 命中的父链也要显示
      Object.keys(hit).forEach(function (id) {
        var p = byId(id), guard = 0;
        if (p) { p = p.parentId ? byId(p.parentId) : null; }
        while (p && guard < 64) {
          if (p.type === "folder") { hit[p.id] = true; }
          p = p.parentId ? byId(p.parentId) : null;
          guard++;
        }
      });
    }

    function build(pid, depth) {
      var out = [];
      sortNodes(childrenOf(pid)).forEach(function (n) {
        if (q) {
          var selfHit = !!hit[n.id];
          var kids = build(n.id, depth + 1);
          if (!selfHit && kids.length === 0) { return; }
          out.push(rowEl(n, depth, true));
          kids.forEach(function (k) { out.push(k); });
        } else {
          out.push(rowEl(n, depth, false));
          if (n.type === "folder" && state.expanded[n.id]) {
            build(n.id, depth + 1).forEach(function (k) { out.push(k); });
          }
        }
      });
      return out;
    }

    var rows = build(null, 0);
    if (rows.length === 0) {
      var empty = document.createElement("div");
      empty.className = "tree-empty";
      empty.textContent = q ? "没有匹配的笔记" : "还没有任何笔记，点击「+ 新建笔记」开始";
      tree.appendChild(empty);
    } else {
      rows.forEach(function (r) { tree.appendChild(r); });
    }

    var sel = selectedNode();
    $("sel-actions").hidden = !sel;
  }

  /* ---------------- CodeMirror 6 编辑桥 ----------------
   * 用 CM6 承载 Markdown 源码（原生处理回车换行/撤销/光标/IME，从根上取代 contenteditable 补丁）。
   * 为保证兼容，隐藏的 #editor textarea 仍是「真源」：所有业务代码照旧读它的 .value / .selectionStart，
   * 我们把这些属性用 defineProperty 代理到 CM 控制器；CM 的每次变更再回调 .oninput 走原保存链。
   * jsdom 等没有 CM6 的环境 mount 会失败 → 自动降级回原生 textarea（保证 e2e 可跑）。
   */
  var cmBridge = {
    active: false, cm: null, ed: null, host: null,
    onInput: null, onBlur: null, syncing: false
  };

  function initEditorBridge() {
    var ed = $("editor");
    var bundle = window.CodeMirrorBundle;
    if (!ed || !bundle || !bundle.mount) { return false; }
    // CM6 依赖真实布局测量（Range/Element.getClientRects）；jsdom 等无 layout 环境必须降级，
    // 否则 mount 表面成功、后续每次输入都抛 getClientRects is not a function。
    var probe = document.createElement("div");
    if (typeof probe.getClientRects !== "function" ||
        typeof (document.createRange ? document.createRange().getClientRects : null) !== "function") {
      S.log("无真实布局（jsdom），编辑器降级为原生 textarea", null, "CodeMirror 需要浏览器 layout");
      return false;
    }
    var host = null;
    try {
      host = document.createElement("div");
      host.id = "cm-host";
      host.className = "cm-host";
      ed.parentNode.insertBefore(host, ed.nextSibling);
      var ctrl = bundle.mount(host, {
        doc: String(ed.value || ""),
        live: true,
        resolveImage: function (rel, img) {
          var hit = imgCacheGet(rel);
          if (hit) { img.src = hit; return; }
          S.getAsset(rel).then(function (r) {
            var url = URL.createObjectURL(new Blob([base64ToU8(r.dataBase64)], { type: r.mime || "image/png" }));
            imgCachePut(rel, url);
            img.src = url;
          }).catch(function () { img.replaceWith(placeholderImgMissing(rel)); });
        },
        placeholder: ed.getAttribute("placeholder") || "",
        // 块级 Live Preview：非光标块的代码块/表格渲染成真实排版，由渲染器输出 HTML
        renderBlock: function (src) {
          return (window.MDNotes && window.MDNotes.renderMarkdown) ? window.MDNotes.renderMarkdown(src) : "";
        },
        onChange: function (doc) {
          if (cmBridge.syncing) { return; }
          if (cmBridge.onInput) { cmBridge.onInput(); }
        },
        onSelect: function () { refreshAITargetSoon(); }
      });
      cmBridge.cm = ctrl;
      cmBridge.ed = ed;
      cmBridge.host = host;
      // 隐藏 textarea，但留在 DOM 当真源/降级 fallback
      ed.classList.add("cm-shadow");
      ed.setAttribute("aria-hidden", "true");

      var proto = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value");
      Object.defineProperty(ed, "value", {
        configurable: true,
        get: function () { return ctrl.getValue(); },
        set: function (v) {
          if (cmBridge.syncing || ctrl.getValue() === String(v == null ? "" : v)) { return; }
          cmBridge.syncing = true;
          ctrl.setValue(v);
          cmBridge.syncing = false;
        }
      });
      Object.defineProperty(ed, "selectionStart", {
        configurable: true,
        get: function () { return ctrl.getSelection().start; },
        set: function (v) { var s = ctrl.getSelection(); ctrl.setSelection(v, s.end); }
      });
      Object.defineProperty(ed, "selectionEnd", {
        configurable: true,
        get: function () { return ctrl.getSelection().end; },
        set: function (v) { var s = ctrl.getSelection(); ctrl.setSelection(s.start, v); }
      });
      var origFocus = ed.focus;
      ed.focus = function () { ctrl.focus(); };
      ed.setSelectionRange = function (s, e) { ctrl.setSelection(s, e); };
      // readOnly/disabled/placeholder 的写入转发给 CM
      var ro = false;
      Object.defineProperty(ed, "readOnly", {
        configurable: true,
        get: function () { return ro; },
        set: function (v) { ro = !!v; ctrl.setReadOnly(ro); }
      });
      Object.defineProperty(ed, "disabled", {
        configurable: true,
        get: function () { return ro; },
        set: function (v) { ro = !!v; ctrl.setReadOnly(ro); }
      });
      var ph = "";
      Object.defineProperty(ed, "placeholder", {
        configurable: true,
        get: function () { return ph; },
        set: function (v) { ph = String(v || ""); ctrl.setPlaceholder(ph); }
      });

      // 图片粘贴/拖放：CM 的 contentDOM 才是真正的输入面，把原逻辑接过去
      bindCMImageCapture(ctrl.view.contentDOM);
      // AI 对象跟随：CM 的选区/输入事件
      ["keyup", "mouseup", "focus", "click"].forEach(function (ev) {
        ctrl.view.contentDOM.addEventListener(ev, refreshAITargetSoon);
      });

      cmBridge.active = true;
      S.log("CodeMirror 6 编辑桥已启用", true, "bundle=" + window.CodeMirrorBundle.version);
      return true;
    } catch (e) {
      // 降级：移除半成品容器，textarea 保持原样
      if (host && host.parentNode) { host.parentNode.removeChild(host); }
      cmBridge.active = false;
      S.log("CodeMirror 6 挂载失败，降级回原生 textarea", false, (e && e.message) || String(e));
      return false;
    }
  }

  /** 把图片粘贴/拖放从 textarea 接给 CM 的 contentDOM */
  function bindCMImageCapture(target) {
    if (!target || !target.addEventListener) { return; }
    target.addEventListener("paste", function (e) {
      var items = (e.clipboardData && e.clipboardData.items) || [];
      var file = null;
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (it.kind === "file" && /^image\//.test(it.type || "")) { file = it.getAsFile(); break; }
      }
      if (!file) { return; }
      e.preventDefault();
      insertImageFile(file);
    });
    var onDrop = function (e) {
      var dt = e.dataTransfer;
      if (!dt || !dt.files || !dt.files.length) { return; }
      var img = null;
      for (var i = 0; i < dt.files.length; i++) {
        if (/^image\//.test(dt.files[i].type || "")) { img = img || dt.files[i]; }
      }
      if (img) { e.preventDefault(); insertImageFile(img); }
    };
    target.addEventListener("dragover", function (e) { if (hasDroppableImage(e.dataTransfer)) { e.preventDefault(); } });
    target.addEventListener("drop", onDrop);
  }

  // ---------------- 编辑器 / 预览 ----------------
  function renderEditor() {
    var n = activeNote();
    var panes = $("panes");
    var title = $("title");
    var editor = $("editor");
    if (!n) {
      panes.setAttribute("data-empty", "1");
      title.value = "";
      title.disabled = true;
      editor.value = "";
      editor.disabled = true;
      $("preview").textContent = "";
      updateCounter();
      return;
    }
    panes.setAttribute("data-empty", "0");
    title.disabled = false;
    editor.disabled = false;
    // 正文没读上来的笔记：冻结编辑。这种笔记绝不会把正文写回磁盘（见 snapshot），
    // 若还允许输入，用户敲的内容会静默丢失；冻结 + 说明才是诚实的做法。
    var frozen = !!state.contentMissing[n.id];
    editor.readOnly = frozen;
    editor.placeholder = frozen
      ? "⚠ 这篇笔记的正文文件读不到（可能被移动/改名/占用），已冻结编辑以防覆盖。请检查「笔记存储目录」。"
      : "在此输入 Markdown…（支持标题、列表、代码块、表格、加粗、引用；```sql 代码块会高亮）";
    if (title.value !== n.name && document.activeElement !== title) { title.value = n.name; }
    if (frozen) { editor.value = ""; }
    else if (editor.value !== (n.content || "") && document.activeElement !== editor) { editor.value = n.content || ""; }
    renderPreview();
    updateCounter();
  }

  function renderPreview() {
    var n = activeNote();
    var pv = $("preview");
    if (!n) { pv.textContent = ""; return; }
    pv.innerHTML = window.MDNotes.renderMarkdown(n.content || "");
    resolveMarkdownImages(pv);
  }

  function updateCounter() {
    var n = activeNote();
    var el = $("counter");
    if (!n) { el.textContent = "0 字"; $("note-meta").textContent = ""; return; }
    var txt = n.content || "";
    var lines = txt ? txt.split(/\r?\n/).length : 0;
    el.textContent = txt.length + " 字 · " + lines + " 行";
    var meta = $("note-meta");
    if (n.updatedAt) {
      meta.textContent = "更新于 " + fmtTime(n.updatedAt);
      meta.title = "最后更新：" + new Date(n.updatedAt).toLocaleString("zh-CN");
    } else {
      meta.textContent = "";
    }
  }
  function fmtTime(iso) {
    try {
      var d = new Date(iso);
      var now = new Date();
      var sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
      function p2(x) { return (x < 10 ? "0" : "") + x; }
      if (sameDay) { return p2(d.getHours()) + ":" + p2(d.getMinutes()); }
      return (d.getMonth() + 1) + "月" + d.getDate() + "日 " + p2(d.getHours()) + ":" + p2(d.getMinutes());
    } catch (e) { return ""; }
  }

  // 0.8.22：视图收敛为「所见即所得(live) / 源码(source)」两种；
  // 旧配置 split/edit/preview 一律归一到 live，避免旧用户卡在双栏割裂模式。
  function normalizeView(v) {
    if (v === "source" || v === "edit") { return "source"; }
    if (v === "split") { return "split"; }
    return "live";
  }
  function setView(v) {
    v = normalizeView(v);
    state.view = v;
    var panes = $("panes");
    if (panes) { panes.setAttribute("data-view", v); }
    var btns = $("view-switch") ? $("view-switch").querySelectorAll("button") : [];
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].getAttribute("data-view") === v) { btns[i].classList.add("on"); }
      else { btns[i].classList.remove("on"); }
    }
    if (cmBridge.active && cmBridge.cm && cmBridge.cm.setLive) { cmBridge.cm.setLive(v === "live"); }
    persist(true);
  }

  // ---------------- 存储状态 ----------------
  var STATUS_TEXT = {
    host: "已保存到 DBX 插件空间",
    folder: "已保存到本地目录",
    local: "已保存到浏览器本地存储",
    session: "仅临时保存（关闭后丢失）",
    memory: "仅在内存中（未持久化）",
    sidecar: "已保存到存储目录"
  };
  function renderStatus(st) {
    st = S.status();   // 必须现取副本：onStatus 回调传的是内部 status 对象（没有 .diag 等派生字段）
    var pill = $("store-status");
    var dot = pill ? pill.querySelector(".store-dot") : null;
    var text = $("store-text");
    if (!dot || !text) { S.log("渲染状态栏", false, "状态栏 DOM 缺失（#store-status / #store-text）"); return; }

    var unconfigured = (st.backend === "sidecar" && st.dirConfigured === false);
    var bad = !st.ok || !st.persistent;
    var cls = st.ok ? (st.persistent ? "ok" : "warn") : "bad";
    if (unconfigured) { cls = "warn"; }
    dot.className = "store-dot " + cls;

    var label = STATUS_TEXT[st.backend] || ("存储：" + st.backend);
    if (st.backend === "sidecar" && st.storageDir) { label += "：" + st.storageDir; }
    if (st.backend === "folder" && st.folderName) { label += "：" + st.folderName; }
    if (!st.ok && st.lastError) { label += "（写入失败：" + st.lastError + "）"; }
    if (unconfigured) {
      var where = st.storageDir || st.storagePath || "插件默认目录";
      label = "未配置存储目录：笔记暂存于 " + where;
    }
    text.textContent = label;
    // 异常时仅用状态条颜色 + title 提示，不再弹干扰性横幅
    pill.title = unconfigured
      ? "未配置「笔记存储目录」：笔记当前保存在 " + (st.storageDir || st.storagePath || "插件默认目录") +
        "。请在连接设置里填写「笔记存储目录」后重新连接，笔记才会落到你指定的文件夹。"
      : (bad ? "存储异常：" + (st.lastError || "未持久化")
             : "已持久化保存" + (st.storageDir ? "（" + st.storageDir + "）" : ""));
  }

  /* ============ 页面置顶诊断条（上线默认关闭，保留代码便于排障） ============
   * 2026-09-21：存储已稳定，按产品要求把置顶条下线（线上太占地方）。
   * 需要排障时：把 SHOW_DIAG_BAR 改成 true + 取消 index.html 里那段注释即可，
   * renderDiag() 的调用点全部保留着，无需再改其它地方。
   */
  var SHOW_DIAG_BAR = false;
  var SHOW_DIAG_LOG_IN_MODAL = false;   // 存储状态弹窗里的「存储诊断日志」面板，默认隐藏

  /* ============ 功能开关：导入 .md ============
   * v0.8.7 恢复上线（此前 v0.6.1 因「容易出问题」整体摘掉，代码保留）。
   * 这次不只是把开关打开，而是把交互重做了：
   *   - 入口只有一个：工具栏「更多 → 导入 .md」，弹框里再选「文件」或「文件夹」；
   *   - 支持「选文件夹」（webkitdirectory），按相对路径重建目录结构；
   *   - 弹框里可选目标文件夹、同名笔记怎么办（跳过/自动改名/覆盖）、每个文件的标题。
   * v0.8.8 又去掉了「拖 .md 进编辑器 / 拖到目录树」的入口 —— 沙箱里 HTML5 拖放拿不到
   * dataTransfer.files，做不到就不要承诺（弹框文案里的那句也已删）。
   * 打包闸门校验「开关与 HTML 必须一致」：开关 true 时 index.html 里 #btn-import-md、
   * #file-input 与 #dir-input 必须都在（不处于注释里），不一致直接拒绝打包。
   */
  var ENABLE_IMPORT = true;

  var diagOpen = true;
  var diagLastSev = null;

  function diagSeverity(st) {
    if (st.backend === "unknown") { return "warn"; }
    if (!st.hostAvailable) { return "bad"; }
    if (!st.ok || !st.persistent) { return "bad"; }
    if (st.backend === "sidecar" && st.dirConfigured === false) { return "warn"; }
    return "ok";
  }

  function verdictText(st) {
    if (!st.hostAvailable) {
      return "笔记不会落盘：未检测到 dbxPlugin 桥接（当前可能不在 DBX 插件工作台内）";
    }
    if (st.backend === "unknown") {
      return "存储初始化尚未完成 —— 请看下方日志的最后一行，那里就是卡住的位置";
    }
    if (st.backend === "sidecar") {
      var where = st.storageDir || st.storagePath || "插件默认目录";
      if (st.ok && st.persistent) {
        return st.dirConfigured === false
          ? "笔记已落盘，但未配置「笔记存储目录」，实际写入：" + where
          : "笔记正在落盘到：" + where;
      }
      return "笔记不会落盘：" + (st.lastError || "侧车写入异常");
    }
    if (st.sidecarError) { return "笔记不会落盘：" + st.sidecarError; }
    if (st.lastError) { return "笔记不会落盘：" + st.lastError; }
    return "笔记当前不会落盘（后端：" + st.backend + "）";
  }

  function renderDiag() {
    if (!SHOW_DIAG_BAR) { return; }   // 置顶诊断条已下线
    var bar = $("diag-bar");
    if (!bar) { return; }
    var st = S.status();   // 同上：必须现取副本，否则 st.diag 为空 → 日志区永远显示"（暂无日志）"
    var sev = diagSeverity(st);
    bar.hidden = false;
    bar.setAttribute("data-sev", sev);

    var v = $("diag-verdict");
    if (v) { v.textContent = verdictText(st); }

    var parts = [
      "UI v" + (S.VERSION || "?"),
      "后端 " + st.backend,
      st.persistent ? "可持久化" : "不可持久化",
      "桥接 " + (st.hostAvailable ? "已连接" : "缺失"),
      "侧车 " + (st.sidecarAvailable ? "已握手" : "未握手"),
      "目录 " + (st.storageDir || "未读到")
    ];
    if (st.connectionId) { parts.push("连接 " + st.connectionId); }
    if (st.payloadBytes) { parts.push("上次负载 " + Math.round(st.payloadBytes / 1024) + "KB"); }
    if (st.lastSavedAt) { parts.push("上次写入 " + new Date(st.lastSavedAt).toLocaleTimeString("zh-CN")); }
    if (st.lastError) { parts.push("错误 " + st.lastError); }
    var s = $("diag-summary");
    if (s) { s.textContent = parts.join(" · "); }

    var log = $("diag-log");
    if (log) {
      log.textContent = (st.diag && st.diag.length) ? st.diag.join("\n") : "（暂无日志）";
      log.scrollTop = log.scrollHeight;
    }
    // 默认展开；一旦出现严重问题（bad）强制再展开一次，保证故障不会被折叠藏起来
    if (sev === "bad" && diagLastSev !== "bad") { diagOpen = true; }
    diagLastSev = sev;
    if (log) { log.hidden = !diagOpen; }
    var btn = $("diag-toggle");
    if (btn) { btn.textContent = diagOpen ? "收起日志" : "展开日志"; }
  }

  function openStoreModal() {
    var st = S.status();
    var lines = [
      "后端：" + st.backend
        + (st.backend === "folder" && st.folderName ? "（" + st.folderName + "）" : ""),
      "可持久化：" + (st.persistent ? "是" : "否"),
      "宿主桥接：" + (st.hostAvailable ? "已连接" : "不存在"),
      "侧车进程：" + (st.sidecarAvailable ? "已握手" : ("不可用 —— " + (st.sidecarError || "未知原因"))),
      "连接 ID：" + (st.connectionId || "（未读到）"),
      "实际落盘目录：" + (st.storageDir || "（未读到）"),
      "数据文件：" + (st.storagePath || "（尚未写入）"),
      "目录已配置：" + (st.dirConfigured ? "是" : "否（写入插件默认目录）"),
      "前端目录授权：" + (st.fsSupported ? "支持" : "不支持（沙箱内不可用，需走侧车）"),
      "最近写入：" + (st.lastSavedAt ? new Date(st.lastSavedAt).toLocaleString("zh-CN") : "尚无"),
      "最近负载：" + (st.payloadBytes ? Math.round(st.payloadBytes / 1024) + " KB" : "（尚无）"),
      "错误：" + (st.lastError || "无")
    ];
    openModal(function (card) {
      var h = document.createElement("h3"); h.textContent = "存储状态"; card.appendChild(h);
      var p = document.createElement("pre");
      p.className = "m-pre";
      p.textContent = lines.join("\n");
      card.appendChild(p);

      // 诊断日志面板：上线默认隐藏（SHOW_DIAG_LOG_IN_MODAL=false），
      // 改成 true 即可放出来；日志本身始终保留在 S.status().diag / S.report() 里。
      if (SHOW_DIAG_LOG_IN_MODAL) {
        var det = document.createElement("details");
        det.className = "m-diag";
        det.open = !st.persistent;   // 有问题默认展开
        var sum = document.createElement("summary");
        sum.textContent = "存储诊断日志（" + ((st.diag && st.diag.length) || 0) + " 条，排查用）";
        det.appendChild(sum);
        var pre = document.createElement("pre");
        pre.className = "m-pre";
        pre.textContent = (st.diag && st.diag.length) ? st.diag.join("\n") : "（无）";
        det.appendChild(pre);
        card.appendChild(det);
      }

      var acts = [];
      if (st.fsSupported) {
        acts.push({ text: "选择笔记目录…", onClick: function () { closeModal(); chooseDirFlow(); } });
      }
      acts.push({ text: "复制诊断报告", onClick: function () { copyText(S.report(), "诊断报告"); } });
      acts.push({ text: "立即备份", onClick: function () { closeModal(); backupAll(); } });
      acts.push({ text: "从备份恢复…", onClick: function () { closeModal(); restoreFlow(); } });
      acts.push({ text: "关闭", primary: true, onClick: closeModal });
      modalButtons(card, acts);
    });
  }

  // ---------------- 侧栏底部：统计 ----------------
  // 这里不再显示存储位置：存储状态弹窗（点状态栏）是唯一权威出口，
  // 同一信息两处显示只会出现「两处不一致、用户不知道该信哪个」。
  function renderSideFoot() {
    var foot = $("side-foot");
    if (!foot) { return; }
    var st = S.status();
    var totalNotes = 0, totalFolders = 0;
    state.nodes.forEach(function (n) {
      if (n.type === "note") {
        // 正文读不到的节点是「已删除 / 被外部移走」的空壳，后端已把它冻结。
        // 它不该算进「我有几篇笔记」，否则删过的笔记会让统计只增不减。
        if (!n.contentMissing) { totalNotes++; }
      } else { totalFolders++; }
    });
    foot.textContent = "";

    var stat = document.createElement("div");
    stat.className = "foot-stat";
    stat.innerHTML = '<span class="foot-num">' + totalNotes + '</span> 篇笔记 · ' +
      '<span class="foot-num">' + totalFolders + '</span> 个文件夹';
    foot.appendChild(stat);

    // 未配置 storage_dir 时给出醒目提示：笔记其实写进了插件默认目录，用户看不到 → 误以为没存储。
    // 注意这里只说「去哪看」，不重复贴路径（状态弹窗里有）。
    if (st.backend === "sidecar" && st.dirConfigured === false) {
      var warn = document.createElement("div");
      warn.className = "foot-warn";
      warn.textContent = "未配置「笔记存储目录」：笔记暂存在插件默认目录，在你自己的文件夹里看不到。"
        + "请在连接设置里填写后重新连接（点状态栏可看详情）。";
      foot.appendChild(warn);
    }
  }

  /** 授权一个本地目录，把笔记真正落盘 */
  function chooseDirFlow() {
    S.pickDirectory().then(function (r) {
      if (!r.ok) {
        toast(r.error || "无法选择目录", "warn");
        return null;
      }
      return S.reload().then(function (data) {
        if (applyLoaded(data) && state.nodes.length) {
          render();
          persist(false);
          toast("已载入本地目录中的笔记：" + r.name);
        } else {
          persist(false);
          toast("笔记将保存到本地目录：" + r.name);
        }
        renderStatus();
      });
    });
  }

  // ---------------- 渲染入口 ----------------
  function render() {
    renderTree();
    renderEditor();
    renderStatus();
    renderSideFoot();
    renderDiag();
    renderAITarget();   // AI 栏顶部要显示「当前处理哪篇 / 选中多少字」，换笔记就得跟着变
  }

  // ---------------- 节点操作 ----------------
  function select(id) {
    state.activeId = id;
    var n = byId(id);
    if (n && n.type === "folder" && state.expanded[id] === undefined) { state.expanded[id] = true; }
    persist(true);
    render();
  }

  function createNote(name, parentId, content) {
    var n = {
      id: uid(), type: "note", name: uniqueName(parentId, name || "未命名笔记"),
      parentId: parentId || null, content: content == null ? "" : content,
      createdAt: nowISO(), updatedAt: nowISO()
    };
    state.nodes.push(n);
    state.activeId = n.id;
    persist(false);
    render();
    $("editor").focus();
    return n;
  }

  function createFolder(name, parentId) {
    var f = {
      id: uid(), type: "folder", name: uniqueName(parentId, name || "新建文件夹"),
      parentId: parentId || null, createdAt: nowISO(), updatedAt: nowISO()
    };
    state.nodes.push(f);
    state.expanded[f.id] = true;
    state.activeId = f.id;
    persist(false);
    render();
    return f;
  }

  function renameNode(n) {
    promptModal("重命名", n.type === "folder" ? "文件夹名称" : "笔记标题", n.name, "保存").then(function (v) {
      if (!v) { return; }
      var finalName = uniqueName(n.parentId, v, n.id);
      n.name = finalName;
      n.updatedAt = nowISO();
      persist(false);
      render();
      toast("已重命名");
    });
  }

  function removeNode(n) {
    var extra = n.type === "folder" ? (countNotes(n.id) + " 条笔记") : "";
    confirmModal(
      "删除" + (n.type === "folder" ? "文件夹" : "笔记"),
      "确定删除「" + n.name + "」" + (extra ? "及其中的 " + extra : "") + "？此操作不可撤销。",
      "删除", true
    ).then(function (ok) {
      if (!ok) { return; }
      var kill = {};
      kill[n.id] = true;
      if (n.type === "folder") {
        state.nodes.forEach(function (x) { if (isDescendant(x.id, n.id)) { kill[x.id] = true; } });
      }
      state.nodes = state.nodes.filter(function (x) { return !kill[x.id]; });
      Object.keys(kill).forEach(function (id) {
        if (state.deletedIds.indexOf(id) < 0) { state.deletedIds.push(id); }
      });
      if (kill[state.activeId]) { state.activeId = null; }
      persist(false);
      render();
      toast("已删除");
    });
  }

  function doMove(id, destId) {
    var n = byId(id);
    if (!n) { return; }
    destId = destId || null;
    if ((n.parentId || null) === destId) { return; }
    if (n.type === "folder") {
      if (destId === n.id || isDescendant(destId, n.id)) {
        toast("不能把文件夹移动到它自己或它的子文件夹里", "warn");
        return;
      }
    }
    n.parentId = destId;
    n.name = uniqueName(destId, n.name, n.id);
    n.updatedAt = nowISO();
    if (destId) { state.expanded[destId] = true; }
    persist(false);
    render();
    toast("已移动到「" + (destId ? byId(destId).name : "根目录") + "」");
  }

  // ---------------- 右键菜单 ----------------
  function closeCtxMenu() {
    var m = $("ctx-menu");
    m.hidden = true;
    m.textContent = "";
  }
  function showCtxMenu(x, y, n) {
    var m = $("ctx-menu");
    m.textContent = "";
    m.hidden = false;

    function item(text, fn, danger) {
      var b = document.createElement("button");
      b.className = "ctx-item" + (danger ? " danger" : "");
      b.textContent = text;
      b.onclick = function () { closeCtxMenu(); fn(); };
      m.appendChild(b);
    }

    if (!n) {
      item("新建笔记", function () { createNote("未命名笔记", null, ""); });
      item("新建文件夹", function () { newFolderFlow(null); });
      if (ENABLE_IMPORT) { item("导入 .md 文件", pickImportFiles); }
      item("备份全部为 zip", backupAll);
      item("从备份恢复…", restoreFlow);
    } else if (n.type === "folder") {
      item("新建笔记", function () { createNote("未命名笔记", n.id, ""); });
      item("新建子文件夹", function () { newFolderFlow(n.id); });
      item("重命名", function () { renameNode(n); });
      item("移动到…", function () { moveNodeFlow(n); });
      item("导出此文件夹为 zip", function () { exportFolder(n); });
      item("删除文件夹", function () { removeNode(n); }, true);
    } else {
      item("重命名", function () { renameNode(n); });
      item("移动到…", function () { moveNodeFlow(n); });
      item("AI 分析", function () { openAIPanel("analyze"); });
      item("AI 润色", function () { openAIPanel("polish"); });
      item("AI 续写", function () { openAIPanel("continue"); });
      item("问 AI", function () { openAIPanel("ask"); });
      item("导出 .md", function () { exportNote(n); });
      item("复制正文", function () { copyText(n.content || "", "笔记正文"); });
      item("删除笔记", function () { removeNode(n); }, true);
    }

    var w = m.offsetWidth || 168, h = m.offsetHeight || 180;
    var left = Math.min(x, window.innerWidth - w - 8);
    var top = Math.min(y, window.innerHeight - h - 8);
    m.style.left = Math.max(4, left) + "px";
    m.style.top = Math.max(4, top) + "px";
    setTimeout(function () {
      document.addEventListener("click", closeCtxMenu, { once: true });
    }, 0);
  }

  // ---------------- 工具栏「更多」下拉 ----------------
  // 为什么收起来：原来工具栏一排放 6 个按钮，窗口一窄就换行、把正文往下挤。
  // 现在固定只显示「插入 SQL 块」和「AI 助手」，其余在这里展开。
  function setMoreMenuOpen(open) {
    var m = $("more-menu");
    if (!m) { return; }
    var next = !!open;
    m.hidden = !next;
    var b = $("btn-more");
    if (b) {
      b.setAttribute("aria-expanded", next ? "true" : "false");
      if (next) { b.classList.add("on"); } else { b.classList.remove("on"); }
    }
  }
  function closeMoreMenu() { setMoreMenuOpen(false); }
  function toggleMoreMenu() {
    var m = $("more-menu");
    setMoreMenuOpen(!!(m && m.hidden));
  }

  function moveNodeFlow(n) {
    moveModal(n).then(function (dest) {
      if (dest === null) { return; }
      doMove(n.id, dest);
    });
  }
  function newFolderFlow(parentId) {
    promptModal("新建文件夹", "文件夹名称", "新建文件夹", "创建").then(function (v) {
      if (v) { createFolder(v, parentId); }
    });
  }

  // ---------------- 导入 / 导出 / 备份 / 恢复 ----------------
  //
  // 落盘有两条通道，优先级从高到低：
  //   1. 宿主原生「另存为」（dbxPlugin.saveFile）—— 由宿主弹系统保存对话框，用户自己选目录和文件名。
  //      沙箱 iframe 里没有磁盘权限，a.download / blob 导航会被宿主静默取消，所以只能借宿主之手。
  //   2. 侧车写进「笔记存储目录」（toDisk=true）—— 宿主没有 saveFile 能力时的兜底，路径回显给用户。
  //
  // 备份必须包含配置：mdnotes-backup.json（版本/时间/原存储目录/计数）+ .mdnotes/meta.json（目录树索引）
  // + 全部正文 .md。只备份正文而不备份索引，恢复出来就是一堆没有名字和层级的孤儿文件。

  function merge(o, extra) {
    var out = {}, k;
    for (k in (o || {})) { if (Object.prototype.hasOwnProperty.call(o, k)) { out[k] = o[k]; } }
    for (k in (extra || {})) { if (Object.prototype.hasOwnProperty.call(extra, k)) { out[k] = extra[k]; } }
    return out;
  }

  function mimeOf(name) {
    var s = String(name || "").toLowerCase();
    if (/\.zip$/.test(s)) { return "application/zip"; }
    if (/\.md$/.test(s)) { return "text/markdown"; }
    if (/\.txt$/.test(s)) { return "text/plain"; }
    return "application/octet-stream";
  }

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) { return n + " B"; }
    if (n < 1024 * 1024) { return (n / 1024).toFixed(1) + " KB"; }
    return (n / 1024 / 1024).toFixed(2) + " MB";
  }

  /** 让侧车产出字节，再交给用户：优先宿主「另存为」（自选目录），否则回退写进存储目录 */
  function saveViaSidecar(method, params, what, linesFn) {
    if (!S.hasHostSave()) {
      return S.invoke(method, merge(params, { toDisk: true })).then(function (d) {
        showPathModal("已" + what + "到笔记存储目录", d.path);
      }).catch(function (e) {
        toast(what + "失败：" + (e && e.message ? e.message : e), "warn");
      });
    }
    return S.invoke(method, params).then(function (r) {
      var name = r.fileName || ("md-notes" + (method.indexOf("backup") >= 0 ? ".zip" : ".md"));
      return S.saveFile(name, mimeOf(name), r.dataBase64).then(function (res) {
        if (res.canceled) { toast("已取消" + what); return; }
        if (res.ok) { showSavedModal("已" + what, res.path || name, linesFn ? linesFn(r) : null); return; }
        toast("「另存为」不可用（" + res.error + "），改为写入笔记存储目录", "warn");
        return S.invoke(method, merge(params, { toDisk: true })).then(function (d) {
          showPathModal("已" + what + "到笔记存储目录", d.path);
        });
      });
    }).catch(function (e) {
      toast(what + "失败：" + (e && e.message ? e.message : e), "warn");
    });
  }

  function exportNote(n) {
    if (!n) { toast("请先选择一条笔记", "warn"); return; }
    return saveViaSidecar("notes/exportNote", { id: n.id }, "导出笔记");
  }
  function exportFolder(folder) {
    if (!folder) { toast("请先选择一个文件夹", "warn"); return; }
    return saveViaSidecar("notes/backup", { scope: folder.id }, "备份文件夹", backupLines);
  }
  function backupAll() {
    return saveViaSidecar("notes/backup", {}, "备份全部笔记", backupLines);
  }

  /** 备份成功后把「包里装了什么」摊开说 —— 「含配置」必须看得见，否则没人知道它能用来恢复。 */
  function backupLines(r) {
    var lines = [
      "包含：" + (r.count || 0) + " 篇笔记 · " + (r.folders || 0) + " 个文件夹"
        + " · " + (r.assets || 0) + " 张图片",
      "已含配置：mdnotes-backup.json（版本 / 导出时间 / 原存储目录）",
      "　　　　　.mdnotes/meta.json（目录树索引，恢复出层级和标题靠它）",
      "包体积：" + fmtBytes(r.bytes)
    ];
    if (r.assets) {
      lines.splice(1, 0, "图片目录：assets/（笔记正文引用的图片都在这里，恢复后可直接显示）");
    }
    if (r.storageDir) { lines.push("原存储目录：" + r.storageDir); }
    lines.push("");
    lines.push("要恢复：工具栏「恢复备份…」选中这个 zip 即可。");
    return lines;
  }

  /** 已保存到用户所选目录的弹窗 */
  function showSavedModal(title, path, extraLines, actions) {
    openModal(function (card) {
      var h = document.createElement("h3"); h.textContent = title; card.appendChild(h);
      var p = document.createElement("p");
      p.className = "m-msg";
      p.textContent = "已保存到你选择的目录：";
      card.appendChild(p);
      var ta = document.createElement("textarea");
      ta.className = "m-text";
      ta.value = path || "";
      ta.readOnly = true;
      card.appendChild(ta);
      if (extraLines && extraLines.length) {
        var pre = document.createElement("pre");
        pre.className = "m-pre";
        pre.textContent = extraLines.join("\n");
        card.appendChild(pre);
      }
      var acts = [];
      if (path) { acts.push({ text: "复制路径", onClick: function () { copyText(path, "文件路径"); } }); }
      (actions || []).forEach(function (a) { acts.push(a); });
      acts.push({ text: "关闭", primary: !actions || !actions.length, onClick: closeModal });
      modalButtons(card, acts);
    });
  }

  function showPathModal(title, path) {
    openModal(function (card) {
      var h = document.createElement("h3"); h.textContent = title; card.appendChild(h);
      var p = document.createElement("p");
      p.className = "m-msg";
      p.textContent = "文件已生成到你的笔记存储目录：";
      card.appendChild(p);
      var ta = document.createElement("textarea");
      ta.className = "m-text";
      ta.value = path || "";
      ta.readOnly = true;
      card.appendChild(ta);
      modalButtons(card, [
        { text: "关闭", onClick: closeModal },
        { text: "复制路径", primary: true, onClick: function () { copyText(path, "导出路径"); } }
      ]);
    });
  }

  /**
   * 多行内容确认框（恢复这种破坏性操作要先逐条列清楚）。
   *
   * 注意：这里**不能**也叫 confirmModal —— 同名函数声明会被后声明的覆盖，
   * 而上面那个 confirmModal(title, message, ...) 收的是字符串。
   * 一旦重名，先声明的那个被顶掉，removeNode 传字符串进来就会
   * `lines.join is not a function` 抛错 → 「删除」按钮点了毫无反应（弹窗都出不来）。
   */
  function confirmListModal(title, lines, okText) {
    return new Promise(function (resolve) {
      var done = function (v) { closeModal(); resolve(v); };
      openModal(function (card) {
        var h = document.createElement("h3"); h.textContent = title; card.appendChild(h);
        var pre = document.createElement("pre");
        pre.className = "m-pre";
        pre.textContent = (lines || []).join("\n");
        card.appendChild(pre);
        modalButtons(card, [
          { text: "取消", onClick: function () { done(false); } },
          { text: okText || "确定", primary: true, onClick: function () { done(true); } }
        ]);
      });
    });
  }

  // ---------------- 从备份恢复 ----------------

  function restoreFlow() {
    var inp = $("backup-input");
    if (!inp) { toast("恢复入口不可用", "warn"); return; }
    inp.value = "";
    inp.click();
  }

  function handleRestoreFile(files) {
    var f = files && files[0];
    if (!f) { return; }
    // 宿主对 request 参数有 2 MiB 上限，base64 之后能带上行的 zip 约 1.5 MB。
    // 超过就明确拒绝并给替代方案，而不是让它失败在一个看不懂的报错上。
    if (f.size > S.MAX_UPSTREAM_BYTES) {
      toast("备份包太大（" + fmtBytes(f.size) + " > 上限 " + fmtBytes(S.MAX_UPSTREAM_BYTES)
        + "）：请手动解压后把 .md 放回存储目录", "warn");
      return;
    }
    var b64 = "";
    S.readFileAsBase64(f).then(function (v) {
      b64 = v;
      return S.invoke("notes/restore", { dataBase64: b64, dryRun: true });
    }).then(function (r) {
      var bi = r.backup || {};
      var lines = [
        "备份文件：" + f.name + "（" + fmtBytes(f.size) + "）",
        "备份时间：" + (bi.exportedAt || "（未记录）"),
        "插件版本：" + (bi.version || "（未记录）"),
        "备份时存储目录：" + (bi.storageDir || "（未记录）"),
        "包含：" + r.notes + " 篇笔记 · " + r.folders + " 个文件夹"
          + " · " + (r.assets || 0) + " 张图片",
        "",
        "将写入当前存储目录：" + r.storageDir,
        "同名笔记会被覆盖，目录树索引会被替换为备份时的状态。",
        (r.assets ? "图片会一并恢复到 " + r.storageDir + "\\assets\\。" : "这份备份里没有图片。"),
        "恢复前会自动另存一份 pre-restore-*.zip 作为退路。"
      ];
      return confirmListModal("确认恢复？", lines, "开始恢复");
    }).then(function (ok) {
      if (!ok) { toast("已取消恢复"); return null; }
      // 恢复前先把挂起的防抖写落定，避免「恢复完成」之后又被那一帧旧快照覆盖。
      return S.flush().then(function () {
        return S.invoke("notes/restore", { dataBase64: b64 });
      }).then(function (r) {
        return S.reload().then(function (data) {
          applyLoaded(data);
          render();
          persist(false);
          var lines = [
            "已恢复 " + r.notes + " 篇笔记 · " + r.folders + " 个文件夹"
              + " · " + (r.assets || 0) + " 张图片",
            "存储目录：" + r.storageDir
          ];
          lines.push(r.safetyPath
            ? ("恢复前的快照（退路）：" + r.safetyPath)
            : "（恢复前没有笔记，无需快照）");
          showSavedModal("恢复完成", r.storageDir, lines);
        });
      });
    }).catch(function (e) {
      toast("恢复失败：" + (e && e.message ? e.message : e), "warn");
    });
  }
  /* ---------------- 图片：粘贴 / 拖入 ----------------
   *
   * 为什么是「落盘 + 相对路径」而不是内嵌 base64：
   *   1) 一张截图 base64 后体积涨 1/3，塞进 .md 会让整篇笔记的读写都变重
   *      （整库是一次性快照读写，还受 2 MiB 桥接上限约束）；
   *   2) 外部编辑器（VS Code / Obsidian）打开就是一堆乱码，用户根本没法维护；
   *   3) 相对路径天然可移植：备份 zip 带上 assets/ 目录，换台机器照样看得到图。
   * 为什么必须走侧车：沙箱前端没有磁盘权限（CSP default-src 'none'，
   * window.origin 还是 opaque origin），唯一落盘通道就是 invoke → 侧车。
   * 预览时再按相对路径把字节取回来，用 blob: URL 显示。
   */
  var IMG_MAX_EDGE = 1600;      // 最长边上限：截图通常 2~3K，压到 1600 足够看
  var IMG_SMALL = 1024 * 1024;  // 小于 1MB 且不超尺寸就原样送出，避免二次压缩掉透明度
  var IMG_CACHE = {};           // relPath -> blob: URL（同一篇里重复引用不重复取）
  var IMG_CACHE_N = 0;

  /** 图片字节取不到时的占位（Live Preview 里替换 <img>） */
  function placeholderImgMissing(rel) {
    var span = document.createElement("span");
    span.className = "md-img-missing";
    span.textContent = "🖼 图片缺失：" + rel;
    span.title = "文件不在 assets/ 里了。点击复制路径。";
    span.onclick = function () { copyText(rel, "图片路径"); };
    return span;
  }

  function imgCacheGet(rel) { return IMG_CACHE[rel] || null; }
  function imgCachePut(rel, url) {
    if (IMG_CACHE_N > 200) { clearImgCache(); }   // 上限，避免长时间使用后内存无限涨
    IMG_CACHE[rel] = url;
    IMG_CACHE_N++;
  }
  function clearImgCache() {
    for (var k in IMG_CACHE) { try { URL.revokeObjectURL(IMG_CACHE[k]); } catch (e) { /* ignore */ } }
    IMG_CACHE = {};
    IMG_CACHE_N = 0;
  }

  /** base64 → Uint8Array（沙箱里有 atob，逐字节拼） */
  function base64ToU8(b64) {
    var bin = atob(String(b64 || ""));
    var n = bin.length;
    var out = new Uint8Array(n);
    for (var i = 0; i < n; i++) { out[i] = bin.charCodeAt(i); }
    return out;
  }

  /**
   * 把渲染结果里的 <img data-src="assets/..."> 换成真正能显示的 <img src="blob:...">。
   * 渲染是同步的、取字节是异步的，所以分两步；取不到就降级成可点击的占位（别留破图）。
   */
  function resolveMarkdownImages(root) {
    if (!root || !root.querySelectorAll) { return; }
    var imgs = root.querySelectorAll("img[data-src]");
    for (var i = 0; i < imgs.length; i++) {
      (function (img) {
        var rel = img.getAttribute("data-src");
        var hit = imgCacheGet(rel);
        if (hit) {
          img.removeAttribute("data-src");
          img.src = hit;
          return;
        }
        S.getAsset(rel).then(function (r) {
          var url = URL.createObjectURL(new Blob([base64ToU8(r.dataBase64)], { type: r.mime || "image/png" }));
          imgCachePut(rel, url);
          img.removeAttribute("data-src");
          img.src = url;
        }).catch(function () {
          img.removeAttribute("data-src");
          var span = document.createElement("span");
          span.className = "md-img-missing";
          span.textContent = "🖼 图片缺失：" + rel;
          span.title = "文件不在 assets/ 里了（被移走或删除）。点击复制路径。";
          span.onclick = function () { copyText(rel, "图片路径"); };
          if (img.parentNode) { img.parentNode.replaceChild(span, img); }
        });
      })(imgs[i]);
    }
  }

  /** 在光标处插入文本（图片 markdown 用），并立即落盘 + 刷新预览 */
  function insertAtCursor(text) {
    var ed = $("editor");
    var n = activeNote();
    if (!ed || !n) { toast("请先在左侧选择一条笔记", "warn"); return; }
    var v = String(ed.value || "");
    var s = (ed.selectionStart == null) ? v.length : ed.selectionStart;
    var e = (ed.selectionEnd == null) ? s : ed.selectionEnd;
    ed.value = v.slice(0, s) + text + v.slice(e);
    var pos = s + text.length;
    ed.selectionStart = pos;
    ed.selectionEnd = pos;
    commitEditor(n, ed);
  }

  /**
   * 读一个图片文件，必要时压到最长边 IMG_MAX_EDGE，返回 { mime, dataBase64 }。
   * GIF 不压 —— canvas 会把动画拍成一张静帧，那样还不如不压。
   */
  function prepareImageForStore(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onerror = function () { reject(new Error("读不到图片文件")); };
      fr.onload = function () {
        var dataUrl = String(fr.result || "");
        var raw = dataUrl.slice(dataUrl.indexOf(",") + 1);
        var mime = file.type || "image/png";
        if (mime === "image/gif" || file.size <= IMG_SMALL) {
          resolve({ mime: mime, dataBase64: raw });
          return;
        }
        var img = new Image();
        img.onload = function () {
          var w = img.naturalWidth || 0, h = img.naturalHeight || 0;
          var scale = Math.min(1, IMG_MAX_EDGE / Math.max(w, h));
          if (scale >= 1) { resolve({ mime: mime, dataBase64: raw }); return; }
          var cv = document.createElement("canvas");
          cv.width = Math.max(1, Math.round(w * scale));
          cv.height = Math.max(1, Math.round(h * scale));
          cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
          // PNG 保留透明通道；其余按 JPEG 压（照片类能小一个量级）
          var out = (mime === "image/png") ? "image/png" : "image/jpeg";
          cv.toBlob(function (blob) {
            if (!blob) { reject(new Error("图片压缩失败")); return; }
            var fr2 = new FileReader();
            fr2.onload = function () {
              var s = String(fr2.result || "");
              resolve({ mime: out, dataBase64: s.slice(s.indexOf(",") + 1) });
            };
            fr2.onerror = function () { reject(new Error("读不到压缩后的图片")); };
            fr2.readAsDataURL(blob);
          }, out, 0.85);
        };
        img.onerror = function () { reject(new Error("不是有效的图片文件")); };
        img.src = dataUrl;
      };
      fr.readAsDataURL(file);
    });
  }

  function altForFileName(name) {
    var base = String(name || "").replace(/\.[a-z0-9]+$/i, "");
    return base || "图片";
  }

  /** 粘贴/拖入一个图片：压缩 → 侧车落盘 → 在光标处插入相对路径 */
  function insertImageFile(file) {
    prepareImageForStore(file).then(function (out) {
      return S.putAsset(out.mime, out.dataBase64, file.name).then(function (r) {
        insertAtCursor("\n![" + altForFileName(file.name) + "](" + r.relPath + ")\n");
        toast("已插入图片 " + r.relPath + "（" + Math.round(r.bytes / 1024) + " KB）");
      });
    }).catch(function (e) {
      toast("图片插入失败：" + aiErrText(e), "warn");
    });
  }

  /** 拖进来的东西里有没有图片（.md 的拖放导入已下线，不再接管） */
  function hasDroppableImage(dt) {
    if (!dt || !dt.files) { return false; }
    for (var i = 0; i < dt.files.length; i++) {
      if (/^image\//.test(dt.files[i].type || "")) { return true; }
    }
    return false;
  }

  /** 编辑器上的粘贴 / 拖入图片。
   *  注意：**只处理图片**。曾经还支持把 .md 拖进来触发导入，但沙箱里 HTML5 拖放拿不到
   *  dataTransfer.files（拖拽一律出禁止光标），功能实际不可用 —— 已整体去掉，
   *  导入统一走「更多 → 导入 .md」，不再给用户一个做不到的说明。 */
  function bindEditorImageCapture() {
    var ed = $("editor");
    if (!ed) { return; }
    ed.addEventListener("paste", function (e) {
      var items = (e.clipboardData && e.clipboardData.items) || [];
      var file = null;
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (it.kind === "file" && /^image\//.test(it.type || "")) { file = it.getAsFile(); break; }
      }
      if (!file) { return; }        // 纯文本粘贴：走默认行为
      e.preventDefault();           // 否则浏览器会把一长串 data: URL 塞进正文
      insertImageFile(file);
    });
    var onDrop = function (e) {
      var dt = e.dataTransfer;
      if (!dt || !dt.files || !dt.files.length) { return; }
      var img = null;
      for (var i = 0; i < dt.files.length; i++) {
        if (/^image\//.test(dt.files[i].type || "")) { img = img || dt.files[i]; }
      }
      if (img) { e.preventDefault(); insertImageFile(img); }
    };
    ed.addEventListener("dragover", function (e) { if (hasDroppableImage(e.dataTransfer)) { e.preventDefault(); } });
    ed.addEventListener("drop", onDrop);
  }

  /* ---------------- 导入 .md ----------------
   * 入口只有一个：工具栏「更多 → 导入 .md」，在弹框里选「文件」或「文件夹」。
   * （历史上还支持把 .md 拖进编辑器 / 拖到左侧目录树，但沙箱里 HTML5 拖放拿不到
   *  dataTransfer.files，实际做不到 —— 已整体下线，别再写回文档或代码里。） */

  /** 打开「导入 .md」的选择器：先问一句是选文件还是选整个文件夹。
   *  取元素一律用安全写法（先赋值再判空），元素缺失时给提示而不是抛错连坐整页。 */
  function pickImportFiles() {
    openModal(function (card) {
      var h = document.createElement("h3");
      h.textContent = "导入 Markdown 笔记";
      card.appendChild(h);
      var p = document.createElement("p");
      p.className = "m-msg";
      p.textContent = "支持 .md / .markdown / .txt。选文件夹会保留里面的目录结构导入到存储目录。";
      card.appendChild(p);
      modalButtons(card, [
        { text: "选择文件…", onClick: function () { closeModal(); clickInput("file-input"); } },
        { text: "选择文件夹…", primary: true, onClick: function () { closeModal(); clickInput("dir-input"); } },
        { text: "取消", onClick: function () { closeModal(); } }
      ]);
    });
  }

  /** 安全地触发一个隐藏 input（元素缺失不该让调用方崩） */
  function clickInput(id) {
    var el = $(id);
    if (el) { el.click(); } else { toast("这个导入入口不可用（元素缺失）", "warn"); }
  }

  function importRelPath(f) {
    // webkitRelativePath 形如 "笔记/子目录/a.md"；普通多选只有文件名
    return String((f && f.webkitRelativePath) || (f && f.name) || "");
  }

  /** 从 FileList 里挑出 Markdown（选文件夹时会把目录下所有文件都送上来） */
  function mdFilesOnly(files) {
    var out = [];
    var list = files || [];
    for (var i = 0; i < list.length; i++) {
      var f = list[i];
      var name = String(f.name || "");
      // 跳过隐藏文件与 macOS 的 __MACOSX / ._ 伴生文件
      if (!/\.(md|markdown|txt)$/i.test(name)) { continue; }
      if (/^\./.test(name) || /(^|\/)__MACOSX\//.test(importRelPath(f))) { continue; }
      out.push(f);
    }
    return out;
  }

  function importTitleFrom(text, name) {
    var m = /^\s*#\s+(.+)$/m.exec(String(text || ""));
    if (m && m[1].trim()) { return m[1].trim().slice(0, 80); }
    return stripExt(name);
  }

  /** 按名字找/建子文件夹（导入时按相对路径重建目录用） */
  function ensureFolder(name, parentId) {
    var hit = childrenOf(parentId).filter(function (n) {
      return n.type === "folder" && String(n.name).toLowerCase() === String(name).toLowerCase();
    })[0];
    return hit || createFolder(name, parentId);
  }

  /**
   * 打开导入弹框。files 是 File 数组（由文件/文件夹选择器给出）。
   * 选项：目标文件夹、同名笔记怎么办（跳过/自动改名/覆盖）、每个文件的标题（取首个 H1，可改）。
   */
  function openImportModal(files) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) { return; }
    var items = [];
    var pending = list.length;
    list.forEach(function (f) {
      S.readFileAsText(f).then(function (txt) {
        items.push({ rel: importRelPath(f), title: importTitleFrom(txt, f.name), text: txt, ok: true });
      }).catch(function () {
        items.push({ rel: importRelPath(f), title: stripExt(f.name), text: "", ok: false });
      }).then(function () {
        if (--pending === 0) { build(); }
      });
    });

    function build() {
      var good = items.filter(function (x) { return x.ok; });
      if (!good.length) { toast("没有可导入的 .md 文件（读不出来）", "warn"); return; }
      var policy = "skip";
      var titleInputs = [];
      var sel = null;

      openModal(function (card) {
        var h = document.createElement("h3");
        h.textContent = "导入 .md 文件";
        card.appendChild(h);
        var p = document.createElement("p");
        p.className = "m-msg";
        p.textContent = "共 " + good.length + " 个文件" +
          (good.some(function (x) { return x.rel.indexOf("/") >= 0; }) ? "，会按相对路径重建目录结构" : "") + "。";
        card.appendChild(p);

        var lab = document.createElement("label");
        lab.className = "m-label";
        lab.textContent = "导入到";
        card.appendChild(lab);
        sel = document.createElement("select");
        sel.className = "m-input";
        folderOptions(null).forEach(function (o) {
          var op = document.createElement("option");
          op.value = o.id;
          op.textContent = o.label;
          if (o.id === (targetFolderId() || "")) { op.selected = true; }
          sel.appendChild(op);
        });
        card.appendChild(sel);

        var lab2 = document.createElement("label");
        lab2.className = "m-label";
        lab2.textContent = "同名笔记";
        card.appendChild(lab2);
        var radios = document.createElement("div");
        radios.className = "import-radios";
        [["skip", "跳过（保留现有）"], ["rename", "自动改名"], ["overwrite", "覆盖内容"]].forEach(function (r) {
          var lb = document.createElement("label");
          lb.className = "m-radio";
          var rd = document.createElement("input");
          rd.type = "radio";
          rd.name = "import-policy";
          rd.value = r[0];
          if (r[0] === "skip") { rd.checked = true; }
          rd.onchange = function () { policy = r[0]; };
          lb.appendChild(rd);
          var sp = document.createElement("span");
          sp.textContent = r[1];
          lb.appendChild(sp);
          radios.appendChild(lb);
        });
        card.appendChild(radios);

        var lab3 = document.createElement("label");
        lab3.className = "m-label";
        lab3.textContent = "标题（默认取首个一级标题，可改）";
        card.appendChild(lab3);
        var box = document.createElement("div");
        box.className = "import-list";
        good.forEach(function (it) {
          var row = document.createElement("div");
          row.className = "import-row";
          var inp = document.createElement("input");
          inp.className = "m-input";
          inp.value = it.title;
          titleInputs.push({ it: it, el: inp });
          row.appendChild(inp);
          if (it.rel.indexOf("/") >= 0) {
            var rel = document.createElement("span");
            rel.className = "import-rel";
            rel.textContent = it.rel;
            row.appendChild(rel);
          }
          box.appendChild(row);
        });
        card.appendChild(box);

        modalButtons(card, [
          { text: "取消", onClick: function () { closeModal(); } },
          { text: "开始导入", primary: true, onClick: runImport }
        ]);
      });

      function runImport() {
        titleInputs.forEach(function (x) { x.it.title = String(x.el.value || "").trim() || x.it.title; });
        var rootId = sel.value || null;
        var made = 0, skipped = 0, overwritten = 0, renamed = 0;
        good.forEach(function (it) {
          // 目录部分按相对路径重建："a/b.md" → 文件夹 a 下的笔记 b
          var parts = it.rel.split("/");
          parts.pop();
          var pid = rootId;
          parts.filter(function (x) { return x && x !== "."; }).forEach(function (seg) {
            pid = ensureFolder(seg, pid).id;
          });

          var dup = childrenOf(pid).filter(function (n) {
            return n.type === "note" && String(n.name).toLowerCase() === String(it.title).toLowerCase();
          })[0];
          if (dup) {
            if (policy === "skip") { skipped++; return; }
            if (policy === "overwrite") {
              dup.content = it.text;
              dup.updatedAt = nowISO();
              // 正文没读上来过的笔记，快照会省略 content —— 覆盖必须清掉这个标记，否则写了也不落盘
              delete state.contentMissing[dup.id];
              overwritten++;
              return;
            }
            importCreateNote(it.title, pid, it.text);   // uniqueName 会自动加 (2)(3)
            renamed++;
            return;
          }
          importCreateNote(it.title, pid, it.text);
          made++;
        });
        persist(false);
        render();
        closeModal();
        var bits = ["已导入 " + made];
        if (overwritten) { bits.push("覆盖 " + overwritten); }
        if (renamed) { bits.push("改名 " + renamed); }
        if (skipped) { bits.push("跳过 " + skipped); }
        toast(bits.join(" · "));
      }
    }
  }

  /** 批量导入用的建笔记：只改内存，不做 persist/render（最后由调用方一次做完，避免 O(n²) 次全库保存） */
  function importCreateNote(title, pid, text) {
    state.nodes.push({
      id: uid(), type: "note", name: uniqueName(pid, title || "未命名笔记"),
      parentId: pid || null, content: text == null ? "" : text,
      createdAt: nowISO(), updatedAt: nowISO()
    });
  }

  function handleImport(files) {
    openImportModal(files);
  }
  function copyText(text, what) {
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      return ok;
    }
    var done = function (ok) { toast(ok ? ("已复制" + (what ? "（" + what + "）" : "")) : "复制失败，请手动选择复制", ok ? "" : "warn"); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }).catch(function () { done(fallback()); });
    } else {
      done(fallback());
    }
  }

  // ---------------- 与数据库表联动 ----------------
  function parseFields(text) {
    return String(text || "").split(/\r?\n/).map(function (l) { return l.trim(); })
      .filter(Boolean).map(function (l) {
        var parts = l.split(/\s+/);
        return { name: parts[0], type: parts.slice(1).join(" ") };
      });
  }
  function tableMarkdown(table, fields) {
    var L = [];
    L.push("# 表设计笔记：" + table);
    L.push("");
    L.push("> 创建于 " + new Date().toLocaleString("zh-CN"));
    L.push("");
    L.push("## 字段清单");
    L.push("");
    if (fields.length) {
      L.push("| 列名 | 类型 | 说明 |");
      L.push("| --- | --- | --- |");
      fields.forEach(function (f) { L.push("| " + f.name + " | " + (f.type || "") + " |  |"); });
    } else {
      L.push("（未提供字段清单）");
    }
    L.push("");
    L.push("## 设计说明");
    L.push("");
    L.push("- 主键 / 唯一键：");
    L.push("- 索引设计：");
    L.push("- 数据量级与增长：");
    L.push("");
    L.push("## 踩坑记录");
    L.push("");
    L.push("- ");
    L.push("");
    L.push("## SQL 心得");
    L.push("");
    L.push("```sql");
    var cols = fields.length ? fields.slice(0, 6).map(function (f) { return f.name; }).join(", ") : "*";
    L.push("SELECT " + cols);
    L.push("FROM " + table);
    L.push("LIMIT 100;");
    L.push("```");
    return L.join("\n");
  }

  function openTableModal(prefill) {
    var tm = $("table-modal");
    var folderSel = $("tn-folder");
    folderSel.textContent = "";
    folderOptions(null).forEach(function (o) {
      var op = document.createElement("option");
      op.value = o.id; op.textContent = o.label;
      folderSel.appendChild(op);
    });
    var def = targetFolderId();
    if (def) { folderSel.value = def; }
    $("tn-table").value = (prefill && prefill.table) || "";
    $("tn-fields").value = (prefill && prefill.fields) || "";
    tm.hidden = false;
    setTimeout(function () { $("tn-table").focus(); }, 0);
  }
  function closeTableModal() { $("table-modal").hidden = true; }
  function submitTableModal() {
    var table = String($("tn-table").value || "").trim();
    if (!table) { toast("请填写表名", "warn"); return; }
    var fields = parseFields($("tn-fields").value);
    var parent = $("tn-folder").value || null;
    closeTableModal();
    createNote("表设计：" + table, parent, tableMarkdown(table, fields));
    toast("已为「" + table + "」创建笔记");
  }

  /** 从宿主传入的上下文自动建笔记（右键「为此表新建笔记」） */
  /**
   * 处理「为此表新建笔记」上下文。
   * 上下文有两个来源：
   *  1) 宿主直接把 context 挂在桥接对象上（dbxPlugin.context）
   *  2) 右键菜单由侧车记录到 pending，前端 notes/load 取回（不依赖宿主的打开方法名）
   */
  function handleHostContext(pending) {
    var ctx = pending || null;
    if (!ctx) {
      try { ctx = window.dbxPlugin && window.dbxPlugin.context; } catch (e) { ctx = null; }
    }
    if (!ctx) { return; }
    var table = ctx.tableName || ctx.table || ctx.name || ctx.objectName || "";
    if (!table) { return; }
    var cols = ctx.columns || ctx.fields || [];
    var fieldsText = cols.map(function (c) {
      if (typeof c === "string") { return c; }
      return (c.name || c.column || "") + (c.type ? " " + c.type : "");
    }).filter(Boolean).join("\n");

    var title = "表设计：" + table;
    var exist = state.nodes.filter(function (n) { return n.type === "note" && n.name === title; })[0];
    if (exist) {
      state.activeId = exist.id;
      persist(false);
      render();
      toast("已打开已有笔记：" + title);
      return;
    }
    createNote(title, null, tableMarkdown(table, parseFields(fieldsText)));
    toast("已为「" + table + "」创建笔记");
  }

  function insertSqlBlock() {
    var n = activeNote();
    if (!n) { toast("请先选择一条笔记", "warn"); return; }
    var ta = $("editor");
    var table = "";
    var m = String(n.name || "").match(/表设计[：:]\s*(.+)$/);
    if (m) { table = m[1].trim(); }
    var block = "\n```sql\nSELECT *\nFROM " + (table || "your_table") + "\nLIMIT 100;\n```\n";
    var start = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    var end = ta.selectionEnd == null ? ta.value.length : ta.selectionEnd;
    var v = ta.value;
    ta.value = v.slice(0, start) + block + v.slice(end);
    var pos = start + block.length;
    ta.selectionStart = ta.selectionEnd = pos;
    n.content = ta.value;
    n.updatedAt = nowISO();
    ta.focus();
    persist(false);
    renderPreview();
    updateCounter();
  }

  function firstSqlBlock(text) {
    var re = /```[ \t]*sql[ \t]*\r?\n([\s\S]*?)```/gi;
    var m = re.exec(String(text || ""));
    return m ? m[1] : "";
  }
  function copySqlToDbx() {
    var ta = $("editor");
    var sel = ta.value.slice(ta.selectionStart || 0, ta.selectionEnd || 0);
    var sql = sel.trim() ? sel.trim() : firstSqlBlock(ta.value);
    if (!sql) { sql = ta.value; }
    if (!String(sql).trim()) { toast("没有可复制的 SQL", "warn"); return; }
    copyText(sql, "SQL，可直接粘贴到 DBX SQL 编辑器");
  }

  // ---------------- 初始化示例（仅在完全没有数据时） ----------------
  function seed() {
    var welcome =
      "# 欢迎使用 AI.MD 笔记\n\n" +
      "这是你的第一篇笔记。左侧是目录树，右侧是编辑器与实时预览。\n\n" +
      "## 支持的语法\n\n" +
      "- 标题、列表、**加粗**、*斜体*、`行内代码`\n" +
      "- > 引用\n\n" +
      "| 列名 | 类型 | 说明 |\n" +
      "| --- | --- | --- |\n" +
      "| id | bigint | 主键 |\n\n" +
      "## SQL 代码块（自动高亮）\n\n" +
      "```sql\nSELECT id, name\nFROM users\nWHERE created_at >= '2026-01-01'\nORDER BY id DESC\nLIMIT 100;\n```\n\n" +
      "> 提示：右上角「复制 SQL 到 DBX」会提取第一个 ```sql 块，粘贴进原生 SQL 编辑器即可执行。\n";

    var tips =
      "# DBX 使用心得\n\n" +
      "## 慢查询排查\n\n" +
      "1. 先看执行计划\n" +
      "2. 再确认索引是否命中\n\n" +
      "```sql\nEXPLAIN SELECT * FROM orders WHERE user_id = 42;\n```\n\n" +
      "## 踩坑\n\n" +
      "- 大表 `COUNT(*)` 很慢，改用近似值或缓存。\n";

    var f = { id: uid(), type: "folder", name: "示例", parentId: null, createdAt: nowISO(), updatedAt: nowISO() };
    var n1 = { id: uid(), type: "note", name: "欢迎使用 AI.MD 笔记", parentId: null, content: welcome, createdAt: nowISO(), updatedAt: nowISO() };
    var n2 = { id: uid(), type: "note", name: "DBX 使用心得", parentId: f.id, content: tips, createdAt: nowISO(), updatedAt: nowISO() };
    state.nodes = [f, n1, n2];
    state.expanded[f.id] = true;
    state.activeId = n1.id;
  }

  // ---------------- AI 助手（右侧常驻栏） ----------------
  //
  // 模型调用全部发生在侧车（前端在沙箱里既没有网络，也拿不到密钥）。
  // 这里只负责：取目标文本 → 展示结果（带会话记录）→ 让用户**显式**选择
  // 「插入到光标 / 替换选中 / 追加到末尾 / 复制」。
  // 任何会覆盖已有正文的操作（替换选中、在有选区时插入）都必须先过确认框 ——
  // 与全插件的「不静默覆盖」原则一致。
  //
  // 为什么不做成弹窗：弹窗会遮住笔记、关掉就丢历史，而 AI 结果常常要边看边改。
  //
  // noContext = 没有笔记正文时**仍然可用**：
  //   「提问」退化成纯对话，「续写」退化成按你的要求自由生成（两者都要求你写下问题/要求）；
  //   「分析」「润色」的语义就是处理一份现成文本，没有正文做不了 —— 所以它们没这个标记。
  var AI_TASKS = [
    { id: "analyze", label: "分析", hint: "总结要点、待办与矛盾之处", needsInput: false, go: "开始分析", noContext: false },
    { id: "polish", label: "润色", hint: "保持原意与 Markdown 结构，改善表达", needsInput: true, go: "开始润色", noContext: false },
    { id: "continue", label: "续写", hint: "在末尾接着写；没有正文时按你的要求写", needsInput: true, go: "开始续写", noContext: true },
    { id: "ask", label: "提问", hint: "针对笔记提问；没有正文时就是纯对话", needsInput: true, go: "提问", noContext: true }
  ];

  // 两个模式（默认聊天）：
  //   聊天 —— 纯对话：只发你写的话，不带任何笔记内容；不涉及"分析对象"，也没有写回操作。
  //   创作 —— 处理笔记：出现「分析对象」与任务标签，结果带四个写回操作。
  var AI_VIEWS = [
    { id: "chat", label: "聊天", hint: "纯对话：只发你的消息，不带笔记内容" },
    { id: "create", label: "创作", hint: "处理笔记：可指定分析对象，结果能写回笔记" }
  ];

  // 缺配置时给中文名，用户才知道要去填哪一项
  var AI_MISSING_LABEL = {
    enabled: "启用 AI 功能",
    baseUrl: "API 地址",
    model: "模型名称",
    apiKey: "API 密钥"
  };

  var AI_MAX_ENTRIES = 20;   // 只留最近若干条，避免长时间使用后内存无限增长

  var aiState = {
    open: false,
    view: "chat",        // chat（默认，纯对话）| create（创作：带分析对象与写回）
    task: "analyze",     // 仅创作模式使用
    cfg: null,
    busy: false,
    entries: [],
    cfgPristine: true,   // 配置弹框还没被用户改过（没改过就允许用服务端值覆盖表单）
    targetMode: "auto",  // 分析对象来源：auto | selection | note | none
    layoutReady: false
  };

  function aiIsChat() { return (aiState.view || "chat") === "chat"; }
  function aiViewDef(id) {
    for (var i = 0; i < AI_VIEWS.length; i++) { if (AI_VIEWS[i].id === id) { return AI_VIEWS[i]; } }
    return AI_VIEWS[0];
  }

  function aiTaskDef(id) {
    for (var i = 0; i < AI_TASKS.length; i++) {
      if (AI_TASKS[i].id === id) { return AI_TASKS[i]; }
    }
    return AI_TASKS[0];
  }

  function aiErrText(e) {
    return (e && e.message) ? e.message : String(e || "未知错误");
  }

  /* ---------------- 分析对象（显式可控 + 实时刷新） ----------------
   *
   * 之前的做法是"打开面板时算一次范围"，两个问题：
   *   1) 面板一开就把范围钉住了 —— 之后在编辑器里改选、改内容，栏里显示的还是旧的，
   *      看起来就是"对象改不了了"；
   *   2) 没有任何方式显式指定或清除对象。
   * 现在把对象做成显式状态，并且跟着编辑器实时刷新：
   *   auto      —— 跟随编辑器：有选中用选中，否则整篇（默认）
   *   selection —— 固定用选中内容（要求当前真的有选中）
   *   note      —— 固定用整篇笔记
   *   none      —— 已清除：不发送任何正文，生成按钮禁用
   */
  var AI_TARGET_MODES = [
    { id: "auto", label: "自动跟随", hint: "有选中就用选中，否则用整篇笔记" },
    { id: "selection", label: "选中内容", hint: "只看编辑器里当前选中的那一段" },
    { id: "note", label: "整篇笔记", hint: "用当前这篇笔记的全文" },
    { id: "none", label: "清除", hint: "清除分析对象（不发送任何正文）" }
  ];

  function aiTargetModeDef(id) {
    for (var i = 0; i < AI_TARGET_MODES.length; i++) {
      if (AI_TARGET_MODES[i].id === id) { return AI_TARGET_MODES[i]; }
    }
    return AI_TARGET_MODES[0];
  }

  /** 当前编辑器里的选区（没有选中则返回空串） */
  function aiSelection(ed) {
    if (!ed || ed.selectionStart == null || ed.selectionEnd == null) { return { text: "", start: 0, end: 0 }; }
    if (ed.selectionEnd <= ed.selectionStart) { return { text: "", start: ed.selectionStart || 0, end: ed.selectionEnd || 0 }; }
    return {
      text: String(ed.value || "").slice(ed.selectionStart, ed.selectionEnd),
      start: ed.selectionStart,
      end: ed.selectionEnd
    };
  }

  /**
   * 当前要交给模型的对象。
   * - `empty:true` 表示"没有可发送的正文"（已清除 / 未选中 / 笔记为空 / 根本没选笔记）：
   *   调用方据此给出**不同**的提示与后续动作，别都笼统说成"没有内容"。
   * - `noNote:true` 表示连笔记都没选（这时「提问」「续写」仍然可用）。
   */
  function aiTarget() {
    var n = activeNote();
    var mode = aiState.targetMode || "auto";
    var ed = $("editor");
    var sel = aiSelection(ed);
    if (!n) {
      return { note: null, mode: mode, label: "不带笔记内容", text: "", hasSelection: false,
        start: sel.start, end: sel.end, empty: true, noNote: true };
    }

    if (mode === "none") {
      return { note: n, mode: mode, label: "不带笔记内容", text: "", hasSelection: false,
        start: sel.start, end: sel.end, empty: true };
    }
    if (mode === "selection" && !sel.text) {
      return { note: n, mode: mode, label: "选中内容（当前没有选中）", text: "", hasSelection: false,
        start: sel.start, end: sel.end, empty: true };
    }
    var useSel = (mode === "selection" || mode === "auto") && !!sel.text;
    var text = useSel ? sel.text : String(n.content || "");
    return {
      note: n,
      mode: mode,
      label: useSel ? "选中内容" : "整篇笔记",
      text: text,
      hasSelection: useSel,
      start: sel.start,
      end: sel.end,
      empty: aiCharCount(text) === 0
    };
  }

  /** 有可发送的正文（生成按钮据此启停） */
  function aiTargetUsable() {
    var tgt = aiTarget();
    return !!(tgt && !tgt.empty && String(tgt.text).trim());
  }

  function aiCharCount(s) { return String(s == null ? "" : s).length; }

  function aiInputText() {
    var el = $("aip-input");
    return el ? String(el.value || "").trim() : "";
  }

  /**
   * 当前状态能不能发出去。
   * 聊天模式：写下内容就能发（纯对话，不需要对象）。
   * 创作模式：有正文就能发；没有正文时只有 noContext 任务（提问 / 续写）能跑，且要自己写下要求。
   */
  function aiCanRun(cfg) {
    if (aiState.busy || !(cfg && cfg.ready)) { return false; }
    if (aiIsChat()) { return !!aiInputText(); }
    if (aiTargetUsable()) { return true; }
    if (!aiTaskDef(aiState.task).noContext) { return false; }
    return !!aiInputText();
  }

  /* ---------------- 模式：聊天 / 创作 ---------------- */

  /**
   * 切换模式。聊天模式把「分析对象 + 任务」整块收起来 ——
   * 那是创作才需要的东西，摆在纯对话栏里只会让人以为"必须先选个对象才能说话"。
   */
  function setAIMode(id) {
    var def = aiViewDef(id);
    aiState.view = def.id;
    renderAIMode();
    aiState.cfgPristine = true;
    syncAIConfigForm(aiState.cfg);
    renderAITabs();         // 任务标签只在创作模式渲染；切回来必须补画一次
    renderAILog();          // 空态提示语也要跟着模式变
    refreshAITargetUI();
  }

  function renderAIMode() {
    AI_VIEWS.forEach(function (def) {
      var b = $("aip-view-" + def.id);
      if (!b) { return; }
      if ((aiState.view || "chat") === def.id) { b.classList.add("active"); } else { b.classList.remove("active"); }
    });
    var createOnly = $("aip-create-only");
    if (createOnly) { createOnly.hidden = aiIsChat(); }
    var input = $("aip-input");
    if (input) {
      input.placeholder = aiIsChat()
        ? "和 AI 说点什么…"
        : "（可选）额外要求 / 你的问题";
    }
  }

  /**
   * 画「分析对象」区：模式按钮高亮 + 对象摘要 + 内容预览。
   * 预览是重点 —— 用户必须能一眼看出"到底要发什么出去"，否则就只能靠猜。
   */
  function renderAITarget() {
    if (!aiState.open || aiIsChat()) { return; }   // 聊天模式没有分析对象
    AI_TARGET_MODES.forEach(function (def) {
      var b = $("aip-mode-" + def.id);
      if (!b) { return; }
      var on = (aiState.targetMode || "auto") === def.id;
      if (on) { b.classList.add("active"); } else { b.classList.remove("active"); }
    });

    var box = $("aip-target");
    if (!box) { return; }
    while (box.firstChild) { box.removeChild(box.firstChild); }

    var tgt = aiTarget();
    var cap = (aiState.cfg && aiState.cfg.maxChars) ? aiState.cfg.maxChars : 12000;

    function line(cls, text) {
      var d = document.createElement("div");
      d.className = cls;
      d.textContent = text;
      box.appendChild(d);
      return d;
    }

    if (!tgt) {
      line("aip-target-main", "分析对象：未选择笔记。");
      return;
    }
    var chars = aiCharCount(tgt.text);
    var name = String(tgt.note ? (tgt.note.name || "") : "");
    if (tgt.empty) {
      var why, tip;
      if (tgt.noNote) {
        why = "未选择笔记";
        tip = "在左侧点一条笔记即可带内容分析；不带笔记也能用「提问」或「续写」。";
      } else if (tgt.mode === "none") {
        why = "已清除（不发送笔记正文）";
        tip = "直接点「提问」就是纯对话，「续写」会按你的要求自由生成；想带笔记就点「整篇笔记」。";
      } else if (tgt.mode === "selection") {
        why = "当前没有选中内容";
        tip = "在编辑器里划选一段即可；或点「整篇笔记」；或改用「提问」不带笔记。";
      } else {
        why = "这篇笔记还没有内容";
        tip = "先写点东西；或点「清除」后直接用「提问」聊。";
      }
      line("aip-target-main warn", "分析对象：" + why + (name ? " · 《" + name + "》" : ""));
      line("aip-target-tip", tip);
      return;
    }
    var main = "分析对象：" + tgt.label + (name ? " · 《" + name + "》" : "") + " · " + chars + " 字";
    if (tgt.mode === "auto") { main += "（自动跟随编辑器）"; }
    if (chars > cap) { main += " · 超过单次上限 " + cap + "，发送时会自动截断"; }
    line("aip-target-main", main);

    var preview = document.createElement("div");
    preview.className = "aip-target-preview";
    var head = String(tgt.text).slice(0, 160).replace(/\s+/g, " ");
    preview.textContent = head + (chars > 160 ? " …" : "");
    preview.title = "将要发送的内容预览（前 160 字）";
    box.appendChild(preview);
  }

  function setAITargetMode(id) {
    var def = aiTargetModeDef(id);
    aiState.targetMode = def.id;
    refreshAITargetUI();
    if (def.id === "selection" && !aiSelection($("editor")).text) {
      toast("还没有选中内容：在编辑器里划选一段即可", "warn");
    }
  }

  /**
   * 刷新「分析对象」相关的全部 UI：对象区 + 状态行 + 生成按钮。
   * 三处必须一起刷新 —— 只刷对象区会出现「对象写的是选中内容、状态行还写着整篇笔记」这种自相矛盾
   * （e2e 里真抓到过），用户就不知道该信哪个。
   */
  function refreshAITargetUI() {
    renderAITarget();
    var st = $("aip-status");
    if (st) { st.textContent = aiReadyText(aiState.cfg); }
    setAIReady(aiState.cfg);
  }

  // 编辑器里的划选/输入都要让「分析对象」实时跟着变 —— 否则又会变成"钉死的旧值"。
  // 用 addEventListener 而不是 on("editor", ...)：编辑器已经用属性方式挂了 oninput/onblur，
  // 属性赋值会把它整个顶掉。
  var aiTargetTimer = null;
  function refreshAITargetSoon() {
    if (!aiState.open || aiTargetTimer) { return; }
    aiTargetTimer = setTimeout(function () {
      aiTargetTimer = null;
      try { refreshAITargetUI(); } catch (e) { /* 纯展示，失败不影响主流程 */ }
    }, 60);
  }

  function bindAITargetWatch() {
    var ed = $("editor");
    if (!ed || !ed.addEventListener) {
      S.log("绑定编辑器事件（AI 对象跟随）", false, "编辑器不存在或不可用");
      return;
    }
    ["select", "keyup", "mouseup", "focus", "input", "click"].forEach(function (ev) {
      ed.addEventListener(ev, refreshAITargetSoon);
    });
  }

  function renderAITabs() {
    var go = $("aip-go");
    if (aiIsChat()) {
      // 聊天模式：只发一句话，按钮就叫「发送」
      if (go) { go.textContent = "发送"; }
      return;
    }
    var box = $("aip-tabs");
    if (!box) { return; }
    while (box.firstChild) { box.removeChild(box.firstChild); }
    AI_TASKS.forEach(function (def) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "aip-tab" + (aiState.task === def.id ? " active" : "");
      b.textContent = def.label;
      b.title = def.hint;
      b.setAttribute("data-task", def.id);
      b.onclick = function () { setAITask(def.id); };
      box.appendChild(b);
    });
    if (go) { go.textContent = aiTaskDef(aiState.task).go; }
    var input = $("aip-input");
    if (input) {
      input.placeholder = (aiState.task === "ask")
        ? "写下你的问题（必填）"
        : "（可选）额外要求，例如：更简洁 / 保留术语";
    }
  }

  function setAITask(id) {
    aiState.task = aiTaskDef(id).id;
    renderAITabs();
    renderAITarget();
  }

  function renderAIModel() {
    var el = $("aip-model");
    if (!el) { return; }
    var c = aiState.cfg;
    if (!c) { el.textContent = "配置读取中…"; return; }
    if (!c.ready) {
      el.textContent = "未配置";
      return;
    }
    el.textContent = (c.provider || "") + " · " + (c.model || "");
    el.title = el.textContent + (c.hasKey ? "\n密钥来源：" + (c.keyFrom === "local" ? "本机面板" : "连接配置") : "\n无密钥（本地模型）");
  }

  function aiConfigMsg(text, kind) {
    var el = $("aic-msg");
    if (!el) { return; }
    el.textContent = text || "";
    if (kind) { el.setAttribute("data-kind", kind); } else { el.removeAttribute("data-kind"); }
  }

  /** 把服务端配置填回弹框表单（仅在用户还没改过表单时覆盖，避免把正在输入的内容冲掉） */
  function syncAIConfigForm(cfg) {
    if (!cfg || !aiState.cfgPristine) { return; }
    var set = function (id, v) { var e = $(id); if (e) { e.value = v; } };
    var chk = function (id, v) { var e = $(id); if (e) { e.checked = !!v; } };
    chk("aic-enabled", cfg.enabled);
    set("aic-provider", cfg.provider || "openai");
    set("aic-baseurl", cfg.baseUrl || "");
    set("aic-modelinput", cfg.model || "");
    set("aic-sysprompt", cfg.systemPrompt || "");
    set("aic-timeout", cfg.timeoutSecs || 60);
    set("aic-maxchars", cfg.maxChars || 12000);
    chk("aic-remember", cfg.rememberKey);
    set("aic-key", "");   // 密钥从不回传，永远是空的（留空 = 不改）
  }

  /** 发送按钮的可用性 = 配置就绪 +（聊天：写了内容 / 创作：有对象或该任务可无对象且写了要求） */
  function setAIReady(cfg) {
    var go = $("aip-go");
    if (!go) { return; }
    go.disabled = !aiCanRun(cfg);
  }

  function aiReadyText(cfg) {
    if (!cfg) { return "读取 AI 配置失败（侧车未响应）"; }
    if (!cfg.ready) {
      var miss = (cfg.missing || []).map(function (k) { return AI_MISSING_LABEL[k] || k; });
      return "还缺：" + miss.join("、") + " —— 点右上角 ⚙ 配置";
    }
    // 聊天模式：只发你写的话，不带任何笔记内容
    if (aiIsChat()) {
      var msg = aiInputText();
      return msg ? ("就绪 · 发送你的消息（" + aiCharCount(msg) + " 字，不带笔记内容）")
                 : "聊天模式 · 写下你想说的就能发送（不带笔记内容）";
    }
    var def = aiTaskDef(aiState.task);
    var tgt = aiTarget();
    if (tgt && !tgt.empty && String(tgt.text).trim()) {
      var n = aiCharCount(tgt.text);
      var cap = cfg.maxChars || 12000;
      return "就绪 · 将发送" + tgt.label + "（" + n + " 字）" + (n > cap ? "，超上限会截断至 " + cap : "");
    }
    // 没有正文：只有「提问」「续写」能继续，且必须自己写下问题/要求
    if (!def.noContext) {
      var why = "当前没有可发送的正文";
      if (tgt && tgt.noNote) { why = "还没选笔记"; }
      else if (tgt && tgt.mode === "none") { why = "已清除分析对象"; }
      else if (tgt && tgt.mode === "selection") { why = "没有选中内容"; }
      else { why = "这篇笔记还没有内容"; }
      return why + "：「" + def.label + "」需要正文。可点「整篇笔记」，或改用「提问」不带笔记直接聊。";
    }
    if (!aiInputText()) {
      return "不带笔记内容 · " + (def.id === "ask" ? "在下方写下你的问题即可发送" : "在下方写下要写什么即可发送");
    }
    return "不带笔记内容 · 将按你的要求" + (def.id === "ask" ? "回答" : "生成");
  }

  /** 拉一次配置：刷新表单、标题、状态与按钮可用性 */
  function refreshAIConfig(quiet) {
    return S.aiConfig().then(function (cfg) {
      aiState.cfg = cfg;
      syncAIConfigForm(cfg);
      renderAIModel();
      refreshAITargetUI();
      if (!quiet && cfg && !cfg.ready && aiState.cfgPristine) {
        // 首次打开就发现没配对：直接把配置弹框打开，省去"为什么点不动"的困惑
        openAIConfigModal();
      }
      return cfg;
    });
  }

  /* ---------------- 配置弹框（不占聊天区） ---------------- */

  function openAIConfigModal() {
    var m = $("ai-cfg-modal");
    if (!m) { return; }
    aiState.cfgPristine = true;
    syncAIConfigForm(aiState.cfg);
    aiConfigMsg("", "");
    m.hidden = false;
    var btn = $("aip-cfg-toggle");
    if (btn) { btn.classList.add("on"); }
    var first = $("aic-baseurl");
    if (first) { setTimeout(function () { try { first.focus(); } catch (e) { /* ignore */ } }, 0); }
  }

  function closeAIConfigModal() {
    var m = $("ai-cfg-modal");
    if (m) { m.hidden = true; }
    var btn = $("aip-cfg-toggle");
    if (btn) { btn.classList.remove("on"); }
  }

  function collectAIConfigForm() {
    var val = function (id) { var e = $(id); return e ? String(e.value || "") : ""; };
    var on = function (id) { var e = $(id); return !!(e && e.checked); };
    var cfg = {
      enabled: on("aic-enabled"),
      provider: val("aic-provider") || "openai",
      baseUrl: val("aic-baseurl").trim(),
      model: val("aic-modelinput").trim(),
      systemPrompt: val("aic-sysprompt"),
      rememberKey: on("aic-remember")
    };
    var t = parseInt(val("aic-timeout"), 10);
    if (t > 0) { cfg.timeoutSecs = t; }
    var m = parseInt(val("aic-maxchars"), 10);
    if (m > 0) { cfg.maxChars = m; }
    var key = val("aic-key");
    if (key.trim()) { cfg.apiKey = key.trim(); }   // 留空 = 不修改
    return cfg;
  }

  /** persist=true 落盘（长期有效）；false 只用于「测试连接」，不写入配置文件 */
  function submitAIConfig(persist) {
    aiConfigMsg(persist ? "正在保存…" : "正在应用（不保存）…", "");
    return S.aiSetConfig(collectAIConfigForm(), persist).then(function (view) {
      aiState.cfg = view;
      aiState.cfgPristine = true;
      syncAIConfigForm(view);
      renderAIModel();
      refreshAITargetUI();
      if (persist) {
        var where = view.keyOnDisk
          ? "配置已保存（密钥已存到本机插件数据目录）"
          : (view.hasKey ? "配置已保存（密钥仅在本次会话有效：未勾选「在本机记住密钥」）" : "配置已保存");
        aiConfigMsg(where, "ok");
        toast("AI 配置已保存");
        // 存完就没什么要看的了，收起弹框（有错时留着让用户看）
        closeAIConfigModal();
      } else {
        aiConfigMsg("参数已应用但未保存：点「保存」才会长期有效", "");
      }
      return view;
    }).catch(function (e) {
      aiConfigMsg("保存失败：" + aiErrText(e), "err");
    });
  }

  function testAIConfig() {
    var btn = $("aic-test");
    if (btn) { btn.disabled = true; }
    aiConfigMsg("正在测试连接（最长约一分钟）…", "");
    S.aiTest(collectAIConfigForm()).then(function (r) {
      if (r && r.success) {
        aiConfigMsg(r.message || "连接成功", "ok");
      } else {
        aiConfigMsg((r && r.message) || "测试失败（没有返回原因）", "err");
      }
    }).catch(function (e) {
      aiConfigMsg("测试失败：" + aiErrText(e), "err");
    }).then(function () {
      if (btn) { btn.disabled = false; }
    });
  }

  function clearLocalAIConfig() {
    confirmListModal("清除本机保存的 AI 配置？", [
      "会删除本机插件数据目录里的 AI 配置文件（含可能保存的密钥），",
      "之后以「AI.MD 笔记」连接里的 AI 配置为准。",
      "笔记、连接与存储目录都不受影响。"
    ], "清除").then(function (ok) {
      if (!ok) { return; }
      S.aiResetConfig().then(function (view) {
        aiState.cfg = view;
        aiState.cfgPristine = true;
        syncAIConfigForm(view);
        renderAIModel();
        refreshAITargetUI();
        aiConfigMsg("已清除本机配置，现在以连接配置为准", "ok");
        toast("已清除本机 AI 配置");
      }).catch(function (e) {
        aiConfigMsg("清除失败：" + aiErrText(e), "err");
      });
    });
  }

  /* ---------------- 会话记录（每条结果都有四个操作） ---------------- */

  function aiHintEl() {
    var d = document.createElement("div");
    d.className = "aip-hint";
    // 提示语要跟着模式变：聊天模式下说"选一种任务"会让人以为还得先选点什么
    var lines = aiIsChat()
      ? ["直接在这里和 AI 对话（纯文字，不带任何笔记内容）。",
         "想让 AI 处理笔记、或把结果写回笔记，切到上方「创作」。",
         "模型参数点右上角 ⚙ 配置。"]
      : ["选一种任务后点下方按钮；要发给模型的内容看上方「分析对象」。",
         "「清除」则不发送笔记正文，「提问」「续写」仍可用。",
         "结果不会自动写回 —— 由你选择「插入到光标 / 替换选中 / 追加到末尾 / 复制」。"];
    lines.forEach(function (t, i) {
      if (i) { d.appendChild(document.createElement("br")); }
      d.appendChild(document.createTextNode(t));
    });
    return d;
  }

  // 创作模式：结果是要写进笔记的，四个操作都要；
  // 聊天模式：纯对话，没有"要写回哪儿"这回事，只留「复制」。
  var AI_OPS_CREATE = [
    { op: "insert", text: "插入到光标" },
    { op: "replace", text: "替换选中" },
    { op: "append", text: "追加到末尾" },
    { op: "copy", text: "复制" }
  ];
  var AI_OPS_CHAT = [{ op: "copy", text: "复制" }];

  function aiEntryEl(en) {
    var box = document.createElement("div");
    box.className = "aip-entry";

    var head = document.createElement("div");
    head.className = "aip-entry-head";
    var task = document.createElement("span");
    task.className = "aip-entry-task";
    task.textContent = en.kind === "chat"
      ? "聊天"
      : (en.taskLabel + (en.targetLabel ? "（" + en.targetLabel + "）" : ""));
    head.appendChild(task);
    var note = document.createElement("span");
    note.className = "aip-entry-note";
    note.textContent = en.kind === "chat" ? "不带笔记内容"
      : (en.noteName ? ("《" + en.noteName + "》") : "（不带笔记内容）");
    head.appendChild(note);
    var meta = document.createElement("span");
    meta.className = "aip-entry-meta";
    meta.textContent = en.meta || "";
    head.appendChild(meta);
    box.appendChild(head);

    if (en.instruction) {
      var ins = document.createElement("div");
      ins.className = "aip-entry-instr";
      ins.textContent = (en.task === "ask" ? "问：" : "要求：") + en.instruction;
      box.appendChild(ins);
    }

    if (en.pending) {
      var busy = document.createElement("div");
      busy.className = "aip-busy";
      busy.textContent = "生成中…（通常几秒到几十秒，慢模型请耐心等待）";
      box.appendChild(busy);
      return box;
    }

    var body = document.createElement("pre");
    body.className = "aip-entry-body" + (en.error ? " err" : "");
    body.textContent = en.error ? ("失败：" + en.error) : (en.result || "（空结果）");
    box.appendChild(body);

    if (!en.error && en.result) {
      var acts = document.createElement("div");
      acts.className = "aip-entry-actions";
      // 聊天条目只留「复制」；创作条目才带四个写回操作
      (en.kind === "chat" ? AI_OPS_CHAT : AI_OPS_CREATE).forEach(function (def) {
        var b = document.createElement("button");
        b.type = "button";
        b.textContent = def.text;
        b.onclick = function () { applyAIResult(en, def.op); };
        acts.appendChild(b);
      });
      box.appendChild(acts);
    }
    return box;
  }

  function renderAILog() {
    var log = $("aip-log");
    if (!log) { return; }
    while (log.firstChild) { log.removeChild(log.firstChild); }
    if (!aiState.entries.length) {
      log.appendChild(aiHintEl());
      return;
    }
    aiState.entries.forEach(function (en) { log.appendChild(aiEntryEl(en)); });
    // 滚动的容器是 #aip-scroll（上半区整体滚动，底栏固定）；拿不到就退回 log 自己
    var sc = $("aip-scroll") || log;
    sc.scrollTop = sc.scrollHeight;
  }

  function clearAILog() {
    if (!aiState.entries.length) { toast("还没有对话记录"); return; }
    aiState.entries = [];
    renderAILog();
    toast("已清空对话记录");
  }

  /* ---------------- 执行任务 ---------------- */

  function runAITask() {
    if (aiState.busy) { return; }
    var chat = aiIsChat();
    // 聊天模式：没有任务、没有对象，就是把你说的话发出去（task 用 ask，text 为空 = 不带笔记）
    var def = chat ? { id: "ask", label: "聊天", go: "发送", noContext: true } : aiTaskDef(aiState.task);
    var tgt = chat ? null : aiTarget();
    var extra = aiInputText();
    var text = (tgt && !tgt.empty) ? String(tgt.text) : "";
    var hasText = !!text.trim();

    if (chat) {
      if (!extra) { toast("先写点什么再发送", "warn"); return; }
    } else if (def.id === "ask" && !extra) {
      toast(hasText ? "请先在下方写下你的问题" : "请先在下方写下你的问题（不带笔记也能问）", "warn");
      return;
    } else if (!hasText) {
      // 没有正文：只有 noContext 的任务能跑，且必须自己写下问题/要求
      if (!def.noContext) { toast(aiReadyText(aiState.cfg), "warn"); return; }
      if (!extra) { toast("请先在下方写下要写什么", "warn"); return; }
    }

    var entry = {
      kind: chat ? "chat" : "create",
      task: def.id,
      taskLabel: def.label,
      noteId: (tgt && tgt.note) ? tgt.note.id : null,
      noteName: (tgt && tgt.note) ? String(tgt.note.name || "") : "",
      instruction: extra,
      // 「选中内容」/「整篇笔记」/「不带笔记内容」—— 记录本次实际用了什么
      targetLabel: hasText ? tgt.label : "不带笔记内容",
      hasSelection: hasText && !!tgt.hasSelection,
      scopeChars: hasText ? aiCharCount(text) : 0,
      result: "",
      error: "",
      meta: "",
      pending: true
    };
    aiState.busy = true;
    aiState.entries.push(entry);
    if (aiState.entries.length > AI_MAX_ENTRIES) { aiState.entries.shift(); }
    renderAILog();
    setAIReady(aiState.cfg);
    var go = $("aip-go");
    if (go) { go.textContent = chat ? "发送中…" : "生成中…"; }

    var started = Date.now();
    S.aiChat(def.id, text, extra).then(function (r) {
      entry.pending = false;
      entry.result = String((r && r.content) || "");
      if (!entry.result) { entry.error = "模型返回了空内容"; }
      var bits = [];
      if (r && r.model) { bits.push(r.model); }
      if (r && r.truncated) { bits.push("已截断至 " + r.sentChars + " 字"); }
      bits.push(((r && r.latencyMs != null) ? r.latencyMs : (Date.now() - started)) + " ms");
      entry.meta = bits.join(" · ");
    }).catch(function (e) {
      entry.pending = false;
      entry.error = aiErrText(e);
    }).then(function () {
      aiState.busy = false;
      renderAILog();
      var g = $("aip-go");
      if (g) { g.textContent = aiIsChat() ? "发送" : aiTaskDef(aiState.task).go; }
      refreshAITargetUI();
    });
  }

  /* ---------------- 结果回写（四个操作） ---------------- */

  function currentSelection(ed) {
    if (!ed || ed.selectionStart == null || ed.selectionEnd == null) { return null; }
    if (ed.selectionEnd <= ed.selectionStart) { return null; }
    return { start: ed.selectionStart, end: ed.selectionEnd };
  }

  function applyAIResult(en, op) {
    var ed = $("editor");
    var n = activeNote();
    if (!ed || !n) { toast("请先在左侧选择一条笔记", "warn"); return; }
    if (en.noteId && n.id !== en.noteId) {
      // 结果来自另一篇笔记：写进去几乎一定是误操作，先问一句
      // （noteId 为 null = 生成时就没带笔记，不存在"串笔记"的问题，直接写）
      confirmListModal("这段结果来自另一篇笔记", [
        "结果生成自：《" + en.noteName + "》",
        "当前编辑的是：《" + String(n.name || "") + "》",
        "",
        "继续会把结果写入《" + String(n.name || "") + "》。"
      ], "继续写入").then(function (ok) {
        if (ok) { doApplyAIResult(en, op, ed, n); }
      });
      return;
    }
    doApplyAIResult(en, op, ed, n);
  }

  function doApplyAIResult(en, op, ed, n) {
    var result = String(en.result || "");
    if (!result) { toast("这条结果没有内容", "warn"); return; }
    if (op === "copy") { copyText(result, "AI 结果"); return; }

    var v = String(ed.value || "");
    var sel = currentSelection(ed);

    if (op === "append") {
      var tail = (v.length && !/\n$/.test(v)) ? "\n\n" : "";
      ed.value = v + tail + result;
      ed.selectionStart = ed.selectionEnd = ed.value.length;
      commitEditor(n, ed);
      toast("已追加到末尾");
      return;
    }

    // 换行/覆盖都会改动已有正文，一律先确认（选中时的「插入」其实也是替换）
    if (op === "replace" || sel) {
      if (!sel) { toast("当前没有选中内容，无法替换", "warn"); return; }
      var oldText = v.slice(sel.start, sel.end);
      var oldLines = oldText.split(/\r?\n/).length;
      var newLines = result.split(/\r?\n/).length;
      confirmListModal("确认替换选中的内容？", [
        "范围：" + sel.start + "–" + sel.end + "（" + oldText.length + " 字）",
        "行数：" + oldLines + " 行 → " + newLines + " 行",
        "",
        "替换前的内容：",
        oldText.slice(0, 300) + (oldText.length > 300 ? "…" : "")
      ], "替换").then(function (ok) {
        if (!ok) { return; }
        var cur = String(ed.value || "");
        // 确认框期间用户可能又改了正文：范围越界就放弃，绝不写坏
        if (sel.end > cur.length) { toast("正文已变化，请重新选择后再替换", "warn"); return; }
        ed.value = cur.slice(0, sel.start) + result + cur.slice(sel.end);
        ed.selectionStart = ed.selectionEnd = sel.start + result.length;
        commitEditor(n, ed);
        toast("已替换选中内容");
      });
      return;
    }

    // 无选区 → 纯插入，不动任何已有正文
    var at = (ed.selectionStart == null) ? v.length : ed.selectionStart;
    ed.value = v.slice(0, at) + result + v.slice(at);
    ed.selectionStart = ed.selectionEnd = at + result.length;
    commitEditor(n, ed);
    toast("已插入到光标处");
  }

  function commitEditor(n, ed) {
    n.content = ed.value;
    n.updatedAt = nowISO();
    ed.focus();
    persist(false);
    renderPreview();
    updateCounter();
    renderTree();
    renderAITarget();   // 正文被 AI 结果改写了，对象预览要跟着更新
  }

  /* ---------------- 面板开关 ---------------- */

  function setAIPanelOpen(open) {
    aiState.open = !!open;
    var app = $("app");
    var btn = $("btn-ai");
    var panel = $("ai-panel");
    if (app) { app.setAttribute("data-ai", aiState.open ? "on" : "off"); }
    if (panel) { panel.hidden = !aiState.open; }
    if (btn) { if (aiState.open) { btn.classList.add("on"); } else { btn.classList.remove("on"); } }
    if (aiState.open) {
      renderAIMode();
      renderAITabs();
      renderAITarget();
      refreshAIConfig();
    } else {
      closeAIConfigModal();
    }
    S.setPrefs({ aiPanelOpen: aiState.open });
  }

  /**
   * 打开面板。task 省略时保持当前模式（默认聊天）。
   * 右键菜单的「AI 分析 / AI 润色 / AI 续写 / 问 AI」属于处理笔记的用法 —— 自动切到创作模式。
   */
  function openAIPanel(task) {
    if (task) {
      aiState.view = "create";
      aiState.task = aiTaskDef(task).id;
    }
    if (!aiState.open) {
      setAIPanelOpen(true);
    } else {
      renderAIMode();
      renderAITabs();
      renderAITarget();
      refreshAITargetUI();
    }
    if (task) { toast("已切到「创作 · " + aiTaskDef(task).label + "」"); }
  }

  function toggleAIPanel() { setAIPanelOpen(!aiState.open); }

  /* ---------------- 三栏宽度（拖动分隔条） ----------------
   * 宽度存在侧车（<dataDir>/prefs.json）：沙箱里 window.origin 是 "null"（opaque origin），
   * 访问 localStorage 会直接抛 SecurityError；也不该塞进笔记数据里 —— 这是每台机器的界面偏好。
   */
  var SIDE_MIN = 180, SIDE_MAX = 720, SIDE_DEFAULT = 272;
  var AI_MIN = 280, AI_MAX = 720, AI_DEFAULT = 400;
  var layout = { side: SIDE_DEFAULT, ai: AI_DEFAULT };

  function clampWidth(v, min, max) {
    var n = Number(v);
    if (!isFinite(n)) { return min; }
    if (n < min) { return min; }
    if (n > max) { return max; }
    return Math.round(n);
  }

  function applyLayout() {
    var app = $("app");
    if (!app) { return; }
    app.style.setProperty("--side-w", layout.side + "px");
    app.style.setProperty("--ai-w", layout.ai + "px");
  }

  function saveLayout() {
    S.setPrefs({ sidebarWidth: layout.side, aiWidth: layout.ai });
  }

  /* ---------------- 编辑区外观（字体 / 字号 / 行距） ----------------
   * 跟栏宽一样写进 prefs.json。只改编辑区和预览，不动工具栏、目录树。
   * 预览标题用 em，所以字号一变，标题跟着变，不用再单独调。
   */
  // 四个预设是快捷项；其余值是用户选的系统字体名，或自己填的名字。
  var TYPE_PRESETS = [
    { id: "mono", label: "等宽（默认）" },
    { id: "sans", label: "黑体" },
    { id: "serif", label: "宋体" },
    { id: "kai", label: "楷体" }
  ];
  var TYPE_STACK = { mono: "var(--mono)", sans: "var(--sans)", serif: "var(--serif)", kai: "var(--kai)" };
  var TYPE_SIZE_MIN = 12, TYPE_SIZE_MAX = 22, TYPE_SIZE_DEF = 13;
  var TYPE_LH_MIN = 1.3, TYPE_LH_MAX = 2.4, TYPE_LH_DEF = 1.7;
  var typeface = { font: "mono", size: TYPE_SIZE_DEF, lh: TYPE_LH_DEF };
  var typeSaveTimer = null;
  var systemFonts = null;   // null = 还没问过侧车；本会话只拉一次
  var fontSelectBuilt = false;

  function fontStack(name) {
    if (TYPE_STACK[name]) { return TYPE_STACK[name]; }
    // 自定义名放最前，后面留一套兜底：机器上没有这个字体时不至于变成方框。
    return '"' + String(name).replace(/"/g, "") + '", var(--sans)';
  }
  function presetLabel(id) {
    for (var i = 0; i < TYPE_PRESETS.length; i++) {
      if (TYPE_PRESETS[i].id === id) { return TYPE_PRESETS[i].label; }
    }
    return "";
  }

  function clampTypeSize(v) {
    var n = parseInt(v, 10);
    if (!isFinite(n)) { return TYPE_SIZE_DEF; }
    if (n < TYPE_SIZE_MIN) { return TYPE_SIZE_MIN; }
    if (n > TYPE_SIZE_MAX) { return TYPE_SIZE_MAX; }
    return n;
  }
  function clampTypeLh(v) {
    var n = Math.round(Number(v) * 10) / 10;
    if (!isFinite(n)) { return TYPE_LH_DEF; }
    if (n < TYPE_LH_MIN) { return TYPE_LH_MIN; }
    if (n > TYPE_LH_MAX) { return TYPE_LH_MAX; }
    return n;
  }

  function fillFontSelect() {
    var sel = $("type-font");
    if (!sel) { return; }
    var cur = typeface.font;
    // 列表本会话只建一次。每次打开都清空重建，几百个带 font-family 的 option 会卡一下。
    if (fontSelectBuilt) { sel.value = cur; return; }
    sel.textContent = "";
    var g1 = document.createElement("optgroup");
    g1.label = "预设";
    TYPE_PRESETS.forEach(function (p) {
      var o = document.createElement("option");
      o.value = p.id; o.textContent = p.label;
      g1.appendChild(o);
    });
    sel.appendChild(g1);
    var known = !!presetLabel(cur);
    var listed = false;
    if (systemFonts && systemFonts.length) {
      var g2 = document.createElement("optgroup");
      g2.label = "本机字体（" + systemFonts.length + "）";
      systemFonts.forEach(function (name) {
        var o = document.createElement("option");
        o.value = name; o.textContent = name;
        o.style.fontFamily = '"' + name.replace(/"/g, "") + '"';
        g2.appendChild(o);
        if (name === cur) { listed = true; }
      });
      sel.appendChild(g2);
    }
    if (!known && !listed && cur) {
      var extra = document.createElement("option");
      extra.value = cur; extra.textContent = cur + "（自定义）";
      sel.appendChild(extra);
    }
    sel.value = cur;
    fontSelectBuilt = true;
  }

  /** 本会话只向侧车要一次字体列表。之后点「外观」直接用缓存，不再扫盘。 */
  function loadSystemFonts() {
    if (systemFonts) { fillFontSelect(); return; }
    systemFonts = [];   // 占位：请求飞出去的这段时间里再进来，不再发第二次
    S.listFonts().then(function (list) {
      systemFonts = (list || []).filter(function (n) { return typeof n === "string" && n; });
      fontSelectBuilt = false;
      fillFontSelect();
      var sel = $("type-font");
      if (sel && !systemFonts.length) {
        sel.title = "没有读到本机字体，可在下面直接填字体名";
      }
    });
  }

  function applyTypeface() {
    var app = $("app");
    if (!app) { return; }
    app.style.setProperty("--ed-font", fontStack(typeface.font));
    app.style.setProperty("--ed-size", typeface.size + "px");
    app.style.setProperty("--ed-lh", String(typeface.lh));
    if (fontSelectBuilt) {
      var selNow = $("type-font");
      if (selNow) { selNow.value = typeface.font; }
    }
    var custom = $("type-font-custom");
    if (custom && document.activeElement !== custom) { custom.value = presetLabel(typeface.font) ? "" : typeface.font; }
    var size = $("type-size"), sizeVal = $("type-size-val");
    if (size) { size.value = String(typeface.size); }
    if (sizeVal) { sizeVal.textContent = String(typeface.size); }
    var lh = $("type-lh"), lhVal = $("type-lh-val");
    if (lh) { lh.value = typeface.lh.toFixed(1); }
    if (lhVal) { lhVal.textContent = typeface.lh.toFixed(1); }
  }

  function saveTypefaceSoon() {
    if (typeSaveTimer) { clearTimeout(typeSaveTimer); }
    typeSaveTimer = setTimeout(function () {
      typeSaveTimer = null;
      S.setPrefs({
        editorFont: typeface.font,
        editorFontSize: typeface.size,
        editorLineHeight: typeface.lh
      });
    }, 250);
  }

  function cleanFontInput(s) {
    return String(s || "").replace(/["'<>;{}\\]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
  }

  function setTypeface(patch, persist) {
    if (patch.font != null) {
      var name = cleanFontInput(patch.font);
      if (name) { typeface.font = name; }
    }
    if (patch.size != null) { typeface.size = clampTypeSize(patch.size); }
    if (patch.lh != null) { typeface.lh = clampTypeLh(patch.lh); }
    applyTypeface();
    if (persist) { saveTypefaceSoon(); }
  }

  function setTypePanelOpen(open) {
    var p = $("type-panel"), b = $("btn-type");
    if (!p) { return; }
    p.hidden = !open;
    if (b) { b.setAttribute("aria-expanded", open ? "true" : "false"); }
    if (b) { if (open) { b.classList.add("on"); } else { b.classList.remove("on"); } }
  }
  function closeTypePanel() { setTypePanelOpen(false); }
  function toggleTypePanel() {
    var p = $("type-panel");
    setTypePanelOpen(!!(p && p.hidden));
  }

  function loadLayout() {
    return S.getPrefs().then(function (p) {
      if (p && typeof p.sidebarWidth === "number") { layout.side = clampWidth(p.sidebarWidth, SIDE_MIN, SIDE_MAX); }
      if (p && typeof p.aiWidth === "number") { layout.ai = clampWidth(p.aiWidth, AI_MIN, AI_MAX); }
      if (p && typeof p.editorFont === "string" && cleanFontInput(p.editorFont)) { typeface.font = cleanFontInput(p.editorFont); }
      if (p && typeof p.editorFontSize === "number") { typeface.size = clampTypeSize(p.editorFontSize); }
      if (p && typeof p.editorLineHeight === "number") { typeface.lh = clampTypeLh(p.editorLineHeight); }
      applyLayout();
      applyTypeface();
      aiState.layoutReady = true;
      if (p && p.aiPanelOpen === true) { setAIPanelOpen(true); }
      return p;
    });
  }

  /**
   * 把一条分隔条接上指针拖拽。
   * 用指针事件 + setPointerCapture 自实现：沙箱里 HTML5 拖拽（dragstart/drop）会出禁止光标，
   * 而且它在 iframe 里也拿不到跨元素坐标。
   */
  function bindGutter(el, opts) {
    if (!el) { return; }
    var dragging = false;
    var startX = 0;
    var startW = 0;

    function move(e) {
      if (!dragging) { return; }
      var dx = e.clientX - startX;
      var next = startW + (opts.invert ? -dx : dx);
      layout[opts.key] = clampWidth(next, opts.min, opts.max);
      applyLayout();
    }
    function stop(e) {
      if (!dragging) { return; }
      dragging = false;
      try { el.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      var b = document.body;
      if (b && b.classList) { b.classList.remove("resizing"); }
      saveLayout();
    }

    el.addEventListener("pointerdown", function (e) {
      if (e.button != null && e.button !== 0) { return; }
      e.preventDefault();
      dragging = true;
      startX = e.clientX;
      startW = layout[opts.key];
      try { el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      var b = document.body;
      if (b && b.classList) { b.classList.add("resizing"); }
    });
    // move / up 挂在 document 上，而不是分隔条自己：
    // 指针一旦移出分隔条（拖快一点就会），挂在元素上就收不到 pointermove，
    // 表现成「拖一半断掉」；setPointerCapture 在部分环境（如测试用的 jsdom）并不存在。
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", stop);
    document.addEventListener("pointercancel", stop);
    // 双击复位到默认宽度：拖歪了不用一点点挪回来
    el.addEventListener("dblclick", function () {
      layout[opts.key] = opts.def;
      applyLayout();
      saveLayout();
    });
  }

  function initGutters() {
    bindGutter($("gutter-side"), { key: "side", min: SIDE_MIN, max: SIDE_MAX, def: SIDE_DEFAULT, invert: false });
    bindGutter($("gutter-ai"), { key: "ai", min: AI_MIN, max: AI_MAX, def: AI_DEFAULT, invert: true });
    applyLayout();
  }

  /** 启动早期：立刻把分隔条接上（纯 DOM，不依赖侧车） */
  function initChrome() {
    initGutters();
    applyTypeface();
  }

  /** 存储就绪后：读回上次的宽度与面板开关（要发 RPC，所以不能更早） */
  function restoreChromePrefs() {
    // 字体列表跟偏好一起在启动时拉。扫盘放在打开面板的那一下，会让第一次点击卡一下。
    loadSystemFonts();
    return loadLayout().catch(function () { /* 偏好读不到不影响主流程 */ });
  }

  // ---------------- 事件绑定 ----------------
  function bindEvents() {
    click("btn-new-note", function () { createNote("未命名笔记", targetFolderId(), ""); });
    click("btn-new-folder", function () { newFolderFlow(targetFolderId()); });
    click("btn-empty-new", function () { createNote("未命名笔记", targetFolderId(), ""); });

    click("btn-rename", function () { var n = selectedNode(); if (n) { renameNode(n); } });
    click("btn-move", function () { var n = selectedNode(); if (n) { moveNodeFlow(n); } });
    click("btn-delete", function () { var n = selectedNode(); if (n) { removeNode(n); } });

    click("btn-table-note", function () { openTableModal(null); });
    click("btn-insert-sql", insertSqlBlock);
    click("btn-more", toggleMoreMenu);
    click("btn-type", toggleTypePanel);
    on("type-font", "onchange", function () { setTypeface({ font: $("type-font").value }, true); });
    function applyCustomFont() {
      var el = $("type-font-custom");
      var name = el ? cleanFontInput(el.value) : "";
      if (!name) { toast("先填一个字体名", "warn"); return; }
      setTypeface({ font: name }, true);
    }
    click("type-font-apply", applyCustomFont);
    on("type-font-custom", "onkeydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); applyCustomFont(); }
    });
    on("type-size", "oninput", function () { setTypeface({ size: $("type-size").value }, true); });
    on("type-lh", "oninput", function () { setTypeface({ lh: $("type-lh").value }, true); });
    click("type-reset", function () {
      setTypeface({ font: "mono", size: TYPE_SIZE_DEF, lh: TYPE_LH_DEF }, true);
    });
    // 点「更多」里的任一项都收起菜单（动作本身由各自的 onclick 执行，这里只负责关）
    var moreMenu = $("more-menu");
    if (moreMenu) {
      moreMenu.addEventListener("click", function (e) {
        var t = e.target;
        if (t && t.tagName === "BUTTON") { closeMoreMenu(); }
      });
    }
    // 工具栏的「AI 助手」是开/关（常驻右栏），不是弹窗；右键菜单则会带上具体任务
    click("btn-ai", toggleAIPanel);
    click("aip-close", function () { setAIPanelOpen(false); });
    click("aip-cfg-toggle", openAIConfigModal);
    click("aip-clear-log", clearAILog);
    click("aip-go", runAITask);
    // 模式：聊天（默认）/ 创作
    AI_VIEWS.forEach(function (def) {
      click("aip-view-" + def.id, function () { setAIMode(def.id); });
    });
    // 配置弹框
    click("aic-save", function () { submitAIConfig(true); });
    click("aic-test", testAIConfig);
    click("aic-clear", clearLocalAIConfig);
    click("aic-cancel", closeAIConfigModal);
    click("ai-cfg-modal", function (e) { if (e.target === $("ai-cfg-modal")) { closeAIConfigModal(); } });
    // 分析对象：四种来源（自动跟随 / 选中内容 / 整篇笔记 / 清除）
    AI_TARGET_MODES.forEach(function (def) {
      click("aip-mode-" + def.id, function () { setAITargetMode(def.id); });
    });
    // 划选、输入都要让对象实时跟着变（编辑器已用属性方式挂了 oninput，所以走 addEventListener）
    bindAITargetWatch();
    // 「没有正文」时，发送按钮的可用性取决于你写没写问题/要求 —— 输入框也要触发刷新
    on("aip-input", "oninput", refreshAITargetSoon);
    // 用户一改表单就不再让服务端值覆盖它（否则「保存失败 → 重填」时会白填一遍）
    on("ai-cfg-modal", "oninput", function () { aiState.cfgPristine = false; });
    on("ai-cfg-modal", "onchange", function () { aiState.cfgPristine = false; });
    // 注意：index.html 里 #btn-copy-sql 目前是注释状态，这里必须用安全绑定（optional=true），
    // 否则整个 bindEvents 会在此处中断（2026-09-21 实际事故：所有按钮点不动 + 笔记从不落盘）。
    click("btn-copy-sql", copySqlToDbx, true);
    click("btn-export-md", function () { exportNote(activeNote()); });
    // 导入（v0.8.7 恢复）：入口在「更多」菜单里，绑定与元素同在，不会出现点了没反应的按钮
    if (ENABLE_IMPORT) { click("btn-import-md", pickImportFiles); }
    click("btn-backup-zip", backupAll);
    click("btn-restore-zip", restoreFlow);

    click("tn-cancel", closeTableModal);
    click("tn-ok", submitTableModal);
    click("table-modal", function (e) { if (e.target === $("table-modal")) { closeTableModal(); } });
    on("tn-fields", "onkeydown", function (e) {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { submitTableModal(); }
    });

    if (ENABLE_IMPORT) {
      on("file-input", "onchange", function (e) {
        handleImport(e.target.files);
        e.target.value = "";
      });
      // 选文件夹（webkitdirectory）：会把该目录下**所有**文件都送上来，这里只留 Markdown，
      // 并把非 md 的（图片、.DS_Store 等）挡掉，避免弹框里塞一堆无关条目。
      on("dir-input", "onchange", function (e) {
        handleImport(mdFilesOnly(e.target.files));
        e.target.value = "";
      });
      // 编辑器里粘贴 / 拖入图片（只处理图片；.md 的拖放导入已下线，见 bindEditorImageCapture）
      bindEditorImageCapture();
    }

    on("backup-input", "onchange", function (e) {
      handleRestoreFile(e.target.files);
      e.target.value = "";
    });

    var search = $("search");
    if (search) {
      search.oninput = function () {
        state.query = search.value;
        $("search-clear").hidden = !search.value;
        renderTree();
      };
    } else {
      S.log("绑定 oninput → #search", false, "元素不存在，检索功能不可用");
    }
    click("search-clear", function () {
      search.value = ""; state.query = ""; $("search-clear").hidden = true; renderTree(); search.focus();
    });

    var title = $("title");
    title.oninput = function () {
      var n = activeNote();
      if (!n) { return; }
      n.name = title.value || "未命名笔记";
      n.updatedAt = nowISO();
      persist(true);
      renderTree();
    };
    title.onblur = function () {
      var n = activeNote();
      if (!n) { return; }
      var clean = uniqueName(n.parentId, String(n.name || "未命名笔记").trim() || "未命名笔记", n.id);
      n.name = clean;
      title.value = clean;
      persist(false);
      renderTree();
    };

    var editor = $("editor");
    var handleEditorInput = function () {
      var n = activeNote();
      if (!n) { return; }
      n.content = editor.value;
      n.updatedAt = nowISO();
      persist(true);
      updateCounter();
      if (previewTimer) { clearTimeout(previewTimer); }
      previewTimer = setTimeout(renderPreview, 120);
    };
    var handleEditorBlur = function () { persist(false); };
    editor.oninput = handleEditorInput;
    editor.onblur = handleEditorBlur;
    // CM6 桥：把 CM 的变更接到同一条保存链；原生 textarea 的 oninput 仍保留（降级时用）
    cmBridge.onInput = handleEditorInput;
    cmBridge.onBlur = handleEditorBlur;
    // 挂载必须在首次 renderEditor 之前，且 onInput hook 已就绪
    initEditorBridge();

    var vs = $("view-switch");
    var btns = vs ? vs.querySelectorAll("button") : [];
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        b.onclick = function () { setView(b.getAttribute("data-view")); };
      })(btns[i]);
    }

    click("btn-theme", function () {
      manualTheme = (document.documentElement.getAttribute("data-theme") === "dark") ? "light" : "dark";
      applyTheme();
    });

    // 目录空白处右键 → 根目录菜单
    on("tree", "oncontextmenu", function (e) {
      if (e.target !== $("tree")) { return; }
      e.preventDefault();
      showCtxMenu(e.clientX, e.clientY, null);
    });

    // 置顶诊断条上的按钮：随 SHOW_DIAG_BAR 一起下线（元素已注释，绑定会打日志噪音）。
    // 需要排障时连同上面的开关一起放开：
    // click("diag-toggle", function () { diagOpen = !diagOpen; renderDiag(); });
    // click("diag-copy", function () { copyText(S.report(), "诊断报告"); });
    // click("diag-detail", openStoreModal);

    // 状态栏胶囊 → 状态详情弹窗
    click("store-status", openStoreModal);

    document.addEventListener("keydown", function (e) {
      var mod = e.ctrlKey || e.metaKey;
      var typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || "");
      if (mod && (e.key === "s" || e.key === "S")) {
        e.preventDefault();
        S.flush().then(function () { toast("已保存"); });
        return;
      }
      if (mod && (e.key === "n" || e.key === "N")) {
        e.preventDefault();
        createNote("未命名笔记", targetFolderId(), "");
        return;
      }
      if (mod && (e.key === "i" || e.key === "I")) {
        e.preventDefault();
        toggleAIPanel();
        return;
      }
      if (mod && e.key === "Enter" && aiState.open) {
        // 在 AI 栏的输入框里按 Ctrl/Cmd+Enter 直接执行当前任务
        e.preventDefault();
        runAITask();
        return;
      }
      if (e.key === "/" && !typing) {
        e.preventDefault();
        search.focus();
        return;
      }
      if (e.key === "Escape") {
        closeCtxMenu();
        closeMoreMenu();
        closeTypePanel();
        if (!$("modal").hidden) { closeModal(); }
        if (!$("table-modal").hidden) { closeTableModal(); }
        if (!$("ai-cfg-modal").hidden) { closeAIConfigModal(); }
      }
    });

    // 点空白处收起「更多」菜单；点菜单/按钮自身（在 .more-wrap 内）不关，
    // 否则「点开的那一下」会立刻把菜单关回去。
    document.addEventListener("click", function (e) {
      closeCtxMenu();
      var wrap = document.querySelector(".more-wrap");
      if (!wrap || !wrap.contains(e.target)) { closeMoreMenu(); }
      var typeWrap = document.querySelector(".type-wrap");
      if (!typeWrap || !typeWrap.contains(e.target)) { closeTypePanel(); }
    });

    // 主题跟随 DBX
    window.addEventListener("dbx-plugin-env", function () { applyTheme(); });
    if (window.matchMedia) {
      try {
        window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", function () {
          if (!manualTheme) { applyTheme(); }
        });
      } catch (e) { /* ignore */ }
    }
  }

  // ---------------- 启动 ----------------
  /** 读取侧车实际在用的笔记存储目录（由 storage.js 从连接配置里解析） */
  function readConfiguredDir() {
    try {
      var st = S.status();
      configuredDir = st.storageDir || st.storagePath || "";
    } catch (e) { configuredDir = ""; }
  }

  function boot() {
    S.log("前端 boot 开始", null, "readyState=" + document.readyState);

    // 状态/日志一变就刷新状态栏 + 置顶诊断条
    S.onStatus(function () {
      try { renderStatus(); renderDiag(); } catch (e) { /* ignore */ }
    });
    S.onDiag(function () {
      try { renderDiag(); } catch (e) { /* ignore */ }
    });

    var phase = "绑定事件";
    try {
      bindEvents();
      phase = "初始化三栏布局";
      initChrome();
      phase = "应用主题";
      applyTheme();
      phase = "读取已配置目录";
      readConfiguredDir();
      phase = "首次渲染";
      renderStatus(S.status());
      renderDiag(S.status());
      S.log("前端 UI 就绪", true, "按钮绑定完成（置顶诊断条已下线），接下来调用存储 init()");
    } catch (e) {
      // 关键：任何前置阶段出错也要把诊断条画出来，否则用户只会看到一个死界面
      S.log("前端启动中断", false, phase + " 阶段抛错：" + ((e && e.message) || String(e)));
      try { renderDiag(S.status()); } catch (e2) { /* ignore */ }
      try { toast("界面初始化出错，请查看页顶诊断条", "warn"); } catch (e2) { /* ignore */ }
    }

    var initResult;
    try {
      initResult = S.init();
    } catch (e) {
      S.log("调用存储 init() 抛错", false, (e && e.message) || String(e));
      try { renderDiag(S.status()); } catch (e2) { /* ignore */ }
      return;
    }
    if (!initResult || typeof initResult.then !== "function") {
      S.log("调用存储 init()", false, "未返回 Promise（存储层可能未正确加载）");
      return;
    }

    S.onConflict(showConflict);

    initResult.then(function (res) {
      readConfiguredDir();
      renderStatus(S.status());
      renderDiag(S.status());

      var data = res.data;
      var seeded = false;
      if (data && Object.prototype.toString.call(data.nodes) === "[object Array]") {
        state.nodes = data.nodes;
        state.activeId = data.activeId || null;
        state.expanded = data.expanded || {};
        state.view = normalizeView(data.view || "live");
        state.deletedIds = [];
        indexContentMissing(data.nodes);
      } else if (res.firstRun && S.status().persistent) {
        // 只有「确实没有任何数据」时才放示例笔记；读成空数组绝不重新初始化，
        // 否则用户删空笔记后每次打开都会把示例塞回来。
        // 存储不可持久化时也不放：否则会塞进一批根本存不下的假数据，掩盖真实故障。
        seed();
        seeded = true;
      }
      state.loaded = true;
      if (!S.status().persistent) {
        toast("存储未就绪，笔记不会落盘。请看页顶诊断条。", "warn");
      }

      if (state.activeId && !byId(state.activeId)) { state.activeId = null; }
      if (!state.activeId) {
        var firsts = state.nodes.filter(function (n) { return n.type === "note"; });
        if (firsts.length) { state.activeId = firsts[0].id; }
      }

      setView(state.view);
      handleHostContext();
      render();
      if (res.added > 0) {
        var sample = (res.addedNotes || []).slice(0, 3).map(function (n) { return n.file; }).join("、");
        toast("已在存储目录发现 " + res.added + " 篇未登记的 .md 笔记，已按所在目录自动加入"
          + (sample ? "（如 " + sample + "）" : ""), "info");
      }
      renderDiag(S.status());
      // 宽度与「上次是否开着 AI 栏」存在侧车（插件数据目录），这里读回来
      restoreChromePrefs();
      // 启动时【绝不】保存整份快照。
      //
      // 以前这里无条件 persist(false)"写一次验证可写"，代价是把本实例的旧快照推成权威状态：
      // 同一个存储目录被第二个连接打开时，先打开的那个实例只要被打开一次，就会用它手里的
      // 旧列表覆盖索引（新增的笔记当场被删，改过的正文被回滚）。
      // 现在拆成两件事：
      //   - 可写性 → 用非破坏性的 notes/probe（只写 .mdnotes/ 里的探针文件）
      //   - 真有新数据要落盘（空目录首用 seed 了示例笔记）→ 才保存
      probeWritable();
      if (seeded) { persist(false); }
    }).catch(function (e) {
      S.log("存储 init() 收尾异常", false, (e && e.message) || String(e));
      try { renderDiag(S.status()); } catch (e2) { /* ignore */ }
    });
  }

  /** 非破坏性可写性探测：不碰索引、不碰正文，只写 .mdnotes/ 下的探针文件 */
  function probeWritable() {
    return S.invoke("notes/probe", {}).then(function (r) {
      if (r && r.ok === false) {
        S.log("存储可写性探测失败", false, (r && r.error) || "未知原因");
      } else {
        S.log("存储可写性探测通过", true, (r && r.dir) || "");
      }
      return !!(r && r.ok !== false);
    }).catch(function (e) {
      // 老版本侧车没有 notes/probe：退化成 ping（同样不写任何数据）
      S.log("可写性探测不可用，回退 ping", false, (e && e.message) || String(e));
      return true;
    });
  }

  /* ---------------- 启动 ----------------
   * 立即启动，不等 dbxPlugin.ready。
   * 旧写法是 `dbxPlugin.ready.then(boot)`：一旦 ready 因为任何原因不 resolve，
   * 整个 UI 永远停在初始状态（按钮全死、状态永远 unknown），而且没有任何报错。
   * storage.js 内部自己会 await ready（带 8 秒超时兜底），外层不需要再等一次。
   */
  var booted = false;
  function bootOnce(why) {
    if (booted) { return; }
    booted = true;
    S.log("触发 boot", null, why);
    try {
      boot();
    } catch (e) {
      S.log("boot 抛出异常", false, (e && e.message) || String(e));
      try { renderDiag(S.status()); } catch (e2) { /* ignore */ }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { bootOnce("DOMContentLoaded"); });
  } else {
    bootOnce("脚本执行时 DOM 已就绪（readyState=" + document.readyState + "）");
  }
  // 兜底：万一 DOMContentLoaded 没触发（历史事故里出现过界面完全不动的情况），3 秒后强制启动一次
  setTimeout(function () { bootOnce("兜底计时器 3s"); }, 3000);
})();
