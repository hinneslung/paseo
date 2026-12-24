# VS Code maintenance plan for Paseo v0.22.4

Maintenance scope · 2026-12-24 · [Upstream release](https://github.com/getpaseo/paseo/releases/tag/v0.22.4)

**Ship one maintenance VSIX on top of the upstream release.** The port keeps authentication in the extension host and uses the current app for standalone workspaces. See [Windows verification](#windows-verification) and the [release checks](#release-checks).

Budget **85–155 implementation lines** for the first fix and **616–1,200 total** including the rebase. Keep all changes to the daemon, protocol and client at zero relative to upstream. The VSIX embeds the Expo app, so preserving folder startup, editor links and the narrow layout requires some app edits.

## What I verified

| Snapshot                                            | Commit      | Why it matters                                                                                                                                      |
| --------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fork `origin/vscode-extension` and `vscode-v0.11.4` | `f597d23ea` | Released extension and source of the fork changes                                                                                                   |
| Upstream v0.11.4                                    | `dc5b02f7d` | Exact tree the previous round built on                                                                                                              |
| Upstream v0.22.4                                    | `c0accf579` | Latest GitHub release and npm `@getpaseo/server@latest`                                                                                             |
| Upstream `main`                                     | `c6859da52` | Diverged from stable. Watch the new device credentials and [4401 reconnect changes](https://github.com/getpaseo/paseo/pull/14606) in the next round |

I ran the fork's discovery probe, desktop transport adapter and Node WebSocket bridge against published daemon workers on separate loopback ports with temporary homes. I connected the adapter to the bridge in process and used the daemon's mock provider. Each pass covered ping, opening an unknown directory, listing workspaces and agents, creating an agent, sending a message, waiting for completion and reading the expected reply from history.

| Client through the current bridge | Daemon                    | Result after startup                                            |
| --------------------------------- | ------------------------- | --------------------------------------------------------------- |
| 0.11.4                            | 0.21.6                    | Passed with a token-safe password                               |
| 0.11.4                            | 0.22.4                    | Passed without a password and with a password containing spaces |
| 0.11.4                            | 0.22.5-nightly.20261223.4 | Passed with a password containing spaces                        |
| 0.22.4                            | 0.11.4, 0.21.6, 0.22.4    | Passed with a token-safe password on each                       |

These probes bypassed VS Code, SecretStorage, webview messaging and the rendered UI. They establish transport compatibility. Browser streaming, terminal frames and reconnect UX still need the packaged checks below.

Three observations drive the scope.

- **Cold start.** On 0.22.4, HTTP status returned 401 while the WebSocket upgrade still returned 503. The current hello probe returned false for a valid password. It passed once the same daemon was accepting sockets. [Upstream explicitly gates upgrades](https://github.com/getpaseo/paseo/blob/v0.22.4/packages/server/src/server/websocket-server.ts#L1316).
- **Credentials.** Setting a password from a second client evicted the connected bridge with 4401. Today's router prompts on an exception during open. A later close travels down the event path, after the 50 ms grace period. Increasing that timer cannot handle live changes.
- **Visibility.** After creating a workspace without a project, the old client listed **one** workspace and a 0.22.4 client with the app's capability listed **two**. The [daemon filters these deliberately](https://github.com/getpaseo/paseo/blob/v0.22.4/packages/protocol/src/client-capabilities.ts#L83). Only the updated app understands the nullable project fields.

## Rebase strategy

The release lines forked at v0.11.1 (`ab10a6694`). The two tags have 11 old-side and 2,298 new-side commits. The tree diff spans 8,101 files with rename detection enabled. The fork itself touches 169 paths, including 85 in `packages/app` and 53 in `packages/vscode`. Upstream changed 61 of those app paths and owns no `packages/vscode` files.

Two read-only merge trials produced **79 conflicted paths** with the natural merge base and **34** with the exact v0.11.4 tree as base. Of the latter, 28 are in the app. The second count estimates a net port. Individual commits can conflict more than once.

```sh
git rev-list --left-right --count dc5b02f7d...c0accf579
git -c diff.renameLimit=6000 diff --shortstat dc5b02f7d c0accf579
git merge-tree --write-tree --name-only f597d23ea c0accf579
git merge-tree --write-tree --name-only --merge-base=dc5b02f7d f597d23ea c0accf579
```

1. Preserve the released extension tests as the baseline for the startup and password fixes.
2. Start a clean release branch at `c0accf579`. Port the net fork delta from `dc5b02f7d` to the fork tip, including step 1. Carry the extension package and CI, then adapt the renderer by module. Leave upstream release history, provider fixes and generated files alone. Regenerate the lockfile from the target.
3. Compare the result with both the tag and the old extension. Review every shared file. Once parity passes, join the reviewed fork tip as second parent with `git merge -s ours` on the rebuilt branch, as in the [previous round](https://github.com/hinneslung/paseo/blob/vscode-v0.11.4/docs/vscode-v0.11.4-plan.md#git-strategy). Verify the tree hash is unchanged. Reconcile any intervening fork commits first.
4. Target a PR to `vscode-extension` without force-pushing. Keep the current VSIX available for rollback. Tagging and publishing are separate release actions.

## A. Extension-only maintenance

Keep TCP discovery and the pinned Node endpoint. v0.22 moved the CLI and Desktop to private owner IPC. TCP still supports protocol 1 and `hello.auth`. Preserve the existing tagged compatibility path for older daemons. Never read an old local token file or send passwords to the webview.

Estimates count lines added or substantially rewritten, once per file. They exclude unchanged ports, pure moves, deletions, generated files and upstream changes. Ranges grouped under a directory are relative to that directory.

| File under `packages/vscode/src/` | Lines | Change                                                                                                                                      |
| --------------------------------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `daemon/discovery.ts`             | 10–20 | Bound HTTP discovery. Keep throttling distinct from bad credentials and avoid silently switching a busy host.                               |
| `bridge/daemon-transport.ts`      | 35–60 | Distinguish transient startup, explicit refusal and eviction after admission. Bound the upgrade and hello together. Preserve binary frames. |
| `auth/secret-store.ts`            | 10–20 | Report retryable failures accurately. Keep the old secret until a replacement succeeds.                                                     |
| `bridge/bridge-router.ts`         | 20–35 | Handle late failures. Recheck the pinned endpoint, retry transient failures within a deadline and coalesce password prompts per endpoint.   |
| `extension.ts`                    | 10–20 | Make cancellation quiet and offer a native retry or saved-password update. Resume affected views without discarding drafts.                 |

Add **135–240 test and harness lines** in the existing package. Budget 15–25 in `daemon/discovery.test.ts`, 45–75 in `bridge/daemon-transport.test.ts`, 20–35 in `auth/secret-store.test.ts`, 10–20 in `test/vscode-smoke.ts`, 20–35 in `scripts/lib/daemon-harness.mjs` and 25–50 in `scripts/vscode-e2e.mjs`. Let the harness select an isolated worker and wait for a usable socket. Cover 503, throttling, cancellation, concurrent views and password changes. A generic 4401 alone must never erase a credential.

## B. Port the bundled app

Keep VS Code policy in extension-owned files. Use the existing Metro `PASEO_WEB_PLATFORM=vscode` resolver for small replacements outside the route tree. Keep shared edits to registration, typed adapters and calls into those files. Avoid copies of entire upstream screens, edits to generated JavaScript and new wire schemas.

### Highest risks and acceptance criteria

| Risk                                | What must survive                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **High · Bootstrap and identity**   | The shim installs `window.paseoDesktop`, which upstream treats as Electron. Keep VS Code out of daemon management and the default localhost probe. Retain the stored `directTcpBridge` type and bridge-only server-ID repair. When an endpoint changes identity, move only that connection, even if the destination profile exists. Preserve sibling routes and existing host credentials.                                                                      |
| **High · Password UI**              | Upstream now has a refusal sheet and a Devices password form. Route bridge reauthentication to the native prompt, then clear the refusal and rerun the probe. Suppress in-app daemon password management for the bridge. Preserve rejection reasons unrelated to passwords. Drop the deleted `desktop/daemon/local-credential.ts` patch.                                                                                                                        |
| **High · Folder routing**           | Follow the [target router rules](https://github.com/getpaseo/paseo/blob/v0.22.4/docs/expo-router.md). Enter the pinned host first. Resolve the VS Code folder before remembered selection there. Exact worktree wins. Skip null project roots. For unknown folders use `client.openProject`, `acceptWorkspaceSnapshots` and `navigateToWorkspace` once. `addProject` alone creates no workspace. Keep upstream `/new` for no selection and safe error recovery. |
| **High · Webview loading**          | Expo 54 → 57 and React Native 0.81 → 0.86. Mermaid, locales and other modules now load asynchronously. HTML rewriting misses [runtime chunk URLs](development.md#vs-code-extension-webview-debugging). Try `EXPO_NO_BUNDLE_SPLITTING=1` only for the VSIX export, supported by the pinned Expo CLI 57.0.31. Verify bundle size, cold start and zero resource 403s. Keep the Mermaid iframe nonce and existing CSP.                                              |
| **High · Release isolation**        | Six GitHub workflows and the EAS mobile workflow match `v*`. Retain the five previous exclusions and cover npm and EAS too. Verify that only `vscode-publish.yml` selects a VS Code tag. Preserve upstream stable, beta and nightly behavior.                                                                                                                                                                                                                   |
| **Medium · Layout and plugins**     | The launcher asserts registered presentations. Filter unsupported entries before lookup and on layout restore. Keep manual PRs in the main pane. Gate plugin catalog startup at the new `catalog-sync.ts` entry. The old React component is gone. The 918 px outline threshold moved to `chat-rail/index.web.tsx`.                                                                                                                                              |
| **Medium · Editor and attachments** | Route preferred, side and ordinary transcript file actions to VS Code. Separate URI mentions from uploads before reading bytes. Preserve unsent text. The desktop store now calls `find_attachment_file` and converts failure to a cache miss. Restrict lookup to regular files by validated ID in managed storage.                                                                                                                                             |

### File budget

**Extension package, 36–68 lines.** In `packages/vscode`, allow 20–35 for `src/bridge/attachment-commands.ts`, 2–5 for dispatch in `src/bridge/bridge-router.ts`, 5–10 for the retry signal in `src/webview-preload/bootstrap.ts`, 8–15 for export checks in `scripts/copy-app-dist.mjs` and 1–3 for `package.json`. Keep the current URL rewriter and editor bridge unless a test demonstrates a gap.

**VS Code-specific renderer, 276–474 lines.** Paths below start at `packages/app/src/`. New helpers absorb existing fork logic so the shared files stay small.

| Module           | Files and estimated lines                                                                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host             | `desktop/vscode/host.ts` 8–16, new `desktop/vscode/connection.ts` 65–100                                                                                             |
| Folder selection | `desktop/vscode/startup-gate.tsx` 50–85, `desktop/vscode/initial-target.ts` 15–30, new `desktop/vscode/open-folder.ts` 45–70                                         |
| Panels           | `workspace/surface-capabilities.ts` 25–45, new `desktop/vscode/layout.ts` 45–80                                                                                      |
| Editor and drops | `screens/workspace/vscode-file-open.ts` 5–10, `workspace/file-drop-mentions.ts` 10–20                                                                                |
| Metro variants   | Move `attachments/store.web.ts` to `attachments/store.vscode.ts` 5–10, new `plugins/catalog-sync.vscode.ts` 3–8. Check both exports against the upstream interfaces. |

**Shared app edits, 219–503 lines.** Keep the shared code unchanged wherever upstream already passes the fork's regression test.

| Module                  | Files and estimated lines                                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Platform and transport  | `desktop/host.ts` 5–12, `constants/platform.ts` 4–8, `desktop/daemon/desktop-daemon.ts` 6–12, `desktop/daemon/desktop-daemon-transport.ts` 12–22. Classify LAN TCP separately from local IPC for compression.                  |
| Registry and connection | `types/host-connection.ts` 20–40, `hosts/connection-display.ts` 4–8, `utils/test-daemon-connection.ts` 8–16, `runtime/host-runtime.ts` 40–80. Apply the same credentials, codecs and capabilities to probe and active clients. |
| Credentials             | `hosts/host-refusal-sheet.tsx` 8–16, `devices/daemon-password-sheet.tsx` 4–10                                                                                                                                                  |
| Startup                 | `app/index.tsx` 5–10, `app/h/[serverId]/index.tsx` 5–10, `screens/startup-splash-screen.tsx` 0–10, `root-app.tsx` 2–4, `navigation/host-runtime-bootstrap.ts` 0–6, nine existing locales in `i18n/resources/` 0–2 each         |
| Narrow layout           | `constants/layout.ts` 4–10, `stores/panel-store/{index,state}.ts` 2–5 each, `components/split-container.tsx` 3–6, `chat-rail/index.web.tsx` 2–5                                                                                |
| Commands and panels     | `panels/register-panels.ts` 6–12, `workspace-tabs/launcher/index.tsx` 6–15, `workspace-tabs/open-supporting-view.ts` 4–10, `command-center/workspace-contributions.ts` and `workspace-registration.tsx` 4–10 each              |
| Workspace               | `screens/workspace/workspace-screen.tsx` 20–40, `stores/workspace-layout-store.ts` 6–14, `panels/agent-panel.tsx` 2–5                                                                                                          |
| Composer                | `composer/index.tsx` 8–18, `components/file-drop/use-drop-listeners.ts` 10–18, `components/file-drop/types.ts` 3–6, `composer/input/input.tsx` 2–7, `hooks/use-image-attachment-picker.ts` 2–5                                 |
| Links and diagrams      | `workspace/open-in-editor/planner.ts` 1–3, `workspace/desktop-open-targets.ts` 1–2, `assistant-file-links/resolver.ts` 0–5, `components/markdown/fence/mermaid/iframe-runtime.web.tsx` 4–10                                    |

**Additional tests and integration**, outside the implementation estimate.

- Extension tests, 105–200 lines. Allow 35–60 in `attachment-commands.test.ts`, 20–40 in `html-rewrite.test.ts` and 50–100 in `vscode-e2e.mjs`.
- App tests, 195–370 lines. Budget 100–180 across host runtime, registry and transport suites, 35–70 for initial target and startup, 35–65 for layout and launcher, 25–55 for drops, links and Mermaid. Carry existing passing cases unchanged.
- Build and release, 40–82 lines. Root `package.json` 2–4, `knip.json` 8–12, `.gitignore` 1, `.github/workflows/vscode.yml` 4–12, seven tag exclusions 1 each, `scripts/release-triggers.test.mjs` 8–16 and `scripts/ci-workflow.test.mjs` 10–30. Reuse upstream's tag simulator. Preserve Marketplace diagnostics. Use Node 22.16+ and upstream's build order.

## Windows verification

I installed the packaged VSIX into a fresh VS Code 1.124.2 profile on Windows 11. Each published worker had its own loopback port and home. A deterministic mock provider served the transcript. Playwright drove VS Code over a forwarded debugging port. CUA Driver captured the workbench.

- [Native prompt](screenshots/vscode-v0.22.4/rotation.png) → [reconnected](screenshots/vscode-v0.22.4/reconnected.png) → [reply](screenshots/vscode-v0.22.4/reply.png). Changing the password from another client evicted the live sessions. One entry containing spaces restored both views. The draft survived and sent successfully. Cancelling first-run authentication stayed quiet until I used **Paseo: Set Daemon Password**. Neither view contained the test password in its HTML or local storage.
- [Fullscreen diagram](screenshots/vscode-v0.22.4/fullscreen.png) → [editor at line 3](screenshots/vscode-v0.22.4/line3.png). The first build displayed literal Markdown because Chromium blocked the bundled WebAssembly parser. The corrected policy permits WebAssembly compilation and keeps JavaScript string evaluation disabled.
- A fresh daemon initially opened desktop setup over the composer. The VS Code build skips automatic onboarding and retains manual setup in Settings. A Linux VS Code run covered unknown-folder creation, editing shortcuts, a URI drop, inline rendering during a turn, fullscreen, native line navigation and the CSP console check.

## Release checks

1. Build from a clean install. Run typecheck, lint and changed tests by file. In CI use the [existing smoke and CDP jobs](vscode-ci.md). Install the packaged VSIX and record size and time to a usable composer against the released VSIX on the same machine.
2. Test the candidate against 0.11.4, 0.21.6 and 0.22.4. Track nightly separately. Exercise cold start, late daemon availability, password rotation, restart with the same ID, replacement with a new ID, a populated old registry and two open views. Verify no secret reaches HTML, messages, logs or app storage.
3. Cover known, unknown, nested, projectless and ambiguous folders. Check draft retention, streaming, Stop, history after reload, approvals, binary terminal replay and an attachment above 512 KiB. Verify terminal isolation across two workspaces sharing a directory. Retire the old missing-workspace-ID workaround only if the supported daemon matrix proves it safe.
4. On Linux and Windows verify sidebar and panel, a non-English locale, diagrams while streaming and fullscreen, native line-range links, image paste and URI drops. Check real Explorer drag on non-elevated Windows, macOS editing shortcuts and a WSL or SSH workspace. Smoke normal web and Electron where shared code changed.
5. Block release on a wrong host or folder, a stuck splash, lost drafts, duplicated prompts, broken rendering, secret exposure or another publisher selecting the tag. Keep the existing release available until these checks pass.

## Optional follow-ups

- **Private local IPC** could remove the second password prompt for same-user installations. Estimate 150–250 extension lines plus tests in discovery, transport and configuration. It grants local owner access. Require an explicit choice, host-verified endpoint ownership and separate Unix socket and Windows pipe QA.
- **Agent attention in VS Code** could show pending approvals or finished turns while the panel is hidden. Estimate 80–140 lines plus tests across the preload, bridge and extension activation. Keep notifications opt-in, deduplicate across views and open the correct chat without exposing prompt text.
- Take provider switching, rewind, durable queues and archive warnings through the updated app and its existing capability checks. Budget no custom implementation. Defer client plugin execution, device enrollment and relay support to separate reviews.
