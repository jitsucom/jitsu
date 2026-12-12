package kafkabase

import (
	"testing"
	"time"
)

func TestTopicLivenessThresholdHours(t *testing.T) {
	tests := []struct {
		name      string
		retention int
		threshold int
		want      int
	}{
		{"unset falls back to retention", 48, 0, 48},
		{"threshold is used when set", 48, 168, 168},
		{"threshold can be below retention", 96, 48, 48},
		{"negative falls back to retention", 48, -1, 48},
		{"largest value that fits is kept", 48, maxTopicLivenessThresholdHours, maxTopicLivenessThresholdHours},
		{"one hour more is capped", 48, maxTopicLivenessThresholdHours + 1, maxTopicLivenessThresholdHours},
		{"huge value is capped", 48, 10000000, maxTopicLivenessThresholdHours},
		{"huge retention without a threshold is capped", 10000000, 0, maxTopicLivenessThresholdHours},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c := &KafkaConfig{KafkaTopicRetentionHours: tt.retention, KafkaTopicLivenessThresholdHours: tt.threshold}
			if got := c.TopicLivenessThresholdHours(); got != tt.want {
				t.Fatalf("got %d, want %d", got, tt.want)
			}
		})
	}
}

// The cut-off bulker computes from the threshold must stay in the past for every value, however large.
func TestTopicLivenessCutOffStaysInThePast(t *testing.T) {
	for _, h := range []int{1, 168, maxTopicLivenessThresholdHours - 1, maxTopicLivenessThresholdHours, maxTopicLivenessThresholdHours + 1, 2562048, 10000000, int(^uint(0) >> 1)} {
		c := &KafkaConfig{KafkaTopicRetentionHours: 48, KafkaTopicLivenessThresholdHours: h}
		cutOff := time.Now().Add(-1 * time.Duration(c.TopicLivenessThresholdHours()) * time.Hour)
		if !cutOff.Before(time.Now()) {
			t.Fatalf("threshold %d h: cut-off %s is in the future", h, cutOff)
		}
	}
}
