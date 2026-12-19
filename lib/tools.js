/**
 * The model-facing tool surface.
 *
 * The write pipeline wires handshake → task directory → snapshot → L1
 * static refusal → guarded exec → audit. `status` and `inspect` stay
 * read-only and never create files.
 *
 * @module lib/tools
 */


import { prepareTool } from './toolSchema.js'
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { appendAudit, fileChanged, fileFingerprint } from './audit.js'
import { CaptureError, createCapture, readPngSize } from './capture.js'
import { getHelper, listHelpers, summarizeParams } from './helperCatalog.js'
import { computeReadiness, HELPER_PACKAGES, HelperEnvError } from './helperEnv.js'
import { HelperError, runBlenderHelper, runPythonHelper } from './helperRunner.js'
import { classifyTransportError, HandshakeError, handshake } from './handshake.js'
import { wrapWithGuard } from './guardPayload.js'
import {
  boundInspectValue,
  formatInspect,
  INSPECT_DEFAULT_LIMIT,
  INSPECT_INCLUDES,
  INSPECT_LIMIT_MAX,
  INSPECT_SCOPES,
  inspectCode,
  normalizeInspectArgs,
} from './inspect.js'
import { scanRequest } from './policy.js'
import { ProtocolError } from './protocol.js'
import { OBJECT_NAMES_CODE } from './pythonSnippets.js'
import { createRender, RenderError, RenderTimeoutError, RENDER_START_TIMEOUT_MS, RENDER_TIMEOUT_MAX_MS, RENDER_TIMEOUT_MIN_MS } from './render.js'
import { findRenderJob, readRenderStatusFile, renderJobIdFromStatusName } from './renderStatus.js'
import { assertScriptUnchanged, readTaskScript, ScriptError } from './scriptFile.js'
import { SendGateError } from './sendGate.js'
import { createSnapshot, SnapshotError } from './snapshot.js'
import { looksDestructive } from './snapshotPolicy.js'
import { ensureTaskDir, findTaskDir, isInsideTask, listTaskDirs, resolveTaskRoot } from './taskDir.js'

/** Shown on every `exec` result: the session stays unsaved and undoable. */
export const HANDOFF_HINT =
  'The user session is still unsaved: changes are in the undo history (Ctrl+Z; the plugin pushes one step per write call, and code can push more), ' +
  'the .blend was not written to disk. If anything looks wrong, stop, tell the user what happened, and end the turn.'

/** Undo reasons the read-only exec payload can report. */
const UNDO_REASON_READ_ONLY = 'read-only'
const UNDO_REASON_READ_ONLY_CHANGED = 'read-only-changed'
const UNDO_REASON_READ_ONLY_UNVERIFIED = 'read-only-unverified'

export { OBJECT_NAMES_CODE } from './pythonSnippets.js'

/**
 * @typedef {object} SessionContext
 * @property {string} sessionId
 * @property {string} workspaceDir
 * @property {number} turn
 */

/** @typedef {import('./snapshotPolicy.js').SnapshotTracker} SnapshotState */

/**
 * @typedef {object} BridgeOptions
 * @property {string} host
 * @property {number} port
 * @property {number} connectTimeoutMs
 * @property {number} responseTimeoutMs
 * @property {number} captureTimeoutMs
 * @property {number} renderTimeoutMs
 * @property {number} maxResponseChars
 * @property {{ enabled: boolean, generations: number, on: 'turn'|'write'|'adaptive', everyWrites: number, onDestructive: boolean, compress: boolean, timeoutMs: number }} snapshot
 * @property {{ enabled: boolean }} guard
 * @property {{ enabled: boolean, storeCode: boolean }} audit
 * @property {string} taskRoot
 * @property {'blendFile'|'workspace'} taskRootMode
 * @property {(code: string, options?: { responseTimeoutMs?: number, signal?: AbortSignal }) => Promise<{ response: unknown }>} send
 * @property {(message: string) => void} warn
 * @property {(exec: unknown) => SessionContext} resolveSession
 * @property {SnapshotState} snapshotState
 * @property {(sessionId: string) => number} undoPushCount
 * @property {(sessionId: string) => void} noteUndoPush
 * @property {<T>(task: () => Promise<T>) => Promise<T>} withWriteLock
 * @property {<T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T>} [withSendSlot]
 * @property {(exec: unknown) => Promise<boolean>} imageSupport
 * @property {(filePath: string, mediaType: string, name: string) => Promise<unknown | null>} attachImage
 * @property {import('./renderStats.js').RenderStats} renderStats
 * @property {string} helpersDir
 * @property {{
 *   status: (options?: { refresh?: boolean }) => Promise<import('./helperEnv.js').HelperEnvStatus>,
 *   runtimeFor: (helper: import('./helperCatalog.js').HelperSpec) => Promise<{ python: import('./pythonRuntime.js').PythonRuntime, source: 'venv'|'base' }>,
 *   beginHelper: () => void,
 *   endHelper: () => void,
 *   noteBlenderSession: (info: import('./handshake.js').LiveSessionInfo) => void,
 *   installHint: () => string,
 * }} helperEnv
 * @property {number} helperTimeoutMs
 * @property {number} helperMaxOutputChars
 * @property {boolean} enableMaintenanceHelpers
 * @property {(sessionId: string) => string} knownFilePath
 * @property {(sessionId: string, filePath: string) => void} noteFilePath
 * @property {(sessionId: string) => boolean} timeoutWarning
 * @property {(sessionId: string) => void} noteTimeout
 * @property {(sessionId: string) => void} clearTimeoutNote
 */

/**
 * Build the MCP tool definitions.
 * @param {BridgeOptions} options - connection, storage and locking hooks
 * @returns {unknown[]} registry-ready tool definitions
 */
export function makeTools(options) {
  return [
    prepareTool({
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
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            connected: { type: 'boolean', required: true },
            host: { type: 'string', required: true },
            port: { type: 'integer', required: true },
            blenderVersion: { type: 'string' },
            versionMajorMinor: { type: 'string' },
            filePath: { type: 'string' },
            isDirty: { type: 'boolean' },
            background: { type: 'boolean' },
            objectCount: { type: 'integer' },
            activeScene: { type: 'string' },
            mode: { type: 'string' },
            undoStepLimit: { type: 'integer' },
            pythonVersion: { type: 'string' },
            docs: { type: 'json' },
            renderSettings: { type: 'json' },
            performance: { type: 'json' },
            snapshotPolicy: { type: 'json' },
            taskRoot: { type: 'json' },
            taskRootReason: { type: 'string' },
            taskDirs: { type: 'array', items: { type: 'json' } },
            warnings: { type: 'array', items: { type: 'string' } },
            error: { type: 'json' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: renderStatus(value) }],
      },
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        return await readStatus(options, exec)
      },
    }),

    prepareTool({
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
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: formatInspect(value) }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        return await readInspect(options, args, exec)
      },
    }),

    prepareTool({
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
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            status: { type: 'string', required: true },
            task: { type: 'string', required: true },
            result: { type: 'json' },
            undo: { type: 'json' },
            undoUsage: { type: 'json' },
            guard: { type: 'json' },
            snapshot: { type: 'json' },
            changes: { type: 'json' },
            blocked: { type: 'array', items: { type: 'json' } },
            suggestedPath: { type: 'string' },
            stdout: { type: 'string' },
            stderr: { type: 'string' },
            warnings: { type: 'array', items: { type: 'string' } },
            policyWarnings: { type: 'array', items: { type: 'string' } },
            script: { type: 'json' },
            handoffHint: { type: 'string' },
            error: { type: 'json' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: renderExec(value) }],
      },
      async execute(args, exec) {
        return await options.withWriteLock(() =>
          runExec(options, /** @type {{ code?: string, batch?: string[], scriptPath?: string, task: string, description?: string, timeoutMs?: number, readOnly?: boolean }} */ (args), exec),
        )
      },
    }),

    prepareTool({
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
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            status: { type: 'string', required: true },
            task: { type: 'string', required: true },
            label: { type: 'string' },
            path: { type: 'string' },
            name: { type: 'string' },
            bytes: { type: 'integer' },
            tookMs: { type: 'integer' },
            writesSincePrevious: { type: 'integer' },
            removed: { type: 'array', items: { type: 'string' } },
            warnings: { type: 'array', items: { type: 'string' } },
            handoffHint: { type: 'string' },
            error: { type: 'json' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: renderSnapshot(value) }],
      },
      async execute(args, exec) {
        return await options.withWriteLock(() =>
          runSnapshot(options, /** @type {{ task: string, label?: string }} */ (args), exec),
        )
      },
    }),

    prepareTool({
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
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            status: { type: 'string', required: true },
            task: { type: 'string', required: true },
            path: { type: 'string' },
            bytes: { type: 'integer' },
            width: { type: 'integer' },
            height: { type: 'integer' },
            tookMs: { type: 'integer' },
            image: { type: 'json' },
            warnings: { type: 'array', items: { type: 'string' } },
            error: { type: 'json' },
          },
        },
        render: (_args, value) => renderAttachment(value, 'Screenshot'),
      },
      async execute(args, exec) {
        return await options.withWriteLock(() =>
          runCapture(options, /** @type {{ task: string, label?: string }} */ (args), exec),
        )
      },
    }),

    prepareTool({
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
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            status: { type: 'string', required: true },
            task: { type: 'string', required: true },
            jobId: { type: 'string' },
            statusPath: { type: 'string' },
            state: { type: 'string' },
            background: { type: 'boolean' },
            path: { type: 'string' },
            bytes: { type: 'integer' },
            width: { type: 'integer' },
            height: { type: 'integer' },
            engine: { type: 'string' },
            samples: { type: 'integer' },
            resolutionPercentage: { type: 'integer' },
            timeoutMs: { type: 'integer' },
            elapsedMs: { type: 'integer' },
            estimateSeconds: { type: 'number' },
            tookMs: { type: 'integer' },
            image: { type: 'json' },
            warnings: { type: 'array', items: { type: 'string' } },
            error: { type: 'json' },
          },
        },
        render: (_args, value) => renderAttachment(value, 'Preview render'),
      },
      async execute(args, exec) {
        const renderArgs = /** @type {{ task: string, width?: number, height?: number, samples?: number, engine?: string, resolutionPercentage?: number, camera?: string, label?: string, timeoutMs?: number, background?: boolean }} */ (args)
        if (renderArgs.width !== undefined && (!Number.isInteger(renderArgs.width) || renderArgs.width < 1 || renderArgs.width > 8192)) {
          throw new Error('width must be an integer between 1 and 8192.')
        }
        if (renderArgs.height !== undefined && (!Number.isInteger(renderArgs.height) || renderArgs.height < 1 || renderArgs.height > 8192)) {
          throw new Error('height must be an integer between 1 and 8192.')
        }
        if (renderArgs.samples !== undefined && (!Number.isInteger(renderArgs.samples) || renderArgs.samples < 1 || renderArgs.samples > 10000)) {
          throw new Error('samples must be an integer between 1 and 10000.')
        }
        if (renderArgs.resolutionPercentage !== undefined && (!Number.isInteger(renderArgs.resolutionPercentage) || renderArgs.resolutionPercentage < 1 || renderArgs.resolutionPercentage > 100)) {
          throw new Error('resolutionPercentage must be an integer between 1 and 100.')
        }
        if (
          renderArgs.timeoutMs !== undefined &&
          (!Number.isInteger(renderArgs.timeoutMs) || renderArgs.timeoutMs < RENDER_TIMEOUT_MIN_MS || renderArgs.timeoutMs > RENDER_TIMEOUT_MAX_MS)
        ) {
          throw new Error(`timeoutMs must be an integer between ${RENDER_TIMEOUT_MIN_MS} and ${RENDER_TIMEOUT_MAX_MS}.`)
        }
        if (renderArgs.background !== undefined && typeof renderArgs.background !== 'boolean') {
          throw new Error('background must be a boolean.')
        }
        if (renderArgs.background === true && renderArgs.timeoutMs !== undefined) {
          throw new Error('timeoutMs applies to foreground renders; omit it with background: true.')
        }
        return await options.withWriteLock(() => runRender(options, renderArgs, exec))
      },
    }),

    prepareTool({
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
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            status: { type: 'string', required: true },
            task: { type: 'string', required: true },
            jobId: { type: 'string' },
            statusPath: { type: 'string' },
            state: { type: 'string' },
            background: { type: 'boolean' },
            path: { type: 'string' },
            bytes: { type: 'integer' },
            width: { type: 'integer' },
            height: { type: 'integer' },
            engine: { type: 'string' },
            samples: { type: 'integer' },
            resolutionPercentage: { type: 'integer' },
            timeoutMs: { type: 'integer' },
            startedAtMs: { type: 'integer' },
            elapsedMs: { type: 'integer' },
            estimateSeconds: { type: 'number' },
            tookMs: { type: 'integer' },
            image: { type: 'json' },
            warnings: { type: 'array', items: { type: 'string' } },
            error: { type: 'json' },
          },
        },
        render: (_args, value) => renderRenderStatus(value),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        return await runRenderStatus(options, /** @type {{ task: string, jobId?: string }} */ (args), exec)
      },
    }),

    prepareTool({
      name: 'blender_mcp_helpers',
      description:
        'Lists the analysis/validation helpers this plugin can run, with the managed Python environment status, ' +
        'dependencies, readiness and parameter schemas. Read-only: no Blender connection, no files. The environment ' +
        'is fixed at CODEX_HOME/codex-blender-mcp-bridge/python/venv and is installed only by the user in the plugin ' +
        'settings; this tool never installs anything. Maintenance helpers stay hidden unless enabled in config.',
      parameters: {},
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: renderHelpers(value) }],
      },
      isConcurrencySafe: () => true,
      async execute() {
        return await listHelperCatalog(options)
      },
    }),

    prepareTool({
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
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            status: { type: 'string', required: true },
            helper: { type: 'string' },
            runtime: { type: 'string' },
            task: { type: 'string' },
            report: { type: 'json' },
            stdout: { type: 'string' },
            stderr: { type: 'string' },
            outputs: { type: 'array', items: { type: 'json' } },
            durationMs: { type: 'integer' },
            image: { type: 'json' },
            warnings: { type: 'array', items: { type: 'string' } },
            error: { type: 'json' },
          },
        },
        render: (_args, value) => renderHelperResult(value),
      },
      async execute(args, exec) {
        const helperArgs = /** @type {{ name: string, task: string, args: Record<string, unknown>, timeoutMs?: number }} */ (args)
        return await options.withWriteLock(() => runHelperTool(options, helperArgs, exec))
      },
    }),
  ]
}

/** Action shown when the concurrency gate cannot hand out a slot. */
const BUSY_HINT = 'Wait for the running Blender calls, or raise the concurrency limit in the local settings page (npm run settings).'

/**
 * Run one Blender send while holding a concurrency slot.
 *
 * Read tools are the only ones Codex may run in parallel, so they share one gate;
 * write tools are already serialized by `withWriteLock`.
 *
 * @template T
 * @param {BridgeOptions} options - bridge options
 * @param {() => Promise<T>} task - send to run
 * @param {AbortSignal} [signal] - caller cancellation
 * @returns {Promise<T>} task result
 */
function sendThroughGate(options, task, signal) {
  return options.withSendSlot === undefined ? task() : options.withSendSlot(task, signal)
}

/**
 * @param {unknown} error - status failure
 * @returns {{ kind: string, message: string, actions: string[] }} classified failure
 */
function statusFailure(error) {
  if (error instanceof SendGateError) {
    return { kind: error.kind, message: error.message, actions: error.kind === 'busy' ? [BUSY_HINT] : [] }
  }
  const failure = error instanceof HandshakeError ? error : classifyTransportError(error)
  return { kind: failure.kind, message: failure.message, actions: failure.actions }
}

/**
 * Read live session facts for `status`; connection failures become a value.
 *
 * @param {BridgeOptions} options - connection options
 * @param {unknown} exec - tool execution context
 * @returns {Promise<Record<string, unknown>>} status value
 */
async function readStatus(options, exec) {
  try {
    const session = options.resolveSession(exec)
    const previousFilePath = options.knownFilePath(session.sessionId)
    const signal = signalOf(exec)
    const info = await sendThroughGate(options, () => handshake({ ...options, signal }), signal)
    options.helperEnv.noteBlenderSession(info)
    options.noteFilePath(session.sessionId, info.filePath)
    const rootInfo = resolveTaskRoot({
      filePath: info.filePath,
      workspaceDir: session.workspaceDir,
      taskRoot: options.taskRoot,
      taskRootMode: options.taskRootMode,
    })
    const taskDirs = (await listTaskDirs(rootInfo.root)).map((item) => {
      const gap = options.snapshotState.gapFor(session.sessionId, item.dir)
      return {
        ...item,
        writesSinceSnapshot: gap === null ? null : gap.writesSinceSnapshot,
        lastSnapshotName: gap === null || gap.lastSnapshot === null ? null : gap.lastSnapshot.name,
      }
    })
    /** @type {string[]} */
    const warnings = []
    const pathWarning = pathChangeWarning(previousFilePath, info.filePath)
    if (pathWarning !== '') warnings.push(pathWarning)
    if (info.background) warnings.push('Blender is running in background mode: screenshots are unavailable and undo steps do not accumulate.')
    if (options.timeoutWarning(session.sessionId)) {
      warnings.push('A previous call timed out; the scene may have changed after the reply was lost. Re-inspect before the next write.')
    }
    return {
      connected: true,
      host: options.host,
      port: options.port,
      blenderVersion: info.blenderVersion,
      versionMajorMinor: info.versionMajorMinor,
      filePath: info.filePath,
      isDirty: info.isDirty,
      background: info.background,
      objectCount: info.objectCount,
      activeScene: info.activeScene,
      mode: info.mode,
      undoStepLimit: info.undoStepLimit,
      pythonVersion: info.pythonVersion,
      docs: info.docs,
      renderSettings: info.renderSettings,
      performance: info.performance,
      snapshotPolicy: {
        enabled: options.snapshot.enabled,
        on: options.snapshot.on,
        everyWrites: options.snapshot.everyWrites,
        onDestructive: options.snapshot.onDestructive,
        generations: options.snapshot.generations,
      },
      taskRoot: rootInfo.root,
      taskRootReason: rootInfo.reason,
      taskDirs,
      warnings,
    }
  } catch (error) {
    const failure = statusFailure(error)
    return {
      connected: false,
      host: options.host,
      port: options.port,
      taskRoot: null,
      taskDirs: [],
      warnings: [],
      error: { kind: failure.kind, message: failure.message, actions: failure.actions },
    }
  }
}

/**
 * Run one `inspect` query. Bad arguments throw before anything is sent.
 *
 * @param {BridgeOptions} options - connection options
 * @param {unknown} args - raw tool arguments
 * @param {unknown} exec - tool execution context
 * @returns {Promise<unknown>} inspect value
 */
async function readInspect(options, args, exec) {
  const params = normalizeInspectArgs(args)
  const signal = signalOf(exec)
  try {
    const reply = await sendThroughGate(options, () => options.send(inspectCode(params), { signal }), signal)
    const envelope = readReplyEnvelope(reply.response)
    if (envelope.status !== 'ok') {
      return { status: 'error', error: { message: envelope.message, traceback: envelope.traceback } }
    }
    return boundInspectValue(envelope.result)
  } catch (error) {
    const failure =
      error instanceof SendGateError ? { kind: error.kind, message: error.message } : classifyTransportError(error)
    options.warn(`inspect failed: ${failure.message}`)
    return { status: 'error', error: { kind: failure.kind, message: failure.message } }
  }
}

/**
 * Read up to 500 object names, best-effort.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {AbortSignal} [signal] - caller cancellation signal
 * @returns {Promise<{ names: string[], total: number } | null>} names or null
 */
async function readObjectNames(options, signal) {
  try {
    const reply = await options.send(OBJECT_NAMES_CODE, {
      responseTimeoutMs: Math.min(options.responseTimeoutMs, 15000),
      signal,
    })
    const envelope = readReplyEnvelope(reply.response)
    if (envelope.status !== 'ok' || !isRecord(envelope.result)) return null
    const names = Array.isArray(envelope.result.names) ? envelope.result.names.map(String) : []
    const total = typeof envelope.result.total === 'number' ? envelope.result.total : names.length
    return { names, total }
  } catch (error) {
    options.warn(`object-name query failed: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

/**
 * @param {{ names: string[], total: number }} before - before the write
 * @param {{ names: string[], total: number }} after - after the write
 * @returns {{ objectsAdded: string[], objectsRemoved: string[], objectCountBefore: number, objectCountAfter: number, delta: number }} bounded diff
 */
/**
 * Read the caller's abort signal from a tool execution context.
 *
 * @param {unknown} exec - tool execution context
 * @returns {AbortSignal | undefined} signal when the host provided one
 */
function signalOf(exec) {
  const record = typeof exec === 'object' && exec !== null ? /** @type {Record<string, unknown>} */ (exec) : {}
  return record.signal instanceof AbortSignal ? record.signal : undefined
}

/**
 * Classify a setup failure (handshake, task directory, snapshot) without
 * pretending it came from the socket.
 *
 * @param {unknown} error - failure from handshake or the file system
 * @returns {{ kind: string, message: string, actions?: string[] }} classified failure
 */
function classifySetupError(error) {
  if (error instanceof HandshakeError) return error
  if (error instanceof ProtocolError) {
    const failure = classifyTransportError(error)
    return { kind: failure.kind, message: failure.message, actions: failure.actions }
  }
  return {
    kind: 'filesystem-error',
    message: `Could not prepare the task directory: ${error instanceof Error ? error.message : String(error)}`,
  }
}

/**
 * Summarize helper arguments for the audit trail without keeping secrets.
 *
 * @param {Record<string, unknown>} args - model-supplied helper arguments
 * @returns {Record<string, string>} bounded, redacted summary
 */
function summarizeHelperArgs(args) {
  /** @type {Record<string, string>} */
  const summary = {}
  for (const [key, value] of Object.entries(args)) {
    if (/secret|token|password|passwd|api[-_]?key/i.test(key)) {
      summary[key] = '[redacted]'
      continue
    }
    const text = Array.isArray(value)
      ? value.map(String).join(', ')
      : typeof value === 'string'
        ? value
        : (JSON.stringify(value) ?? String(value))
    summary[key] = text.length > 240 ? `${text.slice(0, 240)}...` : text
  }
  return summary
}

/**
 * Path where Blender usually leaves its crash report.
 *
 * @returns {string} absolute crash-log path candidate
 */
function crashLogHint() {
  const temp = process.env.TEMP || process.env.TMP || tmpdir()
  return path.join(temp, 'blender.crash.txt')
}

/**
 * Warn when the open .blend moved, which usually means autosave recovery.
 *
 * @param {string} previous - last known path
 * @param {string} current - path just reported by Blender
 * @returns {string} warning text, or an empty string
 */
function pathChangeWarning(previous, current) {
  if (previous === '' || current === '' || path.resolve(previous) === path.resolve(current)) return ''
  return `The open .blend path changed from "${previous}" to "${current}" (often autosave recovery). The task root moved with it; check the old and new task directories before writing.`
}

/**
 * Build one Python body that runs several snippets under one guard/undo step.
 *
 * @param {string[]} steps - user snippets
 * @returns {string} Python source
 */
export function batchCode(steps) {
  const source = JSON.stringify(steps)
  return `import traceback
_dsh_ns = {'bpy': bpy, 'result': {}}
_dsh_batch_steps = ${source}
_dsh_batch_results = []
for _dsh_batch_index, _dsh_batch_source in enumerate(_dsh_batch_steps):
    try:
        exec(compile(_dsh_batch_source, '<codex-user-code:%d>' % _dsh_batch_index, 'exec'), _dsh_ns)
        _dsh_batch_results.append({'index': _dsh_batch_index, 'status': 'ok'})
    except BaseException as _dsh_batch_exc:
        _dsh_batch_results.append({
            'index': _dsh_batch_index,
            'status': 'error',
            'error': '{}: {}'.format(type(_dsh_batch_exc).__name__, _dsh_batch_exc),
            'traceback': traceback.format_exc(),
        })
        result = {'steps': _dsh_batch_results, 'result': _dsh_ns.get('result', {})}
        raise
result = {'steps': _dsh_batch_results, 'result': _dsh_ns.get('result', {})}
`
}

/**
 * Lightweight liveness check after a response timeout.
 *
 * A reachable port with a slow ping means "busy/unknown", not "crashed"; only
 * connection-level failures count as unreachable.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {AbortSignal} [signal] - caller cancellation signal
 * @returns {Promise<{ alive: boolean | null, code: string, message: string }>} probe result
 */
async function probeLiveness(options, signal) {
  try {
    const reply = await options.send('result = {"ping": True}', { responseTimeoutMs: 1500, signal })
    const envelope = readReplyEnvelope(reply.response)
    return {
      alive: envelope.status === 'ok',
      code: envelope.status === 'ok' ? 'alive' : 'peer-error',
      message: envelope.message,
    }
  } catch (error) {
    if (error instanceof ProtocolError) {
      const dead = error.code === 'connect-refused' || error.code === 'closed' || error.code === 'socket-error'
      return { alive: dead ? false : null, code: error.code, message: error.message }
    }
    return { alive: null, code: 'unknown', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * @param {{ names: string[], total: number }} before - before the write
 * @param {{ names: string[], total: number }} after - after the write
 * @returns {{ objectsAdded: string[], objectsRemoved: string[], objectCountBefore: number, objectCountAfter: number, delta: number }} bounded diff
 */
function diffObjectNames(before, after) {
  const beforeSet = new Set(before.names)
  const afterSet = new Set(after.names)
  return {
    objectsAdded: after.names.filter((name) => !beforeSet.has(name)).slice(0, 50),
    objectsRemoved: before.names.filter((name) => !afterSet.has(name)).slice(0, 50),
    objectCountBefore: before.total,
    objectCountAfter: after.total,
    delta: after.total - before.total,
  }
}

/**
 * Model-facing summary of the script that was read for this call.
 *
 * @param {import('./scriptFile.js').ScriptFile} script - validated script
 * @returns {{ path: string, sha256: string, bytes: number }} script summary
 */
function scriptSummary(script) {
  return { path: script.relPath, sha256: script.sha256, bytes: script.bytes }
}

/**
 * Merge L1 warnings into one result: readable warning lines plus a field.
 *
 * @param {Record<string, unknown>} value - result being built
 * @param {import('./policy.js').PolicyResult} policy - L1 outcome
 * @returns {void}
 */
function attachPolicyWarnings(value, policy) {
  if (policy.warnings.length === 0) return
  value.warnings = [...(Array.isArray(value.warnings) ? value.warnings : []), ...policy.warnings]
  value.policyWarnings = policy.warnings
}

/**
 * Run the full write pipeline for `exec`.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {{ code?: string, batch?: string[], scriptPath?: string, task: string, description?: string, timeoutMs?: number, readOnly?: boolean }} args - tool arguments
 * @param {unknown} exec - tool execution context
 * @returns {Promise<Record<string, unknown>>} exec value
 */
async function runExec(options, args, exec) {
  const task = args.task.trim() || 'task'
  const startedAt = Date.now()
  const session = options.resolveSession(exec)
  const signal = signalOf(exec)
  const batch = Array.isArray(args.batch) ? args.batch.map(String) : []
  const code = typeof args.code === 'string' ? args.code : ''
  if (args.scriptPath !== undefined && typeof args.scriptPath !== 'string') {
    return { status: 'error', task, error: { kind: 'invalid-arguments', message: 'scriptPath must be a string.' }, handoffHint: HANDOFF_HINT }
  }
  const scriptPath = typeof args.scriptPath === 'string' ? args.scriptPath.trim() : ''
  const modes = [code.trim() !== '', batch.length > 0, scriptPath !== ''].filter(Boolean).length
  if (modes !== 1) {
    return {
      status: 'error',
      task,
      error: { kind: 'invalid-arguments', message: 'Pass exactly one of code, a non-empty batch array, or scriptPath.' },
      handoffHint: HANDOFF_HINT,
    }
  }
  if (batch.some((step) => step.trim() === '')) {
    return { status: 'error', task, error: { kind: 'invalid-arguments', message: 'Batch steps must not be empty.' }, handoffHint: HANDOFF_HINT }
  }
  if (args.timeoutMs !== undefined && (!Number.isInteger(args.timeoutMs) || args.timeoutMs < 1000 || args.timeoutMs > 600000)) {
    return { status: 'error', task, error: { kind: 'invalid-arguments', message: 'timeoutMs must be an integer between 1000 and 600000.' }, handoffHint: HANDOFF_HINT }
  }
  if (args.readOnly !== undefined && typeof args.readOnly !== 'boolean') {
    return { status: 'error', task, error: { kind: 'invalid-arguments', message: 'readOnly must be a boolean.' }, handoffHint: HANDOFF_HINT }
  }
  const readOnly = args.readOnly === true
  const timeoutMs = Math.min(args.timeoutMs ?? options.responseTimeoutMs, 600000)
  const previousFilePath = options.knownFilePath(session.sessionId)

  let info
  try {
    info = await handshake({ ...options, signal })
    options.noteFilePath(session.sessionId, info.filePath)
  } catch (error) {
    const failure = error instanceof HandshakeError ? error : classifyTransportError(error)
    return {
      status: 'error',
      task,
      error: { kind: failure.kind, message: failure.message },
      handoffHint: HANDOFF_HINT,
    }
  }

  const pathWarning = pathChangeWarning(previousFilePath, info.filePath)
  const rootInfo = resolveTaskRoot({
    filePath: info.filePath,
    workspaceDir: session.workspaceDir,
    taskRoot: options.taskRoot,
    taskRootMode: options.taskRootMode,
  })
  /** @type {Awaited<ReturnType<typeof ensureTaskDir>>} */
  let taskDirInfo
  try {
    taskDirInfo = await ensureTaskDir({ root: rootInfo.root, task, sessionId: session.sessionId })
  } catch (error) {
    return { status: 'error', task, error: classifySetupError(error), handoffHint: HANDOFF_HINT }
  }

  /** @type {import('./scriptFile.js').ScriptFile | null} */
  let script = null
  if (scriptPath !== '') {
    try {
      script = await readTaskScript({ taskDir: taskDirInfo.dir, scriptPath })
    } catch (error) {
      const message = error instanceof ScriptError ? error.message : String(error)
      return { status: 'error', task, error: { kind: 'invalid-script', message }, handoffHint: HANDOFF_HINT }
    }
  }
  const source = script !== null ? script.content : batch.length > 0 ? batchCode(batch) : code
  const policySource = script !== null ? script.content : batch.length > 0 ? batch.join('\n') : code
  const scriptAudit = script === null ? {} : { scriptPath: script.relPath, scriptSha256: script.sha256 }

  const policy = scanRequest(policySource, taskDirInfo.dir, script === null ? '' : `script ${script.relPath}`)
  if (policy.blocks.length > 0) {
    /** @type {string[]} */
    const warnings = [...policy.warnings]
    if (options.audit.enabled) {
      try {
        await appendAudit({
          taskDir: taskDirInfo.dir,
          code: policySource,
          storeCode: options.audit.storeCode,
          entry: {
            tool: 'blender_mcp_exec',
            sessionId: session.sessionId,
            turn: session.turn,
            task,
            readOnly,
            description: args.description ?? '',
            status: 'blocked',
            blocked: policy.blocks,
            policyWarnings: policy.warnings,
            ...scriptAudit,
            snapshot: '',
            undo: null,
            fileChanged: false,
            durationMs: Date.now() - startedAt,
          },
        })
      } catch (error) {
        warnings.push(`Audit log write failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return {
      status: 'blocked',
      task,
      blocked: policy.blocks,
      suggestedPath: taskDirInfo.dir,
      warnings,
      ...(policy.warnings.length > 0 ? { policyWarnings: policy.warnings } : {}),
      ...(script === null ? {} : { script: scriptSummary(script) }),
      handoffHint: HANDOFF_HINT,
    }
  }

  const staleTimeout = options.timeoutWarning(session.sessionId)
  const beforeNames = readOnly ? null : await readObjectNames(options, signal)

  /** @type {import('./snapshotPolicy.js').AutoSnapshotDecision} */
  const decision = readOnly
    ? { take: false, reason: 'none', writesSinceSnapshot: 0 }
    : options.snapshotState.decide(session.sessionId, taskDirInfo.dir, { destructive: looksDestructive(policySource) })
  /** @type {{ path: string, name: string, bytes: number, tookMs: number, removed: string[] } | null} */
  let snapshot = null
  if (!readOnly && decision.take) {
    try {
      snapshot = await createSnapshot({
        taskDir: taskDirInfo.dir,
        turn: session.turn,
        seq: options.snapshotState.nextSeq(session.sessionId, taskDirInfo.dir),
        label: '',
        reason: decision.reason,
        sessionId: session.sessionId,
        send: options.send,
        compress: options.snapshot.compress,
        generations: options.snapshot.generations,
        timeoutMs: options.snapshot.timeoutMs,
        signal,
      })
      options.snapshotState.noteSnapshot(session.sessionId, taskDirInfo.dir, {
        name: snapshot.name,
        path: snapshot.path,
        bytes: snapshot.bytes,
        tookMs: snapshot.tookMs,
        reason: decision.reason,
      })
    } catch (error) {
      const message = error instanceof SnapshotError ? error.message : String(error)
      options.warn(message)
      /** @type {string[]} */
      const warnings = ['No snapshot, no write: the call was refused before touching the scene.']
      if (options.audit.enabled) {
        try {
          await appendAudit({
            taskDir: taskDirInfo.dir,
            code: policySource,
            storeCode: options.audit.storeCode,
            entry: {
              tool: 'blender_mcp_exec',
              sessionId: session.sessionId,
              turn: session.turn,
              task,
              readOnly,
              description: args.description ?? '',
              status: 'refused',
              blocked: [],
              policyWarnings: policy.warnings,
              ...scriptAudit,
              snapshot: '',
              snapshotReason: decision.reason,
              undo: null,
              fileChanged: false,
              durationMs: Date.now() - startedAt,
              error: { kind: 'snapshot-failed', message },
            },
          })
        } catch (auditError) {
          warnings.push(`Audit log write failed: ${auditError instanceof Error ? auditError.message : String(auditError)}`)
        }
      }
      /** @type {Record<string, unknown>} */
      const refused = {
        status: 'refused',
        task,
        error: { kind: 'snapshot-failed', message },
        handoffHint: HANDOFF_HINT,
        warnings,
      }
      attachPolicyWarnings(refused, policy)
      if (script !== null) refused.script = scriptSummary(script)
      return refused
    }
  }

  const before = info.filePath === '' ? null : await fileFingerprint(info.filePath)
  const wrapped = wrapWithGuard(source, {
    taskRoot: taskDirInfo.dir,
    undoMessage: `codex-blender: ${task}`,
    guardEnabled: options.guard.enabled,
    readOnly,
    ...(script === null ? {} : { codeName: `<codex-script:${script.relPath}>` }),
  })
  if (script !== null) {
    try {
      await assertScriptUnchanged(script)
    } catch (error) {
      const message = error instanceof ScriptError ? error.message : String(error)
      /** @type {string[]} */
      const warnings = ['Nothing ran: the script file changed after it was scanned.']
      if (options.audit.enabled) {
        try {
          await appendAudit({
            taskDir: taskDirInfo.dir,
            code: policySource,
            storeCode: options.audit.storeCode,
            entry: {
              tool: 'blender_mcp_exec',
              sessionId: session.sessionId,
              turn: session.turn,
              task,
              readOnly,
              description: args.description ?? '',
              status: 'refused',
              blocked: [],
              policyWarnings: policy.warnings,
              ...scriptAudit,
              snapshot: '',
              undo: null,
              fileChanged: false,
              durationMs: Date.now() - startedAt,
              error: { kind: 'script-changed', message },
            },
          })
        } catch (auditError) {
          warnings.push(`Audit log write failed: ${auditError instanceof Error ? auditError.message : String(auditError)}`)
        }
      }
      /** @type {Record<string, unknown>} */
      const refused = {
        status: 'refused',
        task,
        error: { kind: 'script-changed', message },
        script: scriptSummary(script),
        warnings,
        handoffHint: HANDOFF_HINT,
      }
      attachPolicyWarnings(refused, policy)
      return refused
    }
  }

  /** @type {Record<string, unknown>} */
  let value
  try {
    const reply = await options.send(wrapped, { responseTimeoutMs: timeoutMs, signal })
    const envelope = readReplyEnvelope(reply.response)
    if (envelope.status !== 'ok' || !isRecord(envelope.result)) {
      value = {
        status: 'error',
        task,
        error: { message: envelope.message, traceback: envelope.traceback },
        handoffHint: HANDOFF_HINT,
      }
    } else {
      value = mapExecEnvelope(task, envelope)
      if (readOnly) value.changes = { skipped: true, reason: UNDO_REASON_READ_ONLY }
    }
  } catch (error) {
    if (error instanceof ProtocolError && error.code === 'response-timeout') {
      const liveness = await probeLiveness(options, signal)
      const crashLog = crashLogHint()
      if (liveness.alive === false) {
        value = {
          status: 'error',
          task,
          error: {
            kind: 'blender-unreachable',
            message: `The reply timed out and the follow-up probe could not reach Blender (${liveness.code}: ${liveness.message}).`,
          },
          warnings: [
            'Blender is no longer reachable after this call. It probably crashed or was closed; reopen it before retrying.',
            `Crash log candidate: ${crashLog} (Blender may also leave another *.crash.txt in the same folder).`,
          ],
          handoffHint: HANDOFF_HINT,
        }
      } else {
        const probeNote =
          liveness.alive === null ? ` The liveness probe also did not answer (${liveness.code}), so Blender may be busy or hung.` : ''
        value = {
          status: 'timeout',
          task,
          warnings: [
            'The reply timed out. The code may still be running inside Blender; check the scene before the next write.' +
              ` If Blender crashed, check ${crashLog}.${probeNote}`,
          ],
          handoffHint: HANDOFF_HINT,
        }
      }
    } else {
      const failure = classifyTransportError(error)
      value = {
        status: 'error',
        task,
        error: { kind: failure.kind, message: failure.message },
        handoffHint: HANDOFF_HINT,
      }
    }
  }

  attachPolicyWarnings(value, policy)
  if (script !== null) value.script = scriptSummary(script)

  if (value.status === 'timeout') options.noteTimeout(session.sessionId)
  else options.clearTimeoutNote(session.sessionId)
  if (value.status === 'ok' && !readOnly) {
    const afterNames = await readObjectNames(options, signal)
    if (beforeNames !== null && afterNames !== null) value.changes = diffObjectNames(beforeNames, afterNames)
  }
  if (pathWarning !== '') {
    value.warnings = [...(Array.isArray(value.warnings) ? value.warnings : []), pathWarning]
  }
  if (staleTimeout) {
    value.warnings = [
      ...(Array.isArray(value.warnings) ? value.warnings : []),
      'The previous call timed out; the scene may have changed after the reply was lost.',
    ]
  }

  const after = info.filePath === '' ? null : await fileFingerprint(info.filePath)
  const changed = before !== null && after !== null && fileChanged(before, after)
  if (changed) {
    const warnings = Array.isArray(value.warnings) ? value.warnings : []
    value.warnings = [
      ...warnings,
      'The user .blend changed on disk during this call. Do not save or repair anything: tell the user immediately and end the turn.',
    ]
    value.incident = { fileChanged: true }
  }
  if (snapshot !== null) value.snapshot = { ...snapshot, reason: decision.reason }

  const guard = isRecord(value.guard) ? value.guard : null
  if (guard?.enabled !== false && guard?.verified === false) {
    value.status = 'error'
    value.warnings = [
      ...(Array.isArray(value.warnings) ? value.warnings : []),
      'Guard self-check failed: the hooks were not intact at the end of the call.',
    ]
  }
  if (guard?.enabled !== false && guard?.opsIntact === false) {
    value.warnings = [
      ...(Array.isArray(value.warnings) ? value.warnings : []),
      'The bpy.ops proxy could not be verified; operator blocking may have been inactive.',
    ]
  }
  if (guard !== null && Array.isArray(guard.blocked) && guard.blocked.length > 0) {
    value.status = 'blocked'
    value.suggestedPath = taskDirInfo.dir
  }
  if (guard !== null && typeof guard.verifyError === 'string') {
    value.warnings = [
      ...(Array.isArray(value.warnings) ? value.warnings : []),
      `Guard self-check threw: ${guard.verifyError}`,
    ]
  }
  if (guard !== null && typeof guard.installError === 'string') {
    value.warnings = [
      ...(Array.isArray(value.warnings) ? value.warnings : []),
      `Guard install failed; script refused: ${guard.installError}`,
    ]
    if (value.status === 'ok') value.status = 'error'
  }
  if (guard !== null && Array.isArray(guard.preferencesChanged) && guard.preferencesChanged.length > 0) {
    value.warnings = [
      ...(Array.isArray(value.warnings) ? value.warnings : []),
      `Preferences changed by this call were restored: ${guard.preferencesChanged.join(', ')}.`,
    ]
  }
  const undo = isRecord(value.undo) ? value.undo : null
  const undoReason = undo !== null && typeof undo.reason === 'string' ? undo.reason : ''
  if (undo !== null && undo.pushed !== true && undoReason !== UNDO_REASON_READ_ONLY) {
    value.warnings = [
      ...(Array.isArray(value.warnings) ? value.warnings : []),
      'The undo step was not pushed; Ctrl+Z may not revert this call.',
      ...(typeof undo.error === 'string' ? [`Undo error: ${undo.error}`] : []),
    ]
    if (value.status === 'ok') value.status = 'error'
  }
  if (undo !== null && undo.pushed === true && undoReason === UNDO_REASON_READ_ONLY_CHANGED) {
    value.warnings = [
      ...(Array.isArray(value.warnings) ? value.warnings : []),
      'readOnly was set, but this call changed the scene: one undo step was pushed anyway (Ctrl+Z reverts it). ' +
        'Send only inspection code with readOnly.',
    ]
  }
  if (undo !== null && undo.pushed === true && undoReason === UNDO_REASON_READ_ONLY_UNVERIFIED) {
    const checkError = typeof undo.checkError === 'string' && undo.checkError !== '' ? ` (${undo.checkError})` : ''
    value.warnings = [
      ...(Array.isArray(value.warnings) ? value.warnings : []),
      `readOnly was set, but the scene change check failed, so one undo step was pushed to keep any change undoable.${checkError}`,
    ]
  }
  if (undo !== null) {
    if (undo.pushed === true) options.noteUndoPush(session.sessionId)
    const pluginPushes = options.undoPushCount(session.sessionId)
    value.undoUsage = { pluginPushes, stepLimit: info.undoStepLimit }
    if (info.undoStepLimit > 0 && pluginPushes === info.undoStepLimit) {
      value.warnings = [
        ...(Array.isArray(value.warnings) ? value.warnings : []),
        `The plugin has pushed ${pluginPushes} undo steps this session (Blender preference limit: ${info.undoStepLimit}); ` +
          'older steps may already be gone. Group writes with batch and use readOnly for inspection.',
      ]
    }
  }
  // Count the call only after it really reached Blender: a write-mode call
  // counts even when it failed (the scene may be half-changed), a read-only
  // call counts when its undo step was pushed, and a timed-out call counts
  // because its outcome is unknown.
  const wrote = !readOnly || value.status === 'timeout' || (undo !== null && undo.pushed === true)
  if (wrote) {
    options.snapshotState.noteWrite(session.sessionId, taskDirInfo.dir)
    const longTurn = options.snapshotState.consumeLongTurnWarning(session.sessionId, taskDirInfo.dir)
    if (longTurn !== '') value.warnings = [...(Array.isArray(value.warnings) ? value.warnings : []), longTurn]
  }
  const snapshotGap = options.snapshotState.gapFor(session.sessionId, taskDirInfo.dir)

  if (options.audit.enabled) {
    try {
      await appendAudit({
        taskDir: taskDirInfo.dir,
        code: policySource,
        storeCode: options.audit.storeCode,
        entry: {
          tool: 'blender_mcp_exec',
          sessionId: session.sessionId,
          turn: session.turn,
          task,
          readOnly,
          description: args.description ?? '',
          status: value.status,
          blocked: guard && Array.isArray(guard.blocked) ? guard.blocked : [],
          policyWarnings: policy.warnings,
          ...scriptAudit,
          snapshot: snapshot === null ? '' : snapshot.path,
          snapshotReason: snapshot === null ? '' : decision.reason,
          writesSinceSnapshot: snapshotGap === null ? null : snapshotGap.writesSinceSnapshot,
          undo: value.undo ?? null,
          undoUsage: value.undoUsage ?? null,
          guard,
          fileChanged: changed,
          durationMs: Date.now() - startedAt,
        },
      })
    } catch (error) {
      const warnings = Array.isArray(value.warnings) ? value.warnings : []
      value.warnings = [...warnings, `Audit log write failed: ${error instanceof Error ? error.message : String(error)}`]
    }
  }

  return value
}

/**
 * Run the explicit snapshot tool.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {{ task: string, label?: string }} args - tool arguments
 * @param {unknown} exec - tool execution context
 * @returns {Promise<Record<string, unknown>>} snapshot value
 */
async function runSnapshot(options, args, exec) {
  const task = args.task.trim() || 'task'
  const session = options.resolveSession(exec)
  const signal = signalOf(exec)
  let info
  try {
    info = await handshake({ ...options, signal })
    options.noteFilePath(session.sessionId, info.filePath)
  } catch (error) {
    const failure = error instanceof HandshakeError ? error : classifyTransportError(error)
    return {
      status: 'error',
      task,
      error: { kind: failure.kind, message: failure.message },
      handoffHint: HANDOFF_HINT,
    }
  }
  const rootInfo = resolveTaskRoot({
    filePath: info.filePath,
    workspaceDir: session.workspaceDir,
    taskRoot: options.taskRoot,
    taskRootMode: options.taskRootMode,
  })
  /** @type {Awaited<ReturnType<typeof ensureTaskDir>>} */
  let taskDirInfo
  try {
    taskDirInfo = await ensureTaskDir({ root: rootInfo.root, task, sessionId: session.sessionId })
  } catch (error) {
    return { status: 'error', task, error: classifySetupError(error), handoffHint: HANDOFF_HINT }
  }
  const before = info.filePath === '' ? null : await fileFingerprint(info.filePath)
  const gapBefore = options.snapshotState.gapFor(session.sessionId, taskDirInfo.dir)
  const writesSincePrevious = gapBefore === null ? 0 : gapBefore.writesSinceSnapshot
  try {
    const result = await createSnapshot({
      taskDir: taskDirInfo.dir,
      turn: session.turn,
      seq: options.snapshotState.nextSeq(session.sessionId, taskDirInfo.dir),
      label: args.label ?? '',
      reason: 'manual',
      sessionId: session.sessionId,
      send: options.send,
      compress: options.snapshot.compress,
      generations: options.snapshot.generations,
      timeoutMs: options.snapshot.timeoutMs,
      signal,
    })
    options.snapshotState.noteSnapshot(session.sessionId, taskDirInfo.dir, {
      name: result.name,
      path: result.path,
      bytes: result.bytes,
      tookMs: result.tookMs,
      reason: 'manual',
    })
    const after = info.filePath === '' ? null : await fileFingerprint(info.filePath)
    const changed = before !== null && after !== null && fileChanged(before, after)
    /** @type {string[]} */
    const warnings = []
    if (changed) {
      warnings.push('The user .blend changed on disk during this snapshot. Do not save or repair anything: tell the user immediately and end the turn.')
    }
    if (options.audit.enabled) {
      try {
        await appendAudit({
          taskDir: taskDirInfo.dir,
          entry: {
            tool: 'blender_mcp_snapshot',
            sessionId: session.sessionId,
            turn: session.turn,
            task,
            description: args.label ?? 'explicit snapshot',
            status: 'ok',
            snapshot: result.path,
            snapshotReason: 'manual',
            writesSinceSnapshot: writesSincePrevious,
            undo: null,
            fileChanged: changed,
            durationMs: result.tookMs,
          },
        })
      } catch (error) {
        warnings.push(`Audit log write failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return {
      status: 'ok',
      task,
      ...(args.label === undefined ? {} : { label: args.label }),
      name: result.name,
      path: result.path,
      bytes: result.bytes,
      tookMs: result.tookMs,
      writesSincePrevious,
      removed: result.removed,
      handoffHint: HANDOFF_HINT,
      warnings,
      ...(changed ? { incident: { fileChanged: true } } : {}),
    }
  } catch (error) {
    const message = error instanceof SnapshotError ? error.message : String(error)
    return { status: 'error', task, error: { kind: 'snapshot-failed', message }, handoffHint: HANDOFF_HINT }
  }
}

/**
 * Handshake, then resolve the task directory for a write tool.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {unknown} exec - tool execution context
 * @param {string} task - task name
 * @returns {Promise<{ info: import('./handshake.js').LiveSessionInfo, session: SessionContext, taskDir: string }>} prepared context
 */
async function prepareTask(options, exec, task) {
  const info = await handshake({ ...options, signal: signalOf(exec) })
  options.helperEnv.noteBlenderSession(info)
  const session = options.resolveSession(exec)
  options.noteFilePath(session.sessionId, info.filePath)
  const rootInfo = resolveTaskRoot({
    filePath: info.filePath,
    workspaceDir: session.workspaceDir,
    taskRoot: options.taskRoot,
    taskRootMode: options.taskRootMode,
  })
  const taskDirInfo = await ensureTaskDir({ root: rootInfo.root, task, sessionId: session.sessionId })
  return { info, session, taskDir: taskDirInfo.dir }
}

/**
 * Attach one image when the model can display it.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {unknown} exec - tool execution context
 * @param {string} filePath - image path
 * @param {string} mediaType - image media type
 * @param {string} name - display name
 * @returns {Promise<unknown | null>} attachment reference or null
 */
async function maybeAttach(options, exec, filePath, mediaType, name) {
  try {
    if (!(await options.imageSupport(exec))) return null
    return await options.attachImage(filePath, mediaType, name)
  } catch (error) {
    options.warn(`image attach failed: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

/**
 * Run the screenshot tool.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {{ task: string, label?: string }} args - tool arguments
 * @param {unknown} exec - tool execution context
 * @returns {Promise<Record<string, unknown>>} capture value
 */
async function runCapture(options, args, exec) {
  const task = args.task.trim() || 'task'
  /** @type {{ info: import('./handshake.js').LiveSessionInfo, session: SessionContext, taskDir: string }} */
  let prepared
  try {
    prepared = await prepareTask(options, exec, task)
  } catch (error) {
    const failure = classifySetupError(error)
    return { status: 'error', task, error: { kind: failure.kind, message: failure.message } }
  }
  if (prepared.info.background) {
    return {
      status: 'error',
      task,
      error: {
        kind: 'background-mode',
        message: 'Screenshots need an interactive Blender window; background mode has no window.',
      },
    }
  }
  try {
    const capture = await createCapture({
      taskDir: prepared.taskDir,
      label: args.label,
      send: options.send,
      timeoutMs: options.captureTimeoutMs,
      signal: signalOf(exec),
    })
    const image = await maybeAttach(options, exec, capture.path, 'image/png', path.basename(capture.path))
    if (options.audit.enabled) {
      await appendAudit({
        taskDir: prepared.taskDir,
        entry: {
          tool: 'blender_mcp_capture',
          sessionId: prepared.session.sessionId,
          turn: prepared.session.turn,
          task,
          description: args.label ?? 'window screenshot',
          status: 'ok',
          output: capture.path,
          undo: null,
          snapshot: '',
          fileChanged: false,
          durationMs: capture.tookMs,
        },
      }).catch((error) => options.warn(`audit failed: ${error instanceof Error ? error.message : String(error)}`))
    }
    return {
      status: 'ok',
      task,
      ...capture,
      ...(image === null ? {} : { image }),
      warnings: image === null ? ['Image blocks are unavailable for this model; use the saved path.'] : [],
    }
  } catch (error) {
    const message = error instanceof CaptureError ? error.message : String(error)
    options.warn(message)
    return { status: 'error', task, error: { kind: 'capture-failed', message } }
  }
}

/**
 * Run the preview render tool.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {{ task: string, width?: number, height?: number, samples?: number, engine?: string, resolutionPercentage?: number, camera?: string, label?: string, timeoutMs?: number, background?: boolean }} args - tool arguments
 * @param {unknown} exec - tool execution context
 * @returns {Promise<Record<string, unknown>>} render value
 */
async function runRender(options, args, exec) {
  const task = args.task.trim() || 'task'
  /** @type {{ info: import('./handshake.js').LiveSessionInfo, session: SessionContext, taskDir: string }} */
  let prepared
  try {
    prepared = await prepareTask(options, exec, task)
  } catch (error) {
    const failure = classifySetupError(error)
    return { status: 'error', task, error: { kind: failure.kind, message: failure.message } }
  }
  const settings = prepared.info.renderSettings
  const width = args.width ?? settings.width
  const height = args.height ?? settings.height
  const samples = args.samples ?? (settings.samples > 0 ? settings.samples : 1)
  const resolutionPercentage = args.resolutionPercentage ?? (settings.resolutionPercentage > 0 ? settings.resolutionPercentage : 100)
  const engine = args.engine ?? settings.engine
  const background = args.background === true
  const timeoutMs = background ? RENDER_START_TIMEOUT_MS : (args.timeoutMs ?? options.renderTimeoutMs)
  const shape = { width, height, samples, resolutionPercentage, engine }
  const estimateSeconds = options.renderStats.estimateSeconds(prepared.session.sessionId, shape)
  try {
    if (!Number.isInteger(width) || width < 1 || width > 8192) throw new RenderError('The live scene width is not usable; pass width explicitly.')
    if (!Number.isInteger(height) || height < 1 || height > 8192) throw new RenderError('The live scene height is not usable; pass height explicitly.')
    if (!Number.isInteger(samples) || samples < 1 || samples > 10000) throw new RenderError('The live scene sample count is not usable; pass samples explicitly.')
    const rendered = await createRender({
      taskDir: prepared.taskDir,
      width,
      height,
      samples,
      engine: args.engine,
      resolutionPercentage,
      camera: args.camera,
      label: args.label,
      send: options.send,
      timeoutMs,
      background,
      signal: signalOf(exec),
    })
    options.renderStats.record(
      prepared.session.sessionId,
      rendered.jobId,
      { width: rendered.width, height: rendered.height, resolutionPercentage: 100, samples: rendered.samples, engine: rendered.engine },
      rendered.tookMs,
    )
    const image = await maybeAttach(options, exec, rendered.path, 'image/png', path.basename(rendered.path))
    /** @type {string[]} */
    const warnings = []
    if (image === null) warnings.push('Image blocks are unavailable for this model; use the saved path.')
    if (!background && rendered.tookMs >= timeoutMs * 0.8) {
      warnings.push(
        `The render used ${rendered.tookMs} ms of the ${timeoutMs} ms budget; for a production render pass a larger timeoutMs ` +
          `(max ${RENDER_TIMEOUT_MAX_MS}) or background: true.`,
      )
    }
    await appendRenderAudit(options, prepared, task, args, {
      status: 'ok',
      output: rendered.path,
      jobId: rendered.jobId,
      renderState: 'done',
      timeoutMs,
      background,
      durationMs: rendered.tookMs,
    })
    return {
      status: 'ok',
      task,
      ...rendered,
      ...(estimateSeconds === null ? {} : { estimateSeconds }),
      ...(image === null ? {} : { image }),
      warnings,
    }
  } catch (error) {
    if (error instanceof RenderTimeoutError) {
      return await handleRenderInterrupted(options, exec, prepared, task, args, shape, timeoutMs, estimateSeconds, error)
    }
    const message = error instanceof RenderError ? error.message : String(error)
    options.warn(message)
    const details = error instanceof RenderError ? error.details : null
    await appendRenderAudit(options, prepared, task, args, {
      status: 'error',
      output: details === null ? '' : details.path,
      ...(details === null ? {} : { jobId: details.jobId, renderState: details.state, timeoutMs, background }),
      durationMs: details === null ? 0 : details.elapsedMs,
      error: { kind: 'render-failed', message },
    })
    return {
      status: 'error',
      task,
      error: { kind: 'render-failed', message },
      ...(details === null ? {} : { jobId: details.jobId, path: details.path, statusPath: details.statusPath, state: details.state }),
      ...(estimateSeconds === null ? {} : { estimateSeconds }),
      warnings:
        details === null
          ? []
          : [`If the render did start, collect it with blender_mcp_render_status (jobId "${details.jobId}") before starting another render.`],
    }
  }
}

/**
 * Turn a lost render reply into a determinate result.
 *
 * The status file decides the outcome: `done` is collected like a normal
 * render, `failed` becomes an error, and `running`/missing becomes `timeout`
 * (foreground) or `running` (background start) with a recovery instruction.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {unknown} exec - tool execution context
 * @param {{ info: import('./handshake.js').LiveSessionInfo, session: SessionContext, taskDir: string }} prepared - prepared task context
 * @param {string} task - task name
 * @param {{ label?: string }} args - tool arguments
 * @param {{ width: number, height: number, samples: number, resolutionPercentage: number, engine: string }} shape - planned render shape
 * @param {number} timeoutMs - budget that ended the wait
 * @param {number | null} estimateSeconds - earlier estimate, when known
 * @param {RenderTimeoutError} error - interrupted call
 * @returns {Promise<Record<string, unknown>>} determinate tool value
 */
async function handleRenderInterrupted(options, exec, prepared, task, args, shape, timeoutMs, estimateSeconds, error) {
  const details = error.details
  if (details === null) {
    return { status: 'error', task, error: { kind: 'render-failed', message: error.message } }
  }
  const read = await readRenderStatusFile(details.statusPath)
  const record = read.kind === 'ok' ? read.record : null
  options.warn(error.message)
  if (record !== null && record.state === 'done') {
    const collected = await collectRenderJob(options, exec, {
      task,
      taskDir: prepared.taskDir,
      sessionId: prepared.session.sessionId,
      jobId: details.jobId,
      statusPath: details.statusPath,
      record,
    })
    if (collected.status === 'ok') {
      collected.warnings = [
        ...(Array.isArray(collected.warnings) ? collected.warnings : []),
        'The reply did not arrive before the timeout, but the render had already finished; this is the completed render.',
      ]
      await appendRenderAudit(options, prepared, task, args, {
        status: 'ok',
        output: record.path,
        jobId: details.jobId,
        renderState: 'done',
        timeoutMs,
        background: details.background,
        durationMs: collected.tookMs,
      })
    }
    return collected
  }
  if (record !== null && record.state === 'failed') {
    const message = record.error !== '' ? record.error : 'The render failed inside Blender.'
    await appendRenderAudit(options, prepared, task, args, {
      status: 'error',
      output: record.path,
      jobId: details.jobId,
      renderState: 'failed',
      timeoutMs,
      background: details.background,
      durationMs: details.elapsedMs,
      error: { kind: 'render-failed', message },
    })
    return {
      status: 'error',
      task,
      jobId: details.jobId,
      path: record.path,
      statusPath: details.statusPath,
      state: 'failed',
      error: { kind: 'render-failed', message },
      ...(estimateSeconds === null ? {} : { estimateSeconds }),
      warnings: [],
    }
  }

  const state = record === null ? details.state : record.state
  const status = details.background && state === 'running' ? 'running' : 'timeout'
  /** @type {string[]} */
  const warnings = []
  if (details.background) {
    if (state === 'running') {
      warnings.push(
        'The render started and Blender stays busy (the UI may look frozen) until it finishes. ' +
          'Avoid other Blender tools until then; poll blender_mcp_render_status instead of starting another render.',
      )
    } else {
      warnings.push(
        `The render could not be confirmed as started within ${details.timeoutMs} ms. The request may still be queued; ` +
          `call blender_mcp_render_status with jobId "${details.jobId}" before retrying, and avoid other Blender tools until it answers.`,
      )
    }
  } else {
    warnings.push(
      `The render may still be running inside Blender. Do not start another render or call other Blender tools; ` +
        `call blender_mcp_render_status with task "${task}" and jobId "${details.jobId}" until it reports done or failed. ` +
        'Render settings are restored when the render finishes.',
    )
  }
  if (details.reason === 'cancelled') warnings.push('The tool call was cancelled; the render itself was not cancelled.')
  await appendRenderAudit(options, prepared, task, args, {
    status,
    output: details.path,
    jobId: details.jobId,
    renderState: state,
    timeoutMs,
    background: details.background,
    durationMs: details.elapsedMs,
  })
  return {
    status,
    task,
    jobId: details.jobId,
    path: details.path,
    statusPath: details.statusPath,
    state,
    background: details.background,
    timeoutMs: details.timeoutMs,
    elapsedMs: details.elapsedMs,
    width: record === null ? shape.width : record.width,
    height: record === null ? shape.height : record.height,
    samples: record === null ? shape.samples : record.samples,
    resolutionPercentage: record === null ? shape.resolutionPercentage : record.resolutionPercentage,
    engine: record === null ? shape.engine : record.engine,
    ...(estimateSeconds === null ? {} : { estimateSeconds }),
    warnings,
  }
}

/**
 * Validate a finished render job and build the usual render value.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {unknown} exec - tool execution context
 * @param {object} job - finished job
 * @param {string} job.task - task name
 * @param {string} job.taskDir - task directory
 * @param {string} job.sessionId - owning session
 * @param {string} job.jobId - render job id
 * @param {string} job.statusPath - absolute status path
 * @param {import('./renderStatus.js').RenderStatusRecord} job.record - status record
 * @returns {Promise<Record<string, unknown>>} tool value
 */
async function collectRenderJob(options, exec, job) {
  const { record } = job
  if (!isInsideTask(record.path, job.taskDir)) {
    return {
      status: 'error',
      task: job.task,
      jobId: job.jobId,
      statusPath: job.statusPath,
      error: { kind: 'render-failed', message: 'The render status points outside the task directory.' },
    }
  }
  let bytes
  try {
    bytes = (await stat(record.path)).size
  } catch {
    return {
      status: 'error',
      task: job.task,
      jobId: job.jobId,
      path: record.path,
      statusPath: job.statusPath,
      state: 'done',
      error: { kind: 'render-failed', message: 'The render reported done, but the PNG is missing.' },
      warnings: [],
    }
  }
  if (bytes <= 0) {
    return {
      status: 'error',
      task: job.task,
      jobId: job.jobId,
      path: record.path,
      statusPath: job.statusPath,
      state: 'done',
      error: { kind: 'render-failed', message: 'The render file is empty.' },
      warnings: [],
    }
  }
  let size
  try {
    size = await readPngSize(record.path)
  } catch {
    return {
      status: 'error',
      task: job.task,
      jobId: job.jobId,
      path: record.path,
      statusPath: job.statusPath,
      state: 'done',
      error: { kind: 'render-failed', message: 'The render file is not a readable PNG.' },
      warnings: [],
    }
  }
  const tookMs = record.startedAtMs > 0 && record.finishedAtMs !== null ? Math.max(0, record.finishedAtMs - record.startedAtMs) : 0
  options.renderStats.record(
    job.sessionId,
    job.jobId,
    { width: record.width, height: record.height, resolutionPercentage: record.resolutionPercentage, samples: record.samples, engine: record.engine },
    tookMs,
  )
  const image = await maybeAttach(options, exec, record.path, 'image/png', path.basename(record.path))
  return {
    status: 'ok',
    task: job.task,
    jobId: job.jobId,
    path: record.path,
    statusPath: job.statusPath,
    state: 'done',
    background: record.background,
    bytes,
    width: size.width,
    height: size.height,
    engine: record.engine,
    samples: record.samples,
    resolutionPercentage: record.resolutionPercentage,
    tookMs,
    ...(image === null ? {} : { image }),
    warnings: image === null ? ['Image blocks are unavailable for this model; use the saved path.'] : [],
  }
}

/**
 * Read one render job status file without contacting Blender.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {{ task: string, jobId?: string }} args - tool arguments
 * @param {unknown} exec - tool execution context
 * @returns {Promise<Record<string, unknown>>} status value
 */
async function runRenderStatus(options, args, exec) {
  const task = typeof args.task === 'string' ? args.task.trim() || 'task' : 'task'
  if (args.jobId !== undefined && typeof args.jobId !== 'string') {
    return { status: 'error', task, error: { kind: 'invalid-arguments', message: 'jobId must be a string.' } }
  }
  const session = options.resolveSession(exec)
  const rootInfo = resolveTaskRoot({
    filePath: options.knownFilePath(session.sessionId),
    workspaceDir: session.workspaceDir,
    taskRoot: options.taskRoot,
    taskRootMode: options.taskRootMode,
  })
  /** @type {Awaited<ReturnType<typeof findTaskDir>>} */
  let taskDirInfo
  try {
    taskDirInfo = await findTaskDir({ root: rootInfo.root, task, sessionId: session.sessionId })
  } catch (error) {
    return {
      status: 'error',
      task,
      error: {
        kind: 'filesystem-error',
        message: `Could not look up the task directory: ${error instanceof Error ? error.message : String(error)}`,
      },
    }
  }
  if (taskDirInfo === null) {
    return {
      status: 'unknown',
      task,
      error: { kind: 'task-not-found', message: `No task directory owned by this session for "${task}" under ${rootInfo.root}.` },
      warnings: [
        `Looked under ${rootInfo.root}. If Blender is idle, call blender_mcp_status to refresh the task root; ` +
          'otherwise pass the same task name that the render used.',
      ],
    }
  }
  const lookup = await findRenderJob(taskDirInfo.dir, args.jobId)
  if (lookup.kind !== 'ok') return renderJobLookupFailure(task, taskDirInfo.dir, lookup)
  const record = lookup.record
  const elapsedMs = record.startedAtMs > 0 ? Math.max(0, Date.now() - record.startedAtMs) : 0
  if (record.state === 'running') {
    const estimateSeconds = options.renderStats.estimateSeconds(session.sessionId, record)
    /** @type {string[]} */
    const warnings = []
    if (record.background) {
      warnings.push(
        'Background render: Blender stays busy until it finishes; the UI may look frozen and other Blender tools will time out. ' +
          'Do not start another render.',
      )
    }
    if (!record.background && record.timeoutMs > 0 && elapsedMs > record.timeoutMs * 1.5) {
      warnings.push(
        `This job has been running for ${Math.round(elapsedMs / 1000)} s, past its ${record.timeoutMs} ms budget. ` +
          'Blender may be slow, busy, or have crashed; the status file cannot tell which.',
      )
    }
    return {
      status: 'running',
      task,
      jobId: lookup.jobId,
      path: record.path,
      statusPath: lookup.statusPath,
      state: 'running',
      background: record.background,
      width: record.width,
      height: record.height,
      samples: record.samples,
      resolutionPercentage: record.resolutionPercentage,
      engine: record.engine,
      timeoutMs: record.timeoutMs,
      startedAtMs: record.startedAtMs,
      elapsedMs,
      ...(estimateSeconds === null ? {} : { estimateSeconds }),
      warnings,
    }
  }
  if (record.state === 'failed') {
    return {
      status: 'error',
      task,
      jobId: lookup.jobId,
      path: record.path,
      statusPath: lookup.statusPath,
      state: 'failed',
      background: record.background,
      elapsedMs,
      error: { kind: 'render-failed', message: record.error !== '' ? record.error : 'The render failed.' },
      warnings: [],
    }
  }
  return await collectRenderJob(options, exec, {
    task,
    taskDir: taskDirInfo.dir,
    sessionId: session.sessionId,
    jobId: lookup.jobId,
    statusPath: lookup.statusPath,
    record,
  })
}

/**
 * Build the tool value for a missing or unreadable job lookup.
 *
 * @param {string} task - task name
 * @param {string} taskDir - task directory
 * @param {Exclude<Awaited<ReturnType<typeof findRenderJob>>, { kind: 'ok' }>} lookup - failed lookup
 * @returns {Record<string, unknown>} tool value
 */
function renderJobLookupFailure(task, taskDir, lookup) {
  const recent = describeRecentRenderJobs(lookup.recent)
  if (lookup.kind === 'empty') {
    return {
      status: 'unknown',
      task,
      error: { kind: 'no-render-jobs', message: `No render job records under ${path.join(taskDir, 'renders')}.` },
      warnings: recent,
    }
  }
  if (lookup.kind === 'missing') {
    return {
      status: 'unknown',
      task,
      jobId: lookup.jobId,
      statusPath: lookup.statusPath,
      error: { kind: 'job-not-found', message: `No render job "${lookup.jobId}" in ${taskDir}.` },
      warnings: recent,
    }
  }
  return {
    status: 'error',
    task,
    jobId: lookup.jobId,
    error: { kind: 'invalid-job', message: lookup.message },
    warnings: recent,
  }
}

/**
 * One-line hints for the most recent render jobs.
 *
 * @param {import('./renderStatus.js').RenderJobSummary[]} recent - recent jobs
 * @returns {string[]} warnings, newest first
 */
function describeRecentRenderJobs(recent) {
  return recent.slice(0, 5).map((job) => {
    const jobId = job.record === null ? renderJobIdFromStatusName(job.name) : job.record.jobId
    const state = job.record === null ? 'unreadable' : job.record.state
    return `Recent render job: ${jobId} (${state}).`
  })
}

/**
 * Append one render entry to the task audit log, best-effort.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {{ session: SessionContext, taskDir: string }} prepared - prepared task context
 * @param {string} task - task name
 * @param {{ label?: string }} args - tool arguments
 * @param {Record<string, unknown>} entry - render-specific audit fields
 * @returns {Promise<void>} nothing
 */
async function appendRenderAudit(options, prepared, task, args, entry) {
  if (!options.audit.enabled) return
  try {
    await appendAudit({
      taskDir: prepared.taskDir,
      entry: {
        tool: 'blender_mcp_render',
        sessionId: prepared.session.sessionId,
        turn: prepared.session.turn,
        task,
        description: args.label ?? 'preview render',
        undo: null,
        snapshot: '',
        fileChanged: false,
        ...entry,
      },
    })
  } catch (error) {
    options.warn(`audit failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * List the helper catalog with the managed environment status.
 *
 * @param {BridgeOptions} options - bridge options
 * @returns {Promise<Record<string, unknown>>} catalog value
 */
async function listHelperCatalog(options) {
  const helpers = listHelpers(options.enableMaintenanceHelpers)
  try {
    const env = await options.helperEnv.status()
    const readiness = computeReadiness(env, helpers)
    return {
      env,
      helpers: readiness.helpers.map((row) => {
        const helper = getHelper(row.name)
        return {
          name: row.name,
          runtime: row.runtime,
          maintenance: row.maintenance,
          dependencies: row.dependencies,
          ready: row.ready,
          missing: row.missing,
          params: helper === undefined ? [] : summarizeParams(helper),
        }
      }),
    }
  } catch (error) {
    return {
      env: null,
      error: {
        kind: 'helper-env-error',
        message: error instanceof Error ? error.message : String(error),
      },
      helpers: helpers.map((helper) => ({
        name: helper.name,
        runtime: helper.runtime,
        maintenance: helper.maintenance,
        dependencies: helper.dependencies,
        ready: helper.runtime === 'blender',
        missing: helper.dependencies,
        params: summarizeParams(helper),
      })),
    }
  }
}

/**
 * Run one catalog helper with audit and optional image attachment.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {{ name: string, task: string, args: Record<string, unknown>, timeoutMs?: number }} args - tool arguments
 * @param {unknown} exec - tool execution context
 * @returns {Promise<Record<string, unknown>>} helper result
 */
async function runHelperTool(options, args, exec) {
  const task = args.task.trim() || 'task'
  const helper = getHelper(args.name)
  if (helper === undefined) {
    return {
      status: 'error',
      task,
      error: { kind: 'unknown-helper', message: `Unknown helper "${args.name}". Call blender_mcp_helpers first.` },
    }
  }
  if (helper.maintenance && !options.enableMaintenanceHelpers) {
    return {
      status: 'error',
      task,
      error: {
        kind: 'maintenance-disabled',
        message: 'Maintenance helpers are disabled; set helper.enableMaintenanceHelpers=true to use them.',
      },
    }
  }

  const isPython = helper.runtime !== 'blender'
  /** @type {{ python: import('./pythonRuntime.js').PythonRuntime, source: string } | null} */
  let runtime = null
  if (isPython) {
    try {
      runtime = await options.helperEnv.runtimeFor(helper)
    } catch (error) {
      const kind = error instanceof HelperEnvError ? error.kind : 'helper-env-error'
      const message = error instanceof Error ? error.message : String(error)
      return { status: 'error', task, helper: helper.name, error: { kind, message } }
    }
    options.helperEnv.beginHelper()
  }

  try {
    /** @type {{ info: import('./handshake.js').LiveSessionInfo | null, session: SessionContext, taskDir: string }} */
    let prepared
    try {
      if (helper.runtime === 'blender') {
        prepared = await prepareTask(options, exec, task)
      } else {
        // Python helpers run in their own process and do not need Blender.
        const session = options.resolveSession(exec)
        const knownFilePath = options.knownFilePath(session.sessionId)
        const rootInfo = resolveTaskRoot({
          filePath: knownFilePath,
          workspaceDir: session.workspaceDir,
          taskRoot: options.taskRoot,
          taskRootMode: options.taskRootMode,
        })
        const taskDirInfo = await ensureTaskDir({ root: rootInfo.root, task, sessionId: session.sessionId })
        prepared = { info: null, session, taskDir: taskDirInfo.dir }
      }
    } catch (error) {
      const failure = classifySetupError(error)
      return { status: 'error', task, error: { kind: failure.kind, message: failure.message } }
    }
    const cachedFilePath = options.knownFilePath(prepared.session.sessionId)
    const roots = {
      workspaceDir: prepared.session.workspaceDir,
      blendDir:
        prepared.info !== null && prepared.info.filePath !== ''
          ? path.dirname(prepared.info.filePath)
          : cachedFilePath === ''
            ? ''
            : path.dirname(cachedFilePath),
      taskDir: prepared.taskDir,
    }
    const timeoutMs = Math.min(args.timeoutMs ?? options.helperTimeoutMs, 600000)

    try {
      const result =
        runtime === null
          ? await runBlenderHelper({ helper, args: args.args, roots, helpersDir: options.helpersDir, send: options.send, timeoutMs, signal: signalOf(exec) })
          : await runPythonHelper({
              helper,
              args: args.args,
              roots,
              helpersDir: options.helpersDir,
              python: runtime.python,
              installHint: options.helperEnv.installHint(),
              timeoutMs,
              maxOutputChars: options.helperMaxOutputChars,
              signal: signalOf(exec),
            })
      const image = await firstImageAttachment(options, exec, result.outputs)
      /** @type {string[]} */
      const warnings = Array.isArray(result.warnings) ? [...result.warnings] : []
      if (roots.blendDir !== '' && path.dirname(roots.blendDir) === roots.blendDir) {
        warnings.push('The .blend directory is a drive root; every input path on that drive is allowed.')
      }
      if (helper.maintenance) {
        warnings.push('Maintenance helper: it may rewrite the skill library, not just the scene.')
      }
      const hasImageOutput =
        Array.isArray(result.outputs) &&
        result.outputs.some(
          (output) => isRecord(output) && typeof output.path === 'string' && /\.(png|jpe?g|webp|gif)$/i.test(output.path),
        )
      if (image === null && hasImageOutput) {
        warnings.push('Image blocks are unavailable for this model; use the saved path.')
      }
      if (options.audit.enabled) {
        await appendAudit({
          taskDir: prepared.taskDir,
          entry: {
            tool: 'blender_mcp_helper',
            sessionId: prepared.session.sessionId,
            turn: prepared.session.turn,
            task,
            description: `helper: ${helper.name}`,
            args: summarizeHelperArgs(args.args),
            status: result.status,
            outputs: result.outputs,
            undo: null,
            snapshot: '',
            fileChanged: false,
            durationMs: result.durationMs,
          },
        }).catch((error) => options.warn(`audit failed: ${error instanceof Error ? error.message : String(error)}`))
      }
      return {
        ...result,
        task,
        ...(image === null ? {} : { image }),
        warnings,
      }
    } catch (error) {
      const kind = error instanceof HelperError ? error.kind : 'helper-failed'
      const message = error instanceof Error ? error.message : String(error)
      options.warn(message)
      return { status: 'error', task, helper: helper.name, error: { kind, message } }
    }
  } finally {
    if (isPython) options.helperEnv.endHelper()
  }
}

/**
 * Attach the first image output, when the model can display images.
 *
 * @param {BridgeOptions} options - bridge options
 * @param {unknown} exec - tool execution context
 * @param {unknown} outputs - helper output descriptors
 * @returns {Promise<unknown | null>} attachment reference or null
 */
async function firstImageAttachment(options, exec, outputs) {
  if (!Array.isArray(outputs)) return null
  for (const output of outputs) {
    if (!isRecord(output) || typeof output.path !== 'string' || output.missing === true) continue
    const match = /\.(png|jpe?g|webp|gif)$/i.exec(output.path)
    if (match === null) continue
    const extension = match[1].toLowerCase()
    const mediaType = extension === 'png' ? 'image/png' : extension === 'webp' ? 'image/webp' : extension === 'gif' ? 'image/gif' : 'image/jpeg'
    return await maybeAttach(options, exec, output.path, mediaType, path.basename(output.path))
  }
  return null
}

/**
 * @param {unknown} value - catalog value
 * @returns {string} model-facing summary
 */
function renderHelpers(value) {
  if (!isRecord(value) || !Array.isArray(value.helpers)) return JSON.stringify(value, null, 2)
  const ready = value.helpers.filter((helper) => isRecord(helper) && helper.ready === true).length
  const lines = [`Helpers: ${value.helpers.length} (ready ${ready})`]
  if (isRecord(value.env)) lines.push(...renderEnvSummary(value.env))
  else if (isRecord(value.error)) lines.push(`Env error: ${String(value.error.message)}`)
  for (const helper of value.helpers) {
    if (!isRecord(helper)) continue
    const params = Array.isArray(helper.params) ? helper.params.map((param) => (isRecord(param) ? String(param.name) : '?')).join(', ') : ''
    lines.push(
      `- ${String(helper.name)} [${String(helper.runtime)}]${helper.maintenance === true ? ' (maintenance)' : ''}` +
        ` ready=${String(helper.ready)}${Array.isArray(helper.missing) && helper.missing.length > 0 ? ` missing=${helper.missing.join(',')}` : ''}` +
        ` params: ${params}`,
    )
  }
  return lines.join('\n')
}

/**
 * @param {Record<string, unknown>} env - environment status
 * @returns {string[]} compact environment lines
 */
function renderEnvSummary(env) {
  const state = typeof env.state === 'string' ? env.state : 'unknown'
  const base = isRecord(env.base) ? env.base : {}
  const install = isRecord(env.install) ? env.install : {}
  const hints = isRecord(env.hints) ? env.hints : {}
  /** @type {string[]} */
  const lines = []
  const stateText =
    state === 'ready'
      ? 'ready'
      : state === 'outdated'
        ? 'ready but outdated (the plugin lock changed; reinstall to update)'
        : state === 'incomplete'
          ? `incomplete (missing: ${Array.isArray(env.missing) ? env.missing.join(', ') : 'unknown'})`
          : state === 'broken'
            ? 'broken (rebuild it)'
            : 'not installed'
  const baseText =
    base.valid === true
      ? `base ${String(base.blenderVersion || 'Blender')} / Python ${String(base.version)}`
      : 'base unknown (connect Blender or set helper.basePython)'
  lines.push(`Env: ${stateText}; ${baseText}`)
  const packages = isRecord(env.packages) ? env.packages : {}
  const versions = HELPER_PACKAGES.map((name) => (typeof packages[name] === 'string' ? `${name} ${packages[name]}` : '')).filter(
    (entry) => entry !== '',
  )
  if (versions.length > 0) lines.push(`Packages: ${versions.join(', ')}`)
  if (install.state === 'running') {
    const seconds = typeof install.elapsedMs === 'number' ? Math.round(install.elapsedMs / 1000) : 0
    lines.push(`Installing: ${String(install.phase)} (${seconds}s); log ${String(install.logPath)}`)
  }
  if (install.state === 'interrupted') lines.push('Last install was interrupted; retry it from the settings page.')
  if (install.state === 'failed' && isRecord(install.error)) lines.push(`Last install failed: ${String(install.error.message)}`)
  if (env.usable !== true && install.state !== 'running' && typeof hints.installCommand === 'string') {
    lines.push(`Fix: open the local settings page (npm run settings), or run: ${hints.installCommand}`)
  }
  return lines
}

/**
 * @param {unknown} value - helper result
 * @returns {Array<{type: 'text', text: string} | {type: 'image', attachment: unknown}>} content blocks
 */
function renderHelperResult(value) {
  if (!isRecord(value)) return [{ type: 'text', text: 'Helper: no result.' }]
  if (value.status !== 'ok') {
    const error = isRecord(value.error) ? value.error : {}
    const lines = [`Helper failed: ${typeof error.message === 'string' ? error.message : 'unknown error'}`]
    const stderr = typeof value.stderr === 'string' ? value.stderr.trim() : ''
    if (stderr !== '') lines.push(`stderr: ${stderr.split('\n').slice(-8).join('\n')}`)
    const stdout = typeof value.stdout === 'string' ? value.stdout.trim() : ''
    if (stdout !== '') lines.push(`stdout: ${stdout.split('\n').slice(-8).join('\n')}`)
    return [{ type: 'text', text: lines.join('\n') }]
  }
  const outputs = Array.isArray(value.outputs)
    ? value.outputs
        .filter(isRecord)
        .map((output) => `${String(output.path)}${output.missing === true ? ' (missing)' : ''}`)
        .join(', ')
    : ''
  /** @type {Array<{type: 'text', text: string} | {type: 'image', attachment: unknown}>} */
  const blocks = [
    {
      type: 'text',
      text: `Helper ${String(value.helper)} (${String(value.runtime)}) finished in ${String(value.durationMs)} ms. Outputs: ${outputs}`,
    },
  ]
  if (value.report !== undefined && value.report !== null) blocks.push({ type: 'text', text: JSON.stringify(value.report) })
  if (value.image !== undefined && value.image !== null) blocks.push({ type: 'image', attachment: value.image })
  const stdout = typeof value.stdout === 'string' ? value.stdout.trim() : ''
  if (stdout !== '') blocks.push({ type: 'text', text: `stdout: ${stdout.split('\n').slice(-8).join('\n')}` })
  const stderr = typeof value.stderr === 'string' ? value.stderr.trim() : ''
  if (stderr !== '') blocks.push({ type: 'text', text: `stderr: ${stderr}` })
  const warnings = Array.isArray(value.warnings) ? value.warnings : []
  if (warnings.length > 0) blocks.push({ type: 'text', text: warnings.map((warning) => `Warning: ${String(warning)}`).join('\n') })
  return blocks
}

/**
 * Render an image-bearing tool value as text plus an optional image block.
 *
 * Handles the three render outcomes: a finished image, a render whose reply
 * was lost (`timeout`) and a background render that started (`running`).
 *
 * @param {unknown} value - tool value
 * @param {string} title - result title
 * @returns {Array<{type: 'text', text: string} | {type: 'image', attachment: unknown}>} content blocks
 */
function renderAttachment(value, title) {
  if (!isRecord(value)) return [{ type: 'text', text: `${title}: no result.` }]
  if (value.status === 'ok') return finishedRenderBlocks(value, title)
  if (value.status === 'timeout' || value.status === 'running') return pendingRenderBlocks(value, title)
  const error = isRecord(value.error) ? value.error : {}
  const lines = [`${title} failed: ${typeof error.message === 'string' ? error.message : 'unknown error'}`]
  if (typeof value.path === 'string' && value.path !== '') lines.push(`Render file: ${value.path}`)
  if (typeof value.jobId === 'string' && value.jobId !== '') lines.push(`Job: ${value.jobId}`)
  const warnings = Array.isArray(value.warnings) ? value.warnings : []
  if (warnings.length > 0) lines.push(...warnings.map((warning) => `Warning: ${String(warning)}`))
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Blocks for one finished render (also used by the render-status tool).
 *
 * @param {Record<string, unknown>} value - finished render value
 * @param {string} title - result title
 * @returns {Array<{type: 'text', text: string} | {type: 'image', attachment: unknown}>} content blocks
 */
function finishedRenderBlocks(value, title) {
  /** @type {Array<{type: 'text', text: string} | {type: 'image', attachment: unknown}>} */
  const blocks = [
    {
      type: 'text',
      text: `${title}: ${String(value.path)} (${String(value.width)}x${String(value.height)}, ${String(value.bytes)} bytes, ${String(value.tookMs)} ms)`,
    },
  ]
  if (value.image !== undefined && value.image !== null) {
    blocks.push({ type: 'image', attachment: value.image })
  }
  const lines = []
  if (typeof value.jobId === 'string' && value.jobId !== '') {
    const statusPath = typeof value.statusPath === 'string' && value.statusPath !== '' ? ` (status: ${value.statusPath})` : ''
    lines.push(`Job: ${value.jobId}${statusPath}.`)
  }
  if (typeof value.estimateSeconds === 'number') lines.push(`Estimate from earlier renders: ~${String(value.estimateSeconds)} s.`)
  const warnings = Array.isArray(value.warnings) ? value.warnings : []
  if (warnings.length > 0) lines.push(...warnings.map((warning) => `Warning: ${String(warning)}`))
  if (lines.length > 0) blocks.push({ type: 'text', text: lines.join('\n') })
  return blocks
}

/**
 * Blocks for a render that timed out or was started without waiting.
 *
 * @param {Record<string, unknown>} value - pending render value
 * @param {string} title - result title
 * @returns {Array<{type: 'text', text: string} | {type: 'image', attachment: unknown}>} content blocks
 */
function pendingRenderBlocks(value, title) {
  const jobId = typeof value.jobId === 'string' ? value.jobId : ''
  const lines = []
  if (value.status === 'running') {
    lines.push(`${title} started: job ${jobId} is still running in Blender (background).`)
  } else {
    const elapsed = typeof value.elapsedMs === 'number' ? ` after ${String(value.elapsedMs)} ms` : ''
    lines.push(`${title} did not finish${elapsed}: job ${jobId} may still be running in Blender.`)
  }
  if (typeof value.state === 'string') lines.push(`Job state: ${value.state}.`)
  if (typeof value.path === 'string' && value.path !== '') lines.push(`Output when it finishes: ${value.path}`)
  if (typeof value.estimateSeconds === 'number') lines.push(`Rough estimate: ~${String(value.estimateSeconds)} s.`)
  lines.push(
    `Next: call blender_mcp_render_status with task "${String(value.task)}"` +
      `${jobId === '' ? '' : ` and jobId "${jobId}"`}; do not start another render until it reports done or failed.`,
  )
  const warnings = Array.isArray(value.warnings) ? value.warnings : []
  if (warnings.length > 0) lines.push(...warnings.map((warning) => `Warning: ${String(warning)}`))
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * @param {unknown} value - render-status value
 * @returns {Array<{type: 'text', text: string} | {type: 'image', attachment: unknown}>} content blocks
 */
function renderRenderStatus(value) {
  if (!isRecord(value)) return [{ type: 'text', text: 'Render status: no result.' }]
  if (value.status === 'ok') return finishedRenderBlocks(value, 'Render job')
  if (value.status === 'running') {
    const jobId = typeof value.jobId === 'string' ? value.jobId : ''
    const elapsed = typeof value.elapsedMs === 'number' ? ` (${Math.round(value.elapsedMs / 1000)} s so far)` : ''
    const lines = [`Render job ${jobId}: still running${elapsed}.`]
    if (typeof value.path === 'string' && value.path !== '') lines.push(`Output will appear at: ${value.path}`)
    if (typeof value.estimateSeconds === 'number') lines.push(`Rough estimate: ~${String(value.estimateSeconds)} s total.`)
    lines.push('Blender stays busy until the render finishes; poll this tool again instead of starting a new render.')
    const warnings = Array.isArray(value.warnings) ? value.warnings : []
    if (warnings.length > 0) lines.push(...warnings.map((warning) => `Warning: ${String(warning)}`))
    return [{ type: 'text', text: lines.join('\n') }]
  }
  const error = isRecord(value.error) ? value.error : {}
  const jobId = typeof value.jobId === 'string' && value.jobId !== '' ? value.jobId : '(unknown)'
  const lines = [`Render job ${jobId}: ${value.status === 'error' ? 'failed' : 'not found'}.`]
  if (typeof error.message === 'string' && error.message !== '') lines.push(`Reason: ${error.message}`)
  if (typeof value.path === 'string' && value.path !== '') lines.push(`Render file: ${value.path}`)
  if (typeof value.statusPath === 'string' && value.statusPath !== '') lines.push(`Status file: ${value.statusPath}`)
  const warnings = Array.isArray(value.warnings) ? value.warnings : []
  if (warnings.length > 0) lines.push(...warnings.map((warning) => `Warning: ${String(warning)}`))
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Map the guarded payload envelope to the tool value.
 *
 * @param {string} task - task name
 * @param {ReplyEnvelope} envelope - add-on reply envelope
 * @returns {Record<string, unknown>} tool value
 */
function mapExecEnvelope(task, envelope) {
  const inner = /** @type {Record<string, unknown>} */ (envelope.result)
  const blocked = isRecord(inner.guard) && Array.isArray(inner.guard.blocked) ? inner.guard.blocked : []
  return {
    status: inner.status === 'ok' ? 'ok' : blocked.length > 0 ? 'blocked' : 'error',
    task,
    result: inner.result,
    undo: inner.undo,
    guard: inner.guard,
    ...(blocked.length > 0 ? { blocked } : {}),
    warnings: Array.isArray(inner.warnings) ? inner.warnings : [],
    stdout: envelope.stdout,
    stderr: envelope.stderr,
    handoffHint: HANDOFF_HINT,
    ...(inner.status === 'ok' ? {} : { error: inner.error }),
  }
}

/**
 * Wrap user code with result capture, the guard, and a guaranteed undo step.
 *
 * Kept for callers that only need the classic wrapper; the real pipeline uses
 * `wrapWithGuard` from `guardPayload.js`.
 *
 * @param {string} userCode - Python supplied by the model
 * @param {string} task - task name used in the undo message
 * @returns {string} wrapper Python
 */
export function wrapExecCode(userCode, task) {
  return wrapWithGuard(userCode, {
    taskRoot: '',
    undoMessage: `codex-blender: ${task}`,
    guardEnabled: false,
  })
}

/**
 * @typedef {object} ReplyEnvelope
 * @property {string} status
 * @property {unknown} result
 * @property {string} stdout
 * @property {string} stderr
 * @property {string} message
 * @property {string} traceback
 */

/**
 * Normalize the add-on's reply envelope.
 *
 * @param {unknown} response - parsed add-on reply
 * @returns {ReplyEnvelope} normalized envelope
 */
function readReplyEnvelope(response) {
  if (!isRecord(response)) {
    return { status: 'error', result: undefined, stdout: '', stderr: '', message: 'The peer reply was not an object.', traceback: '' }
  }
  const result = response.result
  const errorRecord = isRecord(result) ? result.error : undefined
  const tracebackText = isRecord(errorRecord) && typeof errorRecord.traceback === 'string' ? errorRecord.traceback : ''
  return {
    status: typeof response.status === 'string' ? response.status : 'error',
    result,
    stdout: typeof response.stdout === 'string' ? response.stdout : '',
    stderr: typeof response.stderr === 'string' ? response.stderr : '',
    message: typeof response.message === 'string' ? response.message : '',
    traceback: tracebackText,
  }
}

/**
 * Format the read-only performance block as compact lines.
 *
 * Every line is optional: a missing Cycles add-on or an old peer simply
 * produces fewer lines, and `performance` itself may be absent.
 *
 * @param {unknown} value - normalized performance block from the handshake
 * @returns {string[]} model-facing lines, possibly empty
 */
function formatPerformance(value) {
  if (!isRecord(value)) return []
  /** @type {string[]} */
  const lines = []
  const engine = typeof value.engine === 'string' ? value.engine : ''
  const threads = isRecord(value.threads) ? value.threads : {}
  const threadMode = typeof threads.mode === 'string' ? threads.mode : ''
  const threadCount = typeof threads.count === 'number' ? threads.count : 0
  const cycles = isRecord(value.cycles) ? value.cycles : null
  const eevee = isRecord(value.eevee) ? value.eevee : null

  /** @type {string[]} */
  const parts = []
  if (engine !== '') parts.push(`engine ${engine}`)
  if (threadMode !== '') {
    const count = threadMode === 'AUTO' ? '' : threadCount > 0 ? ` (${String(threadCount)})` : ''
    parts.push(`threads ${threadMode}${count}`)
  }
  if (cycles !== null) {
    const deviceType = typeof cycles.deviceType === 'string' && cycles.deviceType !== '' ? cycles.deviceType : 'not set'
    parts.push(`Cycles compute ${deviceType}${deviceType === 'NONE' ? ' (CPU only)' : ''}`)
    const denoiser = typeof cycles.denoiser === 'string' && cycles.denoiser !== '' ? ` (${cycles.denoiser})` : ''
    parts.push(`denoise ${cycles.denoising === true ? 'on' : 'off'}${denoiser}`)
    const samples = typeof cycles.samples === 'number' ? cycles.samples : 0
    const previewSamples = typeof cycles.previewSamples === 'number' ? cycles.previewSamples : 0
    const adaptive =
      cycles.adaptiveSampling === true
        ? `, adaptive @${String(typeof cycles.adaptiveThreshold === 'number' ? cycles.adaptiveThreshold : 0)}`
        : ''
    parts.push(`samples ${String(samples)} (preview ${String(previewSamples)}${adaptive})`)
  }
  if (parts.length > 0) lines.push(`Render performance: ${parts.join('; ')}.`)

  if (cycles !== null) {
    const devices = Array.isArray(cycles.devices) ? cycles.devices.filter(isRecord) : []
    const total = typeof cycles.deviceCount === 'number' ? cycles.deviceCount : devices.length
    if (devices.length === 0) {
      lines.push(
        'Cycles devices: none listed yet — open Blender Preferences → System (or render once with Cycles) ' +
          'so Blender enumerates them.',
      )
    } else {
      const rows = devices.map((device) => {
        const name = typeof device.name === 'string' && device.name !== '' ? device.name : '?'
        const type = typeof device.type === 'string' && device.type !== '' ? device.type : '?'
        return `${name} [${type}, ${device.use === true ? 'used' : 'idle'}]`
      })
      const more = total > devices.length ? `, +${String(total - devices.length)} more` : ''
      lines.push(`Cycles devices (${String(total)}): ${rows.join(', ')}${more}.`)
    }
  }

  if (eevee !== null) {
    const renderSamples = typeof eevee.renderSamples === 'number' ? eevee.renderSamples : 0
    const viewportSamples = typeof eevee.viewportSamples === 'number' ? eevee.viewportSamples : 0
    lines.push(`EEVEE samples: ${String(renderSamples)} (viewport ${String(viewportSamples)}).`)
  }

  const color = isRecord(value.colorManagement) ? value.colorManagement : null
  if (color !== null) {
    /** @type {string[]} */
    const colorParts = []
    if (typeof color.displayDevice === 'string' && color.displayDevice !== '') colorParts.push(`display ${color.displayDevice}`)
    if (typeof color.viewTransform === 'string' && color.viewTransform !== '') colorParts.push(`view ${color.viewTransform}`)
    if (typeof color.look === 'string' && color.look !== '') colorParts.push(`look ${color.look}`)
    if (typeof color.exposure === 'number' && color.exposure !== 0) colorParts.push(`exposure ${String(color.exposure)}`)
    if (typeof color.gamma === 'number' && color.gamma !== 0 && color.gamma !== 1) colorParts.push(`gamma ${String(color.gamma)}`)
    if (colorParts.length > 0) lines.push(`Color management: ${colorParts.join('; ')}.`)
  }
  return lines
}

/**
 * @param {unknown} value - status result
 * @returns {string} model-facing summary
 */
function renderStatus(value) {
  const status = /** @type {Record<string, unknown>} */ (value)
  if (status.connected !== true) {
    const error = isRecord(status.error) ? status.error : null
    const actions = error && Array.isArray(error.actions) ? error.actions.map((a) => `- ${String(a)}`) : []
    return [
      `Not connected to Blender at ${String(status.host)}:${String(status.port)}.`,
      error ? `Reason (${String(error.kind)}): ${String(error.message)}` : 'Reason unknown.',
      ...(actions.length > 0 ? ['Next steps:', ...actions] : []),
    ].join('\n')
  }
  const lines = [
    `Connected to Blender ${String(status.blenderVersion)} at ${String(status.host)}:${String(status.port)}.`,
    `File: ${status.filePath === '' ? '(unsaved)' : String(status.filePath)}`,
    `Dirty: ${status.isDirty === true ? 'yes' : 'no'}; objects: ${String(status.objectCount)}; scene: ${String(status.activeScene)}; mode: ${String(status.mode)}; undo limit: ${String(status.undoStepLimit)} (preference; not current history).`,
    `Render: ${formatRenderSettings(status.renderSettings)}`,
    ...formatPerformance(status.performance),
    `Snapshot policy: ${formatSnapshotPolicy(status.snapshotPolicy)}`,
    `Task root: ${status.taskRoot === null ? '(none)' : String(status.taskRoot)}`,
    ...(isRecord(status.docs) && typeof status.docs.manualEn === 'string' ? [`Docs: ${status.docs.manualEn}`] : []),
  ]
  const taskDirs = Array.isArray(status.taskDirs) ? status.taskDirs : []
  if (taskDirs.length > 0) {
    lines.push('Task directories:')
    for (const item of taskDirs) {
      if (!isRecord(item)) continue
      const newest = typeof item.newestSnapshot === 'string' ? `, newest ${item.newestSnapshot}` : ''
      const modified =
        typeof item.modifiedAt === 'string' && item.modifiedAt !== '' ? `, modified ${item.modifiedAt.slice(0, 19).replace('T', ' ')}` : ''
      const gap =
        typeof item.writesSinceSnapshot === 'number' &&
        item.writesSinceSnapshot > 0 &&
        typeof item.lastSnapshotName === 'string'
          ? `, ${item.writesSinceSnapshot} writes since ${item.lastSnapshotName}`
          : ''
      lines.push(`- ${String(item.name)} (${String(item.snapshots)} snapshots${newest}${modified}${gap})`)
      const details = Array.isArray(item.snapshotDetails) ? item.snapshotDetails : []
      for (const snapshot of details) {
        if (!isRecord(snapshot)) continue
        const bytes = typeof snapshot.bytes === 'number' ? snapshot.bytes : 0
        const snapshotModified =
          typeof snapshot.modifiedAt === 'string' && snapshot.modifiedAt !== ''
            ? snapshot.modifiedAt.slice(0, 19).replace('T', ' ')
            : 'unknown'
        lines.push(`  - ${String(snapshot.name)} (${String(bytes)} bytes, ${snapshotModified})`)
      }
    }
  }
  const warnings = Array.isArray(status.warnings) ? status.warnings : []
  if (warnings.length > 0) lines.push(...warnings.map((w) => `Warning: ${String(w)}`))
  return lines.join('\n')
}

/**
 * @param {unknown} value - exec result
 * @returns {string} model-facing summary
 */
function renderExec(value) {
  if (!isRecord(value)) return 'No result.'
  const lines = [`Status: ${String(value.status)} (task: ${String(value.task)})`]
  if (value.snapshot !== undefined) {
    const snapshot = isRecord(value.snapshot) ? value.snapshot : {}
    const reason = typeof snapshot.reason === 'string' && snapshot.reason !== '' ? `, automatic: ${snapshot.reason}` : ''
    lines.push(
      `Snapshot: ${String(snapshot.path)} (${String(snapshot.bytes)} bytes, ${String(snapshot.tookMs)} ms${reason}). ` +
        'To go back, the user opens it in Blender; the plugin never restores a snapshot itself.',
    )
  }
  if (isRecord(value.script)) {
    const script = value.script
    const hash = typeof script.sha256 === 'string' ? script.sha256.slice(0, 16) : ''
    lines.push(`Script: ${String(script.path)} (${String(script.bytes)} bytes, sha256 ${hash}): scanned before sending.`)
  }
  if (value.error !== undefined) {
    const error = isRecord(value.error) ? value.error : {}
    lines.push(`Error: ${typeof error.message === 'string' ? error.message : 'unknown error'}`)
    const tracebackText = typeof error.traceback === 'string' ? error.traceback.trim() : ''
    if (tracebackText !== '') {
      const frames = tracebackText.split('\n').slice(-6)
      lines.push('Traceback (tail):', ...frames.map((frame) => `  ${frame}`))
    }
  }
  if (Array.isArray(value.blocked)) {
    const guard = isRecord(value.guard) ? value.guard : {}
    const total = typeof guard.blockedTotal === 'number' ? guard.blockedTotal : null
    const suffix = total !== null && total > value.blocked.length ? ` (showing ${value.blocked.length} of ${total})` : ''
    lines.push(`Blocked: ${JSON.stringify(value.blocked)}${suffix}`)
  }
  if (value.suggestedPath !== undefined) lines.push(`Suggested path: ${String(value.suggestedPath)}`)
  if (value.undo !== undefined) lines.push(`Undo: ${JSON.stringify(value.undo)}`)
  if (isRecord(value.undoUsage) && typeof value.undoUsage.pluginPushes === 'number' && value.undoUsage.pluginPushes > 0) {
    const limit =
      typeof value.undoUsage.stepLimit === 'number' && value.undoUsage.stepLimit > 0 ? String(value.undoUsage.stepLimit) : 'unknown'
    lines.push(
      `Undo usage: ${String(value.undoUsage.pluginPushes)} plugin pushes this session ` +
        `(preference limit ${limit}; estimate, not the current history depth).`,
    )
  }
  if (value.changes !== undefined) lines.push(`Changes: ${JSON.stringify(value.changes)}`)
  if (value.result !== undefined) lines.push(`Result: ${JSON.stringify(value.result)}`)
  if (value.stdout) lines.push(`stdout: ${String(value.stdout)}`)
  if (value.stderr) lines.push(`stderr: ${String(value.stderr)}`)
  const warnings = Array.isArray(value.warnings) ? value.warnings : []
  if (warnings.length > 0) lines.push(...warnings.map((w) => `Warning: ${String(w)}`))
  if (typeof value.handoffHint === 'string') lines.push(value.handoffHint)
  return lines.join('\n')
}

/**
 * @param {unknown} value - snapshot result
 * @returns {string} model-facing summary
 */
function renderSnapshot(value) {
  if (!isRecord(value)) return 'No result.'
  if (value.status !== 'ok') {
    const error = isRecord(value.error) ? value.error : {}
    return `Snapshot failed: ${typeof error.message === 'string' ? error.message : 'unknown error'}`
  }
  const lines = [
    `Snapshot written: ${String(value.path)} (${String(value.bytes)} bytes, ${String(value.tookMs)} ms)`,
  ]
  const writesSincePrevious = typeof value.writesSincePrevious === 'number' ? value.writesSincePrevious : 0
  if (writesSincePrevious > 0) lines.push(`${writesSincePrevious} writes since the previous snapshot.`)
  const removed = Array.isArray(value.removed) ? value.removed : []
  if (removed.length > 0) lines.push(`Rotated out: ${removed.map(String).join(', ')}`)
  lines.push('To go back, the user opens this file in Blender; the plugin never restores a snapshot automatically.')
  return lines.join('\n')
}

/**
 * @param {unknown} settings - render settings
 * @returns {string} one-line summary
 */
function formatRenderSettings(settings) {
  if (!isRecord(settings)) return '(unknown)'
  return `${String(settings.engine)}, ${String(settings.width)}x${String(settings.height)} @ ${String(settings.resolutionPercentage)}%, ${String(settings.samples)} samples, ${String(settings.fileFormat)}`
}

/**
 * @param {unknown} policy - snapshot policy from `status`
 * @returns {string} one-line summary
 */
function formatSnapshotPolicy(policy) {
  if (!isRecord(policy)) return '(unknown)'
  if (policy.enabled !== true) return 'disabled (no automatic snapshots)'
  const keep = `; keep ${String(policy.generations)} generations`
  const mode = String(policy.on)
  if (policy.on === 'write') return `${mode}; before every write call${keep}`
  const destructive = policy.onDestructive === true ? 'on' : 'off'
  const first = `before the first write of each turn and delete-like calls (destructive trigger ${destructive})`
  if (policy.on === 'turn') return `${mode}; ${first}; every ${String(policy.everyWrites)} writes only adds a reminder${keep}`
  return `${mode}; ${first}, then every ${String(policy.everyWrites)} writes${keep}`
}

/**
 * @param {unknown} value - candidate object
 * @returns {value is Record<string, unknown>} whether the value is a plain object
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
