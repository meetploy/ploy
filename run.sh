#!/bin/bash

set -e

lsof -ti:8080 | xargs kill -9

cleanup() {
  if [ -n "$pid" ]; then
  	echo
    kill -- -$pid 2>/dev/null || true
  fi
}

trap cleanup EXIT

rm -rf .open-next
cp -r builder2/.open-next .

node ./update-worker-capnp.mjs

cp index.js .open-next/

./builder/node_modules/.bin/workerd serve worker.capnp &
pid=$!

sleep 1

if ! curl http://localhost:8080/ --fail > /dev/null; then
  echo "failed"
  exit 1
fi

if ! curl http://localhost:8080/_next/static/chunks/webpack-272b44dd0cfe77c4.js --fail > /dev/null; then
  echo "failed"
  exit 1
fi
