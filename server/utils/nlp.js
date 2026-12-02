/**
 * nlp.js
 * NLP Sentiment Analysis Client with graceful fallback.
 * 
 * Attempts to communicate with an external Python Flask sentiment microservice
 * (configured via NLP_SERVICE_URL, e.g. http://localhost:5001/sentiment).
 * If the service is unreachable or unconfigured, falls back to an internal
 * rule-based polarity classifier so feedback submission never fails.
 */

const POSITIVE_WORDS = new Set([
  'good', 'great', 'excellent', 'positive', 'beneficial', 'helpful', 'effective',
  'support', 'supportive', 'agree', 'satisfied', 'pleased', 'valuable', 'recommend',
  'progressive', 'fair', 'transparent', 'strong', 'flexible', 'favorable', 'optimistic',
  'productive', 'welcomed', 'smooth', 'appreciate', 'improvement', 'success', 'successful',
  'clear', 'aligned', 'aligns', 'balanced', 'practical', 'feasible', 'commend', 'endorsed',
  'reasonable', 'seamless', 'efficient', 'love', 'happy', 'approve', 'encouraging', 'boost',
  'useful', 'essential', 'clarity', 'collaborative', 'empowering', 'adequate', 'well', 'best'
]);

const NEGATIVE_WORDS = new Set([
  'bad', 'poor', 'negative', 'concern', 'concerns', 'worried', 'disagree', 'unfair',
  'unhelpful', 'ineffective', 'oppose', 'dissatisfied', 'frustrated', 'problem', 'problems',
  'flawed', 'harmful', 'restrictive', 'difficult', 'confusing', 'disappointed', 'complaint',
  'risk', 'risks', 'failure', 'unrealistic', 'unacceptable', 'burden', 'struggle', 'issue',
  'issues', 'conflict', 'conflicts', 'gap', 'gaps', 'severe', 'lack', 'lacks', 'delay',
  'delays', 'rigid', 'insufficient', 'overload', 'friction', 'bottleneck', 'unclear',
  'vague', 'objection', 'reject', 'against', 'unsafe', 'hazard', 'hard', 'impossible', 'worst'
]);

const NEGATION_WORDS = new Set([
  'not', 'no', 'never', 'neither', 'nor', 'without', 'hardly', 'barely',
  'cannot', 'cant', 'wont', 'dont', 'doesnt', 'isnt', 'arent', 'wasnt', 'werent', 'shouldnt', 'wouldnt'
]);

function classifyFallback(text = '') {
  if (!text || typeof text !== 'string') return 'NEUTRAL';
  const normalizedText = text.toLowerCase().replace(/['’]/g, '');
  const tokens = normalizedText.match(/\b[a-z]{2,}\b/g) || [];
  let score = 0;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const prev1 = i > 0 ? tokens[i - 1] : '';
    const prev2 = i > 1 ? tokens[i - 2] : '';
    const isNegated = NEGATION_WORDS.has(prev1) || NEGATION_WORDS.has(prev2);

    if (POSITIVE_WORDS.has(token)) {
      score += isNegated ? -1 : 1;
    } else if (NEGATIVE_WORDS.has(token)) {
      score += isNegated ? 0.5 : -1;
    }
  }

  if (score > 0) return 'POSITIVE';
  if (score < 0) return 'NEGATIVE';
  return 'NEUTRAL';
}

/**
 * Classify a numeric rating scale response relative to [minVal, maxVal].
 */
export function classifyRatingSentiment(ratingVal, minVal = 1, maxVal = 5) {
  const num = Number(ratingVal);
  const min = Number(minVal) || 1;
  const max = Number(maxVal) || 5;
  if (Number.isNaN(num)) return 'NEUTRAL';
  const span = Math.max(1, max - min);
  const ratio = (num - min) / span;
  if (ratio >= 0.65) return 'POSITIVE';
  if (ratio <= 0.35) return 'NEGATIVE';
  return 'NEUTRAL';
}

function normalizeSentimentLabel(rawLabel) {
  const raw = String(rawLabel || '').toUpperCase();
  if (raw.includes('POS')) return 'POSITIVE';
  if (raw.includes('NEG')) return 'NEGATIVE';
  return 'NEUTRAL';
}

function resolveBatchUrl(singleUrl) {
  const trimmed = String(singleUrl || '').replace(/\/+$/, '');
  if (trimmed.endsWith('/sentiment')) {
    return `${trimmed}/batch`;
  }
  return `${trimmed}/batch`;
}

/**
 * Classify the sentiment of an open-ended text response.
 * @param {string} text - The stakeholder's open-ended answer text.
 * @returns {Promise<{ sentiment: 'POSITIVE'|'NEGATIVE'|'NEUTRAL'|null, status: 'COMPLETED'|'NOT_APPLICABLE'|'FAILED', engine?: string, compound?: number }>}
 */
export async function analyzeSentiment(text) {
  if (!text || typeof text !== 'string') {
    return { sentiment: null, status: 'NOT_APPLICABLE' };
  }

  const nlpServiceUrl = process.env.NLP_SERVICE_URL || 'http://127.0.0.1:5001/sentiment';

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);

    const res = await fetch(nlpServiceUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, feedback: text }),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (res.ok) {
      const data = await res.json();
      return {
        sentiment: normalizeSentimentLabel(data.sentiment || data.label || data.classification),
        status: 'COMPLETED',
        engine: data.engine || 'python-vader',
        compound: typeof data.compound === 'number' ? data.compound : undefined,
      };
    }
  } catch {
    // External NLP service is not running or timed out.
    // As per specification: completion of feedback submission must NOT depend on NLP service being available.
  }

  // Graceful fallback to local rule-based polarity classification
  try {
    const fallbackSentiment = classifyFallback(text);
    return {
      sentiment: fallbackSentiment,
      status: 'COMPLETED',
      engine: 'js-fallback',
    };
  } catch {
    return {
      sentiment: null,
      status: 'FAILED',
      engine: 'none',
    };
  }
}

/**
 * Batch-classify an array of open-ended text responses via Python NLP (/sentiment/batch),
 * gracefully falling back to per-item classification when the Python service is unreachable.
 * @param {string[]} texts
 */
export async function analyzeSentimentsBatch(texts = []) {
  if (!Array.isArray(texts) || texts.length === 0) return [];

  const nlpServiceUrl = process.env.NLP_SERVICE_URL || 'http://127.0.0.1:5001/sentiment';
  const batchUrl = resolveBatchUrl(nlpServiceUrl);

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const res = await fetch(batchUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts: texts.map(t => String(t ?? '')) }),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.results) && data.results.length === texts.length) {
        return data.results.map(item => ({
          sentiment: normalizeSentimentLabel(item.sentiment || item.label || item.classification),
          status: 'COMPLETED',
          engine: item.engine || data.engine || 'python-vader',
          compound: typeof item.compound === 'number' ? item.compound : undefined,
        }));
      }
    }
  } catch {
    // Fall back cleanly if batch endpoint is offline or timed out
  }

  const results = [];
  for (const t of texts) {
    results.push(await analyzeSentiment(String(t ?? '')));
  }
  return results;
}

export default {
  analyzeSentiment,
  analyzeSentimentsBatch,
  classifyRatingSentiment,
};

