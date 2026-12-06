package score

import (
	"context"
	"errors"
	"fmt"
	"testing"
)

func TestSliceUsedUp(t *testing.T) {
	timeout := fmt.Errorf("timeout: %w", context.DeadlineExceeded)
	for _, tc := range []struct {
		name    string
		err     error
		scanned int
		want    bool
	}{
		{"slice ran out after progress", timeout, 500, true},
		{"no batch finished", timeout, 0, false},
		{"other error after progress", errors.New("connection reset"), 500, false},
		{"shutdown after progress", fmt.Errorf("x: %w", context.Canceled), 500, false},
	} {
		if got := sliceUsedUp(tc.err, tc.scanned); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}
