import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import nlp from '../utils/nlp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..');

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    console.log(`  PASS: ${message}`);
    passed++;
  } else {
    console.error(`  FAIL: ${message}`);
    failed++;
  }
}

async function waitForHealth(url, timeoutMs = 8000) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 200));
  }
  const causeMsg = lastErr?.cause ? ` (${lastErr.cause.code || lastErr.cause.message})` : '';
  throw new Error(
    `Python NLP service did not become healthy at ${url} within ${timeoutMs}ms: ${lastErr?.message || 'unknown'}${causeMsg}`
  );
}

async function run() {
  console.log('Running Node.js <-> Python NLP REST Integration Tests...\n');

  // 1. Verify graceful JS fallback when Python NLP endpoint is unreachable
  process.env.NLP_SERVICE_URL = 'http://127.0.0.1:5999/sentiment';
  const fallbackRes = await nlp.analyzeSentiment('The policy is not good and causes delays.');
  assert(
    fallbackRes.status === 'COMPLETED' &&
      fallbackRes.engine === 'js-fallback' &&
      fallbackRes.sentiment === 'NEGATIVE',
    'Falls back cleanly to JS rule-based classifier when Python NLP service is offline'
  );

  // 2. Spawn the Python Flask + vaderSentiment service on an isolated test port
  const testPort = 5051;
  const pyProc = spawn('python', ['nlp-service/app.py'], {
    cwd: repoRoot,
    env: { ...process.env, NLP_PORT: String(testPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let pyLogs = '';
  pyProc.stdout.on('data', d => { pyLogs += d.toString(); });
  pyProc.stderr.on('data', d => { pyLogs += d.toString(); });

  try {
    const health = await waitForHealth(`http://127.0.0.1:${testPort}/health`);
    assert(
      health.status === 'ok' && health.library === 'vaderSentiment',
      'Python NLP /health endpoint responds with vaderSentiment metadata'
    );

    process.env.NLP_SERVICE_URL = `http://127.0.0.1:${testPort}/sentiment`;

    // 3. Single comment REST integration (with HTML + URL noise)
    const posRes = await nlp.analyzeSentiment(
      '<p>Very supportive and fair policy!</p> https://intranet.example.com/policy'
    );
    assert(
      posRes.status === 'COMPLETED' &&
        posRes.engine === 'python-vader' &&
        posRes.sentiment === 'POSITIVE',
      'analyzeSentiment classifies cleaned positive feedback via python-vader'
    );

    const negRes = await nlp.analyzeSentiment('This schedule change is not good and feels unfair.');
    assert(
      negRes.status === 'COMPLETED' &&
        negRes.engine === 'python-vader' &&
        negRes.sentiment === 'NEGATIVE',
      'analyzeSentiment classifies negated/negative feedback via python-vader'
    );

    // 4. Batch REST integration (/sentiment/batch)
    const batchRes = await nlp.analyzeSentimentsBatch([
      'Clear and helpful rollout plan!',
      'Neutral informational update starting Monday.',
      'Very frustrating and confusing guidelines.',
    ]);
    assert(
      Array.isArray(batchRes) &&
        batchRes.length === 3 &&
        batchRes.every(r => r.engine === 'python-vader' && r.status === 'COMPLETED') &&
        batchRes[0].sentiment === 'POSITIVE' &&
        batchRes[1].sentiment === 'NEUTRAL' &&
        batchRes[2].sentiment === 'NEGATIVE',
      'analyzeSentimentsBatch classifies POSITIVE, NEUTRAL, and NEGATIVE via /sentiment/batch'
    );
  } catch (err) {
    if (pyLogs.trim()) console.error('Python process output:\n', pyLogs);
    throw err;
  } finally {
    pyProc.kill('SIGTERM');
  }

  console.log(`\nNLP Integration Results: ${passed} Passed, ${failed} Failed`);
  if (failed > 0) process.exit(1);
}

run().catch(err => {
  console.error('NLP integration test error:', err);
  process.exit(1);
});
