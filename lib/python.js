/**
 * Python bridge.
 *
 * PDF/Office parsing lives in a child process: a 400-page scan can take tens of
 * seconds and must never block the Harness event loop. The script is copied out
 * of the package into a runtime directory before it is executed — a packed
 * install keeps package files inside `app.asar`, which cannot be spawned.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const SCRIPT_URL = new URL('./extract-python.py', import.meta.url)
const CANDIDATES = ['python', 'python3', 'py']

function runOnce(command, args, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ok: false, error: String(error?.message ?? error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      resolve({ ok: false, error: 'timeout' })
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, error: String(error?.message ?? error) })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: code === 0, code, stdout, stderr })
    })
  })
}

export function createPythonBridge({ runtimeDir, configuredPath = '' }) {
  let interpreter
  let scriptPath
  let probe

  async function ensureScript() {
    if (scriptPath !== undefined) return scriptPath
    const source = await readFile(SCRIPT_URL, 'utf8')
    const digest = createHash('sha256').update(source).digest('hex').slice(0, 12)
    const target = join(runtimeDir, `extract-${digest}.py`)
    try {
      const existing = await readFile(target, 'utf8')
      if (existing !== source) await writeFile(target, source, 'utf8')
    } catch {
      await mkdir(runtimeDir, { recursive: true })
      await writeFile(target, source, 'utf8')
    }
    scriptPath = target
    return scriptPath
  }

  async function resolveInterpreter() {
    if (interpreter !== undefined) return interpreter
    const explicit = String(configuredPath ?? '').trim()
    const candidates = explicit === '' ? CANDIDATES : [explicit]
    const tried = []
    for (const candidate of candidates) {
      const probeResult = await runOnce(candidate, ['-c', 'import sys;sys.stdout.write(sys.version)'], { timeoutMs: 20000 })
      if (probeResult.ok) {
        interpreter = { command: candidate, version: String(probeResult.stdout).trim() }
        return interpreter
      }
      tried.push(`${candidate}(${probeResult.error ?? `exit ${probeResult.code}`})`)
    }
    interpreter = null
    const hint = explicit === '' ? tried.join(', ') : `配置的解释器 ${explicit} 不可用：${tried.join(', ')}`
    throw new Error(`找不到可用的 Python 解释器：${hint}`)
  }

  /** Report whether PDF/Office extraction can work at all, without throwing. */
  async function status() {
    if (probe !== undefined) return probe
    try {
      const resolved = await resolveInterpreter()
      probe = { available: true, command: resolved.command, version: resolved.version }
    } catch (error) {
      probe = { available: false, error: String(error?.message ?? error) }
    }
    return probe
  }

  async function run(kind, source, out, extra = '', { timeoutMs = 300000 } = {}) {
    const resolved = await resolveInterpreter()
    const script = await ensureScript()
    const args = [script, kind, source, out]
    if (extra !== '') args.push(String(extra))
    const result = await runOnce(resolved.command, args, { timeoutMs })
    if (!result.ok) {
      const detail = String(result.stderr ?? '').trim().split(/\r?\n/).slice(-6).join('\n')
      throw new Error(`解析失败（${kind}）：${detail || result.error || `exit ${result.code}`}`)
    }
    let meta = {}
    try {
      meta = JSON.parse(String(result.stdout ?? '').trim() || '{}')
    } catch {
      meta = {}
    }
    return meta
  }

  return { status, run, ensureScript, resolveInterpreter }
}
