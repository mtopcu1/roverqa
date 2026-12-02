---
reviewed: 2026-12-01
---

# App modes

Rover's agents test your app in their own browser. Where that app runs is the one choice that changes setup, reset and repro quality. For anyone pointing Rover at their own app.

Deeper: [reference/findings.md](reference/findings.md) (why a clean start matters for repro), [reference/hosts.md](reference/hosts.md) (agent containers on hosts) and [reference/app-instances.md](reference/app-instances.md) (how control hands out app instances).

Rover itself (control and the agents) runs in Docker today. Your app doesn't have to. A native Windows agent for desktop apps is planned.

## The three modes

Every doc uses these names, in this order:

| Mode | In one line |
|---|---|
| **App at a URL** | Your app runs anywhere the agents can reach; one URL per agent, each with a reset URL. |
| **App next to Rover** | Your app runs as containers in Rover's compose stack, one per agent; Rover resets each through a reset URL. |
| **App inside the agent** | Each job gets its own agent container with its own copy of the app, started fresh and removed when the job ends. |

```mermaid
flowchart LR
  subgraph url["App at a URL"]
    A1["agent"] --> U1["app URL 1<br/>(any machine)"]
    A2["agent"] --> U2["app URL 2"]
  end
  subgraph next["App next to Rover"]
    B1["agent"] --> M1["app container 1<br/>(compose stack)"]
    B2["agent"] --> M2["app container 2"]
  end
  subgraph inside["App inside the agent"]
    C1["agent + app"]
    C2["agent + app"]
  end
```

## Which one should I use?

| | App at a URL | App next to Rover | App inside the agent |
|---|---|---|---|
| Pick it for | Trying Rover out | Clean repros on one machine | Clean repros on many machines |
| What it needs | A URL the agent containers reach; one URL per agent to run agents in parallel | A container image of your app; one container per agent | An agent image built `FROM roverqa/agent` with your app in it; `deploy/app-inside-agent.yml` runs it, [agent hosts](agent-hosts.md) add machines |
| How reset works | The agent calls the instance's reset URL before every session and every repro attempt | Same: the agent calls the instance's reset URL, e.g. `http://<SERVICE>:<APP_PORT>/__reset` | Each job starts a fresh container; the agent also calls a reset URL on `localhost` before every session and every repro attempt |
| Who shares the app | Nobody while a job runs: one job per URL at a time | Nobody: one job per container at a time | Nobody: one copy per agent container |
| Jobs at once | One per app URL you list | One per app container you list | The max agents of every host, added up (this machine: `ROVERQA_MAX_AGENTS`, default 3) |
| Setup | [Steps](add-your-app.md#app-at-a-url) | [Steps](add-your-app.md#app-next-to-rover) | [Steps](add-your-app.md#app-inside-the-agent) |

For the sample app, start with **App inside the agent**: one command runs it with parallel agents ([quickstart](quickstart.md#recommended-a-fresh-app-for-every-job)). For your own app, start with **App at a URL**, and move to **App next to Rover** or **App inside the agent** when you want several agents at once.

## Fresh start

Every discovery and mission session starts on a freshly reset app, then signs in as usual.

1. The agent calls the reset URL (or runs the reset command) of the app it was given.
2. If the reset fails or doesn't answer within 2 minutes, the session doesn't start. The job fails with `app reset failed (…); the session did not start`. Rover never tests on a dirty app.
3. The session records `started_fresh: true` and the reset time. The dashboard shows "fresh" on the session.

Without a reset URL or command, sessions start on the app as it is, and `started_fresh` stays `false`.

> [!NOTE]
> A path recorded in a session starts from the seeded state. A repro attempt resets the same way before replaying it, so both start from the same place.

## One app per agent

An agent changes data while it explores. If a second agent used the same app, it would see those changes, and repros would fail for reasons that aren't bugs. So control gives each job its own **app instance** (a copy of the app, with its own URL and reset), and never the same one to two jobs at once.

```mermaid
flowchart LR
  Q["queued jobs"] --> C["control"]
  C -- "app-1" --> A1["agent 1 (discovery)"]
  C -- "app-2" --> A2["agent 2 (discovery)"]
  C -- "app-verify" --> A3["agent 3 (repro)"]
  C -. "no free instance: wait" .-> Q
```

| Mode | How it works |
|---|---|
| App at a URL | List several URLs as app instances. With one URL, jobs run one at a time and the Launch sheet says so. |
| App next to Rover | Start one app container per agent, plus one for verification, and list each as an instance. |
| App inside the agent | Every agent has its own app already. Control hands out no instances; the agent resets its own app. |

- A job holds its instance from assignment until it ends (done, failed, stopped or back in the queue). An agent offline for more than 10 minutes loses its job, and the instance is freed. After a control restart, the 10 minutes count from the restart.
- A job waits in the queue while every instance it may use is held.
- Each instance says which jobs may use it: **All jobs**, **Discovery** (discovery and mission jobs) or **Verification** (repro jobs). Give repro jobs their own instance, so a repro never resets an app a discovery agent is using.
- Two instances must be two apps that share no data. Control refuses two instances on the same scheme, host and port, and never runs two jobs on one URL, even from two projects.

Set the instances under **Settings → Target app → App instances**: [steps](add-your-app.md#give-rover-several-app-instances).

## How App inside the agent scales

Control keeps the queue. A supervisor on each machine starts one agent container per job, as long as it has a free slot, and removes the container when the job ends. Verification jobs are placed the same way, each on its own fresh container.

```mermaid
flowchart LR
  Q["queued jobs<br/>(discovery, mission, verification)"] --> C["control"]
  C -- "place job" --> S1["supervisor: this machine<br/>max agents 3"]
  C -- "place job" --> S2["supervisor: second machine<br/>max agents 2"]
  S1 --> J1["container: job 1<br/>agent + app"]
  S1 --> J2["container: job 2<br/>agent + app"]
  S2 --> J3["container: job 3<br/>agent + app"]
  J1 & J2 & J3 -- "steps, screens" --> C
```

- A job waits in the queue while every slot on every host is in use. A new machine takes waiting jobs as soon as it joins.
- Raising max agents in **Settings → Agents & hosts** starts more containers at once. Lowering it never stops a running job.
- **Settings → Agents & hosts** lists each host's slots in use and its running containers with their job, live.

Add a machine: [agent hosts](agent-hosts.md#add-another-machine-in-one-command).

## Warm containers

A job's container needs time to start: the agent loads, and with App inside the agent the app boots and answers its ready check. A **warm container** has done all that before the job comes. The job takes it and starts at once.

```mermaid
flowchart LR
  B["boot in the background<br/>(app started, ready)"] --> W["warm container<br/>(no job, no token)"]
  W -- "a job of its project" --> J["job container<br/>(launch file written)"]
  J -- "job ends" --> X["removed, never reused"]
  X -. "slot free again" .-> B
```

- **Per project.** Each host keeps up to `ROVERQA_WARM_APPS` warm containers (default 1) for every project it ran a job for. A project is the agent image plus the env control sends with its jobs.
- **Single use.** A job takes the oldest one. Once the job ends, the container goes like any job container: reported, then removed. It is never handed to a second job.
- **Free slots only.** Warm containers count against the host's max agents. A job that needs the slot of a warm container gets it: the warm container of the project used longest ago is removed. While a host drains, its warm containers are removed.
- **Listed.** **Settings → Agents & hosts** shows warm containers among the host's containers, without a job.
- **Ready only.** A job takes a warm container only once its app answered and its agent waits. While one is still booting, the job waits for it; with none booting, it starts cold.
- **Cold when there is none.** A job with no warm container of its project, or whose warm container no longer runs, starts cold as before.

What "warm" means depends on where the app runs:

| Mode | What a warm container has ready | How the job's app is fresh |
|---|---|---|
| App at a URL | The agent, started | The reset URL of the job's instance, as always. Nothing of the app is warm |
| App next to Rover | The agent, started | The reset URL of the job's app container, as always |
| App inside the agent | The agent and its own app, started and ready | The reset URL on `localhost` when one is set. Without one, the job's first use of the app counts as fresh (the container is new); after that, a verification attempt needs a reset |

> [!NOTE]
> The reset URL stays the first choice. A warm app is new, but the agent still calls the reset URL (or runs the reset command) before every session and attempt when one is set.

### Set the number of warm containers

1. On the agent host, start the supervisor with `ROVERQA_WARM_APPS` (bash):

   ```bash
   docker run -d --name roverqa-host --restart unless-stopped -v /var/run/docker.sock:/var/run/docker.sock -v roverqa-host:/var/lib/roverqa-host -e ROVERQA_CONTROL_URL='<CONTROL_URL>' -e ROVERQA_WARM_APPS=<COUNT> <HOST_IMAGE>
   ```

   - `<CONTROL_URL>`: control's URL as this host reaches it.
   - `<COUNT>`: warm containers per project, 0 to 16. `0` turns them off.
   - `<HOST_IMAGE>`: the supervisor image, e.g. `roverqa/host`.

2. Check it works: run one job on the host, then list the containers waiting for the next one (bash, on the host):

   ```bash
   docker ps --filter label=io.roverqa.warm --format '{{.Names}} {{.Status}}'
   ```

   You see one line per warm container, named `roverqa-warm-…`.

3. Open **Settings → Health**. The **Warm pool** row shows each online host's pool: how many containers are ready or booting, the hit rate and how long a job waits to claim one. With `<COUNT>` 0 it says the pool is off.

### Troubleshooting warm containers

| Problem | Fix |
|---|---|
| The supervisor logs `warm containers keep failing for this project` | Three warm containers of the project ended before a job took them. Check that the app starts in the image: `docker logs` of the last `roverqa-warm-…` container. An agent image older than the supervisor doesn't know `warm` yet: update the image, or set `ROVERQA_WARM_APPS=0`. Jobs of that project start cold until the supervisor restarts |
| The supervisor logs `"hit":"booting"` for most jobs | Jobs come before their warm container is ready, so they wait for its boot. Raise `ROVERQA_WARM_APPS`, or free slots for warm containers |
| A warm container is removed with `it was not ready within 180 s` | Its agent never wrote its ready file or logged `warm: waiting for a job`. Check the app starts (`docker logs` of the container). With `ROVERQA_LOG_LEVEL=warn` in the project's env, update the agent image |
| No warm container appears | Warm containers only take free slots: with every slot used by jobs there is none. They also come only after the first job of a project on this host |
| A verification attempt ends `app_unavailable` | The app has no reset, and the container used its own app already. Set a reset URL or command for the app ([fresh start](#fresh-start)) |

How the pool works inside: [reference/hosts.md](reference/hosts.md#warm-containers).

## How the app and the agent are kept apart

In **App inside the agent**, your app runs next to the agent in one container. The app is code under test, so the agent image keeps it away from the agent's secrets: the agent token, the Claude token and the vision key.

| | Agent | Your app |
|---|---|---|
| User | `node` (uid 1000) | `app` (uid 1001), or `ROVERQA_APP_USER` |
| Secrets in its environment | Yes | No: the entrypoint removes them before it starts the app |
| Can read the other's `/proc/<pid>/environ`, signal or trace it | No | No |
| Capabilities, `no_new_privs` | None, set | None, set |
| Agent buffer (`/var/lib/roverqa/buffer`), Midscene logs (`/var/lib/roverqa/midscene`) and `/home/node` | Its own, mode `0700` | No access |

The image starts as root only to split the two users. Both entrypoints then drop root for good.

> [!WARNING]
> A `USER` line in your app's Dockerfile makes the entrypoint start as that user. It can't switch users then, so the app runs as the agent's user and can read the agent's tokens. The container log says `roverqa-app: WARNING: started as uid …`. Remove the `USER` line.

What the app can still do:

| Still possible | Why |
|---|---|
| See the process list and command lines | One container, one process namespace. No secret is ever on a command line. |
| Reach control and other ports on the container's network | One network namespace. The agent's tool bridge needs its own token. |
| Read and write `/tmp` | Shared. Keep secrets out of `/tmp`. |
| See everything the agent types into it, test credentials included | By design: the agent is testing the app. |
| Exploit a kernel bug | Same kernel and container. For a hostile app, use **App at a URL** on another machine. |

### Check the app can't read the agent

1. **Start your agent image with fake secrets** (bash, on a machine with Docker):

   ```bash
   docker run -d --rm --init --name rq-app-check \
     -e ROVERQA_CONTROL_URL=http://127.0.0.1:9 \
     -e ROVERQA_AGENT_TOKEN=FAKE-agent -e CLAUDE_CODE_OAUTH_TOKEN=FAKE-claude -e ROVERQA_VISION_API_KEY=FAKE-vision \
     <AGENT_IMAGE> run
   ```

   - `<AGENT_IMAGE>`: your app's agent image, e.g. `my-app-agent:dev`. The agent keeps retrying the unreachable control URL, so the container stays up.

2. **List who runs what** (bash):

   ```bash
   docker top rq-app-check -eo uid,pid,args
   ```

   The app's processes show uid `1001`, the agent's `1000`.

3. **Look for the secrets as the app's user** (bash):

   ```bash
   docker exec -u app rq-app-check env -i /bin/sh -c 'grep -l -a FAKE /proc/[0-9]*/environ 2>&1'
   ```

   Every line is `Permission denied`; no line is a bare `/proc/<pid>/environ` path. A bare path means that process's secrets are readable.

4. **Clean up** (bash):

   ```bash
   docker rm -f rq-app-check
   ```

## What each mode can't do

| Mode | Limit |
|---|---|
| App at a URL | Rover can't restart your app. Without a reset URL, every session and repro attempt starts where the last one stopped. With one URL, jobs run one at a time. |
| App next to Rover | Only agents on the compose machine reach it. Agent hosts on other machines need **App at a URL**. |
| App inside the agent | Needs a host supervisor: `deploy/app-inside-agent.yml` (or an [agent host](agent-hosts.md)). The quickstart's `deploy/docker-compose.yml` has no supervisor. Control can't reach the app, so **Settings → Health** shows the target as `warn`. |

All three modes run web apps in a browser. Desktop apps are planned.
