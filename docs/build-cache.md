# Remote build cache for CI

CI shares finished builds through a private Turborepo cache. These settings of the repository connect it (Settings, Secrets and variables, Actions). Without them, every job builds from source.

| Name                               | Kind     | Content                                          |
| ---------------------------------- | -------- | ------------------------------------------------ |
| `TURBO_API`                        | variable | Address of the cache server                      |
| `TURBO_TEAM`                       | variable | Team name, the folder within the cache           |
| `TURBO_TOKEN`                      | secret   | Access to the server, for reads and writes       |
| `TURBO_REMOTE_CACHE_SIGNATURE_KEY` | secret   | Signs the entries, at least 32 random characters |

The server needs the same token, but not the signature key. The builds in CI sign the entries and check them. The server only stores each signature with its entry and sends it back. It does so if its own `TURBO_REMOTE_CACHE_SIGNATURE_KEY` has any value, so it holds a placeholder there. If it is empty, the server drops the signatures and no entry can be used.

## Who uses it

- The jobs of `ci` and the shards of `e2e` read and write.
- Pull requests from forks and from Dependabot get none of the four settings.
- `publish` never uses it: what goes to npm is built from source in that job. The Docker image builds and local builds do not use it either.

## Large entries

Entries over 5 MB are not saved, and those tasks are built in every job. In a full build that is 12 of 75 entries, mostly builds of Next.js apps, with 333 of 345 MB. The traffic to load them costs more than the build minutes they save. The limit is `MAX_ENTRY_BYTES` in `.github/build-cache.mts`.

## When something is wrong

Turborepo waits for a dead cache again before every build step. `.github/build-cache.mts` therefore stands between the two. The first request that fails or takes too long turns the cache off for the rest of the job, and the job builds from source. It never fails a job.

| Limit                                 | Value      |
| ------------------------------------- | ---------- |
| First byte of an entry that is loaded | 10 seconds |
| Whole entry that is loaded            | 20 seconds |
| Entry that is saved                   | 5 seconds  |

A job pays for such a failure once: at most 20 seconds, and nothing worth noting if the server is down or refuses the token. The first byte gets 10 seconds because the server may have to start another instance. A server that always stays just under these limits is not turned off, and can cost more.

A save that the server answers with 412, 429 or 5xx is the exception, because it happens when several jobs save the same entry at once. That entry is not saved, and the job goes on with the cache. Once the failed saves of a job took 5 seconds together, the job saves nothing more and only reads. A server that fails every save therefore costs a job at most 10 seconds.

- If the cache was turned off, the page of the run shows the warning "Build cache not used" with the reason, also for a missing setting and for entries whose signature did not match.
- Every job lists how many entries it loaded, missed, saved, could not save and left out for their size.

A warning on a green run is easy to miss, so the server has a monitor. It requests an entry that does not exist, with the token, and alerts on any answer but 404. That covers the address, the token and reads from the storage. It does not cover saves: if they all fail, the jobs list "0 saved" and a number of entries that were not saved.

To turn the cache off, delete the variable `TURBO_API`.
