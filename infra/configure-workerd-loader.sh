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
# - HANDLER_MEMORY_TARGET_BYTES (default 0): while the process is above it, freed
#   memory goes back to the system in small portions, and an hourly line in the
#   log gives the sizes if much of the rest is unexplained. No worker is unloaded.
# - WORKER_NATIVE_MEMORY_REPORT (default 0): 1 also estimates in that case what
#   each worker holds beyond its account, and logs which ones would be unloaded if
#   that counted towards the budget. Still, no worker is unloaded.
#
# 0 turns a setting off. The last four are left out, with a message, for a workerd
# build that does not know them yet and would refuse to start.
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
target=${HANDLER_MEMORY_TARGET_BYTES:-0}
report=${WORKER_NATIVE_MEMORY_REPORT:-0}

for bytes in "$cache" "$budget" "$limit" "$target"; do
	case "$bytes" in
		*[!0-9]*)
			echo "invalid byte count: $bytes" >&2
			exit 1
			;;
	esac
done
if [ "$limit" -ne 0 ] && [ "$limit" -lt "$budget" ]; then
	echo "WORKER_MEMORY_LIMIT_BYTES must not be lower than WORKER_MEMORY_BUDGET_BYTES" >&2
	exit 1
fi
case "$report" in
	0) report=false ;;
	1) report=true ;;
	*)
		echo "WORKER_NATIVE_MEMORY_REPORT must be 0 or 1" >&2
		exit 1
		;;
esac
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
if grep -q processMemoryTargetBytes "$workerd"; then
	settings="$settings, processMemoryTargetBytes = $target"
else
	echo "This workerd build has no memory target for the process"
fi
if grep -q reportNativeMemory "$workerd"; then
	settings="$settings, reportNativeMemory = $report"
elif [ "$report" = true ]; then
	echo "This workerd build cannot estimate the native memory of workers"
fi

sed -i "s/(name = \"loader\", workerLoader = ([^)]*))/(name = \"loader\", workerLoader = ($settings))/" "$config"
if ! grep -q "workerLoader = ($settings)" "$config"; then
	echo "loader binding not found in $config" >&2
	exit 1
fi
echo "Worker memory: $settings"
