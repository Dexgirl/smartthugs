#!/bin/sh
# Runs the three SmartThugs processes in one container: agent, API and website.
# If any of them stops, the container stops (Docker restarts it).
npx tsx src/agent.ts &
npx tsx src/api.ts &
npx tsx src/dashboard.ts &
wait -n 2>/dev/null || wait
exit 1
