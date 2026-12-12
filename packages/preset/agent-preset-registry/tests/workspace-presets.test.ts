import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { PresetDefinition } from '../src/definition.ts'
import {
  DynamicPresetSyncManager,
  parseMarkdownAgentPreset,
  scopedWorkspacePresetId,
} from '../src/workspace-presets.ts'

describe('agentPresets/syncWorkspace frontmatter parsing & workspace isolation', () => {
  it('parses frontmatter with CRLF, trailing spaces, and does not break on inline or extended ---', () => {
    const crlfDoc = [
      '\uFEFF---  \t',
      'id: reviewer',
      'name: "CRLF Reviewer"',
      'description: handles --- inside a line and ---foo markers',
      'tools: [fs, search]',
      '---not-a-fence',
      '----',
      '---   \t',
      'Review every diff carefully.',
      'Second body line.',
    ].join('\r\n')

    const parsed = parseMarkdownAgentPreset('reviewer.md', crlfDoc)
    assert.ok(parsed !== undefined)
    assert.equal(parsed.id, 'reviewer')
    assert.equal(parsed.name, 'CRLF Reviewer')
    assert.equal(parsed.description, 'handles --- inside a line and ---foo markers')
    const personaPlugin = parsed.plugins.find(p => p.id === 'persona')
    assert.equal(
      (personaPlugin?.config as { prefix?: string } | undefined)?.prefix,
      'Review every diff carefully.\nSecond body line.',
    )

    const eofFence = '---\r\nname: Minimal\r\n---   '
    const parsedEof = parseMarkdownAgentPreset('minimal.md', eofFence)
    assert.ok(parsedEof !== undefined)
    assert.equal(parsedEof.id, 'minimal')
    assert.equal(parsedEof.name, 'Minimal')
  })

  it('isolates project .dsh/agents/*.md presets per workspaceDir without cross-workspace clobbering', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-presets-iso-')))
    try {
      const dshHome = join(base, 'home')
      const wsA = join(base, 'workspace-alpha')
      const wsB = join(base, 'workspace-beta')
      mkdirSync(join(dshHome, 'agents'), { recursive: true })
      mkdirSync(join(wsA, '.dsh', 'agents'), { recursive: true })
      mkdirSync(join(wsB, '.dsh', 'agents'), { recursive: true })

      writeFileSync(join(dshHome, 'agents', 'reviewer.md'), '---\nname: Global Reviewer\n---\nGlobal rules\n', 'utf8')
      writeFileSync(join(wsA, '.dsh', 'agents', 'reviewer.md'), '---\nname: Alpha Reviewer\n---\nAlpha rules\n', 'utf8')
      writeFileSync(join(wsB, '.dsh', 'agents', 'reviewer.md'), '---\nname: Beta Reviewer\n---\nBeta rules\n', 'utf8')

      const registry = new Map<string, PresetDefinition>()
      registry.set('standard', { id: 'standard', name: 'Standard', plugins: [] })

      const manager = new DynamicPresetSyncManager()
      const hooks = {
        hasDefinition: (id: string): boolean => registry.has(id),
        register: async (definition: PresetDefinition): Promise<() => Promise<void>> => {
          registry.set(definition.id, definition)
          return async () => {
            registry.delete(definition.id)
          }
        },
      }

      const idA = scopedWorkspacePresetId(wsA, 'reviewer')
      const idB = scopedWorkspacePresetId(wsB, 'reviewer')
      assert.notEqual(idA, idB)

      const resA = await manager.sync(wsA, dshHome, hooks)
      assert.ok(resA.loaded.includes('reviewer'))
      assert.ok(resA.loaded.includes(idA))
      assert.equal(registry.get(idA)?.name, 'Alpha Reviewer')

      // Switching to Workspace B must NOT evict or overwrite Workspace A's preset.
      const resB = await manager.sync(wsB, dshHome, hooks)
      assert.ok(resB.loaded.includes('reviewer'))
      assert.ok(resB.loaded.includes(idB))
      assert.equal(resB.removed.length, 0)
      assert.equal(registry.get('reviewer')?.name, 'Global Reviewer')
      assert.equal(registry.get(idA)?.name, 'Alpha Reviewer')
      assert.equal(registry.get(idB)?.name, 'Beta Reviewer')

      // Removing reviewer.md in Workspace A removes ONLY Workspace A's preset.
      rmSync(join(wsA, '.dsh', 'agents', 'reviewer.md'))
      const resA2 = await manager.sync(wsA, dshHome, hooks)
      assert.deepEqual(resA2.removed, [idA])
      assert.equal(registry.has(idA), false)
      assert.equal(registry.get(idB)?.name, 'Beta Reviewer')
      assert.equal(registry.get('reviewer')?.name, 'Global Reviewer')
      assert.equal(registry.has('standard'), true)

      await manager.disposeAll()
      assert.equal(registry.has(idB), false)
      assert.equal(registry.has('reviewer'), false)
      assert.equal(registry.has('standard'), true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('derives base tools dynamically from registry standard preset and falls back to STANDARD_TOOLS when empty', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-presets-std-')))
    try {
      const dshHome = join(base, 'home')
      mkdirSync(join(dshHome, 'agents'), { recursive: true })
      writeFileSync(
        join(dshHome, 'agents', 'lsp-helper.md'),
        '---\nname: LSP Helper\ndisallowedTools: [web]\n---\nUse LSP tools.\n',
        'utf8',
      )

      const registry = new Map<string, PresetDefinition>()
      registry.set('standard', {
        id: 'standard',
        name: 'Standard',
        plugins: [
          { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'Base' } },
          { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 4096 } },
          { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
          { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
          { id: 'tool-lsp', name: '@deepseek-ai/dsh-tool-lsp' },
          { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web' },
          { id: 'tool-plugin-manager', name: '@deepseek-ai/dsh-plugin-manager/tools', disabled: true },
        ],
      })

      const manager = new DynamicPresetSyncManager()
      const hooks = {
        hasDefinition: (id: string): boolean => registry.has(id),
        register: async (definition: PresetDefinition): Promise<() => Promise<void>> => {
          registry.set(definition.id, definition)
          return async () => {
            registry.delete(definition.id)
          }
        },
        getStandardPlugins: () => {
          const plugins = registry.get('standard')?.plugins
          return plugins !== undefined && plugins.length > 0 ? plugins : undefined
        },
      }

      await manager.sync(undefined, dshHome, hooks)
      const dynamicPreset = registry.get('lsp-helper')
      assert.ok(dynamicPreset !== undefined)
      const ids = dynamicPreset.plugins.map(p => p.id)
      assert.ok(ids.includes('tool-lsp'), 'must inherit tool-lsp dynamically from standard preset')
      assert.ok(ids.includes('tool-fs'))
      assert.ok(!ids.includes('tool-web'), 'disallowedTools must strip tool-web')
      assert.ok(!ids.includes('tool-plugin-manager'), 'disabled: true rows must not be inherited by default')

      // Fallback to STANDARD_TOOLS when standard preset has no plugins.
      registry.set('standard', { id: 'standard', name: 'Standard', plugins: [] })
      await manager.sync(undefined, dshHome, hooks)
      const fallbackPreset = registry.get('lsp-helper')
      assert.ok(fallbackPreset !== undefined)
      const fallbackIds = fallbackPreset.plugins.map(p => p.id)
      assert.ok(fallbackIds.includes('tool-bash'))
      assert.ok(!fallbackIds.includes('tool-lsp'))
      assert.ok(!fallbackIds.includes('tool-web'))

      await manager.disposeAll()
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('parses frontmatter model field and re-registers preset when model changes', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-presets-model-')))
    try {
      const dshHome = join(base, 'home')
      const wsDir = join(base, 'project')
      mkdirSync(join(dshHome, 'agents'), { recursive: true })
      mkdirSync(join(wsDir, '.dsh', 'agents'), { recursive: true })

      const mdPath = join(wsDir, '.dsh', 'agents', 'architect.md')
      writeFileSync(
        mdPath,
        '---\nname: Architect\ndescription: System planner\nmodel: "deepseek-reasoner"\ntools: [fs, search]\n---\nPlan carefully.\n',
        'utf8',
      )

      const registry = new Map<string, PresetDefinition>()
      let registerCount = 0
      const manager = new DynamicPresetSyncManager()
      const hooks = {
        hasDefinition: (id: string): boolean => registry.has(id),
        register: async (definition: PresetDefinition): Promise<() => Promise<void>> => {
          registerCount++
          registry.set(definition.id, definition)
          return async () => {
            registry.delete(definition.id)
          }
        },
      }

      await manager.sync(wsDir, dshHome, hooks)
      const [scopedId] = manager.workspacePresetIds(wsDir)
      assert.ok(scopedId !== undefined)
      assert.equal(registry.get(scopedId)?.model, 'deepseek-reasoner')
      assert.equal(registerCount, 1)

      // Updating model in frontmatter changes fingerprint and triggers re-registration.
      writeFileSync(
        mdPath,
        '---\nname: Architect\ndescription: System planner\nmodel: "claude-sonnet-4-6"\ntools: [fs, search]\n---\nPlan carefully.\n',
        'utf8',
      )
      await manager.sync(wsDir, dshHome, hooks)
      assert.equal(registry.get(scopedId)?.model, 'claude-sonnet-4-6')
      assert.equal(registerCount, 2)

      await manager.disposeAll()
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
