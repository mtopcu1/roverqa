# Changelog

What changed in each Rover QA release, newest first. Versions follow [semantic versioning](https://semver.org); before 1.0, a minor version (0.2.0) can change behaviour or settings, so read its notes before you upgrade. Images: `ghcr.io/mtopcu1/roverqa/{control,agent,host}:<VERSION>`.

### 0.1.0 at a glance: what Rover QA can do (M1 stable)

The first release. Rover QA runs AI agents that use your web app the way a person does, and files the bugs they can reproduce as GitHub issues.

- **Explores through the screen only:** agents look at screenshots, then click and type. No selectors or test scripts, whatever stack the web app uses.
- **Your choice of vision model:** any OpenAI-compatible endpoint, such as self-hosted vLLM or OpenRouter. Claude Code, on your own Claude subscription, plans what to try.
- **A shared map of your app:** agents record the screens, routes and flows they find, and steer towards the parts nobody has explored. You can see and correct the map in the dashboard.
- **Personas and missions:** a preset cast of ten personas (a tech novice, a keyboard-only user, a saboteur, ...) that you can edit. Give a run a goal in plain text, or let the agents explore freely.
- **Confirmed bugs only:** a suspect is replayed on a fresh copy of the app (3 attempts by default) and deduplicated before it becomes a GitHub issue with screenshots and replay steps. You can mark one as by design.
- **GitHub issues through your own GitHub App** or a personal access token. Nothing runs on GitHub's side.
- **Three ways to run your app:** at a URL, next to Rover, or inside the agent, which gives every job its own fresh app.
- **More agents on more machines:** turn any machine with Docker into an agent host that starts a fresh agent container for each job.
- **A live dashboard:** live feed of what each agent sees and does, the map, findings, health checks of every connection, light and dark themes.
- **Cost control:** per-run usage and cost figures, and caps on usage.
- **Self-hosted with Docker Compose:** control, dashboard and agents run on your machines; secrets are encrypted at rest and set in the dashboard.
