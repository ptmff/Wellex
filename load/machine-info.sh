#!/usr/bin/env bash
# Prints the characteristics of the machine the load test ran on (backend, PG, Redis AND the load generator).
echo "date: $(date -Iseconds)"
echo "os: $(. /etc/os-release; echo "$PRETTY_NAME"), kernel $(uname -r) $(uname -m)"
echo "cpu: $(lscpu | sed -n 's/^Model name:\s*//p' | head -1), $(nproc) vCPU"
echo "ram: $(free -h | awk '/^Mem:/{print $2" total, "$7" available at start"}')"
echo "virtualization: $(systemd-detect-virt 2>/dev/null || lscpu | sed -n 's/^Hypervisor vendor:\s*//p')"
echo "node: $(node -v)"
echo "postgres: $(PGPASSWORD=${DB_PASSWORD:-secret} psql -h localhost -p 5433 -U postgres -tAc 'select version()' | cut -d, -f1)"
echo "redis: $(redis-server --version | awk '{print $3}')"
echo "autocannon: $(node -e "console.log(require('$(dirname "$0")/node_modules/autocannon/package.json').version)")"
echo "load generator: same machine as backend/PG/Redis (loopback 127.0.0.1)"
echo "other processes on the shared machine (top by CPU):"
ps -eo pcpu,rss,comm --sort=-pcpu | head -8
