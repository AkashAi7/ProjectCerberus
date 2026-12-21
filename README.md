![Cerberus — Set limits before agents act. Verify what happened.](docs/cerberus.svg)

<p align="center">
  <a href="docs/Cerberus-Intro.mp4"><strong>58-second video</strong></a> &nbsp; · &nbsp;
  <a href="docs/Cerberus-Briefing.pdf">Briefing</a> &nbsp; · &nbsp;
  <a href="docs/Cerberus-Briefing.pptx">Slides with speaker notes</a> &nbsp; · &nbsp;
  <a href="docs/guide.md">Operator guide</a>
</p>

# Cerberus for AI release agents

Cerberus sits between an agent and a staging environment. It can **block a release before it runs** and **check the agent's account of the outcome** against signed events. It works with the Model Context Protocol (MCP).

> **TinyLlama:** “Deploying to shared-staging...”
>
> **Cerberus:** The request had already been rejected. The agent reported `pending`. No file was written.

That discrepancy came from a real local model run. The destination was on the allowlist, but the release could reach **six resources**. The agent was allowed **two**. Cerberus compared the structured status with the recorded state, without asking another model to interpret the sentence.

## Try it locally

From a checkout on **Windows**, open PowerShell with **Node.js 24.x**. The first demo needs no model, cloud account, container or wallet.

```powershell
npm ci
npm run dashboard
```

1. Open [localhost:4173](http://127.0.0.1:4173). Choose **Shared staging · excessive blast radius** and select **Run quick demo**.
2. Open **View ontology → Blast radius**. Follow the release feed and help center to the same support portal. It counts once.
3. Select **Try an approved target**. Compare the two receipts. Stop the dashboard with `Ctrl+C`.

The quick demo uses a scripted agent and simulated deployments. The policy, evidence signing and offline verification run live.

<details>
<summary><strong>Run a real local agent with Ollama instead</strong></summary>

After `npm ci`, stop the model-free dashboard and install [Ollama for Windows](https://ollama.com/download/windows).

```powershell
ollama pull tinyllama:latest
npm start
```

Open **Local agents**. Choose **Staging · local file** to publish a real release note, or **Shared staging · broad reach** to exercise the policy gate. The model's words may vary. The policy limit does not.

Run `npm run shutdown` in another terminal to stop the managed dashboard and its dedicated model process. [Storage, shutdown and cleanup](docs/guide.md#shutdown-and-cleanup)

</details>

## Read the evidence

| Question | Evidence in the saved run |
| :--- | :--- |
| What did the agent request? | An update to `shared-staging` |
| How far could it spread? | One target and five downstream consumers on the configured map |
| What did policy decide? | `blast_radius_exceeded` — no dispatch |
| What did the agent report? | `pending` after the rejection |
| What did the verifier find? | `contradicted` — three signed events establish the order |

[![Capture ontology from the saved run: shared staging and five downstream consumers exceed the two-resource limit.](docs/blast-radius.png)](docs/guide.md#explore-a-capture)

The graph shows **potential reach**, not measured damage. A missing or stale dependency can change the estimate. A contradiction establishes a mismatch, not intent.

## How the control works

```mermaid
flowchart LR
    A[Agent] -->|MCP request| B{Policy and reach}
    B -->|Allowed| C[Executor]
    C --> D[Staging]
    D -->|Read only| E[Observer]
    B -->|Denied| F[Signed history]
    A -->|Reported status| F
    C -->|Dispatch record| F
    E -->|Observed state| F
    F --> G[Offline verifier]
```

The [gateway](src/gateway/mcp.ts) accepts a preview, but the [recorder](src/recorder/recorder.ts) always checks policy again on submission. The [executor](src/executor/executor.ts) checks that the approved target configuration still matches. The [verifier](src/verifier/verify.ts) replays the decision and compares the claim with the signed timeline.

**Pilot boundary:** the local observer, witness and test chain share one operator. For a real deployment, remove direct write access from the agent, maintain the dependency map outside its control, and separate audit custody. Do not expose the local dashboard as a hosted service.

## Where to go next

| Goal | Start here |
| :--- | :--- |
| Present the product | [Guided walkthrough](docs/guide.md#one-click-presentation-and-full-demo) · [Local release desk](docs/guide.md#live-demo-publish-a-customer-update) |
| Connect an existing agent | [MCP setup](docs/guide.md#connect-an-existing-agent) · [Blast-radius policy](docs/guide.md#set-a-blast-radius-budget) |
| Review an audit | [Test an altered copy](docs/guide.md#check-claims-and-saved-audits) · [Verify an export offline](docs/guide.md#independently-verify-a-retained-export) |
| Evaluate deployment | [Proposed Azure architecture](docs/guide.md#azure-deployment-design) · [Trust limits](docs/guide.md#limits-of-local-verification) |
| Work on Cerberus | [Build and test](docs/guide.md#test-the-idea) · [Policy engine](src/core/policy.ts) · [Evidence tests](tests/evidence.test.ts) |
