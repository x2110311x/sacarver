#!/bin/bash
set -euo pipefail

export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

echo "========================================"
echo "Docker Cleanup started at $(date -u '+%Y-%m-%d %H:%M:%S UTC')"
echo "========================================"

echo "--- Disk usage before cleanup ---"
df -h /

echo "--- Pruning Docker build cache ---"
docker builder prune -af

echo "--- Pruning dangling Docker images ---"
docker image prune -f

echo "--- Pruning unused Docker images older than 7 days ---"
docker image prune -af --filter "until=168h"

echo "--- Disk usage after cleanup ---"
df -h /
docker system df

echo "Docker Cleanup finished at $(date -u '+%Y-%m-%d %H:%M:%S UTC')"
echo ""

