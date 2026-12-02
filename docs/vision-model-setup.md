---
reviewed: 2026-11-30
---

# Vision model setup

Rover's eyes and hands (Midscene) need a vision model behind an **OpenAI-compatible endpoint**. Pick one of three options. For anyone setting up Rover.

Deeper: [reference/vision.md](reference/vision.md) (tested vLLM recipe on Windows/WSL2, measured latencies, why each rule exists).

| Option | Needs | Cost | Screenshots leave your network |
|---|---|---|---|
| [A. Self-hosted vLLM](#a-self-hosted-vllm) | An NVIDIA GPU with ≥ 16 GB VRAM | Electricity | No |
| [B. OpenRouter](#b-openrouter) | An OpenRouter account | Per call ([costs.md](costs.md)) | Yes |
| [C. Other OpenAI-compatible endpoints](#c-other-openai-compatible-endpoints) | Depends (Ollama, LM Studio, other providers) | Depends | Depends |

## Rules for every option

| Rule | Why |
|---|---|
| Use an **instruct** (non-thinking) VL model | Thinking variants are several times slower per call |
| Server context **≥ 24 576 tokens** (32k recommended). **Test connection** and Settings → Health check the same limit | A screenshot plus Midscene's re-planning overflows 16k. Many servers default to 4k |
| Keep the model loaded during runs | A cold load can take over a minute |

Rover stores four values per endpoint:

| Value | In `deploy/.env` | In **Settings → Vision models** |
|---|---|---|
| Base URL, ending in `/v1` | `ROVER_VISION_BASE_URL` | Base URL |
| Model, exactly as the server lists it | `ROVER_VISION_MODEL` | Model |
| Midscene family (how click points are parsed) | `ROVER_VISION_FAMILY` (default `qwen3-vl`) | Family |
| API key | `ROVERQA_VISION_API_KEY`: bootstrap moves it to **Settings → Secrets** | API key (a secret) |

> [!NOTE]
> The key always ends up in **Settings → Secrets** as `ROVERQA_VISION_API_KEY`. Control hands it to each agent per job, including agents on [hosts](agent-hosts.md).

## A. Self-hosted vLLM

Recommended for fleets: vLLM batches parallel agents without slowing down.

1. Serve the model (bash, on the GPU machine with vLLM installed):

   ```bash
   vllm serve Qwen/Qwen3-VL-8B-Instruct-FP8 --host 0.0.0.0 --port 8000 --max-model-len 32768 --max-num-seqs 8 --limit-mm-per-prompt '{"image":{"count":1,"width":1920,"height":1080}}'
   ```

   On a 16 GB GPU you need extra memory flags: see the [tested recipe](reference/vision.md#vllm-on-windows-wsl2-tested-recipe).

2. Point Rover at it (`deploy/.env`):

   ```bash
   ROVER_VISION_BASE_URL=http://<GPU_HOST>:8000/v1
   ROVER_VISION_MODEL=Qwen/Qwen3-VL-8B-Instruct-FP8
   ROVERQA_VISION_API_KEY=none
   ```
   - `<GPU_HOST>`: IP or name of the GPU machine **as the agent containers see it** (not `localhost`).

3. In **Settings → Vision models**, set **Max parallel** to your `--max-num-seqs` (default 2).

## B. OpenRouter

No GPU needed. OpenRouter serves many vision models behind one key.

1. Create a key at openrouter.ai (Keys) and add credit.

2. Point Rover at it (`deploy/.env`):

   ```bash
   ROVER_VISION_BASE_URL=https://openrouter.ai/api/v1
   ROVER_VISION_MODEL=qwen/qwen3-vl-8b-instruct
   ROVERQA_VISION_API_KEY=<OPENROUTER_KEY>
   ```
   - `<OPENROUTER_KEY>`: your `sk-or-…` key. Bootstrap copies it into **Settings → Secrets** on every `up`, and agents get it from there. Left at `none`, it keeps a key you saved in the dashboard.

   Already running? Apply it with `docker compose -f deploy/docker-compose.yml up -d --force-recreate bootstrap`.

> [!NOTE]
> Hosted endpoints reserve credit by each call's `max_tokens`. Rover sets a cap on every call (2048 output tokens for Midscene, less for its own checks), so calls don't fail for an "unlimited" reservation.

Before each run, Rover reads the key's balance. The Launch sheet warns below the endpoint's **Minimum balance** (default 1 USD, in **Settings → Vision models**), and refuses the run at or below 0 ([budget preflight](reference/infra-errors.md#budget-preflight)).

> [!WARNING]
> Screenshots of the app under test leave your network. Use test data and test accounts only.

## C. Other OpenAI-compatible endpoints

Anything that speaks `POST /v1/chat/completions` with image input works. Set the same three values as above.

| Server | Base URL | Model | Notes |
|---|---|---|---|
| Ollama | `http://<GPU_HOST>:11434/v1` | `qwen3-vl:8b-instruct` | Set `OLLAMA_CONTEXT_LENGTH=32768`; expose it with `OLLAMA_HOST=0.0.0.0:11434`. `qwen3-vl:8b` is the thinking variant: don't use it |
| Another provider | the provider's `…/v1` URL | the provider's model id | Key in **Settings → Secrets** |

Other model families Midscene supports: set `ROVER_VISION_FAMILY` to `qwen2.5-vl`, `gemini`, `glm-v`, `doubao-vision`, `vlm-ui-tars` or `vlm-ui-tars-doubao-1.5`.

## Max parallel and a fallback endpoint

Each endpoint in **Settings → Vision models** has two scheduling fields. Control enforces both when it hands out a job.

| Field | What control does |
|---|---|
| **Max parallel** | At most this many jobs use the endpoint at once (verification jobs included). More wait in the queue. Default 2; with compose, set `ROVER_VISION_MAX_PARALLEL` in `deploy/.env` |
| **Fallback endpoint** | New jobs go to the fallback while this endpoint fails its health check, or while it is full and the fallback has room |

> [!NOTE]
> The switch happens when a job starts. A running job keeps its endpoint until it ends.

A hosted provider takes many parallel calls: raise **Max parallel** there (for example to the number of host slots). A second model on the same provider makes a good fallback.

> [!IMPORTANT]
> Max parallel caps the whole fleet, not one host: with the default of 2 and one endpoint, at most 2 agents run, however many hosts and slots you add.

## Check it works

```bash
curl -s <BASE_URL>/models -H "authorization: Bearer <KEY>" | head -c 400
```
- `<BASE_URL>`: the base URL from your option, e.g. `http://<GPU_HOST>:8000/v1`.
- `<KEY>`: your key (`none` for a self-hosted server).

You should see your model's id in the list. Then open **Settings → Health** in the dashboard: the vision row shows `ok` (model served, no thinking output, context, a locate probe). The **System** card at the bottom of the sidebar summarises it.

> [!NOTE]
> The no-thinking and locate probes are paid calls on a cloud provider. Health makes them when you press **Test all** or a row's **Test**, when you change the endpoint, and otherwise at most once an hour. It skips them while jobs use the endpoint. Every minute it only reads `GET /models`, which is free. The row's metric says how old the last locate probe is (`image check 12 min ago`). Each answered probe call is recorded as usage with no project: `GET /api/v1/usage/summary` without a project counts them in `health_calls` and adds their tokens to the vision columns.

## Troubleshooting

| Error | Fix |
|---|---|
| Agent steps fail with `fetch failed (getaddrinfo ENOTFOUND <GPU_HOST>)` | The containers can't resolve that name. Use the IP, or add `extra_hosts: ["<GPU_HOST>:<IP>"]` to the `agent` service. |
| Health: `context <N> < 24576` | Raise the server's context (vLLM `--max-model-len 32768`, Ollama `OLLAMA_CONTEXT_LENGTH=32768`). |
| Health: `model produces thinking output` | Serve the instruct variant, or disable thinking on the server. |
| Health: `context length not reported` | Ollama doesn't report it. Set `OLLAMA_CONTEXT_LENGTH=32768`; the row stays `warn` (can't verify). |
| `401 Missing Authentication header` | The key didn't reach the agent. Check the secret `ROVERQA_VISION_API_KEY` exists and the endpoint's **API key** points at it. |
| **Test connection**: `the server refused the API key (401)` | The endpoint got the key and refused it. For an **API key** `secret:<NAME>`, replace the secret `<NAME>` in **Settings → Secrets**. For `env:<NAME>`, set `<NAME>` in control's environment and restart control. |
| `402 … requires more credits, or fewer max_tokens`; the job is `blocked` and the run says **Queue held** | Top up the account. Rover already caps each call, so the balance is (nearly) empty. The run resumes by itself once a balance check passes, or press **Resume** ([circuit breaker](reference/infra-errors.md#circuit-breaker)). |
| `429 … temporarily rate-limited upstream` | OpenRouter's shared pool is busy. For fleets, add your own provider key on OpenRouter (BYOK), or set a **Fallback endpoint**. |
| Health: Vision `chat call failed: <STATUS> <MESSAGE>` | The provider's own message follows the status; the row's fix says what to do for that status (429 rate limit, 404 model id, 5xx provider error). |
| Job fails: `vision endpoint <NAME> failing: <STATUS> …` | The endpoint failed 5 times in a row, so the agent stopped the job instead of running to its deadline. A repro job fails the same way, instead of ending with every attempt inconclusive. Fix the cause in the status (the rows above), check the `Vision · <NAME>` row in **Settings → Health**, or set a fallback endpoint. Control's log has each failure as `agent: tool … failed` with the job id. |
| Jobs stay queued while hosts have free slots | Every job's vision endpoint is at **Max parallel**. Raise it, or set a **Fallback endpoint**. |
| Many missed clicks (`act_failed`) | Check the `Vision · <NAME>` row in **Settings → Health** (it runs a locate probe) and try a larger model if it warns; small targets need the deep-locate pass ([reference/exploration.md](reference/exploration.md#deep-locate)). |

More: [troubleshooting.md](troubleshooting.md).
