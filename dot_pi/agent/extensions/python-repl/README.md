# Python REPL for Pi

The `python` tool keeps one Python namespace alive for iterative calculations,
data exploration, and plots. It starts on the first `exec` and runs inside one
explicitly registered uv project below `~/Tools/pyenvs`.

## Environment registry

`runtime.mjs` contains the allowlisted registry. The default entry is:

```js
{
  "pi-python-repl": "pi-python-repl",
}
```

The key is the `project` ID accepted by the tool and the value is one fixed
child directory below `~/Tools/pyenvs`. Tool input is never treated as a path:
unknown IDs, absolute paths, `/`, `\\`, `..`, and unsafe registry entries are
rejected. The project directory, `.venv`, and `.venv/bin` must resolve inside
the selected project. `.venv/bin/python` is resolved, `stat`ed as a regular
file, and checked for execute access before a process starts. The runtime does
not scan `~/Tools/pyenvs`.

The runtime and security gate use the same project root: when
`PI_SECURITY_POLICY_HOME` is set, both use its `Tools/pyenvs` directory;
otherwise both use the current user's home directory. This keeps the path in a
confirmation or audit record equal to the path the runtime will select.

## Gate/runtime source pair

`extensions/security/gate.ts` consumes `DEFAULT_PROJECT_ID`, `describeProject`,
`PROJECT_ROOT`, and `pythonProjectHome` from this runtime. The managed source
owns that gate, `security/python-runtime-contract.mjs`, and `runtime.mjs` as one
paired delivery. Gate registration checks those exports before it installs tool
handlers, so a mixed source pair fails with a bounded diagnostic instead of
reaching an unusable Python interface.

This source check does not copy, patch, or reload an installed runtime. Verify a
source pair offline before a separately reviewed runtime rollout:

```nu
with-env { PI_OFFLINE: "1", TMPDIR: "/tmp" } { node --test --test-concurrency=1 dot_pi/agent/extensions/security/test/gate.test.mjs }
```

To use another environment, add its fixed child directory to the registry,
prepare that uv project manually, and reload the extension. There is no
automatic `uv init`, `uv add`, `uv sync`, dependency installation, or network
access from this tool.

Before a project switch clears the old kernel, the runtime validates and caches
the target selection. It does not resolve that target again after clearing the
old kernel. uv commonly makes the final `python` entry a link to its managed
CPython outside the project; that final target is allowed only after regular-file
and execute-access checks. This is not an atomic no-follow filesystem boundary:
a concurrent process that can replace files or directories under the project
root can still race validation and uv's later path-based launch. Keep the
project root writable only by trusted local users. The tool is not a sandbox and
does not defend against an attacker with concurrent filesystem write access.

## Setup

This extension requires Pi's extension API, a POSIX host, uv, Python >=3.12,
and Matplotlib in the default project when plots are needed. The project and
its `.venv` live under `~/Tools/pyenvs`; no system Python packages are
installed. Runtime source stays beside this README so chezmoi manages it with
the extension.

If the default environment does not exist, prepare it manually with these
Nushell commands:

```nu
uv init --bare --no-workspace --vcs none --python 3.12 ~/Tools/pyenvs/pi-python-repl
uv add --project ~/Tools/pyenvs/pi-python-repl matplotlib
uv sync --project ~/Tools/pyenvs/pi-python-repl
```

If chezmoi has already restored `pyproject.toml` and `uv.lock`, run only:

```nu
uv sync --project ~/Tools/pyenvs/pi-python-repl --locked
```

Load the installed extension with `/reload` in Pi. Loading Pi and calling
`status` do not start Python. Execution uses:

```text
uv --no-config run --project <registered-project> --offline --no-sync python -I -u ...
```

The worker verifies that `sys.prefix` is the selected project's `.venv`. The
inherited `UV_*`, `VIRTUAL_ENV`, and `PYTHON*` variables cannot redirect it.

## Use

Ask Pi to use the `python` tool, or supply its tool arguments. Omitting
`project` keeps the old default behavior and selects `pi-python-repl`:

```json
{"action":"exec","command":"values = [1, 2, 3]\nsum(values)"}
```

An explicit registered ID can be supplied for every action:

```json
{"action":"exec","project":"pi-python-repl","command":"sum(values) / len(values)","timeout":30}
```

The next call can reuse `values` while the same project remains selected.
Status is metadata-only and never starts a process:

```json
{"action":"status","project":"pi-python-repl"}
```

Status reports `projectId`, the normalized project path, interpreter, worker
PID, cwd, generation, variables, and recent execution outcomes. `reset` kills
the process and discards variables:

```json
{"action":"reset","project":"pi-python-repl"}
```

When a non-default project is active, omitting `project` is an error rather
than an implicit switch back to the last environment. Specify the active ID or
explicitly request `pi-python-repl`.

Changing from one project to another is an explicit kernel switch. The old
process is completely reset only after the target is validated, so globals, `_`,
imports, history, and cwd do not cross the boundary. The target is then started
lazily on its first `exec`. A target that fails validation leaves the old kernel
and its state untouched. If cancellation happens before reset, it reports that
globals are unchanged; once reset has started, cancellation reports cleared
memory. A cancellation observed during reset leaves the prior project selected
but idle, while one observed after selection leaves the target selected but
idle. A switch requested while an execution is busy is rejected.

`exec` returns stdout, stderr, the last expression, and images. `_` holds the
last non-None expression value. Ordinary exceptions are reported as tool
errors; assignments before an exception remain in memory. Syntax errors are
checked before any part of that cell executes. Matplotlib figures are attached
as PNGs and closed after each execution. `display_png(path_or_bytes)` attaches
a PNG explicitly. Paths are relative to the kernel's working directory, which
persists until reset.

## Memory and limits

- Globals survive ordinary calls, model changes, and context compaction. After
  compaction, inspect `status` before relying on variables mentioned in history.
- `/tree`, `/new`, `/resume`, `/fork`, `/clone`, `/reload`, session shutdown,
  and session identity changes clear the kernel and return selection to the
  default project. Chat history never restores Python memory.
- Execution is sequential. The deadline defaults to 30 seconds, includes
  startup, and may be set from 1 to 600 seconds. Cancellation and timeout kill
  the process group and clear memory.
- Input is limited to 100,000 UTF-8 bytes. stdout/stderr each retain their
  first 24 KiB; tool text is further limited below 50 KiB and 2,000 lines.
- At most four PNGs are returned per execution, each no larger than 1 MiB and
  4096 pixels per side. Reduce plot size or save larger images explicitly.
- `input()` receives EOF. Notebook magics and top-level await are not
  supported. Do not launch background threads or processes.

After changing a project's dependencies, reset that project's kernel before
using the new packages. uv isolates packages, not filesystem or network access:
Python still has the user's local permissions and can read or write files and
make network requests. Existing protected-path and authorization rules apply.

## Permissions and delegation

`security-rules.toml` routes `python` / `exec` through the existing confirmation
and audit mechanism. An ordinary interactive confirmation shows the complete
Python source, project ID, and normalized project path. Audit records retain the
same source and project selection. `status` and `reset` do not need execution
approval. Noninteractive execution without an approval UI is blocked by the
security gate.

Delegated agents cannot execute Python in this version. The security gate
rejects delegated `python` / `exec` before creating an approval request, so
there is no parent-mediated Python approval and no truncated Python approval
record to approve. Other tools keep their existing bounded approval-display
contract, whose input digest still binds the complete tool input. The parent
guard keeps `python` under the same workflow restrictions as arbitrary
execution because an uv environment isolates packages but does not sandbox
files or network access. Separate normal Pi processes have separate kernels.

## Verify and troubleshoot

Run the installed tests without network calls:

```nu
node --test ~/.pi/agent/extensions/python-repl/test/runtime.test.mjs ~/.pi/agent/extensions/python-repl/test/extension.test.mjs
node --test ~/.pi/agent/extensions/security/test/gate.test.mjs ~/.pi/agent/extensions/security/test/approval.test.mjs
node --test ~/.pi/agent/extensions/multi-agent/test/parent-guard.test.mjs
```

For a missing-environment error, prepare the registered project manually as
shown above. Do not expect the tool to install dependencies. A crash or
protocol failure clears memory and is reported; the next execution starts
fresh. When memory is uncertain after compaction or a lifecycle event, use
`python status` and explicitly load the needed data again.
