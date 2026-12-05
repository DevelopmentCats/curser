/**
 * Local, opt-in embeddings for the Phase 3 harness.
 *
 * Vectors are derived from the input text by deterministic FNV-1a hashing and
 * never leave the machine: there is no network access, no model download, and
 * no external service. Nothing here stores, transmits, or logs the text it
 * embeds; the returned Float32Array contains only derived weights.
 *
 * Non-goals: semantic quality parity with neural embeddings. Use this for
 * cheap lexical similarity (search/ranking pre-filters), not for answering.
 */

export interface CorpusItem {
  readonly id: string;
  readonly text: string;
}

export interface ScoredId {
  readonly id: string;
  readonly score: number;
}

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function fnv1a(token: string): number {
  let hash = FNV_OFFSET;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i);
    // Keep the multiply 32-bit.
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

function tokenize(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9_]+/g);
  return matches ?? [];
}

function l2Normalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const value = vector[i] ?? 0;
    sum += value * value;
  }
  if (sum === 0) return vector;
  const norm = Math.sqrt(sum);
  for (let i = 0; i < vector.length; i += 1) {
    vector[i] = (vector[i] ?? 0) / norm;
  }
  return vector;
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`local-embeddings: ${name} must be a positive integer, got ${value}`);
  }
}

export class LocalEmbeddings {
  private readonly dimension: number;
  private readonly vocabularySize: number;

  constructor(dimension = 256, vocabularySize = 4096) {
    assertPositiveInteger(dimension, 'dimension');
    assertPositiveInteger(vocabularySize, 'vocabularySize');
    this.dimension = dimension;
    this.vocabularySize = vocabularySize;
  }

  get size(): number {
    return this.dimension;
  }

  /**
   * Embeds text into an L2-normalized Float32Array of length `dimension`.
   * Deterministic: identical input text always yields an identical vector.
   * Empty/whitespace text yields a zero vector (kept zero, not normalized).
   */
  embed(text: string): Float32Array {
    const vector = new Float32Array(this.dimension);
    const tokens = tokenize(text);

    const frequencies = new Map<string, number>();
    for (const token of tokens) {
      frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    }

    for (const [token, frequency] of frequencies) {
      const hash = fnv1a(token);
      // Spread the token across a virtual vocabulary before folding into the
      // output dimension; this keeps bucket collisions stable and explicit.
      const vocabBucket = hash % this.vocabularySize;
      const bucket = vocabBucket % this.dimension;
      const sign = ((hash >>> 16) & 1) === 1 ? 1 : -1;
      // IDF-like scalar: rare tokens weigh more than frequent ones.
      const weight = 1 / Math.sqrt(frequency);
      vector[bucket] = (vector[bucket] ?? 0) + sign * weight;
    }

    return l2Normalize(vector);
  }

  /** Cosine similarity. Throws when the arrays differ in length. */
  similarity(a: Float32Array, b: Float32Array): number {
    if (a.length !== b.length) {
      throw new Error(`local-embeddings: dimension mismatch (${a.length} vs ${b.length})`);
    }
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i += 1) {
      const av = a[i] ?? 0;
      const bv = b[i] ?? 0;
      dot += av * bv;
      normA += av * av;
      normB += bv * bv;
    }
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  /**
   * Ranks `corpus` by descending cosine similarity to the embedded query.
   * `k` is clamped to the corpus size; non-positive `k` yields [].
   */
  topK(query: string, corpus: readonly CorpusItem[], k: number): ScoredId[] {
    if (corpus.length === 0) return [];
    const clamped = Math.min(Math.max(Math.floor(k), 0), corpus.length);
    if (clamped === 0) return [];

    const queryVector = this.embed(query);
    const scored = corpus.map(item => ({
      id: item.id,
      score: this.similarity(queryVector, this.embed(item.text)),
    }));
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return scored.slice(0, clamped);
  }
}
