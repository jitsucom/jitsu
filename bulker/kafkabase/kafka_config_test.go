package kafkabase

import "testing"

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
