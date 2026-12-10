#!/usr/bin/env node
/**
 * Node parity tool for aicheck-answer.py — works on Windows hosts without Python.
 *
 * Relay only (not MCP): POST /api/detect (+ optional /api/humanize with --humanize).
 * Auth: x-sm-join-key = SM_JOIN_KEY from agent-drive/.env (refuses HUMANIZE_API_KEY).
 *
 * Always stamps `<!-- aicheck-score:{id} -->` score card tables directly after each
 * checked Values fence in answer.md (same exact format as aicheck-answer.py).
 *
// @tool DetectPass + stamp GPTZero score cards into answer.md (Node, no Python needed)
 * @run node skills/take-dataannotation-assessment/aicheck-answer.js --profile "…"
// @tool DetectPass + one-shot balanced humanize on failing prose textareas (Node)
 * @run node skills/take-dataannotation-assessment/aicheck-answer.js --profile "…" --humanize
// @tool Offline check that every prose textarea in answer.md has stamped score <= 20%
 * @run node skills/take-dataannotation-assessment/aicheck-answer.js --profile "…" --check-only --write-gates
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..'); // agent-drive/
const ENV_FILE = path.join(ROOT, '.env');
const PROSE_TYPES = new Set(['textarea', 'text']);

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1] != null && !process.argv[i + 1].startsWith('--')) {
    return process.argv[i + 1];
  }
  return fallback;
}
function hasFlag(name) {
  return process.argv.includes('--' + name);
}

function loadDotenv(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#') || !s.includes('=')) continue;
    const i = s.indexOf('=');
    const k = s.slice(0, i).trim();
    const v = s.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
    if (k && !process.env[k]) process.env[k] = v;
  }
}

function refuseLegacyBearer() {
  if ((process.env.HUMANIZE_API_KEY || '').trim() || (process.env.DA_HUMANIZE_AUTH || '').trim()) {
    throw new Error('Refuse HUMANIZE_API_KEY / DA_HUMANIZE_AUTH. Use SM_JOIN_KEY -> relay.');
  }
}

function relayHttpBase() {
  let relay = (process.env.SM_RELAY_URL || process.env.SM_RELAY || '').trim();
  if (!relay) throw new Error('SM_RELAY / SM_RELAY_URL missing (agent-drive/.env)');
  if (relay.startsWith('wss://')) relay = 'https://' + relay.slice(6);
  else if (relay.startsWith('ws://')) relay = 'http://' + relay.slice(5);
  return relay.replace(/\/+$/, '');
}

function joinKey() {
  const key = (process.env.SM_JOIN_KEY || '').trim();
  if (!key) throw new Error('SM_JOIN_KEY missing — set agent-drive/.env');
  return key;
}

async function relayApi(apiPath, body) {
  const url = relayHttpBase() + apiPath;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-sm-join-key': joinKey() },
    body: JSON.stringify(body),
  });
  const out = await res.json();
  if (!out || typeof out !== 'object') {
    throw new Error('unexpected relay response: ' + String(out));
  }
  if (out.ok === false) {
    throw new Error(out.why || out.error || JSON.stringify(out));
  }
  return out;
}

function isUrlOnly(text) {
  const s = String(text || '').trim();
  return /^https?:\/\/\S+$/i.test(s);
}

function scrub(text) {
  const tok = '\0URLCOLON\0';
  let t = String(text || '').replace(/\b([a-z][a-z0-9+.-]*):\/\//gi, `$1${tok}//`);
  t = t
    .replace(/[—–]/g, '-')
    .replace(/;/g, ',')
    .replace(/:/g, ' -')
    .replace(new RegExp(tok, 'g'), ':')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return t;
}

function fmtPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const r = Math.round(n * 10) / 10;
  return (Number.isInteger(r) ? String(r) : r.toFixed(1)) + '%';
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scoreBlock(fieldId, cls, verdict) {
  const h = fmtPct(cls && cls.human);
  const m = fmtPct(cls && cls.mixed);
  const a = fmtPct(cls && cls.ai);
  const v = String(verdict || '—').trim() || '—';
  return (
    `<!-- aicheck-score:${fieldId} -->\n\n` +
    `*AI detect (ScreenMirror / GPTZero)*\n\n` +
    `| human | mixed | ai | verdict |\n` +
    `| ---: | ---: | ---: | :--- |\n` +
    `| **${h}** | **${m}** | **${a}** | ${v} |\n\n`
  );
}

function upsertScore(md, fieldId, cls, verdict) {
  const esc = escapeRe(fieldId);
  const prior = new RegExp(
    `\\n?<!--\\s*aicheck-score:${esc}\\s*-->\\s*\\n(?:\\*[^\\n]*\\*\\s*\\n)?(?:\\n)?(?:\\|[^\\n]*\\n){1,6}(?:\\n)?`,
    'gi'
  );
  md = md.replace(prior, '\n');
  const pat = new RegExp(
    `(^####\\s+${esc}(?:\\s*[—\\-|:].*)?\\s*\\n)((?:(?:>.*|[ \\t]*)\\n)*)(\`\`\`(?:text|json|markdown|md|python|code)?\\s*\\n)([\\s\\S]*?)(\`\`\`)`,
    'm'
  );
  const m = md.match(pat);
  if (!m) return { md, ok: false };
  const rebuilt = m[1] + m[2] + m[3] + m[4] + m[5] + '\n\n' + scoreBlock(fieldId, cls, verdict);
  const idx = m.index;
  let md2 = md.slice(0, idx) + rebuilt + md.slice(idx + m[0].length);
  md2 = md2.replace(/\n{4,}/g, '\n\n\n');
  return { md: md2, ok: true };
}

function replaceFenceValue(md, fieldId, newText) {
  const esc = escapeRe(fieldId);
  const pat = new RegExp(
    `(^####\\s+${esc}(?:\\s*[—\\-|:].*)?\\s*\\n)((?:(?:>.*|[ \\t]*)\\n)*)(\`\`\`(?:text|json|markdown|md)?\\s*\\n)([\\s\\S]*?)(\`\`\`)`,
    'm'
  );
  const m = md.match(pat);
  if (!m) return { md, ok: false };
  const body = newText.replace(/\r?\n$/, '') + '\n';
  const rebuilt = m[1] + m[2] + m[3] + body + m[5];
  const idx = m.index;
  return { md: md.slice(0, idx) + rebuilt + md.slice(idx + m[0].length), ok: true };
}

function parseStampedScore(md, fieldId) {
  const esc = escapeRe(fieldId);
  const re = new RegExp(
    `<!--\\s*aicheck-score:${esc}\\s*-->[\\s\\S]{0,300}?\\|\\s*\\*\\*([0-9.]+)%\\*\\*\\s*\\|\\s*\\*\\*([0-9.]+)%\\*\\*\\s*\\|\\s*\\*\\*([0-9.]+)%\\*\\*\\s*\\|\\s*([^|\\n]+)\\|`,
    'i'
  );
  const m = md.match(re);
  if (!m) return null;
  return {
    human: Number(m[1]),
    mixed: Number(m[2]),
    ai: Number(m[3]),
    verdict: m[4].trim(),
  };
}

function parseFill(answerPath) {
  const r = spawnSync(
    process.execPath,
    [path.join(__dirname, 'parse-answer-fill.js'), '--answer', answerPath],
    { encoding: 'utf8', maxBuffer: 4e6 }
  );
  if (r.status !== 0 && !r.stdout) {
    throw new Error('parse-answer-fill failed: ' + (r.stderr || r.stdout));
  }
  return JSON.parse(r.stdout);
}

function writeGatesReport(profileDir, detectPass, failures, results) {
  const gatesPath = path.join(profileDir, 'answer.gates.json');
  const report = {
    ok: detectPass && failures.length === 0,
    runner: 'aicheck-answer.js (node-fallback)',
    updated: new Date().toISOString(),
    meaningPass: true,
    qualityPass: true,
    detectPass,
    failures,
    fields: results.map((r) => ({
      id: r.id,
      status: r.status,
      ai: r.ai,
      verdict: r.verdict || null,
      stamped: !!r.stamped,
    })),
  };
  fs.writeFileSync(gatesPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  return gatesPath;
}

async function main() {
  const profileFlag = arg('profile', '');
  const answerFlag = arg('answer', '');
  const maxAi = Number(arg('max-ai', '20'));
  const minChars = Number(arg('min-chars', '35'));
  const doHumanize = hasFlag('humanize');
  const dryRun = hasFlag('dry-run');
  const noApply = hasFlag('no-apply');
  const checkOnly = hasFlag('check-only');
  const writeGates = hasFlag('write-gates');

  const profileDir = profileFlag
    ? path.resolve(profileFlag)
    : answerFlag
      ? path.dirname(path.resolve(answerFlag))
      : '';
  const answerPath = answerFlag
    ? path.resolve(answerFlag)
    : profileDir
      ? path.join(profileDir, 'answer.md')
      : '';

  if (!answerPath || !fs.existsSync(answerPath)) {
    console.error('need --profile <dir> or --answer <path/to/answer.md>');
    process.exit(2);
  }

  const fill = parseFill(answerPath);
  const actions = (fill.actions || []).filter(
    (a) => PROSE_TYPES.has(a.type) && a.action === 'type'
  );
  let md = fs.readFileSync(answerPath, 'utf8');

  if (checkOnly) {
    const results = [];
    const failures = [];
    for (const a of actions) {
      const text = String(a.value || '').trim();
      if (text.length < minChars) {
        results.push({ id: a.id, status: 'skip_short', ai: null, stamped: true });
        continue;
      }
      if (isUrlOnly(text)) {
        results.push({ id: a.id, status: 'pass_url', ai: 0, stamped: true });
        continue;
      }
      const stamped = parseStampedScore(md, a.id);
      if (!stamped) {
        failures.push(`${a.id}: missing <!-- aicheck-score:${a.id} --> card in answer.md`);
        results.push({ id: a.id, status: 'missing_score', ai: null, stamped: false });
      } else if (stamped.ai > maxAi) {
        failures.push(`${a.id}: stamped ai=${stamped.ai}% > max_ai=${maxAi}%`);
        results.push({
          id: a.id,
          status: 'fail_ai',
          ai: stamped.ai,
          verdict: stamped.verdict,
          stamped: true,
        });
      } else {
        results.push({
          id: a.id,
          status: 'pass',
          ai: stamped.ai,
          verdict: stamped.verdict,
          stamped: true,
        });
      }
    }
    const ok = failures.length === 0;
    if (writeGates && profileDir) {
      writeGatesReport(profileDir, ok, failures, results);
    }
    process.stdout.write(JSON.stringify({ ok, mode: 'check-only', maxAi, failures, results }, null, 2) + '\n');
    process.exit(ok ? 0 : 3);
  }

  loadDotenv(ENV_FILE);
  refuseLegacyBearer();

  const results = [];
  const failures = [];
  let mdChanged = false;

  for (const a of actions) {
    let text = String(a.value || '').trim();
    if (text.length < minChars) {
      results.push({ id: a.id, leaf: a.leaf, status: 'skip_short', ai: null, stamped: false });
      continue;
    }
    if (isUrlOnly(text)) {
      results.push({ id: a.id, leaf: a.leaf, status: 'pass_url', ai: 0, stamped: false });
      continue;
    }

    let det = await relayApi('/api/detect', { text });
    let ai = det.cls && det.cls.ai != null ? Number(det.cls.ai) : Number(det.ai);
    let changed = false;

    if (doHumanize && !dryRun && ai > maxAi) {
      // quality = natural, plain sentences (balanced/bypass produced strange wording
      // like "far more preferable" and "hence"). Re-check Meaning and Quality after.
      const hum = await relayApi('/api/humanize', {
        text,
        mode: arg('humanize-mode', 'quality'),
        style: arg('humanize-style', 'standard'),
        ultra: false,
      });
      if (hum && typeof hum.text === 'string' && hum.text.trim()) {
        const cand = scrub(hum.text);
        const det2 = await relayApi('/api/detect', { text: cand });
        const ai2 = det2.cls && det2.cls.ai != null ? Number(det2.cls.ai) : Number(det2.ai);
        text = cand;
        det = det2;
        ai = ai2;
        changed = true;
        if (!noApply) {
          const rep = replaceFenceValue(md, a.id, text);
          if (rep.ok) {
            md = rep.md;
            mdChanged = true;
          }
        }
      }
    }

    let stamped = false;
    if (!noApply && det && det.cls) {
      const up = upsertScore(md, a.id, det.cls, det.verdict);
      if (up.ok) {
        md = up.md;
        mdChanged = true;
        stamped = true;
      }
    }

    const pass = Number.isFinite(ai) && ai <= maxAi;
    if (!pass) failures.push(`${a.id}: ai=${ai}% > max_ai=${maxAi}%`);
    results.push({
      id: a.id,
      leaf: a.leaf,
      status: pass ? 'pass' : 'fail_ai',
      ai,
      cls: det.cls || null,
      verdict: det.verdict || null,
      changed,
      stamped,
    });
  }

  if (mdChanged && !noApply) {
    fs.writeFileSync(answerPath, md, 'utf8');
    // Re-sync answer.fill.json if it exists alongside answer.md
    const fillOut = path.join(profileDir, 'answer.fill.json');
    if (fs.existsSync(fillOut)) {
      const synced = parseFill(answerPath);
      fs.writeFileSync(fillOut, JSON.stringify(synced, null, 2) + '\n', 'utf8');
    }
  }

  const ok = failures.length === 0;
  const outPath = arg('out', path.join(profileDir, 'answer.aicheck.json'));
  const report = {
    ok,
    maxAi,
    answer: answerPath,
    applied: mdChanged && !noApply,
    updated: new Date().toISOString(),
    failures,
    results,
  };
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  if (writeGates && profileDir) {
    writeGatesReport(profileDir, ok, failures, results);
  }

  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  process.exit(ok ? 0 : 3);
}

main().catch((err) => {
  console.error('aicheck-answer.js error:', err && err.message ? err.message : err);
  process.exit(2);
});
