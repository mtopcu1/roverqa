# Vision model setup (draft)

> Draft, written while the first spike runs. Measured numbers are filled in from the spike report. The config format is a proposal until M1 ships.

Rover's eyes and hands (Midscene) need a **vision model behind an OpenAI-compatible endpoint**. Rover stores four values:

| Setting | Meaning |
|---|---|
| `vision.base_url` | OpenAI-compatible endpoint, ending in `/v1` |
| `vision.api_key` | key for the endpoint (any non-empty string for local servers) |
| `vision.model` | model name exactly as the server serves it |
| `vision.family` | Midscene model family; selects how click coordinates are parsed (e.g. `qwen3-vl`) |

Rules that apply to every setup:
- **Use an instruct (non-thinking) model.** Thinking variants generate hidden reasoning on every call, which was the biggest latency cost in our first tests.
- **Context ≥ 16k tokens** on the server; **32k recommended.** A screenshot plus prompt plus Midscene's re-planning can overflow 16k. Local servers often default to 4k and cut input off silently. `roverqa doctor` checks this.
- **Keep the model loaded** during runs. A cold load can take over a minute.

---

## A) Self-hosted reference setup (what we run)

**Hardware:** one NVIDIA RTX 5080 (16 GB VRAM) in a Windows 11 desktop. Rover's control server runs on a separate small Linux VPS and reaches the PC over a private network (VPN).

**Model:** `Qwen3-VL-8B-Instruct`
- with **vLLM**: the FP8 build (about 9 GB of weights; the 16-bit model, about 17 GB, doesn't fit in 16 GB). Recommended for fleets: vLLM batches concurrent agents.
- with **Ollama**: `qwen3-vl:8b-instruct` (Q4, about 6 GB). Fine for a single agent and quick starts. Note: `qwen3-vl:8b` is the *thinking* variant; don't use it.

### vLLM on Windows (WSL2)
1. Dedicated distro (PowerShell): `wsl --install -d Ubuntu-24.04 --name vllm`.
2. In WSL: `nvidia-smi` must show the GPU. Don't install a Linux NVIDIA driver; the Windows driver provides it.
3. Install:
   ```bash
   sudo apt update && sudo apt install -y python3-venv
   python3 -m venv ~/vllm && source ~/vllm/bin/activate
   pip install -U vllm
   ```
   Blackwell GPUs (RTX 50xx) need a recent vLLM/CUDA build.
4. Serve:
   ```bash
   vllm serve Qwen/Qwen3-VL-8B-Instruct-FP8 \
     --host 0.0.0.0 --port 8000 \
     --max-model-len 32768 \
     --gpu-memory-utilization 0.85 \
     --limit-mm-per-prompt '{"image":1}'
   ```
5. Reachable from other machines: in `%USERPROFILE%\.wslconfig` under `[wsl2]` set `networkingMode=mirrored`, then allow the port through the WSL (Hyper-V) firewall as Administrator:
   ```powershell
   New-NetFirewallHyperVRule -Name vllm -DisplayName "vLLM 8000" -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol TCP -LocalPorts 8000
   ```
   Then `wsl --shutdown`. `.wslconfig` applies to all WSL distros.

### Ollama alternative
- `ollama pull qwen3-vl:8b-instruct`
- Context: app Settings → Context length (or env `OLLAMA_CONTEXT_LENGTH=32768`).
- Network: app Settings → "Expose Ollama to the network" (or env `OLLAMA_HOST=0.0.0.0:11434`).
- Flash attention: env `OLLAMA_FLASH_ATTENTION=1`.

### Rover config (proposed)
```yaml
vision:
  base_url: http://<gpu-host>:8000/v1      # Ollama: http://<gpu-host>:11434/v1
  api_key: local                            # any non-empty string
  model: Qwen/Qwen3-VL-8B-Instruct-FP8      # Ollama: qwen3-vl:8b-instruct
  family: qwen3-vl
  max_concurrent_agents: 4                  # per endpoint; tune to the GPU
```

### Measured (first spike, Ollama, *thinking* variant; to be redone on instruct)
| Step part | Median |
|---|---|
| Claude decision | 1.4 s |
| Midscene action (locate + click) | 13.5 s |
| Screen description | 9.6 s |
| Whole step | 24 s |
| VRAM (Q4, 16k context) | ~7.5 GB |

_TODO from the spike report: instruct-model numbers, vLLM numbers, click accuracy, description stability, effect of context size on failed actions._

---

## B) Hosted via OpenRouter (no GPU needed)

Any OpenAI-compatible provider works the same way; OpenRouter is one example that offers many vision models behind one key.

```yaml
vision:
  base_url: https://openrouter.ai/api/v1
  api_key: ${OPENROUTER_API_KEY}            # stored in Rover's credentials library, never in config files
  model: qwen/qwen3-vl-8b-instruct          # check the exact model id on openrouter.ai
  family: qwen3-vl
```

- No hardware, nothing to keep warm, scales to any fleet size.
- Costs money per call (each step sends at least one screenshot). _TODO: measured cost per agent-hour._
- Screenshots of the app under test leave your network. Use test data only.
- Other families Midscene supports (Gemini, GPT, Doubao, GLM-V, UI-TARS) work the same way; set `family` accordingly.
