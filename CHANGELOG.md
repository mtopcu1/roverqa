# Changelog

What changed in each Rover QA release, newest first. Versions follow [semantic versioning](https://semver.org); before 1.0, a minor version (0.2.0) can change behaviour or settings, so read its notes before you upgrade. Images: `ghcr.io/mtopcu1/roverqa/{control,agent,host}:<VERSION>`.

## 0.1.0 (2026-11-30)


### Bug fixes

* **agent:** change symptom check uses the screen after the first try ([#719](https://github.com/mtopcu1/roverqa/issues/719)) ([095d4ff](https://github.com/mtopcu1/roverqa/commit/095d4ff86a9ccf0ee8bbcde749feaf6980384aee))
* **agent:** tool errors send the brain a message, not a stack trace ([#689](https://github.com/mtopcu1/roverqa/issues/689)) ([c780aec](https://github.com/mtopcu1/roverqa/commit/c780aec8c157014d89986edb87d418c7459b20eb))
* **control:** health checks key on the secret name, not a hash of the token ([#711](https://github.com/mtopcu1/roverqa/issues/711)) ([987769b](https://github.com/mtopcu1/roverqa/commit/987769bf86d81e5fca4eb868995cc767066cf9f2))
* **control:** usage counts the paid calls the vision health check makes ([#688](https://github.com/mtopcu1/roverqa/issues/688)) ([26d78ae](https://github.com/mtopcu1/roverqa/commit/26d78ae6665f7ca0c12af9bd7bdaa50a8dfebc93))


### Performance

* **control:** an act step regroups only the flows it changed, not every flow of the project ([#639](https://github.com/mtopcu1/roverqa/issues/639)) ([4b8e6e6](https://github.com/mtopcu1/roverqa/commit/4b8e6e62c98a154a3ae97ae534fd0dbab068b571))


### Documentation

* **docs:** a README tour from launching a run to usage ([#718](https://github.com/mtopcu1/roverqa/issues/718)) ([1bc4fa5](https://github.com/mtopcu1/roverqa/commit/1bc4fa512cd8b86fbea68e9cfcb0afc6b28636bc))
* **docs:** new demo stills and clips for 0.1.0 ([#725](https://github.com/mtopcu1/roverqa/issues/725)) ([12bd903](https://github.com/mtopcu1/roverqa/commit/12bd903faafac0b43d713d0a58090272f97e3f42))
* **docs:** PR titles, release flow and the squash commit format ([#706](https://github.com/mtopcu1/roverqa/issues/706)) ([e227e49](https://github.com/mtopcu1/roverqa/commit/e227e49c80141f1e2e1ff4bd60fdaa6ef96f200c))
* **docs:** SECURITY.md links the private vulnerability report form ([#696](https://github.com/mtopcu1/roverqa/issues/696)) ([f537de5](https://github.com/mtopcu1/roverqa/commit/f537de5c2a818efe9d2ead1fb34d0f58536e8f5a))
* **docs:** the demo recorder covers launch, agent view, personas, queue, repro and usage ([#716](https://github.com/mtopcu1/roverqa/issues/716)) ([462515a](https://github.com/mtopcu1/roverqa/commit/462515a4735d371b306a7218a2bc0c9c138e2eb9))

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
