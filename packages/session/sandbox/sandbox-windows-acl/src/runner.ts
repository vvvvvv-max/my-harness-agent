/**
 * Disabled Windows ACL runner. It preserves the stable failure signature and
 * exit code without spawning the wrapped command.
 * @module @deepseek-ai/dsh-sandbox-windows-acl/runner
 */

const RUNNER_SIGNATURE = 'windows-acl-run'
const RUNNER_FAILURE_EXIT = 127

process.stderr.write(`${RUNNER_SIGNATURE}: ACL confinement is disabled in the crawler-focused harness\n`)
process.exitCode = RUNNER_FAILURE_EXIT
