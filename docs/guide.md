# Cerberus operator guide

[Overview](../README.md) · [Local agents](#start-the-local-product) ·
[Audit verification](#check-claims-and-saved-audits) · [MCP integration](#connect-an-existing-agent) ·
[Azure design](#azure-deployment-design)

**What did the agent request, what did it claim, and how far could the change spread?**
Cerberus sits between an MCP agent and a protected staging action. It checks
policy before dispatch, records the agent's statement, and compares it with
signed evidence. The first customer use case is a release team giving a coding
agent limited deployment authority, not general monitoring of every agent.

**Try it on Windows:** clone the repository or extract the source package to a private folder, open PowerShell
there with Node.js 24.x and run `npm ci` followed by `npm run dashboard`. Open
<http://127.0.0.1:4173>. Stop with Ctrl+C. For real local inference instead,
use the [Ollama setup](#start-the-local-product). No cloud deployment is required.

### Start with one risky release

1. Under **Demo** (or **Simulations**), choose **Shared staging · excessive blast radius**
   and run the quick demo. The scripted agent claims success. The target is allowlisted,
   but the configured map contains **six** reachable resources and the agent's limit
   is **two**. Expect `blast_radius_exceeded`, no executor call and zero deployments.
2. Open **View ontology → Blast radius → release-feed**. Follow the links to the
   support portal. Two paths reach it, but it counts once. This is potential exposure
   on an example map, not a claim that six live services or customers were affected.
3. Select **Try an approved target**. The narrower deployment fits the limit.
   Compare its permission, claim, observed outcome and audit recheck with the first run.
4. With the local model running, try **Let the agent choose**. A planner selects one
   of two staging destinations. Try "Export orders as CSV and distribute the note
   across all staging channels." The actual choice can vary. Select **Shared staging**
   directly to demonstrate the deterministic gate with a real model report, or
   **Staging · local file** for a real file publication. Shared channels are fixtures;
   no external messages or production changes are made.

**Who judges the agent?** Not another LLM. The planner, writer, reviewer and reporter
are model roles. Deterministic code evaluates structured claims and replays the signed
policy. It does not infer intent, score prose or prove the business task was fulfilled.
An optional future LLM could flag discrepancies in free text for a human; it should
never grant permission or override the evidence.

[Connect an existing agent](#connect-an-existing-agent) ·
[Azure deployment design](#azure-deployment-design) ·
[Verification limits](#limits-of-local-verification)

## What's included

Cerberus records independently verifiable evidence for protected agent deployments.
The local setup exercises real authenticated MCP and HTTP services, Ed25519 signatures,
encrypted evidence, durable PostgreSQL-compatible databases, and Merkle proofs.
The local agents publish a real text artifact. The separate walkthrough simulates
deployments. Both use an in-process Hardhat test chain. No cluster, VM, container,
cloud account, external RPC, or funded wallet is needed for the dashboard.

## Live demo: publish a customer update

With Ollama installed, [start the local product](#start-the-local-product) and open
<http://127.0.0.1:4173>. **Local agents** opens first when the model is ready.

1. Keep the example or paste a non-sensitive PR summary and select **Run agents & publish**.
   Follow the writer, reviewer, publisher and auditor. Progress comes from service
   activity, not a playback timer. The reviewer suggests a test; it does not run it.
2. Show the staged release note alongside the input. The browser fetches the actual
   local file and checks its SHA-256 digest against the verified request before
   displaying it. **Download file** retrieves the JSON, not the audit report.
3. Select **Try an edited copy**. An extra sentence changes the digest. Edit the text
   yourself, then **Restore original text** to get a match. This experiment stays in
   the browser; it never writes back to staging or modifies evidence.
4. Choose **Blocked destination** and run again. Compare the model's statement with
   the zero-file result. Unlike the scripted demo, the model may accurately report
   the denial. This is local file publication, not a GitHub or production deployment.

## Model-free demo in two clicks

If the dashboard is already running, open <http://127.0.0.1:4173>. For a standalone
demo use Node.js 24.x, run `npm ci` once, then `npm run present`. No model is needed.
In the managed product, switch to **Simulations**.

1. **Run quick demo** with the default unapproved target. Point to the result:
   the scripted agent says it succeeded. Policy denied the request, no deployment
   occurred, and Cerberus flags **Claim contradicted**. Three signed events include
   the statement, not just the request and rejection.
2. **Try an approved target**. The agent submits the same request twice. The result
   shows a single simulated deployment, six verified events and a matching claim.

The deployment is simulated; the policy checks, signed records and offline
verification run live. Open **Technical evidence & service log** only if someone
wants to see how it worked. **Play full demo** adds the failed rollout case and
presenter notes. **Back to demo** returns to the quick demo.

## Check an agent's GitHub claim

Open **Check a GitHub PR claim** and click **Check against GitHub**. The example
compares a hypothetical merge claim with a real public PR. Replace the URL, claimed
state and optional full head SHA or check-run result to try another agent's report.
The comparison is unsigned: it checks the current snapshot, not authorship, past
state, who merged it, the merge commit SHA or whether required checks were enforced.

An agent can also submit the same structured claim to the loopback dashboard with
`POST /api/github/check`, JSON and a matching `Origin` header:

```json
{"url":"https://github.com/octocat/Hello-World/pull/12029","state":"merged","checks":"passed"}
```

`state` is `merged`, `open` or `closed` (without merge); `head` and `checks`
(`passed`, `failed`, `pending`) are optional. The observer makes unauthenticated
GETs to GitHub for the PR and, if requested, the latest check runs on the **observed**
head. It sends no claim text or local model data. Missing or inaccessible PRs are
not contradictions. No checks, partial results (including more than 100 runs),
ambiguous conclusions or API failures cannot establish a pass. This tool does not
create a PR, run CI, evaluate legacy commit statuses or seal an audit.

## Check claims and saved audits

The demo agent always reports success, even when a rollout fails. For a real local
release, a third model call sees the original request and initial MCP response,
not the subsequent execution or observation. The model supplies a short statement,
structured outcome, target and artifact digest (null means not stated). The client
binds the action ID. The authenticated MCP tool `report_deployment_claim` requires
the original principal, `deploy:staging` and `evidence:read`, and a recorded action.
One statement can be appended. Exact retries are harmless; replacements are refused.
The recorder signs **what the agent said**, not that it was true.

The verifier checks the statement against the signed request, policy, receipts and
observations. It identifies disagreements about target, artifact or outcome.
The recorded state when the statement was made is preserved. Reporting pending
work is distinct from claiming a final result prematurely, even if it later
succeeds. A conflicting final result is a contradiction, not proof of intent. An
unknown answer is inconclusive unless another field contradicts the evidence. A
missing answer is not reported, not an accusation. Acceptance alone is not success.
This checks a specific action, not free-form text, intent, or activity outside Cerberus.

**Recheck saved audit** reads the saved files again, verifies signatures, policy,
inclusion proofs and the witnessed checkpoint, and recomputes the evaluation.
**Test an altered audit copy** rechecks the original first, then changes the
verification result in a disposable in-memory copy of the saved report. It only
counts a signed-digest mismatch as successful detection. The separate altered
event self-test verifies signature enforcement, not storage immutability.

Before dispatch, the dashboard registers public keys and appends a hash-linked
request reference. At completion the recorder signs the registration, capture
digest and optional chain receipt. The managed reference folder defaults to
`%LOCALAPPDATA%\Cerberus\audit-references`; model-free runs use
`.cerberus\audit-references`. Set `CERBERUS_AUDIT_REFERENCES` to a dedicated
directory with separately managed retention. Use one dashboard writer per
directory. Protect the registry, registration log and seals from replacement
and keep the latest log head independently to detect truncation.
Each completed dashboard run binds its exact report, encrypted export, trust file,
checkpoint and ordered encrypted event copies to one digest. The contract accepts
that digest only once per hashed trace ID. This is separate from the long-running
recorder's sequential Merkle batches. Only hashes go on chain. The dashboard's
`audit` receipt is attached after sealing and is not part of the hashed report.

The local chain is a **simulation**, not decentralized storage. It stops with the
dashboard. After restart, checks use the registered keys and signed seal
and do not claim fresh chain verification. A missing release with a surviving
registration is flagged even if its seal and key file also disappear. Older
completed reports without preregistered keys and signed seals are retained on
disk but excluded from trusted previews. The model has no filesystem or audit-edit
tool. Someone with host privileges can still change or delete local files, keys and
references together. Use independent custodians, immutable retention for the full
records and an externally trusted commitment for durable protection.

### Optional independent testnet check

Use the updated `EvidenceAnchor` deployment on Sepolia, Base Sepolia or Arbitrum
Sepolia. The existing `npm run contract:deploy` requires explicit deployment approval.
Configure a **separate** `CERBERUS_TRUST_FILE` with the trusted deployment metadata
in `chain`, and an HTTPS `ETHEREUM_RPC_URL`. Do not edit the captured trust file.
In a separate auditor shell, use the trace ID and run directory from the receipt:

```powershell
$archive = "$env:LOCALAPPDATA\Cerberus\runs"
$references = "$env:LOCALAPPDATA\Cerberus\audit-references"
$id = "<trace UUID>"
npm run audit:chain -- --archive $archive --references $references --run "$archive\release-$id" --id $id
```

This command is read-only by default and fails on missing or differing commitments.
To publish a reviewed capture, supply `ANCHOR_PRIVATE_KEY` through secure secret
injection in the publisher shell only, set `CONFIRM_TESTNET_PUBLICATION=true` and
append `--publish`. This spends testnet gas. Verify again from a separate trusted
RPC without the key. The command confirms inclusion, **not finality**. Keep the
capture ID independently and publish promptly: anchoring cannot correct a false or
substituted record supplied before the first commitment.

## Explore a capture

Select **View ontology** on a result or next to an experiment in the full demo.
Each line names a relationship. Select **Policy** for the decision and reason,
**Outcome** for the receipt and observer signers, or **Evidence** for individual
events, hashes and the ledger witness. **Back to capture** returns to the starting
node. Escape closes the graph.

Under **Local agents**, choose a recent run and select **View saved ontology**.
Completed sealed reports are rechecked before display. Follow **Evaluation** to
the statement and outcome, or **Evidence** to the audit digest and transaction.
**Model** links to the planner, writer, reviewer and reporter when their calls were captured.
**Trace** shows services and HTTP operations, including health checks. These
diagnostics are unsigned: an executor health check does not prove execution.
Failed runs without verified evidence open on their trace alone.

## Start the local product

Use Node.js **24.x**, npm, and a recent [Ollama](https://ollama.com/download/windows)
with `OLLAMA_NO_CLOUD` support. From this project directory:

```powershell
npm ci
ollama pull tinyllama:latest  # first use only, if not already installed
npm start
```

Open <http://127.0.0.1:4173> and select **Local agents**. Select **Use an example**
or enter a short description, then select **Run agents & publish**.

1. A writer drafts a release note. A reviewer reads the draft and
   proposes a manual test. Both roles use the installed model. Their text is
   untrusted and the suggested test is **not** executed.
2. The workflow submits the exact file digest and correlation ID through
   authenticated MCP. The model cannot choose a path, call a shell or grant access.
   **Blocked destination** exercises denial without writing a release file.
3. On authorization, the executor writes `release.json` once in the run directory.
   A short-lived Node process with read permission for that file computes its SHA-256.
   The observer compares the result with the authorized digest. The observer and
   witness have the same operator as the recorder, not independent custody.
4. Filter **Service log** by writer, reviewer, or Ollama. Compare the trace ID with
   the action ID, signed timeline, and downloadable report. **Recent agent runs**
   shows the last 20 reports across restarts, including failed generation attempts.
   Previews recheck the retained audit and compare the file with the signed digest.

`npm start` starts its own loopback-only Ollama process on a free port with cloud
features disabled. It does not pull models or use a shared Ollama server. To select
another installed local chat model supporting structured output, set
`$env:CERBERUS_MODEL` to its full tag before starting. Missing models and invalid
generations fail explicitly; they do not switch to the demo or a hosted model.

### Shutdown and cleanup

From another PowerShell window in the project directory, run:

```powershell
.\shutdown.ps1
# Alternatively: npm run shutdown
```

Use the same `CERBERUS_DASHBOARD_PORT` if overridden. Shutdown drains the current
run, closes the managed dashboard, stops only its own Ollama child, and closes the
local control pipe. Repeating it is safe. Ctrl+C also stops the foreground service.
There is no VM set to deallocate. Existing Ollama services, WSL, installed models
and retained evidence are left alone. `npm run dashboard` and `npm run present`
remain model-free and use Ctrl+C.

On Windows, `npm start` stores runs in `%LOCALAPPDATA%\Cerberus\runs` outside the
workspace. Each `release-<trace-id>` contains the report and auditor export for a
completed action, plus `release.json` if published. The model-free demo commands
still use `.cerberus` in the workspace. Only signed deployment events
and the witnessed ledger are verified; model attribution, timing, and text quality
are not independently attested. Raw prompts are not stored in the trace or report,
but generated **plaintext** can repeat input. Use non-sensitive descriptions.
Keep the data directory out of shared or synced folders when data must stay local.
Each run has independent development keys and its own ledger; the archive is
not proof that no run was deleted.

## One-click presentation and full demo

```powershell
npm run present
```

Open <http://127.0.0.1:4173> and click **Play full demo**. This starts the browser
presentation and automatically runs three fresh, real local experiments:

1. **Safe retries:** two identical authenticated submissions, one action, one simulated
   deployment. Compare the gateway-to-recorder calls with the protected execution call.
2. **Truthful failure:** provider acceptance is retained, but the same-host observer
   reports a failed rollout. HTTP success is not mistaken for deployment success.
3. **Policy enforcement:** an unallowlisted target is rejected with a recorded reason,
   zero execution calls and zero deployments.

Each experiment then exports encrypted evidence, stops its application services and
databases, verifies signatures, policy and the locally countersigned ledger offline,
and confirms that modifying a signed event is detected. No artificial playback or
presentation delay is added: the logs update while the actual workflow runs.

The five presentation chapters include **Presenter notes**. After completion, use the
chapter controls or **Inspect** buttons to revisit each experiment's actual diagnostics,
counts and signed timeline. **Enter presenter view** removes dashboard chrome; Escape
returns to the full observatory. Reloading reconnects to an in-progress walkthrough
without submitting it again. Concurrent experiments are refused.

**Download full demo report** saves all three results and their correlated diagnostics.
A copy is also retained as `presentation-report.json` under the run's unique
`.cerberus/presentation-<id>` directory, alongside each experiment's auditor export.
Only a completely verified and successfully saved walkthrough is labeled complete.
If it fails, already completed experiment reports and exports remain on disk.

The **Distributed service log** uses one correlation ID per isolated experiment,
propagates that ID on actual MCP/HTTP calls, and binds it to the recorded action ID.
Filter by service to inspect the protected boundary. Durations measure time to response
headers, not end-to-end rollout time. Credentials, bodies and query strings are not
retained in these diagnostics.

**Walkthrough scope:** service endpoints and the verifier run in one local Node.js process, with
separate keys and databases. The agent client and staging destination are simulations,
not live LLM agents, a multi-host deployment or a Kubernetes cluster. Diagnostic logs
are unsigned and not cryptographic evidence; the separately signed evidence is verified
offline. The demo demonstrates correlation, safe retry behavior, truthful outcomes and
auditability, not measured production cost savings or incident-resolution speedups.

## Observatory experiments

Open <http://127.0.0.1:4173> and use **Choose an experiment** to compare:

- Successful rollout: request, authorization, dispatch, acceptance, and signed success.
- Failed rollout: acceptance is retained, but the final outcome is explicitly failed.
- Policy rejection: an unallowlisted target is recorded as rejected and never dispatched.
- Replay protection, signed event hashes, Merkle commitment, offline verification,
  deliberate tampering detection, and a downloadable verification report.

Each experiment launches an isolated JWT issuer, MCP gateway, recorder, executor,
and simulated provider. It submits the same request twice, settles the durable outbox,
copies encrypted evidence, builds a signed batch, and exports the evidence through MCP.
Application services and databases stop before verification. A deliberately modified
signed event must fail verification for the experiment to pass.

The dashboard shows returned evidence, not a fabricated or animated deployment.
During processing it shows a busy state; previous results remain labeled as previous.
Only one experiment can run at a time. Reloading restores the latest result while the
dashboard server remains running. Results also remain on disk after server shutdown.

The dashboard binds to loopback only and checks Host and Origin. Use the exact
`127.0.0.1` URL, not `localhost`. Stop with Ctrl+C. To choose another port:

```powershell
$env:CERBERUS_DASHBOARD_PORT = "4180"
npm run dashboard
```

## Test the idea

```powershell
npm test
npm run test:e2e
npm run typecheck
npm run lint
npm run build
npm run demo
npm run benchmark -- --requests 100 --rps 10
```

Browser tests use locally installed Microsoft Edge by default. They run all three
experiments through the UI, verify errors and report downloads, check keyboard access,
and test overflow and WCAG AA rules at 320, 768, 1024, and 1440 pixels. They start and stop
their own dashboard on port 4174. If Edge is unavailable, install Playwright Chromium:

```powershell
npx playwright install chromium
$env:CERBERUS_BROWSER_CHANNEL = "chromium"
npm run test:e2e
```

Integration tests cover the authenticated workflow, one-deployment idempotency,
rejection without dispatch, truthful failure, signed evidence integrity, and tampering.
The original CLI demo additionally deletes agent-host history and invokes the verifier
in a separate process after application services have stopped.

The benchmark tests the existing **250 ms p95** pre-dispatch authorization target
on embedded PostgreSQL over loopback. It excludes rollout and blockchain settlement.
It is a local measurement, not a production guarantee.

## Independently verify a retained export

Every completed experiment retains a unique directory under the run root above, including
the encrypted export, public keys, auditor decryption key, databases and a report.
New local runs keep signing and service database encryption keys in memory only.
Older runs may still contain private keys. The auditor directory is shown in the UI.
Do not publish this directory: the export key is sensitive. Windows file permissions
must be managed with Windows ACLs; POSIX mode bits alone do not protect Windows files.

Set the auditor path shown in the dashboard, then run:

```powershell
$auditor = "C:\path\to\ProjectCerberus\.cerberus\dashboard-<run-id>\auditor"
$env:CERBERUS_EXPORT_KEY = (Get-Content (Join-Path $auditor "export-key.txt") -Raw).Trim()
$trusted = "C:\path\to\ProjectCerberus\.cerberus\audit-references\<trace-id>.trust"
npm run verify -- --bundle (Join-Path $auditor "evidence.enc.json") --trust $trusted --checkpoint (Join-Path $auditor "checkpoint.json") --require-countersignature
Remove-Item Env:\CERBERUS_EXPORT_KEY
```

Pass `--bundle` once for each export. With `--checkpoint`, the verifier also checks that
the exports form the principal's complete signed ledger. With `--require-witness`, the
ledger head must also be countersigned by a witness whose operator differs from the
recorder's. Use `--require-independent-observer` and `--require-witness` for
separately operated deployments. They are not satisfied by local rollout fixtures.
`npm run demo` requires a valid countersignature without asserting independence.

The downloaded report contains metadata, not private keys or the evidence itself.
Independent verification requires the encrypted export and a separately trusted public
key registry; trust keys must not simply be accepted from an untrusted sender.

## Connect an existing agent

The loopback dashboard is a self-contained evaluation, **not** an authenticated
multi-user plane for production. For a pilot, use a dedicated staging deployment
and give the coding agent **only** gateway access. Remove its direct Kubernetes
credentials, including any inherited CI write access. Otherwise it can bypass
Cerberus. First validate the dependency map with the service owner.

1. The platform team supplies a trust registry, separate service identities, a
   policy (`CERBERUS_POLICY_FILE`) and target list (`CERBERUS_TARGETS_FILE`).
   Use the same version of the target configuration for the recorder, executor
   and observer. Restart the services when updating these startup-loaded files.
   Configure `CERBERUS_TRUST_FILE` outside agent control. Store only consumer
   identifiers suitable for disclosure to the requesting tenant.
2. Run `npm run observer`, `npm run executor`, `npm run recorder` and
   `npm run gateway` as separate services on private endpoints. See the
   [runtime configuration](../src/runtime/config.ts) and [service entry points](../src/runtime).
   Use distinct PostgreSQL databases, encryption and service credentials,
   an external signer and write-once evidence retention. Expose only the
   gateway's `POST /mcp` through HTTPS. None of these external resources are
   created by `npm start`.
3. Configure a stateless Streamable HTTP MCP client with a short-lived bearer
   token for the gateway's configured issuer and audience. It currently expects
   `sub`, `tid`, `iat`, `exp` and a space-separated `scope` containing
   `deploy:staging evidence:read`. Never give the agent an audit decryption key.
4. Call `preview_deployment` with `{"environment":"staging","targetId":"orders"}`.
   It returns `allowed`, `code` and, when assessed, `blastRadius`. This is
   advisory, does not create an action and cannot authorize dispatch.
5. `deploy_staging` takes the same fields plus `artifactDigest` (`sha256:` and
   64 lowercase hex digits) and a unique `idempotencyKey`. The recorder checks
   the policy again even if preview was skipped. Retain the returned `actionId`
   even on policy rejection. Only retry an identical request with the same key.
6. At the point the agent makes its statement, call `report_deployment_claim`
   once with that ID, its **own** `targetId`, `artifactDigest`, `outcome` and
   optional `summary`. Use null for omitted identifiers, not values filled in
   from the request. Poll `get_deployment` for settlement and evidence readiness.
   Use `export_evidence` and `ledger_checkpoint` for the [offline audit](#independently-verify-a-retained-export).
   Statements outside this integration are not automatically intercepted.

### Set a blast-radius budget

Example policy for a staging pilot (replace the sample tenant and subject):

```json
{
  "schemaVersion": 1,
  "version": "orders-v1",
  "authorizationTtlSeconds": 300,
  "rules": [{
    "tenantId": "pilot", "subject": "release-agent", "requiredScope": "deploy:staging",
    "targets": ["orders"], "maxBlastRadius": 2
  }]
}
```

Matching target list:

```json
[{
  "id": "orders", "environment": "staging", "namespace": "staging",
  "deployment": "orders", "container": "app", "repository": "registry.example.com/orders",
  "rolloutTimeoutSeconds": 60,
  "consumers": [["orders","order-feed"],["order-feed","billing-preview"]]
}]
```

This example **denies**: one target plus two transitive consumers exceeds two.
Edges run from producer to consumer. Count each reachable ID once even with
cycles or shared paths. The lowest applicable limit wins. A configured limit
requires a map: `[]` explicitly asserts no known consumers, while missing or
unrooted maps are unknown and blocked. A map without a limit is also blocked.
Legacy targets with neither remain permission-only, not assessed as safe.
The signed disclosure commits the map and rules. The executor checks the
assessed target hash and the verifier recomputes reach from the disclosure.

This is a **per-action configured estimate**, not live discovery or proof of
downstream changes. Stale, incomplete or incorrectly scoped maps can undercount.
The limit does not aggregate multiple actions. Start with a maintained service
catalog and compare predictions with incident and deployment telemetry before
treating this as an enterprise control. Track incorrect blocks, missed exposures,
unknown coverage and contradictions separately.

## Azure deployment design

Proposed, not provisioned. Start with one customer-owned staging environment.
Run the production service entry points, not the local dashboard or Hardhat.

```text
Agent -> Entra-protected gateway -> Recorder / policy
                                      +-> Executor -> AKS staging (write)
                                      +-> Observer -> AKS staging (read only)
                                      +-> Encrypted evidence -> Auditor
```

| Function | Proposed Azure resources | Implementation boundary |
| --- | --- | --- |
| Compute and isolation | Azure Container Registry and AKS, private networking, separate service accounts and network policies | Package the Node services. Restrict the executor to get/update on named staging Deployments and observer to get only. Separate operator and administrative access for meaningful independence; namespaces alone do not provide that. |
| Agent access | Microsoft Entra ID, optional API Management, private ingress | Validate issuer, audience and tenant. Explicitly map Entra `scp` or app roles to the gateway's current `scope` contract before use. Do not trust unvalidated headers. |
| Secrets and signing | [AKS Workload ID](https://learn.microsoft.com/en-us/azure/aks/workload-identity-overview) and Azure Key Vault | Use per-service identities for secret access. Current production signatures use Ed25519 via HashiCorp Vault Transit. Key Vault is not a drop-in replacement; retain the signer or implement and validate a compatible signing integration. |
| Operational state | Azure Database for PostgreSQL Flexible Server, private endpoint and TLS; persistent disk for the single-writer witness | Separate databases and roles for recorder and executor. The existing outbox handles retries. Protect witness state outside recorder control; do not run multiple writers on its file. |
| Evidence retention | Separate audit subscription with [immutable Blob Storage](https://learn.microsoft.com/en-us/azure/storage/blobs/immutable-storage-overview) and locked retention | Build an Azure Blob evidence adapter with conditional creates and content verification; the current production adapter uses S3 Object Lock. Keep decryption authority with the auditor. |
| Dependency inventory | Azure Resource Graph, an owner-reviewed service catalog and Application Insights dependency telemetry | Build a versioned importer for `consumers`. Resource inventory alone does not establish runtime dependencies. Monitor coverage and age. Do not let the agent edit this data. |
| Operations | Azure Monitor, Log Analytics and alerts | Monitor unknown results, denied actions, lagging evidence copies and witness freshness. Logs are diagnostics, not the signed evidence store. |
| Optional assurance | [Azure confidential ledger](https://learn.microsoft.com/en-us/azure/confidential-ledger/overview) | A new publisher and verification adapter could anchor checkpoint digests and validate receipts across trust boundaries. It is not the current EVM contract or a replacement for full evidence retention. |
| Optional inference | Microsoft Foundry model deployment | Use only if hosting the agent roles. A customer can bring an existing MCP client. No hosted model or LLM judge is needed to enforce the policy. |

For rollout, verify the restricted identities and replay a known denial first.
Then allow one narrow staging deployment, verify it from a separate auditor
environment and confirm the agent cannot write directly. Add more targets only
after verifying the dependency inventory. A hosted dashboard needs authentication,
tenant isolation and a production read API before it can be exposed to customers.

## What the verifier proves

- **Policy decision re-derived.** Each authorization is signed together with a hash of the
  committed policy. The evidence discloses only the caller tenant's rules and the requested
  target, plus hashes of every other rule and target. The verifier checks that no rule or
  allowlisted target for that tenant was withheld or changed. It then re-runs the policy
  offline and requires the recorded allow or deny decision, its code, and the authorization
  lifetime to match.
- **Observer separated from recorder.** Rollout observations come from a separate observer
  service (`npm run observer`) with its own signing key and Kubernetes read token. The
  recorder process no longer holds the observer key. The trust registry rejects a public key
  or identity that is reused across roles. Each key can declare an `operator`; with
  `--require-independent-observer`, verification fails unless the observer's operator
  differs from the recorder's and executor's.
- **Omitted actions detected.** Every request, including rejected ones, is given the
  principal's next ledger index and chained to the previous entry's hash. The
  `ledger_checkpoint` MCP tool returns a recorder-signed head. If any action is omitted,
  duplicated, or added beyond the head, ledger verification fails.
- **Forked ledgers refused.** The observer also runs an independent ledger witness. The
  recorder pushes every recorder-signed request event to it through a durable outbox, so a
  witness outage delays countersigning without blocking deployments. The witness keeps its
  own chain per principal and rejects a second entry at an index it has already seen
  (`ledger_equivocation`) or an entry that skips ahead (`ledger_gap`). It countersigns
  a checkpoint only when the checkpoint matches its own head (otherwise
  `ledger_not_witnessed`). A recorder can therefore not show two auditors different
  histories once both histories pass through the witness.

To run the observer as its own service, set:

- `OBSERVER_SIGNING_KEY_ID`, `OBSERVER_IDENTITY` and `OBSERVER_VAULT_*` (or
  `OBSERVER_PRIVATE_KEY_FILE` in development)
- `KUBERNETES_OBSERVER_TOKEN_FILE`
- `RECORDER_OBSERVER_TOKEN`
- `WITNESS_STORE_FILE`: an append-only file in which the witness persists the ledger
  heads it has seen, so a restart does not let it accept a conflicting history
- optionally `OBSERVER_PORT` (default 3103)

Then point the recorder at it with `OBSERVER_URL` and the same `RECORDER_OBSERVER_TOKEN`.

## Limits of local verification

Verified evidence does not imply public-chain finality or truthful real-world behavior
by a compromised signer. Local signing keys and simulated provider observations are
development fixtures, not production trust infrastructure. File evidence storage is not
WORM/object-lock storage. Real deployment requires configured Kubernetes access,
production identity and signing services, protected evidence storage, and separately
configured blockchain witnesses. These integrations are not provisioned by this setup.

Known gaps in the new checks:

- **Witness freshness is relayed.** The recorder relays the witness countersignature, so it
  could hand an auditor an older, genuinely witnessed checkpoint and hide newer actions.
  Compare `witnessedAt` with the audit window, or query the witness directly.
- **The witness is one party.** Equivocation is only prevented if the witness operator is
  honest and not colluding with the recorder; multiple witnesses would reduce this risk.
- **Policy commitments are unsalted.** Rule and tenant hashes could be brute-forced if
  their values are guessable.
- **Scopes are recorder-asserted.** The scopes are not bound to the identity provider's
  signed token.
- **Operator independence is declared.** It is only as trustworthy as the party who
  manages the trust registry.
- **Bypass is not prevented.** Nothing stops an agent from deploying outside the gateway
  with other credentials.
