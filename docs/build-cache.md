# Remote build cache for CI

CI shares finished builds through a private Turborepo cache. These settings of the repository connect it (Settings, Secrets and variables, Actions). Without them, every job builds from source.

| Name                               | Kind     | Content                                          |
| ---------------------------------- | -------- | ------------------------------------------------ |
| `TURBO_API`                        | variable | Address of the cache server                      |
| `TURBO_TEAM`                       | variable | Team name, the folder within the cache           |
| `TURBO_TOKEN`                      | secret   | Access to the server, for reads and writes       |
| `TURBO_REMOTE_CACHE_SIGNATURE_KEY` | secret   | Signs the entries, at least 32 random characters |

The server needs the same token and the same signature key. Without the key it does not return the signatures, and no entry can be used.

## Who uses it

- The jobs of `ci` and the shards of `e2e` read and write.
- Pull requests from forks and from Dependabot get none of the four settings.
- `publish` never uses it: what goes to npm is built from source in that job. The Docker image builds and local builds do not use it either.

## When something is wrong

Turborepo waits for a dead cache again before every build step. `.github/build-cache.mts` therefore stands between the two. The first request that fails or takes too long turns the cache off for the rest of the job, and the job builds from source. It never fails a job.

- The page of the run then shows the warning "Build cache not used" with the reason, also for a missing setting and for entries whose signature did not match.
- Every job lists how many entries it loaded, missed and saved.

A warning on a green run is easy to miss. Let a monitor request `/v8/artifacts/0000000000000000?slug=<team>` with the token every few minutes and alert on any answer but 404. That covers the address, the token and the storage.

To turn the cache off, delete the variable `TURBO_API`.
