package helix

import (
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// stallConn stops delivering data in both directions once stalled, like a
// connection silently dropped between the client and the server.
type stallConn struct {
	net.Conn
	stalled *atomic.Bool
	closed  chan struct{}
	once    sync.Once
}

func (c *stallConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if c.stalled.Load() {
		<-c.closed
		return 0, net.ErrClosed
	}
	return n, err
}

func (c *stallConn) Write(b []byte) (int, error) {
	if c.stalled.Load() {
		return len(b), nil
	}
	return c.Conn.Write(b)
}

func (c *stallConn) Close() error {
	c.once.Do(func() { close(c.closed) })
	return c.Conn.Close()
}

type stallListener struct {
	net.Listener
	mu    sync.Mutex
	conns []*atomic.Bool
}

func (l *stallListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	stalled := &atomic.Bool{}
	l.mu.Lock()
	l.conns = append(l.conns, stalled)
	l.mu.Unlock()
	return &stallConn{Conn: conn, stalled: stalled, closed: make(chan struct{})}, nil
}

func (l *stallListener) stallAll() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, s := range l.conns {
		s.Store(true)
	}
	return len(l.conns)
}

func TestTransportReplacesDeadConnection(t *testing.T) {
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	listener := &stallListener{Listener: srv.Listener}
	srv.Listener = listener
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	tr := newTransport(100*time.Millisecond, 100*time.Millisecond)
	tr.TLSClientConfig = srv.Client().Transport.(*http.Transport).TLSClientConfig
	defer tr.CloseIdleConnections()
	client := &http.Client{Timeout: time.Second, Transport: tr}

	resp, err := client.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.ProtoMajor != 2 {
		t.Fatalf("protocol = %s, want HTTP/2", resp.Proto)
	}
	if n := listener.stallAll(); n != 1 {
		t.Fatalf("connections before stall = %d, want 1", n)
	}

	// The first request may be lost with the dead connection; a later one
	// must go out on a new connection.
	for attempt := range 3 {
		resp, err = client.Get(srv.URL)
		if err == nil {
			resp.Body.Close()
			return
		}
		t.Logf("attempt %d: %v", attempt+1, err)
	}
	t.Fatalf("no request succeeded after the connection died: %v", err)
}
