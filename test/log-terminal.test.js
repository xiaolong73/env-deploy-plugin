import assert from 'node:assert/strict'
import test from 'node:test'
import { terminalRows, terminalText } from '../src/client/log-terminal.ts'

const row = (message, lineEnding, changes) => ({
  machineId: 'host-a', componentId: 'run-01', stream: 'stdout', message, lineEnding, ...changes,
})

test('the terminal requires one exact host and execution and preserves the feed order', () => {
  const progress = row('0%', '\r', { id: '99', time: 'not used for ordering' })
  const stderr = row('warning', '\n', { stream: 'stderr', id: '100' })
  const completion = row('100%', '\r\n', { id: '101' })
  const logs = [progress, row('internal status', undefined, { stream: undefined }), stderr,
    row('other host', '\n', { machineId: 'host-b' }), row('other run', '\n', { componentId: 'run-02' }), completion]
  assert.deepEqual(terminalRows(logs, '', 'run-01'), [])
  assert.deepEqual(terminalRows(logs, 'host-a', ''), [])
  assert.deepEqual(terminalRows(logs, 'host-a', 'run-01'), [progress, stderr, completion])
  assert.deepEqual(terminalRows(logs, 'host-a', 'run-01', 'stderr'), [stderr])
})

test('copy text keeps explicit delimiters, indentation, blank records and unterminated output', () => {
  const logs = [row('\tstep 1', '\r'), row('', '\r\n'), row('<script> & text', '\n'), row(' finished ', '')]
  assert.equal(terminalText(logs), '\tstep 1\r\r\n<script> & text\n finished ')
  assert.equal(terminalText(logs, true), '\tstep 1\n\n<script> & text\n finished ')
  assert.equal(terminalText([row('one'), row('two')]), 'one\ntwo')
})
