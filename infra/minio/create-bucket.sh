#!/bin/sh

# Configure mc client and wait for MinIO to be ready
until mc alias set local http://minio:9000 minioadmin minioadmin 2>/dev/null; do
  echo "Waiting for MinIO to be ready..."
  sleep 2
done

echo "MinIO is ready, checking bucket..."

# Create bucket if it doesn't exist
if ! mc ls local/ploy > /dev/null 2>&1; then
  echo "Creating bucket 'ploy'..."
  mc mb local/ploy
  echo "Bucket 'ploy' created successfully"
else
  echo "Bucket 'ploy' already exists"
fi

# Create backup bucket if it doesn't exist
if ! mc ls local/ploy-backups > /dev/null 2>&1; then
  echo "Creating bucket 'ploy-backups'..."
  mc mb local/ploy-backups
  echo "Bucket 'ploy-backups' created successfully"
else
  echo "Bucket 'ploy-backups' already exists"
fi

echo "MinIO initialization complete"
