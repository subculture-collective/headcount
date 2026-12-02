package store

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestColdChannelsRestoreOnScheduleIntegration(t *testing.T) {
	s := bugTestStore(t)
	ctx := context.Background()
	const week = 7 * 24 * time.Hour
	addStreams := func(first, n int, started string, confidence float64) {
		t.Helper()
		_, err := s.Pool.Exec(ctx, `
 INSERT INTO streams(id,channel_id,started_at,first_seen_at,last_seen_at,ended_at)
 SELECT i,1,`+started+`,`+started+`,`+started+`,`+started+` FROM generate_series($1::bigint,$2::bigint) i;
 INSERT INTO stream_scores(stream_id,channel_id,scored_at,version,minutes,quotient,confidence,components,final)
 SELECT i,1,now(),12,180,0,$3::real,'{}',true FROM generate_series($1::bigint,$2::bigint) i;`,
			pgx.QueryExecModeSimpleProtocol, first, first+n-1, confidence)
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err := s.Pool.Exec(ctx, `
 INSERT INTO channels(id,login,display_name,first_seen_at,last_top_at,tier,quotient,quotient_confidence)
 VALUES(1,'fixture','Fixture',now()-interval '40 days',now()-interval '30 days','tracked',5,1),
       (2,'legacy','Legacy',now()-interval '40 days',now()-interval '30 days','cold',0,0.1);`)
	if err != nil {
		t.Fatal(err)
	}
	addStreams(10, 5, "now()-interval '20 days'", 1)
	apply := func(wantDemoted, wantRestored int64) {
		t.Helper()
		d, r, err := s.ApplyTiers(ctx, 15, 30, week)
		if err != nil {
			t.Fatal(err)
		}
		if d != wantDemoted || r != wantRestored {
			t.Fatalf("demoted %d restored %d, want %d and %d", d, r, wantDemoted, wantRestored)
		}
	}
	tier := func(id int) string {
		t.Helper()
		var v string
		if err := s.Pool.QueryRow(ctx, `SELECT tier FROM channels WHERE id=$1`, id).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}

	// A cold channel from before the schedule existed is restored at once.
	apply(1, 1)
	if tier(1) != "cold" || tier(2) != "tracked" {
		t.Fatalf("tiers %s, %s", tier(1), tier(2))
	}
	apply(0, 0) // restored too recently to change again

	// After the restore interval the cold channel comes back.
	if _, err = s.Pool.Exec(ctx, `UPDATE channels SET cold_changed_at=now()-interval '8 days' WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	apply(0, 1)
	// Its old streams cannot demote it again, and neither can a new stream with
	// too little data to count; it needs a new, fully observed one.
	apply(0, 0)
	addStreams(20, 1, "now()+interval '1 minute'", 0.05)
	apply(0, 0)
	addStreams(21, 1, "now()+interval '2 minutes'", 1)
	apply(1, 0)
	if tier(1) != "cold" {
		t.Fatalf("tier %s after a low stream since restore", tier(1))
	}
}

func TestChannelQuotientWindowIntegration(t *testing.T) {
	s := bugTestStore(t)
	ctx := context.Background()
	// Channel 1: three well-observed streams, then twelve newer ones with almost
	// no data. Channel 2: only streams with almost no data. Channel 3: a
	// well-observed history and a live provisional score.
	_, err := s.Pool.Exec(ctx, `
 INSERT INTO channels(id,login,display_name,first_seen_at)
 VALUES(1,'observed','Observed',now()),(2,'thin','Thin',now()),(3,'live','Live',now());
 INSERT INTO streams(id,channel_id,started_at,first_seen_at,last_seen_at,ended_at)
 SELECT c*100+i,c,now()-make_interval(days=>i),now()-make_interval(days=>i),now()-make_interval(days=>i),
        CASE WHEN c=3 AND i=1 THEN NULL ELSE now()-make_interval(days=>i) END
 FROM generate_series(1,3) c, generate_series(1,15) i;
 INSERT INTO stream_scores(stream_id,channel_id,scored_at,version,minutes,quotient,confidence,components,final)
 SELECT c*100+i,c,now(),12,180,
        CASE WHEN c=1 AND i=13 THEN 40 WHEN c=1 AND i=14 THEN 20 WHEN c=3 AND i=1 THEN 60 ELSE 0 END,
        CASE WHEN c=1 AND i=13 THEN 0.8 WHEN c=1 AND i=14 THEN 0.4 WHEN c=1 AND i=15 THEN 0.6
             WHEN c=3 AND i<=3 THEN 0.5 ELSE 0.03 END,
        '{}',NOT(c=3 AND i=1)
 FROM generate_series(1,3) c, generate_series(1,15) i;`)
	if err != nil {
		t.Fatal(err)
	}
	type row struct{ q, conf, cov *float64 }
	read := func() map[int]row {
		t.Helper()
		rows, err := s.Pool.Query(ctx, `SELECT id,quotient,quotient_confidence,quotient_coverage FROM channels`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		out := map[int]row{}
		for rows.Next() {
			var id int
			var r row
			if err := rows.Scan(&id, &r.q, &r.conf, &r.cov); err != nil {
				t.Fatal(err)
			}
			out[id] = r
		}
		return out
	}
	near := func(name string, got *float64, want float64) {
		t.Helper()
		if got == nil || *got < want-1e-4 || *got > want+1e-4 {
			t.Fatalf("%s = %v, want %.4f", name, got, want)
		}
	}
	for id := int64(1); id <= 3; id++ {
		if err := s.UpdateChannelQuotient(ctx, id); err != nil {
			t.Fatal(err)
		}
	}
	got := read()
	// Channel 1: only streams 13 to 15 count, newest first.
	num := 40*0.8 + 20*0.4*0.85
	den := 0.8 + 0.4*0.85 + 0.6*0.85*0.85
	near("quotient", got[1].q, num/(den+0.5))
	near("confidence", got[1].conf, (0.8+0.4+0.6)/3)
	near("coverage", got[1].cov, den/(1+0.85+0.85*0.85))
	// Channel 2 has nothing in the window.
	if got[2].q != nil || got[2].cov != nil {
		t.Fatalf("thin channel has quotient %v and coverage %v", got[2].q, got[2].cov)
	}
	near("thin confidence", got[2].conf, 0)
	// Channel 3: the live provisional score is the most recent stream.
	near("live quotient", got[3].q, 60*0.5/(0.5*(1+0.85+0.85*0.85)+0.5))
	near("live coverage", got[3].cov, 0.5)

	// The migration's one-time recompute gives the same values.
	sql, err := migrations.ReadFile("migrations/010_quotient_coverage.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `UPDATE channels SET quotient=99,quotient_confidence=1,quotient_coverage=1`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, string(sql), pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatal(err)
	}
	again := read()
	for id, want := range got {
		for name, pair := range map[string][2]*float64{"quotient": {again[id].q, want.q}, "confidence": {again[id].conf, want.conf}, "coverage": {again[id].cov, want.cov}} {
			if (pair[0] == nil) != (pair[1] == nil) {
				t.Fatalf("channel %d %s: migration %v, update %v", id, name, pair[0], pair[1])
			}
			if pair[1] != nil {
				near(name, pair[0], *pair[1])
			}
		}
	}
}
