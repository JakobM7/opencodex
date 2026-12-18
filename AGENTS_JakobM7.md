# JakobM7's OpenCodex development instructions

- Make routine changes on the fork's `dev` branch. Use a temporary worktree when isolation is useful.
- After verification, merge completed work from temporary worktrees back into the fork's `dev` branch.
- For an upstream contribution, create a PR branch from `upstream/dev` and cherry-pick the relevant commits. Review `git diff upstream/dev...HEAD` before opening the PR.
- Create new Git worktrees under `.worktrees/<name>/` inside the primary OpenCodex checkout.
- Use `local-tools/OpenCodex-Proxy.bat` on Windows or `local-tools/OpenCodex-Proxy.desktop` on Linux to switch Stable and Dev in place on `127.0.0.1:10100` with the same configuration. For parallel development, run Dev on `127.0.0.1:10101` with its own `OPENCODEX_HOME`.
- On Windows, the switcher uses the selected installation's service restart logic. The existing scheduled task keeps that version across sign-ins, unlocks and restarts, even if another installation has a higher version number. Keep the checkout and its bundled Bun available while Dev is selected. Use the local `ocx` dispatcher for service restarts and repairs. If another installer replaces the task, select the desired version again. The status menu shows both the running proxy and the Windows startup version.
- On Linux, run `bun install` in the checkout and have Stable registered via `ocx service install` as a systemd user service on port 10100. Keep the `.desktop` file beside its helpers and allow launching it if your desktop asks. The terminal equivalent is `bash local-tools/OpenCodex-Proxy.sh`. The Dev override lasts for the systemd user session, or until you choose Stable in the menu. Both choices install a user launcher at `$BUN_INSTALL/bin/ocx` (default `~/.bun/bin/ocx`). Keep that directory ahead of the system installation on PATH. The launcher follows the same session override as the service and leaves the system Stable executable intact.
- Start an individual CLI session using `OpenCodex-Client.bat` and select its proxy in the menu. The launcher assumes both clients are available on PATH and the selected proxy is already running.
- Run the launcher from your project directory to give the selected client that working directory. The launcher scopes its routing override to the selected session.
- Keep API keys, OAuth stores and runtime state outside Git.
