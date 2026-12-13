package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Config backup / restore. A snapshot is the full panel state (subscriptions
// with URLs, site rules, template switches, chained nodes with credentials),
// so snapshot files and exported JSON are credential-grade: stored 0600 in
// data/backups/, never logged, and export warns the user in the UI.

const backupKeep = 20

type BackupDoc struct {
	Version   int         `json:"version"`
	CreatedAt int64       `json:"createdAt"` // unix seconds
	Reason    string      `json:"reason,omitempty"`
	Config    Config      `json:"config"`
	Chains    []ChainNode `json:"chains"`
}

type BackupMeta struct {
	ID        string `json:"id"`
	CreatedAt int64  `json:"createdAt"`
	Reason    string `json:"reason"`
	Subs      int    `json:"subs"`
	Rules     int    `json:"rules"`
	Chains    int    `json:"chains"`
}

func backupsDir() string { return filepath.Join(dataDir, "backups") }

func currentBackupDoc(reason string) BackupDoc {
	doc := BackupDoc{
		Version:   1,
		CreatedAt: time.Now().Unix(),
		Reason:    reason,
		Config:    cfg,
		Chains:    chains,
	}
	if doc.Config.Subscriptions == nil {
		doc.Config.Subscriptions = []Subscription{}
	}
	if doc.Config.Rules == nil {
		doc.Config.Rules = []SiteRule{}
	}
	if doc.Chains == nil {
		doc.Chains = []ChainNode{}
	}
	return doc
}

var backupIDRe = regexp.MustCompile(`^backup-\d{8}-\d{6}-[0-9a-f]{6}$`)

func backupPath(id string) (string, bool) {
	if !backupIDRe.MatchString(id) {
		return "", false
	}
	return filepath.Join(backupsDir(), id+".json"), true
}

// snapshotLocked writes one snapshot of the current state and prunes to the
// newest backupKeep. Caller must hold cfgMu.
func snapshotLocked(reason string) (BackupMeta, error) {
	if err := os.MkdirAll(backupsDir(), 0o700); err != nil {
		return BackupMeta{}, err
	}
	doc := currentBackupDoc(reason)
	id := "backup-" + time.Unix(doc.CreatedAt, 0).Format("20060102-150405") + "-" + newID()[:6]
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return BackupMeta{}, err
	}
	path, _ := backupPath(id)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return BackupMeta{}, err
	}
	if err := os.Rename(tmp, path); err != nil {
		return BackupMeta{}, err
	}
	pruneBackups()
	return metaOf(id, doc), nil
}

func metaOf(id string, doc BackupDoc) BackupMeta {
	return BackupMeta{
		ID: id, CreatedAt: doc.CreatedAt, Reason: doc.Reason,
		Subs: len(doc.Config.Subscriptions), Rules: len(doc.Config.Rules), Chains: len(doc.Chains),
	}
}

func listBackupFiles() []string {
	entries, err := os.ReadDir(backupsDir())
	if err != nil {
		return nil
	}
	var ids []string
	for _, e := range entries {
		id := strings.TrimSuffix(e.Name(), ".json")
		if backupIDRe.MatchString(id) {
			ids = append(ids, id)
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(ids))) // timestamped ids: newest first
	return ids
}

func pruneBackups() {
	ids := listBackupFiles()
	if len(ids) <= backupKeep {
		return
	}
	for _, id := range ids[backupKeep:] {
		if path, ok := backupPath(id); ok {
			_ = os.Remove(path)
		}
	}
}

func readBackup(id string) (BackupDoc, error) {
	path, ok := backupPath(id)
	if !ok {
		return BackupDoc{}, fmt.Errorf("备份不存在")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return BackupDoc{}, fmt.Errorf("备份不存在")
	}
	var doc BackupDoc
	if err := json.Unmarshal(b, &doc); err != nil {
		return BackupDoc{}, fmt.Errorf("备份文件损坏")
	}
	return doc, nil
}

func validateBackupDoc(doc *BackupDoc) error {
	if doc.Version != 1 {
		return fmt.Errorf("不支持的备份版本")
	}
	if doc.Config.Subscriptions == nil || doc.Config.Rules == nil || doc.Chains == nil {
		return fmt.Errorf("备份格式不对：缺少 subscriptions/rules/chains")
	}
	seenSub := map[string]bool{}
	for i := range doc.Config.Subscriptions {
		s := &doc.Config.Subscriptions[i]
		if strings.TrimSpace(s.Name) == "" {
			return fmt.Errorf("备份格式不对：第 %d 个订阅没有名称", i+1)
		}
		u, err := url.Parse(s.URL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return fmt.Errorf("备份格式不对：订阅「%s」的链接无效", s.Name)
		}
		if s.ID == "" || seenSub[s.ID] {
			s.ID = newID()
		}
		seenSub[s.ID] = true
	}
	seenRule := map[string]bool{}
	for i := range doc.Config.Rules {
		r := &doc.Config.Rules[i]
		if strings.TrimSpace(r.Domain) == "" {
			return fmt.Errorf("备份格式不对：第 %d 条规则没有域名/IP", i+1)
		}
		switch r.Target.Type {
		case "direct", "group", "sub", "region", "node", "all":
		default:
			return fmt.Errorf("备份格式不对：规则「%s」的出口类型无效", r.Domain)
		}
		if r.ID == "" || seenRule[r.ID] {
			r.ID = newID()
		}
		seenRule[r.ID] = true
	}
	seenChain := map[string]bool{}
	for i := range doc.Chains {
		c := &doc.Chains[i]
		if c.Type == "" {
			c.Type = "socks5"
		}
		if c.Type != "socks5" && c.Type != "http" {
			return fmt.Errorf("备份格式不对：链式代理「%s」的类型无效", c.Name)
		}
		if c.Enabled && (c.Name == "" || c.Server == "" || c.Port <= 0 || c.Port > 65535) {
			return fmt.Errorf("备份格式不对：链式代理「%s」缺少名称/服务器/端口", c.Name)
		}
		if c.ID == "" || seenChain[c.ID] {
			c.ID = newID()
		}
		seenChain[c.ID] = true
	}
	return nil
}

// restoreLocked swaps panel state to doc's. Caller snapshots current state
// first and holds cfgMu. OpenClash keeps running the old config until the user
// applies, so a bad restore is still recoverable.
func restoreLocked(doc BackupDoc) error {
	cfg = doc.Config
	chains = doc.Chains
	if cfg.Subscriptions == nil {
		cfg.Subscriptions = []Subscription{}
	}
	if cfg.Rules == nil {
		cfg.Rules = []SiteRule{}
	}
	if chains == nil {
		chains = []ChainNode{}
	}
	if err := saveCfg(); err != nil {
		return err
	}
	return saveChains()
}

func registerBackups(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/backups", func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		defer cfgMu.Unlock()
		out := []BackupMeta{}
		for _, id := range listBackupFiles() {
			doc, err := readBackup(id)
			if err != nil {
				continue
			}
			out = append(out, metaOf(id, doc))
		}
		writeJSON(w, 200, out)
	})
	mux.HandleFunc("POST /api/backups", func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		defer cfgMu.Unlock()
		meta, err := snapshotLocked("手动备份")
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": "备份失败：" + err.Error()})
			return
		}
		writeJSON(w, 200, meta)
	})
	mux.HandleFunc("POST /api/backups/{id}/restore", func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		defer cfgMu.Unlock()
		doc, err := readBackup(r.PathValue("id"))
		if err != nil {
			writeJSON(w, 404, map[string]string{"error": err.Error()})
			return
		}
		if err := validateBackupDoc(&doc); err != nil {
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		if _, err := snapshotLocked("恢复前自动备份"); err != nil {
			writeJSON(w, 500, map[string]string{"error": "恢复前备份失败，已取消恢复：" + err.Error()})
			return
		}
		if err := restoreLocked(doc); err != nil {
			writeJSON(w, 500, map[string]string{"error": "恢复失败：" + err.Error()})
			return
		}
		writeJSON(w, 200, map[string]any{"config": publicCfg(), "chains": publicChains()})
	})
	mux.HandleFunc("DELETE /api/backups/{id}", func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		defer cfgMu.Unlock()
		path, ok := backupPath(r.PathValue("id"))
		if !ok {
			writeJSON(w, 404, map[string]string{"error": "备份不存在"})
			return
		}
		if err := os.Remove(path); err != nil {
			writeJSON(w, 404, map[string]string{"error": "备份不存在"})
			return
		}
		writeJSON(w, 200, map[string]string{"output": "OK"})
	})
	// Export contains subscription URLs and chain credentials in plain text;
	// the UI warns before downloading. Never log the body.
	mux.HandleFunc("GET /api/backup/export", func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		defer cfgMu.Unlock()
		doc := currentBackupDoc("导出")
		b, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		name := "clash-panel-backup-" + time.Now().Format("20060102-150405") + ".json"
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
		_, _ = w.Write(b)
	})
	mux.HandleFunc("POST /api/backup/import", func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 5<<20))
		if err != nil {
			writeJSON(w, 400, map[string]string{"error": "读取导入文件失败"})
			return
		}
		var doc BackupDoc
		if err := json.Unmarshal(body, &doc); err != nil {
			writeJSON(w, 400, map[string]string{"error": "导入文件不是有效的备份 JSON"})
			return
		}
		if err := validateBackupDoc(&doc); err != nil {
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		cfgMu.Lock()
		defer cfgMu.Unlock()
		if _, err := snapshotLocked("导入前自动备份"); err != nil {
			writeJSON(w, 500, map[string]string{"error": "导入前备份失败，已取消导入：" + err.Error()})
			return
		}
		if err := restoreLocked(doc); err != nil {
			writeJSON(w, 500, map[string]string{"error": "导入失败：" + err.Error()})
			return
		}
		writeJSON(w, 200, map[string]any{"config": publicCfg(), "chains": publicChains()})
	})
}
