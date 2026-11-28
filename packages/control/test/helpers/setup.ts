// Vitest setup for control: tests are hermetic (C13). A GitHub token in the developer's or CI's environment must
// never reach a test, which would otherwise send it to the real GitHub API.
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;
