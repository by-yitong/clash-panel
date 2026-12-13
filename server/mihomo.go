package main

import (
	"bufio"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// mihomo external-controller proxy. Secret is read from OpenClash running config
// via docker exec and never sent to the frontend.

var (
	mihomoMu       sync.Mutex
	mihomoSecret   string
	mihomoSecretAt time.Time
)

func mihomoBase() string {
	if v := os.Getenv("MIHOMO_BASE"); v != "" {
		return strings.TrimSuffix(v, "/")
	}
	return "http://127.0.0.1:9090"
}

func fetchSecret(force bool) string {
	if v := os.Getenv("MIHOMO_SECRET"); v != "" {
		return v
	}
	mihomoMu.Lock()
	defer mihomoMu.Unlock()
	if !force && mihomoSecret != "" && time.Since(mihomoSecretAt) < 5*time.Minute {
		return mihomoSecret
	}
	out, err := dockerExec(openclashContainer(), []string{"sh", "-c",
		"grep -E '^secret:' /etc/openclash/substore.yaml | head -1 | cut -d: -f2-"}, nil)
	if err != nil {
		return mihomoSecret
	}
	s := strings.Trim(strings.TrimSpace(out), `'"`)
	if s != "" {
		mihomoSecret = s
		mihomoSecretAt = time.Now()
	}
	return mihomoSecret
}

func mihomoDo(method, path string, body io.Reader) (int, []byte, error) {
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		secret := fetchSecret(attempt > 0)
		req, err := http.NewRequest(method, mihomoBase()+path, body)
		if err != nil {
			return 0, nil, err
		}
		if secret != "" {
			req.Header.Set("Authorization", "Bearer "+secret)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		client := &http.Client{Timeout: 20 * time.Second}
		resp, err := client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		data, _ := io.ReadAll(io.LimitReader(resp.Body, 20<<20))
		resp.Body.Close()
		if resp.StatusCode == 401 && attempt == 0 {
			continue // secret rotated, refetch
		}
		return resp.StatusCode, data, nil
	}
	return 0, nil, lastErr
}

func mihomoProxy(w http.ResponseWriter, method, path string, body io.Reader) {
	code, data, err := mihomoDo(method, path, body)
	if err != nil {
		writeJSON(w, 502, map[string]string{"error": "连接 mihomo 控制器失败: " + err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_, _ = w.Write(data)
}

const delayTestURL = "http://www.gstatic.com/generate_204"

func registerMihomo(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/mihomo/connections", func(w http.ResponseWriter, r *http.Request) {
		mihomoProxy(w, "GET", "/connections", nil)
	})
	mux.HandleFunc("DELETE /api/mihomo/connections/{id}", func(w http.ResponseWriter, r *http.Request) {
		mihomoProxy(w, "DELETE", "/connections/"+url.PathEscape(r.PathValue("id")), nil)
	})
	mux.HandleFunc("DELETE /api/mihomo/connections", func(w http.ResponseWriter, r *http.Request) {
		mihomoProxy(w, "DELETE", "/connections", nil)
	})
	mux.HandleFunc("GET /api/mihomo/proxies", func(w http.ResponseWriter, r *http.Request) {
		mihomoProxy(w, "GET", "/proxies", nil)
	})
	mux.HandleFunc("GET /api/mihomo/providers/proxies", func(w http.ResponseWriter, r *http.Request) {
		mihomoProxy(w, "GET", "/providers/proxies", nil)
	})
	mux.HandleFunc("PUT /api/mihomo/proxies/{name}", func(w http.ResponseWriter, r *http.Request) {
		mihomoProxy(w, "PUT", "/proxies/"+url.PathEscape(r.PathValue("name")), r.Body)
	})
	// unfix a URLTest/Fallback group pinned via PUT, back to auto speed-test
	mux.HandleFunc("DELETE /api/mihomo/proxies/{name}", func(w http.ResponseWriter, r *http.Request) {
		mihomoProxy(w, "DELETE", "/proxies/"+url.PathEscape(r.PathValue("name")), nil)
	})
	mux.HandleFunc("GET /api/mihomo/delay/{name}", func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("name")
		q := url.Values{"url": {delayTestURL}, "timeout": {"5000"}}
		code, data, err := mihomoDo("GET", "/proxies/"+url.PathEscape(name)+"/delay?"+q.Encode(), nil)
		if err == nil && code == 200 {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(data)
			return
		}
		// node lives in a proxy-provider: find owner, use its healthcheck
		_, provData, err := mihomoDo("GET", "/providers/proxies", nil)
		if err != nil {
			writeJSON(w, 502, map[string]string{"error": "测速失败"})
			return
		}
		var prov struct {
			Providers map[string]struct {
				Proxies []struct{ Name string } `json:"proxies"`
			} `json:"providers"`
		}
		_ = json.Unmarshal(provData, &prov)
		for pname, pv := range prov.Providers {
			for _, p := range pv.Proxies {
				if p.Name == name {
					mihomoProxy(w, "GET", "/providers/proxies/"+url.PathEscape(pname)+"/"+url.PathEscape(name)+"/healthcheck?"+q.Encode(), nil)
					return
				}
			}
		}
		writeJSON(w, 404, map[string]string{"error": "节点不存在"})
	})
	mux.HandleFunc("GET /api/mihomo/group-delay/{name}", func(w http.ResponseWriter, r *http.Request) {
		q := url.Values{"url": {delayTestURL}, "timeout": {"5000"}}
		mihomoProxy(w, "GET", "/group/"+url.PathEscape(r.PathValue("name"))+"/delay?"+q.Encode(), nil)
	})
	mux.HandleFunc("GET /api/mihomo/rules", func(w http.ResponseWriter, r *http.Request) {
		mihomoProxy(w, "GET", "/rules", nil)
	})
	mux.HandleFunc("GET /api/mihomo/providers/rules", func(w http.ResponseWriter, r *http.Request) {
		mihomoProxy(w, "GET", "/providers/rules", nil)
	})
	mux.HandleFunc("GET /api/mihomo/version", func(w http.ResponseWriter, r *http.Request) {
		mihomoProxy(w, "GET", "/version", nil)
	})
	mux.HandleFunc("GET /api/mihomo/logs", mihomoLogs)
}

// --- minimal websocket client for /logs, forwarded as SSE ---

func mihomoLogs(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "no flush", 500)
		return
	}
	base, _ := url.Parse(mihomoBase())
	host := base.Host
	if !strings.Contains(host, ":") {
		host += ":80"
	}
	conn, err := net.DialTimeout("tcp", host, 5*time.Second)
	if err != nil {
		writeJSON(w, 502, map[string]string{"error": "连接日志流失败"})
		return
	}
	defer conn.Close()
	keyBytes := make([]byte, 16)
	_, _ = rand.Read(keyBytes)
	key := base64.StdEncoding.EncodeToString(keyBytes)
	var sb strings.Builder
	sb.WriteString("GET /logs?level=info HTTP/1.1\r\nHost: " + base.Host + "\r\n")
	sb.WriteString("Upgrade: websocket\r\nConnection: Upgrade\r\n")
	sb.WriteString("Sec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\n")
	if secret := fetchSecret(false); secret != "" {
		sb.WriteString("Authorization: Bearer " + secret + "\r\n")
	}
	sb.WriteString("\r\n")
	if _, err := conn.Write([]byte(sb.String())); err != nil {
		writeJSON(w, 502, map[string]string{"error": "日志握手失败"})
		return
	}
	br := bufio.NewReader(conn)
	status, err := br.ReadString('\n')
	if err != nil || !strings.Contains(status, "101") {
		writeJSON(w, 502, map[string]string{"error": "日志握手被拒"})
		return
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil || line == "\r\n" {
			break
		}
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	flusher.Flush()

	done := make(chan struct{})
	go func() {
		<-r.Context().Done()
		conn.Close()
		close(done)
	}()
	_ = done
	for {
		payload, opcode, err := wsReadFrame(br)
		if err != nil {
			return
		}
		switch opcode {
		case 1, 2: // text/binary
			var msg map[string]any
			if json.Unmarshal(payload, &msg) == nil {
				data, _ := json.Marshal(msg)
				fmt.Fprintf(w, "data: %s\n\n", data)
			} else {
				fmt.Fprintf(w, "data: %s\n\n", payload)
			}
			flusher.Flush()
		case 9: // ping -> pong
			_ = wsWriteFrame(conn, 10, payload)
		case 8:
			return
		}
	}
}

func wsReadFrame(br *bufio.Reader) ([]byte, int, error) {
	var payload []byte
	opcode := -1
	for {
		h, err := br.ReadByte()
		if err != nil {
			return nil, 0, err
		}
		fin := h&0x80 != 0
		op := int(h & 0x0f)
		if opcode < 0 {
			opcode = op
		}
		b2, err := br.ReadByte()
		if err != nil {
			return nil, 0, err
		}
		masked := b2&0x80 != 0
		length := uint64(b2 & 0x7f)
		if length == 126 {
			var buf [2]byte
			if _, err := io.ReadFull(br, buf[:]); err != nil {
				return nil, 0, err
			}
			length = uint64(binary.BigEndian.Uint16(buf[:]))
		} else if length == 127 {
			var buf [8]byte
			if _, err := io.ReadFull(br, buf[:]); err != nil {
				return nil, 0, err
			}
			length = binary.BigEndian.Uint64(buf[:])
		}
		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(br, mask[:]); err != nil {
				return nil, 0, err
			}
		}
		data := make([]byte, length)
		if _, err := io.ReadFull(br, data); err != nil {
			return nil, 0, err
		}
		if masked {
			for i := range data {
				data[i] ^= mask[i%4]
			}
		}
		payload = append(payload, data...)
		if fin {
			return payload, opcode, nil
		}
	}
}

func wsWriteFrame(conn net.Conn, opcode int, payload []byte) error {
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	var buf []byte
	buf = append(buf, 0x80|byte(opcode))
	switch {
	case len(payload) < 126:
		buf = append(buf, 0x80|byte(len(payload)))
	case len(payload) < 65536:
		buf = append(buf, 0x80|126, byte(len(payload)>>8), byte(len(payload)))
	default:
		buf = append(buf, 0x80|127)
		var lb [8]byte
		binary.BigEndian.PutUint64(lb[:], uint64(len(payload)))
		buf = append(buf, lb[:]...)
	}
	buf = append(buf, mask[:]...)
	for i, b := range payload {
		buf = append(buf, b^mask[i%4])
	}
	_, err := conn.Write(buf)
	return err
}
