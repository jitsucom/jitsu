package main

import (
	"os"
	"strings"

	"github.com/jitsucom/bulker/eventslog"
	"github.com/jitsucom/bulker/jitsubase/appbase"
	"github.com/jitsucom/bulker/jitsubase/utils"
	"github.com/jitsucom/bulker/kafkabase"
	"github.com/spf13/viper"
)

type Config struct {
	// # BASE CONFIG - base setting for jitsu apps
	appbase.Config `mapstructure:",squash"`
	// # KAFKA CONFIG - base kafka setting
	kafkabase.KafkaConfig `mapstructure:",squash"`
	// # EVENTS LOG CONFIG - settings for events log
	eventslog.EventsLogConfig `mapstructure:",squash"`

	// # REPOSITORY CONFIG - settings for loading streams from repository
	RepositoryConfig `mapstructure:",squash"`

	// data domain for ingest endpoint. Required for using 'slug' to identify Stream. e.g. in ingest URL like `http://{slug}.{DATA_DOMAIN}/`
	DataDomain string `mapstructure:"DATA_DOMAIN"`
	// alternative to DataDomain. data domain will be extracted from this url
	PublicURL string `mapstructure:"PUBLIC_URL"`

	// For ingest endpoint only
	GlobalHashSecret string `mapstructure:"GLOBAL_HASH_SECRET" default:"dea42a58-acf4-45af-85bb-e77e94bd5025"`
	// For ingest endpoint only
	GlobalHashSecrets []string

	// URL to fetch p.js javascript code from
	ScriptOrigin string `mapstructure:"SCRIPT_ORIGIN" default:"https://cdn.jsdelivr.net/npm/@jitsu/js@latest/dist/web/p.js.txt"`

	//Cache dir for repository and javascript data
	CacheDir string `mapstructure:"CACHE_DIR"`

	// Independent producer budgets. Byte limits are uncompressed payload KiB;
	// native clients, message metadata and Go buffers consume additional memory.
	ProducerQueueSizeKB          int `mapstructure:"PRODUCER_QUEUE_SIZE_KB" default:"1048576"`
	BackupProducerQueueSize      int `mapstructure:"BACKUP_PRODUCER_QUEUE_SIZE" default:"100000"`
	BackupProducerQueueSizeKB    int `mapstructure:"BACKUP_PRODUCER_QUEUE_SIZE_KB" default:"262144"`
	TelemetryProducerQueueSize   int `mapstructure:"TELEMETRY_PRODUCER_QUEUE_SIZE" default:"10000"`
	TelemetryProducerQueueSizeKB int `mapstructure:"TELEMETRY_PRODUCER_QUEUE_SIZE_KB" default:"32768"`

	BackupShadowWorkspace string `mapstructure:"BACKUP_SHADOW_WORKSPACE"`
	BackupShadowURL       string `mapstructure:"BACKUP_SHADOW_URL"`
	BackupShadowToken     string `mapstructure:"BACKUP_SHADOW_TOKEN"`

	BackupLogDir         string `mapstructure:"BACKUP_LOG_DIR"`
	BackupLogTTL         int    `mapstructure:"BACKUP_LOG_TTL_DAYS" default:"7"`
	BackupLogRotateHours int    `mapstructure:"BACKUP_LOG_ROTATE_HOURS" default:"24"`
	BackupLogMaxSizeMb   int    `mapstructure:"BACKUP_LOG_MAX_SIZE_MB" default:"100"`

	// # EVENTS REDIS LOGGING

	RedisURL         string `mapstructure:"REDIS_URL"`
	RedisTLSCA       string `mapstructure:"REDIS_TLS_CA"`
	EventsLogMaxSize int    `mapstructure:"EVENTS_LOG_MAX_SIZE" default:"1000"`

	RotorAuthKey               string `mapstructure:"ROTOR_AUTH_KEY"`
	FunctionsServerPrivateKey  string `mapstructure:"FUNCTIONS_SERVER_PRIVATE_KEY"`
	FunctionsServerURLTemplate string `mapstructure:"FUNCTIONS_SERVER_URL_TEMPLATE" default:"http://fs-${workspaceId}:3456"`
	DefaultFunctionsClass      string `mapstructure:"DEFAULT_FUNCTIONS_CLASS" default:"free"`
	DeviceFunctionsTimeoutMs   int    `mapstructure:"DEVICE_FUNCTIONS_TIMEOUT_MS" default:"200"`

	MetricsPort int `mapstructure:"METRICS_PORT" default:"9091"`

	// Destination id of the special "metrics" bulker destination that owns the
	// `metrics` and `active_incoming` Kafka batch topics. The synchronous
	// function-server paths (/api/funcs/:conId and processSyncDestination) produce
	// billing + connection metrics to those topics. Empty disables the emission.
	MetricsDestinationId string `mapstructure:"METRICS_DESTINATION_ID" default:"metrics"`

	MaxIngestPayloadSize int `mapstructure:"MAX_INGEST_PAYLOAD_SIZE" default:"1000000"`

	// When a stream is fully throttled (quota block), reject the event with an
	// HTTP 402 (default true — the pre-JITSU-88 behavior, visible to the client
	// and its monitoring). Set false for a silent block: the event is accepted
	// (HTTP 200) and preserved in backup but not delivered to destinations —
	// invisible to the client.
	ErrorOnThrottle bool `mapstructure:"ERROR_ON_THROTTLE" default:"true"`

	// Must match Rotor's group when weighted partition selection is enabled.
	KafkaConsumerGroupID                  string `mapstructure:"KAFKA_CONSUMER_GROUP_ID" default:"rotor"`
	WeightedPartitionSelectorLagThreshold int64  `mapstructure:"WEIGHTED_PARTITION_SELECTOR_LAG_THRESHOLD" default:"0"`
	// # GRACEFUL SHUTDOWN
	//Timeout that give running batch tasks time to finish during shutdown.
	ShutdownTimeoutSec int `mapstructure:"SHUTDOWN_TIMEOUT_SEC" default:"10"`
	//Extra delay may be needed. E.g. for metric scrapper to scrape final metrics. So http server will stay active for an extra period.
	ShutdownExtraDelay int `mapstructure:"SHUTDOWN_EXTRA_DELAY_SEC" default:"5"`
}

func (ac *Config) weightedPartitionSelectorEnabled() bool {
	// Rotor expands $random locally, so ingest cannot know which offsets to read.
	return ac.WeightedPartitionSelectorLagThreshold > 0 && ac.KafkaConsumerGroupID != "" && !strings.Contains(ac.KafkaConsumerGroupID, "$random")
}

func init() {
	viper.SetDefault("HTTP_PORT", utils.NvlString(os.Getenv("PORT"), "3049"))
}

// CheckAuthConfig overrides the check of appbase.Config, which makes a service refuse to start without auth tokens. The only routes of ingest that need
// a token are /debug/pprof*; every event route is in the no-auth list of the router. A missing token (a lost secret key, a typo) must not stop the
// ingestion of events when pods recycle or scale up. Ingest starts, the router answers 401 on the routes that need a token, logs an error and the
// metric bulkerapp_ingest_auth_misconfigured is 1 (see recordAuthState).
func (ac *Config) CheckAuthConfig() error {
	return nil
}

func (ac *Config) PostInit(settings *appbase.AppSettings) error {
	err := ac.Config.PostInit(settings)
	if err != nil {
		return err
	}
	ac.GlobalHashSecrets = strings.Split(ac.GlobalHashSecret, ",")
	return nil
}
