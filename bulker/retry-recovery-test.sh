#!/bin/sh
set -eu
cd "$(dirname "$0")"

broker="bulker-retry-recovery-$$"
trap 'docker rm -f "$broker" >/dev/null 2>&1 || true' EXIT
trap 'exit 1' INT TERM
docker run --detach --rm --name "$broker" -p 127.0.0.1:29092:29092 \
  -e KAFKA_NODE_ID=1 \
  -e KAFKA_PROCESS_ROLES=broker,controller \
  -e KAFKA_LISTENERS=PLAINTEXT://:29092,CONTROLLER://:9093 \
  -e KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://127.0.0.1:29092 \
  -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER \
  -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT \
  -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@127.0.0.1:9093 \
  -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
  -e KAFKA_OFFSETS_TOPIC_NUM_PARTITIONS=1 \
  -e KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1 \
  -e KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1 \
  -e KAFKA_TRANSACTION_STATE_LOG_NUM_PARTITIONS=1 \
  -e KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 \
  -e KAFKA_GROUP_MIN_SESSION_TIMEOUT_MS=2000 apache/kafka:4.2.0 >/dev/null

attempt=0
until docker logs "$broker" 2>&1 | grep -q 'Kafka Server started'; do
  attempt=$((attempt + 1))
  if [ "$attempt" -eq 30 ]; then
    docker logs --tail 35 "$broker" >&2
    exit 1
  fi
  sleep 1
done

BULKER_LOCAL_KAFKA_TEST=1 go test ./bulkerapp/app -run '^TestRetryRecoveryKafka$' -count=1 -v -timeout=90s
