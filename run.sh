#!/bin/bash

pnpm dlx workerd serve worker.capnp &
pid=$!

sleep 1

if ! curl http://localhost:8080/ --fail; then
  echo "failed"
  kill $pid
  exit 1
fi

kill $pid
