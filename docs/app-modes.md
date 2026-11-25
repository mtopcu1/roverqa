---
reviewed: 2026-11-25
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
| **App inside the agent** | Each agent container carries its own copy of the app; on [agent hosts](agent-hosts.md) every job starts a fresh one. |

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
| What it needs | A URL the agent containers reach; one URL per agent to run agents in parallel | A container image of your app; one container per agent | An agent image built `FROM roverqa/agent` with your app in it, and [agent hosts](agent-hosts.md) |
| How reset works | The agent calls the instance's reset URL before every session and every repro attempt | Same: the agent calls the instance's reset URL, e.g. `http://<SERVICE>:<APP_PORT>/__reset` | The agent calls a reset URL on `localhost` before every session and every repro attempt; on agent hosts each job also starts a fresh container |
| Who shares the app | Nobody while a job runs: one job per URL at a time | Nobody: one job per container at a time | Nobody: one copy per agent container |
| Jobs at once | One per app URL you list | One per app container you list | One per agent |
| Setup | [Steps](add-your-app.md#app-at-a-url) | [Steps](add-your-app.md#app-next-to-rover) | [Steps](add-your-app.md#app-inside-the-agent) |

Start with **App at a URL**. Move to **App next to Rover** or **App inside the agent** when you want several agents at once.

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
| App at a URL | List several URLs as app instances. With one URL, jobs run one at a time and the run start screen says so. |
| App next to Rover | Start one app container per agent, plus one for verification, and list each as an instance. |
| App inside the agent | Every agent has its own app already. Control hands out no instances; the agent resets its own app. |

- A job holds its instance from assignment until it ends (done, failed, stopped or back in the queue). An agent offline for more than 10 minutes loses its job, and the instance is freed.
- A job waits in the queue while every instance it may use is held.
- Each instance says which jobs may use it: **All jobs**, **Discovery** (discovery and mission jobs) or **Verification** (repro jobs). Give repro jobs their own instance, so a repro never resets an app a discovery agent is using.
- Two instances must be two apps that share no data. Control refuses two instances on the same scheme, host and port, and never runs two jobs on one URL, even from two projects.

Set the instances under **Settings → Target app → App instances**: [steps](add-your-app.md#give-rover-several-app-instances).

## What each mode can't do

| Mode | Limit |
|---|---|
| App at a URL | Rover can't restart your app. Without a reset URL, every session and repro attempt starts where the last one stopped. With one URL, jobs run one at a time. |
| App next to Rover | Only agents on the compose machine reach it. Agent hosts on other machines need **App at a URL**. |
| App inside the agent | A fresh container per job needs [agent hosts](agent-hosts.md): the compose stack's one agent container runs every job (its reset URL still resets the app before each session). Control can't reach the app, so **Settings → Health** shows the target as `warn`. |

All three modes run web apps in a browser. Desktop apps are planned.
