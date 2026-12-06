package store

import (
	"context"
	"testing"
	"time"
)

func TestInsertEventsWritesEveryRowInOneStatementIntegration(t *testing.T) {
	s := bugTestStore(t)
	ctx := context.Background()
	at := time.Now().UTC().Truncate(time.Second)
	if err := s.InsertEvents(ctx, nil); err != nil {
		t.Fatalf("empty batch: %v", err)
	}
	events := make([]Event, 0, 800)
	for i := range 800 {
		events = append(events, Event{TS: at.Add(time.Duration(i) * time.Millisecond), ChannelID: int64(i%7 + 1), Kind: "chat_mode", Detail: map[string]any{"slow": i}})
	}
	events = append(events,
		Event{TS: at, ChannelID: 9, StreamID: 90, Kind: "raid", Detail: map[string]any{"from": "x", "viewers": 12}},
		Event{TS: at, ChannelID: 9, Kind: "stream_end"},
	)
	if err := s.InsertEvents(ctx, events); err != nil {
		t.Fatal(err)
	}
	var total, chatMode int
	if err := s.Pool.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE kind='chat_mode') FROM channel_events`).Scan(&total, &chatMode); err != nil {
		t.Fatal(err)
	}
	if total != 802 || chatMode != 800 {
		t.Fatalf("rows: total %d, chat_mode %d", total, chatMode)
	}
	var sid *int64
	var viewers float64
	if err := s.Pool.QueryRow(ctx, `SELECT stream_id, (detail->>'viewers')::float8 FROM channel_events WHERE kind='raid'`).Scan(&sid, &viewers); err != nil {
		t.Fatal(err)
	}
	if sid == nil || *sid != 90 || viewers != 12 {
		t.Fatalf("raid row: stream %v, viewers %v", sid, viewers)
	}
	var nullStream bool
	var detail string
	if err := s.Pool.QueryRow(ctx, `SELECT stream_id IS NULL, detail::text FROM channel_events WHERE kind='stream_end'`).Scan(&nullStream, &detail); err != nil {
		t.Fatal(err)
	}
	if !nullStream || detail != "null" {
		t.Fatalf("stream_end row: stream null %v, detail %q", nullStream, detail)
	}
}
