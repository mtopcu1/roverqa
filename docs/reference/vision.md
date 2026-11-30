# Vision model: vLLM on Windows (WSL2) and measurements

Reference for people self-hosting the vision model on a Windows PC with an NVIDIA GPU, plus the numbers behind Rover's vision defaults. The user guide is [docs/vision-model-setup.md](../vision-model-setup.md).

**Reference hardware:** one NVIDIA RTX 5080 (16 GB VRAM) in a Windows 11 desktop. Control runs on a separate small Linux machine and reaches the PC over a private network (VPN).

**Model:** `Qwen3-VL-8B-Instruct`
- with **vLLM**: the FP8 build (about 9 GB of weights; the 16-bit model, about 17 GB, doesn't fit in 16 GB). Recommended for fleets: vLLM batches concurrent agents.
- with **Ollama**: `qwen3-vl:8b-instruct` (Q4, about 6 GB). Fine for a single agent. `qwen3-vl:8b` is the *thinking* variant; don't use it.

## vLLM on Windows (WSL2), tested recipe

1. **Dedicated distro** (PowerShell): `wsl --install -d Ubuntu-24.04 --name vllm`, then `wsl -d vllm`.
2. **GPU check:** in WSL, `nvidia-smi` must show the GPU. Never install a Linux NVIDIA *driver*; the Windows driver provides it.
3. **Build tools:** vLLM's GPU kernels compile small helpers at startup (Triton needs a C compiler):
   ```bash
   sudo apt update && sudo apt install -y python3-venv build-essential python3-dev
   ```
4. **vLLM:**
   ```bash
   python3 -m venv ~/vllm && source ~/vllm/bin/activate
   pip install -U vllm
   python -c "import torch; print(torch.version.cuda)"   # e.g. 13.0
   ```
5. **CUDA toolkit matching that version** (needed for `nvcc`; FlashInfer compiles kernels for the fp8 KV cache). Use NVIDIA's `wsl-ubuntu` repository: it ships the toolkit *without* a driver.
   ```bash
   wget https://developer.download.nvidia.com/compute/cuda/repos/wsl-ubuntu/x86_64/cuda-keyring_1.1-1_all.deb
   sudo dpkg -i cuda-keyring_1.1-1_all.deb
   sudo apt update && sudo apt install -y cuda-toolkit-13-0        # match torch.version.cuda
   echo 'export CUDA_HOME=/usr/local/cuda-13.0; export PATH=$CUDA_HOME/bin:$PATH' >> ~/.bashrc
   source ~/.bashrc && nvcc --version
   ```
   Optional, saves minutes on every start: `vllm download-kernels` (FlashInfer's precompiled kernels).
6. **Serve** (16 GB GPU):
   ```bash
   vllm serve Qwen/Qwen3-VL-8B-Instruct-FP8 \
     --host 0.0.0.0 --port 8000 \
     --max-model-len 24576 \
     --gpu-memory-utilization 0.90 \
     --kv-cache-memory=2716763341 \
     --kv-cache-dtype fp8 \
     --max-num-seqs 8 \
     --limit-mm-per-prompt '{"image":{"count":1,"width":1920,"height":1080}}' \
     --mm-processor-kwargs '{"max_pixels":2073600}'
   ```
   What each memory flag does:
   - `--limit-mm-per-prompt` with width/height: vLLM reserves working memory for the *largest* image a model can take, which for Qwen3-VL is huge. Telling it the real screenshot size frees gigabytes. `max_pixels` caps larger inputs at runtime.
   - `--kv-cache-memory`: a fixed context pool (2.53 GiB here, about 37k tokens at fp8). Without it, recent vLLM shrinks the pool after warm-up and may refuse to start. The exact value is printed in vLLM's own error message ("Replace gpu_memory_utilization config with `--kv-cache-memory=…`").
   - `--gpu-memory-utilization`: must stay at or below the free share of the GPU (Windows itself uses about 1.4 GB), otherwise startup fails.
   - `--kv-cache-dtype fp8`: twice the context per GB with negligible quality loss. TurboQuant (`turboquant_4bit_nc`) packs more, but is slower; it isn't needed here, because a vision call is only about 1–1.5k tokens.
   - `--max-num-seqs 8`: requests run in parallel up to this number; more queue up. The context pool is reserved at startup, so overload makes requests wait, it doesn't crash.

   Troubleshooting from our setup:

   | Error | Fix |
   |---|---|
   | `Failed to find C compiler` | step 3 |
   | `Could not find nvcc` | step 5 |
   | `… KV cache is needed, which is larger than the available KV cache memory` | image-size hints, then `--kv-cache-memory`; last resort: lower `--max-model-len` |
   | `Free memory on device … is less than desired GPU memory utilization` | lower `--gpu-memory-utilization`; stop other GPU users (e.g. Ollama) |

7. **Reachable from other machines:** in `%USERPROFILE%\.wslconfig` under `[wsl2]` set `networkingMode=mirrored`, then allow the port through the WSL (Hyper-V) firewall as Administrator:
   ```powershell
   New-NetFirewallHyperVRule -Name vllm -DisplayName "vLLM 8000" -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol TCP -LocalPorts 8000
   ```
   Then `wsl --shutdown`. `.wslconfig` applies to all WSL distros. Test from the other machine: `curl http://<GPU_HOST>:8000/v1/models`.

## Measured

**vLLM, Qwen3-VL-8B-Instruct-FP8, RTX 5080** (one screenshot of 1280×800 per call):

| Test | Result |
|---|---|
| Screen description (about 1,050 input and 300 output tokens) | 4.1 s |
| Same, 4 / 8 requests in parallel | 4.2 s / 4.0 s each (batching) |
| 12 in parallel with `--max-num-seqs 8` | 8 at 4 s, the rest queue (8 s) |
| Locate one element (bounding box) | 1.9 s at full size, 1.1 s at 75% |
| Click target agreement with a reference run (40 targets) | 32/40 at full size and at 75%, 29/40 at 50%; misses were elements smaller than about 50×17 px (use Midscene's deep locate) |
| Title text read correctly (12 screens) | 10–11/12 at every size |

**First spike for comparison: Ollama with the *thinking* variant `qwen3-vl:8b`, Q4:** about 7.5 GB VRAM at 16k context.

| Step part | Median |
|---|---|
| Screen description | 9.6 s |
| Midscene action | 13.5 s |
| Whole step | 24 s |

## Why these rules

| Rule | Reason |
|---|---|
| Instruct, not thinking | Thinking variants generate hidden reasoning on every call: the biggest latency cost in the first spike (24 s per step, see the table above) |
| Context ≥ 24 576 tokens (`MIN_VISION_CONTEXT_TOKENS`: the health check, **Settings → Vision models** → **Test connection** and `doctor` all use it; `doctor` only warns between 24 000 and 24 575) | A screenshot plus prompt plus Midscene's re-planning overflowed 16k in the first spike. Many servers default to 4k and cut input off silently |
| 1280×720 viewport | About 900 image tokens per screenshot. 75 % downscaled screenshots lost no click accuracy or text reading |
| One image per call, temperature 0 for describe | Stateless and repeatable; the structured description is stable at temperature 0 |
| Output cap per call | Hosted endpoints reserve credit by `max_tokens`. Rover caps Midscene's calls at 2048 output tokens and its own calls lower (50–760) |
