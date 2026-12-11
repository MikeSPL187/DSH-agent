/** Dynamic markdown agent preset loader for `<workspace>/.dsh/agents/*.md` and `$DSH_HOME/agents/*.md`. */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import type { PresetDefinition } from './definition.ts'

const MAX_AGENT_FILES = 64
const MAX_AGENT_FILE_BYTES = 256 * 1024
const ID_CLEAN = /[^a-z0-9_-]+/g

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
  readonly tools?: readonly string[]
  readonly disallowedTools?: readonly string[]
  readonly order?: number
  readonly body: string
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
  const lines = text.split('\n')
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
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { body: normalized.trim() }
  }
  const endIdx = normalized.indexOf('\n---', 4)
  if (endIdx < 0) {
    return { body: normalized.trim() }
  }
  const headerText = normalized.slice(4, endIdx)
  const restStart = endIdx + 4
  const body = normalized.slice(normalized[restStart] === '\n' ? restStart + 1 : restStart).trim()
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
  const order = num('order')
  return {
    ...(id === undefined ? {} : { id }),
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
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

/**
 * Parse a single `.dsh/agents/*.md` file into a Cordis {@link PresetDefinition}.
 * @param filename - File name (or path) whose stem supplies the fallback preset id.
 * @param raw - UTF-8 markdown content with optional YAML frontmatter.
 * @returns Preset definition, or undefined when both id and content are empty.
 */
export function parseMarkdownAgentPreset(filename: string, raw: string): PresetDefinition | undefined {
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
  const selectedTools = STANDARD_TOOLS.filter((entry) => {
    if (allow !== undefined && !allow.some(token => matchesTool(entry, token))) return false
    if (deny.some(token => matchesTool(entry, token))) return false
    return true
  })

  const plugins: PresetDefinition['plugins'][number][] = [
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

  return {
    id,
    name: parsed.name ?? id,
    ...(parsed.description === undefined ? {} : { description: parsed.description }),
    order: parsed.order ?? 100,
    plugins,
  }
}

/**
 * Load all valid `*.md` preset definitions from one directory.
 * @param dir - Directory path to scan (non-recursive).
 * @returns Parsed preset definitions in sorted filename order.
 */
export function loadAgentPresetsFromDir(dir: string): PresetDefinition[] {
  if (!existsSync(dir)) return []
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
    try {
      const st = statSync(full)
      if (!st.isFile() || st.size > MAX_AGENT_FILE_BYTES) continue
      const parsed = parseMarkdownAgentPreset(file, readFileSync(full, 'utf8'))
      if (parsed !== undefined) result.push(parsed)
    } catch {
      // Skip unreadable files without failing sibling presets.
    }
  }
  return result
}

/**
 * Discover dynamic markdown agent presets from `$DSH_HOME/agents` and `<workspaceDir>/.dsh/agents`.
 * Project-local presets override global presets with the same id.
 * @param workspaceDir - Optional active workspace directory.
 * @param dshHome - Optional DSH home directory (defaults to `$DSH_HOME` or `~/.dsh`).
 * @returns Merged preset definitions.
 */
export function discoverDynamicAgentPresets(workspaceDir?: string, dshHome?: string): PresetDefinition[] {
  const byId = new Map<string, PresetDefinition>()
  const homeRoot = dshHome && dshHome.trim().length > 0 ? resolve(dshHome) : join(homedir(), '.dsh')
  for (const preset of loadAgentPresetsFromDir(join(homeRoot, 'agents'))) {
    byId.set(preset.id, preset)
  }
  if (workspaceDir && workspaceDir.trim().length > 0) {
    for (const preset of loadAgentPresetsFromDir(join(resolve(workspaceDir), '.dsh', 'agents'))) {
      byId.set(preset.id, preset)
    }
  }
  return [...byId.values()]
}
