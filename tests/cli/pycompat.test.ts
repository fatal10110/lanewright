import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  cmpCodePoints, parseData, parseSets, parseValue, pyEq, pyFloat, pyInt, pyJson, pyRepr, pySplit, pySplitlines, pyStr,
  pyStrip, pyTruthy,
} from '../../src/cli/pycompat.ts'
import { CliError } from '../../src/cli/errors.ts'

test('pyRepr matches Python repr for the values error messages print', () => {
  assert.equal(pyRepr('bad branch'), "'bad branch'")
  assert.equal(pyRepr("it's"), '"it\'s"')
  assert.equal(pyRepr('a\'b"c'), "'a\\'b\"c'")
  assert.equal(pyRepr('tab\there\nnl\\'), "'tab\\there\\nnl\\\\'")
  assert.equal(pyRepr('\x01\x7f'), "'\\x01\\x7f'")
  assert.equal(pyRepr('  é😀'), "'\\xa0\\u2028é😀'")
  assert.equal(pyRepr(null), 'None')
  assert.equal(pyRepr(true), 'True')
  assert.equal(pyRepr(false), 'False')
  assert.equal(pyRepr(7), '7')
  assert.equal(pyRepr(1.5), '1.5')
  assert.equal(pyRepr(1e-7), '1e-07')
  assert.equal(pyRepr(1.5e300), '1.5e+300')
  assert.equal(pyRepr(0.0001), '0.0001')
  assert.equal(pyRepr(123456.789), '123456.789')
  assert.equal(pyRepr(1e16), '1e+16')
  assert.equal(pyRepr(2 ** 53 - 1), '9007199254740991')
  assert.equal(pyRepr(['a', 1, null, [true]]), "['a', 1, None, [True]]")
  assert.equal(pyRepr({ k: 'v', n: { x: 1 } }), "{'k': 'v', 'n': {'x': 1}}")
  assert.equal(pyRepr([]), '[]')
  assert.equal(pyStr('plain'), 'plain')
  assert.equal(pyStr(null), 'None')
})

test('pyJson uses json.dumps separators so agents can find "stop": true', () => {
  assert.equal(pyJson({ ok: true, errors: [], stop: true }), '{"ok": true, "errors": [], "stop": true}')
  assert.equal(pyJson({ a: [1, 'é', null] }), '{"a": [1, "é", null]}')
  assert.equal(pyJson({ a: { b: [1, 2] }, e: {} }, 1), '{\n "a": {\n  "b": [\n   1,\n   2\n  ]\n },\n "e": {}\n}')
  assert.equal(pyJson({ a: [1, 2] }, 1), JSON.stringify({ a: [1, 2] }, null, 1))
  // A Map keeps its insertion order, numeric-looking keys included.
  assert.equal(pyJson(new Map([['b', 1], ['101', 2]])), '{"b": 1, "101": 2}')
  assert.equal(pyJson({ x: 0.5, big: 1e21 }), '{"x": 0.5, "big": 1e+21}')
})

test('parse_value stores NaN, Infinity and -Infinity as strings', () => {
  assert.equal(parseValue('NaN'), 'NaN')
  assert.equal(parseValue('Infinity'), 'Infinity')
  assert.equal(parseValue('-Infinity'), '-Infinity')
  assert.equal(parseValue('7'), 7)
  assert.deepEqual(parseValue('{"a": [1]}'), { a: [1] })
  assert.equal(parseValue('true'), true)
  assert.equal(parseValue('review'), 'review')
  assert.deepEqual(parseSets(['stage=review', 'pr=7', 'x=a=b', 'n=NaN']), { stage: 'review', pr: 7, x: 'a=b', n: 'NaN' })
  const proto = parseSets(['__proto__={"polluted": true}'])
  assert.equal(Object.getPrototypeOf(proto), Object.prototype, '__proto__ is a plain key, not the prototype')
  assert.deepEqual(Object.keys(proto), ['__proto__'])
  assert.deepEqual(Object.getOwnPropertyDescriptor(proto, '__proto__')?.value, { polluted: true })
  assert.equal(pyJson(proto), '{"__proto__": {"polluted": true}}')
  assert.throws(() => parseSets(['nokey']), (e: unknown) => e instanceof CliError && e.message === "--set wants key=value, got 'nokey'")
})

test('parseData reads JSON objects, - from stdin, and refuses the rest', async () => {
  const stdin = async () => '{"pr": 7}'
  assert.deepEqual(await parseData(null, stdin), {})
  assert.deepEqual(await parseData('{"a": 1}', stdin), { a: 1 })
  assert.deepEqual(await parseData('-', stdin), { pr: 7 })
  await assert.rejects(parseData('[1]', stdin), /--data must be a JSON object/)
  await assert.rejects(parseData('{', stdin), /--data is not JSON/)
})

test('Python truthiness: [] and {} are false', () => {
  for (const v of [null, undefined, false, 0, '', [], {}]) assert.equal(pyTruthy(v), false, JSON.stringify(v))
  for (const v of [true, 1, 'x', [0], { a: 0 }, -1]) assert.equal(pyTruthy(v), true, JSON.stringify(v))
})

test('Python ==: True == 1, deep lists and dicts', () => {
  assert.ok(pyEq(true, 1))
  assert.ok(pyEq(['a', { b: 1 }], ['a', { b: 1 }]))
  assert.ok(!pyEq('1', 1))
  assert.ok(pyEq(null, undefined))
})

test('strip, split and splitlines follow Python', () => {
  assert.equal(pyStrip('\x1c a b 　'), 'a b')
  assert.equal(pyStrip('﻿x'), '﻿x')
  assert.deepEqual(pySplit('  a \t b\n'), ['a', 'b'])
  assert.deepEqual(pySplit('   '), [])
  assert.deepEqual(pySplitlines('a\nb\r\nc\rd e\n'), ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(pySplitlines(''), [])
})

test('float() and int() spellings', () => {
  assert.equal(pyFloat(' 0.05 '), 0.05)
  assert.equal(pyFloat('1_000.5'), 1000.5)
  assert.equal(pyFloat('1e3'), 1000)
  assert.equal(pyFloat('.5'), 0.5)
  assert.equal(pyFloat('-inf'), -Infinity)
  assert.ok(Number.isNaN(pyFloat('nan')))
  assert.equal(pyFloat('8m'), null)
  assert.equal(pyFloat(''), null)
  assert.equal(pyFloat('0x10'), null)
  assert.equal(pyInt(' 42 '), 42)
  assert.equal(pyInt('-7'), -7)
  assert.equal(pyInt('1.5'), null)
  assert.equal(pyInt('1__0'), null)
})

test('sorted() order is code point order', () => {
  const items = ['b', 'B', '\u{1F600}', '～', 'a10', 'a2']
  assert.deepEqual([...items].sort(cmpCodePoints), ['B', 'a10', 'a2', 'b', '～', '\u{1F600}'])
})
