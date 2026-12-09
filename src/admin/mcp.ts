/**
 * The admin operations over MCP, for harnesses that manage the daemon without
 * OpenCode. Kept separate from `agentterm-mcp`, whose eight PTY tools are an
 * agent-facing contract: adding admin operations there would change what a model
 * sees when it asks for terminal tools.
 *
 * The handlers call `runAdmin` - the same function the CLI calls. There is no
 * second implementation to drift.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import { PtyClient, type PtyClientOptions } from '../client/pty-client.ts'
import { type AdminCommand, type AdminRequest, runAdmin } from './operations.ts'

interface AdminToolDescription {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
  }
  command: AdminCommand
}

const IDS = {
  type: 'array',
  items: { type: 'string' },
  minItems: 1,
  description: 'One or more session ids, as printed by admin_list.',
}

const DIRECTORY = {
  type: 'string',
  description: 'Project directory to count as "own" in the doctor report; defaults to cwd.',
}

const PATTERN = {
  type: 'string',
  description: 'Case-insensitive substring across title, description, command, agent and id.',
}

const STATUS = {
  type: 'string',
  enum: ['running', 'exited', 'killed'],
  description: 'Only sessions in this state.',
}

const LIMIT = {
  type: 'integer',
  minimum: 1,
  maximum: 200,
  description: 'Rows to return (default 50, max 200).',
}

export const ADMIN_TOOLS: AdminToolDescription[] = [
  {
    name: 'admin_list',
    description:
      'List sessions the shared daemon owns, with status, title and command. Defaults to 50 rows; narrow with pattern/status. Read-only.',
    inputSchema: {
      type: 'object',
      properties: { pattern: PATTERN, status: STATUS, limit: LIMIT },
    },
    command: 'list',
  },
  {
    name: 'admin_inspect',
    description: 'Inspect one session: its info, its live details and its recent log. Read-only.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, directory: DIRECTORY },
      required: ['id'],
    },
    command: 'inspect',
  },
  {
    name: 'admin_stop',
    description:
      'Stop one or more running sessions. Does not remove them from the list unless cleanup is set.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: IDS,
        cleanup: { type: 'boolean', description: 'Also discard the session archive.' },
      },
      required: ['ids'],
    },
    command: 'stop',
  },
  {
    name: 'admin_remove',
    description:
      'Remove sessions from the list; running ones are stopped first. Archived ones can be restored.',
    inputSchema: { type: 'object', properties: { ids: IDS }, required: ['ids'] },
    command: 'remove',
  },
  {
    name: 'admin_restart',
    description: 'Restart the shared daemon. This ends ALL sessions it owns - use it deliberately.',
    inputSchema: { type: 'object', properties: {} },
    command: 'restart',
  },
  {
    name: 'admin_doctor',
    description:
      'Report daemon socket, pid file and published web-server origins. Distinguishes a foreign live instance from a stale record and lists duplicates. Read-only; never starts a daemon.',
    inputSchema: { type: 'object', properties: { directory: DIRECTORY } },
    command: 'doctor',
  },
]

/** The tool list, in the shape MCP asks for. */
export function adminToolList(): {
  name: string
  description: string
  inputSchema: AdminToolDescription['inputSchema']
}[] {
  return ADMIN_TOOLS.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }))
}

/** The request one tool call makes. Shared with the tests. */
export function adminRequestFrom(
  tool: AdminToolDescription,
  args: Record<string, unknown>
): AdminRequest {
  const ids = Array.isArray(args.ids)
    ? args.ids.filter((id): id is string => typeof id === 'string')
    : typeof args.id === 'string'
      ? [args.id]
      : []
  return {
    command: tool.command,
    ids,
    cleanup: args.cleanup === true,
    ...(typeof args.directory === 'string' ? { directory: args.directory } : {}),
    ...(typeof args.socketPath === 'string' ? { socketPath: args.socketPath } : {}),
    ...(typeof args.pattern === 'string' ? { pattern: args.pattern } : {}),
    ...(args.status === 'running' || args.status === 'exited' || args.status === 'killed'
      ? { status: args.status }
      : {}),
    ...(typeof args.limit === 'number' && Number.isSafeInteger(args.limit)
      ? { limit: args.limit }
      : {}),
  }
}

export function createAdminMcpServer(options: PtyClientOptions = {}): Server {
  const server = new Server(
    { name: 'agentterm-admin', version: '1.0.0' },
    { capabilities: { tools: {} } }
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: adminToolList() }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = ADMIN_TOOLS.find((candidate) => candidate.name === request.params.name)
    if (tool === undefined) {
      return {
        isError: true,
        content: [{ type: 'text', text: `unknown tool: ${request.params.name}` }],
      }
    }
    const requestArgs = (request.params.arguments ?? {}) as Record<string, unknown>
    const fromArgs = adminRequestFrom(tool, requestArgs)
    const adminRequest: AdminRequest = {
      ...fromArgs,
      ...(fromArgs.socketPath === undefined && options.socketPath !== undefined
        ? { socketPath: options.socketPath }
        : {}),
    }
    const client = new PtyClient({ ...options, origin: 'admin' })
    if (tool.command !== 'doctor') {
      try {
        await client.connect()
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        }
      }
    }
    try {
      const outcome = await runAdmin(client, adminRequest)
      return {
        ...(outcome.ok ? {} : { isError: true }),
        content: [{ type: 'text', text: JSON.stringify(outcome, null, 2) }],
      }
    } finally {
      client.disconnect()
    }
  })

  return server
}
