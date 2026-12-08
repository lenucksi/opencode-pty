/**
 * The policy the web route enforces.
 *
 * A browser talking to the web interface has no conversation for the host's rules
 * to belong to, so this route enforces a policy instead: the user's own permission
 * rules, with deny-by-default. A command nobody allowed does not run, and the
 * refusal names the files that were read and how to allow it.
 *
 * Deliberately scoped to this route rather than installed globally: a plugin tool
 * call has already been approved by the host (or refused there), and a second gate
 * in the daemon would ask the same question twice and answer it with less
 * information. The MCP route installs its own authorizer the same way.
 */

import type { PermissionAuthorizer } from '../../adapters/types.ts'
import { PolicyAuthorizer, readPolicyFile } from '../../plugin/pty/policy-authorizer.ts'
import {
  type PolicyRule,
  policyConfigPaths,
  policyFilePath,
  policyFromEnv,
  readPolicyFromConfigs,
} from '../../plugin/pty/policy.ts'

/** The rules and the explanation of where they came from. */
export function webPolicyAuthorizerOptions(projectDirectory: string = process.cwd()): {
  rules: readonly PolicyRule[]
  defaultEffect: 'deny'
  diagnosis: string
  projectDirectory: string
} {
  const paths = [...policyConfigPaths(projectDirectory), policyFilePath()]
  return {
    rules: [
      ...readPolicyFromConfigs(policyConfigPaths(projectDirectory)),
      ...readPolicyFile(),
      ...policyFromEnv(),
    ],
    defaultEffect: 'deny',
    projectDirectory,
    diagnosis:
      `web interface; policy files: ${paths.join(', ')}; ` +
      `add {"action":"shell","resource":"*","effect":"allow"} to one of them, or set PTY_PERMISSION to allow commands`,
  }
}

let authorizer: PermissionAuthorizer | null = null

/**
 * The web route's authorizer, built once from the configuration on disk.
 *
 * Read once per process, like the MCP route: a changed rule takes effect on the
 * next start rather than halfway through a request.
 */
export function getWebPolicyAuthorizer(): PermissionAuthorizer {
  authorizer ??= new PolicyAuthorizer(webPolicyAuthorizerOptions())
  return authorizer
}

/** Replace the authorizer (tests) or reset it to the one the configuration gives. */
export function setWebPolicyAuthorizer(next: PermissionAuthorizer | null): void {
  authorizer = next
}
