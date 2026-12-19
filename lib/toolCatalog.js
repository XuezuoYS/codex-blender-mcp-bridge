import { defineTool } from './toolSchema.js'
import { INSPECT_DEFAULT_LIMIT, INSPECT_INCLUDES, INSPECT_LIMIT_MAX, INSPECT_SCOPES } from './inspect.js'
import { RENDER_TIMEOUT_MIN_MS, RENDER_TIMEOUT_MAX_MS, RENDER_START_TIMEOUT_MS } from './renderLimits.js'

// Codex can list the tools without starting a Blender session or loading executors.
export const catalog = {
  status: defineTool({
    name: 'blender_mcp_status',
    description:
      "Operates on the user's current live Blender session. " +
      'Call first each turn to bind the target and start a snapshot interval. Reports whether the mcp add-on is reachable and returns version, open file, dirty state, ' +
      'object count, mode, undo limit, current render settings, a read-only performance block ' +
      '(Cycles device type and devices, denoise, color management, threads and samples), ' +
      'the task directories next to the .blend, ' +
      "each snapshot's name, bytes and modified time, the snapshot policy, and how many writes happened since " +
      'the last snapshot. Does not edit the scene. Caches Blender Python information locally. If not connected, the error lists what to check.',
    parameters: {},
  }),
  inspect: defineTool({
    name: 'blender_mcp_inspect',
    description:
      "Operates on the user's current live Blender session. " +
      `Returns a read-only scene query that scales to large scenes: pick a scope (${INSPECT_SCOPES.join(', ')}), ` +
      'filter with name (glob), type and collection, add per-object fields with include, ' +
      `and page with limit (1-${String(INSPECT_LIMIT_MAX)}) and offset. ` +
      'The reply carries paging (totalMatched, returned, offset, nextOffset, truncated) and, when useful, a hint. ' +
      `The default call (scope summary) returns type counts, collection aggregates and ${String(INSPECT_DEFAULT_LIMIT.summary)} sample objects. ` +
      'Read-only: no undo step, no files written. Inspect before editing, and prefer this over blender_mcp_exec for structure questions.',
    parameters: {
      scope: {
        type: 'string',
        enum: INSPECT_SCOPES,
        description: 'Which domain to read; defaults to summary.',
      },
      name: {
        type: 'string',
        description: 'Case-sensitive glob on item names (TJ_*, *Wall_?); applies to objects, collections, materials, lights and cameras.',
      },
      type: {
        type: 'string',
        description: 'Object type filter (MESH, LIGHT, EMPTY...); matched case-insensitively, applies to summary and objects.',
      },
      collection: {
        type: 'string',
        description: 'Collection name; applies to summary and objects.',
      },
      collectionDeep: {
        type: 'boolean',
        description: 'Include objects in child collections (default true).',
      },
      include: {
        type: 'array',
        items: { type: 'string', enum: INSPECT_INCLUDES },
        description: 'Extra per-object fields; empty by default to keep replies small.',
      },
      limit: {
        type: 'integer',
        description: `Items per page (1-${String(INSPECT_LIMIT_MAX)}); defaults to 20 for summary/objects/collections and 50 for materials/lights/cameras.`,
      },
      offset: {
        type: 'integer',
        description: 'Items to skip; use paging.nextOffset for the next page.',
      },
    },
  }),
  exec: defineTool({
    name: 'blender_mcp_exec',
    description:
      "Operates on the user's current live Blender session. " +
      'Runs a short Python snippet inside Blender: before the call an automatic snapshot may be written ' +
      '(snapshot policy: the first write after status, every N writes, and delete-like calls), ' +
      'the plugin pushes one undo step (Ctrl+Z), writes outside the task directory are refused (operator-level writes; ' +
      'C-level data methods are not intercepted), and the call is appended to the task audit log. ' +
      'Pass `readOnly: true` only for inspection code that does not modify the scene: it skips the automatic snapshot, the object diff ' +
      'and the undo step; the plugin still compares a scene fingerprint and pushes one undo step if the call did change something. ' +
      'The reply reports `undoUsage` (plugin pushes this session vs. the Blender preference limit). ' +
      'Never saves the .blend; never opens another file. Use `batch` to run several snippets with one snapshot and one undo step, ' +
      'or `scriptPath` to run a saved `.py` file from the task directory. ' +
      'Static checks and the runtime guard report what they cannot cover in `warnings`; those warnings never refuse a call. ' +
      'Keep each call small and quick and use `result = {...}`; `timeoutMs` overrides the global reply budget (max 10 min). ' +
      'If something fails, report it to the user instead of trying to undo it yourself.',
    parameters: {
      code: { type: 'string', description: 'Python to run in Blender main thread; omit when using batch or scriptPath.' },
      batch: {
        type: 'array',
        items: { type: 'string' },
        description: 'Several Python snippets run in order with one snapshot and one undo step; mutually exclusive with code and scriptPath.',
      },
      scriptPath: {
        type: 'string',
        description:
          'Path to a .py script to run instead of code or batch: relative to this call\'s task directory, or absolute inside it. ' +
          'The file is scanned with the same static checks, its SHA-256 is recorded in the audit log, and the call is refused if the file changes before it is sent.',
      },
      readOnly: {
        type: 'boolean',
        description:
          'True only for inspection code that does not modify the scene: no snapshot, no object diff, no undo step unless the scene actually changed.',
      },
      task: {
        type: 'string',
        required: true,
        description: 'Task name; decides the `.codex-blender-<task>` working directory.',
      },
      description: {
        type: 'string',
        description: 'One sentence on what this change does; stored in the audit log.',
      },
      timeoutMs: { type: 'integer', description: 'Optional reply timeout in milliseconds (capped at 10 minutes).' },
    },
  }),
  snapshot: defineTool({
    name: 'blender_mcp_snapshot',
    description:
      "Operates on the user's current live Blender session. " +
      'Writes one extra snapshot of the live session into the task directory (copy=True; the open file and dirty flag ' +
      'are untouched). Use it before a risky step; it also resets the automatic-snapshot interval for this task. ' +
      'Files are named <turn>-<seq>_<label>_<local YYMMDD-HHMMSS>_<session8>.blend, so the label is readable in the ' +
      'task directory and in status. Rotation keeps the configured number of generations. ' +
      'Never saves over the user .blend; the user opens a snapshot in Blender to go back, the plugin never restores one.',
    parameters: {
      task: { type: 'string', required: true, description: 'Task name; decides the task directory.' },
      label: {
        type: 'string',
        description:
          'Optional label; becomes one segment of the snapshot file name (slugified). Defaults to "manual" for an explicit ' +
          'snapshot; automatic snapshots use "auto-<reason>".',
      },
    },
  }),
  capture: defineTool({
    name: 'blender_mcp_capture',
    description:
      "Operates on the user's current live Blender session. " +
      'Takes a full-window screenshot (UI included) of the running Blender window and saves it under the task ' +
      'directory captures/ folder. Read-only for the scene: no undo step, no render settings changed. ' +
      'Unavailable in background mode. If the model cannot display images, only the path is returned.',
    parameters: {
      task: { type: 'string', required: true, description: 'Task name; decides the task directory.' },
      label: { type: 'string', description: 'Optional screenshot label; becomes the file name stem.' },
    },
  }),
  render: defineTool({
    name: 'blender_mcp_render',
    description:
      "Operates on the user's current live Blender session. " +
      'Renders one PNG (preview or production still) with explicit width/height/samples, or the live scene settings when omitted, then restores ' +
      'every render setting it touched (resolution, filepath, format, engine, samples, camera). ' +
      'No undo step, no .blend saved. The first render after starting Blender can take ~20 s to compile shaders, so give it a larger ' +
      'timeoutMs or background: true. ' +
      `\`timeoutMs\` overrides the reply budget for this call (${RENDER_TIMEOUT_MIN_MS}-${RENDER_TIMEOUT_MAX_MS} ms; the config default is 120 s). ` +
      'If the budget runs out, the call returns status "timeout" with a jobId and the render keeps running in Blender; ' +
      'collect it with blender_mcp_render_status instead of starting another render. ' +
      `\`background: true\` returns as soon as the render has started (about ${RENDER_START_TIMEOUT_MS} ms) and is meant for production renders that outlive one tool call. ` +
      'While Blender renders, other blender_mcp_* calls will time out; only blender_mcp_render_status stays usable.',
    parameters: {
      task: { type: 'string', required: true, description: 'Task name; decides the task directory.' },
      width: { type: 'integer', description: 'Preview width; omit to use the live scene setting.' },
      height: { type: 'integer', description: 'Preview height; omit to use the live scene setting.' },
      samples: { type: 'integer', description: 'Preview samples; omit to use the live scene setting.' },
      engine: {
        type: 'string',
        enum: ['BLENDER_EEVEE', 'BLENDER_EEVEE_NEXT', 'CYCLES'],
        description: 'Optional engine override.',
      },
      resolutionPercentage: { type: 'integer', description: 'Optional resolution scale, default 100.' },
      camera: { type: 'string', description: 'Optional camera object name; the scene camera is used when omitted.' },
      label: { type: 'string', description: 'Optional render label; becomes the file name stem.' },
      timeoutMs: {
        type: 'integer',
        description: `Optional reply budget in milliseconds (${RENDER_TIMEOUT_MIN_MS}-${RENDER_TIMEOUT_MAX_MS}); defaults to the configured render timeout. Omit with background: true.`,
      },
      background: {
        type: 'boolean',
        description:
          'Return once the render has started instead of waiting for the PNG. Blender stays busy (the UI may look frozen) until it finishes; poll blender_mcp_render_status. Omit timeoutMs with this.',
      },
    },
  }),
  render_status: defineTool({
    name: 'blender_mcp_render_status',
    description:
      'Reads the render job records under the task directory without talking to Blender, so it also works while Blender is still busy ' +
      'rendering. Reports whether the newest job (or one jobId) is running, finished or failed. When it finished, returns the same fields ' +
      'as blender_mcp_render and attaches the image. Use it after a render returned status "timeout" or "running" (background: true) ' +
      'instead of starting another render. It does not show a percentage; Blender does not expose render progress to Python.',
    parameters: {
      task: { type: 'string', required: true, description: 'Task name used by the render.' },
      jobId: {
        type: 'string',
        description: 'Render job id from a render result (the file stem). Omit to inspect the newest render job in the task directory.',
      },
    },
  }),
  helpers: defineTool({
    name: 'blender_mcp_helpers',
    description:
      'Lists the analysis/validation helpers this plugin can run, with the managed Python environment status, ' +
      'dependencies, readiness and parameter schemas. Read-only: no Blender connection, no files. The environment ' +
      'is fixed at CODEX_HOME/codex-blender-mcp-bridge/python/venv and is installed only by the user in the plugin ' +
      'settings; this tool never installs anything. Maintenance helpers stay hidden unless enabled in config.',
    parameters: {},
  }),
  helper: defineTool({
    name: 'blender_mcp_helper',
    description:
      "Operates on the user's current live Blender session when the helper needs it. " +
      'Runs one catalog helper with structured arguments. Python helpers use the plugin-managed environment; ' +
      'dependency-free helpers may run on Blender\'s own Python. If the environment is missing or incomplete the ' +
      'call returns a "helper-env-*" error with the setup entry point instead of installing anything. The Blender ' +
      'runtime helper runs read-only in Blender. Inputs must be inside the workspace/.blend directory/task directory; ' +
      'outputs land inside the task directory. Never pass scripts or code, only a helper name and arguments.',
    parameters: {
      name: { type: 'string', required: true, description: 'Helper name from blender_mcp_helpers.' },
      task: { type: 'string', required: true, description: 'Task name; decides the task directory.' },
      args: {
        type: 'object',
        additionalProperties: true,
        required: true,
        description: 'Helper arguments keyed by parameter name.',
      },
      timeoutMs: { type: 'integer', description: 'Optional timeout override in milliseconds (capped at 10 minutes).' },
    },
  }),
}

export const blenderTools = Object.values(catalog).map(({ name, description, inputSchema }) => ({
  name, description, inputSchema,
  annotations: { readOnlyHint: ['blender_mcp_status','blender_mcp_inspect','blender_mcp_helpers','blender_mcp_render_status'].includes(name) },
}))
