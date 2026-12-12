# Interactive disposable CLI sessions

## Start and bind

Run from the repository using Node 24.18.x and PowerShell 7:

```powershell
npm ci
$owner = [guid]::NewGuid().ToString()
$hostId = [guid]::NewGuid().ToString()
node apps/cli/src/main.ts session-create --owner $owner --host $hostId
```

Save the `root` returned by `session-created`. This explicitly creates a new disposable store; opening a missing or changed store fails rather than creating a replacement.

```powershell
$store = '<returned root>'
node apps/cli/src/main.ts session --sandbox $store --transport-config 'D:/synthetic/route.json'
```

The transport configuration uses the existing [explicit test-route contract](t13-capture-verification.md). It must name `provider`, `model`, `baseUrl`, `authNamespace`, `credentialEnv`, `contextWindow`, `maxTokens`, `authorization: "synthetic-test-only"`, and the complete `budget`. Only the named environment variable supplies the credential. Set the [independent Host binding](t23-provider-measurement.md#host-binding) before launch. Foreground requests, `/resume`, capture and Historian must match that same provider, model, base URL, namespace, credential reference and fingerprint. The transport prerequisite suite runs before `session-ready`. Without `--transport-config`, binding, diagnostics and owner memory commands remain available; a model request reports `explicit-route-model-auth-budget-required` with zero sends.

After `session-ready`, type your own synthetic question. Whitespace and Unicode in each line are preserved. Input is journaled and fsynced before Core records `received`, `admitted-to-loop`, and `bound-to-assembly`. A plain answer uses one main-model request. Completion leaves stdin open for the next question.

An unbound session has `projectId: null`. To confirm a new or existing logical project in this store, enter:

```text
/bind {"projectId":"<project UUID>","root":"D:/synthetic/project"}
```

Use `"root":null` for a logical project without file access. The project UUID is chosen explicitly, not derived from cwd, Git, or the directory name. Binding is allowed at an idle boundary, persists the exact owner confirmation and root file identity, and enables that project's capabilities. A confirmed session cannot be reassigned to another project. Moving, removing or replacing its project directory does not invalidate the saved conversation or confirmation. `/status` retains the original binding and reports `projectRootError`; file capabilities and project guidance remain unavailable until that original directory identity is accessible again. Archive recovery and owner memory operations remain available.

Before binding, queries default to the session; project reads require the task grant described below. Project guidance and file capabilities remain unavailable. `/bind` freezes the current task and its original input range, then schedules covered unresolved captures through the existing cooperative worker. Repeating the same binding preserves that original coverage; it does not claim later tasks.

To start another unbound session in the same store, then choose an existing project:

```powershell
node apps/cli/src/main.ts session-create --sandbox $store
node apps/cli/src/main.ts session --sandbox $store --session '<new sessionId>' --transport-config 'D:/synthetic/route.json'
```

`session-create --sandbox` reuses the store's owner/host and generates a new session/branch identity. Use `--session` to reopen that session. The default session remains the one created with the store. `session-ready.binding` identifies the original archive; `session-ready.project` reports its confirmed project. Pre-binding source ACKs retain their original null project.

## Activate an owner policy

From another terminal, use the store root and owner UUID returned by `session-create`. The input is a nonempty UTF-8 regular file, at most 16 KiB.

```powershell
node apps/cli/src/main.ts policy-activate --sandbox $store --owner $owner --file 'D:/synthetic/policy.txt'
```

The `policy-activated` receipt identifies the store, owner, version and SHA-256, without echoing the body. All foreground Agent sessions in this store use the version, including already-open sessions; other stores and background job prompts are unchanged. Core's built-in rules and permission checks remain in force. Editing or deleting the file does not publish anything. To replace the policy (including reverting to an earlier text), run the same command with the desired bytes. Repeating the current bytes keeps the current version and epochs.

Privacy purge never replaces or disables the current policy. A `purge-active-owner-policy-replacement-required:<version>` rejection ends the uncommitted maintenance attempt; publish a clean replacement with `policy-activate`, then start a new purge. The new preview lists attributable historical versions for whole-version deletion on approval. A `purge-owner-policy-ownership-unresolved:<version>` rejection leaves the policy and memory intact. Publishing from a file does not register that file for cleanup.

Activation needs no transport configuration. If it interrupts a prepared request, the stale packet is not sent. Use the existing explicit `/resume` procedure below to continue an interrupted run; there is no automatic resend. Restoring an older data snapshot retains later policy activations. After recovery, pass `--session <fresh-session-id>` to publish from the new session.

## Pending captures after project confirmation

An unbound session can accept `记住偏好：回答使用合成示例。`. It remains a session-local, unverified candidate until `/bind` confirms the project. The same record then gains a project-scoped revision and a `resolve-scope` event; the old revision, original source ACK and archive bytes remain unchanged. Deterministic owner preference/decision verification can finish without a model route. An already captured agreement to an assistant memory proposal continues from its frozen proposal/raw-owner-source pair; the owner does not need to agree again. Successful activation produces the usual durable Info and becomes available to `/memory` and later requests.

Only the current task is covered. If you capture a shop decision, use `/task` to start a game task, and then bind the game project, the shop decision remains unresolved. Inputs captured before any intent belong to the initial session segment; beginning a task does not retroactively claim that segment. The binding is not a general scope editor.

Untyped `记住：…` and ordinary semantic captures keep their original job identity and use the configured capture route for proposal, independent source verification and promotion. Objective facts still need authoritative evidence. Missing source/task evidence, changed heads, suppression and unavailable Info remain visible blocking reasons. No capture configuration means no background provider send; it does not prevent the deterministic owner lane from completing.

Startup, `/bind`, ordinary cooperative boundaries and `/drain` resume bounded batches. Restart and repeated confirmation retain the same candidate, resolution and activation identities. `/drain` reports the actual queue, including unresolved or blocked work. A forgotten or purged item is not revived by confirmation or delayed work. Snapshot restore also fences original-statement fast-lane replay. If purge removes the current intent tail, older tasks remain historical rather than becoming current again; a new owner goal starts a fresh intent across the recorded purge boundary.

## Inputs, approval and diagnostics

| Input | Behavior |
|---|---|
| Ordinary text or `/steer TEXT` | Enters the current Core loop at its next complete boundary; starts a successor after ordinary completion. |
| `/follow-up TEXT` | Queues a follow-up while a run is active; Core starts the linked run after completion. |
| `/queue TEXT` | Archives a queued input without admitting it to the current model request. Query `/request RUN_ID` for its original source identity. |
| `/status` | Shows binding, current intent, run identities, durable attempts and this process's foreground HTTP count; does not change the goal. |
| `/request RUN_ID` | Shows the existing Core status and request ledger. |
| `/window` | At an idle boundary, requests a fresh Core window before the next input sends. |
| `/task TEXT` | Explicitly completes the previous intent and creates a new goal; does not inherit its task grant. |
| `/cancel` | Immediately stops the run and configured background workers, including admission of earlier buffered input. Sent attempts keep their delivery state. |
| `/exit` | Stops active work and closes the CLI. EOF refuses any pending file approval and waits for the active pump to settle. |

Windows uses the existing native handle-based file Host for the confirmed root. A file-write call produces `file-approval` with exact path, content and token. Only a live input received after presentation can approve it:

```text
approve <token>
reject <token>
```

The normal route and file tools coexist; no scenario switch is needed. Core selects guidance for the actual file target. A changed target/operation snapshot returns `file-guidance-refresh-required` before I/O so the model can reconsider using the full local rules. Root and nested `AGENTS.md` are loaded through `GuidanceSession`. File calls remain unavailable on macOS/Linux.

`/skills [query]` lists the current project catalog. With an active intent, `/skill NAME` activates the qualified selection through `GuidanceSession`; it grants no file, shell, network or cross-project permission.

### Publish a project rule

In a Windows session bound to a project directory, enter `设为项目规则：维护通报末尾写「签收灯：青砚」。`. The CLI shows the root `AGENTS.md` path and the **complete proposed file** in `file-approval`. Type the displayed `approve <token>` or `reject <token>`. Only `project-rule-result.saved: true` means the write succeeded. This single-line owner command needs no model route. It appends without rewriting existing rules; the existing 4096-byte write limit applies to the whole proposed file. A logical project without a directory has no writable guidance file.

New sessions bound to the same root load the rule as project guidance. `记住偏好：…` stores a memory instead. Free-form wording such as “以后都这样” stays in the conversation: the model can propose a file change, subject to the same live approval.

Privacy purge of a related memory shows the affected rule ranges. The preview lists the memory IDs linked to the rule (`ruleMemoryIds`): exact eligible project memories for the owner command, or exact matches among the retrieved memories for a model proposal (all retrieved inputs if none matches verbatim). Reject a preview if the association is wrong. Identical wording by itself does not link independently published rules across projects. A publication receipt retains file identity and a rule hash without storing a second rule body. Cleanup blanks only those bytes in place, preserving other text, line endings and file identity. A durable start checkpoint permits interrupted erasure to resume within the approved ranges, after rechecking file identity and all untouched bytes. A missing, duplicated or ambiguous rule stops the preview with `project-rule-owner-review-required:<path>`; inspect the file and obtain a new preview. An ordinary forget does not edit the project file.

## Memory, source recovery and background work

The entry point reuses `OwnerMemoryHost`, `CorrectionHost`, Core retrieval and durable Info:

```text
记住偏好：回答使用合成示例。
记住决定：合成输出使用 output.txt。
/memory 合成
/info
/info <batchId>
inspect <recordId>
source <recordId> [offset]
correct <recordId> "完整的新正文"
forget <recordId>
restore <recordId>
rollback <batchId> <updateEventId> [more updateEventIds]
commit <previewToken> "预览中的完整正文"
commit <previewToken> forget
commit <previewToken> restore
commit <previewToken> rollback
cancel <previewToken>
replay <previewToken>
/source-search <query>
/expand {"eventId":"<original eventId>","offset":0,"limit":512}
```

Only complete explicit command forms use the memory-operation path. Correction commands buffered behind `/bind` retain their receipt-time presentation checks and are durably archived under the resulting binding before handling. Reopening the same correction context does not turn an early approval into a post-presentation approval. Ordinary questions such as `不要术语，解释这个示例。`, `feedback on this design, please`, and an agreement without a memory proposal keep the ordinary model route. An explicit assistant proposal such as `建议记住偏好：使用合成示例。` followed by `同意` uses the owner lane and retains both original source ACKs as its evidence range. A separate proposal-association envelope durably reserves the original input identity and exact text, including whitespace. The raw input is then appended under that identity; restart completes a reserved input before idempotently applying the owner lane. `source <recordId>` recovers that canonical memory’s bounded original event, including another session in the same confirmed project; an unbound session cannot use it to reach project memory.

Correction/forget/restore/rollback retain their existing preview and live-approval checks. Objective `记住事实` statements still require independent evidence. Corrected content remains unverified until reverification. Model tool calls to `memory.search`, `source.search`, `source.expand`, and `skill.search` go through Core; owner commands do not send a counting-model substitute.

For a memory's original evidence, the model uses `source.expand` with `recordId`, `offset`, and `limit`. This path checks the current eligible memory and its exact provenance, including another session in the same project or a project covered by the current task grant. `memory.search` also attempts a bounded provenance prefetch for its returned records; it enters only the current untrusted source tail when the request budget permits. An ordinary first request still does not search memory automatically. See [source recovery](t11-source-recovery.md#memory-provenance-in-the-agent-loop) for identifier distinctions, budget gaps and historical owner inspection.

Completed exchanges can appear in the next request only as complete pairs fitting the actual encoded request budget. Core rechecks their source permissions and memory qualifications at dispatch. Raw events remain recoverable after a window change; a Historian summary is not returned by `source.expand`.

```powershell
node apps/cli/src/main.ts session --sandbox $store --transport-config 'D:/synthetic/route.json' `
  --capture-config 'D:/synthetic/capture.json' --historian-config 'D:/synthetic/historian.json'
```

Background configurations use the existing capture route contract and `captureCapability`. Startup recovery and owner input schedule eligible queued work; memory capture waits for foreground boundaries. `/drain` waits for the configured workers and reports both queues; `/cancel` stops them. Prerequisite subprocess launches are recorded in the existing process/maintenance fence. No configured worker means no background provider send.

To search registered projects from an unbound session, start a task and grant it read access to the selected projects. No `/bind` is needed:

```text
/task Compare the selected synthetic projects.
/grant {"projectIds":["<registered project UUID>"],"targets":{},"maxResults":8,"maxBytes":8192}
/revoke <grantId>
```

Without a grant, an unbound session reads no project memories or published project sources. The grant allows search, pagination and source expansion only in the approved projects. It binds to the current intent and archived owner decision; it does not bind an operation project, enable files or guidance, or transfer to another session. A later `/bind` does not add the primary project to the grant. Empty environment targets retain the existing “needs verification” meaning.

## Unknown delivery and recovery

Reopen the same store/session and inspect `/status` or `/request RUN_ID`. The per-run `warning` in `session-ready`, `/status` and `/request RUN_ID` flags unknown delivery and the risk of duplicate cost or side effects. Reopening does not resend old attempts or reset their usage. Seal an interrupted old run with `/seal RUN_ID` if needed. `/reconcile ATTEMPT_ID` uses the existing receipt reader; configured HTTP has no independent receiver-query protocol, so it returns `reconciliation-reader-unavailable` rather than consulting the counting receiver.

To explicitly authorize a new linked request despite possible duplicate delivery:

```text
/resume {"relatedRunId":"<old runId>","acceptDuplicateRisk":true,"input":"new synthetic request"}
```

The successor receives its own authorized budget, while the predecessor's attempts and outcomes remain immutable. An unresolved unknown is not cleared by an ordinary question, a new intent or project confirmation. Recovery-only guidance authorization cannot dispatch model/tool work.

## Storage and validation

The disposable schema stores immutable `session_project_bindings` and task-bound capture resolution evidence in SQLite. `intent_tasks` retains the existing opaque task ID separately from erasable intent content; source stamps and binding/job membership use typed foreign keys. `capture_scope_sources` indexes the exact authorized source edges. Source append ordinals are stable across purge and SQLite maintenance; cooperative resolution fetches at most 16 jobs plus one continuation probe. `session_scopes` resolves the current project without rewriting `sessions`, historical source ACKs, intents or request ownership. Each new archive event records the project at append time. The exact source relation authorizes the resolved memory and its verification, without granting unrelated session history to another project session. Existing demo identities and command entry points remain supported. For the current schema, supported recovery inputs and forward-migration fixture, see [backup and recovery](t20-backup-recovery.md).

Binding confirmations, raw input and presentations use the existing archive and database carriers. The immutable confirmation checksum covers its archived ACK and frozen root descriptor; historical reads do not dereference the project directory. Snapshot integrity checks validate that saved confirmation, while creation and live resource use check the actual root identity. A missing project directory alone does not block backup; registered project-output carriers must still be present for a complete snapshot. Restore retains the existing recovered-stream block; purge uses the same source/Host/backup owners and preserves unrelated project confirmation. No additional content carrier is introduced.

```powershell
node --test --test-concurrency=1 apps/cli/test/interactive-session.test.ts apps/cli/test/interactive-recovery.test.ts
npm run check
npm run evidence:session
npm run evidence:scope
```

The Windows evidence command retains actual stdin/stdout, HTTP request bodies and counts, archive/SQLite copies, file output, implementation/fixture/environment identities and a receipt under `artifacts/t54-<timestamp>/`. Its requests use loopback and synthetic credentials. The copies preserve observed bytes; they are not relocatable runtime stores because their original file identities are intentionally retained in the manifest. `evidence:scope` retains its actual commands, stdin/stdout, four controlled HTTP verification requests, pre/post-binding archive and SQLite copies, restart/forget/purge results and receipt under `artifacts/t55-<timestamp>/`. It checks initial/previous-task exclusion, wrong owner/project and unavailable-source negatives, immutable history, idempotent activation/Info and independent sibling survival. External-provider semantic quality/X-14 remains T24 B3's evidence gap.
