/**
 * Dynamic markdown agent preset loader for `<workspace>/.dsh/agents/*.md` and `$DSH_HOME/agents/*.md`.
 *
 * Project-local presets are isolated per canonical `workspaceDir` using a deterministic
 * `ws-<hash>/<id>` namespace and per-workspace sync buckets so switching projects or
 * running parallel sessions across workspaces never mixes or overwrites presets.
 *
 * @module @deepseek-ai/dsh-agent-preset-registry/workspace-presets
 */

import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import type { PresetDefinition } from './definition.ts'

const MAX_AGENT_FILES = 64
const MAX_AGENT_FILE_BYTES = 256 * 1024
const ID_CLEAN = /[^a-z0-9_-]+/g

const FRONTMATTER_OPEN = /^(?:\uFEFF)?---[ \t]*\r?\n/
const FRONTMATTER_EMPTY_CLOSE = /^---[ \t]*(?:\r?\n|$)/
const FRONTMATTER_CLOSE = /\r?\n---[ \t]*(?=\r?\n|$)/

interface ToolCatalogEntry {
  readonly key: string
  readonly aliases: readonly string[]
  readonly id: string
  readonly name: string
  readonly config?: Record<string, unknown>
}

const STANDARD_TOOLS: readonly ToolCatalogEntry[] = [
  { key: 'bash', aliases: ['shell', 'terminal', 'tool-bash'], id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
  { key: 'fs', aliases: ['files', 'read', 'write', 'edit', 'tool-fs'], id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
  {
    key: 'search',
    aliases: ['grep', 'glob', 'fs-search', 'tool-fs-search'],
    id: 'tool-fs-search',
    name: '@deepseek-ai/dsh-tool-fs-search',
    config: { sampleOverCapGlobResults: false },
  },
  { key: 'jobs', aliases: ['tool-jobs'], id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
  { key: 'skill', aliases: ['skills', 'tool-skill'], id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
  { key: 'todo', aliases: ['todos', 'tool-todo'], id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
  { key: 'web', aliases: ['fetch', 'web-search', 'tool-web'], id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },
]

interface ParsedFrontmatter {
  readonly id?: string
  readonly name?: string
  readonly description?: string
  readonly model?: string
  readonly tools?: readonly string[]
  readonly disallowedTools?: readonly string[]
  readonly order?: number
  readonly body: string
}

/** Single plugin row entry inside a {@link PresetDefinition}. */
export type PresetPluginRow = PresetDefinition['plugins'][number]

/** Options controlling markdown preset resolution. */
export interface MarkdownPresetOptions {
  /** Plugins copied dynamically from the registry's `standard` preset when available. */
  readonly standardPlugins?: readonly PresetPluginRow[]
}

/** Result of discovering workspace-scoped project presets. */
export interface WorkspacePresetDiscovery {
  readonly workspaceKey: string
  readonly namespace: string
  readonly presets: readonly PresetDefinition[]
}

/** Registration hooks consumed by {@link DynamicPresetSyncManager}. */
export interface DynamicPresetSyncHooks {
  readonly hasDefinition: (id: string) => boolean
  readonly register: (definition: PresetDefinition) => Promise<() => Promise<void>>
  readonly getStandardPlugins?: () => readonly PresetPluginRow[] | undefined
  readonly onWarn?: (message: string) => void
}

/** Result of synchronizing dynamic presets for global scope and an optional workspace. */
export interface DynamicPresetSyncResult {
  readonly loaded: readonly string[]
  readonly removed: readonly string[]
}

interface DynamicPresetEntry {
  readonly fingerprint: string
  readonly dispose: () => Promise<void>
}

function normalizeStringList(value: unknown): readonly string[] | undefined {
  if (Array.isArray(value)) {
    const out = value.map(item => typeof item === 'string' ? item.trim().toLowerCase() : '').filter(Boolean)
    return out.length > 0 ? out : undefined
  }
  if (typeof value === 'string') {
    const out = value.split(',').map(part => part.trim().toLowerCase()).filter(Boolean)
    return out.length > 0 ? out : undefined
  }
  return undefined
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('\'') && trimmed.endsWith('\''))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseSimpleYamlMap(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  const lines = text.split(/\r?\n/)
  let currentListKey: string | undefined
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    if (currentListKey !== undefined && /^\s+-\s+/.test(rawLine)) {
      const item = unquote(rawLine.replace(/^\s+-\s+/, ''))
      const arr = result[currentListKey]
      if (Array.isArray(arr) && item.length > 0) arr.push(item)
      continue
    }
    currentListKey = undefined
    const colon = rawLine.indexOf(':')
    if (colon <= 0) continue
    const key = rawLine.slice(0, colon).trim()
    if (!/^[A-Za-z0-9_-]+$/.test(key)) continue
    const rest = rawLine.slice(colon + 1).trim()
    if (rest.length === 0) {
      result[key] = []
      currentListKey = key
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      result[key] = rest
        .slice(1, -1)
        .split(',')
        .map(part => unquote(part))
        .filter(Boolean)
    } else if (/^-?\d+(?:\.\d+)?$/.test(rest)) {
      result[key] = Number(rest)
    } else if (rest === 'true' || rest === 'false') {
      result[key] = rest === 'true'
    } else {
      result[key] = unquote(rest)
    }
  }
  return result
}

function parseFrontmatter(raw: string): ParsedFrontmatter {
  const openMatch = FRONTMATTER_OPEN.exec(raw)
  if (openMatch === null) {
    return { body: raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim() }
  }
  const rest = raw.slice(openMatch[0].length)
  let headerText: string
  let afterFence: string

  const emptyClose = FRONTMATTER_EMPTY_CLOSE.exec(rest)
  if (emptyClose !== null) {
    headerText = ''
    afterFence = rest.slice(emptyClose[0].length)
  } else {
    const closeMatch = FRONTMATTER_CLOSE.exec(rest)
    if (closeMatch === null) {
      return { body: raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim() }
    }
    headerText = rest.slice(0, closeMatch.index)
    afterFence = rest.slice(closeMatch.index + closeMatch[0].length).replace(/^\r?\n/, '')
  }

  const body = afterFence.replace(/\r\n/g, '\n').trim()
  const record = parseSimpleYamlMap(headerText)
  const str = (key: string): string | undefined => {
    const val = record[key]
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined
  }
  const num = (key: string): number | undefined => {
    const val = record[key]
    return typeof val === 'number' && Number.isFinite(val) ? val : undefined
  }
  const tools = normalizeStringList(record.tools)
  const disallowedTools = normalizeStringList(record.disallowedTools ?? record.disallowed_tools)
  const id = str('id')
  const name = str('name')
  const description = str('description')
  const model = str('model')
  const order = num('order')
  return {
    ...(id === undefined ? {} : { id }),
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
    ...(model === undefined ? {} : { model }),
    ...(tools === undefined ? {} : { tools }),
    ...(disallowedTools === undefined ? {} : { disallowedTools }),
    ...(order === undefined ? {} : { order }),
    body,
  }
}

function sanitizePresetId(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(ID_CLEAN, '-').replace(/^-+|-+$/g, '')
  return cleaned.slice(0, 64)
}

function matchesTool(entry: ToolCatalogEntry, token: string): boolean {
  return entry.key === token || entry.id === token || entry.aliases.includes(token)
}

const BASE_CONTEXT_PLUGIN_IDS = new Set(['persona', 'agent-instructions', 'time-context'])

function matchesStandardRowToken(row: PresetPluginRow, token: string): boolean {
  const normalizedId = row.id?.toLowerCase()
  const normalizedName = row.name.toLowerCase()
  if (normalizedId === token || normalizedName === token) return true
  if (normalizedId !== undefined && normalizedId.startsWith('tool-') && normalizedId.slice(5) === token) {
    return true
  }
  const strippedName = normalizedName.replace(/^@deepseek-ai\/dsh-(?:experimental-)?/, '')
  if (strippedName === token || strippedName.replace(/^tool-/, '') === token) {
    return true
  }
  for (const entry of STANDARD_TOOLS) {
    if ((row.id === entry.id || row.name === entry.name) && matchesTool(entry, token)) {
      return true
    }
  }
  return false
}

function isSkillFilesystemRow(row: PresetPluginRow): boolean {
  return row.id === 'skill-filesystem' || row.name === '@deepseek-ai/dsh-skill-filesystem'
}

function isToolSkillRow(row: PresetPluginRow): boolean {
  return row.id === 'tool-skill' || row.name === '@deepseek-ai/dsh-tool-skill'
}

function resolvePluginsFromStandard(
  standardPlugins: readonly PresetPluginRow[],
  personaPrefix: string,
  allow: readonly string[] | undefined,
  deny: readonly string[],
): PresetPluginRow[] {
  const plugins: PresetPluginRow[] = [
    {
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: { prefix: personaPrefix },
    },
  ]

  const instructionsRow = standardPlugins.find(r => r.id === 'agent-instructions' || r.name === '@deepseek-ai/dsh-agent-instructions')
  const timeRow = standardPlugins.find(r => r.id === 'time-context' || r.name === '@deepseek-ai/dsh-time-context')
  const skillFsRow = standardPlugins.find(isSkillFilesystemRow)

  const defaultInstructions: PresetPluginRow = instructionsRow ?? {
    id: 'agent-instructions',
    name: '@deepseek-ai/dsh-agent-instructions',
    config: { maxBytes: 65536 },
  }
  const defaultTime: PresetPluginRow = timeRow ?? {
    id: 'time-context',
    name: '@deepseek-ai/dsh-time-context',
  }
  if (!deny.some(token => matchesStandardRowToken(defaultInstructions, token))) {
    plugins.push(defaultInstructions)
  }
  if (!deny.some(token => matchesStandardRowToken(defaultTime, token))) {
    plugins.push(defaultTime)
  }

  const selectedToolRows: PresetPluginRow[] = []
  for (const row of standardPlugins) {
    if (row.id !== undefined && BASE_CONTEXT_PLUGIN_IDS.has(row.id)) continue
    if (isSkillFilesystemRow(row)) continue
    if (deny.some(token => matchesStandardRowToken(row, token))) continue

    const isGroup = (row as { group?: unknown }).group === true && Array.isArray(row.config)
    if (isGroup) {
      const children = row.config as readonly PresetPluginRow[]
      const groupAllowed = allow === undefined || allow.some(token => matchesStandardRowToken(row, token))
      const filteredChildren = children.filter((child) => {
        if (deny.some(token => matchesStandardRowToken(child, token))) return false
        if (child.disabled === true && allow === undefined) return false
        if (groupAllowed) return true
        return allow.some(token => matchesStandardRowToken(child, token))
      })
      if (filteredChildren.length > 0) {
        selectedToolRows.push({ ...row, config: filteredChildren })
      }
      continue
    }

    if (allow === undefined) {
      if (row.disabled === true) continue
      selectedToolRows.push(row)
    } else if (allow.some(token => matchesStandardRowToken(row, token))) {
      selectedToolRows.push(row)
    }
  }

  const hasToolSkill = selectedToolRows.some(isToolSkillRow)
  if (hasToolSkill || (allow !== undefined && skillFsRow !== undefined && allow.some(t => matchesStandardRowToken(skillFsRow, t)))) {
    const candidateSkillFs: PresetPluginRow = skillFsRow ?? {
      id: 'skill-filesystem',
      name: '@deepseek-ai/dsh-skill-filesystem',
    }
    if (!deny.some(token => matchesStandardRowToken(candidateSkillFs, token))) {
      plugins.push(candidateSkillFs)
    }
  }
  plugins.push(...selectedToolRows)
  return plugins
}

function readPresetFileNoFollow(filePath: string, maxBytes: number): string | undefined {
  let fd: number | undefined
  try {
    const lst = lstatSync(filePath)
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > maxBytes) return undefined
    const noFollowFlag = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
    fd = openSync(filePath, constants.O_RDONLY | noFollowFlag)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > maxBytes) return undefined
    const chunks: Buffer[] = []
    let total = 0
    const buf = Buffer.alloc(16 * 1024)
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      total += n
      if (total > maxBytes) return undefined
      chunks.push(Buffer.from(buf.subarray(0, n)))
    }
    return Buffer.concat(chunks, total).toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close failure.
      }
    }
  }
}

/**
 * Compute a canonical key identifying one workspace directory.
 * @param workspaceDir - Raw workspace directory path.
 * @returns Canonicalized absolute path (realpath when present, resolved otherwise).
 */
export function canonicalWorkspaceKey(workspaceDir: string): string {
  const resolved = resolve(workspaceDir.trim())
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

/**
 * Compute the deterministic isolated preset namespace prefix for one workspace.
 * @param workspaceDir - Workspace directory path.
 * @returns Stable namespace prefix (`ws-<12-hex-chars>`).
 */
export function workspacePresetNamespace(workspaceDir: string): string {
  const key = canonicalWorkspaceKey(workspaceDir)
  const digest = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 12)
  return `ws-${digest}`
}

/**
 * Build a workspace-isolated preset id for a project-local `.dsh/agents/*.md` preset.
 * @param workspaceDir - Workspace directory owning the preset.
 * @param localId - Unscoped preset id from frontmatter or filename stem.
 * @returns Workspace-scoped preset id (`ws-<hash>/<localId>`).
 */
export function scopedWorkspacePresetId(workspaceDir: string, localId: string): string {
  const clean = sanitizePresetId(localId)
  return `${workspacePresetNamespace(workspaceDir)}/${clean}`
}

/**
 * Parse a single `.dsh/agents/*.md` file into a Cordis {@link PresetDefinition}.
 * @param filename - File name (or path) whose stem supplies the fallback preset id.
 * @param raw - UTF-8 markdown content with optional YAML frontmatter.
 * @returns Preset definition, or undefined when both id and content are empty.
 */
export function parseMarkdownAgentPreset(
  filename: string,
  raw: string,
  options?: MarkdownPresetOptions,
): PresetDefinition | undefined {
  const parsed = parseFrontmatter(raw)
  const stem = basename(filename, extname(filename))
  const id = sanitizePresetId(parsed.id ?? stem)
  if (id.length === 0) return undefined
  if (parsed.body.length === 0 && parsed.name === undefined && parsed.description === undefined) {
    return undefined
  }

  const personaPrefix = parsed.body.length > 0
    ? parsed.body
    : `You are ${parsed.name ?? id}, a focused coding agent powered by the {{model}} model.`

  const allow = parsed.tools
  const deny = parsed.disallowedTools ?? []
  const standardPlugins = options?.standardPlugins
  let plugins: PresetPluginRow[]

  if (standardPlugins !== undefined && standardPlugins.length > 0) {
    plugins = resolvePluginsFromStandard(standardPlugins, personaPrefix, allow, deny)
  } else {
    const selectedTools = STANDARD_TOOLS.filter((entry) => {
      if (allow !== undefined && !allow.some(token => matchesTool(entry, token))) return false
      if (deny.some(token => matchesTool(entry, token))) return false
      return true
    })

    plugins = [
      {
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: { prefix: personaPrefix },
      },
      {
        id: 'agent-instructions',
        name: '@deepseek-ai/dsh-agent-instructions',
        config: { maxBytes: 65536 },
      },
      {
        id: 'time-context',
        name: '@deepseek-ai/dsh-time-context',
      },
    ]

    if (selectedTools.some(t => t.key === 'skill')) {
      plugins.push({ id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' })
    }
    for (const tool of selectedTools) {
      plugins.push({
        id: tool.id,
        name: tool.name,
        ...(tool.config === undefined ? {} : { config: tool.config }),
      })
    }
  }

  return {
    id,
    name: parsed.name ?? id,
    ...(parsed.description === undefined ? {} : { description: parsed.description }),
    ...(parsed.model === undefined ? {} : { model: parsed.model }),
    order: parsed.order ?? 100,
    plugins,
  }
}

/**
 * Load all valid `*.md` preset definitions from one directory (non-recursive, no symlinks).
 * @param dir - Directory path to scan.
 * @param options - Optional dynamic standard preset plugins for inheritance.
 * @returns Parsed preset definitions in sorted filename order.
 */
export function loadAgentPresetsFromDir(dir: string, options?: MarkdownPresetOptions): PresetDefinition[] {
  if (!existsSync(dir)) return []
  try {
    const dirStat = lstatSync(dir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return []
  } catch {
    return []
  }
  let entries: string[]
  try {
    entries = readdirSync(dir)
      .filter(name => !name.startsWith('.') && name.toLowerCase().endsWith('.md'))
      .sort()
      .slice(0, MAX_AGENT_FILES)
  } catch {
    return []
  }
  const result: PresetDefinition[] = []
  for (const file of entries) {
    const full = join(dir, file)
    const content = readPresetFileNoFollow(full, MAX_AGENT_FILE_BYTES)
    if (content === undefined) continue
    try {
      const parsed = parseMarkdownAgentPreset(file, content, options)
      if (parsed !== undefined) result.push(parsed)
    } catch {
      // Skip malformed files without failing sibling presets.
    }
  }
  return result
}

/**
 * Discover global dynamic markdown agent presets from `$DSH_HOME/agents`.
 * @param dshHome - Optional DSH home directory (defaults to `~/.dsh`).
 * @param options - Optional dynamic standard preset plugins for inheritance.
 * @returns Global preset definitions keyed by their bare ids.
 */
export function discoverGlobalAgentPresets(dshHome?: string, options?: MarkdownPresetOptions): PresetDefinition[] {
  const byId = new Map<string, PresetDefinition>()
  const homeRoot = dshHome !== undefined && dshHome.trim().length > 0 ? resolve(dshHome) : join(homedir(), '.dsh')
  for (const preset of loadAgentPresetsFromDir(join(homeRoot, 'agents'), options)) {
    byId.set(preset.id, preset)
  }
  return [...byId.values()]
}

/**
 * Discover workspace-isolated markdown agent presets from `<workspaceDir>/.dsh/agents`.
 * Every returned preset id is scoped under `ws-<hash>/<localId>` so parallel workspaces
 * never collide or overwrite each other.
 * @param workspaceDir - Target workspace directory.
 * @param options - Optional dynamic standard preset plugins for inheritance.
 * @returns Canonical workspace key, namespace prefix, and workspace-scoped preset definitions.
 */
export function discoverWorkspaceAgentPresets(
  workspaceDir: string,
  options?: MarkdownPresetOptions,
): WorkspacePresetDiscovery {
  const workspaceKey = canonicalWorkspaceKey(workspaceDir)
  const namespace = workspacePresetNamespace(workspaceKey)
  const byId = new Map<string, PresetDefinition>()
  for (const preset of loadAgentPresetsFromDir(join(workspaceKey, '.dsh', 'agents'), options)) {
    const scopedId = `${namespace}/${preset.id}`
    byId.set(scopedId, {
      ...preset,
      id: scopedId,
    })
  }
  return {
    workspaceKey,
    namespace,
    presets: [...byId.values()],
  }
}

/**
 * Discover dynamic markdown agent presets from `$DSH_HOME/agents` and `<workspaceDir>/.dsh/agents`.
 * Global presets retain their bare ids while workspace presets are isolated under `ws-<hash>/<id>`.
 * @param workspaceDir - Optional active workspace directory.
 * @param dshHome - Optional DSH home directory (defaults to `$DSH_HOME` or `~/.dsh`).
 * @param options - Optional dynamic standard preset plugins for inheritance.
 * @returns Combined preset definitions without cross-workspace collisions.
 */
export function discoverDynamicAgentPresets(
  workspaceDir?: string,
  dshHome?: string,
  options?: MarkdownPresetOptions,
): PresetDefinition[] {
  const byId = new Map<string, PresetDefinition>()
  for (const preset of discoverGlobalAgentPresets(dshHome, options)) {
    byId.set(preset.id, preset)
  }
  if (workspaceDir !== undefined && workspaceDir.trim().length > 0) {
    const scoped = discoverWorkspaceAgentPresets(workspaceDir, options)
    for (const preset of scoped.presets) {
      byId.set(preset.id, preset)
    }
  }
  return [...byId.values()]
}

/**
 * Isolated synchronization state for dynamic global and per-workspace presets.
 * Syncing workspace B never evicts or overwrites presets belonging to workspace A.
 */
export class DynamicPresetSyncManager {
  private readonly globalEntries = new Map<string, DynamicPresetEntry>()
  private readonly workspaceBuckets = new Map<string, Map<string, DynamicPresetEntry>>()

  /**
   * Synchronize global presets and (when provided) only the specified workspace's bucket.
   * @param workspaceDir - Optional workspace directory whose `.dsh/agents/*.md` should be synced.
   * @param dshHome - Optional DSH home directory override.
   * @param hooks - Registry callbacks for checking static ids and registering/disposing presets.
   * @returns Loaded ids for the synced scopes and removed stale ids from those scopes.
   */
  async sync(
    workspaceDir: string | undefined,
    dshHome: string | undefined,
    hooks: DynamicPresetSyncHooks,
  ): Promise<DynamicPresetSyncResult> {
    const loaded: string[] = []
    const removed: string[] = []

    const standardPlugins = hooks.getStandardPlugins?.()
    const options: MarkdownPresetOptions | undefined = standardPlugins !== undefined && standardPlugins.length > 0
      ? { standardPlugins }
      : undefined

    const globalPresets = discoverGlobalAgentPresets(dshHome, options)
    await this.syncBucket(this.globalEntries, globalPresets, hooks, loaded, removed)

    if (workspaceDir !== undefined && workspaceDir.trim().length > 0) {
      const discovered = discoverWorkspaceAgentPresets(workspaceDir, options)
      let bucket = this.workspaceBuckets.get(discovered.workspaceKey)
      if (bucket === undefined) {
        bucket = new Map<string, DynamicPresetEntry>()
        this.workspaceBuckets.set(discovered.workspaceKey, bucket)
      }
      await this.syncBucket(bucket, discovered.presets, hooks, loaded, removed)
      if (bucket.size === 0) {
        this.workspaceBuckets.delete(discovered.workspaceKey)
      }
    }

    return { loaded, removed }
  }

  /**
   * List currently loaded dynamic preset ids belonging to a specific workspace.
   * @param workspaceDir - Workspace directory to inspect.
   * @returns Sorted workspace-scoped preset ids currently registered for that workspace.
   */
  workspacePresetIds(workspaceDir: string): string[] {
    const bucket = this.workspaceBuckets.get(canonicalWorkspaceKey(workspaceDir))
    return bucket === undefined ? [] : [...bucket.keys()].sort()
  }

  /** Dispose every dynamically registered global and workspace preset. */
  async disposeAll(): Promise<void> {
    const disposers: (() => Promise<void>)[] = []
    for (const entry of this.globalEntries.values()) {
      disposers.push(entry.dispose)
    }
    for (const bucket of this.workspaceBuckets.values()) {
      for (const entry of bucket.values()) {
        disposers.push(entry.dispose)
      }
    }
    this.globalEntries.clear()
    this.workspaceBuckets.clear()
    await Promise.allSettled(disposers.map(dispose => dispose()))
  }

  private async syncBucket(
    bucket: Map<string, DynamicPresetEntry>,
    discovered: readonly PresetDefinition[],
    hooks: DynamicPresetSyncHooks,
    loaded: string[],
    removed: string[],
  ): Promise<void> {
    const desired = new Map<string, PresetDefinition>()
    for (const preset of discovered) {
      // Never shadow a static YAML preset registered outside this dynamic bucket.
      if (hooks.hasDefinition(preset.id) && !bucket.has(preset.id)) continue
      desired.set(preset.id, preset)
    }

    for (const [id, entry] of [...bucket.entries()]) {
      if (!desired.has(id)) {
        bucket.delete(id)
        await entry.dispose()
        removed.push(id)
      }
    }

    for (const [id, definition] of desired) {
      const fingerprint = JSON.stringify(definition)
      const existing = bucket.get(id)
      if (existing !== undefined && existing.fingerprint === fingerprint) {
        loaded.push(id)
        continue
      }
      if (existing !== undefined) {
        bucket.delete(id)
        await existing.dispose()
      }
      try {
        const dispose = await hooks.register(definition)
        bucket.set(id, { fingerprint, dispose })
        loaded.push(id)
      } catch (error: unknown) {
        hooks.onWarn?.(`agent preset dynamic ${id}: ${String(error)}`)
      }
    }
  }
}
