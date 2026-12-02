package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

type StreamRef struct {
	ID          int64
	ChannelID   int64
	Language    string
	StartedAt   time.Time
	FirstSeenAt time.Time
	LastSeenAt  time.Time
	Ended       bool
}

// StreamsToScore returns finished streams that have no final score yet, or
// whose final score came from an older scoring version.
func (s *Store) StreamsToScore(ctx context.Context, endedBefore time.Time, version, limit int) ([]StreamRef, error) {
	return s.streamRefs(ctx, `
		SELECT s.id, s.channel_id, coalesce(s.language, ''), s.started_at, s.first_seen_at, s.last_seen_at, true FROM streams s
		LEFT JOIN stream_scores sc ON sc.stream_id = s.id
		WHERE s.ended_at IS NOT NULL AND s.ended_at < $1
		  AND (s.scored_at IS NULL OR sc.version < $2)
		ORDER BY s.ended_at LIMIT $3`, endedBefore, version, limit)
}

// LiveStreamsToScore returns open streams observed for at least minMinutes.
func (s *Store) LiveStreamsToScore(ctx context.Context, minMinutes int) ([]StreamRef, error) {
	return s.streamRefs(ctx, `
		SELECT id, channel_id, coalesce(language, ''), started_at, first_seen_at, last_seen_at, false FROM streams
		WHERE ended_at IS NULL AND last_seen_at - first_seen_at >= make_interval(mins => $1)`, minMinutes)
}

func (s *Store) streamRefs(ctx context.Context, sql string, args ...any) ([]StreamRef, error) {
	rows, err := s.reader().Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []StreamRef
	for rows.Next() {
		var r StreamRef
		if err := rows.Scan(&r.ID, &r.ChannelID, &r.Language, &r.StartedAt, &r.FirstSeenAt, &r.LastSeenAt, &r.Ended); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

type ViewerPoint struct {
	TS      time.Time
	Viewers int
	GameID  string
}

type ChatPoint struct {
	TS                                                                              time.Time
	Messages                                                                        int
	Chatters                                                                        int
	TopText                                                                         int
	Healthy                                                                         *bool
	Commands, UtilityMessages, BotBadgeMessages, DuplicateMessages, DelayedMessages int
	SourceDelayMS                                                                   int64
}

type FollowerPoint struct {
	TS    time.Time
	Total int64
}

type EventPoint struct {
	TS     time.Time
	Kind   string
	Detail map[string]any
}

type StreamSeries struct {
	Viewers   []ViewerPoint
	Chat      []ChatPoint
	Followers []FollowerPoint
	Events    []EventPoint
}

// LoadSeries reads everything recorded for a stream. Events include the
// latest chat_mode before the stream so the starting chat mode is known.
func (s *Store) LoadSeries(ctx context.Context, r StreamRef) (StreamSeries, error) {
	var out StreamSeries
	from, to := r.FirstSeenAt, r.LastSeenAt
	rows, err := s.reader().Query(ctx, `SELECT ts, viewers, coalesce(game_id, '') FROM viewer_samples
		WHERE channel_id = $1 AND stream_id = $2 AND ts BETWEEN $3 AND $4 ORDER BY ts`, r.ChannelID, r.ID, from, to)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var p ViewerPoint
		if err := rows.Scan(&p.TS, &p.Viewers, &p.GameID); err != nil {
			rows.Close()
			return out, err
		}
		out.Viewers = append(out.Viewers, p)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return out, err
	}
	rows.Close()

	rows, err = s.reader().Query(ctx, `SELECT ts, messages, unique_chatters, top_text_count,healthy,commands,utility_messages,bot_badge_messages,duplicate_messages,delayed_messages,source_delay_ms FROM chat_minutes
		WHERE channel_id = $1 AND ts BETWEEN $2 AND $3 AND (stream_id=$4 OR stream_id IS NULL) ORDER BY ts`, r.ChannelID, from, to, r.ID)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var p ChatPoint
		if err := rows.Scan(&p.TS, &p.Messages, &p.Chatters, &p.TopText, &p.Healthy, &p.Commands, &p.UtilityMessages, &p.BotBadgeMessages, &p.DuplicateMessages, &p.DelayedMessages, &p.SourceDelayMS); err != nil {
			rows.Close()
			return out, err
		}
		out.Chat = append(out.Chat, p)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return out, err
	}
	rows.Close()

	rows, err = s.reader().Query(ctx, `SELECT ts, total FROM follower_samples
		WHERE channel_id = $1 AND ts BETWEEN $2 AND $3 ORDER BY ts`, r.ChannelID, from, to)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var p FollowerPoint
		if err := rows.Scan(&p.TS, &p.Total); err != nil {
			rows.Close()
			return out, err
		}
		out.Followers = append(out.Followers, p)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return out, err
	}
	rows.Close()

	rows, err = s.reader().Query(ctx, `
		(SELECT DISTINCT ON(kind) ts, kind, detail FROM channel_events WHERE channel_id = $1 AND kind IN ('chat_mode','chat_settings','shared_chat') AND ts < $2
		 ORDER BY kind,ts DESC)
  UNION ALL
  (SELECT ts,kind,detail FROM channel_events WHERE channel_id=$1 AND kind='distribution_context' AND ts<$2 AND (detail->>'until')::timestamptz>$2)
		UNION ALL
		(SELECT ts, kind, detail FROM channel_events WHERE channel_id = $1 AND ts BETWEEN $2 AND $3)
		ORDER BY ts`, r.ChannelID, from, to.Add(time.Minute))
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var p EventPoint
		var raw []byte
		if err := rows.Scan(&p.TS, &p.Kind, &raw); err != nil {
			return out, err
		}
		_ = json.Unmarshal(raw, &p.Detail)
		out.Events = append(out.Events, p)
	}
	return out, rows.Err()
}

// AccountStats keeps all observed authors in the denominator. Unavailability
// describes a lookup, never the reason an account was omitted.
type AccountStats struct {
	Total         int  `json:"total"`
	Resolved      int  `json:"resolved"`
	New           int  `json:"new"`
	Unavailable   int  `json:"unavailable"`
	Pending       int  `json:"pending"`
	CoverageKnown bool `json:"coverage_known"`
}

func (a AccountStats) Coverage() float64 {
	if a.Total == 0 || !a.CoverageKnown {
		return 0
	}
	return float64(a.Resolved) / float64(a.Total)
}

func (s *Store) ChatterAccounts(ctx context.Context, streamID int64, startedAt, endedAt time.Time, newWithin time.Duration) (a AccountStats, err error) {
	a.CoverageKnown = true
	err = s.reader().QueryRow(ctx, `SELECT count(*),count(*) FILTER(WHERE u.created_at IS NOT NULL),
 count(*) FILTER(WHERE u.created_at>$2 AND u.created_at<=$3 AND c.utility_messages<c.messages),count(*) FILTER(WHERE u.missing),count(*) FILTER(WHERE u.id IS NULL)
 FROM stream_chatters c LEFT JOIN twitch_users u ON u.id=c.user_id WHERE c.stream_id=$1`, streamID, startedAt.Add(-newWithin), endedAt).Scan(&a.Total, &a.Resolved, &a.New, &a.Unavailable, &a.Pending)
	if err != nil || a.Total > 0 {
		return
	}
	err = s.reader().QueryRow(ctx, `SELECT total,coalesce(resolved,0),new_accounts,missing,coverage_known,coalesce(pending,0) FROM stream_chatter_summary WHERE stream_id=$1`, streamID).Scan(&a.Total, &a.Resolved, &a.New, &a.Unavailable, &a.CoverageKnown, &a.Pending)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}

	return
}

// PeerMetricVersion changes when paired-minute eligibility or ownership changes.
const PeerMetricVersion = 2

type PeerStat struct {
	MetricVersion       int `json:"MetricVersion,omitempty"`
	StreamID, ChannelID int64
	StartedAt, EndedAt  time.Time
	Language            string
	GameID              string // category with the most viewer minutes
	GameName            string
	MedianViewers       float64
	ChattersPerK        float64
}

// ChatPeerStats returns per-stream median viewers and median chatters per
// 1000 viewers over the recent window, for the engagement baseline.
func (s *Store) ChatPeerStats(ctx context.Context, since, before time.Time, exclude int64) ([]PeerStat, error) {
	rows, err := s.reader().Query(ctx, `
 SELECT DISTINCT ON(s.channel_id) s.id,s.channel_id,s.started_at,s.last_seen_at,
 p.language,p.game_id,p.game_name,p.median_viewers,p.chatters_per_k,p.metric_version
 FROM stream_peer_metrics p JOIN streams s ON s.id=p.stream_id
 WHERE p.metric_version=$4 AND s.channel_id<>$3 AND s.ended_at>$1 AND s.ended_at<$2
 AND p.source_last_seen=s.last_seen_at
 ORDER BY s.channel_id,s.last_seen_at DESC,s.id DESC`, since, before, exclude, PeerMetricVersion)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []PeerStat
	for rows.Next() {
		var p PeerStat
		if err := rows.Scan(&p.StreamID, &p.ChannelID, &p.StartedAt, &p.EndedAt, &p.Language, &p.GameID, &p.GameName, &p.MedianViewers, &p.ChattersPerK, &p.MetricVersion); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

type Score struct {
	StreamID       int64
	ChannelID      int64
	LastSeenAt     time.Time // the stream's last_seen_at when it was loaded
	Version        int
	Minutes        int
	Quotient       float64
	Confidence     float64
	Final          bool
	Components     any
	Evidence       any
	SnapshotInput  any
	SnapshotOutput any
	ObservedAt     time.Time
	Peer           *PeerStat
	Behavior       map[string]float64
}

// ErrStaleScore leaves a stream pending when new context invalidates its input.
var ErrStaleScore = errors.New("score input predates new distribution context")

// SaveScore commits complete inline replay input with its current score and caches.
func (s *Store) SaveScore(ctx context.Context, sc Score) error {
	_, err := s.saveScore(ctx, sc, nil)
	return err
}

func (s *Store) saveScore(ctx context.Context, sc Score, replay *ReplayWrite) (ReplayWriteStats, error) {
	var stats ReplayWriteStats
	comp, err := json.Marshal(sc.Components)
	if err != nil {
		return ReplayWriteStats{}, err
	}
	evidence, err := json.Marshal(sc.Evidence)
	if err != nil {
		return ReplayWriteStats{}, err
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return ReplayWriteStats{}, err
	}
	defer tx.Rollback(ctx)
	// Serialize with session changes and operator annotations before updating
	// any cached evidence. A later annotation must not lose its rescore request.
	var channelID int64
	var from, to time.Time
	if err := tx.QueryRow(ctx, `SELECT channel_id,started_at,last_seen_at FROM streams WHERE id=$1 FOR UPDATE`, sc.StreamID).Scan(&channelID, &from, &to); err != nil {
		return ReplayWriteStats{}, err
	}
	if !sc.ObservedAt.IsZero() {
		var newerContext bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM channel_events
		 WHERE stream_id=$1 AND kind='distribution_context' AND (detail->>'recorded_at')::timestamptz>$2
		 AND channel_id=$3 AND ts BETWEEN $4 AND $5)`, sc.StreamID, sc.ObservedAt, channelID, from, to.Add(time.Minute)).Scan(&newerContext); err != nil {
			return ReplayWriteStats{}, err
		}
		if newerContext {
			return ReplayWriteStats{}, ErrStaleScore
		}
	}
	if sc.Behavior != nil {
		raw, err := json.Marshal(sc.Behavior)
		if err != nil {
			return ReplayWriteStats{}, err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO stream_behavior_metrics(stream_id,source_last_seen,metrics) VALUES($1,$2,$3) ON CONFLICT(stream_id) DO UPDATE SET source_last_seen=$2,metrics=$3`, sc.StreamID, sc.LastSeenAt, raw); err != nil {
			return ReplayWriteStats{}, err
		}
	}
	if sc.Peer != nil {
		p := sc.Peer
		if _, err := tx.Exec(ctx, `INSERT INTO stream_peer_metrics(stream_id,metric_version,source_last_seen,language,game_id,game_name,median_viewers,chatters_per_k)
 VALUES($1,$8,$2,$3,$4,$5,$6,$7) ON CONFLICT(stream_id) DO UPDATE SET metric_version=$8,source_last_seen=$2,language=$3,game_id=$4,game_name=$5,median_viewers=$6,chatters_per_k=$7`, sc.StreamID, sc.LastSeenAt, p.Language, p.GameID, p.GameName, p.MedianViewers, p.ChattersPerK, PeerMetricVersion); err != nil {
			return ReplayWriteStats{}, err
		}
	} else {
		if _, err := tx.Exec(ctx, `DELETE FROM stream_peer_metrics WHERE stream_id=$1`, sc.StreamID); err != nil {
			return ReplayWriteStats{}, err
		}
	}
	if sc.SnapshotInput != nil {
		stats, err = writeReplay(ctx, tx, sc, replay)
		if err != nil {
			return ReplayWriteStats{}, err
		}
	}
	if sc.Final {
		// The stream may have reopened (or received new samples) since it was
		// loaded; then this score is only provisional.
		tag, err := tx.Exec(ctx, `UPDATE streams SET scored_at = now()
			WHERE id = $1 AND ended_at IS NOT NULL AND last_seen_at = $2`, sc.StreamID, sc.LastSeenAt)
		if err != nil {
			return ReplayWriteStats{}, err
		}
		sc.Final = tag.RowsAffected() == 1
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO stream_scores (stream_id, channel_id, scored_at, version, minutes, quotient, confidence, components, final,evidence)
		VALUES ($1, $2, now(), $3, $4, $5, $6, $7, $8,$9)
		ON CONFLICT (stream_id) DO UPDATE SET scored_at = now(), version = $3, minutes = $4, quotient = $5,
			confidence = $6, components = $7, final = $8,evidence=$9`,
		sc.StreamID, sc.ChannelID, sc.Version, sc.Minutes, sc.Quotient, sc.Confidence, comp, sc.Final, evidence); err != nil {
		return ReplayWriteStats{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ReplayWriteStats{}, err
	}
	return stats, nil
}

// MinStreamConfidence is the least confidence a stream score needs to count
// towards its channel's quotient. Below it the scorer reports insufficient
// evidence, and such streams (cold-tier polling, very short streams) must not
// push well-observed ones out of the window.
const MinStreamConfidence = 0.1

// UpdateChannelQuotient recomputes a channel's quotient from its last ten
// stream scores that reach MinStreamConfidence, weighting each by confidence
// and recency. A live stream's provisional score counts as the most recent.
// quotient_coverage is the recency-weighted mean confidence of those streams:
// the share of detector weight that was evaluated. Migration 010 holds a copy
// of this aggregate for its one-time recompute.
func (s *Store) UpdateChannelQuotient(ctx context.Context, channelID int64) error {
	_, err := s.Pool.Exec(ctx, `
		WITH recent AS (
			SELECT quotient, confidence, row_number() OVER (ORDER BY s.started_at DESC) - 1 AS i
			FROM stream_scores sc JOIN streams s ON s.id = sc.stream_id
			WHERE sc.channel_id = $1 AND sc.confidence >= $2
			ORDER BY s.started_at DESC LIMIT 10
		), agg AS (
			SELECT sum(quotient * confidence * power(0.85, i)) AS num,
			       sum(confidence * power(0.85, i)) AS den,
			       sum(confidence) AS conf,
			       sum(power(0.85, i)) AS weight
			FROM recent
		)
		UPDATE channels SET
			-- The prior acts like half a full-confidence stream scoring 0, so a
			-- channel seen once at low confidence cannot top the leaderboard.
			quotient = CASE WHEN agg.den > 0 THEN agg.num / (agg.den + 0.5) END,
			quotient_confidence = LEAST(1, coalesce(agg.conf, 0) / 3),
			quotient_coverage = agg.den / agg.weight,
			quotient_updated_at = now()
		FROM agg WHERE channels.id = $1`, channelID, MinStreamConfidence)
	return err
}

// ApplyTiers demotes channels that have stayed out of the top list for a week
// and repeatedly scored low, and restores cold channels whose quotient rose.
// Cold channels have no chat, so their quotient rarely rises: each one is also
// restored once restoreAfter has passed since its demotion, and it cannot be
// demoted again until a stream that started after the restore has a final score
// that counts towards its quotient.
func (s *Store) ApplyTiers(ctx context.Context, lowQuotient, restoreQuotient float64, restoreAfter time.Duration) (demoted, restored int64, err error) {
	tag, err := s.Pool.Exec(ctx, `
		UPDATE channels c SET tier = 'cold', cold_changed_at = now()
		WHERE tier = 'tracked' AND last_top_at < now() - interval '7 days'
		  AND quotient < $1 AND quotient_confidence >= 0.5
		  AND (SELECT count(*) FROM stream_scores sc WHERE sc.channel_id = c.id AND sc.final) >= 5
		  AND (c.cold_changed_at IS NULL OR EXISTS (
			SELECT 1 FROM streams st JOIN stream_scores sc ON sc.stream_id = st.id AND sc.final AND sc.confidence >= $2
			WHERE st.channel_id = c.id AND st.started_at > c.cold_changed_at))`, lowQuotient, MinStreamConfidence)
	if err != nil {
		return 0, 0, err
	}
	demoted = tag.RowsAffected()
	tag, err = s.Pool.Exec(ctx, `
		UPDATE channels SET tier = 'tracked', cold_changed_at = now()
		WHERE tier = 'cold' AND (quotient >= $1 OR cold_changed_at IS NULL OR cold_changed_at < now() - make_interval(secs => $2))`,
		restoreQuotient, restoreAfter.Seconds())
	if err != nil {
		return demoted, 0, err
	}
	return demoted, tag.RowsAffected(), nil
}

type Onset struct {
	TS  time.Time
	Rel float64
}

// ReplaceOnsets stores a stream's spike onsets, replacing earlier ones.
func (s *Store) ReplaceOnsets(ctx context.Context, streamID, channelID int64, onsets []Onset, version int) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `DELETE FROM spike_onsets WHERE stream_id = $1`, streamID); err != nil {
		return err
	}
	if len(onsets) > 0 {
		ts := make([]time.Time, len(onsets))
		rel := make([]float32, len(onsets))
		for i, o := range onsets {
			ts[i], rel[i] = o.TS, float32(o.Rel)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO spike_onsets (stream_id, channel_id, ts, rel,version)
			SELECT $1, $2, ts, rel,$5 FROM unnest($3::timestamptz[], $4::real[]) AS u(ts, rel)
			ON CONFLICT DO NOTHING`, streamID, channelID, ts, rel, version); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

type PartnerOnsets struct {
	ChannelID      int64
	Login          string
	OverlapMinutes int
	Onsets         []time.Time
}

// PartnerOnsets returns, for every other channel live during [from, to], its
// spike onsets in that window and how many minutes its streams overlapped.
func (s *Store) PartnerOnsets(ctx context.Context, channelID int64, from, to time.Time, version int) ([]PartnerOnsets, error) {
	rows, err := s.reader().Query(ctx, `
		WITH overlap AS (
			SELECT s.channel_id,
			       sum(extract(epoch FROM LEAST(s.last_seen_at, $3) - GREATEST(s.first_seen_at, $2)) / 60)::int AS minutes
			FROM streams s
			WHERE s.channel_id <> $1 AND s.first_seen_at < $3 AND s.last_seen_at > $2
			GROUP BY s.channel_id
		)
		SELECT o.channel_id, c.login, o.minutes,
		       coalesce((SELECT array_agg(so.ts ORDER BY so.ts) FROM spike_onsets so
		                 WHERE so.channel_id = o.channel_id AND so.version=$4 AND so.ts BETWEEN $2 AND $3), '{}')
		FROM overlap o JOIN channels c ON c.id = o.channel_id
		WHERE o.minutes > 0`, channelID, from, to, version)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []PartnerOnsets
	for rows.Next() {
		var p PartnerOnsets
		if err := rows.Scan(&p.ChannelID, &p.Login, &p.OverlapMinutes, &p.Onsets); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Store) StreamRef(ctx context.Context, id int64) (StreamRef, error) {
	rs, err := s.streamRefs(ctx, `SELECT id,channel_id,coalesce(language,''),started_at,first_seen_at,last_seen_at,ended_at IS NOT NULL FROM streams WHERE id=$1`, id)
	if err != nil {
		return StreamRef{}, err
	}
	if len(rs) != 1 {
		return StreamRef{}, pgx.ErrNoRows
	}
	return rs[0], nil
}
