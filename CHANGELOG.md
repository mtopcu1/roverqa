# Changelog

What changed in each Rover QA release, newest first. Versions follow [semantic versioning](https://semver.org); before 1.0, a minor version (0.2.0) can change behaviour or settings, so read its notes before you upgrade. Images: `ghcr.io/mtopcu1/roverqa/{control,agent,host}:<VERSION>`.

## [0.2.0](https://github.com/mtopcu1/roverqa/compare/v0.1.0...v0.2.0) (2026-11-30)


### Features

* **site:** landing page for getrover.me ([#813](https://github.com/mtopcu1/roverqa/issues/813)) ([06fbcf3](https://github.com/mtopcu1/roverqa/commit/06fbcf3e50d697808aeafa24b7de70f5bb60b954))


### Bug fixes

* **agent:** agent.max_buffer_mb now caps the screenshots waiting for upload ([#781](https://github.com/mtopcu1/roverqa/issues/781)) ([d568d60](https://github.com/mtopcu1/roverqa/commit/d568d606410a5d052a2d44a1737933cf9c079b50))
* **agent:** exploration hints count a hovered label however it is spelled, and ask for long text at the length that counts ([#736](https://github.com/mtopcu1/roverqa/issues/736)) ([c46cf27](https://github.com/mtopcu1/roverqa/commit/c46cf271f5d2c688f1075019eadd60c3c05950af))
* **agent:** the agent CLI and doctor explain bad flags and settings instead of crashing ([#802](https://github.com/mtopcu1/roverqa/issues/802)) ([99b0f63](https://github.com/mtopcu1/roverqa/commit/99b0f63e8827338a22e6a86a9005f4ec03dd19a7))
* **agent:** the agent no longer installs extract-zip, which has two unfixed path-traversal advisories ([#791](https://github.com/mtopcu1/roverqa/issues/791)) ([1d63c71](https://github.com/mtopcu1/roverqa/commit/1d63c7130414bac6b2f8b6830b6237989e6f1eeb))
* **agent:** the agent starts with an unreadable outbox state and reports a full disk ([#733](https://github.com/mtopcu1/roverqa/issues/733)) ([5bf0c45](https://github.com/mtopcu1/roverqa/commit/5bf0c458396126a839fdc2c271ea5070817838da))
* **agent:** turning off vision_cost.skip_on_route_prediction now describes every route stop ([#780](https://github.com/mtopcu1/roverqa/issues/780)) ([07ac8d7](https://github.com/mtopcu1/roverqa/commit/07ac8d7171dc71764500271feeb816e14be5ed2a))
* **control:** a blob upload on a full disk answers 507 and leaves no temporary file ([#743](https://github.com/mtopcu1/roverqa/issues/743)) ([3056f73](https://github.com/mtopcu1/roverqa/commit/3056f737bdf9addaa5c3b81830c7c74e56d8f09b))
* **control:** a host self-update that rolls back or never comes back shows as failed ([#734](https://github.com/mtopcu1/roverqa/issues/734)) ([8f73fa7](https://github.com/mtopcu1/roverqa/commit/8f73fa77266d3907e0716c9c7e950563b5058822))
* **control:** an agent works on a project's memory only while it holds a job there ([#766](https://github.com/mtopcu1/roverqa/issues/766)) ([642a091](https://github.com/mtopcu1/roverqa/commit/642a091c758821106b9ec197306477ea6703ecfd))
* **control:** control logs why it rejected a host ([#782](https://github.com/mtopcu1/roverqa/issues/782)) ([1d63921](https://github.com/mtopcu1/roverqa/commit/1d639213da41c660d8cf610075b1228a4f034bda))
* **control:** control's CLIs say what to fix when a port, flag, variable or data dir is wrong ([#797](https://github.com/mtopcu1/roverqa/issues/797)) ([541eba8](https://github.com/mtopcu1/roverqa/commit/541eba88e5a6e1fc853deb3c3777be2fb185d169))
* **control:** credential names are masked in issue titles, commits and exports ([#760](https://github.com/mtopcu1/roverqa/issues/760)) ([74a6775](https://github.com/mtopcu1/roverqa/commit/74a6775da110f67e11c26fbc3a4bc10808455168))
* **control:** GitHub filing errors name the real fix for app and token users ([#796](https://github.com/mtopcu1/roverqa/issues/796)) ([2351448](https://github.com/mtopcu1/roverqa/commit/235144812120cd899812181e9886dc24d714901f))
* **control:** long findings still file as issues, and key fixes and issue text read right ([#801](https://github.com/mtopcu1/roverqa/issues/801)) ([ed3546a](https://github.com/mtopcu1/roverqa/commit/ed3546ab1b7d1a65a0cf5bb40290d71974e80f9c))
* **control:** only the dashboard session manages tokens, and the first password is set from this machine ([#765](https://github.com/mtopcu1/roverqa/issues/765)) ([6d3c7b0](https://github.com/mtopcu1/roverqa/commit/6d3c7b061b837b3b04df5623f29b6c33fa92344e))
* **control:** property tests (fast-check) for masking, paths and untrusted input, and the gaps they found ([#808](https://github.com/mtopcu1/roverqa/issues/808)) ([74824a5](https://github.com/mtopcu1/roverqa/commit/74824a51904b27d4c259f42b56cd18366f09b65c))
* **control:** remove a type cast so the escapes gate passes ([#768](https://github.com/mtopcu1/roverqa/issues/768)) ([1b7f8fe](https://github.com/mtopcu1/roverqa/commit/1b7f8fe524c14ec86c7d2fc1cc6224c3fe564736))
* **control:** the job scheduler runs one pass at a time and a scheduler error no longer drops agent connections ([#740](https://github.com/mtopcu1/roverqa/issues/740)) ([d86104e](https://github.com/mtopcu1/roverqa/commit/d86104e7e9ad2c772f1d4d2a53d0f6dd2e74827f))
* **dashboard:** an ended session keeps unsaved edits, and start, PDF and GitHub errors say what happened ([#800](https://github.com/mtopcu1/roverqa/issues/800)) ([5171cee](https://github.com/mtopcu1/roverqa/commit/5171cee52421fa3a50f716bbe2968604a76a8155))
* **dashboard:** clearer errors for secret deletes, proxy pages, issue filing and rejected settings ([#798](https://github.com/mtopcu1/roverqa/issues/798)) ([d8a81e5](https://github.com/mtopcu1/roverqa/commit/d8a81e5ef1fd33551ad3eab26de42d667ca5238c))
* **dashboard:** host actions keep focus, side actions announce their outcome, charts are named and the L shortcut can be turned off ([#775](https://github.com/mtopcu1/roverqa/issues/775)) ([1121c0c](https://github.com/mtopcu1/roverqa/commit/1121c0c23c297ea61d2f431e0e8cad8f92425103))
* **dashboard:** keyboard and screen-reader users can open runs, sign in, save settings and follow page changes ([#773](https://github.com/mtopcu1/roverqa/issues/773)) ([fbf89de](https://github.com/mtopcu1/roverqa/commit/fbf89dee96b5589fcf05463c9da9b4810d7c9b47))
* **dashboard:** one name for each action, a covered pair review on phones, and health-check calls in Usage ([#748](https://github.com/mtopcu1/roverqa/issues/748)) ([9e165a6](https://github.com/mtopcu1/roverqa/commit/9e165a608d8775f5978b52cef994864703c1d679))
* **dashboard:** the dashboard works on phones and tablets ([#745](https://github.com/mtopcu1/roverqa/issues/745)) ([82a15a4](https://github.com/mtopcu1/roverqa/commit/82a15a4213ba4f7a7e33839ac49c162990d91324))
* **dashboard:** the demo Queue follows control's pipeline rules ([#758](https://github.com/mtopcu1/roverqa/issues/758)) ([c93df60](https://github.com/mtopcu1/roverqa/commit/c93df60f3c843cf6730d32d2dc6b75526fffcb53))
* **deploy:** bootstrap keeps the app instances, app mode and vision key set in the dashboard ([#750](https://github.com/mtopcu1/roverqa/issues/750)) ([476bc08](https://github.com/mtopcu1/roverqa/commit/476bc08e2f846352be5e7e21964dcae57bb5c92a))
* **docs:** the settings reference shows the real default image size for vision endpoints ([#752](https://github.com/mtopcu1/roverqa/issues/752)) ([7529ba2](https://github.com/mtopcu1/roverqa/commit/7529ba2079cdf01878b71db2b24e19776712d4f2))
* **host:** a hung Docker daemon or a full disk at enrollment no longer takes a host out ([#763](https://github.com/mtopcu1/roverqa/issues/763)) ([e088e9f](https://github.com/mtopcu1/roverqa/commit/e088e9f89c68fa299d0983f395b7d1862a42edde))
* **host:** host enrollment and Docker errors say what is wrong and how to fix it ([#795](https://github.com/mtopcu1/roverqa/issues/795)) ([36994d5](https://github.com/mtopcu1/roverqa/commit/36994d515ee329f8aa53b64fbf8a05328a472d35))
* **shared:** a GitHub app origin that is not a URL is a 400, not a 500 ([#807](https://github.com/mtopcu1/roverqa/issues/807)) ([cc67c8e](https://github.com/mtopcu1/roverqa/commit/cc67c8e5c1a94398c119d085205379e5f06f2269))
* **shared:** connection errors say why they failed, not just "fetch failed" ([#792](https://github.com/mtopcu1/roverqa/issues/792)) ([9121a3c](https://github.com/mtopcu1/roverqa/commit/9121a3c8670a3d56bba0b7f8d972b2e422a32d66))


### Documentation

* **docs:** README shows the OpenSSF Best Practices badge ([#811](https://github.com/mtopcu1/roverqa/issues/811)) ([e16db76](https://github.com/mtopcu1/roverqa/commit/e16db76d81427bdd37c3412dcaa179564411b31a))
* **docs:** sections with a clip show only the clip ([#727](https://github.com/mtopcu1/roverqa/issues/727)) ([ec744f3](https://github.com/mtopcu1/roverqa/commit/ec744f3c81f36d44340407af9d554dd98b747fd0))
* **docs:** the agent host steps work with the compose stacks' defaults ([#753](https://github.com/mtopcu1/roverqa/issues/753)) ([8e9f2eb](https://github.com/mtopcu1/roverqa/commit/8e9f2eba938c1d17380a04d3a442fbc1e9667b90))
* **docs:** troubleshooting and quickstart commands that work as written ([#756](https://github.com/mtopcu1/roverqa/issues/756)) ([44d871b](https://github.com/mtopcu1/roverqa/commit/44d871b63561fcb3274661e3cf794980b01bd7b9))
* **docs:** weekly review 2026-11-30 ([#810](https://github.com/mtopcu1/roverqa/issues/810)) ([176de66](https://github.com/mtopcu1/roverqa/commit/176de6699b8dbed67b828ee9da71e7f683e8b407))
* **shared:** the settings reference drops two settings that could never be changed ([#784](https://github.com/mtopcu1/roverqa/issues/784)) ([873f48a](https://github.com/mtopcu1/roverqa/commit/873f48ac02f4277bf8c05c65f17563c291ff3a89))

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
