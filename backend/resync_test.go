package main

import (
	"os"
	"path/filepath"
	"testing"
)

/* ============================================================
 * 刷新目录（notes/resync）—— 以磁盘为准的双向对账
 * ------------------------------------------------------------
 * 事故背景：索引只增不删（reconcile 的防误删设计），用户在资源管理器里
 * 删掉/移走 .md 后，索引里留下大量「读不到正文」的空壳节点，每次打开都弹
 * 「N 篇笔记的正文文件读不到，已冻结」。于是加了用户显式触发的双向对账：
 *   - 磁盘有、索引没有 → 补登；
 *   - 索引有、磁盘没有 → 修剪（prune）；
 *   - dry_run 只统计不落库，让前端先确认。
 * 另外必须守住一条线：存储目录本身不可访问时绝不能 prune。
 * ============================================================ */

/* loadNodes 取 notes/load 结果里的节点数组 —— 注意节点在 res["data"]["nodes"]，
 * 不是顶层（顶层是 added/removed 这些对账统计）。 */
func loadNodes(t *testing.T, res map[string]any) []map[string]any {
	t.Helper()
	d, _ := res["data"].(map[string]any)
	if d == nil {
		return nil
	}
	nodes, _ := d["nodes"].([]map[string]any)
	return nodes
}

/* seedThreeNotes 造 3 篇笔记（a/b/c）落在磁盘与索引里。 */
func seedThreeNotes(t *testing.T, dir string) {
	t.Helper()
	setDir(dir)
	call(t, "notes/save", map[string]any{"storage_dir": dir, "data": map[string]any{
		"version": 2, "nodes": []map[string]any{
			{"id": "nA", "type": "note", "name": "A", "parentId": nil, "content": "a", "createdAt": "c", "updatedAt": "u"},
			{"id": "nB", "type": "note", "name": "B", "parentId": nil, "content": "b", "createdAt": "c", "updatedAt": "u"},
			{"id": "nC", "type": "note", "name": "C", "parentId": nil, "content": "c", "createdAt": "c", "updatedAt": "u"},
		},
	}})
}

/* dry_run 只报告要删多少，索引与磁盘都不能动。 */
func TestResyncDryRunDoesNotPrune(t *testing.T) {
	dir := t.TempDir()
	seedThreeNotes(t, dir)
	if err := os.Remove(filepath.Join(dir, "C.md")); err != nil {
		t.Fatalf("删 C.md: %v", err)
	}

	res := call(t, "notes/resync", map[string]any{"prune": true, "dry_run": true}).(map[string]any)
	if got := asF64(res["removed"]); got != 1 {
		t.Fatalf("dry_run 应报告 removed=1，实际 %v", got)
	}
	// 索引不能真的少掉
	if n := len(loadNodes(t, call(t, "notes/load", map[string]any{}).(map[string]any))); n != 3 {
		t.Fatalf("dry_run 不应改动索引，节点数=%d", n)
	}
}

/* prune=false 时只补登、不删（打开应用走的就是这条路）。 */
func TestResyncWithoutPruneKeepsMissingNodes(t *testing.T) {
	dir := t.TempDir()
	seedThreeNotes(t, dir)
	if err := os.Remove(filepath.Join(dir, "C.md")); err != nil {
		t.Fatalf("删 C.md: %v", err)
	}

	res := call(t, "notes/resync", map[string]any{}).(map[string]any)
	if got := asF64(res["removed"]); got != 0 {
		t.Fatalf("prune=false 不应删除，实际 removed=%v", got)
	}
	if n := len(loadNodes(t, call(t, "notes/load", map[string]any{}).(map[string]any))); n != 3 {
		t.Fatalf("prune=false 索引应保持 3 条，实际 %d", n)
	}
}

/* prune=true：磁盘上没了的笔记要从索引真正剔除。 */
func TestResyncPrunesMissingNote(t *testing.T) {
	dir := t.TempDir()
	seedThreeNotes(t, dir)
	if err := os.Remove(filepath.Join(dir, "C.md")); err != nil {
		t.Fatalf("删 C.md: %v", err)
	}

	res := call(t, "notes/resync", map[string]any{"prune": true}).(map[string]any)
	removed := res["removedNotes"].([]map[string]any)
	if len(removed) != 1 || removed[0]["id"] != "nC" {
		t.Fatalf("应以 nC 作为唯一被移除项，实际 removedNotes=%v", removed)
	}
	loaded := call(t, "notes/load", map[string]any{}).(map[string]any)
	nodes := loadNodes(t, loaded)
	if len(nodes) != 2 {
		t.Fatalf("修剪后应剩 2 条，实际 %d", len(nodes))
	}
	if nodeByID(loaded["data"].(map[string]any), "nC") != nil {
		t.Fatalf("nC 应已从索引删除")
	}
	if _, err := os.Stat(filepath.Join(dir, "A.md")); err != nil {
		t.Fatalf("A.md 不应被动过: %v", err)
	}
}

/* 笔记连同它所在目录一起从磁盘消失 → 空文件夹节点也要被清理。 */
func TestResyncPrunesEmptiedFolder(t *testing.T) {
	dir := t.TempDir()
	setDir(dir)
	call(t, "notes/save", map[string]any{"storage_dir": dir, "data": map[string]any{
		"version": 2, "nodes": []map[string]any{
			{"id": "fldX", "type": "folder", "name": "子目录", "parentId": nil},
			{"id": "nX", "type": "note", "name": "子笔记", "parentId": "fldX", "content": "x", "createdAt": "c", "updatedAt": "u"},
		},
	}})
	if err := os.RemoveAll(filepath.Join(dir, "子目录")); err != nil {
		t.Fatalf("删目录: %v", err)
	}

	res := call(t, "notes/resync", map[string]any{"prune": true}).(map[string]any)
	if got := asF64(res["removed"]); got != 2 {
		t.Fatalf("笔记+空目录应各删一条，removed=%v", got)
	}
	if n := len(loadNodes(t, call(t, "notes/load", map[string]any{}).(map[string]any))); n != 0 {
		t.Fatalf("应全部清空，实际剩 %d", n)
	}
}

/* 磁盘上新增的文件仍然要补登（双向对账的另一半）。 */
func TestResyncStillAddsOrphanNotes(t *testing.T) {
	dir := t.TempDir()
	seedThreeNotes(t, dir)
	dropFile(t, dir, "新来的.md", "hello")

	res := call(t, "notes/resync", map[string]any{"prune": true}).(map[string]any)
	if got := asF64(res["added"]); got != 1 {
		t.Fatalf("应补登 1 篇，实际 %v", got)
	}
	loaded := call(t, "notes/load", map[string]any{}).(map[string]any)
	if nodeByName(loaded["data"].(map[string]any), "新来的") == nil {
		t.Fatalf("补登的笔记应在索引里")
	}
	if n := len(loadNodes(t, loaded)); n != 4 {
		t.Fatalf("应为 4 条，实际 %d", n)
	}
}

/* 存储目录不存在时（没插盘/路径错）必须报错，且绝不修剪索引。 */
func TestResyncRefusesWhenRootMissing(t *testing.T) {
	dir := t.TempDir()
	seedThreeNotes(t, dir)

	missing := filepath.Join(dir, "不存在的盘")
	setDir(missing)
	if _, perr := callRaw(t, "notes/resync", map[string]any{"prune": true}); perr == nil {
		t.Fatalf("目录不可访问时应返回错误，不能静默清库")
	}
	// 索引还是原来的 3 条
	setDir(dir)
	if n := len(loadNodes(t, call(t, "notes/load", map[string]any{}).(map[string]any))); n != 3 {
		t.Fatalf("目录不可访问时不应修剪，实际剩 %d", n)
	}
}

/* 文件夹的 File 必须带自己的名字。
 * 早先 computeRelPath 对文件夹只拼祖先，导致「A/B」的 File 被写成「A」——
 * 与父目录撞车：移动/清理时 os.Remove 会指到父目录，父目录空了就被删。 */
func TestFolderFileIncludesOwnName(t *testing.T) {
	dir := t.TempDir()
	setDir(dir)
	call(t, "notes/save", map[string]any{"storage_dir": dir, "data": map[string]any{
		"version": 2, "nodes": []map[string]any{
			{"id": "fA", "type": "folder", "name": "A", "parentId": nil},
			{"id": "fB", "type": "folder", "name": "B", "parentId": "fA"},
			{"id": "nX", "type": "note", "name": "X", "parentId": "fB", "content": "x", "createdAt": "c", "updatedAt": "u"},
		},
	}})

	m := loadMeta()
	var folderB string
	for _, n := range m.Nodes {
		if n.Type == "folder" && n.Name == "B" {
			folderB = n.File
		}
	}
	if want := filepath.Join("A", "B"); folderB != want {
		t.Fatalf("文件夹 B 的 File 应为 %q，实际 %q", want, folderB)
	}
	if st, err := os.Stat(filepath.Join(dir, "A", "B")); err != nil || !st.IsDir() {
		t.Fatalf("磁盘上应有目录 A/B：%v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "A", "B", "X.md")); err != nil {
		t.Fatalf("笔记应落在 A/B/X.md：%v", err)
	}
}
