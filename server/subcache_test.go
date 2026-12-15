package main

import (
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const testSubYAML = "proxies:\n  - name: 香港01\n    type: ss\n    server: example.com\n    port: 443\n"

func resetSubCache(t *testing.T) {
	t.Helper()
	dataDir = t.TempDir()
	subCacheMu.Lock()
	subCache = map[string]*subCacheEntry{}
	subInflight = map[string]*subFetchCall{}
	subCacheMu.Unlock()
}

// Cold cache + concurrent callers (panel open, provider update, apply)
// must share one airport pull, not one each.
func TestFetchProxiesSingleflight(t *testing.T) {
	resetSubCache(t)
	var pulls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pulls.Add(1)
		time.Sleep(100 * time.Millisecond)
		_, _ = w.Write([]byte(testSubYAML))
	}))
	defer srv.Close()
	sub := Subscription{ID: "s1", Name: "测试", URL: srv.URL}

	var wg sync.WaitGroup
	errs := make([]error, 8)
	for i := range errs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, nodes, _, err := fetchProxies(sub, i%2 == 0)
			if err == nil && len(nodes) != 1 {
				err = errTestNodes
			}
			errs[i] = err
		}(i)
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatalf("fetch: %v", err)
		}
	}
	if got := pulls.Load(); got != 1 {
		t.Fatalf("airport pulls = %d, want 1", got)
	}
}

var errTestNodes = &testError{"want 1 node"}

type testError struct{ s string }

func (e *testError) Error() string { return e.s }

// Expired cache + airport down: non-forced callers get the stale
// nodes, forced (manual refresh) still sees the error.
func TestFetchProxiesStaleFallback(t *testing.T) {
	resetSubCache(t)
	var fail atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fail.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_, _ = w.Write([]byte(testSubYAML))
	}))
	defer srv.Close()
	sub := Subscription{ID: "s1", Name: "测试", URL: srv.URL}

	if _, _, _, err := fetchProxies(sub, false); err != nil {
		t.Fatalf("seed pull: %v", err)
	}
	subCacheMu.Lock()
	subCache["s1"].at = time.Now().Add(-subCacheTTL - time.Minute)
	subCacheMu.Unlock()
	fail.Store(true)

	_, nodes, _, err := fetchProxies(sub, false)
	if err != nil || len(nodes) != 1 {
		t.Fatalf("stale fallback: nodes=%d err=%v", len(nodes), err)
	}
	if _, _, _, err := fetchProxies(sub, true); err == nil {
		t.Fatal("forced pull should report the error")
	}
}
