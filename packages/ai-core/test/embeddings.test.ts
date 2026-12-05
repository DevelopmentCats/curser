import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalEmbeddings } from '../src/services/embeddings.ts';

test('constructor validates positive integers', () => {
  assert.throws(() => new LocalEmbeddings(0), /positive integer/);
  assert.throws(() => new LocalEmbeddings(-1), /positive integer/);
  assert.throws(() => new LocalEmbeddings(2.5), /positive integer/);
  assert.throws(() => new LocalEmbeddings(256, 0), /positive integer/);
  assert.throws(() => new LocalEmbeddings(256, Number.NaN), /positive integer/);
  assert.doesNotThrow(() => new LocalEmbeddings(1, 1));
});

test('embed returns an L2-normalized unit vector of the requested dimension', () => {
  const embeddings = new LocalEmbeddings(64, 1024);
  const vector = embeddings.embed('the quick brown fox jumps over the lazy dog');
  assert.ok(vector instanceof Float32Array);
  assert.equal(vector.length, 64);
  let sum = 0;
  for (const value of vector) sum += value * value;
  assert.ok(Math.abs(Math.sqrt(sum) - 1) < 1e-5, `expected unit norm, got ${Math.sqrt(sum)}`);
});

test('empty text yields a zero vector, not NaN', () => {
  const embeddings = new LocalEmbeddings(16, 128);
  const vector = embeddings.embed('   \n\t  ');
  assert.equal(vector.length, 16);
  assert.deepEqual([...vector], new Array<number>(16).fill(0));
  assert.equal(embeddings.similarity(vector, embeddings.embed('anything')), 0);
});

test('identical texts have similarity ~1 and embed deterministically', () => {
  const embeddings = new LocalEmbeddings(128, 2048);
  const text = 'parser generator token lexer';
  const a = embeddings.embed(text);
  const b = embeddings.embed(text);
  assert.deepEqual([...a], [...b]);
  assert.ok(Math.abs(embeddings.similarity(a, b) - 1) < 1e-6);
});

test('disjoint vocabularies produce low similarity', () => {
  const embeddings = new LocalEmbeddings(256, 4096);
  const apple = embeddings.embed('apple banana cherry');
  const rust = embeddings.embed('cargo rustc crate borrow');
  assert.ok(embeddings.similarity(apple, rust) < 0.5);
});

test('similarity throws on dimension mismatch', () => {
  const embeddings = new LocalEmbeddings(32, 256);
  const small = new Float32Array(16);
  assert.throws(() => embeddings.similarity(embeddings.embed('x'), small), /dimension mismatch/);
});

test('similarity of orthonormal basis vectors is zero', () => {
  const embeddings = new LocalEmbeddings(8, 64);
  const e1 = new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]);
  const e2 = new Float32Array([0, 1, 0, 0, 0, 0, 0, 0]);
  assert.equal(embeddings.similarity(e1, e2), 0);
  assert.equal(embeddings.similarity(e1, e1), 1);
});

test('topK ranks by descending score and clamps k to corpus size', () => {
  const embeddings = new LocalEmbeddings(128, 2048);
  const corpus = [
    { id: 'apple', text: 'apple banana cherry fruit' },
    { id: 'rust', text: 'rust cargo crate compiler' },
    { id: 'hybrid', text: 'rust crab apple banana' },
  ];
  const ranked = embeddings.topK('rust cargo crate', corpus, 10);
  assert.equal(ranked.length, 3);
  for (let i = 1; i < ranked.length; i += 1) {
    assert.ok(ranked[i - 1]!.score >= ranked[i]!.score, 'scores must be descending');
  }
  assert.equal(ranked[0]!.id, 'rust');

  const two = embeddings.topK('fruit', corpus, 2);
  assert.equal(two.length, 2);
});

test('topK with empty corpus returns []', () => {
  const embeddings = new LocalEmbeddings(32, 512);
  assert.deepEqual(embeddings.topK('anything', [], 5), []);
});

test('topK with k <= 0 returns []', () => {
  const embeddings = new LocalEmbeddings(32, 512);
  const corpus = [{ id: 'a', text: 'alpha' }];
  assert.deepEqual(embeddings.topK('alpha', corpus, 0), []);
  assert.deepEqual(embeddings.topK('alpha', corpus, -3), []);
});

test('embed handles secret-like input without leaking strings into the vector', () => {
  const embeddings = new LocalEmbeddings(64, 512);
  const secret = 'sk-live1234567890abcdefghijkl secret-token';
  const vector = embeddings.embed(secret);
  assert.equal(vector.length, 64);
  assert.equal(typeof vector, 'object');
  // No field of the vector is a string; nothing textual survives embedding.
  for (const value of vector) {
    assert.equal(typeof value, 'number');
    assert.ok(Number.isFinite(value));
  }
  assert.equal(JSON.stringify(vector).includes('sk-live'), false);
});
