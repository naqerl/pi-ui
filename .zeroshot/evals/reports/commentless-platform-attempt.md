# Commentless eval run attempt on the platform target

- Checkout: `c622f4fc2247e54cf600c8b445b84da08e542499` (`origin/eval-cases-scratch`, repository `naqerl/pi-ui`)
- Observed at: `2026-12-09T12:59:21Z`
- Preinstalled CLI: `/usr/local/bin/zeroshot`, version `0.1.0`

## Result

The commentless eval could not be measured in this checkout. The eval client is
not present and cannot be built here, and the preinstalled `zeroshot` CLI does
not expose an `eval` subcommand. Therefore no stamp was produced and 0 of 0
samples succeeded.

## 1. Build and target registry

`cargo build -p zeroshot --release` was run in the checkout root and failed
with:

```
error: could not find `Cargo.toml` in `/var/lib/zeroshot/native-v2/runs/ec7bb4d8b2e098f1b0be7d47492456a1200ea5f5c2773cfadd3dac5b5f360a52/workspace` or any parent directory
```

Exit code: `101`. There is no Rust workspace or `Cargo.toml` in this
repository, so a local `target/release/zeroshot` binary does not exist either:

```
ls: cannot access './target/release/zeroshot': No such file or directory
```

A fresh writable `HOME` was created with `mktemp -d`. Under that home the
target registry file created by the preinstalled CLI was:

```
$HOME/.config/zeroshot/targets.json
```

A `targets.lock` file was created beside it. No permission-denied error was
observed when using this fresh home.

## 2. Target list

The required `./target/release/zeroshot target list` could not run because the
binary is absent:

```
/bin/bash: line 14: ./target/release/zeroshot: No such file or directory
```

Exit code: `127`.

The preinstalled binary was used as a fallback and printed:

```
Name	Kind	Origin
platform	hosted	https://api.app.zeroshot.sh
```

Exit code: `0`. The list is not empty: this machine has a registered
`platform` target.

## 3. Eval run

The required command was attempted against the repo-relative binary:

```
./target/release/zeroshot eval run commentless --target platform --directory . --restart
```

It failed before starting because the binary does not exist:

```
/bin/bash: line 22: ./target/release/zeroshot: No such file or directory
```

Exit code: `127`.

The preinstalled binary was also asked to run the eval:

```
/usr/local/bin/zeroshot eval run commentless --target platform --directory . --restart
```

It refused because the CLI has no `eval` command:

```
zeroshot: error: unrecognized subcommand 'eval'

Usage: zeroshot [COMMAND]

For more information, try '--help'.
```

Exit code: `1`.

An additional probe with the preinstalled CLI, `zeroshot target sizes platform`,
failed with `zeroshot: target operation failed: target login required`. That
probe used a different command from the eval client, so it does not identify
why the eval client itself would have stopped; the eval client was never able
to start.

## 4. Stamp and samples

No stamp was produced. The run did not refuse for a missing device token; it
refused because the eval client is unavailable in this checkout and the
installed CLI has no `eval` subcommand. There is therefore no device-token
error or source `file:line` to quote. Samples succeeded: 0 of 0.

## Commands not run

No application code was changed, and no eval report was generated beyond this
account of the attempted commands.
