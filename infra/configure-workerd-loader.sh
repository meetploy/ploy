#!/bin/sh
# Usage: configure-workerd-loader.sh <workerd.capnp> <workerd binary> [cache bytes]
# Limits the memory of tenant workers in the handler. Only Ploy's workerd build
# (install-workerd.sh) understands these settings, so images apply them here
# instead of in apps/handler/workerd.capnp, which local dev runs on npm workerd.
#
# - Cache: once all cached workers together exceed it (default 1 GiB), the least
#   recently used ones are unloaded and reload on their next request.
# - WORKER_MEMORY_BUDGET_BYTES (default 512 MiB): one worker that stays above it
#   is unloaded; its running requests finish. One that is above it again soon
#   after loading is kept. A warning is logged from half of it on, or of the
#   limit below without a budget.
# - WORKER_MEMORY_LIMIT_BYTES (default 1 GiB): one worker that reaches it is
#   stopped; its running requests fail. Must not be lower than the budget.
# - Process: above 1.5 times the cache, memory that was freed goes back to the
#   system in small portions. Workers hold about half the cache again in memory
#   that it does not count. No worker is unloaded for this. An hourly line gives
#   the sizes if much of the process is in nobody's account. While that is so, the
#   runtime also estimates which workers hold it (reportNativeMemory). That only
#   logs, but pauses all workers for a few milliseconds every 5 minutes, longer if
#   it collects the garbage of a worker that looks too large, at most hourly each.
# - Every 10 minutes one line has the size of each loaded worker.
#
# 0 turns a limit off. All but the cache are left out, with a message, for a
# workerd build that does not know them yet and would refuse to start.
#
# Images run this at build time for the defaults, and handler-entrypoint.sh runs
# it again at start-up to apply the pod's own values, so it replaces existing
# ones.
set -eu

config=$1
workerd=$2
cache=${3:-1073741824}
budget=${WORKER_MEMORY_BUDGET_BYTES:-536870912}
limit=${WORKER_MEMORY_LIMIT_BYTES:-1073741824}

# At most 15 digits, as the shell calculates with 64 bits, and no leading zero,
# which would make a number octal.
for bytes in "$cache" "$budget" "$limit"; do
	case "$bytes" in
		*[!0-9]* | 0?* | ????????????????*)
			echo "invalid byte count: $bytes" >&2
			exit 1
			;;
	esac
done
if [ "$limit" -ne 0 ] && [ "$limit" -lt "$budget" ]; then
	echo "WORKER_MEMORY_LIMIT_BYTES must not be lower than WORKER_MEMORY_BUDGET_BYTES" >&2
	exit 1
fi
if [ ! -r "$workerd" ]; then
	echo "workerd binary not found: $workerd" >&2
	exit 1
fi

settings="maxCachedMemoryBytes = $cache"
# workerd embeds its configuration schema, field names included.
if grep -q workerMemoryLimitBytes "$workerd"; then
	settings="$settings, workerMemoryBudgetBytes = $budget, workerMemoryLimitBytes = $limit"
else
	echo "This workerd build has no memory limit per worker"
fi
if grep -q processMemoryTargetBytes "$workerd" && grep -q workerMemoryReportSeconds "$workerd"; then
	settings="$settings, processMemoryTargetBytes = $((cache / 2 * 3)), workerMemoryReportSeconds = 600"
	settings="$settings, reportNativeMemory = true"
else
	echo "This workerd build cannot report the memory of all workers"
fi

sed -i "s/(name = \"loader\", workerLoader = ([^)]*))/(name = \"loader\", workerLoader = ($settings))/" "$config"
if ! grep -q "workerLoader = ($settings)" "$config"; then
	echo "loader binding not found in $config" >&2
	exit 1
fi
echo "Worker memory: $settings"
