// Test git is the test's own (imported first by every test file that runs git, directly or through a script or module).
// A throwaway repository's commits must never read the machine's git config: the cloud session's global config signs every
// commit through a remote signing program (commit.gpgsign, gpg.ssh.program), and whenever its signing server answered 503
// the test's commit failed ("fatal: failed to write commit object"): 1 local run in 4 failed a test that way (20 Dec 2026:
// test/offsite.test.mjs "the vault's own verification ..."), while CI, with no such config, stayed green. Under a config
// whose signing always fails, 31 tests in 8 files failed. No global or system config is read (GIT_CONFIG_GLOBAL /dev/null,
// GIT_CONFIG_NOSYSTEM): every child that inherits process.env (git, and the scripts the tests run) is isolated; a child
// started with an env of its own takes GIT_ISOLATE. Identities stay as each test or script sets them (-c user.name, or
// GIT_AUTHOR_* / GIT_COMMITTER_*), as on GitHub's runners, which have no global identity either.
export const GIT_ISOLATE = Object.freeze({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
Object.assign(process.env, GIT_ISOLATE);
