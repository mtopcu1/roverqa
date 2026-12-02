# Changelog

What changed in each Rover QA release, newest first. Versions follow [semantic versioning](https://semver.org); before 1.0, a minor version (0.2.0) can change behaviour or settings, so read its notes before you upgrade. Images: `ghcr.io/mtopcu1/roverqa/{control,agent,host}:<VERSION>`.

## [0.3.0](https://github.com/mtopcu1/roverqa/compare/v0.2.0...v0.3.0) (2026-12-02)


### Features

* **agent:** action facts carry every input of an act, and replays perform them all ([#929](https://github.com/mtopcu1/roverqa/issues/929)) ([9ec7cfc](https://github.com/mtopcu1/roverqa/commit/9ec7cfcef762d21abaad59f7168a1cd7c85ca536))
* **agent:** agents run engine verification plans ([#870](https://github.com/mtopcu1/roverqa/issues/870)) ([d2445ef](https://github.com/mtopcu1/roverqa/commit/d2445ef1fe15e844ce7821d6c9aef26dc73f6cb4))
* **agent:** baseline frame on the first act on a new screen ([#879](https://github.com/mtopcu1/roverqa/issues/879)) ([8d47b5b](https://github.com/mtopcu1/roverqa/commit/8d47b5b0fcd2faa4daabbe87e14243eb8b50ac95))
* **agent:** every act reports how the screen came to rest ([#848](https://github.com/mtopcu1/roverqa/issues/848)) ([3063caf](https://github.com/mtopcu1/roverqa/commit/3063caff22a388fa83de4f52c2266e48fc405bbe))
* **agent:** record retries within an act separately and check mission goals before done ([#965](https://github.com/mtopcu1/roverqa/issues/965)) ([ba5f603](https://github.com/mtopcu1/roverqa/commit/ba5f6033702c3febec986fee2bb072723c42ad6f))
* **agent:** replays send action facts like discovery does ([#856](https://github.com/mtopcu1/roverqa/issues/856)) ([1158460](https://github.com/mtopcu1/roverqa/commit/11584601607a6bb4f322691942a551714361a82d))
* **control:** action facts reach the engine through control, in order ([#872](https://github.com/mtopcu1/roverqa/issues/872)) ([eb69f6e](https://github.com/mtopcu1/roverqa/commit/eb69f6ea0518bb4aae4f72e8ad68698a4efaea61))
* **control:** an enabled engine shows on the health page ([#857](https://github.com/mtopcu1/roverqa/issues/857)) ([d217548](https://github.com/mtopcu1/roverqa/commit/d21754834eaaf1499e7641c41a66dc556e4a9c21))
* **control:** cap engine-lead verification per run and screen, and let discovery through after a verification burst ([#934](https://github.com/mtopcu1/roverqa/issues/934)) ([629848e](https://github.com/mtopcu1/roverqa/commit/629848e76d93c8b729fe726956f75ac00a38acf2))
* **control:** control calls the engine over HTTP ([#861](https://github.com/mtopcu1/roverqa/issues/861)) ([9adb1e9](https://github.com/mtopcu1/roverqa/commit/9adb1e97903d59ed7dcd318596dbc674cff8fd12))
* **control:** pull engine leads into the findings flow ([#881](https://github.com/mtopcu1/roverqa/issues/881)) ([827355f](https://github.com/mtopcu1/roverqa/commit/827355f1aefa1a470e839179b223064bf6941344))
* **control:** read act effects, screen elements and revisits from the engine ([#951](https://github.com/mtopcu1/roverqa/issues/951)) ([18fcf53](https://github.com/mtopcu1/roverqa/commit/18fcf53d70b4f55517e738e9a1e15a20e4ea526e))
* **control:** renew the engine hello every 5 minutes and after the engine stops answering ([#925](https://github.com/mtopcu1/roverqa/issues/925)) ([94c469b](https://github.com/mtopcu1/roverqa/commit/94c469b8eed00cf1b3f980b55ec553aad46d024c))
* **control:** screen ids a rebuild retired resolve to today's screen ([#842](https://github.com/mtopcu1/roverqa/issues/842)) ([a86510b](https://github.com/mtopcu1/roverqa/commit/a86510b4eb5ab2b89e5ace5760f5ce25417f5df7))
* **control:** single-use agents are finished once their container is gone, kept in history and out of the counts ([#935](https://github.com/mtopcu1/roverqa/issues/935)) ([65355ee](https://github.com/mtopcu1/roverqa/commit/65355ee8558c275f99f5976d0b31a0629e8db4e1))
* **control:** tell the engine when a user dismisses a warning ([#920](https://github.com/mtopcu1/roverqa/issues/920)) ([472fd99](https://github.com/mtopcu1/roverqa/commit/472fd99b1873e22adb91488eb5f0785353ac138c))
* **control:** use the engine's map and steering only when the engine offers them ([#916](https://github.com/mtopcu1/roverqa/issues/916)) ([13938a5](https://github.com/mtopcu1/roverqa/commit/13938a5f100fe2a6a146d3a7eb213b3608490bdc))
* **dashboard:** Elements and Revisits in the Map's screen panel, and a resizable panel ([#976](https://github.com/mtopcu1/roverqa/issues/976)) ([7d5d271](https://github.com/mtopcu1/roverqa/commit/7d5d271feb75d64b9d79f6db76c11956e9926fd6))
* **dashboard:** finding detail shows the engine's verification report ([#955](https://github.com/mtopcu1/roverqa/issues/955)) ([f88674e](https://github.com/mtopcu1/roverqa/commit/f88674ef259964cab7b6d3f6ad9cca84493d89a4))
* **dashboard:** hide Re-run matching while the engine derives the map ([#933](https://github.com/mtopcu1/roverqa/issues/933)) ([b021613](https://github.com/mtopcu1/roverqa/commit/b0216130382d77d7064616f50e1d2552dc5b13e8))
* **dashboard:** Leads inbox for every engine layer, with sidebar counts ([#956](https://github.com/mtopcu1/roverqa/issues/956)) ([186887f](https://github.com/mtopcu1/roverqa/commit/186887fd09ceb450218b7eec33e8ac3e92949908))
* **dashboard:** Settings › Ruleset tab with shipped rules, own rules and the intuition judge ([#953](https://github.com/mtopcu1/roverqa/issues/953)) ([92a8332](https://github.com/mtopcu1/roverqa/commit/92a833295d8fda7cb92fd62e4536448ff7aadacb))
* **dashboard:** show what each act did in the Live feed and the session player ([#973](https://github.com/mtopcu1/roverqa/issues/973)) ([a21e58f](https://github.com/mtopcu1/roverqa/commit/a21e58f919d278546554b0e7bc17c57e4593f23a))
* **e2e:** TaskBoard gets stars, comments, undo, export and a workload report ([#825](https://github.com/mtopcu1/roverqa/issues/825)) ([2ef4ef6](https://github.com/mtopcu1/roverqa/commit/2ef4ef6f835979f004b2d9ca4f63d59b9617cac5))
* engine part and warm pool health rows, and an Engine cost card on the Overview ([#960](https://github.com/mtopcu1/roverqa/issues/960)) ([baa42fe](https://github.com/mtopcu1/roverqa/commit/baa42fe7cf827567b83737f3ee20d77c1a19c79d))
* **host:** target-app health is checked by the hosts where the app runs ([#977](https://github.com/mtopcu1/roverqa/issues/977)) ([6ee9714](https://github.com/mtopcu1/roverqa/commit/6ee971479ecb5b9709bd305ec6adebad36f86d6d))
* **host:** warm single-use app containers per project ([#877](https://github.com/mtopcu1/roverqa/issues/877)) ([a96abe8](https://github.com/mtopcu1/roverqa/commit/a96abe8669a7c1b10247af1dd3d81372d56ba69b))
* run the public core on the engine's map, warnings and verification ([#900](https://github.com/mtopcu1/roverqa/issues/900)) ([bfd243a](https://github.com/mtopcu1/roverqa/commit/bfd243a093d79347874d874db979096202a0f24e))
* **shared:** action facts list every input of an act and mark looked-at reactions ([#921](https://github.com/mtopcu1/roverqa/issues/921)) ([217ae95](https://github.com/mtopcu1/roverqa/commit/217ae95c19956959d70740475ace8ec753bb3786))
* **shared:** action facts mark retries and repeated inputs; done lists missing mission checks ([#964](https://github.com/mtopcu1/roverqa/issues/964)) ([1943bf2](https://github.com/mtopcu1/roverqa/commit/1943bf2275162c2c3215bc982073e4a84d8a5fb7))
* **shared:** agents carry finished_at once a single-use agent's container is gone ([#932](https://github.com/mtopcu1/roverqa/issues/932)) ([7abaf8d](https://github.com/mtopcu1/roverqa/commit/7abaf8db451afa7878402c310529cb7e4257bb6f))
* **shared:** contract for target-app health checked by hosts ([#972](https://github.com/mtopcu1/roverqa/issues/972)) ([93815fd](https://github.com/mtopcu1/roverqa/commit/93815fd7fa5435c6da4239f9298e0cfac0222340))
* **shared:** engine capabilities for the map, steering, dismissals and plan deadlines ([#910](https://github.com/mtopcu1/roverqa/issues/910)) ([291f50f](https://github.com/mtopcu1/roverqa/commit/291f50f8387aef1281de310ec7e061f9e5d7939a))
* **shared:** engine contracts are version-tolerant and carry what the specs need ([#853](https://github.com/mtopcu1/roverqa/issues/853)) ([dc105b9](https://github.com/mtopcu1/roverqa/commit/dc105b9a04299ed9381a87794500f666e8dae4ed))
* **shared:** engine contracts for action facts, leads, plans and reports ([#833](https://github.com/mtopcu1/roverqa/issues/833)) ([f696118](https://github.com/mtopcu1/roverqa/commit/f69611862d87ce7855a9b30c3e73f1177bfdf670))
* **shared:** engine read views for act effects, screen elements and revisits ([#943](https://github.com/mtopcu1/roverqa/issues/943)) ([731fb4c](https://github.com/mtopcu1/roverqa/commit/731fb4ce0dd16ec57f7b08eaaeca4235b595d244))
* **shared:** one area rule and one screen-name builder for the agent and control ([#831](https://github.com/mtopcu1/roverqa/issues/831)) ([6849b4e](https://github.com/mtopcu1/roverqa/commit/6849b4e01da7998886adfc37823f81fbef8c7813))
* **shared:** optional baseline frame on the action fact ([#871](https://github.com/mtopcu1/roverqa/issues/871)) ([5319a95](https://github.com/mtopcu1/roverqa/commit/5319a95fbb851907e3104758921d75c57623ffa1))
* **shared:** project limits for engine-lead verification and verification bursts, and who derives the map ([#922](https://github.com/mtopcu1/roverqa/issues/922)) ([ad11905](https://github.com/mtopcu1/roverqa/commit/ad119057f5197fa9b72e9a129c80a5f5e66c904c))
* **shared:** read a finding's verification by the engine through the API ([#944](https://github.com/mtopcu1/roverqa/issues/944)) ([1c75543](https://github.com/mtopcu1/roverqa/commit/1c7554300744a61d0553a335a6cd28a8a09b915d))
* **shared:** ruleset settings contract for shipped rules, own rules and the intuition judge ([#946](https://github.com/mtopcu1/roverqa/issues/946)) ([7faf244](https://github.com/mtopcu1/roverqa/commit/7faf244a038b910ae7279231bda986ce3fe16dd0))
* **shared:** shapes for the Leads inbox, engine cost, engine health parts and usage, contrast colours and the warm pool ([#948](https://github.com/mtopcu1/roverqa/issues/948)) ([a79fca4](https://github.com/mtopcu1/roverqa/commit/a79fca4e4c96cda401ac2dd7368388ce98e3d522))
* **shared:** typed infrastructure errors, blocked jobs, a run queue hold, a budget preflight and the engine's round status ([#962](https://github.com/mtopcu1/roverqa/issues/962)) ([da6419b](https://github.com/mtopcu1/roverqa/commit/da6419bf0f6a7a7c373f6ff8026a0fc5797e0d9d))
* typed infrastructure errors, a run queue hold with resume, a budget preflight and async engine rounds ([#969](https://github.com/mtopcu1/roverqa/issues/969)) ([0d00c5c](https://github.com/mtopcu1/roverqa/commit/0d00c5ce6d2320f7bc89f97ce5c4cd260f724f88))


### Bug fixes

* **agent:** a replay times a response the same way discovery does ([#841](https://github.com/mtopcu1/roverqa/issues/841)) ([8788f45](https://github.com/mtopcu1/roverqa/commit/8788f45af7395809fe836b22bcdc91bfc76aa05e))
* **agent:** a typed text's action fact names the field the act clicked ([#918](https://github.com/mtopcu1/roverqa/issues/918)) ([46cf53e](https://github.com/mtopcu1/roverqa/commit/46cf53e6d5ad90d8b85d21b45aa1aa4210775f4c))
* **agent:** time an act's first reaction from the input, not from when the helper returned ([#926](https://github.com/mtopcu1/roverqa/issues/926)) ([4e0c523](https://github.com/mtopcu1/roverqa/commit/4e0c5238ebb2acd44c9df3c7dece4f43cc681fb1))
* **control:** clear the open code scanning alerts ([#893](https://github.com/mtopcu1/roverqa/issues/893)) ([e8085c5](https://github.com/mtopcu1/roverqa/commit/e8085c5b622875429519a61aca69fe1b45568368))
* **control:** GitHub API URL override works only in test mode or for allowlisted hosts ([#855](https://github.com/mtopcu1/roverqa/issues/855)) ([50c607c](https://github.com/mtopcu1/roverqa/commit/50c607c115a594873436ae6b661d72bb571a9d1e))
* **control:** minimise works for findings the engine verified ([#911](https://github.com/mtopcu1/roverqa/issues/911)) ([2dd2dad](https://github.com/mtopcu1/roverqa/commit/2dd2dad3c7a38830912749bed63f6f4be642c52f))
* **control:** one finding per engine lead group, and merge agent suspects with engine leads ([#949](https://github.com/mtopcu1/roverqa/issues/949)) ([3bc570d](https://github.com/mtopcu1/roverqa/commit/3bc570d40ee365abd0c64f9b2ae1df1bdf3a8f71))
* **dashboard:** plain wording for verification reasons, the stored line under Details ([#942](https://github.com/mtopcu1/roverqa/issues/942)) ([799f5db](https://github.com/mtopcu1/roverqa/commit/799f5dbd70b9d74b89a79acc7f884bd93e7785c7))
* **dashboard:** the live feed lists only live agents, and watch opens the session player once a session is over ([#941](https://github.com/mtopcu1/roverqa/issues/941)) ([f884828](https://github.com/mtopcu1/roverqa/commit/f8848281638789dee341d76e3d813611e8eaeb9a))
* **deps:** override ws for engine.io-client to the fixed 8.23 line ([#907](https://github.com/mtopcu1/roverqa/issues/907)) ([0fb59f2](https://github.com/mtopcu1/roverqa/commit/0fb59f2aee8584b5210643f14877118a72910baa))
* **host:** jobs take only ready warm containers, and refills count their slot first ([#930](https://github.com/mtopcu1/roverqa/issues/930)) ([e242e54](https://github.com/mtopcu1/roverqa/commit/e242e544b4c4972f51cb883e4dfdd6b5a2d0ac24))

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
