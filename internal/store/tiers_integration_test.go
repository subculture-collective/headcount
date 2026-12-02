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
	addStreams := func(first, n int, started string) {
		t.Helper()
		_, err := s.Pool.Exec(ctx, `
 INSERT INTO streams(id,channel_id,started_at,first_seen_at,last_seen_at,ended_at)
 SELECT i,1,`+started+`,`+started+`,`+started+`,`+started+` FROM generate_series($1::bigint,$2::bigint) i;
 INSERT INTO stream_scores(stream_id,channel_id,scored_at,version,minutes,quotient,confidence,components,final)
 SELECT i,1,now(),12,180,0,1,'{}',true FROM generate_series($1::bigint,$2::bigint) i;`,
			pgx.QueryExecModeSimpleProtocol, first, first+n-1)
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
	addStreams(10, 5, "now()-interval '20 days'")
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
	// Its old streams cannot demote it again; it needs a new, fully observed one.
	apply(0, 0)
	addStreams(20, 1, "now()+interval '1 minute'")
	apply(1, 0)
	if tier(1) != "cold" {
		t.Fatalf("tier %s after a low stream since restore", tier(1))
	}
}
