# Research implementation

Branch: `feat/research-informed-scoring`. Source: [Twitch bot detection research](../reports/Twitch%20bot%20detection%20research.md).

The quotient remains an uncalibrated anomaly index. It does not estimate fake audience share or responsibility. Viewer, chat and follow evidence are reported separately.

## Work and acceptance

- [x] Account lifecycle: bounded omission retries, refreshes, immutable creation dates, historical observations, complete denominators and retention summaries. An omitted user is unavailable, never presumed suspended.
- [x] Collection: bounded message-ID deduplication, source-time delay accounting, explicit whole-minute health, command/utility/badge counts and compact per-author active-minute/gap summaries. No raw text or cross-minute text hashes retained.
- [x] Context: app-token chat settings and Shared Chat polling, episode restrictions, collaboration exclusions and expiring manual distribution context in replay annotations. Unknown referrals, Drops and ads stay unknown.
- [x] Scoring: conservative shared-cause grouping, separate mechanism summaries, explicit insufficient evidence, observed coverage, no interpolation across missing polls, interval-based follower changes, raw matched engagement, past-only target-excluded channel-balanced peers.
- [x] Research features: account cohorts, author message/activity distributions and degree-aware overlap diagnostics saved without new scoring weights.
- [x] Replay/evaluation: immutable versioned score snapshots with exact inputs and provenance; offline replay and ablations; blinded review packets, reviewer/adjudication labels, grouped forward-time splits, precision/recall/PR, review workload, subgroup reports, grouped uncertainty and calibration diagnostics. No claim of real-world validation without real labels.
- [x] Verification: regression tests for each correction, database migration/integration checks when available, full Go tests/vet/race, dashboard syntax and behavior checks, documented rollout/rollback and remaining empirical work.

## External evidence still needed

Reviewed contemporary episodes and a later held-out period are needed to establish accuracy or fit a probability model. Platform-private viewer sessions/IP/device/referral data are unavailable. Broadcaster-authorized ad/referral evidence and consented raw-chat corpora are not collected by this branch. Synthetic fixtures establish software behavior only.

## Validation log

Completed on the new branch. No production deployment performed.

- Full `go test ./...`, including tests against an isolated TimescaleDB/PostgreSQL 17 server: passed.
- `go test -race ./...` with the integration database enabled: passed.
- `go vet ./...` and syntax checks for app.js, kit.js and viz.js: passed.
- Fresh-database migrations, repeated migration application, account retry/retention, private API grants, idempotent chat writes, sourced context, snapshot collision handling and repeatable reads: passed.
- End-to-end scoring persisted a version 9 packet, replayed it exactly, then retained that result after later database observations changed.
- Collaborative-browser stream view and API endpoint checks: passed; no invalid SVG coordinates or console errors observed.
- Read-only live Twitch preflight: app-token stream/settings/Shared Chat requests succeeded; anonymous IRC received ROOMSTATE and messages. No raw text persisted.

The workstation's inherited GOROOT points one directory above Homebrew's libexec. Checks used command-local `GOROOT=/opt/homebrew/opt/go/libexec`; host configuration was not changed. Test database/container and temporary UI harness are removed at handoff.

The research CLI supports whole observed-stream episode labels. Finer account-cohort episodes cannot be reconstructed from existing per-stream summaries. Circular-shift and cohort comparisons remain diagnostics rather than newly weighted detectors. Isotonic calibration is an offline candidate with independent-test checks; no model is promoted to live scoring without reviewed evidence.

## Evaluation round 1

Frozen 2026-11-13 at 04:03 UTC from scorer version 11 (collector source `5308959`), with the research tool at main `1565742`. The case files are private and stay outside the repository. This section records the method only.

- **Eligible streams.** Ended streams whose first sighting and latest evidence fall inside a single period. Latest evidence is the later of the last sighting and the final snapshot. Streams that started before November 10 were rescored on or after November 9. Their evidence time is the rescoring time, which breaks date-ordered splits, so they are excluded.
- **Periods.** Development runs 2026-11-10 08:00 to 11-11 08:00 UTC; validation runs 11-11 08:00 to 11-12 08:00. On November 11, 08:00 UTC was when the fewest streams were live. Even so, 686 of 7,631 streams (9%) crossed a boundary and were excluded, so long streams are underrepresented.
- **Channel partition.** A seeded hash assigns each channel to one of the four splits, so no channel can appear in two.
- **Sample.** 30 channels per split, drawn at random from that split's eligible channels (750 for development, 739 for validation), then one eligible stream per channel. Each case records its inclusion probability. Four owner-nominated channels with an eligible stream were added to development as challenge cases. The fifth had none.
- **Exports.** All 582 stored snapshots of the 64 selected streams, so the persistence study does not depend on database retention.
- **Reviews.** Two model reviewers from different providers labelled every case independently. They worked from the blinded packets, public Twitch metadata and the web, and could not watch VODs. Their labels rest mostly on the same observations the detector uses, so they are a careful second reading, not independent ground truth. Agreement (Cohen's kappa) was 0.86 for chat and follows and 0.34 for audience. Every audience disagreement was one step apart, such as ordinary against indeterminate.
- **Results at threshold 0.3.** The reviewers agreed on two audience positives and one follow positive, so these are individual cases, not accuracy estimates. The follower-burst detector caught the follow positive. The audience mechanism scored both audience positives below the threshold. Its highest audience scores went to two streams with very quiet chat that the reviewers did not find suspicious. One chat alert was on a stream both reviewers called ordinary. The four control streams got no alerts, and both reviewers called them ordinary on every target.
- **Not done yet.** Calibration and test cases, which will come from later periods; the test set is drawn after the thresholds are frozen. Independently documented positive incidents, which are needed to measure missed detections. Human review of the agreed positives and the disagreements.

## Owner-nominated controls follow-up

Added a versioned creator roster with verified public Twitch IDs, unresolved-handle tracking, and a `control-cases` command. Nominations produce unreviewed challenge cases and cannot change a score or supply a class label. Nomination metadata is excluded from blinded packets. Regression tests cover those boundaries.

## Scoring assessment after 46 days

Checked 2026-12-02 against the live database: 177,232 ended streams on 10,798 channels, started 2026-10-17 to 2026-12-02. Every final score is version 12, because the v12 release rescored history. Alerts use threshold 0.3 on mechanism evidence. "Well observed" means viewer readings for at least 90% of the stream's minutes and healthy chat for at least 80%; 118,086 streams meet that. These are descriptive counts, not accuracy: the only labels are the 72 reviewed development cases.

### Coverage is shrinking because cold channels never come back

Evidence availability falls week by week. From the week of October 19 to the week of November 30, chat evidence fell from 82% of streams to 41%, audience evidence from 91% to 59%, and median confidence from 0.54 to 0.09.

The cause is the tiering. A tracked channel goes cold when it has been out of the top list for 7 days and its channel quotient is below 15 at confidence 0.5 or more. Cold channels lose chat collection and drop to viewer and follower polls every 10 minutes. 3,854 channels are cold, and their share of streams keeps rising. In the week of November 30 only 9% of their streams had healthy chat and their median confidence was 0.03. Hot and tracked channels kept full coverage.

A cold channel can return only when its channel quotient reaches 30. Without chat, a stream has audience and follow evidence at most. Audience alone is capped at 30, and follow alerts are rare. The channel quotient is a shrunk average of recent stream quotients, so it stays below 30. In practice the door is one-way: the collector logs show 332 demotions and no restorations in the last 8 days.

This removes likely positives from view. About half of the flat-ceiling challenge channels and a third of the channels with agreed positives in round 1 are now cold. Since v12 went live, those cold channels had almost no audience alerts. The same sets still tracked kept alerting on roughly half their streams. Before demotion, the cold channels alerted at about the same rate as tracked channels. A low channel quotient therefore says little about whether a channel is clean.

### Three broad detectors produce almost every alert

On well-observed streams, 7.5% had an audience alert, 5.0% a chat alert and 0.13% a follow alert.

| Detector | Weight | Streams it alerts on |
|---|---|---|
| `shared_accounts` (chat) | 0.4 | 4.90% |
| `spike_chat_lift` (audience) | 0.5 | 4.19% |
| `chat_engagement` (audience) | 0.5 | 3.16% |
| `chatter_accounts` (chat) | 0.4 | 0.24% |
| `unexplained_jumps` (audience) | 0.3 | 0.18% |
| `follow_bursts` (follows) | 0.3 | 0.11% |
| `periodic_spikes` (audience) | 0.6 | 0.07% |
| `viewer_plateau` (audience) | 0.6 | 0.04% |
| `synchronized_spikes`, `follower_purge` | | 0.02% or less |

`spike_follow_lift`, `chat_repetition` and `start_ramp` cannot reach 0.3 at their weights. The three broad detectors saturate: each sits at full strength on about 5% of the streams where it is available. Two of them measure quiet chat, which matches round 1, where the highest audience scores went to quiet streams that reviewers did not find suspicious.

`shared_accounts` is above zero on 29% of streams and behaves like a property of a channel's community, not of an episode. When a stream had a chat alert, the channel's next stream had one 74% of the time, against 2% after a stream without. 452 channels with at least five well-observed streams alerted on at least half of them; `shared_accounts` alone alerted on half of those channels' streams. Chat alert rates also follow communities: German 11.7%, Minecraft 20%, Fortnite 22% and IRL 14%, against 0.2% for Japanese and Chinese.

Audience alerts are highest for streams with a median of 200 to 500 viewers (13.8%, against 5 to 8% for other sizes) and in some games: Deadlock 15% and World of Warcraft 12%. Reviews have not established whether these are manipulation or a weakness in the baselines.

### The quotient piles up at the single-family cap

A single evidence family contributes at most 30. 8.6% of well-observed streams score exactly 30 and only 4.6% score above it. The quotient cannot rank most flagged streams against each other, so read the mechanism evidence instead.

### `viewer_plateau` since release

It alerted on 47 streams from 30 channels across the whole period. Of the channels where it alerted, 13 are now cold. Between November 19 and 22 it fired on about 90 streams, at most one per channel each day, with holds that mostly started between 18:00 and 00:00 UTC, and it has barely fired since. That pattern looks like a change in how Twitch reported counts or a collection problem rather than a campaign. It has not been explained. A check that discounts holds shared by many unrelated channels at the same time would guard against it.

### What follows

1. Fix the tier trap before more evaluation. Either restore cold channels on a schedule, or let audience evidence alone reach the restore threshold, and keep low-confidence cold streams out of the demotion and leaderboard calculations. Until then, any period sample is biased toward channels that kept full coverage.
2. Review a sample of `shared_accounts` and `chat_engagement` alerts from the high-rate communities to decide whether they need per-language or per-category baselines, or lower weights.
3. Draw the calibration and test partitions from late-November periods once coverage is fixed, and freeze thresholds before reviewing them.
4. Find out what happened to viewer counts on November 19 to 22.
5. The follow-detector gap recorded on 2026-11-14 is unchanged: a steady bot follow rate stays invisible.

Per-stream data and the analysis scripts are private.
