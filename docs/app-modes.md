---
reviewed: 2026-11-25
---

# App modes

Rover's agents test your app in their own browser. Where that app runs is the one choice that changes setup, reset and repro quality. For anyone pointing Rover at their own app.

Deeper: [reference/findings.md](reference/findings.md) (why a clean start matters for repro) and [reference/hosts.md](reference/hosts.md) (agent containers on hosts).

Rover itself (control and the agents) runs in Docker today. Your app doesn't have to. A native Windows agent for desktop apps is planned.

## The three modes

Every doc uses these names, in this order:

| Mode | In one line |
|---|---|
| **App at a URL** | Your app runs anywhere the agents can reach; Rover resets it through a reset URL. |
| **App next to Rover** | Your app runs as a container in Rover's compose stack; Rover resets it through a reset URL. |
| **App inside the agent** | Each agent container carries its own copy of the app; on [agent hosts](agent-hosts.md) every job starts a fresh one. |

```mermaid
flowchart LR
  subgraph url["App at a URL"]
    A1["agent"] --> U["your app<br/>(any machine)"]
    A2["agent"] --> U
  end
  subgraph next["App next to Rover"]
    B1["agent"] --> M["your app container<br/>(compose stack)"]
    B2["agent"] --> M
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
| What it needs | A URL the agent containers reach | A container image of your app | An agent image built `FROM roverqa/agent` with your app in it, and [agent hosts](agent-hosts.md) |
| How reset works | The agent calls your reset URL before each repro attempt | Same: the agent calls your reset URL, e.g. `http://<SERVICE>:<APP_PORT>/__reset` | Each job starts a fresh container. Between the attempts of one repro job, the agent calls a reset URL on `localhost` |
| Who shares the app | All agents, and anyone else using it | All agents in the stack | Nobody: one copy per agent container |
| Repro quality | Depends on your reset URL. Other agents and people can change data between attempts | Good with a reset URL. Agents still share one app | Best: nothing else touches the app |
| Setup | [Steps](add-your-app.md#app-at-a-url) | [Steps](add-your-app.md#app-next-to-rover) | [Steps](add-your-app.md#app-inside-the-agent) |

Start with **App at a URL**. Move to **App next to Rover** or **App inside the agent** when flaky findings get in the way.

## What each mode can't do

| Mode | Limit |
|---|---|
| App at a URL | Rover can't restart your app. Without a reset URL, every repro attempt starts where the last one stopped. Agents share one app: parallel repro jobs reset it under each other. Run one agent at a time, or use **App inside the agent**. |
| App next to Rover | Only agents on the compose machine reach it. Agent hosts on other machines need **App at a URL**. Agents share one app: parallel repro jobs reset it under each other. Run one agent at a time, or use **App inside the agent**. |
| App inside the agent | A fresh app per job needs [agent hosts](agent-hosts.md): the compose stack's one agent container runs every job. Control can't reach the app, so **Settings → Health** shows the target as `warn`. |

All three modes run web apps in a browser. Desktop apps are planned.
