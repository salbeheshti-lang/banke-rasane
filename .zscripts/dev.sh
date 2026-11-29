#!/bin/bash
# Custom dev startup script — takes priority over the default bun+db:push flow
# in /start.sh. The default flow dies on `bun run db:push` (no such script in
# package.json) which, under `set -e`, kills the subshell before `bun run dev`
# ever runs. This script skips the non-existent db:push step.
set -e
cd /home/z/my-project
bun install --frozen-lockfile 2>/dev/null || bun install

# Start the BankResaneh API service (port 3002) in the background so the
# Next.js dev server's /api/* proxy routes can authenticate and serve data.
# Uses setsid so the child survives across tool calls in the sandbox.
if ! curl -sf --max-time 3 http://127.0.0.1:3002/api/health > /dev/null 2>&1; then
  setsid bash -c 'cd /home/z/my-project/mini-services/api-service && exec bun --hot index.js' < /dev/null > /tmp/api-service.log 2>&1 &
  # Wait for the API service to come up before starting the dev server.
  for i in $(seq 1 20); do
    sleep 1
    if curl -sf --max-time 3 http://127.0.0.1:3002/api/health > /dev/null 2>&1; then
      break
    fi
  done
fi

exec bun run dev
