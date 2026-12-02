package api

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"testing"
	"time"

	"git.subcult.tv/subculture-collective/headcount/internal/store"
	"git.subcult.tv/subculture-collective/headcount/web"
	"github.com/jackc/pgx/v5"
)

// The leaderboard ranks every channel on its channel quotient. A live stream's
// provisional score, too little data and a long absence must not rank.
func TestChannelsRankOnChannelQuotientIntegration(t *testing.T) {
	raw := os.Getenv("HEADCOUNT_TEST_DATABASE_URL")
	if raw == "" {
		t.Skip("HEADCOUNT_TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	admin, err := store.Open(ctx, raw)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	name := fmt.Sprintf("headcount_board_test_%d", time.Now().UnixNano())
	if _, err := admin.Pool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{name}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := admin.Pool.Exec(ctx, "DROP DATABASE "+pgx.Identifier{name}.Sanitize()+" WITH (FORCE)"); err != nil {
			t.Error(err)
		}
	}()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	st, err := store.Open(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if err := st.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	_, err = st.Pool.Exec(ctx, `
 INSERT INTO channels(id,login,display_name,first_seen_at,best_rank,last_live_at,quotient,quotient_confidence,quotient_coverage) VALUES
  (1,'live','Live',now(),1,now(),20,1,0.6),
  (2,'recent','Recent',now(),2,now()-interval '2 days',50,1,0.3),
  (3,'absent','Absent',now(),3,now()-interval '20 days',80,1,0.6),
  (4,'thin','Thin',now(),4,now()-interval '1 day',70,0.05,0.15);
 INSERT INTO streams(id,channel_id,started_at,first_seen_at,last_seen_at) VALUES(1,1,now()-interval '2 hours',now()-interval '2 hours',now());
 INSERT INTO stream_scores(stream_id,channel_id,scored_at,version,minutes,quotient,confidence,components,final)
 VALUES(1,1,now(),12,120,90,0.9,'{}',false);`)
	if err != nil {
		t.Fatal(err)
	}
	s := New(st.Pool, web.FS(), slog.New(slog.DiscardHandler))
	w := get(t, s.Handler(), "/api/channels")
	if w.Code != 200 {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var rows []struct {
		Login    string   `json:"login"`
		Quotient float64  `json:"quotient"`
		Coverage float64  `json:"quotient_coverage"`
		Board    *float64 `json:"board_quotient"`
		Inactive bool     `json:"inactive"`
		LiveQ    *float64 `json:"live_quotient"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil {
		t.Fatal(err)
	}
	if len(rows) != 4 {
		t.Fatalf("%d rows", len(rows))
	}
	want := []struct {
		login    string
		board    float64 // 0: not ranked
		inactive bool
	}{{"recent", 50, false}, {"live", 20, false}, {"absent", 0, true}, {"thin", 0, false}}
	for i, w := range want {
		r := rows[i]
		if r.Login != w.login || r.Inactive != w.inactive || (r.Board == nil) != (w.board == 0) || (r.Board != nil && *r.Board != w.board) {
			t.Fatalf("row %d = %+v, want %+v", i, r, w)
		}
	}
	// The stored values stay in the payload for the row and the channel page.
	if rows[1].LiveQ == nil || *rows[1].LiveQ != 90 || rows[2].Quotient != 80 || rows[0].Coverage < 0.29 || rows[0].Coverage > 0.31 {
		t.Fatalf("payload %+v", rows)
	}

	w = get(t, s.Handler(), "/api/channels/absent")
	var page struct {
		Channel struct {
			Quotient float64 `json:"quotient"`
			Coverage float64 `json:"quotient_coverage"`
			Inactive bool    `json:"inactive"`
		} `json:"channel"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if c := page.Channel; c.Quotient != 80 || !c.Inactive || c.Coverage == 0 {
		t.Fatalf("channel page %+v", c)
	}
}
