package chat

import (
	"context"
	"errors"
	"log/slog"
	"testing"
	"time"

	"git.subcult.tv/subculture-collective/headcount/internal/store"
)

type slowChatWriter struct {
	chatErr     error
	blockChat   bool
	eventsCtx   error
	eventsLeft  time.Duration
	eventsGiven []store.Event
}

func (w *slowChatWriter) RecordChat(ctx context.Context, _ time.Time, _ []store.ChatMinute, _ []store.ChatterMinute) error {
	if w.blockChat {
		<-ctx.Done()
		return ctx.Err()
	}
	return w.chatErr
}

func (w *slowChatWriter) InsertEvents(ctx context.Context, events []store.Event) error {
	w.eventsCtx = ctx.Err()
	if d, ok := ctx.Deadline(); ok {
		w.eventsLeft = time.Until(d)
	}
	w.eventsGiven = events
	return ctx.Err()
}

func shortWriteTimeouts(t *testing.T) {
	t.Helper()
	chat, events := chatWriteTimeout, eventWriteTimeout
	chatWriteTimeout, eventWriteTimeout = 50*time.Millisecond, time.Second
	t.Cleanup(func() { chatWriteTimeout, eventWriteTimeout = chat, events })
}

func TestSlowChatWriteLeavesEventsTheirOwnDeadline(t *testing.T) {
	shortWriteTimeouts(t)
	w := &slowChatWriter{blockChat: true}
	events := []store.Event{{ChannelID: 1, Kind: "chat_mode"}}
	writeMinute(context.Background(), w, slog.New(slog.DiscardHandler), time.Now(), nil, nil, events)
	if w.eventsCtx != nil {
		t.Fatalf("events got an expired context after a slow chat write: %v", w.eventsCtx)
	}
	if w.eventsLeft < eventWriteTimeout/2 {
		t.Fatalf("events got %v of their %v deadline", w.eventsLeft, eventWriteTimeout)
	}
	if len(w.eventsGiven) != 1 {
		t.Fatalf("events not written: %+v", w.eventsGiven)
	}
}

func TestFailedChatWriteStillWritesEvents(t *testing.T) {
	shortWriteTimeouts(t)
	w := &slowChatWriter{chatErr: errors.New("chat write failed")}
	events := []store.Event{{ChannelID: 1, Kind: "ban"}, {ChannelID: 2, Kind: "chat_mode"}}
	writeMinute(context.Background(), w, slog.New(slog.DiscardHandler), time.Now(), nil, nil, events)
	if w.eventsCtx != nil || len(w.eventsGiven) != 2 {
		t.Fatalf("events after a failed chat write: ctx=%v events=%d", w.eventsCtx, len(w.eventsGiven))
	}
}

func TestMinuteWritesFitTheFlushInterval(t *testing.T) {
	if chatWriteTimeout+eventWriteTimeout >= time.Minute {
		t.Fatalf("chat (%v) and event (%v) deadlines exceed the one-minute flush", chatWriteTimeout, eventWriteTimeout)
	}
}
