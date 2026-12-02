-- The share of detector weight that was evaluated in the channel's recent
-- streams: the recency-weighted mean of their confidence. quotient_confidence
-- grows with the number of streams, so it cannot say this.
ALTER TABLE channels ADD COLUMN IF NOT EXISTS quotient_coverage real;

-- Recompute every scored channel once with the window UpdateChannelQuotient
-- uses from this release on: its ten most recent streams with confidence of
-- at least 0.1.
WITH recent AS (
	SELECT sc.channel_id, sc.quotient, sc.confidence,
	       row_number() OVER (PARTITION BY sc.channel_id ORDER BY s.started_at DESC) - 1 AS i
	FROM stream_scores sc JOIN streams s ON s.id = sc.stream_id
	WHERE sc.confidence >= 0.1
), agg AS (
	SELECT ch.channel_id,
	       sum(r.quotient * r.confidence * power(0.85, r.i)) AS num,
	       sum(r.confidence * power(0.85, r.i)) AS den,
	       sum(r.confidence) AS conf,
	       sum(power(0.85, r.i)) AS weight
	FROM (SELECT DISTINCT channel_id FROM stream_scores) ch
	LEFT JOIN recent r ON r.channel_id = ch.channel_id AND r.i < 10
	GROUP BY ch.channel_id
)
UPDATE channels SET
	quotient = CASE WHEN agg.den > 0 THEN agg.num / (agg.den + 0.5) END,
	quotient_confidence = LEAST(1, coalesce(agg.conf, 0) / 3),
	quotient_coverage = agg.den / agg.weight,
	quotient_updated_at = now()
FROM agg WHERE channels.id = agg.channel_id;
