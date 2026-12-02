package detect

import (
	"math"
	"testing"
)

// followerTotals samples a follower total every other minute, as the
// collector does for hot channels. perMinute gives the follows in each minute.
func followerTotals(n int, start float64, perMinute func(i int) float64) []float64 {
	out := make([]float64, n)
	total := start
	for i := range out {
		total += perMinute(i)
		out[i] = nan
		if i%2 == 0 {
			out[i] = math.Round(total)
		}
	}
	return out
}

func rate(perMinute float64) func(int) float64 {
	return func(int) float64 { return perMinute }
}

func TestFollowBurstsScoreOneLargeBurst(t *testing.T) {
	burst := func(i int) float64 {
		if i == 150 {
			return 1000
		}
		return 0
	}
	small := StreamData{Viewers: constant(360, 30), Followers: followerTotals(360, 2000, burst)}
	b, _ := FollowAnomalies(small)
	if b.Values["bursts"] != 1 || b.Strength != 1 {
		t.Errorf("1,000 follows in one interval on 30 viewers: strength %.2f (%v)", b.Strength, b.Values)
	}
	// The same burst is ordinary next to a large audience.
	large := StreamData{Viewers: constant(360, 20000), Followers: followerTotals(360, 2000, burst)}
	if b, _ := FollowAnomalies(large); b.Strength != 0 {
		t.Errorf("burst of 5%% of the audience scored %.2f (%v)", b.Strength, b.Values)
	}
}

func TestFollowBurstsIgnoreRestoredDrop(t *testing.T) {
	// The total falls by 1,000 and returns: nothing was gained.
	d := StreamData{Viewers: constant(360, 30), Followers: followerTotals(360, 50000, func(i int) float64 {
		switch i {
		case 100:
			return -1000
		case 150:
			return 1000
		}
		return 0
	})}
	b, _ := FollowAnomalies(d)
	if b.Values["bursts"] != 1 || b.Strength != 0 {
		t.Errorf("restored drop scored %.2f (%v)", b.Strength, b.Values)
	}
	if c := FollowRate(d); c.Strength != 0 {
		t.Errorf("restored drop gave follow rate %.2f (%v)", c.Strength, c.Values)
	}
}

func TestFollowRateSeesSteadyFollowsWithoutAnAudience(t *testing.T) {
	// Six follows a minute for six hours while five people watch.
	d := StreamData{Viewers: constant(360, 5), Followers: followerTotals(360, 300, rate(6))}
	if b, _ := FollowAnomalies(d); b.Strength != 0 {
		t.Fatalf("steady rate should stay invisible to follow_bursts, got %.2f", b.Strength)
	}
	c := FollowRate(d)
	if !c.Available || c.Strength != 1 {
		t.Errorf("steady follows on five viewers: %+v", c)
	}
	// A counter held high for the first hours does not excuse the follows
	// that keep arriving after it drops.
	v := constant(360, 2300)
	for i := 130; i < len(v); i++ {
		v[i] = 5
	}
	d.Viewers = v
	if c := FollowRate(d); c.Strength != 1 {
		t.Errorf("follows continuing after the audience left: strength %.2f (%v)", c.Strength, c.Values)
	}
}

func TestFollowRateAllowsOrdinaryGrowth(t *testing.T) {
	cases := map[string]StreamData{
		// 0.3 follows per viewer-hour on 20,000 viewers is 100 a minute.
		"large organic stream": {Viewers: constant(360, 20000), Followers: followerTotals(360, 900000, rate(100))},
		"small organic stream": {Viewers: constant(360, 40), Followers: followerTotals(360, 1500, rate(0.1))},
	}
	// A raid brings 3,000 people to a 20-viewer stream for half an hour and
	// 600 of them follow.
	raided := constant(360, 20)
	for i := 120; i < 150; i++ {
		raided[i] = 3000
	}
	cases["raid on a small stream"] = StreamData{Viewers: raided, Followers: followerTotals(360, 800, func(i int) float64 {
		if i >= 120 && i < 150 {
			return 20
		}
		return 0
	})}
	// A million-follower channel picks up 900 follows from people who are
	// not watching the 300-viewer stream.
	cases["large channel, small stream"] = StreamData{Viewers: constant(360, 300), Followers: followerTotals(360, 1000000, rate(8))}
	for name, d := range cases {
		c := FollowRate(d)
		if !c.Available || c.Strength != 0 {
			t.Errorf("%s: strength %.2f (%v)", name, c.Strength, c.Values)
		}
		if b, _ := FollowAnomalies(d); b.Strength != 0 {
			t.Errorf("%s: follow_bursts %.2f (%v)", name, b.Strength, b.Values)
		}
	}
}

func TestFollowRateNeedsObservations(t *testing.T) {
	if c := FollowRate(StreamData{Viewers: constant(360, 5), Followers: constant(360, nan)}); c.Available {
		t.Errorf("available without follower samples: %+v", c)
	}
	// Follower samples without any viewer count say nothing about the audience.
	if c := FollowRate(StreamData{Viewers: constant(360, nan), Followers: followerTotals(360, 300, rate(6))}); c.Available {
		t.Errorf("available without viewer samples: %+v", c)
	}
}

// stepStream holds low viewers, steps to high at minute at, and keeps a
// small jitter so the count looks like Helix updates.
func stepStream(n, at int, low, high float64) []float64 {
	v := make([]float64, n)
	for i := range v {
		level := low
		if i >= at {
			level = high
		}
		v[i] = math.Round(level * (1 + 0.01*float64(i%3-1)))
	}
	return v
}

func jumps(d StreamData) Component { return UnexplainedJumps(d, Prepare(d)) }

func TestUnexplainedJumpsScoreOneLargeNewLevel(t *testing.T) {
	// 60 viewers become 3,000 in the fourth hour and stay, with chat unchanged.
	d := StreamData{Viewers: stepStream(480, 200, 60, 3000), Chatters: constant(480, 5)}
	c := jumps(d)
	if c.Values["unexplained"] != 1 || c.Strength != 1 {
		t.Errorf("silent step to 50 times the audience: strength %.2f (%v)", c.Strength, c.Values)
	}
	// Tripling is within what an embed or front-page slot can do.
	d.Viewers = stepStream(480, 200, 1000, 2900)
	if c := jumps(d); c.Strength != 0 {
		t.Errorf("step to under three times the audience scored %.2f (%v)", c.Strength, c.Values)
	}
}

func TestUnexplainedJumpsNewLevelInnocentPatterns(t *testing.T) {
	base := func() StreamData {
		return StreamData{Viewers: stepStream(480, 200, 60, 3000), Chatters: constant(480, 5)}
	}
	cases := map[string]func() StreamData{
		"encoder reconnect": func() StreamData {
			// 3,000 viewers, a drop to near zero for ten minutes, then back.
			d := StreamData{Viewers: stepStream(480, 0, 3000, 3000), Chatters: constant(480, 40)}
			for i := 200; i < 210; i++ {
				d.Viewers[i] = 20
			}
			return d
		},
		"raid nearby": func() StreamData {
			d := base()
			d.Raids = []Raid{{Minute: 196, Viewers: 40}}
			return d
		},
		"category change shortly before": func() StreamData {
			// Outside the frequency term's four-minute window, inside this one.
			d := base()
			d.Changes = []int{193}
			return d
		},
		"chat grows with the audience": func() StreamData {
			d := base()
			for i := 198; i < len(d.Chatters); i++ {
				d.Chatters[i] = 150
			}
			return d
		},
		"first hour": func() StreamData {
			return StreamData{Viewers: stepStream(480, 40, 60, 3000), Chatters: constant(480, 5)}
		},
		"short-lived": func() StreamData {
			d := base()
			for i := 212; i < len(d.Viewers); i++ {
				d.Viewers[i] = 60
			}
			return d
		},
		"no chat observed": func() StreamData {
			d := base()
			d.Chatters = constant(480, nan)
			return d
		},
		"restricted chat": func() StreamData {
			d := base()
			d.RestrictedChat = true
			return d
		},
		"distribution context": func() StreamData {
			d := base()
			d.ContextMinutes = make([]bool, 480)
			for i := 190; i < 260; i++ {
				d.ContextMinutes[i] = true
			}
			return d
		},
	}
	for name, build := range cases {
		if c := jumps(build()); !c.Available || c.Strength != 0 {
			t.Errorf("%s: strength %.2f (%v)", name, c.Strength, c.Values)
		}
	}
}
