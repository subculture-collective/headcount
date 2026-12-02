-- When ApplyTiers last moved the channel into or out of the cold tier.
-- Cold channels are restored after a fixed time so they get a fully
-- observed stream before they can be demoted again.
ALTER TABLE channels ADD COLUMN cold_changed_at timestamptz;
