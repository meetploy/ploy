# Continuous integration

## What runs when

| Workflow               | Pull request                          | Merge queue                             | Push to `main`                           |
| ---------------------- | ------------------------------------- | --------------------------------------- | ---------------------------------------- |
| `ci`                   | yes                                   | yes                                     | only a commit the queue did not test     |
| `e2e`                  | reports as skipped                    | yes                                     | only a commit that was not tested before |
| `test-split`           | reports as skipped                    | if Docker files or dependencies changed | only a commit that was not tested before |
| `test-unified`         | reports as skipped                    | if Docker files or dependencies changed | only a commit that was not tested before |
| `test-sandbox-runtime` | if the default sandbox image changed  | no                                      | no                                       |
| `autofix`              | when someone adds the label `autofix` | no                                      | no                                       |

A push to the `hotfix` branch always runs `test-split` and `test-unified`.

`scope.yml` finds out whether a pushed commit was tested before, and `.github/image-paths.mts` lists the files that need the image tests. If either cannot tell, the tests run.

To test a branch before it enters the queue, start the workflow by hand:

```bash
gh workflow run e2e.yml --ref <branch>
```

`test-split.yml` and `test-unified.yml` can be started the same way.

## The switch

The repository variable `MERGE_QUEUE` must be `true` only while the ruleset of `main` requires the merge queue. With any other value, or none, `e2e` and the image tests also run on pull requests, and `ci` runs on every push to `main`.

- Turning the queue on: first the ruleset, then the variable.
- Turning it off: first the variable, then the ruleset. Push again to pull requests that are already open, as their `e2e` was skipped.

## Required checks

GitHub accepts a skipped job as a passed required check, but waits forever for a workflow that a path filter leaves out. So:

- Workflows with a required check have no path filter and listen to both `pull_request` and `merge_group`. Conditions belong on the jobs.
- A job that depends on others and has a required check must fail if they fail, not be skipped.

## Hotfixes

An administrator of the repository can put a pull request at the front of the queue, or merge it past the queue (`gh pr merge <n> --admin --squash`). The images are then built and released at once, and `ci`, `e2e` and the image tests run on `main` afterwards, so look at their result.

## Remote build cache

Turborepo uses a remote cache only if all four values are set in the repository settings. Without them, CI and local builds use the local cache alone.

| Name                               | Kind     | Content                                     |
| ---------------------------------- | -------- | ------------------------------------------- |
| `TURBO_API`                        | variable | Address of the cache server                 |
| `TURBO_TEAM`                       | variable | Team name, the folder within the cache      |
| `TURBO_TOKEN`                      | secret   | Access to the server, for reads and writes  |
| `TURBO_REMOTE_CACHE_SIGNATURE_KEY` | secret   | Signs the entries, at least 32 random bytes |

- Only `ci` and `e2e` use it. Pull requests from forks and from Dependabot do not get the token.
- An entry whose signature does not match is ignored and built again.
- The `publish` job never uses it: what goes to npm is built from source there. The image builds do not use it either.
- To turn the cache off, delete `TURBO_API`.
