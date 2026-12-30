#!/usr/bin/env node
/**
 * ProbeScale Zero-Intrusion Release Gate Action (Node 20, zero dependencies).
 *
 * Strictly 100% Read-Only by Design:
 * - ProbeScale servers NEVER receive repository access, source code, or GITHUB_TOKEN.
 * - Only the target Preview/Production URL is probed externally.
 * - Optional PR comments are posted directly by this runner via local GITHUB_TOKEN.
 */

import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

function getInput(name, fallback = '') {
  const key = `INPUT_${name.replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase()}`
  const dashKey = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`
  return (process.env[dashKey] ?? process.env[key] ?? fallback).trim()
}

function setOutput(name, value) {
  const outFile = process.env.GITHUB_OUTPUT
  if (!outFile) return
  appendFileSync(outFile, `${name}=${String(value).replace(/\r?\n/g, ' ')}\n`)
}

function appendSummary(markdown) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY
  if (!summaryFile || !markdown) return
  appendFileSync(summaryFile, `${markdown}\n`)
}

function detectPrNumber() {
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (!eventPath) return ''
  try {
    const evt = JSON.parse(readFileSync(eventPath, 'utf8'))
    if (evt?.pull_request?.number) return String(evt.pull_request.number)
    if (evt?.issue?.number && evt?.issue?.pull_request) return String(evt.issue.number)
  } catch {
    // ignore
  }
  return ''
}

async function upsertPrComment(githubToken, prNumber, projectSlug, body) {
  const repo = process.env.GITHUB_REPOSITORY
  if (!githubToken || !prNumber || !repo || !body) return
  const marker = `<!-- probescale-release-gate:${projectSlug} -->`
  const apiBase = process.env.GITHUB_API_URL || 'https://api.github.com'
  const headers = {
    Authorization: `Bearer ${githubToken}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'probescale-release-gate-action/1.0',
  }

  try {
    const listResp = await fetch(`${apiBase}/repos/${repo}/issues/${prNumber}/comments?per_page=50`, {
      headers,
    })
    let existingId = null
    if (listResp.ok) {
      const comments = await listResp.json()
      const hit = Array.isArray(comments)
        ? comments.find((c) => typeof c?.body === 'string' && c.body.includes(marker))
        : null
      if (hit?.id) existingId = hit.id
    }

    if (existingId) {
      await fetch(`${apiBase}/repos/${repo}/issues/comments/${existingId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ body }),
      })
    } else {
      await fetch(`${apiBase}/repos/${repo}/issues/${prNumber}/comments`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ body }),
      })
    }
  } catch (err) {
    console.warn(`[probescale-gate] Warning: failed to post PR comment: ${err?.message || err}`)
  }
}

export function resolveActionFailOnUnknown(opts = {}) {
  const raw =
    typeof opts.rawFailOnUnknown === 'string' ? opts.rawFailOnUnknown.trim().toLowerCase() : ''
  if (raw === 'false' || raw === '0' || raw === 'no') return false
  if (raw === 'true' || raw === '1' || raw === 'yes') return true
  if (typeof opts.failOnUnknown === 'boolean') return opts.failOnUnknown
  const mode = typeof opts.mode === 'string' ? opts.mode.trim().toLowerCase() : ''
  const strict =
    opts.strict === true ||
    (typeof opts.strict === 'string' && opts.strict.trim().toLowerCase() === 'true')
  if (strict || mode === 'production' || mode === 'preview' || mode === 'strict') {
    return true
  }
  return false
}

export function evaluateActionGateResult(gate, opts = {}) {
  const safeGate = gate && typeof gate === 'object' ? gate : {}
  const rawVerdict = typeof safeGate.verdict === 'string' ? safeGate.verdict.trim().toLowerCase() : ''
  const verdict =
    rawVerdict === 'passed' || rawVerdict === 'warn' || rawVerdict === 'unknown' || rawVerdict === 'failed'
      ? rawVerdict
      : safeGate.status === 'failed'
        ? 'failed'
        : safeGate.status === 'passed'
          ? 'passed'
          : 'unknown'
  const blocking = Array.isArray(safeGate.blocking_failures) ? safeGate.blocking_failures : []
  const warnings = Array.isArray(safeGate.warnings) ? safeGate.warnings : []
  const unknownChecks = Array.isArray(safeGate.unknown_checks) ? safeGate.unknown_checks : []
  const checksFailed = typeof safeGate.checks_failed === 'number' ? safeGate.checks_failed : blocking.length
  const checksUnknown =
    typeof safeGate.unknown_count === 'number'
      ? safeGate.unknown_count
      : typeof safeGate.checks_unknown === 'number'
        ? safeGate.checks_unknown
        : unknownChecks.length
  const unverifiedCount =
    typeof safeGate.unverified_count === 'number' ? safeGate.unverified_count : checksUnknown
  const failOnUnknown = resolveActionFailOnUnknown(opts)

  const blockedByUnknown =
    (verdict === 'unknown' || checksUnknown > 0 || unverifiedCount > 0) && failOnUnknown
  let commentMarkdown = safeGate.pr_comment_markdown || ''
  if (!commentMarkdown && (verdict === 'unknown' || blockedByUnknown)) {
    const slug = safeGate.project_slug || opts.projectSlug || 'site'
    commentMarkdown = [
      `<!-- probescale-release-gate:${slug} -->`,
      `### ⚠️ ProbeScale Release Gate Inconclusive (Unknown / Unverified Checks)`,
      '',
      `${safeGate.summary || 'One or more required checks were unreachable or unverified. This release is NOT verified green.'}`,
    ].join('\n')
  }

  const effectiveVerdict = verdict === 'failed' || blockedByUnknown ? 'failed' : verdict
  const exitCode = effectiveVerdict === 'failed' ? 1 : 0
  return {
    verdict,
    effectiveVerdict,
    failOnUnknown,
    blockedByUnknown,
    blocking,
    warnings,
    unknownChecks,
    checksFailed,
    checksUnknown,
    unknownCount: checksUnknown,
    unverifiedCount,
    commentMarkdown,
    exitCode,
  }
}

export async function main() {
  const apiKey = getInput('api-key')
  const projectSlug = getInput('project-slug')
  const targetUrl = getInput('url')
  const rawUrls = getInput('urls')
  const urls = rawUrls
    ? rawUrls
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    : []
  const mode = (getInput('mode', 'preview') || 'preview').toLowerCase()
  const apiBase = getInput('api-base', 'https://api.probescale.com').replace(/\/$/, '')
  const DEFAULT_FAIL_ON =
    'soft-404,accidental-noindex,ai-bot-block,llms-txt-fake-html,empty-ssr,http-error,mcp-breaking,csp-hash-mismatch'
  const rawFailOn = getInput('fail-on')
  const browserCheck = getInput('browser-check', 'false').toLowerCase() === 'true'
  const parsedFailOn = rawFailOn
    ? rawFailOn
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : []
  let failOn
  if (!rawFailOn || (rawFailOn === DEFAULT_FAIL_ON && !browserCheck)) {
    failOn = undefined
  } else {
    const list = parsedFailOn.length > 0 ? [...parsedFailOn] : DEFAULT_FAIL_ON.split(',')
    if (browserCheck && !list.includes('browser-runtime-error')) {
      list.push('browser-runtime-error')
    }
    failOn = list.join(',')
  }
  const commentPr = getInput('comment-pr', 'true').toLowerCase() !== 'false'
  const githubToken = getInput('github-token') || process.env.GITHUB_TOKEN || ''

  if (!apiKey) {
    console.error('::error::ProbeScale api-key input is required')
    process.exit(1)
  }
  if (!projectSlug) {
    console.error('::error::ProbeScale project-slug input is required')
    process.exit(1)
  }
  if (!targetUrl && urls.length === 0) {
    console.error('::error::ProbeScale url or urls input is required')
    process.exit(1)
  }

  const primaryUrl = targetUrl || urls[0]
  const gitSha = (process.env.GITHUB_SHA || 'ci').slice(0, 40)
  const branch = process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || ''
  const prNumber = detectPrNumber()

  const rawStrict = getInput('strict', '')
  const strict = rawStrict ? rawStrict.toLowerCase() === 'true' : mode === 'production' || mode === 'strict'
  const rawFailOnUnknown = getInput('fail-on-unknown', '')
  const failOnUnknown = resolveActionFailOnUnknown({ rawFailOnUnknown, mode, strict })

  const payload = {
    project_slug: projectSlug,
    git_sha: gitSha,
    branch,
    pr_number: prNumber || undefined,
    mode: mode === 'production' ? 'production' : 'preview',
    preview_url: mode === 'preview' ? primaryUrl : undefined,
    deploy_url: primaryUrl,
    urls: urls.length > 0 ? urls : undefined,
    browser_check: browserCheck,
    fail_on: failOn,
    trigger_source: 'action',
    strict,
  }

  console.log(
    `[probescale-gate] Probing ${primaryUrl}${urls.length > 1 ? ` (+${urls.length - 1} route(s))` : ''} (project=${projectSlug}, mode=${payload.mode}, browser=${browserCheck})...`,
  )

  const resp = await fetch(`${apiBase}/api/v1/deploy-gates/trigger`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': 'probescale-release-gate-action/1.0',
    },
    body: JSON.stringify(payload),
  })

  const data = await resp.json().catch(() => ({}))
  if (!resp.ok && resp.status !== 422) {
    console.error(`::error::ProbeScale API returned HTTP ${resp.status}: ${data?.error || 'unknown error'}`)
    process.exit(1)
  }

  const gate = data?.gate || {}
  const outcome = evaluateActionGateResult(gate, {
    rawFailOnUnknown,
    failOnUnknown,
    mode,
    strict,
    projectSlug,
  })
  const {
    verdict,
    effectiveVerdict,
    blockedByUnknown,
    blocking,
    warnings,
    unknownChecks,
    checksFailed,
    checksUnknown,
    unverifiedCount,
    commentMarkdown,
    exitCode,
  } = outcome

  setOutput('verdict', effectiveVerdict)
  setOutput('gate-id', gate.id || '')
  setOutput('checks-failed', checksFailed)
  setOutput('checks-unknown', checksUnknown)
  setOutput('unknown-count', checksUnknown)
  setOutput('unverified-count', unverifiedCount)
  setOutput('blocking-count', blocking.length)

  if (commentMarkdown) {
    appendSummary(commentMarkdown)
    if (commentPr && prNumber && githubToken) {
      await upsertPrComment(githubToken, prNumber, projectSlug, commentMarkdown)
    }
  }

  if (verdict === 'unknown') {
    console.log(
      `[probescale-gate] Verdict: UNKNOWN (NOT verified passed) — ${gate.summary || 'one or more required checks were unreachable or inconclusive'}`,
    )
    console.log(
      `::warning::ProbeScale Release Gate returned UNKNOWN (${checksUnknown} inconclusive check(s), ${unverifiedCount} unverified) — release is NOT verified green.`,
    )
  } else if (blockedByUnknown && verdict !== 'failed') {
    console.log(
      `[probescale-gate] Verdict: ${verdict.toUpperCase()} -> BLOCKED in strict/fail-on-unknown mode (${checksUnknown} unknown, ${unverifiedCount} unverified)`,
    )
    console.log(
      `::error::ProbeScale Release Gate blocked in strict/fail-on-unknown mode (${checksUnknown} unknown check(s), ${unverifiedCount} unverified check(s)).`,
    )
  } else {
    console.log(`[probescale-gate] Verdict: ${verdict.toUpperCase()} — ${gate.summary || ''}`)
  }

  for (const u of unknownChecks) {
    console.log(`::warning::[unknown/${u.rule_id}] ${u.summary} (${u.url || primaryUrl}) — ${u.evidence || ''}`)
  }
  for (const w of warnings) {
    console.log(`::warning::[${w.rule_id}] ${w.summary} (${w.url})`)
  }
  for (const b of blocking) {
    console.log(`::error::[${b.rule_id}] ${b.summary} (${b.url}) — ${b.evidence}`)
  }

  if (exitCode !== 0) {
    process.exit(exitCode)
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`::error::ProbeScale Release Gate crashed: ${err?.message || err}`)
    process.exit(1)
  })
}
