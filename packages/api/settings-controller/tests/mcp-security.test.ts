import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  KeyedSerialQueue,
  parseProjectMcpJson,
  readRegularFileNoFollow,
  redactMcpArgs,
  redactMcpUrl,
  validateWorkspaceDirNoSymlink,
} from '../src/mcp-security.ts'

describe('McpInspectorController security hardening', () => {
  it('serializes concurrent reconnect operations per server name without wedging on failure', async () => {
    const queue = new KeyedSerialQueue()
    const events: string[] = []
    let activeSame = 0
    let maxConcurrentSame = 0

    const p1 = queue.enqueue('srv-a', async () => {
      activeSame++
      maxConcurrentSame = Math.max(maxConcurrentSame, activeSame)
      events.push('a1-start')
      await new Promise(resolve => setTimeout(resolve, 25))
      events.push('a1-end')
      activeSame--
      throw new Error('transient disconnect')
    })
    const p2 = queue.enqueue('srv-a', async () => {
      activeSame++
      maxConcurrentSame = Math.max(maxConcurrentSame, activeSame)
      events.push('a2-start')
      await new Promise(resolve => setTimeout(resolve, 10))
      events.push('a2-end')
      activeSame--
      return 'ok'
    })

    await assert.rejects(p1, /transient disconnect/)
    assert.equal(await p2, 'ok')
    assert.equal(maxConcurrentSame, 1)
    assert.deepEqual(events, ['a1-start', 'a1-end', 'a2-start', 'a2-end'])
  })

  it('rejects symlinks via O_NOFOLLOW when reading .mcp.json and validates workspace boundary', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-mcp-sec-')))
    try {
      const ws = join(base, 'ws')
      const outside = join(base, 'outside')
      mkdirSync(ws, { recursive: true })
      mkdirSync(outside, { recursive: true })

      const secretFile = join(outside, 'secret.json')
      writeFileSync(secretFile, '{"mcpServers":{}}', 'utf8')
      const mcpSymlink = join(ws, '.mcp.json')
      symlinkSync(secretFile, mcpSymlink)

      assert.throws(() => readRegularFileNoFollow(mcpSymlink), /symlinks are not permitted/)

      const wsLink = join(base, 'ws-link')
      symlinkSync(ws, wsLink)
      const workspaces = [{ id: 'ws-1', path: ws }]
      assert.equal(validateWorkspaceDirNoSymlink(ws, workspaces).workspaceId, 'ws-1')
      assert.throws(() => validateWorkspaceDirNoSymlink(wsLink, workspaces), /symbolic link/)
      assert.throws(() => validateWorkspaceDirNoSymlink(outside, workspaces), /not inside any registered workspace/)

      rmSync(mcpSymlink)
      assert.deepEqual(readRegularFileNoFollow(mcpSymlink), { exists: false })
      writeFileSync(mcpSymlink, '{"mcpServers":{}}', 'utf8')
      const loaded = readRegularFileNoFollow(mcpSymlink)
      assert.equal(loaded.exists, true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('redacts secrets in MCP URLs and CLI args while preserving non-sensitive fields', () => {
    const cleanUrl = redactMcpUrl(
      'https://alice:superpass@mcp.example.com/sse?token=tok123&api_key=k456&access_token=at789&secret=s3cr3tVal&auth=xyz999&mode=fast',
    )
    assert.ok(!cleanUrl.includes('alice'))
    assert.ok(!cleanUrl.includes('superpass'))
    assert.ok(!cleanUrl.includes('tok123'))
    assert.ok(!cleanUrl.includes('k456'))
    assert.ok(!cleanUrl.includes('at789'))
    assert.ok(!cleanUrl.includes('s3cr3tVal'))
    assert.ok(!cleanUrl.includes('xyz999'))
    assert.ok(cleanUrl.includes('mode=fast'))

    const redactedArgs = redactMcpArgs([
      '--port', '3000',
      '--token', 'secret-tok',
      '--api-key=sk-1234567890abcdef',
      '--secret', 'topsecret',
      '-H', 'Authorization: Bearer my-jwt-token',
      'API_KEY=plain-key-val',
      'NODE_ENV=production',
      'Bearer inline-bearer-999',
      'https://u:p@api.example.com?key=abc',
    ])
    assert.deepEqual(redactedArgs, [
      '--port', '3000',
      '--token', '***',
      '--api-key=***',
      '--secret', '***',
      '-H', 'Authorization: Bearer ***',
      'API_KEY=***',
      'NODE_ENV=production',
      'Bearer ***',
      'https://***:***@api.example.com/?key=***',
    ])

    const parsed = parseProjectMcpJson(JSON.stringify({
      mcpServers: {
        remote: { url: 'https://user:pw@example.com/mcp?api_key=secret123&v=1' },
        local: { command: 'node', args: ['server.js', '--token', 'abc123', 'AUTH_SECRET=xyz'] },
      },
    }))
    assert.equal(parsed.servers.length, 2)
    assert.ok(!parsed.servers[0]?.url?.includes('secret123'))
    assert.ok(!parsed.servers[0]?.url?.includes('pw'))
    assert.deepEqual(parsed.servers[1]?.args, ['server.js', '--token', '***', 'AUTH_SECRET=***'])
  })
})
