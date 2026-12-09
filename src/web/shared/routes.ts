export const routes = {
  websocket: {
    path: '/ws',
    methods: ['GET'] as const,
  },
  health: {
    path: '/health',
    methods: ['GET'] as const,
  },
  /**
   * What an unpaired page may know before it holds a token.
   *
   * Public like `/health` and for the same reason - the page that asks has no
   * credential yet - and reduced for the same reason too: the marker, the document
   * version and the build identity. See `src/shared/pairing.ts`.
   */
  pairing: {
    path: '/pairing',
    methods: ['GET'] as const,
  },
  /**
   * Exchange a one-shot pairing ticket for the capability token.
   *
   * A browser navigation cannot carry an `Authorization` header, and the token
   * must not travel in a URL - so the surface that opens an in-app pane mints a
   * single-use ticket, puts only that in the fragment, and the page exchanges it
   * here once. The same store the WebSocket upgrade consumes from (30 s, single
   * use), and every failure answers the same 401.
   */
  pair: {
    path: '/api/pair',
    methods: ['POST'] as const,
  },
  /**
   * A single-use ticket for a WebSocket upgrade.
   *
   * The capability token must not appear in a WebSocket URL - a proxy log or a
   * browser history would keep it - so the client exchanges it here, over an
   * authenticated POST, for a ticket that the upgrade consumes once.
   */
  wsTicket: {
    path: '/api/ws-ticket',
    methods: ['POST'] as const,
  },
  server: {
    path: '/api/server',
    methods: ['GET'] as const,
  },
  /**
   * The daemon, rolled.
   *
   * The daemon is machine state that every opencode instance shares, and the web
   * interface is one of the surfaces that reaches it. It ends every session the
   * daemon owns - the PTY masters belong to that process - so the answer says
   * which pids were involved.
   */
  daemon: {
    path: '/api/daemon/restart',
    methods: ['POST'] as const,
  },
  docs: {
    path: '/api/docs',
    methods: ['GET'] as const,
  },
  /**
   * How commands that pipe output through `| head`/`| tail` are treated.
   *
   * The value lives in the process, not in a file: it is what `pty_spawn` reads for
   * a spawn that carries no override, so a `PUT` changes what the next spawn does.
   */
  outputFiltering: {
    path: '/api/output-filtering',
    methods: ['GET', 'PUT'] as const,
  },
  /**
   * Third-party notices for the docs dialog's Licences tab, generated from
   * `bun pm licenses --json` at build time and served from `dist/licenses.json`.
   */
  licenses: {
    path: '/api/licenses',
    methods: ['GET'] as const,
  },
  sessions: {
    path: '/api/sessions',
    methods: ['GET', 'POST', 'DELETE'] as const,
    /**
     * Collection-level removal, as opposed to `DELETE /api/sessions` which
     * removes everything.
     *
     * `bulk` and `restore` are static segments sitting beside `session.path`'s
     * `:id`. Bun prefers a static segment over a parameter, so these two win
     * over `/api/sessions/:id`; a test pins that down, because the day somebody
     * adds `POST /api/sessions/:id` the two start to mean the same thing.
     */
    bulk: {
      path: '/api/sessions/bulk',
      methods: ['POST'] as const,
    },
    restore: {
      path: '/api/sessions/restore',
      methods: ['POST'] as const,
    },
  },
  parentSessions: {
    path: '/api/parent-sessions',
    methods: ['GET'] as const,
  },
  session: {
    path: '/api/sessions/:id',
    methods: ['GET', 'DELETE'] as const,
    input: {
      path: '/api/sessions/:id/input',
      methods: ['POST'] as const,
    },
    cleanup: {
      path: '/api/sessions/:id/cleanup',
      methods: ['DELETE'] as const,
    },
    log: {
      path: '/api/sessions/:id/log',
      methods: ['GET'] as const,
    },
    /**
     * "What did the program write?", at three levels of fidelity.
     *
     * `raw` is the byte stream, `plain` is that stream with the ANSI escapes
     * stripped, and both are correct answers to that question: `pty_read` reads
     * from them and its tests depend on them. Neither answers "what does it look
     * like?", because the layout of a full-screen program lives in the escape
     * sequences - strip them and every repaint and every colour change stays as
     * text on its own line.
     */
    buffer: {
      raw: {
        path: '/api/sessions/:id/buffer/raw',
        methods: ['GET'] as const,
      },
      plain: {
        path: '/api/sessions/:id/buffer/plain',
        methods: ['GET'] as const,
      },
    },
    /**
     * "What does it look like?" - the answer to the question the pair above
     * cannot answer.
     *
     * Replays the same retained output through the same VT emulator `pty_screen`
     * uses and returns the resulting grid, so a reader with no terminal and no
     * ghostty renderer of its own (a TUI plugin, an HTTP client) sees a screen
     * rather than a transcript. `?cols`/`?rows` render at another geometry
     * without touching the session; omitted, they mean the session's own size,
     * exactly as `pty_screen` does.
     *
     * Deliberately not a `buffer` flavour: this is a different question, not a
     * lower-fidelity copy of the same one.
     */
    screen: {
      path: '/api/sessions/:id/screen',
      methods: ['GET'] as const,
    },
  },
} as const
