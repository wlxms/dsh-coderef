// Resolution contract for the reference chips:
//  - a concrete path resolves directly and keeps its line;
//  - a bare filename is chosen by grep/read history, not by an arbitrary index;
//  - code segments use dot-chain/semantic evidence, then only exact whole-token
//    matches from read/grep history (never a random workspace-index hit).
import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { __test } from '../lib/index.js'

const root = mkdtempSync(join(tmpdir(), 'coderef-resolution-'))
try {
  const direct = join(root, 'src', 'Real.ts')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(direct, 'export const Real = 1\n')

  const evidence = __test.createEvidence(root)
  const high = join(root, 'high', 'Foo.cs')
  const low = join(root, 'low', 'Foo.cs')
  evidence.files.set(high, { lines: new Map([[12, 'class Foo {}']]), lastSeq: 5, grepCount: 2, readCount: 2, editCount: 0, globCount: 0 })
  evidence.files.set(low, { lines: new Map([[2, 'class Foo {}']]), lastSeq: 4, grepCount: 0, readCount: 100, editCount: 0, globCount: 0 })
  const context = {
    cwd: root,
    evidence,
    index: { symbols: new Map(), fileList: [] },
    hintFiles: [],
    universe: [high, low, direct, join(root, 'wrong', 'Foo.cs')],
  }

  const directCandidates = await __test.candidatesFromInline('src/Real.ts:42', context)
  assert.ok(directCandidates.some(item => item.file === direct && item.line === 42), 'concrete path must keep its line')

  const basenameCandidates = await __test.candidatesFromInline('Foo.cs', context)
  assert.equal(basenameCandidates[0].file, high, 'bare filename must choose the file with the most grep history')
  assert.equal(__test.decideCandidates(basenameCandidates).status, 'linked', 'a clear grep winner is linked')

  const wrongExtension = await __test.candidatesFromInline('Foo.ts', { ...context, universe: [high, low] })
  assert.deepEqual(wrongExtension, [], 'a .ts token must not resolve to a .cs file')

  const missingCs = await __test.candidatesFromInline('Missing.cs:7', context)
  assert.deepEqual(missingCs, [], 'a missing file path must not fall through to identifier/snippet passes')

  evidence.symbols.set('cfg_task', [{ name: 'cfg_task', file: high, line: 1, kind: 'class', source: 'read-decl' }])
  const missingErl = await __test.candidatesFromInline('cfg_task.erl', context)
  assert.deepEqual(missingErl, [], 'an .erl file token must not resolve to a same-named C# symbol')

  const exactFile = join(root, 'Runtime', 'Probe.cs')
  evidence.files.set(exactFile, {
    lines: new Map([
      [10, 'public void Run() { PCM.TryFilterLookInput(); }'],
      [11, 'PCM.TryFilterLookInput is the exact expression'],
    ]),
    lastSeq: 9,
    grepCount: 3,
    readCount: 1,
    editCount: 0,
    globCount: 0,
  })
  const exactCandidates = await __test.candidatesFromCode('PCM.TryFilterLookInput', undefined, {
    ...context,
    evidence: { ...evidence, symbols: new Map() },
  })
  assert.equal(exactCandidates.length, 1, `exact evidence must produce one candidate: ${JSON.stringify(exactCandidates)}`)
  assert.equal(exactCandidates[0].file, exactFile)
  assert.equal(exactCandidates[0].line, 10)

  const chain = __test.createEvidence(root)
  chain.symbols.set('PCM', [{ name: 'PCM', file: exactFile, line: 1, kind: 'class', source: 'read-decl' }])
  chain.files.set(exactFile, {
    lines: new Map([[1, 'class PCM {'], [3, '  void TryFilterLookInput() {}'], [4, '}']]),
    lastSeq: 1,
    grepCount: 1,
    readCount: 1,
    editCount: 0,
    globCount: 0,
  })
  const chainCandidates = await __test.candidatesFromCode('PCM.TryFilterLookInput', undefined, { ...context, evidence: chain })
  assert.ok(chainCandidates.some(item => item.line === 3 && item.file === exactFile), `dot-chain must resolve: ${JSON.stringify(chainCandidates)}`)

  const noIndexCandidates = await __test.candidatesFromCode('UnseenSymbol', undefined, {
    ...context,
    index: { symbols: new Map([['UnseenSymbol', [{ file: high, line: 1, kind: 'class' }]]]), fileList: [] },
  })
  assert.deepEqual(noIndexCandidates, [], 'code tokens must not fall back to an arbitrary index hit')

  assert.equal(__test.isSemanticToken('condition'), false, 'plain prose words must not query the fuzzy LSP')
  assert.equal(__test.isSemanticToken('AssistantNodeView'), true, 'code-like names still use the LSP')

  const toolEvidence = __test.createEvidence(root)
  const writtenFile = join(root, 'written', 'Probe.cs')
  const fetchedFile = join(root, 'fetched', 'Cfg.erl')
  const events = [
    { seq: 1, type: 'tool/call', data: { callId: 'w1', name: 'write', arguments: JSON.stringify({ file_path: 'written/Probe.cs', content: 'public class Probe { public int Value; }' }) } },
    { seq: 2, type: 'tool/result', data: { message: { source: { callId: 'w1' }, content: [] } } },
    { seq: 3, type: 'tool/call', data: { callId: 'r1', name: 'get_content', arguments: JSON.stringify({ file_path: 'fetched/Cfg.erl' }) } },
    { seq: 4, type: 'tool/result', data: { message: { source: { callId: 'r1' }, content: [] } } },
  ]
  assert.equal(__test.foldSessionEvents(toolEvidence, events), 4)
  assert.ok(toolEvidence.files.has(writtenFile), 'write target must enter evidence as an absolute file')
  assert.ok(toolEvidence.files.has(fetchedFile), 'get_content target must enter evidence')
  const toolContext = { cwd: root, evidence: toolEvidence, index: undefined, hintFiles: [], universe: [...toolEvidence.files.keys()] }
  const writeCandidates = await __test.candidatesFromInline('Probe.cs', toolContext)
  assert.equal(writeCandidates[0]?.file, writtenFile, 'written file must be a file candidate')

  console.log('resolution-history-smoke: OK (path line, grep-ranked basename, exact code evidence, no random index)')
} finally {
  rmSync(root, { recursive: true, force: true })
}

